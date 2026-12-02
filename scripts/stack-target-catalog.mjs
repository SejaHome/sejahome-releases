#!/usr/bin/env node
/**
 * stack-target-catalog.mjs — merge e escrita atômica do catálogo local.
 *
 * Este helper é chamado pela integração futura somente depois de preflight,
 * apply e verificação final bem-sucedidos, já sob o lock do host. Ele não
 * adquire lock, não lê manifesto, não aplica Compose, não faz rede e não
 * descobre caminho de catálogo: o caminho é injetado pelo chamador.
 *
 * O formato produzido é o subconjunto literal lido pelo `stackctl` em
 * `25c8590` (`stacks:`, uma lista de entradas com `id`, `compose`, `env`,
 * `project` e `enabled`). Nada é avaliado ou interpretado como shell.
 *
 * Regras de merge:
 *   - IDs recebidos só são aceitos quando constam em `assignedIds`, a prova de
 *     atribuição vinda de fonte confiável (a atribuição do release), nunca da
 *     leitura do próprio catálogo;
 *   - um ID já presente no catálogo só é atualizado se estiver em
 *     `assignedIds`; sem essa prova, o plano é recusado;
 *   - entradas não recebidas são preservadas literalmente, inclusive campos
 *     locais; ausência no merge nunca remove entrada;
 *   - `enabled` é decisão local: a entrada recebida não pode trazê-lo e o
 *     valor existente é preservado; quando ausente, vale o padrão `true`;
 *   - `env` existente é preservado se a entrada recebida não declarar um;
 *   - o nome Compose efetivo (`project` explícito ou `id`) precisa continuar
 *     único no catálogo final, inclusive contra entradas vizinhas;
 *   - entrada recebida repetida ou com chave desconhecida é recusada.
 *
 * A escrita é atômica: temporário no mesmo diretório, `fsync`, fechamento e
 * `rename`. Se o plano não mudar o texto, nenhum arquivo é aberto ou
 * reescrito. Falha antes do `rename` mantém o catálogo anterior intacto.
 *
 * Este módulo não contém segredo, caminho corporativo, valor de ambiente nem
 * conteúdo de Compose. Mensagens de erro citam apenas IDs, projeto e linha.
 */

import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { randomBytes } from 'node:crypto';

const ID_PATTERN = /^[a-z][a-z0-9-]*$/;
const PROJECT_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const KEY_PATTERN = /^[a-z_]+$/;
const KNOWN_KEYS = new Set(['id', 'compose', 'env', 'project', 'enabled']);
const ENTRY_KEYS = new Set(['id', 'compose', 'env', 'project']);
const DEFAULT_MODE = 0o600;

/** Erro seguro do catálogo. `message` nunca inclui caminho ou conteúdo bruto. */
export class StackCatalogMergeError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'StackCatalogMergeError';
    this.code = code;
  }
}

