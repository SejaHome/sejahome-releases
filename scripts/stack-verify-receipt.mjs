#!/usr/bin/env node
/**
 * stack-verify-receipt.mjs — verifica os alvos aplicados a partir do recibo
 * privado e só então avança o recibo para `verified`.
 *
 * Recebe o diretório do recibo, o digest esperado da execução, `configRoot`
 * local opcional e o executável Compose já resolvido. O diretório, o recibo e
 * a árvore são validados antes de qualquer render:
 *   - o recibo é lido pelo helper de recibo, que exige staging privado, arquivo
 *     regular 0600 e conteúdo fechado; este módulo exige estágio `applied` e
 *     digest igual ao esperado;
 *   - a árvore precisa ser o caminho canônico de um diretório real, sem
 *     symlink, pertencente ao uid da execução e privado (sem grupo/outros);
 *   - `release/stacks.yaml` é lido dentro dessa árvore, sem symlink, e a
 *     identidade de árvore/arquivo é conferida antes e depois do render e da
 *     verificação. Substituição detectada bloqueia a transição;
 *   - o manifesto é validado pelo módulo de produto em `dist`; `release`,
 *     `compose` e `env` continuam relativos ao artefato.
 *
 * O render usa `renderStackTargetsWithPlan` e a verificação usa
 * `verifyStackTargets` com exatamente os IDs de `applied`, na ordem do recibo.
 * Nenhuma outra lista de IDs é aceita. O recibo só é avançado por
 * `markReceiptVerified` depois que render, verificação e os passos opcionais
 * abaixo concluem; qualquer erro nesses passos mantém o recibo em `applied`.
 *
 * Opções opcionais, retrocompatíveis (string vazia equivale a ausente):
 *   - `composeDir` absoluto: copia o Compose de cada ID aplicado de
 *     `tree/<entry.compose>` para `composeDir/<id>.yaml` (mkdir recursivo, sem
 *     symlink, origem canônica dentro da árvore) e confere cada `files` de
 *     `release/stacks.yaml` contra `dirname(composeDir)/volumes/<target>` por
 *     sha256, recusando ausente, symlink ou divergente; extras não são
 *     enumerados nem apagados;
 *   - `environment` (`qa`|`prod`): exige `composeDir`, `configRoot` absoluto
 *     e `manifest`, validados em `readOptionalTargets` antes de qualquer
 *     render, verificação ou cópia; carrega `manifest` e grava `version.json`
 *     em `configRoot` pelo helper de metadado;
 *   - `manifest` absoluto, arquivo regular sem symlink: exigido para
 *     gravar o metadado.
 *
 * Identidade pública (`publicIdentity` de `release/stacks.yaml`):
 *   - quando declarada, o marcador `volumesRoot + publicIdentity` é preparado
 *     pela projeção oficial (`api.publicInstalledVersion`) e verificado por
 *     bytes ANTES de gravar o metadado instalado; ausente, divergente ou
 *     symlink bloqueiam a escrita e mantêm o recibo em `applied`;
 *   - `volumesRoot` é `dirname(composeDir)/volumes`, o mesmo layout usado na
 *     publicação de `files` e no backup; nada é criado por esta etapa;
 *   - sem `publicIdentity` declarado não há marcador a verificar e o
 *     comportamento anterior é preservado, sem inventar identidade;
 *   - o vínculo digest↔árvore é o já existente no fluxo de apply: o bundle é
 *     extraído conferindo `sha256` contra o digest declarado e o recibo
 *     registra esse mesmo digest e a árvore extraída, de onde este módulo lê
 *     `release/stacks.yaml`. Este módulo não recalcula o bundle.
 *
 * Limites:
 *   - `configRoot` é repassado como opção explícita ao render, preservando o
 *     modo local mesmo quando o valor é `undefined`; manifesto com `env`
 *     declarado exige `configRoot` válido; sem `environment`, o valor bruto
 *     recebido continua sendo repassado sem nova validação;
 *   - plano, ambiente, renders, conteúdo de arquivos e stdout/stderr do
 *     Compose não são devolvidos nem registrados; o retorno é apenas o recibo
 *     já em `verified` e os erros usam códigos `verify-receipt-*` sanitizados;
 *   - a estabilidade cobre a raiz e `release/stacks.yaml`, não o conteúdo de
 *     todos os arquivos Compose referenciados;
 *   - não aplica, não grava catálogo, não adquire lock, não faz SSH/rede e não
 *     é chamado pelo instalador ou workflow neste recorte;
 *   - requer `pnpm build` para os módulos em `dist`.
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { parse as parseYaml } from 'yaml';

import {
  buildInstalledMetadata,
  installedMetadataTarget,
  preparePublicInstalledMetadata,
  verifyPublicInstalledMetadata,
  writeInstalledMetadata,
} from './stack-installed-metadata.mjs';
import {
  markReceiptVerified,
  readReceipt,
} from './stack-target-receipt.mjs';
import { renderStackTargetsWithPlan } from './stack-target-render.mjs';
import { verifyStackTargets } from './stack-target-verify.mjs';

const MAX_MANIFEST_BYTES = 1024 * 1024;
const PRIVATE_MASK = 0o077;
const DIGEST_PATTERN = /^(?:sha256:)?([0-9a-f]{64})$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F]/;
const METADATA_CODE_PATTERN = /^metadata-([a-z0-9-]+)$/;

const ALLOWED_OPTIONS = new Set([
  'dir',
  'digest',
  'configRoot',
  'compose',
  'timeoutMs',
  'maxOutputBytes',
  'composeDir',
  'environment',
  'manifest',
]);

/**
 * Erro seguro da verificação por recibo. `message` nunca inclui ambiente,
 * conteúdo de arquivo, render ou saída do Compose.
 */
