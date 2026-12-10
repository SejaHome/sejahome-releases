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
 *   - os códigos e as mensagens são os mesmos do instalador:
 *     `metadata-version-invalid`, `metadata-invalid`, `metadata-root-invalid`,
 *     `metadata-target-invalid` e `metadata-target-mismatch`.
 */

import { accessSync, constants as fsConstants, existsSync, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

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
