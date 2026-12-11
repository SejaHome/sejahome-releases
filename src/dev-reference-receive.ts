/**
 * Aplicação central da referência oficial recebida pelo DEV.
 *
 * Este é o nível que fecha a lacuna entre a decisão pura de
 * `dev-reference-receiver.ts` e o disco: recebe o `config/version.json` do
 * destino, a projeção pública declarada explicitamente e o payload autenticado
 * vindo de fora. Tudo acontece sob o lock já mantido pelo chamador; este módulo
 * nunca adquire nem libera lock, nunca abre rede, nunca cria serviço e nunca
 * altera a identidade instalada.
 *
 * Contrato:
 * - valida a identidade: produto esperado, ambiente `dev`, `version.json`
 *   absoluto, normalizado, regular e sem symlink em nenhum componente;
 * - valida o payload completo pela decisão monotônica de
 *   `decideOfficialReferenceUpdate` (`accept`/`unchanged`/`reject`), sem nunca
 *   regredir revisão nem aceitar conteúdo divergente no mesmo registro;
 * - em `accept`, grava exclusivamente `devReference` com `updateDevReference`,
 *   preservando versão, commit, artefatos e instalação, e projeta
 *   `publicInstalledVersion` atomicamente no diretório permitido;
 * - em `unchanged`, não regrava o metadado e apenas confere/repara a projeção
 *   pública: ausente ou divergente é reescrita, idêntica permanece intocada.
 *   Isso recupera a falha parcial em que a referência já foi gravada e a
 *   projeção não;
 * - a projeção recusa symlink em qualquer componente, caminho absoluto,
 *   segmento vazio/`.`/`..`, barra invertida e saída da raiz declarada. O
 *   destino precisa estar dentro da raiz permitida e o diretório intermediário
 *   já precisa existir; nada é criado fora do layout declarado.
 *
 * A escrita da projeção é atômica: temporário exclusivo no diretório do
 * destino, modo público `0644`, `fsync` e `rename`, revalidando o caminho antes
 * da substituição. A verificação compara bytes, sem expor conteúdo em erro.
 */
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

import {
  OfficialReferenceDecisionError,
  decideOfficialReferenceUpdate,
  type OfficialReferenceDecision,
  type OfficialReferencePayload,
  type PersistedOfficialReference,
} from './dev-reference-receiver.js';
import type { DestinationLockHandle } from './dev-reference-sync.js';
import {
  publicInstalledVersion,
  readInstalledVersion,
  updateDevReference,
  validateInstalledVersion,
  type DevReference,
  type InstalledVersion,
  type PublicInstalledVersion,
} from './installed-version.js';

/** Projeção pública declarada pelo chamador; a raiz é o único diretório permitido. */
export type PublicProjectionDeclaration = {
  /** Raiz absoluta, real e já existente; nenhum symlink é aceito. */
  readonly volumesRoot: string;
  /** Identidade relativa terminada em `/version.json`, sem symlink nem travessia. */
  readonly publicIdentity: string;
};

/** Projeção preparada sem efeitos: destino absoluto e bytes canônicos. */
export type PublicProjectionPlan = Readonly<{
  volumesRoot: string;
  publicIdentity: string;
  target: string;
  bytes: Buffer;
}>;

/**
 * Adaptador de projeção. A implementação padrão (`filePublicProjection`) é
 * segura para o disco; a injeção permite provar falha parcial e reuso.
 * `prepare` não escreve; `write` é atômico; `verify` compara bytes.
 */
export type PublicProjectionAdapter = {
  prepare(input: Readonly<{
    volumesRoot: string;
    publicIdentity: string;
    metadata: InstalledVersion;
  }>): PublicProjectionPlan;
  write(plan: PublicProjectionPlan): void;
  verify(plan: PublicProjectionPlan): void;
};

export type ReceiveOfficialReferenceInput = {
  /** Caminho absoluto e normalizado de `config/version.json`. */
  readonly versionFile: string;
  /** Projeção pública declarada explicitamente; não é inferida do metadado. */
  readonly projection: PublicProjectionDeclaration;
  /** Produto esperado do destino; precisa coincidir com o payload. */
  readonly expectedProduct: string;
  /** Payload autenticado recebido externamente. */
  readonly payload: OfficialReferencePayload;
  /**
   * Handle do lock já adquirido pelo chamador. Este módulo apenas o exige; não
   * adquire outro lock nem libera o do chamador.
   */
  readonly lock: DestinationLockHandle;
};

