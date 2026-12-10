#!/usr/bin/env node
/**
 * stack-catalog-receipt.mjs — grava o catálogo local a partir do recibo já
 * verificado, sem repetir preflight, apply, render ou consulta de estado.
 *
 * É o passo final de `apply → verify → catálogo`, executado na mesma execução
 * do instalador, sob o lock de host já adquirido pelo chamador. Este helper
 * não adquire lock, não executa comando, não faz rede, não usa Docker e não
 * descobre caminhos: recibo, catálogo e `configRoot` são injetados.
 *
 * Contrato:
 *   - apenas a função/CLI fixa abaixo é aceita; opções desconhecidas,
 *     callbacks, scripts, condições ou filtros externos são recusados;
 *   - o recibo é lido pelo helper `stack-target-receipt.mjs` e precisa estar
 *     em `verified`; o digest esperado do chamador precisa coincidir com o do
 *     recibo. Recibo em `applied` ou digest divergente bloqueiam antes de
 *     qualquer leitura de catálogo;
 *   - `release/stacks.yaml` é lido da árvore privada registrada no próprio
 *     recibo, validado pelo módulo de produto em `dist` e conferido como
 *     arquivo regular, sem symlink, do uid da execução e canônico na árvore;
 *   - as entradas do catálogo são somente os IDs de `applied`, na ordem do
 *     recibo, e cada ID precisa existir no manifesto. IDs não aplicados, mesmo
 *     presentes no manifesto, nunca entram;
 *   - `compose` vira caminho absoluto canônico dentro da árvore; `env`, quando
 *     declarado, é resolvido no `configRoot` local por
 *     `stack-target-env.mjs`. Conteúdo de `env` não é lido nem devolvido;
 *   - `composeDir` opcional (absoluto): em vez da árvore transitória, cada
 *     `compose` da entrada vira `composeDir/<id>.yaml`, exigido como arquivo
 *     regular, existente e sem symlink. Ausência falha antes de qualquer
 *     escrita e mantém o recibo em `verified`; sem `composeDir` o
 *     comportamento anterior (árvore) permanece;
 *   - o merge e a escrita atômica usam `stack-target-catalog.mjs`; a prova de
 *     atribuição é a lista `applied` do recibo. Vizinhança, `enabled` e demais
 *     campos locais são preservados pelo helper de catálogo;
 *   - `markReceiptCataloged` só roda depois que a escrita do catálogo conclui.
 *     Falha antes disso mantém o recibo em `verified` e o catálogo anterior;
 *   - a estabilidade cobre raiz e `release/stacks.yaml`; o conteúdo de cada
 *     Compose referenciado não é congelado;
 *   - mensagens de erro citam apenas código, ID e linha, nunca ambiente,
 *     segredo ou conteúdo de arquivo.
 *
 * Limites:
 *   - não é chamado pelo instalador nem pelo workflow neste recorte;
 *   - requer `pnpm build` para o validador de produto em `dist`.
 */

import { lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';

import {
  markReceiptCataloged,
  readReceipt,
} from './stack-target-receipt.mjs';
import { updateStackCatalog } from './stack-target-catalog.mjs';
import { resolveStackTargetEnv } from './stack-target-env.mjs';

const MAX_MANIFEST_BYTES = 1024 * 1024;
const PRIVATE_MASK = 0o077;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F]/;
const DIGEST_PATTERN = /^(?:sha256:)?([0-9a-f]{64})$/;

const ALLOWED_OPTIONS = new Set([
  'dir',
  'digest',
  'catalogPath',
  'configRoot',
  'assignedIds',
  'composeDir',
]);

const CLI_FLAGS = new Map([
  ['--dir', 'dir'],
  ['--digest', 'digest'],
  ['--catalog', 'catalogPath'],
  ['--assigned-ids', 'assignedIds'],
  ['--config-root', 'configRoot'],
  ['--compose-dir', 'composeDir'],
]);

/**
 * Erro seguro da atualização do catálogo. `message` nunca inclui ambiente,
 * segredo, conteúdo de arquivo ou conteúdo de Compose.
 */
