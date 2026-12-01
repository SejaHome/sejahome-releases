#!/usr/bin/env node
/**
 * stack-target-receipt.mjs — recibo local privado da passagem
 * apply → verify → catálogo.
 *
 * Este helper existe para uso DENTRO da mesma execução do instalador, sob o
 * mesmo lock de host já adquirido pelo chamador. Ele não adquire lock, não
 * executa comando, não faz rede, não lê ambiente, não relê plano e não
 * descobre caminho de staging: o diretório privado é injetado pelo chamador.
 *
 * Contrato:
 *   - o recibo é um único `receipt.json` dentro do diretório de staging
 *     privado da execução; o diretório precisa existir, ser um diretório real
 *     (não symlink), pertencer ao uid do processo e não ter bits de grupo ou
 *     outros (0700). O arquivo é gravado com modo 0600;
 *   - o conteúdo é curto e fechado: `schema`, `digest`, `tree`, `applied` e
 *     `stage`. Ambiente, segredos, saída de Compose e conteúdo de arquivos
 *     NUNCA são serializados; chaves desconhecidas nas opções são recusadas;
 *   - `digest` é o da carga já validada, na forma `sha256:<64 hex>` (o
 *     prefixo é opcional na entrada e normalizado na saída); `tree` é o
 *     caminho absoluto da árvore persistente; `applied` é a lista não vazia,
 *     sem repetição, de IDs efetivamente aplicados, na ordem da aplicação;
 *   - as transições são estritas: `applied` → `verified` → `cataloged`.
 *     `verify` só grava a partir de `applied` e precisa receber exatamente os
 *     IDs aplicados; `catalog` só grava a partir de `verified`. Repetir uma
 *     fase anterior ou pular etapa bloqueia, sem rebaixar o recibo;
 *   - `writeAppliedReceipt` é idempotente apenas quando digest, árvore e IDs
 *     coincidem com o recibo já existente em `applied`; qualquer divergência
 *     bloqueia com o recibo anterior intacto;
 *   - a escrita é atômica: temporário no mesmo diretório, modo 0600, `fsync`,
 *     fechamento, `rename` e `fsync` do diretório. Falha antes do `rename`
 *     mantém o recibo anterior e remove o temporário;
 *   - nenhuma função aceita callback, argv, JSON externo ou nome de comando.
 *
 * Limites deste recorte:
 *   - não é chamado pelo instalador nem pelo workflow;
 *   - não valida o conteúdo da árvore nem o digest; apenas os registra como
 *     declaração da execução;
 *   - não substitui o catálogo: apenas atesta a fase em que ele foi escrito.
 */

import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join } from 'node:path';

const RECEIPT_FILE = 'receipt.json';
const SCHEMA = 1;
const MAX_RECEIPT_BYTES = 64 * 1024;
const DEFAULT_MODE = 0o600;
const PRIVATE_MASK = 0o077;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F]/;
const ID_PATTERN = /^[a-z][a-z0-9-]*$/;
const DIGEST_PATTERN = /^(?:sha256:)?([0-9a-f]{64})$/;
const STAGES = Object.freeze(['applied', 'verified', 'cataloged']);
const RECEIPT_KEYS = Object.freeze(['schema', 'digest', 'tree', 'applied', 'stage']);
const STAGE_SET = new Set(STAGES);
const RECEIPT_KEY_SET = new Set(RECEIPT_KEYS);

const APPLY_OPTIONS = new Set(['dir', 'digest', 'tree', 'applied']);
const VERIFY_OPTIONS = new Set(['dir', 'verified']);
const CATALOG_OPTIONS = new Set(['dir']);
const READ_OPTIONS = new Set(['dir']);

/**
 * Erro seguro do recibo. `message` nunca inclui conteúdo de ambiente,
 * segredo, saída de Compose ou conteúdo de arquivo.
 */
export class StackTargetReceiptError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ id?: string }} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StackTargetReceiptError';
    this.code = code;
    if (details.id !== undefined) this.id = details.id;
  }
}

/** @param {string} code @param {string} message @param {{ id?: string }} [details] @returns {never} */
function fail(code, message, details = {}) {
  throw new StackTargetReceiptError(code, message, details);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} options @param {ReadonlySet<string>} allowed */
function readOptions(options, allowed) {
  if (!isPlainObject(options)) {
    fail('receipt-input-invalid', 'opções do recibo inválidas');
  }
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) {
      fail('receipt-external-not-allowed', 'opção não aceita: estado, ambiente ou callback é proibido');
    }
  }
  for (const key of allowed) {
    if (typeof options[key] === 'function') {
      fail('receipt-external-not-allowed', 'callback não é aceito no recibo');
    }
  }
  return options;
}