/** Efeito produzido na projeção pública nesta chamada. */
export type ProjectionEffect = 'written' | 'repaired' | 'unchanged' | 'untouched';

export type ReceiveOfficialReferenceOutcome = {
  /** Decisão monotônica aplicada (ou recusada) nesta chamada. */
  readonly decision: OfficialReferenceDecision;
  /** `true` somente quando `devReference` foi efetivamente gravado. */
  readonly metadataWritten: boolean;
  /** O que aconteceu com a projeção pública. */
  readonly projection: ProjectionEffect;
};

export class OfficialReferenceReceiveError extends Error {
  override readonly name = 'OfficialReferenceReceiveError';

  constructor(
    message: string,
    /** `true` quando a referência foi gravada e a projeção falhou depois. */
    readonly metadataWritten = false,
  ) {
    super(message);
  }
}

const PRODUCT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const OFFICIAL_KINDS = new Set(['candidate-published', 'final-published']);

/**
 * Aplica uma referência oficial recebida sob o lock do chamador. O chamador
 * mantém o lock entre esta leitura e a escrita; a função não adquire nem
 * libera lock. Erros de identidade, payload ou caminho são fail-closed e não
 * gravam nada. `reject` também não grava nem repara projeção.
 */
export function receiveOfficialReference(
  input: ReceiveOfficialReferenceInput,
  projection: PublicProjectionAdapter = filePublicProjection,
): ReceiveOfficialReferenceOutcome {
  assertInput(input);

  const versionFile = inspectVersionFile(input.versionFile);
  const current = readInstalledVersion(versionFile);
  if (current.environment !== 'dev') {
    throw new OfficialReferenceReceiveError(
      `referência oficial exige ambiente dev; recebido ${current.environment}`,
    );
  }
  if (input.payload.product !== input.expectedProduct) {
    throw new OfficialReferenceReceiveError(
      `payload do produto ${input.payload.product} não corresponde ao destino ${input.expectedProduct}`,
    );
  }
  if (!OFFICIAL_KINDS.has(input.payload.kind)) {
    throw new OfficialReferenceReceiveError(`evento não atualiza a referência: ${input.payload.kind}`);
  }

  const reference = toDevReference(input.payload);
  let target: InstalledVersion;
  try {
    target = validateInstalledVersion(
      { ...current, devReference: reference },
      { label: versionFile },
    );
  } catch (error) {
    throw new OfficialReferenceReceiveError(`referência recebida inválida: ${messageOf(error)}`);
  }

  let decision: OfficialReferenceDecision;
  try {
    decision = decideOfficialReferenceUpdate({
      persisted: persistedReference(current),
      incoming: input.payload,
    });
  } catch (error) {
    if (error instanceof OfficialReferenceDecisionError) {
      throw new OfficialReferenceReceiveError(`payload inválido: ${error.message}`);
    }
    throw error;
  }

  if (decision.action === 'reject') {
    return { decision, metadataWritten: false, projection: 'untouched' };
  }

  if (decision.action === 'unchanged') {
    const plan = prepareProjection(projection, input.projection, current);
    let effect: ProjectionEffect;
    try {
      projection.verify(plan);
      effect = 'unchanged';
    } catch {
      try {
        projection.write(plan);
        projection.verify(plan);
      } catch (error) {
        throw new OfficialReferenceReceiveError(
          `reparo da projeção pública falhou: ${messageOf(error)}`,
        );
      }
      effect = 'repaired';
    }
    return { decision, metadataWritten: false, projection: effect };
  }

  // `accept`: valida o caminho e os bytes antes de tocar o metadado. Assim uma
  // projeção insegura falha sem gravar nem a referência.
  prepareProjection(projection, input.projection, target);

  try {
    updateDevReference(versionFile, reference);
  } catch (error) {
    throw new OfficialReferenceReceiveError(`falha ao gravar devReference: ${messageOf(error)}`);
  }

  try {
    const written = readInstalledVersion(versionFile);
    const plan = prepareProjection(projection, input.projection, written);
    projection.write(plan);
    projection.verify(plan);
  } catch (error) {
    throw new OfficialReferenceReceiveError(
      'devReference gravada, mas a projeção pública falhou; repetição idêntica repara a projeção',
      true,
    );
  }

  return { decision, metadataWritten: true, projection: 'written' };
}