export class StackCatalogReceiptError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ id?: string }} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StackCatalogReceiptError';
    this.code = code;
    if (details.id !== undefined) this.id = details.id;
  }
}

/** @param {string} code @param {string} message @param {{ id?: string }} [details] @returns {never} */
function fail(code, message, details = {}) {
  throw new StackCatalogReceiptError(code, message, details);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @type {Promise<{ loadStackProductFile: (path: string, options?: { label?: string }) => { stacks: Array<{ id: string, compose: string, env?: string, project?: string, enabled?: boolean }> } }> | undefined} */
let validatorPromise;

function loadValidator() {
  if (validatorPromise === undefined) {
    const url = new URL('../dist/src/stack-product.js', import.meta.url);
    validatorPromise = import(url.href).catch(() => {
      validatorPromise = undefined;
      throw new StackCatalogReceiptError(
        'catalog-receipt-validator-unavailable',
        'módulo dist de stacks indisponível; execute pnpm build antes da atualização do catálogo',
      );
    });
  }
  return validatorPromise;
}

/** @param {unknown} value @returns {string} */
function readDigest(value) {
  if (typeof value !== 'string') {
    fail('catalog-receipt-digest-invalid', 'digest esperado precisa ser textual');
  }
  const match = DIGEST_PATTERN.exec(value);
  if (!match) {
    fail('catalog-receipt-digest-invalid', 'digest esperado precisa ser sha256:<64 hex>');
  }
  return `sha256:${match[1]}`;
}

/** @param {string} value @param {string} label */
function readAbsolutePath(value, label) {
  if (
    typeof value !== 'string' ||
    value === '' ||
    !isAbsolute(value) ||
    CONTROL_CHARACTER_PATTERN.test(value) ||
    /[\t\r\n]/.test(value)
  ) {
    fail('catalog-receipt-input-invalid', `${label} precisa ser caminho absoluto`);
  }
  return value;
}

/**
 * Valida a árvore como caminho canônico, diretório real, privado e do uid da
 * execução. Reaproveita a mesma exigência do recibo e da verificação.
 *
 * @param {string} value
 * @returns {Readonly<{ path: string, dev: number, ino: number }>}
 */
function readTrustedTree(value) {
  if (
    typeof value !== 'string' ||
    value === '' ||
    !isAbsolute(value) ||
    CONTROL_CHARACTER_PATTERN.test(value)
  ) {
    fail('catalog-receipt-tree-invalid', 'árvore do recibo precisa ser caminho absoluto');
  }

  let canonical;
  try {
    canonical = realpathSync(value);
  } catch {
    fail('catalog-receipt-tree-invalid', 'árvore do recibo não existe');
  }
  if (canonical !== value) {
    fail('catalog-receipt-tree-invalid', 'árvore do recibo não é caminho canônico ou usa symlink');
  }

  let info;
  try {
    info = lstatSync(canonical);
  } catch {
    fail('catalog-receipt-tree-invalid', 'árvore do recibo não pôde ser inspecionada');
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    fail('catalog-receipt-tree-invalid', 'árvore do recibo precisa ser diretório real');
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    fail('catalog-receipt-tree-invalid', 'árvore do recibo não pertence ao uid da execução');
  }
  if ((info.mode & PRIVATE_MASK) !== 0) {
    fail('catalog-receipt-tree-invalid', 'árvore do recibo não está privada (0700)');
  }

  return Object.freeze({ path: canonical, dev: info.dev, ino: info.ino });
}

/**
 * Localiza `release/stacks.yaml` dentro da árvore e captura sua identidade,
 * sem symlink e sem sair do caminho canônico da árvore.
 *
 * @param {string} treePath
 * @returns {Readonly<{ path: string, dev: number, ino: number, mtimeMs: number, size: number }>}
 */
function locateManifest(treePath) {
  const releaseDir = join(treePath, 'release');
  let releaseInfo;
  try {
    releaseInfo = lstatSync(releaseDir);
  } catch {
    fail('catalog-receipt-manifest-invalid', 'release da árvore do recibo não existe');
  }
  if (!releaseInfo.isDirectory() || releaseInfo.isSymbolicLink()) {
    fail('catalog-receipt-manifest-invalid', 'release da árvore do recibo inválido');
  }
  let canonicalRelease;
  try {
    canonicalRelease = realpathSync(releaseDir);
  } catch {
    fail('catalog-receipt-manifest-invalid', 'release da árvore do recibo inacessível');
  }
  if (canonicalRelease !== releaseDir || !isInside(treePath, canonicalRelease)) {
    fail('catalog-receipt-manifest-invalid', 'release da árvore do recibo não é canônico');
  }

  const manifestPath = join(releaseDir, 'stacks.yaml');
  let info;
  try {
    info = lstatSync(manifestPath);
  } catch {
    fail('catalog-receipt-manifest-invalid', 'release/stacks.yaml não existe na árvore do recibo');
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    fail('catalog-receipt-manifest-invalid', 'release/stacks.yaml precisa ser arquivo regular');
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    fail('catalog-receipt-manifest-invalid', 'release/stacks.yaml não pertence ao uid da execução');
  }
  if (info.size > MAX_MANIFEST_BYTES) {
    fail('catalog-receipt-manifest-invalid', 'release/stacks.yaml excede o tamanho permitido');
  }
  let canonicalManifest;
  try {
    canonicalManifest = realpathSync(manifestPath);
  } catch {
    fail('catalog-receipt-manifest-invalid', 'release/stacks.yaml inacessível');
  }
  if (canonicalManifest !== manifestPath || !isInside(treePath, canonicalManifest)) {
    fail('catalog-receipt-manifest-invalid', 'release/stacks.yaml não é caminho canônico da árvore');
  }

  return Object.freeze({
    path: manifestPath,
    dev: info.dev,
    ino: info.ino,
    mtimeMs: info.mtimeMs,
    size: info.size,
  });
}

/**
 * Confere que raiz e manifesto continuam sendo os mesmos objetos observados.
 *
 * @param {ReturnType<typeof readTrustedTree>} tree
 * @param {ReturnType<typeof locateManifest>} manifest
 */
function assertStable(tree, manifest) {
  let info;
  try {
    info = lstatSync(tree.path);
  } catch {
    fail('catalog-receipt-tree-changed', 'árvore do recibo mudou durante a atualização');
  }
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.dev !== tree.dev ||
    info.ino !== tree.ino
  ) {
    fail('catalog-receipt-tree-changed', 'árvore do recibo foi substituída durante a atualização');
  }

  let manifestInfo;
  try {
    manifestInfo = lstatSync(manifest.path);
  } catch {
    fail('catalog-receipt-manifest-changed', 'release/stacks.yaml desapareceu durante a atualização');
  }
  if (
    !manifestInfo.isFile() ||
    manifestInfo.isSymbolicLink() ||
    manifestInfo.dev !== manifest.dev ||
    manifestInfo.ino !== manifest.ino ||
    manifestInfo.mtimeMs !== manifest.mtimeMs ||
    manifestInfo.size !== manifest.size
  ) {
    fail('catalog-receipt-manifest-changed', 'release/stacks.yaml mudou durante a atualização');
  }
}

