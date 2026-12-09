/**
 * Chamadores finos do fluxo de publicação.
 *
 * Traduzem um plano declarativo (QA/MAIN) para `ReleaseFlow`. O motor continua
 * sendo a única autoridade de CAS, histórico, verificação de promoção e
 * identidade de artefatos. Aqui não há build, deploy, Registry, rede ou
 * leitura de ambiente: apenas validação do plano e tradução para o contrato do
 * motor.
 *
 * Falha fechada:
 * - o plano declara, nunca autoriza. A promoção exige uma
 *   `PromotionAuthorization` independente, obtida de fonte externa pelo
 *   chamador autorizado; plano com campo `authorization` é recusado;
 * - o plano não escolhe o store: o produto declarado precisa coincidir com o
 *   produto do `HistoryStore`/`ReleaseFlow`, evitando stores cruzados;
 * - o conjunto vazio só caberia a produto cuja receita autorizada declare
 *   nenhum artefato; sem vínculo verificável da receita o chamador recusa,
 *   pois a promoção também exige artefatos (`validateStablePromotion`);
 * - digest declarado não é prova. Artefato com `file` é conferido pelo hash do
 *   bundle local; artefato sem `file` exige verificador autorizado do objeto
 *   publicado, ou é recusado.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, normalize, resolve, sep } from 'node:path';

import {
  sameArtifacts,
  type CommitResult,
  type HistoryArtifact,
  type HistoryEvent,
  type HistoryStore,
} from './history.js';
import type { PromotionAuthorization } from './promotion.js';
import type { ReleaseFlow } from './release-flow.js';
import type { StateRecord } from './state-machine.js';
import { formatVersion, parseVersion } from './version.js';

/** Artefato declarado no plano; `file` é usado só na verificação local do QA. */
export type PlanArtifact = {
  readonly kind: string;
  readonly name: string;
  readonly uri?: string;
  readonly digest: string;
  /** Caminho relativo dentro do bundle local, nunca registrado no histórico. */
  readonly file?: string;
};

export type CandidatePlan = {
  readonly schema: 1;
  readonly product: string;
  readonly version: string;
  readonly sourceCommit: string;
  readonly artifacts: readonly PlanArtifact[];
};

/**
 * Plano de promoção: apenas o alvo declarado. A autorização não pertence ao
 * plano e precisa ser entregue separadamente pelo chamador autorizado.
 */
export type PromotionPlan = {
  readonly schema: 1;
  readonly product: string;
  readonly version: string;
  readonly sourceCommit: string;
  readonly candidateDigest: string;
  /** Mesmo conjunto do candidate; arquivo local não é prova de promoção. */
  readonly artifacts: readonly HistoryArtifact[];
};

/** Verificação autorizada de um artefato já publicado (Registry/MinIO). */
export type PublishedArtifactVerifier = (artifact: PlanArtifact) => Promise<void> | void;

export type CandidateVerification = {
  /** Diretório do bundle local; obrigatório quando o plano declara `file`. */
  readonly bundle?: string;
  /**
   * Verificador autorizado dos objetos publicados. Obrigatório para artefato
   * sem `file`; falhar ou estar ausente recusa o candidate.
   */
  readonly verifyPublished?: PublishedArtifactVerifier;
};

export class FlowPlanError extends Error {
  override readonly name = 'FlowPlanError';
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const PRODUCT = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const URI = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;

const CANDIDATE_KEYS = ['schema', 'product', 'version', 'sourceCommit', 'artifacts'] as const;
const PROMOTION_KEYS = [
  'schema', 'product', 'version', 'sourceCommit', 'candidateDigest', 'artifacts',
] as const;
const ARTIFACT_KEYS = ['kind', 'name', 'uri', 'digest', 'file'] as const;
const HISTORY_ARTIFACT_KEYS = ['kind', 'name', 'uri', 'digest'] as const;
const AUTHORIZATION_KEYS = ['candidateDigest', 'sourceCommit', 'reference', 'artifacts'] as const;

function record(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FlowPlanError(`${label}: deve ser um objeto`);
  }
  return raw as Record<string, unknown>;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length > 0) {
    throw new FlowPlanError(`${label}: campo não suportado: ${extra.join(', ')}`);
  }
}