export class StackVerifyReceiptError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ id?: string }} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StackVerifyReceiptError';
    this.code = code;
    if (details.id !== undefined) this.id = details.id;
  }
}

/** @param {string} code @param {string} message @param {{ id?: string }} [details] @returns {never} */
function fail(code, message, details = {}) {
  throw new StackVerifyReceiptError(code, message, details);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @type {Promise<{ validateStackProduct: (raw: unknown, options?: { label?: string }) => object }> | undefined} */
let validatorPromise;

function loadValidator() {
  if (validatorPromise === undefined) {
    const url = new URL('../dist/src/stack-product.js', import.meta.url);
    validatorPromise = import(url.href).catch(() => {
      validatorPromise = undefined;
      throw new StackVerifyReceiptError(
        'verify-receipt-validator-unavailable',
        'módulo dist de stacks indisponível; execute pnpm build antes da verificação',
      );
    });
  }
  return validatorPromise;
}

/** @type {Promise<{ loadManifestFile: (path: string, options?: { label?: string }) => object }> | undefined} */
let manifestLoaderPromise;

function loadManifestLoader() {
  if (manifestLoaderPromise === undefined) {
    const url = new URL('../dist/src/manifest.js', import.meta.url);
    manifestLoaderPromise = import(url.href).catch(() => {
      manifestLoaderPromise = undefined;
      throw new StackVerifyReceiptError(
        'verify-receipt-manifest-loader-unavailable',
        'módulo dist de manifesto indisponível; execute pnpm build antes da verificação',
      );
    });
  }
  return manifestLoaderPromise;
}

/** @type {Promise<{
 *   parseVersion: (text: string) => unknown,
 *   formatVersion: (version: unknown, format?: string) => string,
 *   validateInstalledVersion: (raw: unknown, options?: { label?: string }) => unknown,
 *   readInstalledVersion: (file: string) => { environment?: string },
 *   writeInstalledVersion: (file: string, value: unknown) => unknown,
 *   publicInstalledVersion: (value: unknown) => unknown,
 * }> | undefined} */
let metadataApiPromise;

function loadMetadataApi() {
  if (metadataApiPromise === undefined) {
    const versionUrl = new URL('../dist/src/version.js', import.meta.url);
    const installedUrl = new URL('../dist/src/installed-version.js', import.meta.url);
    metadataApiPromise = Promise.all([import(versionUrl.href), import(installedUrl.href)])
      .then(([version, installed]) => Object.freeze({
        parseVersion: version.parseVersion,
        formatVersion: version.formatVersion,
        validateInstalledVersion: installed.validateInstalledVersion,
        readInstalledVersion: installed.readInstalledVersion,
        writeInstalledVersion: installed.writeInstalledVersion,
        publicInstalledVersion: installed.publicInstalledVersion,
      }))
      .catch(() => {
        metadataApiPromise = undefined;
        throw new StackVerifyReceiptError(
          'verify-receipt-metadata-loader-unavailable',
          'módulos dist de versão instalada indisponíveis; execute pnpm build antes da verificação',
        );
      });
  }
  return metadataApiPromise;
}

/**
 * Verifica somente os alvos aplicados registrados no recibo e avança o recibo
 * de `applied` para `verified` ao final.
 *
 * @param {{
 *   dir: string,
 *   digest: string,
 *   configRoot?: string,
 *   compose?: string,
 *   timeoutMs?: number,
 *   maxOutputBytes?: number,
 *   composeDir?: string,
 *   environment?: string,
 *   manifest?: string,
 * }} options
 * @returns {Promise<Readonly<{
 *   schema: number,
 *   digest: string,
 *   tree: string,
 *   applied: readonly string[],
 *   stage: 'verified',
 * }>>}
 */
export async function verifyReceiptTargets(options) {
  if (!isPlainObject(options)) {
    fail('verify-receipt-input-invalid', 'opções da verificação por recibo inválidas');
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTIONS.has(key)) {
      fail(
        'verify-receipt-external-not-allowed',
        'opção não aceita: estado, render ou callback externo é proibido',
      );
    }
  }
  for (const key of ALLOWED_OPTIONS) {
    if (typeof options[key] === 'function') {
      fail('verify-receipt-external-not-allowed', 'callback não é aceito na verificação por recibo');
    }
  }

  const expectedDigest = readDigest(options.digest);
  const optional = readOptionalTargets(options);
  const receipt = readReceipt({ dir: options.dir });
  if (receipt.stage !== 'applied') {
    fail(
      'verify-receipt-stage-invalid',
      `verificação exige recibo em applied, recibo está em ${receipt.stage}`,
    );
  }
  if (receipt.digest !== expectedDigest) {
    fail('verify-receipt-digest-mismatch', 'digest esperado diverge do digest do recibo');
  }

  const tree = readTrustedTree(receipt.tree);
  const manifest = await readManifest(tree);

  // Sem `environment`, o valor bruto de `configRoot` é repassado ao render como
  // antes. Com `environment`, já foi exigido absoluto em `readOptionalTargets`.
  const renderConfigRoot =
    optional.environment === undefined ? options.configRoot : optional.configRoot;

  let rendered;
  try {
    rendered = await renderStackTargetsWithPlan({
      manifest: manifest.value,
      root: tree.path,
      configRoot: renderConfigRoot,
      compose: options.compose,
      timeoutMs: options.timeoutMs,
      maxOutputBytes: options.maxOutputBytes,
    });
  } catch (error) {
    assertStable(tree, manifest);
    throw error;
  }

  assertStable(tree, manifest);

  try {
    await verifyStackTargets({
      plan: rendered.plan,
      renders: rendered.renders,
      appliedIds: receipt.applied,
      timeoutMs: options.timeoutMs,
      maxOutputBytes: options.maxOutputBytes,
    });
  } catch (error) {
    assertStable(tree, manifest);
    throw error;
  }

  assertStable(tree, manifest);

  try {
    await publishVerifiedTargets({
      tree,
      manifest,
      applied: receipt.applied,
      composeDir: optional.composeDir,
      environment: optional.environment,
      manifestPath: optional.manifestPath,
      configRoot: renderConfigRoot,
    });
  } catch (error) {
    assertStable(tree, manifest);
    throw error;
  }

  assertStable(tree, manifest);

  return markReceiptVerified({ dir: options.dir, verified: receipt.applied });
}