/**
 * Resolve o `compose` declarado como arquivo regular dentro da árvore.
 *
 * @param {string} treePath
 * @param {string} relativePath
 * @param {string} id
 * @returns {string}
 */
function resolveComposePath(treePath, relativePath, id) {
  let canonical;
  try {
    canonical = realpathSync(resolve(treePath, relativePath));
  } catch {
    fail('catalog-receipt-file-missing', `${id}: compose ausente na árvore`, { id });
  }
  if (!isInside(treePath, canonical)) {
    fail('catalog-receipt-path-escape', `${id}: compose escapa da árvore`, { id });
  }
  let info;
  try {
    info = statSync(canonical);
  } catch {
    fail('catalog-receipt-file-missing', `${id}: compose ausente na árvore`, { id });
  }
  if (!info.isFile()) {
    fail('catalog-receipt-file-missing', `${id}: compose não é arquivo`, { id });
  }
  return canonical;
}

/**
 * Resolve o `compose` operacional já copiado para `composeDir/<id>.yaml`,
 * exigindo arquivo regular, existente e sem symlink. Não consulta a árvore.
 *
 * @param {string} composeDir
 * @param {string} id
 * @returns {string}
 */
function resolveOperationalComposePath(composeDir, id) {
  const target = join(composeDir, `${id}.yaml`);
  let info;
  try {
    info = lstatSync(target);
  } catch {
    fail('catalog-receipt-file-missing', `${id}: compose operacional ausente em composeDir`, {
      id,
    });
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    fail(
      'catalog-receipt-file-missing',
      `${id}: compose operacional precisa ser arquivo regular sem symlink`,
      { id },
    );
  }
  return target;
}

