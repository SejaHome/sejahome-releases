#!/usr/bin/env node
/**
 * stack-installed-metadata.mjs — construção, alvo e escrita do metadado da
 * versão instalada do apply standard QA/PROD.
 *
 * Extraído de `stack-install-check.mjs` sem mudança de comportamento para
 * permitir o reuso no modo recibo/verify. Este helper não adquire lock, não
 * executa comando, não faz rede e não lê ambiente: as APIs `dist` e os
 * caminhos são injetados pelo chamador, que continua responsável por compor a
 * leitura + escrita sob o lock exclusivo do destino.
 *
 * Contrato:
 *   - `buildInstalledMetadata` deriva a versão canônica do texto oficial do
 *     manifesto (`strict` em qa, `final` em prod), valida o metadado completo
 *     e devolve `null` quando o ambiente é vazio (fluxo legado intocado);
 *   - `installedMetadataTarget` resolve `config-root/version.json` no
 *     diretório real, exige root absoluto, existente, diretório e gravável e
 *     só aceita `version.json` anterior que seja arquivo regular sem symlink,
 *     metadado válido e do mesmo ambiente. Nada é criado aqui;
 *   - `writeInstalledMetadata` delega a escrita atômica a
 *     `api.writeInstalledVersion`, que valida, grava temporário no mesmo
 *     diretório, faz `fsync` e substitui por `rename`, removendo o temporário
 *     em qualquer falha;
 *   - `preparePublicInstalledMetadata` projeta o metadado pela API oficial
 *     (`api.publicInstalledVersion`) e valida, sem efeitos, o marcador público
 *     em `volumesRoot + publicIdentity`: raiz absoluta e real, identidade
 *     relativa revalidada (defesa em profundidade), nenhum symlink em nenhum
 *     componente e destino final regular ou ausente, respeitando o layout
 *     declarado (diretórios intermediários já publicados);
 *   - `writePublicInstalledMetadata` grava os bytes preparados de forma
 *     atômica com modo público `0644`, revisando o caminho antes do `rename`.
 *     O backup e a orquestração pertencem ao chamador;
 *   - `verifyPublicInstalledMetadata` compara o arquivo com os bytes esperados,
 *     sem expor conteúdo nas mensagens de erro;
 *   - os códigos e as mensagens são os mesmos do instalador:
 *     `metadata-version-invalid`, `metadata-invalid`, `metadata-root-invalid`,
 *     `metadata-target-invalid` e `metadata-target-mismatch`; o marcador
 *     público usa a família `metadata-public-*`.
 */

import { randomBytes } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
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
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export class MetadataError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'MetadataError';
    this.code = code;
  }
}

/**
 * @typedef {Readonly<{
 *   formatVersion: (version: unknown, format?: string) => string,
 *   parseVersion: (text: string) => unknown,
 *   validateInstalledVersion: (raw: unknown, options?: { label?: string }) => unknown,
 *   readInstalledVersion: (file: string) => { environment?: string },
 *   writeInstalledVersion: (file: string, value: unknown) => unknown,
 *   publicInstalledVersion: (value: unknown) => unknown,
 * }>} InstalledMetadataApi
 */

/**
 * @typedef {{ readonly name: string, readonly digest: string }} ReleaseArtifact
 */

/**
 * Identidade instalada do apply standard QA/PROD. O ambiente declarado só
 * escolhe o formato da versão; nenhum texto de ambiente autentica o alvo. Sem
 * ambiente declarado o metadado não existe e o fluxo legado segue intocado.
 *
 * @param {InstalledMetadataApi} api
 * @param {Readonly<{
 *   environment: string,
 *   version: string,
 *   commit: string,
 *   artifacts: readonly ReleaseArtifact[],
 * }>} input
 * @returns {unknown | null}
 */
export function buildInstalledMetadata(api, input) {
  const { environment, version, commit, artifacts } = input;
  if (environment === '') return null;

  let canonical;
  try {
    canonical = api.formatVersion(
      api.parseVersion(version),
      environment === 'qa' ? 'strict' : 'final',
    );
  } catch {
    throw new MetadataError(
      'metadata-version-invalid',
      `versão ${version} não é ${environment === 'qa' ? 'candidate' : 'final'} publicável`,
    );
  }

  let metadata;
  try {
    metadata = api.validateInstalledVersion(
      {
        schema: 1,
        environment,
        version: canonical,
        commit,
        artifacts: artifacts.map(({ name, digest }) => ({ name, digest })),
      },
      { label: 'metadado instalado' },
    );
  } catch {
    throw new MetadataError('metadata-invalid', 'metadado de versão instalada inválido no manifesto');
  }
  return metadata;
}

/**
 * Alvo aprovado do metadado: `version.json` diretamente no config-root real.
 * O root precisa ser absoluto, existir como diretório real (symlink de root é
 * resolvido, não usado) e ser gravável; um `version.json` anterior só é aceito
 * se for arquivo regular sem symlink, metadado válido do mesmo ambiente.
 * Nada é criado aqui.
 *
 * @param {InstalledMetadataApi} api
 * @param {Readonly<{ configRoot: string | undefined, environment: string }>} input
 * @returns {string}
 */