/** @param {unknown} value @returns {string} */
function readDir(value) {
  if (
    typeof value !== 'string' ||
    value === '' ||
    !isAbsolute(value) ||
    CONTROL_CHARACTER_PATTERN.test(value) ||
    /[\t\r\n]/.test(value)
  ) {
    fail('receipt-dir-invalid', 'diretório de staging precisa ser absoluto e textual');
  }
  let info;
  try {
    info = lstatSync(value);
  } catch {
    fail('receipt-dir-invalid', 'diretório de staging indisponível');
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    fail('receipt-dir-invalid', 'staging precisa ser diretório real, não symlink');
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    fail('receipt-dir-invalid', 'staging não pertence ao uid da execução');
  }
  if ((info.mode & PRIVATE_MASK) !== 0) {
    fail('receipt-dir-invalid', 'staging não está privado (0700)');
  }
  return value;
}

/** @param {unknown} value @returns {string} */
function readDigest(value) {
  if (typeof value !== 'string') {
    fail('receipt-digest-invalid', 'digest precisa ser textual');
  }
  const match = DIGEST_PATTERN.exec(value);
  if (!match) {
    fail('receipt-digest-invalid', 'digest precisa ser sha256:<64 hex>');
  }
  return `sha256:${match[1]}`;
}

/** @param {unknown} value @returns {string} */
function readTree(value) {
  if (
    typeof value !== 'string' ||
    value === '' ||
    !isAbsolute(value) ||
    CONTROL_CHARACTER_PATTERN.test(value) ||
    /[\t\r\n]/.test(value)
  ) {
    fail('receipt-tree-invalid', 'árvore persistente precisa ser caminho absoluto');
  }
  return value;
}

/** @param {unknown} value @returns {readonly string[]} */
function readIds(value) {
  if (!Array.isArray(value) || value.length === 0) {
    fail('receipt-ids-invalid', 'IDs aplicados precisam ser lista não vazia');
  }
  const seen = new Set();
  const ids = [];
  for (const id of value) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
      fail('receipt-ids-invalid', 'ID aplicado inválido');
    }
    if (seen.has(id)) {
      fail('receipt-ids-invalid', `ID aplicado repetido: ${id}`, { id });
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/** @param {unknown} value @returns {'applied'|'verified'|'cataloged'} */
function readStage(value) {
  if (typeof value !== 'string' || !STAGE_SET.has(value)) {
    fail('receipt-corrupt', 'estágio do recibo desconhecido');
  }
  return /** @type {'applied'|'verified'|'cataloged'} */ (value);
}

/** @param {unknown} raw @returns {Readonly<{ schema: number, digest: string, tree: string, applied: readonly string[], stage: 'applied'|'verified'|'cataloged' }>} */
function readStoredReceipt(raw) {
  if (!isPlainObject(raw)) {
    fail('receipt-corrupt', 'recibo precisa ser objeto JSON');
  }
  const keys = Object.keys(raw).sort();
  const expected = [...RECEIPT_KEYS].sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    fail('receipt-corrupt', 'recibo contém chave desconhecida ou ausente');
  }
  if (raw.schema !== SCHEMA) {
    fail('receipt-corrupt', 'schema do recibo incompatível');
  }
  return Object.freeze({
    schema: SCHEMA,
    digest: readDigest(raw.digest),
    tree: readTree(raw.tree),
    applied: Object.freeze(readIds(raw.applied)),
    stage: readStage(raw.stage),
  });
}

/** @param {string} dir */
function receiptPath(dir) {
  return join(dir, RECEIPT_FILE);
}

/**
 * Lê o recibo existente, ou `null` quando ainda não há arquivo.
 * @param {string} dir
 * @returns {ReturnType<typeof readStoredReceipt> | null}
 */
function readStoredOrNull(dir) {
  const target = receiptPath(dir);
  let info;
  try {
    info = lstatSync(target);
  } catch (error) {
    if (error && typeof error === 'object' && /** @type {{ code?: unknown }} */ (error).code === 'ENOENT') {
      return null;
    }
    fail('receipt-read-failed', 'não foi possível inspecionar o recibo');
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    fail('receipt-corrupt', 'recibo precisa ser arquivo regular, não symlink');
  }
  if ((info.mode & PRIVATE_MASK) !== 0) {
    fail('receipt-corrupt', 'recibo não está privado (0600)');
  }
  if (info.size > MAX_RECEIPT_BYTES) {
    fail('receipt-corrupt', 'recibo excede o tamanho permitido');
  }
  let text;
  try {
    text = readFileSync(target, 'utf8');
  } catch {
    fail('receipt-read-failed', 'não foi possível ler o recibo');
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    fail('receipt-corrupt', 'recibo não é JSON válido');
  }
  return readStoredReceipt(raw);
}

/** @param {string} dir */
function fsyncDir(dir) {
  let fd;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch {
    fail('receipt-write-failed', 'não foi possível sincronizar o diretório do recibo');
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* fechamento após falha não altera o resultado */
      }
    }
  }
}

/**
 * Grava o recibo de forma atômica, sem seguir symlink no destino.
 * @param {string} dir
 * @param {Readonly<{ schema: number, digest: string, tree: string, applied: readonly string[], stage: 'applied'|'verified'|'cataloged' }>} receipt
 */