/**
 * Monta as entradas de catálogo apenas para os IDs aplicados, na ordem do
 * recibo. `project` só aparece quando declarado no manifesto. Com
 * `composeDir`, o caminho publicado é `composeDir/<id>.yaml`; sem ele, o
 * `compose` é resolvido dentro da árvore.
 *
 * @param {readonly { id: string, compose: string, env?: string, project?: string }[]} stacks
 * @param {readonly string[]} applied
 * @param {string} treePath
 * @param {string | undefined} configRoot
 * @param {string | undefined} composeDir
 * @returns {Array<{ id: string, compose: string, env?: string, project?: string }>}
 */
function buildEntries(stacks, applied, treePath, configRoot, composeDir) {
  const byId = new Map(stacks.map((entry) => [entry.id, entry]));
  const entries = [];
  for (const id of applied) {
    const entry = byId.get(id);
    if (entry === undefined) {
      fail('catalog-receipt-id-missing', `${id}: ID aplicado ausente do manifesto`, { id });
    }
    const catalogEntry = {
      id,
      compose:
        composeDir === undefined
          ? resolveComposePath(treePath, entry.compose, id)
          : resolveOperationalComposePath(composeDir, id),
      ...(entry.env === undefined
        ? {}
        : {
            env: resolveStackTargetEnv({ id, env: entry.env, configRoot }).envFile ?? undefined,
          }),
      ...(entry.project === undefined ? {} : { project: entry.project }),
    };
    entries.push(catalogEntry);
  }
  return entries;
}

/**
 * Atualiza o catálogo local somente a partir de recibo em `verified` e do
 * digest esperado; em seguida avança o recibo para `cataloged`.
 *
 * @param {{
 *   dir: string,
 *   digest: string,
 *   catalogPath: string,
 *   assignedIds: string[],
 *   configRoot?: string,
 *   composeDir?: string,
 * }} options
 * @returns {Promise<Readonly<{
 *   stage: 'cataloged',
 *   applied: readonly string[],
 *   changed: boolean,
 *   written: boolean,
 * }>>}
 */