export function installedMetadataTarget(api, input) {
  const { configRoot, environment } = input;
  if (typeof configRoot !== 'string' || !isAbsolute(configRoot)) {
    throw new MetadataError('metadata-root-invalid', 'config-root do metadado precisa ser absoluto');
  }

  let real;
  try {
    real = realpathSync(configRoot);
  } catch {
    throw new MetadataError('metadata-root-invalid', 'config-root do metadado não existe');
  }
  if (!lstatSync(real).isDirectory()) {
    throw new MetadataError('metadata-root-invalid', 'config-root do metadado não é diretório');
  }
  try {
    accessSync(real, fsConstants.W_OK);
  } catch {
    throw new MetadataError('metadata-root-invalid', 'config-root do metadado não é gravável');
  }

  const target = join(real, 'version.json');
  if (!existsSync(target)) return target;

  let info;
  try {
    info = lstatSync(target);
  } catch {
    throw new MetadataError('metadata-target-invalid', 'version.json existente não pôde ser inspecionado');
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new MetadataError('metadata-target-invalid', 'version.json existente não é arquivo regular');
  }

  let previous;
  try {
    previous = api.readInstalledVersion(target);
  } catch {
    throw new MetadataError('metadata-target-invalid', 'version.json existente não é metadado válido');
  }
  if (previous.environment !== environment) {
    throw new MetadataError(
      'metadata-target-mismatch',
      'version.json existente pertence a outro ambiente',
    );
  }
  return target;
}

/**
 * Grava o metadado no alvo aprovado de forma atômica. A validação e a
 * substituição por `rename` ficam em `api.writeInstalledVersion`; o chamador
 * garante o lock do destino.
 *
 * @param {InstalledMetadataApi} api
 * @param {string} target
 * @param {unknown} metadata
 * @returns {unknown}
 */
export function writeInstalledMetadata(api, target, metadata) {
  return api.writeInstalledVersion(target, metadata);
}

const PUBLIC_IDENTITY_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/version\.json$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

/**
 * Marcador público preparado: destino absoluto já inspecionado e os bytes
 * canônicos da projeção oficial. Nada foi escrito por `prepare`.
 *
 * @typedef {Readonly<{
 *   volumesRoot: string,
 *   publicIdentity: string,
 *   target: string,
 *   bytes: Buffer,
 * }>} PublicInstalledMetadataPlan
 */

/**
 * Revalida a identidade relativa do marcador público. A mesma forma já é
 * verificada em `src/stack-product.ts`; aqui é defesa em profundidade, porque
 * o caminho chega por configuração e será resolvido contra `volumesRoot`.
 *
 * @param {unknown} publicIdentity
 * @returns {string}
 */
function validatePublicIdentity(publicIdentity) {
  const invalid = (message) => new MetadataError('metadata-public-identity-invalid', message);
  if (typeof publicIdentity !== 'string' || publicIdentity.length === 0) {
    throw invalid('identidade pública precisa ser caminho relativo');
  }
  if (publicIdentity.startsWith('/') || /^[A-Za-z]:/.test(publicIdentity)) {
    throw invalid('identidade pública precisa ser relativa à raiz de volumes');
  }
  if (publicIdentity.includes('\\') || CONTROL_CHARACTER_PATTERN.test(publicIdentity)) {
    throw invalid('identidade pública só aceita barras e nenhum caractere de controle');
  }
  const segments = publicIdentity.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw invalid('identidade pública não pode ter segmento vazio, "." ou ".."');
  }
  if (!PUBLIC_IDENTITY_PATTERN.test(publicIdentity)) {
    throw invalid('identidade pública precisa terminar em /version.json com segmentos A-Za-z0-9._-');
  }
  if (segments.includes('volumes')) {
    throw invalid('identidade pública é relativa à raiz volumes e não declara o segmento');
  }
  return publicIdentity;
}

/**
 * Confere a raiz do marcador: absoluta, existente, diretório real e não
 * symlink. Nada é criado.
 *
 * @param {unknown} volumesRoot
 * @returns {string}
 */
function inspectPublicRoot(volumesRoot) {
  if (typeof volumesRoot !== 'string' || !isAbsolute(volumesRoot)) {
    throw new MetadataError('metadata-public-root-invalid', 'raiz de volumes do marcador precisa ser absoluta');
  }
  const root = resolve(volumesRoot);
  let info;
  try {
    info = lstatSync(root);
  } catch {
    throw new MetadataError('metadata-public-root-invalid', 'raiz de volumes do marcador não existe');
  }
  if (info.isSymbolicLink()) {
    throw new MetadataError('metadata-public-symlink', 'raiz de volumes não pode ser symlink');
  }
  if (!info.isDirectory()) {
    throw new MetadataError('metadata-public-root-invalid', 'raiz de volumes do marcador não é diretório');
  }
  return root;
}

/**
 * Percorre o caminho relativo abaixo da raiz sem seguir symlink. Componentes
 * intermediários precisam existir como diretórios reais (layout já publicado);
 * o destino final pode estar ausente ou ser arquivo regular. Nada é criado.
 *
 * @param {string} root
 * @param {string} publicIdentity
 * @param {string} target
 */