function text(value: unknown, label: string, maxLength = 200): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    throw new FlowPlanError(`${label}: texto obrigatório de até ${maxLength} caracteres`);
  }
  return value;
}

function artifact(raw: unknown, label: string, allowFile: boolean): PlanArtifact {
  const item = record(raw, label);
  onlyKeys(item, allowFile ? ARTIFACT_KEYS : HISTORY_ARTIFACT_KEYS, label);
  const kind = text(item.kind, `${label}.kind`, 64);
  const name = text(item.name, `${label}.name`, 128);
  const digest = text(item.digest, `${label}.digest`, 71);
  if (!DIGEST.test(digest)) throw new FlowPlanError(`${label}.digest deve ser sha256: com 64 hex`);
  let uri: string | undefined;
  if (item.uri !== undefined) {
    uri = text(item.uri, `${label}.uri`, 512);
    if (!URI.test(uri)) throw new FlowPlanError(`${label}.uri inválida`);
  }
  let file: string | undefined;
  if (allowFile && item.file !== undefined) {
    file = text(item.file, `${label}.file`, 512);
    const normalized = normalize(file);
    if (isAbsolute(file) || file.includes('\\') || file.includes('\0')
      || normalized === '..' || normalized.startsWith(`..${sep}`)
      || normalized.split(sep).includes('..')) {
      throw new FlowPlanError(`${label}.file deve ser caminho relativo dentro do bundle`);
    }
  }
  return { kind, name, ...(uri === undefined ? {} : { uri }), digest, ...(file === undefined ? {} : { file }) };
}

function artifacts(raw: unknown, label: string, allowFile: boolean): readonly PlanArtifact[] {
  if (!Array.isArray(raw)) throw new FlowPlanError(`${label}.artifacts deve ser lista`);
  const items = raw.map((entry, index) => artifact(entry, `${label}.artifacts[${index}]`, allowFile));
  const keys = new Set<string>();
  const names = new Set<string>();
  for (const item of items) {
    const key = `${item.kind}:${item.name}`;
    if (keys.has(key)) throw new FlowPlanError(`${label}: artefato duplicado ${key}`);
    keys.add(key);
    if (names.has(item.name)) {
      throw new FlowPlanError(`${label}: nome de artefato repetido entre kinds: ${item.name}`);
    }
    names.add(item.name);
  }
  return items;
}

/** Artefatos de autorização/promoção não aceitam arquivo local como prova. */
function historyArtifacts(raw: unknown, label: string): readonly HistoryArtifact[] {
  return artifacts(raw, label, false).map((item) => ({
    kind: item.kind,
    name: item.name,
    ...(item.uri === undefined ? {} : { uri: item.uri }),
    digest: item.digest,
  }));
}

function planBase(value: Record<string, unknown>, label: string): {
  product: string;
  version: string;
  sourceCommit: string;
} {
  if (value.schema !== 1) throw new FlowPlanError(`${label}.schema deve ser 1`);
  const product = text(value.product, `${label}.product`, 80);
  if (!PRODUCT.test(product)) throw new FlowPlanError(`${label}.product inválido`);
  const version = text(value.version, `${label}.version`, 80);
  const sourceCommit = text(value.sourceCommit, `${label}.sourceCommit`, 40);
  if (!COMMIT.test(sourceCommit)) {
    throw new FlowPlanError(`${label}.sourceCommit deve ser SHA completo de 40 hex minúsculos`);
  }
  return { product, version, sourceCommit };
}

function parsedVersion(version: string, label: string): ReturnType<typeof parseVersion> {
  try {
    return parseVersion(version);
  } catch (error) {
    throw new FlowPlanError(`${label}: ${error instanceof Error ? error.message : 'versão inválida'}`);
  }
}