/** @param {string} code @param {string} message @returns {never} */
function fail(code, message) {
  throw new StackCatalogMergeError(code, message);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {string} value @param {string} label */
function assertTextPath(value, label) {
  if (
    value === '' ||
    !isAbsolute(value) ||
    value.includes('\0') ||
    /[\t\r\n]/.test(value) ||
    value.startsWith('"') ||
    value.startsWith("'")
  ) {
    fail('invalid-input', `${label} precisa ser um caminho absoluto literal`);
  }
}

/** @param {string} value @param {string} label */
function assertNoControlWhitespace(value, label) {
  if (/[\t\r\n]/.test(value)) {
    fail('invalid-catalog', `${label} não pode conter tabulação ou quebra de linha`);
  }
}

/**
 * Lê o subconjunto do `stackctl`, preservando as linhas originais de cada
 * entrada para que vizinhos não sejam reescritos.
 *
 * @param {string} text
 */
export function parseCatalog(text) {
  if (typeof text !== 'string') {
    fail('invalid-input', 'o catálogo existente precisa ser texto');
  }

  const lines = text.split('\n');
  let root = false;
  let firstEntry = -1;
  let current = null;
  let entryStart = -1;

  /**
   * @param {number} lineNumber
   * @param {string} trimmed
   */
  function readField(lineNumber, trimmed) {
    if (current === null) {
      fail('invalid-catalog', `linha ${lineNumber}: conteúdo fora de uma entrada`);
    }
    const colon = trimmed.indexOf(':');
    if (colon === -1) {
      fail('invalid-catalog', `linha ${lineNumber}: esperado 'chave: valor'`);
    }
    const key = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim();
    if (!KEY_PATTERN.test(key)) {
      fail('invalid-catalog', `linha ${lineNumber}: chave inválida`);
    }
    if (value.startsWith('"') || value.startsWith("'")) {
      fail('invalid-catalog', `linha ${lineNumber}: aspas não são suportadas`);
    }
    if (!KNOWN_KEYS.has(key)) {
      fail('invalid-catalog', `linha ${lineNumber}: chave desconhecida`);
    }
    if (Object.hasOwn(current.fields, key)) {
      fail('invalid-catalog', `linha ${lineNumber}: campo repetido na entrada`);
    }
    current.fields[key] = value;
  }

  /** @param {number} endIndex */
  function closeEntry(endIndex) {
    if (current === null) return;
    const fields = current.fields;
    const id = fields.id ?? '';
    if (id === '') {
      fail('invalid-catalog', `linha ${current.line}: entrada sem id`);
    }
    if (!ID_PATTERN.test(id)) {
      fail('invalid-catalog', `linha ${current.line}: id inválido`);
    }
    const compose = fields.compose ?? '';
    if (compose === '') {
      fail('invalid-catalog', `linha ${current.line}: ${id} sem compose`);
    }
    assertNoControlWhitespace(compose, `compose de ${id}`);
    if (!compose.startsWith('/')) {
      fail('invalid-catalog', `linha ${current.line}: compose de ${id} precisa ser absoluto`);
    }
    let env = fields.env ?? '';
    if (env !== '') {
      assertNoControlWhitespace(env, `env de ${id}`);
      if (!env.startsWith('/')) {
        fail('invalid-catalog', `linha ${current.line}: env de ${id} precisa ser absoluto`);
      }
    } else {
      env = '';
    }
    const explicitProject = (fields.project ?? '') !== '';
    const project = explicitProject ? fields.project ?? '' : id;
    if (!PROJECT_PATTERN.test(project)) {
      fail('invalid-catalog', `linha ${current.line}: projeto inválido para ${id}`);
    }
    const rawEnabled = fields.enabled ?? 'true';
    if (rawEnabled !== 'true' && rawEnabled !== 'false') {
      fail('invalid-catalog', `linha ${current.line}: enabled de ${id} precisa ser booleano`);
    }

    const rawLines = lines.slice(entryStart, endIndex);
    let cut = rawLines.length;
    while (cut > 0) {
      const tail = rawLines[cut - 1] ?? '';
      const trimmed = tail.trim();
      if (trimmed === '' || trimmed.startsWith('#')) cut -= 1;
      else break;
    }

    parsedEntries.push({
      id,
      compose,
      env: env === '' ? undefined : env,
      project,
      explicitProject,
      enabled: rawEnabled === 'true',
      explicitEnabled: fields.enabled !== undefined,
      rawLines,
      trailer: rawLines.slice(cut),
    });
    current = null;
    entryStart = -1;
  }

  /** @type {Array<{
   *   id: string,
   *   compose: string,
   *   env: string | undefined,
   *   project: string,
   *   explicitProject: boolean,
   *   enabled: boolean,
   *   explicitEnabled: boolean,
   *   rawLines: string[],
   *   trailer: string[],
   * }>} */
  const parsedEntries = [];

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? '';
    if (/[\t\r]/.test(rawLine)) {
      fail('invalid-catalog', `linha ${index + 1}: tabulação ou carriage return não suportado`);
    }
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    if (!root) {
      if (trimmed === 'stacks:' || trimmed === 'stacks: []') {
        root = true;
        continue;
      }
      fail('invalid-catalog', `linha ${index + 1}: esperado 'stacks:'`);
    }

    if (trimmed.startsWith('-')) {
      if (current !== null) {
        closeEntry(index);
      } else if (firstEntry === -1) {
        firstEntry = index;
      }
      current = { line: index + 1, fields: {} };
      entryStart = index;
      const rest = trimmed.slice(1).trim();
      if (rest === '') {
        fail('invalid-catalog', `linha ${index + 1}: a entrada precisa começar pelo id`);
      }
      readField(index + 1, rest);
      continue;
    }

    readField(index + 1, trimmed);
  }

  if (!root) {
    fail('invalid-catalog', 'catálogo sem a seção stacks');
  }
  if (current !== null) {
    closeEntry(lines.length);
  }

  const ids = new Set();
  const projects = new Map();
  for (const entry of parsedEntries) {
    if (ids.has(entry.id)) {
      fail('invalid-catalog', `id repetido no catálogo: ${entry.id}`);
    }
    ids.add(entry.id);
    if (projects.has(entry.project)) {
      fail(
        'invalid-catalog',
        `projeto Compose repetido no catálogo: ${entry.project} em ${projects.get(entry.project)} e ${entry.id}`,
      );
    }
    projects.set(entry.project, entry.id);
  }

  return {
    prefixLines: firstEntry === -1 ? lines.slice() : lines.slice(0, firstEntry),
    entries: parsedEntries,
  };
}