/**
 * Normaliza as opções opcionais da etapa pós-verificação. Recusa antes de
 * qualquer render para não publicar nada com combinação inválida.
 *
 * @param {Record<string, unknown>} options
 * @returns {Readonly<{
 *   composeDir: string | undefined,
 *   environment: 'qa' | 'prod' | undefined,
 *   manifestPath: string | undefined,
 *   configRoot: string | undefined,
 * }>}
 */
function readOptionalTargets(options) {
  const composeDir = readOptionalAbsolutePath(
    options.composeDir,
    'verify-receipt-compose-dir-invalid',
    'composeDir precisa ser caminho absoluto',
  );
  const manifestPath = readOptionalAbsolutePath(
    options.manifest,
    'verify-receipt-manifest-invalid',
    'manifest precisa ser caminho absoluto',
  );

  const environment = readEnvironment(options.environment);
  if (environment !== undefined && composeDir === undefined) {
    fail(
      'verify-receipt-compose-dir-required',
      'environment exige composeDir para publicar o Compose aplicado',
    );
  }
  if (environment !== undefined && manifestPath === undefined) {
    fail(
      'verify-receipt-manifest-required',
      'environment exige manifest para gravar o metadado instalado',
    );
  }
  if (manifestPath !== undefined) assertReleaseManifestPath(manifestPath);

  let configRoot;
  if (environment !== undefined) {
    configRoot = readOptionalAbsolutePath(
      options.configRoot,
      'verify-receipt-config-root-invalid',
      'configRoot precisa ser caminho absoluto quando environment é informado',
    );
    if (configRoot === undefined) {
      fail(
        'verify-receipt-config-root-required',
        'environment exige configRoot absoluto para gravar o metadado instalado',
      );
    }
  }

  return Object.freeze({ composeDir, environment, manifestPath, configRoot });
}