function assertInput(input: ReceiveOfficialReferenceInput): void {
  if (
    input.lock === null
    || typeof input.lock !== 'object'
    || typeof input.lock.release !== 'function'
  ) {
    throw new OfficialReferenceReceiveError('lock do destino precisa ser fornecido pelo chamador');
  }
  if (typeof input.expectedProduct !== 'string' || !PRODUCT_PATTERN.test(input.expectedProduct)) {
    throw new OfficialReferenceReceiveError(`produto esperado inválido: ${String(input.expectedProduct)}`);
  }
  if (input.payload === null || typeof input.payload !== 'object') {
    throw new OfficialReferenceReceiveError('payload oficial ausente');
  }
  if (input.projection === null || typeof input.projection !== 'object') {
    throw new OfficialReferenceReceiveError('projeção pública não declarada');
  }
}

/** Recusa caminho relativo, não normalizado, com symlink ou fora de `version.json`. */
function inspectVersionFile(file: string): string {
  if (typeof file !== 'string' || !isAbsolute(file)) {
    throw new OfficialReferenceReceiveError('version.json precisa ser caminho absoluto');
  }
  const normalized = resolve(file);
  if (normalized !== file) {
    throw new OfficialReferenceReceiveError('version.json não pode conter travessia ou normalização');
  }
  if (basename(normalized) !== 'version.json') {
    throw new OfficialReferenceReceiveError('arquivo de metadado precisa se chamar version.json');
  }

  let info;
  try {
    info = lstatSync(normalized);
  } catch (error) {
    throw new OfficialReferenceReceiveError(`version.json inacessível: ${messageOf(error)}`);
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new OfficialReferenceReceiveError('version.json não pode ser symlink nem tipo especial');
  }

  let real: string;
  try {
    real = realpathSync(normalized);
  } catch (error) {
    throw new OfficialReferenceReceiveError(`version.json não pôde ser resolvido: ${messageOf(error)}`);
  }
  if (real !== normalized) {
    throw new OfficialReferenceReceiveError('caminho do version.json não pode conter symlink');
  }
  return normalized;
}

/** Referência persistida apenas quando revisão e registro existem juntos. */
function persistedReference(current: InstalledVersion): PersistedOfficialReference | null {
  const reference = current.devReference;
  if (reference === null || reference === undefined) return null;
  if (reference.revision === undefined || reference.record === undefined) return null;
  return {
    version: reference.version,
    commit: reference.commit,
    artifacts: reference.artifacts.map((artifact) => ({ ...artifact })),
    revision: reference.revision,
    record: reference.record,
  };
}

function toDevReference(payload: OfficialReferencePayload): DevReference {
  return {
    version: payload.version,
    commit: payload.commit,
    artifacts: payload.artifacts.map(({ name, digest }) => ({ name, digest })),
    revision: payload.revision,
    record: payload.record,
  };
}

function prepareProjection(
  adapter: PublicProjectionAdapter,
  declaration: PublicProjectionDeclaration,
  metadata: InstalledVersion,
): PublicProjectionPlan {
  try {
    return adapter.prepare({
      volumesRoot: declaration.volumesRoot,
      publicIdentity: declaration.publicIdentity,
      metadata,
    });
  } catch (error) {
    throw new OfficialReferenceReceiveError(`projeção pública recusada: ${messageOf(error)}`);
  }
}

/* ------------------------------------------------------------------------- *
 * Projeção pública padrão: valida o layout e grava atomicamente no disco.
 * ------------------------------------------------------------------------- */

const PUBLIC_IDENTITY_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/version\.json$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

function prepareFileProjection(input: Readonly<{
  volumesRoot: string;
  publicIdentity: string;
  metadata: InstalledVersion;
}>): PublicProjectionPlan {
  const identity = validatePublicIdentity(input.publicIdentity);
  const root = inspectPublicRoot(input.volumesRoot);
  const target = resolve(root, identity);
  if (target === root || !target.startsWith(`${root}${sep}`)) {
    throw new Error('identidade pública escapa da raiz de volumes');
  }
  inspectPublicTarget(root, identity, target);
  try {
    accessSync(dirname(target), fsConstants.W_OK);
  } catch {
    throw new Error('diretório da projeção pública não é gravável');
  }

  let projection: PublicInstalledVersion;
  try {
    projection = publicInstalledVersion(input.metadata);
  } catch {
    throw new Error('metadado instalado não pôde ser projetado');
  }
  const bytes = Buffer.from(`${JSON.stringify(projection, null, 2)}\n`, 'utf8');
  return Object.freeze({ volumesRoot: root, publicIdentity: identity, target, bytes });
}