/**
 * Valida e normaliza uma entrada recebida. `enabled` não é aceito porque essa
 * escolha pertence ao catálogo local.
 *
 * @param {unknown} raw
 * @param {number} index
 * @param {Set<string>} seenIds
 */
function normalizeEntry(raw, index, seenIds) {
  if (!isPlainObject(raw)) {
    fail('invalid-input', `entrada ${index}: precisa ser objeto`);
  }
  for (const key of Object.keys(raw)) {
    if (!ENTRY_KEYS.has(key)) {
      fail('invalid-input', `entrada ${index}: campo não suportado: ${key}`);
    }
  }
  if (!Object.hasOwn(raw, 'id')) {
    fail('invalid-input', `entrada ${index}: id é obrigatório`);
  }
  const id = raw.id;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    fail('invalid-input', `entrada ${index}: id inválido`);
  }
  if (seenIds.has(id)) {
    fail('duplicate-id', `id recebido mais de uma vez: ${id}`);
  }
  seenIds.add(id);

  if (!Object.hasOwn(raw, 'compose') || typeof raw.compose !== 'string') {
    fail('invalid-input', `entrada ${id}: compose é obrigatório`);
  }
  assertTextPath(raw.compose, `compose de ${id}`);

  let env;
  if (Object.hasOwn(raw, 'env')) {
    if (typeof raw.env !== 'string') {
      fail('invalid-input', `entrada ${id}: env precisa ser texto`);
    }
    if (raw.env !== '') {
      assertTextPath(raw.env, `env de ${id}`);
      env = raw.env;
    }
  }

  let explicitProject = false;
  let project = id;
  if (Object.hasOwn(raw, 'project')) {
    if (typeof raw.project !== 'string' || !PROJECT_PATTERN.test(raw.project)) {
      fail('invalid-input', `entrada ${id}: project inválido`);
    }
    project = raw.project;
    explicitProject = true;
  }

  return { id, compose: raw.compose, env, project, explicitProject };
}

/**
 * Planeja o merge sem tocar no disco.
 *
 * @param {{
 *   catalogText: string | null,
 *   entries: readonly unknown[],
 *   assignedIds: readonly unknown[],
 * }} options
 * @returns {{ text: string, changed: boolean }}
 */