function writeStoredReceipt(dir, receipt) {
  const target = receiptPath(dir);
  const temp = join(dir, `.receipt-${randomBytes(8).toString('hex')}.tmp`);
  let fd;
  try {
    fd = openSync(temp, 'wx', DEFAULT_MODE);
    fchmodSync(fd, DEFAULT_MODE);
    writeFileSync(fd, `${JSON.stringify(receipt)}\n`, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, target);
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignora fechamento duplicado */
      }
    }
    try {
      unlinkSync(temp);
    } catch {
      /* temporário pode já não existir */
    }
    fail('receipt-write-failed', 'não foi possível gravar o recibo');
  }
  fsyncDir(dir);
}

/**
 * Grava (ou confirma, de forma idempotente) o recibo da fase `applied`.
 *
 * @param {{ dir: string, digest: string, tree: string, applied: readonly string[] }} options
 * @returns {Readonly<{ schema: number, digest: string, tree: string, applied: readonly string[], stage: 'applied'|'verified'|'cataloged' }> & { written: boolean }}
 */
export function writeAppliedReceipt(options) {
  const input = readOptions(options, APPLY_OPTIONS);
  const dir = readDir(input.dir);
  const digest = readDigest(input.digest);
  const tree = readTree(input.tree);
  const applied = readIds(input.applied);
  const receipt = Object.freeze({ schema: SCHEMA, digest, tree, applied: Object.freeze(applied), stage: 'applied' });

  const existing = readStoredOrNull(dir);
  if (existing !== null) {
    if (existing.stage !== 'applied') {
      fail('receipt-stage-invalid', `recibo já avançou para ${existing.stage}`);
    }
    if (
      existing.digest !== digest ||
      existing.tree !== tree ||
      existing.applied.length !== applied.length ||
      existing.applied.some((id, index) => id !== applied[index])
    ) {
      fail('receipt-conflict', 'recibo existente diverge do digest, árvore ou IDs aplicados');
    }
    return Object.freeze({ ...existing, written: false });
  }

  writeStoredReceipt(dir, receipt);
  return Object.freeze({ ...receipt, written: true });
}

/**
 * Avança o recibo de `applied` para `verified`, exigindo exatamente os IDs
 * aplicados. Não aceita digest, árvore, ambiente nem callback.
 *
 * @param {{ dir: string, verified: readonly string[] }} options
 * @returns {Readonly<{ schema: number, digest: string, tree: string, applied: readonly string[], stage: 'verified' }>}
 */
export function markReceiptVerified(options) {
  const input = readOptions(options, VERIFY_OPTIONS);
  const dir = readDir(input.dir);
  const verified = readIds(input.verified);

  const existing = readStoredOrNull(dir);
  if (existing === null) {
    fail('receipt-not-found', 'recibo ainda não foi gravado pela aplicação');
  }
  if (existing.stage !== 'applied') {
    fail('receipt-stage-invalid', `verificação exige estágio applied, recibo está em ${existing.stage}`);
  }
  if (
    existing.applied.length !== verified.length ||
    existing.applied.some((id, index) => id !== verified[index])
  ) {
    fail('receipt-transition-invalid', 'IDs verificados divergem dos IDs aplicados');
  }

  const next = Object.freeze({ ...existing, stage: /** @type {const} */ ('verified') });
  writeStoredReceipt(dir, next);
  return next;
}

/**
 * Avança o recibo de `verified` para `cataloged`. Não aceita conteúdo,
 * caminho de catálogo nem callback.
 *
 * @param {{ dir: string }} options
 * @returns {Readonly<{ schema: number, digest: string, tree: string, applied: readonly string[], stage: 'cataloged' }>}
 */
export function markReceiptCataloged(options) {
  const input = readOptions(options, CATALOG_OPTIONS);
  const dir = readDir(input.dir);

  const existing = readStoredOrNull(dir);
  if (existing === null) {
    fail('receipt-not-found', 'recibo ainda não foi gravado pela aplicação');
  }
  if (existing.stage !== 'verified') {
    fail('receipt-stage-invalid', `catálogo exige estágio verified, recibo está em ${existing.stage}`);
  }

  const next = Object.freeze({ ...existing, stage: /** @type {const} */ ('cataloged') });
  writeStoredReceipt(dir, next);
  return next;
}

/**
 * Lê o recibo da execução. Ausência de arquivo é erro próprio, distinto de
 * recibo corrompido.
 *
 * @param {{ dir: string }} options
 * @returns {Readonly<{ schema: number, digest: string, tree: string, applied: readonly string[], stage: 'applied'|'verified'|'cataloged' }>}
 */
export function readReceipt(options) {
  const input = readOptions(options, READ_OPTIONS);
  const dir = readDir(input.dir);
  const existing = readStoredOrNull(dir);
  if (existing === null) {
    fail('receipt-not-found', 'recibo inexistente');
  }
  return existing;
}