export function parseCandidatePlan(raw: unknown, label = 'plano candidate'): CandidatePlan {
  const value = record(raw, label);
  onlyKeys(value, CANDIDATE_KEYS, label);
  const base = planBase(value, label);
  const parsed = parsedVersion(base.version, `${label}.version`);
  if (parsed.rc === null) {
    throw new FlowPlanError(`${label}.version deve ser candidate no formato estrito YYYY.MM.DD-rcNN`);
  }
  if (formatVersion(parsed, 'strict') !== base.version) {
    throw new FlowPlanError(`${label}.version deve usar o formato estrito YYYY.MM.DD-rcNN`);
  }
  return { schema: 1, ...base, artifacts: artifacts(value.artifacts, label, true) };
}

export function parsePromotionPlan(raw: unknown, label = 'plano de promoção'): PromotionPlan {
  const value = record(raw, label);
  onlyKeys(value, PROMOTION_KEYS, label);
  const base = planBase(value, label);
  const parsed = parsedVersion(base.version, `${label}.version`);
  if (parsed.rc !== null) {
    throw new FlowPlanError(`${label}.version deve ser final, sem RC`);
  }
  if (formatVersion(parsed, 'final') !== base.version) {
    throw new FlowPlanError(`${label}.version deve usar o formato YYYY.MM.DD`);
  }
  const candidateDigest = text(value.candidateDigest, `${label}.candidateDigest`, 71);
  if (!DIGEST.test(candidateDigest)) {
    throw new FlowPlanError(`${label}.candidateDigest deve ser sha256: com 64 hex`);
  }
  return {
    schema: 1,
    ...base,
    candidateDigest,
    artifacts: historyArtifacts(value.artifacts, label),
  };
}

/** Lê a autorização externa já verificada pelo chamador, sem ampliá-la. */
function authorizationOf(raw: unknown): PromotionAuthorization {
  const value = record(raw, 'autorização');
  onlyKeys(value, AUTHORIZATION_KEYS, 'autorização');
  const candidateDigest = text(value.candidateDigest, 'autorização.candidateDigest', 71);
  if (!DIGEST.test(candidateDigest)) {
    throw new FlowPlanError('autorização.candidateDigest deve ser sha256: com 64 hex');
  }
  const sourceCommit = text(value.sourceCommit, 'autorização.sourceCommit', 40);
  if (!COMMIT.test(sourceCommit)) {
    throw new FlowPlanError('autorização.sourceCommit deve ser SHA completo de 40 hex minúsculos');
  }
  return {
    candidateDigest,
    sourceCommit,
    reference: text(value.reference, 'autorização.reference', 200),
    artifacts: historyArtifacts(value.artifacts, 'autorização'),
  };
}

/**
 * Verificação dos artefatos declarados. Não consulta Registry nem rede.
 * Arquivo local é conferido por hash; objeto publicado exige verificador
 * autorizado. Um digest apenas declarado nunca é aceito como prova.
 */
export async function verifyPlanArtifacts(
  artifacts: readonly PlanArtifact[],
  verification: CandidateVerification = {},
): Promise<void> {
  for (const item of artifacts) {
    if (item.file !== undefined) {
      if (verification.bundle === undefined) {
        throw new FlowPlanError(`artefato ${item.name} declara file; informe o bundle para verificar`);
      }
      const root = resolve(verification.bundle);
      const path = resolve(root, item.file);
      if (!path.startsWith(`${root}${sep}`)) {
        throw new FlowPlanError(`arquivo do artefato ${item.name} sai do bundle`);
      }
      let data: Buffer;
      try {
        data = readFileSync(path);
      } catch {
        throw new FlowPlanError(`arquivo do artefato ${item.name} não encontrado no bundle`);
      }
      const digest = `sha256:${createHash('sha256').update(data).digest('hex')}`;
      if (digest !== item.digest) {
        throw new FlowPlanError(`digest do artefato ${item.name} diverge do arquivo do bundle`);
      }
      continue;
    }
    if (verification.verifyPublished === undefined) {
      throw new FlowPlanError(
        `artefato ${item.name} não declara arquivo; exige verificador autorizado do objeto publicado`,
      );
    }
    try {
      await verification.verifyPublished(item);
    } catch (error) {
      throw new FlowPlanError(
        `verificação do artefato ${item.name} falhou: ${error instanceof Error ? error.message : 'recusada'}`,
      );
    }
  }
}

