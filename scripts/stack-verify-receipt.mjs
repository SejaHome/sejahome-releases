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
 * `markReceiptVerified` depois que render e verificação concluem; qualquer
 * erro nesses passos mantém o recibo em `applied`.
 *
 * Limites:
 *   - `configRoot` é repassado como opção explícita ao render, preservando o
 *     modo local mesmo quando o valor é `undefined`; manifesto com `env`
 *     declarado exige `configRoot` válido;
 *   - plano, ambiente, renders e stdout/stderr do Compose não são devolvidos
 *     nem registrados; o retorno é apenas o recibo já em `verified`;
 *   - a estabilidade cobre a raiz e `release/stacks.yaml`, não o conteúdo de
 *     todos os arquivos Compose referenciados;
 *   - não aplica, não grava catálogo, não adquire lock, não faz SSH/rede e não
 *     é chamado pelo instalador ou workflow neste recorte;
 *   - requer `pnpm build` para o validador em `dist`.
 */

import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';

import { parse as parseYaml } from 'yaml';

import {
  markReceiptVerified,
  readReceipt,
} from './stack-target-receipt.mjs';
import { renderStackTargetsWithPlan } from './stack-target-render.mjs';
import { verifyStackTargets } from './stack-target-verify.mjs';

const MAX_MANIFEST_BYTES = 1024 * 1024;
const PRIVATE_MASK = 0o077;
const DIGEST_PATTERN = /^(?:sha256:)?([0-9a-f]{64})$/;

const ALLOWED_OPTIONS = new Set([
  'dir',
  'digest',
  'configRoot',
  'compose',
  'timeoutMs',
  'maxOutputBytes',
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

  let rendered;
  try {
    rendered = await renderStackTargetsWithPlan({
      manifest: manifest.value,
      root: tree.path,
      configRoot: options.configRoot,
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

  return markReceiptVerified({ dir: options.dir, verified: receipt.applied });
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