export function planStackCatalogMerge(options) {
  if (!isPlainObject(options)) {
    fail('invalid-input', 'opções do merge precisam ser objeto');
  }
  const { catalogText, entries, assignedIds } = options;
  if (!Array.isArray(entries)) {
    fail('invalid-input', 'entries precisa ser lista');
  }
  if (!Array.isArray(assignedIds)) {
    fail('invalid-input', 'assignedIds precisa ser lista');
  }

  const assigned = new Set();
  for (const value of assignedIds) {
    if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
      fail('invalid-input', 'assignedIds contém id inválido');
    }
    assigned.add(value);
  }

  const seenIds = new Set();
  const incoming = entries.map((entry, index) => normalizeEntry(entry, index, seenIds));

  for (const entry of incoming) {
    if (!assigned.has(entry.id)) {
      fail(
        'unassigned-id',
        `id ${entry.id} não tem prova de atribuição para este release`,
      );
    }
  }

  if (catalogText === null && incoming.length === 0) {
    return { text: '', changed: false };
  }

  const parsed = catalogText === null
    ? { prefixLines: ['stacks:'], entries: [] }
    : parseCatalog(catalogText);

  const existingById = new Map(parsed.entries.map((entry) => [entry.id, entry]));

  // A colisão é decidida sobre o estado final, não pela ordem de aplicação.
  const finalProjects = new Map(parsed.entries.map((entry) => [entry.id, entry.project]));
  for (const entry of incoming) {
    finalProjects.set(entry.id, entry.project);
  }
  const owners = new Map();
  for (const [id, project] of finalProjects) {
    const other = owners.get(project);
    if (other !== undefined) {
      fail(
        'project-collision',
        `projeto Compose ${project} colide entre ${other} e ${id}`,
      );
    }
    owners.set(project, id);
  }

  /** @type {string[]} */
  const outputLines = [...parsed.prefixLines];
  if (incoming.length > 0) {
    const marker = outputLines.findIndex((line) => line.trim() === 'stacks: []');
    if (marker !== -1) {
      outputLines[marker] = (outputLines[marker] ?? '')
        .replace(/\[\]\s*$/, '')
        .replace(/\s+$/, '');
    }
  }

  const incomingById = new Map(incoming.map((entry) => [entry.id, entry]));
  const updated = new Set();

  for (const existing of parsed.entries) {
    const entry = incomingById.get(existing.id);
    if (entry === undefined) {
      outputLines.push(...existing.rawLines);
      continue;
    }
    updated.add(existing.id);

    const env = entry.env !== undefined ? entry.env : existing.env;
    let projectLine;
    if (existing.explicitProject && existing.project === entry.project) {
      projectLine = existing.project;
    } else if (entry.project !== entry.id) {
      projectLine = entry.project;
    }

    outputLines.push(`  - id: ${entry.id}`);
    outputLines.push(`    compose: ${entry.compose}`);
    if (env !== undefined) outputLines.push(`    env: ${env}`);
    if (projectLine !== undefined) outputLines.push(`    project: ${projectLine}`);
    if (existing.explicitEnabled) {
      outputLines.push(`    enabled: ${existing.enabled ? 'true' : 'false'}`);
    }
    outputLines.push(...existing.trailer);
  }

  for (const entry of incoming) {
    if (updated.has(entry.id)) continue;
    outputLines.push(`  - id: ${entry.id}`);
    outputLines.push(`    compose: ${entry.compose}`);
    if (entry.env !== undefined) outputLines.push(`    env: ${entry.env}`);
    if (entry.explicitProject && entry.project !== entry.id) {
      outputLines.push(`    project: ${entry.project}`);
    }
  }

  let text = outputLines.join('\n');
  if (text !== '' && !text.endsWith('\n')) text += '\n';

  const changed = text !== catalogText;
  return { text, changed };
}