function validatePublicIdentity(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('identidade pública precisa ser caminho relativo');
  }
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw new Error('identidade pública precisa ser relativa à raiz de volumes');
  }
  if (value.includes('\\') || CONTROL_CHARACTER_PATTERN.test(value)) {
    throw new Error('identidade pública só aceita barras e nenhum caractere de controle');
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('identidade pública não pode ter segmento vazio, "." ou ".."');
  }
  if (!PUBLIC_IDENTITY_PATTERN.test(value)) {
    throw new Error('identidade pública precisa terminar em /version.json com segmentos A-Za-z0-9._-');
  }
  if (segments.includes('volumes')) {
    throw new Error('identidade pública é relativa à raiz volumes e não declara o segmento');
  }
  return value;
}

function inspectPublicRoot(value: unknown): string {
  if (typeof value !== 'string' || !isAbsolute(value)) {
    throw new Error('raiz de volumes do marcador precisa ser absoluta');
  }
  const root = resolve(value);

  let info;
  try {
    info = lstatSync(root);
  } catch {
    throw new Error('raiz de volumes do marcador não existe');
  }
  if (info.isSymbolicLink()) {
    throw new Error('raiz de volumes não pode ser symlink');
  }
  if (!info.isDirectory()) {
    throw new Error('raiz de volumes do marcador não é diretório');
  }

  let real: string;
  try {
    real = realpathSync(root);
  } catch {
    throw new Error('raiz de volumes do marcador não pôde ser resolvida');
  }
  if (real !== root) {
    throw new Error('raiz de volumes não pode conter symlink');
  }
  return root;
}

/**
 * Percorre a identidade abaixo da raiz sem seguir symlink. Componentes
 * intermediários precisam existir como diretórios reais; o destino final pode
 * estar ausente ou ser arquivo regular.
 */
function inspectPublicTarget(root: string, identity: string, target: string): void {
  const segments = identity.split('/');
  let current = root;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    const last = index === segments.length - 1;

    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (isEnoent(error)) {
        if (last) return;
        throw new Error('árvore declarada da identidade pública ausente no layout');
      }
      throw new Error('caminho da identidade pública não pôde ser inspecionado');
    }
    if (info.isSymbolicLink()) {
      throw new Error('caminho da identidade pública não pode conter symlink');
    }
    if (last) {
      if (!info.isFile()) {
        throw new Error('marcador público existente não é arquivo regular');
      }
      return;
    }
    if (!info.isDirectory()) {
      throw new Error('componente do caminho público não é diretório');
    }
  }
  if (current !== target) {
    throw new Error('destino público diverge do layout');
  }
}

function writeFileProjection(plan: PublicProjectionPlan): void {
  const { volumesRoot, publicIdentity, target, bytes } = plan;
  inspectPublicTarget(volumesRoot, publicIdentity, target);

  const temporary = join(
    dirname(target),
    `.${basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, 'wx', 0o644);
    fchmodSync(descriptor, 0o644);
    writeSync(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    inspectPublicTarget(volumesRoot, publicIdentity, target);
    renameSync(temporary, target);
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // O descritor já pode ter sido fechado; a limpeza do temporário segue.
      }
    }
    try {
      unlinkSync(temporary);
    } catch {
      // O temporário pode não ter sido criado ou já pode ter sido renomeado.
    }
    throw error;
  }
}

function verifyFileProjection(plan: PublicProjectionPlan): void {
  const { volumesRoot, publicIdentity, target, bytes } = plan;
  inspectPublicTarget(volumesRoot, publicIdentity, target);

  let descriptor: number | undefined;
  try {
    descriptor = openSync(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    throw new Error('marcador público ausente ou ilegível');
  }

  let actual: Buffer;
  try {
    if (!fstatSync(descriptor).isFile()) {
      throw new Error('marcador público não é arquivo regular');
    }
    actual = readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }

  if (actual.length !== bytes.length || !actual.equals(bytes)) {
    throw new Error('marcador público não corresponde à projeção esperada');
  }
}

/** Implementação padrão: layout permitido, escrita atômica e verificação por bytes. */
export const filePublicProjection: PublicProjectionAdapter = Object.freeze({
  prepare: prepareFileProjection,
  write: writeFileProjection,
  verify: verifyFileProjection,
});

function isEnoent(error: unknown): boolean {
  return (
    error !== null
    && typeof error === 'object'
    && (error as { readonly code?: unknown }).code === 'ENOENT'
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