/** @param {unknown} value @param {string} code @param {string} message @returns {string | undefined} */
function readOptionalAbsolutePath(value, code, message) {
  if (value === undefined || value === '') return undefined;
  if (
    typeof value !== 'string' ||
    !isAbsolute(value) ||
    CONTROL_CHARACTER_PATTERN.test(value)
  ) {
    fail(code, message);
  }
  return value;
}

/** @param {unknown} value @returns {'qa' | 'prod' | undefined} */
function readEnvironment(value) {
  if (value === undefined || value === '') return undefined;
  if (value !== 'qa' && value !== 'prod') {
    fail('verify-receipt-environment-invalid', 'environment aceita apenas qa ou prod');
  }
  return value;
}

/** @param {string} value */
function assertReleaseManifestPath(value) {
  let info;
  try {
    info = lstatSync(value);
  } catch {
    fail('verify-receipt-manifest-invalid', 'manifest não existe ou não foi inspecionado');
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    fail('verify-receipt-manifest-invalid', 'manifest precisa ser arquivo regular sem symlink');
  }
  if (info.size > MAX_MANIFEST_BYTES) {
    fail('verify-receipt-manifest-invalid', 'manifest excede o tamanho permitido');
  }
  let canonical;
  try {
    canonical = realpathSync(value);
  } catch {
    fail('verify-receipt-manifest-invalid', 'manifest não é acessível');
  }
  if (canonical !== value) {
    fail('verify-receipt-manifest-invalid', 'manifest não é caminho canônico');
  }
}

/**
 * Executa, nesta ordem, cópia do Compose aplicado, conferência dos `files`
 * declarados e gravação do metadado instalado. Cada etapa ausente é ignorada.
 *
 * @param {{
 *   tree: ReturnType<typeof readTrustedTree>,
 *   manifest: Awaited<ReturnType<typeof readManifest>>,
 *   applied: readonly string[],
 *   composeDir: string | undefined,
 *   environment: 'qa' | 'prod' | undefined,
 *   manifestPath: string | undefined,
 *   configRoot: unknown,
 * }} input
 */
async function publishVerifiedTargets(input) {
  const { tree, manifest, applied, composeDir, environment, manifestPath, configRoot } = input;
  if (composeDir !== undefined) {
    copyAppliedCompose(tree, manifest, applied, composeDir);
    verifyDeclaredFiles(tree, manifest, composeDir);
  }
  if (environment !== undefined) {
    if (composeDir === undefined) {
      fail(
        'verify-receipt-compose-dir-required',
        'environment exige composeDir para verificar a identidade pública',
      );
    }
    await writeVerifiedMetadata({
      environment,
      manifestPath,
      configRoot,
      publicIdentity: manifest.value.publicIdentity,
      volumesRoot: join(dirname(composeDir), 'volumes'),
    });
  }
}