/**
 * Grava um plano já calculado, de forma atômica. Plano sem mudança não abre
 * arquivo. O caminho precisa ser absoluto e o diretório pai precisa existir.
 *
 * @param {string} filePath
 * @param {{ text: string, changed: boolean }} plan
 * @returns {{ written: boolean }}
 */
export function writeStackCatalogAtomic(filePath, plan) {
  if (typeof filePath !== 'string' || !isAbsolute(filePath) || filePath.includes('\0')) {
    fail('invalid-input', 'o catálogo precisa de caminho absoluto');
  }
  if (!isPlainObject(plan) || typeof plan.text !== 'string' || typeof plan.changed !== 'boolean') {
    fail('invalid-input', 'plano de catálogo inválido');
  }
  if (!plan.changed) {
    return { written: false };
  }

  const directory = dirname(filePath);
  try {
    if (!statSync(directory).isDirectory()) {
      fail('invalid-target', 'o diretório do catálogo não é um diretório');
    }
  } catch (error) {
    if (error instanceof StackCatalogMergeError) throw error;
    fail('invalid-target', 'o diretório do catálogo não está acessível');
  }

  let mode = DEFAULT_MODE;
  try {
    const existing = lstatSync(filePath);
    if (!existing.isFile()) {
      fail('invalid-target', 'o catálogo precisa ser um arquivo regular');
    }
    mode = (existing.mode & 0o777) | 0o600;
  } catch (error) {
    if (error instanceof StackCatalogMergeError) throw error;
    const code = isPlainObject(error) && error.code === 'ENOENT' ? 'ENOENT' : 'OTHER';
    if (code !== 'ENOENT') {
      fail('invalid-target', 'não foi possível inspecionar o catálogo local');
    }
  }

  const temporary = join(
    directory,
    `.${basename(filePath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  );

  /** @type {number | undefined} */
  let descriptor;
  try {
    descriptor = openSync(temporary, 'wx', mode);
    fchmodSync(descriptor, mode);
    writeFileSync(descriptor, plan.text, { encoding: 'utf8' });
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, filePath);
  } catch {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // descritor já indisponível
      }
    }
    try {
      unlinkSync(temporary);
    } catch {
      // temporário não criado ou já removido
    }
    fail('write-failed', 'não foi possível gravar o catálogo local');
  }

  // Melhor esforço: a durabilidade do rename depende do fsync do diretório.
  try {
    const directoryDescriptor = openSync(directory, 'r');
    try {
      fsyncSync(directoryDescriptor);
    } finally {
      closeSync(directoryDescriptor);
    }
  } catch {
    // o arquivo já foi trocado de forma atômica; o fsync é reforço
  }

  return { written: true };
}

/**
 * Lê o catálogo atual (ausente vira catálogo vazio), planeja o merge e grava
 * somente quando houver mudança.
 *
 * @param {{
 *   filePath: string,
 *   entries: readonly unknown[],
 *   assignedIds: readonly unknown[],
 * }} options
 * @returns {{ changed: boolean, written: boolean }}
 */
export function updateStackCatalog(options) {
  if (!isPlainObject(options)) {
    fail('invalid-input', 'opções do catálogo precisam ser objeto');
  }
  const { filePath, entries, assignedIds } = options;
  if (typeof filePath !== 'string' || !isAbsolute(filePath) || filePath.includes('\0')) {
    fail('invalid-input', 'o catálogo precisa de caminho absoluto');
  }

  /** @type {string | null} */
  let catalogText;
  try {
    catalogText = readFileSync(filePath, 'utf8');
  } catch (error) {
    const code = isPlainObject(error) && error.code === 'ENOENT' ? 'ENOENT' : 'OTHER';
    if (code === 'ENOENT') {
      catalogText = null;
    } else {
      fail('read-failed', 'não foi possível ler o catálogo local');
    }
  }

  const plan = planStackCatalogMerge({ catalogText, entries, assignedIds });
  const result = writeStackCatalogAtomic(filePath, plan);
  return { changed: plan.changed, written: result.written };
}