function inspectPublicTarget(root, publicIdentity, target) {
  const segments = publicIdentity.split('/');
  let current = root;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    const last = index === segments.length - 1;
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
        if (last) return;
        throw new MetadataError(
          'metadata-public-target-invalid',
          'árvore declarada da identidade pública ausente no layout',
        );
      }
      throw new MetadataError(
        'metadata-public-target-invalid',
        'caminho da identidade pública não pôde ser inspecionado',
      );
    }
    if (info.isSymbolicLink()) {
      throw new MetadataError('metadata-public-symlink', 'caminho da identidade pública não pode conter symlink');
    }
    if (last) {
      if (!info.isFile()) {
        throw new MetadataError(
          'metadata-public-target-invalid',
          'marcador público existente não é arquivo regular',
        );
      }
      return;
    }
    if (!info.isDirectory()) {
      throw new MetadataError(
        'metadata-public-target-invalid',
        'componente do caminho público não é diretório',
      );
    }
  }
  if (current !== target) {
    throw new MetadataError('metadata-public-target-invalid', 'destino público diverge do layout');
  }
}

/**
 * Prepara a projeção oficial do metadado instalado sem efeitos: valida a raiz,
 * revalida a identidade relativa, inspeciona o caminho (sem symlink, destino
 * regular ou ausente) e serializa `api.publicInstalledVersion(metadata)`.
 *
 * @param {InstalledMetadataApi} api
 * @param {Readonly<{
 *   volumesRoot: string,
 *   publicIdentity: string,
 *   metadata: unknown,
 * }>} input
 * @returns {PublicInstalledMetadataPlan}
 */
export function preparePublicInstalledMetadata(api, input) {
  const { volumesRoot, publicIdentity, metadata } = input;
  const identity = validatePublicIdentity(publicIdentity);
  const root = inspectPublicRoot(volumesRoot);
  const target = resolve(root, identity);
  if (target === root || !target.startsWith(`${root}/`)) {
    throw new MetadataError('metadata-public-identity-invalid', 'identidade pública escapa da raiz de volumes');
  }
  inspectPublicTarget(root, identity, target);

  try {
    accessSync(dirname(target), fsConstants.W_OK);
  } catch {
    throw new MetadataError('metadata-public-target-invalid', 'diretório do marcador público não é gravável');
  }

  let projection;
  try {
    projection = api.publicInstalledVersion(metadata);
  } catch {
    throw new MetadataError('metadata-public-projection-invalid', 'metadado instalado não pôde ser projetado');
  }
  const bytes = Buffer.from(`${JSON.stringify(projection, null, 2)}\n`, 'utf8');
  return Object.freeze({ volumesRoot: root, publicIdentity: identity, target, bytes });
}

/**
 * Grava o marcador público preparado de forma atômica, com modo público
 * `0644`: temporário exclusivo no diretório do destino, `fsync` e `rename`.
 * O caminho é reinspecionado antes do `rename` para não substituir symlink ou
 * tipo inesperado criado depois da preparação. Backup e lock são do chamador.
 *
 * @param {PublicInstalledMetadataPlan} plan
 * @returns {void}
 */
export function writePublicInstalledMetadata(plan) {
  const { volumesRoot, publicIdentity, target, bytes } = plan;
  inspectPublicTarget(volumesRoot, publicIdentity, target);

  const temporary = join(
    dirname(target),
    `.${basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  let descriptor;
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
    if (error instanceof MetadataError) throw error;
    throw new MetadataError(
      'metadata-public-write-failed',
      'falha ao gravar marcador público de forma atômica; conteúdo anterior preservado ou ausente',
    );
  }
}

/**
 * Verifica por bytes se o marcador público publicado é exatamente a projeção
 * esperada. O arquivo é aberto sem seguir symlink e precisa ser regular. As
 * mensagens nunca incluem o conteúdo do arquivo ou da projeção.
 *
 * @param {PublicInstalledMetadataPlan} plan
 * @returns {void}
 */
export function verifyPublicInstalledMetadata(plan) {
  const { volumesRoot, publicIdentity, target, bytes } = plan;
  inspectPublicTarget(volumesRoot, publicIdentity, target);

  let descriptor;
  try {
    descriptor = openSync(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    throw new MetadataError('metadata-public-mismatch', 'marcador público ausente ou ilegível');
  }

  let actual;
  try {
    if (!fstatSync(descriptor).isFile()) {
      throw new MetadataError('metadata-public-mismatch', 'marcador público não é arquivo regular');
    }
    actual = readFileSync(descriptor);
  } catch (error) {
    if (error instanceof MetadataError) throw error;
    throw new MetadataError('metadata-public-mismatch', 'marcador público não pôde ser lido');
  } finally {
    closeSync(descriptor);
  }

  if (actual.length !== bytes.length || !actual.equals(bytes)) {
    throw new MetadataError('metadata-public-mismatch', 'marcador público não corresponde à projeção esperada');
  }
}