export async function updateCatalogFromVerifiedReceipt(options) {
  if (!isPlainObject(options)) {
    fail('catalog-receipt-input-invalid', 'opções da atualização do catálogo inválidas');
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTIONS.has(key)) {
      fail(
        'catalog-receipt-external-not-allowed',
        'opção não aceita: script, condição ou callback externo é proibido',
      );
    }
  }
  for (const key of ALLOWED_OPTIONS) {
    if (typeof options[key] === 'function') {
      fail('catalog-receipt-external-not-allowed', 'callback não é aceito na atualização do catálogo');
    }
  }

  const expectedDigest = readDigest(options.digest);
  const catalogPath = readAbsolutePath(options.catalogPath, 'catálogo');
  if (options.configRoot !== undefined) {
    readAbsolutePath(options.configRoot, 'configRoot');
  }
  if (options.composeDir !== undefined) {
    readAbsolutePath(options.composeDir, 'composeDir');
  }

  const receipt = readReceipt({ dir: options.dir });
  if (receipt.stage === 'applied') {
    fail(
      'catalog-receipt-stage-invalid',
      'catálogo exige recibo verificado; recibo ainda está em applied',
    );
  }
  if (receipt.stage !== 'verified') {
    fail(
      'catalog-receipt-stage-invalid',
      `catálogo exige estágio verified, recibo está em ${receipt.stage}`,
    );
  }
  if (receipt.digest !== expectedDigest) {
    fail('catalog-receipt-digest-mismatch', 'digest esperado diverge do digest do recibo');
  }

  const tree = readTrustedTree(receipt.tree);
  const manifest = locateManifest(tree.path);

  const validator = await loadValidator();
  let parsed;
  try {
    parsed = validator.loadStackProductFile(manifest.path, { label: 'release/stacks.yaml' });
  } catch {
    fail(
      'catalog-receipt-manifest-invalid',
      'release/stacks.yaml não é manifesto de stacks válido',
    );
  }

  assertStable(tree, manifest);

  const entries = buildEntries(
    parsed.stacks,
    receipt.applied,
    tree.path,
    options.configRoot,
    options.composeDir,
  );

  assertStable(tree, manifest);

  const result = updateStackCatalog({
    filePath: catalogPath,
    entries,
    assignedIds: options.assignedIds,
  });

  const cataloged = markReceiptCataloged({ dir: options.dir });
  return Object.freeze({
    stage: /** @type {const} */ ('cataloged'),
    applied: cataloged.applied,
    changed: result.changed,
    written: result.written,
  });
}

/** @param {string} root @param {string} candidate */
function isInside(root, candidate) {
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

/**
 * CLI fixa: `--dir`, `--digest`, `--catalog`, `--assigned-ids` e opcionais
 * `--config-root` e `--compose-dir`. Nenhum comando, script, condição ou
 * argumento posicional é aceito.
 *
 * @param {readonly string[]} argv
 * @returns {Promise<number>}
 */
async function main(argv) {
  /** @type {Record<string, string>} */
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? '';
    const key = CLI_FLAGS.get(flag);
    if (key === undefined) {
      process.stderr.write('stack-catalog-receipt: argumento não aceito\n');
      return 64;
    }
    if (Object.hasOwn(values, key)) {
      process.stderr.write('stack-catalog-receipt: argumento repetido\n');
      return 64;
    }
    const value = argv[index + 1];
    if (value === undefined || value === '' || value.startsWith('--')) {
      process.stderr.write('stack-catalog-receipt: argumento sem valor\n');
      return 64;
    }
    values[key] = value;
    index += 1;
  }

  if (values.dir === undefined || values.digest === undefined || values.catalogPath === undefined || values.assignedIds === undefined) {
    process.stderr.write(
      'uso: stack-catalog-receipt --dir <staging> --digest <sha256> --catalog <arquivo> --assigned-ids <JSON> [--config-root <dir>] [--compose-dir <dir>]\n',
    );
    return 64;
  }

  try {
    const result = await updateCatalogFromVerifiedReceipt({
      dir: values.dir,
      digest: values.digest,
      catalogPath: values.catalogPath,
      assignedIds: JSON.parse(values.assignedIds),
      ...(values.configRoot === undefined ? {} : { configRoot: values.configRoot }),
      ...(values.composeDir === undefined ? {} : { composeDir: values.composeDir }),
    });
    process.stdout.write(`stack-catalog-receipt: catálogo catalogado (${result.applied.join(', ')})\n`);
    return 0;
  } catch (error) {
    const code =
      error !== null && typeof error === 'object' && typeof error.code === 'string'
        ? error.code
        : 'catalog-receipt-failed';
    const message =
      error instanceof Error && typeof error.message === 'string'
        ? error.message
        : 'não foi possível atualizar o catálogo';
    process.stderr.write(`stack-catalog-receipt: ${code}: ${message}\n`);
    return 1;
  }
}

if (process.argv[1] !== undefined) {
  const { pathToFileURL } = await import('node:url');
  if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = await main(process.argv.slice(2));
  }
}

export { main };