/**
 * @param {ReturnType<typeof readTrustedTree>} tree
 * @param {Awaited<ReturnType<typeof readManifest>>} manifest
 * @param {readonly string[]} applied
 * @param {string} composeDir
 */
function copyAppliedCompose(tree, manifest, applied, composeDir) {
  const byId = new Map(manifest.value.stacks.map((entry) => [entry.id, entry]));
  const directory = prepareComposeDir(composeDir);
  for (const id of applied) {
    const entry = byId.get(id);
    if (entry === undefined) {
      fail('verify-receipt-compose-invalid', 'ID aplicado não existe no manifesto de stacks', { id });
    }
    const source = join(tree.path, entry.compose);
    if (source === tree.path || !isInside(tree.path, source)) {
      fail('verify-receipt-compose-invalid', 'Compose do manifesto não pertence à árvore do recibo', { id });
    }
    let info;
    try {
      info = lstatSync(source);
    } catch {
      fail('verify-receipt-compose-missing', 'Compose do ID aplicado não existe na árvore', { id });
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      fail('verify-receipt-compose-invalid', 'Compose do ID aplicado precisa ser arquivo regular', { id });
    }
    let canonical;
    try {
      canonical = realpathSync(source);
    } catch {
      fail('verify-receipt-compose-invalid', 'Compose do ID aplicado não é acessível', { id });
    }
    if (canonical !== source || !isInside(tree.path, canonical)) {
      fail('verify-receipt-compose-invalid', 'Compose do ID aplicado não é caminho canônico', { id });
    }

    const target = join(directory, `${id}.yaml`);
    try {
      const existing = lstatSync(target);
      if (!existing.isFile() || existing.isSymbolicLink()) {
        fail('verify-receipt-compose-target-invalid', 'destino do Compose não é arquivo regular', { id });
      }
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
    try {
      copyFileSync(source, target);
      chmodSync(target, 0o644);
    } catch {
      fail('verify-receipt-compose-copy-failed', 'falha ao publicar o Compose verificado', { id });
    }
  }
}

/** @param {string} value @returns {string} */
function prepareComposeDir(value) {
  let info;
  try {
    info = lstatSync(value);
  } catch (error) {
    if (!isEnoent(error)) {
      fail('verify-receipt-compose-dir-invalid', 'composeDir não pôde ser inspecionado');
    }
    try {
      mkdirSync(value, { recursive: true, mode: 0o755 });
      info = lstatSync(value);
    } catch {
      fail('verify-receipt-compose-dir-invalid', 'composeDir não pôde ser criado');
    }
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    fail('verify-receipt-compose-dir-invalid', 'composeDir precisa ser diretório real sem symlink');
  }
  return value;
}

/**
 * Compara cada arquivo da origem declarada em `files` com o destino publicado
 * em `volumes/`. Não enumera nem remove conteúdo extra no destino.
 *
 * @param {ReturnType<typeof readTrustedTree>} tree
 * @param {Awaited<ReturnType<typeof readManifest>>} manifest
 * @param {string} composeDir
 */
function verifyDeclaredFiles(tree, manifest, composeDir) {
  const files = Array.isArray(manifest.value.files) ? manifest.value.files : [];
  if (files.length === 0) return;

  const volumesRoot = join(dirname(composeDir), 'volumes');
  for (const file of files) {
    const source = join(tree.path, file.source);
    if (source === tree.path || !isInside(tree.path, source)) {
      fail('verify-receipt-files-invalid', 'origem declarada não pertence à árvore do recibo');
    }
    let info;
    try {
      info = lstatSync(source);
    } catch (error) {
      if (isEnoent(error)) {
        fail('verify-receipt-files-source-missing', 'origem declarada não existe na árvore');
      }
      fail('verify-receipt-files-invalid', 'origem declarada não pôde ser inspecionada');
    }
    if (info.isSymbolicLink()) {
      fail('verify-receipt-files-symlink', 'symlink não é aceito na origem declarada');
    }
    let canonical;
    try {
      canonical = realpathSync(source);
    } catch {
      fail('verify-receipt-files-invalid', 'origem declarada não é acessível');
    }
    if (canonical !== source || !isInside(tree.path, canonical)) {
      fail('verify-receipt-files-invalid', 'origem declarada não é caminho canônico da árvore');
    }

    const target = resolve(volumesRoot, file.target);
    if (target === volumesRoot || !isInside(volumesRoot, target)) {
      fail('verify-receipt-files-invalid', 'destino declarado escapa da raiz de volumes');
    }
    compareFileTree(canonical, target);
  }
}

/** @param {string} source @param {string} target */
function compareFileTree(source, target) {
  let sourceInfo;
  try {
    sourceInfo = lstatSync(source);
  } catch {
    fail('verify-receipt-files-source-missing', 'origem declarada desapareceu durante a verificação');
  }
  if (sourceInfo.isSymbolicLink()) {
    fail('verify-receipt-files-symlink', 'symlink não é aceito na origem declarada');
  }

  let targetInfo;
  try {
    targetInfo = lstatSync(target);
  } catch (error) {
    if (isEnoent(error)) {
      fail('verify-receipt-files-missing', 'arquivo declarado não foi encontrado no destino');
    }
    fail('verify-receipt-files-target-invalid', 'destino declarado não pôde ser inspecionado');
  }
  if (targetInfo.isSymbolicLink()) {
    fail('verify-receipt-files-symlink', 'symlink não é aceito no destino declarado');
  }

  if (sourceInfo.isDirectory()) {
    if (!targetInfo.isDirectory()) {
      fail('verify-receipt-files-type', 'tipo da origem não corresponde ao destino declarado');
    }
    let names;
    try {
      names = readdirSync(source);
    } catch {
      fail('verify-receipt-files-invalid', 'origem declarada não pôde ser enumerada');
    }
    for (const name of names) {
      compareFileTree(join(source, name), join(target, name));
    }
    return;
  }

  if (!sourceInfo.isFile()) {
    fail('verify-receipt-files-invalid', 'tipo de origem não aceito na conferência');
  }
  if (!targetInfo.isFile()) {
    fail('verify-receipt-files-type', 'tipo da origem não corresponde ao destino declarado');
  }

  const sourceHash = hashFile(source);
  const targetHash = hashFile(target);
  if (sourceHash !== targetHash) {
    fail('verify-receipt-files-mismatch', 'conteúdo publicado diverge da origem declarada');
  }
}

/** @param {string} path @returns {string} */
function hashFile(path) {
  let content;
  try {
    content = readFileSync(path);
  } catch {
    fail('verify-receipt-files-invalid', 'arquivo declarado não pôde ser lido');
  }
  return createHash('sha256').update(content).digest('hex');
}

/**
 * @param {{
 *   environment: 'qa' | 'prod',
 *   manifestPath: string | undefined,
 *   configRoot: unknown,
 *   publicIdentity: string | undefined,
 *   volumesRoot: string,
 * }} input
 */
async function writeVerifiedMetadata(input) {
  const { environment, manifestPath, configRoot, publicIdentity, volumesRoot } = input;
  const loader = await loadManifestLoader();
  let release;
  try {
    release = loader.loadManifestFile(manifestPath, { label: 'release.yaml' });
  } catch {
    fail('verify-receipt-release-manifest-invalid', 'release.yaml não é manifesto de release válido');
  }

  const api = await loadMetadataApi();
  let metadata;
  try {
    metadata = buildInstalledMetadata(api, {
      environment,
      version: release.version,
      commit: release.commit,
      artifacts: release.artifacts,
    });
  } catch (error) {
    fail(metadataErrorCode(error), 'metadado de versão instalada recusado');
  }
  if (metadata === null) {
    fail('verify-receipt-metadata-invalid', 'metadado de versão instalada não foi construído');
  }

  let target;
  try {
    target = installedMetadataTarget(api, { configRoot, environment });
  } catch (error) {
    fail(metadataErrorCode(error), 'alvo do metadado de versão instalada recusado');
  }

  // Identidade pública declarada no MESMO `release/stacks.yaml` lido da
  // árvore do recibo (extraída sob o digest pelo fluxo de apply). Prepara a
  // projeção oficial e confere o marcador publicado antes de gravar o
  // metadado. Sem declaração, não há marcador a conferir nem identidade a
  // inventar.
  if (publicIdentity !== undefined) {
    let plan;
    try {
      plan = preparePublicInstalledMetadata(api, {
        volumesRoot,
        publicIdentity,
        metadata,
      });
    } catch (error) {
      fail(metadataErrorCode(error), 'marcador público de versão instalada recusado');
    }
    try {
      verifyPublicInstalledMetadata(plan);
    } catch (error) {
      fail(metadataErrorCode(error), 'marcador público diverge da versão instalada');
    }
  }

  try {
    writeInstalledMetadata(api, target, metadata);
  } catch {
    fail('verify-receipt-metadata-write-failed', 'falha ao gravar o metadado de versão instalada');
  }
}

/** @param {unknown} error @returns {string} */
function metadataErrorCode(error) {
  if (error !== null && typeof error === 'object') {
    const code = /** @type {{ code?: unknown }} */ (error).code;
    if (typeof code === 'string') {
      const match = METADATA_CODE_PATTERN.exec(code);
      if (match !== null) return `verify-receipt-metadata-${match[1]}`;
    }
  }
  return 'verify-receipt-metadata-invalid';
}

/** @param {unknown} error @returns {boolean} */
function isEnoent(error) {
  return (
    error !== null &&
    typeof error === 'object' &&
    /** @type {{ code?: unknown }} */ (error).code === 'ENOENT'
  );
}

/** @param {unknown} value @returns {string} */
function readDigest(value) {
  if (typeof value !== 'string') {
    fail('verify-receipt-digest-invalid', 'digest esperado precisa ser textual');
  }
  const match = DIGEST_PATTERN.exec(value);
  if (!match) {
    fail('verify-receipt-digest-invalid', 'digest esperado precisa ser sha256:<64 hex>');
  }
  return `sha256:${match[1]}`;
}

/**
 * Valida a raiz persistente como caminho canônico, diretório real, privado e
 * do uid da execução.
 *
 * @param {string} value
 * @returns {Readonly<{ path: string, dev: number, ino: number }>}
 */
function readTrustedTree(value) {
  if (
    typeof value !== 'string' ||
    value === '' ||
    !isAbsolute(value) ||
    /[\u0000-\u001F\u007F]/.test(value)
  ) {
    fail('verify-receipt-tree-invalid', 'árvore do recibo precisa ser caminho absoluto');
  }

  let canonical;
  try {
    canonical = realpathSync(value);
  } catch {
    fail('verify-receipt-tree-invalid', 'árvore do recibo não existe');
  }
  if (canonical !== value) {
    fail('verify-receipt-tree-invalid', 'árvore do recibo não é caminho canônico ou usa symlink');
  }

  let info;
  try {
    info = lstatSync(canonical);
  } catch {
    fail('verify-receipt-tree-invalid', 'árvore do recibo não pôde ser inspecionada');
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    fail('verify-receipt-tree-invalid', 'árvore do recibo precisa ser diretório real');
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    fail('verify-receipt-tree-invalid', 'árvore do recibo não pertence ao uid da execução');
  }
  if ((info.mode & PRIVATE_MASK) !== 0) {
    fail('verify-receipt-tree-invalid', 'árvore do recibo não está privada (0700)');
  }

  return Object.freeze({ path: canonical, dev: info.dev, ino: info.ino });
}

/**
 * Lê e valida `release/stacks.yaml` dentro da árvore confiável.
 *
 * @param {ReturnType<typeof readTrustedTree>} tree
 * @returns {Promise<Readonly<{
 *   path: string,
 *   dev: number,
 *   ino: number,
 *   mtimeMs: number,
 *   size: number,
 *   value: object,
 * }>>}
 */
async function readManifest(tree) {
  const releaseDir = join(tree.path, 'release');
  let releaseInfo;
  try {
    releaseInfo = lstatSync(releaseDir);
  } catch {
    fail('verify-receipt-manifest-invalid', 'release da árvore do recibo não existe');
  }
  if (!releaseInfo.isDirectory() || releaseInfo.isSymbolicLink()) {
    fail('verify-receipt-manifest-invalid', 'release da árvore do recibo inválido');
  }
  let canonicalRelease;
  try {
    canonicalRelease = realpathSync(releaseDir);
  } catch {
    fail('verify-receipt-manifest-invalid', 'release da árvore do recibo inacessível');
  }
  if (canonicalRelease !== releaseDir || !isInside(tree.path, canonicalRelease)) {
    fail('verify-receipt-manifest-invalid', 'release da árvore do recibo não é canônico');
  }

  const manifestPath = join(releaseDir, 'stacks.yaml');
  let info;
  try {
    info = lstatSync(manifestPath);
  } catch {
    fail('verify-receipt-manifest-invalid', 'release/stacks.yaml não existe na árvore do recibo');
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    fail('verify-receipt-manifest-invalid', 'release/stacks.yaml precisa ser arquivo regular');
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    fail('verify-receipt-manifest-invalid', 'release/stacks.yaml não pertence ao uid da execução');
  }
  if (info.size > MAX_MANIFEST_BYTES) {
    fail('verify-receipt-manifest-invalid', 'release/stacks.yaml excede o tamanho permitido');
  }
  let canonicalManifest;
  try {
    canonicalManifest = realpathSync(manifestPath);
  } catch {
    fail('verify-receipt-manifest-invalid', 'release/stacks.yaml inacessível');
  }
  if (canonicalManifest !== manifestPath || !isInside(tree.path, canonicalManifest)) {
    fail('verify-receipt-manifest-invalid', 'release/stacks.yaml não é caminho canônico da árvore');
  }

  const identity = Object.freeze({
    path: manifestPath,
    dev: info.dev,
    ino: info.ino,
    mtimeMs: info.mtimeMs,
    size: info.size,
  });

  let text;
  try {
    text = readFileSync(manifestPath, 'utf8');
  } catch {
    fail('verify-receipt-manifest-invalid', 'release/stacks.yaml não pôde ser lido');
  }
  assertManifestIdentity(identity);

  let raw;
  try {
    raw = parseYaml(text);
  } catch {
    fail('verify-receipt-manifest-invalid', 'release/stacks.yaml não é YAML válido');
  }

  const validator = await loadValidator();
  let value;
  try {
    value = validator.validateStackProduct(raw, { label: 'release/stacks.yaml' });
  } catch {
    fail('verify-receipt-manifest-invalid', 'release/stacks.yaml não é manifesto de stacks válido');
  }

  assertManifestIdentity(identity);

  return Object.freeze({ ...identity, value });
}

/**
 * Confere que raiz e manifesto continuam sendo os mesmos objetos observados.
 *
 * @param {ReturnType<typeof readTrustedTree>} tree
 * @param {ReturnType<typeof readManifest>} manifest
 */
function assertStable(tree, manifest) {
  let info;
  try {
    info = lstatSync(tree.path);
  } catch {
    fail('verify-receipt-tree-changed', 'árvore do recibo mudou durante a verificação');
  }
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.dev !== tree.dev ||
    info.ino !== tree.ino
  ) {
    fail('verify-receipt-tree-changed', 'árvore do recibo foi substituída durante a verificação');
  }

  assertManifestIdentity(manifest);
}

/** @param {{ path: string, dev: number, ino: number, mtimeMs: number, size: number }} identity */
function assertManifestIdentity(identity) {
  let info;
  try {
    info = lstatSync(identity.path);
  } catch {
    fail('verify-receipt-manifest-changed', 'release/stacks.yaml desapareceu durante a verificação');
  }
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.dev !== identity.dev ||
    info.ino !== identity.ino ||
    info.mtimeMs !== identity.mtimeMs ||
    info.size !== identity.size
  ) {
    fail('verify-receipt-manifest-changed', 'release/stacks.yaml mudou durante a verificação');
  }
}

/** @param {string} root @param {string} candidate */
function isInside(root, candidate) {
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}