export function toHistoryArtifacts(artifacts: readonly PlanArtifact[]): HistoryArtifact[] {
  return artifacts.map((item) => ({
    kind: item.kind,
    name: item.name,
    ...(item.uri === undefined ? {} : { uri: item.uri }),
    digest: item.digest,
  }));
}

/** QA: verifica o bundle/objetos publicados e registra o candidate via CAS. */
export async function recordCandidate(
  flow: ReleaseFlow,
  plan: CandidatePlan,
  verification: CandidateVerification = {},
): Promise<CommitResult> {
  if (flow.product !== plan.product) {
    throw new FlowPlanError(
      `produto do plano (${plan.product}) diverge do histórico do fluxo (${flow.product})`,
    );
  }
  if (plan.artifacts.length === 0) {
    throw new FlowPlanError(
      'conjunto vazio exige receita autorizada sem artefatos; vínculo indisponível, recusando (falha fechada)',
    );
  }
  return flow.candidate({
    version: plan.version,
    sourceCommit: plan.sourceCommit,
    // Idempotência por versão+commit: RC distintos no mesmo commit não colidem.
    operationId: `qa:${plan.version}:${plan.sourceCommit}`,
    artifacts: toHistoryArtifacts(plan.artifacts),
    verify: () => verifyPlanArtifacts(plan.artifacts, verification),
  });
}

/**
 * MAIN: lê o candidate já registrado e promove com os mesmos artefatos, sem
 * rebuild. A autorização é argumento obrigatório e independente do plano; o
 * plano não consegue se autoaprovar.
 */
export async function recordPromotion(
  history: HistoryStore,
  flow: ReleaseFlow,
  plan: PromotionPlan,
  authorization: PromotionAuthorization,
  now?: Date,
): Promise<CommitResult> {
  if (history.product !== plan.product) {
    throw new FlowPlanError(
      `produto do plano (${plan.product}) diverge do histórico de origem (${history.product})`,
    );
  }
  if (flow.product !== plan.product) {
    throw new FlowPlanError(
      `produto do plano (${plan.product}) diverge do histórico do fluxo (${flow.product})`,
    );
  }
  if (plan.artifacts.length === 0) {
    throw new FlowPlanError(
      'conjunto vazio exige receita autorizada sem artefatos; vínculo indisponível, recusando (falha fechada)',
    );
  }
  const evidence = authorizationOf(authorization);
  if (evidence.candidateDigest !== plan.candidateDigest) {
    throw new FlowPlanError('autorização não aponta para o candidate do plano');
  }
  if (evidence.sourceCommit !== plan.sourceCommit) {
    throw new FlowPlanError('commit da autorização diverge do plano');
  }
  let candidate: HistoryEvent;
  try {
    candidate = await history.readRecord(plan.candidateDigest);
  } catch (error) {
    throw new FlowPlanError(error instanceof Error ? error.message : 'candidate ausente no histórico');
  }
  if (candidate.kind !== 'candidate-published') {
    throw new FlowPlanError(`registro ${plan.candidateDigest} não é um candidate publicado`);
  }
  if (candidate.product !== plan.product) {
    throw new FlowPlanError('produto do plano diverge do candidate registrado');
  }
  if (candidate.sourceCommit !== plan.sourceCommit) {
    throw new FlowPlanError('commit do plano diverge do candidate registrado');
  }
  if (!sameArtifacts(candidate.artifacts, plan.artifacts)) {
    throw new FlowPlanError('conjunto declarado no plano diverge do candidate registrado');
  }
  if (!sameArtifacts(candidate.artifacts, evidence.artifacts)) {
    throw new FlowPlanError('conjunto autorizado diverge do candidate registrado');
  }
  const stable: StateRecord = {
    state: 'PRODUCTION_PREPARED',
    product: plan.product,
    version: plan.version,
    commit: plan.sourceCommit,
    artifacts: plan.artifacts.map((item) => ({ name: item.name, digest: item.digest })),
  };
  return flow.promote({
    candidateDigest: plan.candidateDigest,
    authorization: evidence,
    stable,
    ...(now === undefined ? {} : { now }),
  });
}
