#!/usr/bin/env node
/**
 * stack-install-check.mjs — corpo de `check` e `apply` do instalador de stacks.
 *
 * É chamado por `scripts/stack-install.sh` já sob o lock do host, com o
 * contrato `RELEASE_*` no ambiente. Este arquivo não adquire lock e não faz
 * rede; usa as APIs `dist` e os helpers `scripts/` existentes.
 *
 * Ordem comum a `check` e `apply`:
 *   1. lê `release/stacks.yaml` e `release.yaml` com os carregadores do produto;
 *   2. confere `RELEASE_VERSION` contra a versão do manifesto;
 *   3. extrai o bundle no pai (`RELEASE_WORK_DIR`) e renderiza internamente com
 *      as APIs de render;
 *   4. decide a coleta por `preflightStacks` puro sobre inventário vazio: só
 *      coleta quando há publicação de host real ou porta inválida;
 *   5. coleta com `RELEASE_STACK_COLLECTOR` e recusa inventário falho, nunca
 *      presumindo lista vazia;
 *   6. roda o preflight final e grava o resultado JSON em `RELEASE_RESULT`.
 *
 * Em `apply`, depois do preflight aprovado e ainda antes de qualquer `up`:
 *   7. lê o catálogo anterior e planeja o merge com os IDs atribuídos
 *      (`RELEASE_STACK_ASSIGNED_IDS`) — a prova nunca é inferida do manifesto;
 *   8. renderiza de novo com o mesmo contexto e compara plano e renders; se
 *      divergir, encerra sem aplicar;
 *   9. valida todas as origens e destinos de `files`, publica os arquivos
 *      declarados em `volumes/<target>` ainda antes do `up` (preserva o que não
 *      é gerenciado, recusa symlink na origem ou em qualquer componente do
 *      destino e exige backup quando o destino já existe), aplica somente os
 *      IDs habilitados com `applyStackTargets`, verifica o estado final com
 *      `verifyStackTargets`, copia o Compose verificado e só então grava o
 *      metadado e o catálogo com o plano calculado, de forma atômica.
 *
 * Em `apply` standard com `RELEASE_STACK_ENVIRONMENT=qa|prod`, a identidade
 * instalada (versão canônica, commit e digests do manifesto) e o alvo
 * `config-root/version.json` são construídos e validados antes de parar
 * serviço ou fazer backup; a gravação atômica ocorre só depois da verificação
 * local e do Compose, antes do catálogo. Sem ambiente declarado nada muda e o
 * modo recibo, que não verifica localmente, não grava o metadado.
 *
 * Opção interna opt-in: quando `RELEASE_STACK_RECEIPT_DIR` é um diretório
 * absoluto em `apply`, o staging privado e a ausência de recibo são validados
 * antes de qualquer `up`; depois de `applyStackTargets` o recibo é gravado em
 * `applied` e o resultado retorna com verificação e catálogo ainda pendentes.
 * Nesse modo `verifyStackTargets` não é chamado e o catálogo não é gravado.
 * Vazio mantém o fluxo local atual. Em `check` a opção é recusada.
 *
 * Limpeza: em `check` a árvore vive dentro do temporário do shell. Em `apply`
 * a árvore é extraída no pai persistente e não é movida; falha antes de um
 * `up` possível remove apenas a árvore de staging. A partir do início possível
 * do `up`, a árvore é retida mesmo em falha. Não há rollback.
 *
 * Nada de Compose, ambiente ou inventário bruto entra em log, erro ou
 * resultado.
 *
 * Códigos de saída: 0 ok; 1 recusa com resultado gravado; 64 uso/ambiente;
 * 69 dependência (módulo `dist` ou helper) ausente; 70 falha interna ao
 * gravar.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseCatalog } from './stack-target-catalog.mjs';
import {
  buildInstalledMetadata,
  installedMetadataTarget,
  preparePublicInstalledMetadata,
  verifyPublicInstalledMetadata,
  writeInstalledMetadata,
  writePublicInstalledMetadata,
} from './stack-installed-metadata.mjs';
import { join, dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  accessSync,
  chmodSync,
  copyFileSync,
  cpSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';

const COLLECT_TIMEOUT_MS = 120_000;
const COLLECT_MAX_BYTES = 4 * 1024 * 1024;
const BACKUP_TIMEOUT_MS = 300_000;
const BACKUP_MAX_BYTES = 65_536;
const BACKUP_BASE = '/usr/share/sejahome/tmp/ia';
const BACKUP_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

class DependencyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DependencyError';
  }
}

/**
 * Valida o pai persistente usado pelo `apply`. Precisa ser caminho absoluto
 * real, pertencer ao usuário atual, sem acesso de grupo/outros e gravável.
 *
 * @param {string} path
 */
function assertPrivateParent(path) {
  let info;
  try {
    info = lstatSync(path);
  } catch {
    throw new UsageError('RELEASE_STACK_PARENT não pôde ser inspecionado');
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new UsageError('RELEASE_STACK_PARENT precisa ser um diretório real, sem symlink');
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new UsageError('RELEASE_STACK_PARENT precisa pertencer ao usuário atual');
  }
  if ((info.mode & 0o077) !== 0) {
    throw new UsageError('RELEASE_STACK_PARENT precisa ser privado (sem grupo/outros)');
  }
  try {
    accessSync(path, fsConstants.W_OK);
  } catch {
    throw new UsageError('RELEASE_STACK_PARENT precisa ser gravável');
  }
}

/**
 * Inspeciona um caminho absoluto componente a componente. Exige diretório
 * real (sem symlink) em todo trecho existente, resolve a parte existente com
 * `realpath` e informa se o caminho final já existe. Nunca cria nada.
 *
 * @param {string} absolute
 * @returns {{ ok: true, complete: boolean } | { ok: false, message: string }}
 */
function inspectComposeDirPath(absolute) {
  const segments = absolute.split('/').filter((segment) => segment !== '');
  let current = '/';
  let index = 0;
  for (; index < segments.length; index += 1) {
    current = join('/', ...segments.slice(0, index + 1));
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (error !== null && typeof error === 'object' && error.code === 'ENOENT') break;
      return { ok: false, message: 'RELEASE_STACK_COMPOSE_DIR não pôde ser inspecionado' };
    }
    if (info.isSymbolicLink()) {
      return { ok: false, message: 'RELEASE_STACK_COMPOSE_DIR não pode conter symlink' };
    }
    if (!info.isDirectory()) {
      return { ok: false, message: 'RELEASE_STACK_COMPOSE_DIR precisa ser diretório real' };
    }
  }

  const existing = index === 0 ? '/' : join('/', ...segments.slice(0, index));
  let real;
  try {
    real = realpathSync(existing);
  } catch {
    return { ok: false, message: 'RELEASE_STACK_COMPOSE_DIR não pôde ser resolvido' };
  }
  if (real !== existing) {
    return { ok: false, message: 'RELEASE_STACK_COMPOSE_DIR não pode conter symlink' };
  }
  return { ok: true, complete: index === segments.length };
}

/**
 * Valida e prepara o diretório operacional do Compose antes de qualquer
 * backup ou `up`. Espelha `prepareComposeDir` do verify por recibo: exige
 * caminho absoluto fora do workspace, e diretório real sem symlink em
 * qualquer componente (inclusive ancestrais, como o `dirname`). Quando
 * ausente, cria com `mkdirSync` recursivo 0755 e revalida; quando existe,
 * exige diretório real.
 *
 * @param {string} value
 * @param {string} workspace
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
function prepareComposeDir(value, workspace) {
  if (!isAbsolute(value)) {
    return { ok: false, message: 'RELEASE_STACK_COMPOSE_DIR precisa ser absoluto' };
  }
  const absolute = resolve(value);
  const workspaceRoot = workspace === '' ? '' : resolve(workspace);
  if (
    workspaceRoot !== '' &&
    (absolute === workspaceRoot || absolute.startsWith(`${workspaceRoot}/`))
  ) {
    return { ok: false, message: 'RELEASE_STACK_COMPOSE_DIR precisa ficar fora do workspace' };
  }

  const first = inspectComposeDirPath(absolute);
  if (!first.ok) return first;
  if (first.complete) return { ok: true };

  try {
    mkdirSync(absolute, { recursive: true, mode: 0o755 });
  } catch {
    return { ok: false, message: 'RELEASE_STACK_COMPOSE_DIR não pôde ser criado' };
  }
  const second = inspectComposeDirPath(absolute);
  if (!second.ok) return second;
  if (!second.complete) {
    return { ok: false, message: 'RELEASE_STACK_COMPOSE_DIR não pôde ser criado' };
  }
  return { ok: true };
}

/**
 * Valida o diretório de backup do `apply` de atualização. Precisa existir no
 * destino, ser caminho absoluto real, privado do usuário atual, gravável e
 * estar sob `tmp/ia/<data>/<sessão>`; nunca é criado nem derivado aqui.
 *
 * @param {string} path
 */
function assertBackupDir(path) {
  let real;
  let baseReal;
  try {
    real = realpathSync(path);
    baseReal = realpathSync(BACKUP_BASE);
  } catch {
    throw new UsageError('RELEASE_STACK_BACKUP_DIR precisa existir no destino');
  }
  if (real === baseReal || !real.startsWith(`${baseReal}/`)) {
    throw new UsageError(`RELEASE_STACK_BACKUP_DIR precisa ficar sob ${BACKUP_BASE}`);
  }
  const relative = real.slice(baseReal.length + 1).split('/');
  if (
    relative.length < 2 ||
    !BACKUP_DATE_PATTERN.test(relative[0] ?? '') ||
    relative.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new UsageError(
      'RELEASE_STACK_BACKUP_DIR precisa seguir tmp/ia/<data>/<sessão>',
    );
  }

  let info;
  try {
    info = lstatSync(path);
  } catch {
    throw new UsageError('RELEASE_STACK_BACKUP_DIR não pôde ser inspecionado');
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new UsageError('RELEASE_STACK_BACKUP_DIR precisa ser diretório real, sem symlink');
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new UsageError('RELEASE_STACK_BACKUP_DIR precisa pertencer ao usuário atual');
  }
  if ((info.mode & 0o077) !== 0) {
    throw new UsageError('RELEASE_STACK_BACKUP_DIR precisa ser privado (sem grupo/outros)');
  }
  try {
    accessSync(path, fsConstants.W_OK | fsConstants.X_OK);
  } catch {
    throw new UsageError('RELEASE_STACK_BACKUP_DIR precisa ser gravável');
  }
}

/**
 * Lê os IDs atribuídos pelo provisionamento confiável. O manifesto nunca é
 * usado como prova; só esta entrada explícita alimenta o merge do catálogo.
 *
 * @param {string} raw
 * @returns {readonly string[]}
 */
function parseAssignedIds(raw) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new UsageError('RELEASE_STACK_ASSIGNED_IDS precisa ser JSON válido');
  }
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((id) => typeof id === 'string' && id.length > 0)
  ) {
    throw new UsageError(
      'RELEASE_STACK_ASSIGNED_IDS precisa ser uma lista não vazia de IDs',
    );
  }
  return Object.freeze([...value]);
}

/** Lê o contrato de ambiente. O shell já validou a maior parte disto. */
function readConfig(env) {
  const mode = env.RELEASE_MODE ?? 'check';
  if (mode !== 'check' && mode !== 'apply') {
    throw new UsageError('RELEASE_MODE inválido: use check ou apply');
  }

  const required = [
    ...(env._STACK_INSTALL_STANDARD === '1' ? [] : ['RELEASE_LOCK']),
    'RELEASE_MANIFEST',
    'RELEASE_WORK_DIR',
    'RELEASE_VERSION',
    'RELEASE_DIGEST',
    'RELEASE_BUNDLE',
    'RELEASE_RESULT',
    'RELEASE_STACK_COLLECTOR',
  ];
  for (const key of required) {
    if ((env[key] ?? '') === '') throw new UsageError(`${key} é obrigatório`);
  }
  if (env.RELEASE_STACKS) throw new UsageError('manifesto de stacks externo recusado');
  if ((env.RENDER_JSON ?? '') !== '' || (env.DESTINATION_JSON ?? '') !== '') {
    throw new UsageError('render e inventário são internos; JSON externo é recusado');
  }

  const catalog = env.RELEASE_STACK_CATALOG ?? '';
  const parent = env.RELEASE_STACK_PARENT ?? '';
  const assignedRaw = env.RELEASE_STACK_ASSIGNED_IDS ?? '';
  const receiptDir = env.RELEASE_STACK_RECEIPT_DIR ?? '';
  const backupDir = env.RELEASE_STACK_BACKUP_DIR ?? '';
  const composeDir = env.RELEASE_STACK_COMPOSE_DIR ?? '';
  const metadataEnvironment = env.RELEASE_STACK_ENVIRONMENT ?? '';

  if (mode === 'check' && metadataEnvironment !== '') {
    throw new UsageError('RELEASE_STACK_ENVIRONMENT só é aceito em mode=apply');
  }
  if (mode === 'apply' && metadataEnvironment !== '') {
    if (metadataEnvironment === 'dev') {
      throw new UsageError(
        'environment dev não recebe identidade oficial no instalador: a referência DEV é sincronizada pelo Releases',
      );
    }
    if (metadataEnvironment !== 'qa' && metadataEnvironment !== 'prod') {
      throw new UsageError('RELEASE_STACK_ENVIRONMENT inválido: use qa ou prod');
    }
    // Sem o lock persistente comprovado, o metadado não é gravado.
    if (
      env._STACK_INSTALL_STANDARD !== '1' ||
      (env.RELEASE_LOCK_ROOT ?? '') === '' ||
      (env.RELEASE_LOCK_RECEIPT ?? '') === ''
    ) {
      throw new UsageError(
        'RELEASE_STACK_ENVIRONMENT exige o lock persistente standard (RELEASE_LOCK_ROOT, RELEASE_LOCK_RECEIPT, _STACK_INSTALL_STANDARD)',
      );
    }
    if ((env.RELEASE_STACK_CONFIG_ROOT ?? '') === '') {
      throw new UsageError(
        'RELEASE_STACK_CONFIG_ROOT é obrigatório para gravar version.json em data/<repo>/config',
      );
    }
    if (!isAbsolute(env.RELEASE_STACK_CONFIG_ROOT ?? '')) {
      throw new UsageError('RELEASE_STACK_CONFIG_ROOT precisa ser absoluto para o metadado');
    }
  }

  if (mode === 'check') {
    if (catalog !== '') {
      throw new UsageError('RELEASE_STACK_CATALOG precisa ficar vazio em mode=check');
    }
    if (parent !== '') {
      throw new UsageError('RELEASE_STACK_PARENT só é aceito em mode=apply');
    }
    if (assignedRaw !== '') {
      throw new UsageError('RELEASE_STACK_ASSIGNED_IDS só é aceito em mode=apply');
    }
    if (receiptDir !== '') {
      throw new UsageError('RELEASE_STACK_RECEIPT_DIR só é aceito em mode=apply');
    }
    if (backupDir !== '') {
      throw new UsageError('RELEASE_STACK_BACKUP_DIR só é aceito em mode=apply');
    }
  } else {
    if (catalog === '') {
      throw new UsageError('RELEASE_STACK_CATALOG é obrigatório em mode=apply');
    }
    if (!isAbsolute(catalog)) {
      throw new UsageError('RELEASE_STACK_CATALOG precisa ser absoluto');
    }
    const workspace = (env.GITHUB_WORKSPACE ?? '').replace(/\/+$/, '');
    if (workspace !== '' && (catalog === workspace || catalog.startsWith(`${workspace}/`))) {
      throw new UsageError('RELEASE_STACK_CATALOG precisa ficar fora do workspace');
    }
    if (parent === '') {
      throw new UsageError('RELEASE_STACK_PARENT é obrigatório em mode=apply');
    }
    if (!isAbsolute(parent)) {
      throw new UsageError('RELEASE_STACK_PARENT precisa ser absoluto');
    }
    if (workspace !== '' && (parent === workspace || parent.startsWith(`${workspace}/`))) {
      throw new UsageError('RELEASE_STACK_PARENT precisa ficar fora do workspace');
    }
    if (env.RELEASE_WORK_DIR !== parent) {
      throw new UsageError('RELEASE_WORK_DIR precisa ser o pai persistente em mode=apply');
    }
    assertPrivateParent(parent);
    if (receiptDir !== '' && !isAbsolute(receiptDir)) {
      throw new UsageError('RELEASE_STACK_RECEIPT_DIR precisa ser absoluto');
    }
    if (backupDir !== '') {
      if (!isAbsolute(backupDir)) {
        throw new UsageError('RELEASE_STACK_BACKUP_DIR precisa ser absoluto');
      }
      if (workspace !== '' && (backupDir === workspace || backupDir.startsWith(`${workspace}/`))) {
        throw new UsageError('RELEASE_STACK_BACKUP_DIR precisa ficar fora do workspace');
      }
      assertBackupDir(backupDir);
    }
    if (assignedRaw === '') {
      throw new UsageError('RELEASE_STACK_ASSIGNED_IDS é obrigatório em mode=apply');
    }
  }

  return {
    mode,
    manifestPath: env.RELEASE_MANIFEST,
    workDir: env.RELEASE_WORK_DIR,
    configRoot: env.RELEASE_STACK_CONFIG_ROOT || undefined,
    version: env.RELEASE_VERSION,
    digest: env.RELEASE_DIGEST,
    bundle: env.RELEASE_BUNDLE,
    resultPath: env.RELEASE_RESULT,
    catalogPath: catalog,
    receiptDir: mode === 'apply' ? receiptDir : '',
    backupDir: mode === 'apply' ? backupDir : '',
    composeDir: mode === 'apply' ? composeDir : '',
    metadataEnvironment: mode === 'apply' ? metadataEnvironment : '',
    assignedIds: mode === 'apply' ? parseAssignedIds(assignedRaw) : Object.freeze([]),
    compose:
      env.RELEASE_STACK_COMPOSE === undefined || env.RELEASE_STACK_COMPOSE === ''
        ? 'docker'
        : env.RELEASE_STACK_COMPOSE,
    collector: env.RELEASE_STACK_COLLECTOR,
  };
}

/**
 * Carrega as APIs `dist` e os helpers internos. `dist` precisa existir: o
 * helper não reimplementa validação, render, aplicação, verificação nem
 * merge de catálogo.
 */
async function loadApis() {
  let manifest;
  let product;
  let preflight;
  let render;
  let apply;
  let verify;
  let catalog;
  let receipt;
  let version;
  let installedVersion;
  try {
    [manifest, product, preflight, render, apply, verify, catalog, receipt, version, installedVersion] = await Promise.all([
      import('../dist/src/manifest.js'),
      import('../dist/src/stack-product.js'),
      import('../dist/cli/stack-preflight.js'),
      import('./stack-target-render.mjs'),
      import('./stack-target-apply.mjs'),
      import('./stack-target-verify.mjs'),
      import('./stack-target-catalog.mjs'),
      import('./stack-target-receipt.mjs'),
      import('../dist/src/version.js'),
      import('../dist/src/installed-version.js'),
    ]);
  } catch {
    throw new DependencyError('módulos dist ou helpers indisponíveis; execute pnpm build');
  }

  const functions = {
    loadManifestFile: manifest.loadManifestFile,
    loadStackProductFile: product.loadStackProductFile,
    preflightStacks: preflight.preflightStacks,
    renderStackTargets: render.renderStackTargets,
    renderStackTargetsWithPlan: render.renderStackTargetsWithPlan,
    applyStackTargets: apply.applyStackTargets,
    stopStackTargets: apply.stopStackTargets,
    verifyStackTargets: verify.verifyStackTargets,
    planStackCatalogMerge: catalog.planStackCatalogMerge,
    writeStackCatalogAtomic: catalog.writeStackCatalogAtomic,
    readReceipt: receipt.readReceipt,
    writeAppliedReceipt: receipt.writeAppliedReceipt,
    parseVersion: version.parseVersion,
    formatVersion: version.formatVersion,
    readInstalledVersion: installedVersion.readInstalledVersion,
    validateInstalledVersion: installedVersion.validateInstalledVersion,
    writeInstalledVersion: installedVersion.writeInstalledVersion,
    publicInstalledVersion: installedVersion.publicInstalledVersion,
  };
  for (const [name, value] of Object.entries(functions)) {
    if (typeof value !== 'function') {
      throw new DependencyError(`módulo dist incompleto (${name}); execute pnpm build`);
    }
  }
  return functions;
}

function enabledIds(stacks) {
  return stacks.stacks.filter((entry) => entry.enabled !== false).map((entry) => entry.id);
}

/**
 * Associação validada entre um stack atribuído e a entrada habilitada do
 * catálogo anterior. É a mesma prova usada pelo `check` de associação: só
 * quando ela existe o apply é tratado como atualização de porta própria.
 *
 * @param {Readonly<{ stacks: readonly Readonly<{ id: string, project?: string, enabled?: boolean }>[] }>} stacks
 * @param {string | null} catalogText
 * @param {readonly string[]} assignedIds
 */
function validatedAssociations(stacks, catalogText, assignedIds) {
  if (catalogText === null) return [];
  const { entries } = parseCatalog(catalogText);
  const assigned = new Set(assignedIds);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  return stacks.stacks.flatMap(({ id, project = id, enabled }) => {
    if (enabled === false || !assigned.has(id)) return [];
    const entry = byId.get(id);
    if (entry === undefined || !entry.enabled || entry.project !== project) return [];
    return [{ stack: id, project, directory: dirname(entry.compose) }];
  });
}

/** Erro da publicação de conteúdo, com código estável no resultado. */
function filesError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Confere uma origem declarada sem copiar nada: precisa existir como arquivo
 * ou diretório e não pode conter symlink em nenhum nível. Devolve `true` para
 * diretório, que é o tipo usado na compatibilidade com o destino.
 *
 * @param {string} path
 * @returns {boolean}
 */
function inspectProductSource(path) {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
      throw filesError('files-source-missing', 'origem declarada não existe no artefato');
    }
    throw filesError('files-source-invalid', 'origem declarada não pôde ser inspecionada');
  }
  if (info.isSymbolicLink()) {
    throw filesError('files-symlink-refused', 'symlink não é aceito na publicação');
  }
  if (info.isDirectory()) {
    for (const entry of readdirSync(path)) inspectProductSource(join(path, entry));
    return true;
  }
  if (!info.isFile()) {
    throw filesError('files-type-refused', 'tipo de arquivo não aceito na publicação');
  }
  return false;
}

/**
 * Confere o destino sem escrever. Todo componente existente abaixo de
 * `volumesRoot` precisa ser diretório real (nunca symlink, inclusive
 * intermediários) e o destino final, quando já existe, precisa ter o mesmo
 * tipo da origem: diretório com diretório, arquivo com arquivo.
 *
 * @param {string} volumesRoot
 * @param {string} target
 * @param {boolean} sourceIsDirectory
 */
function inspectProductTarget(volumesRoot, target, sourceIsDirectory) {
  let rootInfo = null;
  try {
    rootInfo = lstatSync(volumesRoot);
  } catch (error) {
    if (!(error !== null && typeof error === 'object' && error.code === 'ENOENT')) {
      throw filesError('files-target-invalid', 'raiz de volumes não pôde ser inspecionada');
    }
  }
  if (rootInfo !== null && (rootInfo.isSymbolicLink() || !rootInfo.isDirectory())) {
    throw filesError('files-target-symlink', 'raiz de volumes não pode ser symlink');
  }

  let current = volumesRoot;
  for (const segment of target.slice(volumesRoot.length + 1).split('/')) {
    current = join(current, segment);
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return;
      throw filesError('files-target-invalid', 'destino declarado não pôde ser inspecionado');
    }
    if (info.isSymbolicLink()) {
      throw filesError('files-target-symlink', 'destino não pode conter symlink');
    }
    if (current === target) {
      if (sourceIsDirectory ? !info.isDirectory() : !info.isFile()) {
        throw filesError('files-type-mismatch', 'tipo da origem não corresponde ao destino existente');
      }
      return;
    }
    if (!info.isDirectory()) {
      throw filesError('files-type-mismatch', 'componente do destino não é diretório');
    }
  }
}

/**
 * Valida todas as origens e destinos declarados antes de qualquer escrita.
 * O destino é conferido lexicalmente dentro de `volumesRoot`, sem resolver
 * symlink pelo caminho.
 *
 * @param {{ files?: readonly {source: string, target: string}[] }} stacks
 * @param {string} tree
 * @param {string} volumesRoot
 * @returns {readonly { source: string, target: string, directory: boolean }[]}
 */
function validateProductFiles(stacks, tree, volumesRoot) {
  const files = Array.isArray(stacks.files) ? stacks.files : [];
  const sourceRoot = resolve(tree);
  const targetRoot = resolve(volumesRoot);
  const plan = [];
  for (const file of files) {
    const source = resolve(sourceRoot, file.source);
    if (source !== sourceRoot && !source.startsWith(`${sourceRoot}/`)) {
      throw filesError('files-path-escape', 'origem declarada escapa da árvore');
    }
    const target = resolve(targetRoot, file.target);
    if (target !== targetRoot && !target.startsWith(`${targetRoot}/`)) {
      throw filesError('files-path-escape', 'destino declarado escapa da raiz de volumes');
    }
    const directory = inspectProductSource(source);
    inspectProductTarget(targetRoot, target, directory);
    plan.push({ source, target, directory });
  }
  return plan;
}

/**
 * Publica o plano já validado. Só copia o que foi declarado: arquivos locais
 * não gerenciados e vizinhos são preservados; árvore de origem é mesclada no
 * destino existente, sem remover conteúdo ausente do produto.
 *
 * @param {readonly { source: string, target: string, directory: boolean }[]} plan
 * @returns {number} quantidade de entradas publicadas
 */
function publishProductFiles(plan) {
  let published = 0;
  for (const { source, target, directory } of plan) {
    if (directory) {
      mkdirSync(target, { recursive: true });
      cpSync(source, target, { recursive: true, force: true, preserveTimestamps: true });
      normalizePublishedTree(target);
    } else {
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
      chmodSync(target, 0o644);
    }
    published += 1;
  }
  return published;
}

/**
 * Normaliza o conteúdo publicado para leitura pelo serviço: o bundle é
 * extraído sob umask restritivo e a cópia não deve herdar 0600. Diretórios
 * ficam 0755; arquivos 0644, preservando o bit de execução quando existia.
 */
function normalizePublishedTree(root) {
  const walk = (path) => {
    const info = lstatSync(path);
    if (info.isDirectory()) {
      chmodSync(path, 0o755);
      for (const entry of readdirSync(path)) walk(join(path, entry));
      return;
    }
    if (info.isFile()) {
      chmodSync(path, (info.mode & 0o111) === 0 ? 0o644 : 0o755);
    }
  };
  walk(root);
}

/** Indica se algum destino declarado já existe antes do apply. */
function hasExistingProductFiles(stacks, volumesRoot) {
  const files = Array.isArray(stacks.files) ? stacks.files : [];
  const root = resolve(volumesRoot);
  return files.some((file) => {
    const target = resolve(root, file.target);
    return target !== root && target.startsWith(`${root}/`) && existsSync(target);
  });
}

/**
 * Pré-validação do marcador público imediatamente antes do backup: exige um
 * `files[].target` ancestral estrito, cuja origem seja diretório real dentro
 * da árvore extraída; recusa homônimo na fonte privada (inclusive symlink
 * pendente) e, quando o pai operacional já existe, inspeciona o marcador
 * existente pela API oficial (`prepare`). Nada é criado nem escrito.
 *
 * @param {{ publicInstalledVersion: (value: unknown) => unknown }} api
 * @param {{ publicIdentity?: string, files?: readonly { source: string, target: string }[] }} stacks
 * @param {string} tree
 * @param {string} volumesRoot
 * @param {unknown} metadata
 * @returns {{ markerExists: boolean }}
 */
function inspectPublicIdentityBeforeBackup(api, stacks, tree, volumesRoot, metadata) {
  const identity = stacks.publicIdentity;
  if (identity === undefined) return { markerExists: false };
  if (typeof identity !== 'string' || identity === '') {
    throw filesError(
      'metadata-public-declaration-invalid',
      'identidade pública precisa ser caminho relativo',
    );
  }

  const files = Array.isArray(stacks.files) ? stacks.files : [];
  const parent = files
    .filter((file) => typeof file.target === 'string' && identity.startsWith(`${file.target}/`))
    .sort((left, right) => right.target.length - left.target.length)[0];
  if (parent === undefined) {
    throw filesError(
      'metadata-public-declaration-invalid',
      'identidade pública precisa ficar dentro de files[].target declarado',
    );
  }

  const sourceRoot = resolve(tree);
  const source = resolve(sourceRoot, parent.source);
  if (source !== sourceRoot && !source.startsWith(`${sourceRoot}/`)) {
    throw filesError('metadata-public-target-invalid', 'origem da árvore pública escapa do artefato');
  }
  let sourceInfo;
  try {
    sourceInfo = lstatSync(source);
  } catch {
    throw filesError(
      'metadata-public-target-invalid',
      'origem da árvore pública não existe no artefato',
    );
  }
  if (sourceInfo.isSymbolicLink() || !sourceInfo.isDirectory()) {
    throw filesError(
      'metadata-public-target-invalid',
      'origem da identidade pública precisa ser diretório real',
    );
  }
  let realRoot;
  let realSource;
  try {
    realRoot = realpathSync(sourceRoot);
    realSource = realpathSync(source);
  } catch {
    throw filesError(
      'metadata-public-target-invalid',
      'origem da árvore pública não pôde ser resolvida',
    );
  }
  const sourceRelative = source === sourceRoot ? '' : source.slice(sourceRoot.length + 1);
  if (realSource !== join(realRoot, sourceRelative)) {
    throw filesError(
      'metadata-public-target-invalid',
      'origem da identidade pública não pode conter symlink',
    );
  }

  const conflict = join(source, identity.slice(parent.target.length + 1));
  let conflictInfo = null;
  try {
    conflictInfo = lstatSync(conflict);
  } catch (error) {
    if (!(error !== null && typeof error === 'object' && error.code === 'ENOENT')) {
      throw filesError(
        'metadata-public-target-invalid',
        'fonte privada do marcador não pôde ser inspecionada',
      );
    }
  }
  if (conflictInfo !== null) {
    throw filesError(
      'metadata-public-source-conflict',
      'fonte privada não pode distribuir o marcador público',
    );
  }

  const root = resolve(volumesRoot);
  const target = resolve(root, identity);
  if (target !== root && !target.startsWith(`${root}/`)) {
    throw filesError('metadata-public-target-invalid', 'identidade pública escapa da raiz de volumes');
  }
  const publishedTree = resolve(root, parent.target);
  if (!target.startsWith(`${publishedTree}/`)) {
    throw filesError(
      'metadata-public-target-invalid',
      'marcador público precisa ficar sob a árvore publicada declarada',
    );
  }
  let parentInfo;
  try {
    parentInfo = lstatSync(dirname(target));
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
      return { markerExists: false };
    }
    throw filesError(
      'metadata-public-target-invalid',
      'pai do marcador público não pôde ser inspecionado',
    );
  }
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
    throw filesError(
      'metadata-public-target-invalid',
      'pai do marcador público precisa ser diretório real',
    );
  }

  preparePublicInstalledMetadata(api, { volumesRoot: root, publicIdentity: identity, metadata });

  let markerInfo = null;
  try {
    markerInfo = lstatSync(target);
  } catch (error) {
    if (!(error !== null && typeof error === 'object' && error.code === 'ENOENT')) {
      throw filesError(
        'metadata-public-target-invalid',
        'marcador público existente não pôde ser inspecionado',
      );
    }
  }
  return { markerExists: markerInfo !== null };
}

/**
 * Executa o backup verificado do catálogo anterior e dos diretórios declarados
 * dos alvos associados, com a parada por projeto feita pelo próprio helper.
 * A saída bruta nunca é propagada.
 *
 * @param {ReturnType<typeof readConfig>} config
 * @param {string} tree
 * @param {readonly Readonly<{ project: string, directory: string }>[]} associations
 */
function runBackup(config, tree, associations) {
  const script = fileURLToPath(new URL('./stack-backup-stack.sh', import.meta.url));
  const args = [
    script,
    '--staging-root', tree,
    '--catalog', config.catalogPath,
    '--backup-dir', config.backupDir,
    '--compose', config.compose,
  ];
  for (const association of associations) {
    args.push('--stack', association.project, association.directory);
  }

  const result = spawnSync('bash', args, {
    encoding: 'utf8',
    timeout: BACKUP_TIMEOUT_MS,
    maxBuffer: BACKUP_MAX_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error !== undefined) {
    return { ok: false, message: 'backup local não executou' };
  }
  if (result.status !== 0) {
    return { ok: false, message: `backup local falhou (código ${String(result.status)})` };
  }

  try {
    return { ok: true, entries: verifyBackupEntries(config.backupDir, associations) };
  } catch {
    return { ok: false, message: 'backup local não pôde ser verificado' };
  }
}

/**
 * Confere que cada manifesto publicado aponta para um tar regular não symlink
 * cujo sha256 recalculado coincide com o manifesto e o sidecar.
 *
 * @param {string} backupDir
 * @param {readonly Readonly<{ project: string }>[]} associations
 */
function verifyBackupEntries(backupDir, associations) {
  const entries = [];
  for (const { project } of associations) {
    const archive = join(backupDir, `${project}.tar`);
    const sidecar = join(backupDir, `${project}.tar.sha256`);
    const manifestPath = join(backupDir, `${project}.backup.json`);

    const info = lstatSync(archive);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error();
    const hash = createHash('sha256').update(readFileSync(archive)).digest('hex');

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (
      manifest === null ||
      typeof manifest !== 'object' ||
      manifest.project !== project ||
      manifest.archive !== `${project}.tar` ||
      manifest.sha256 !== hash
    ) {
      throw new Error();
    }
    const sidecarText = readFileSync(sidecar, 'utf8').trim();
    if (sidecarText !== `${hash}  ${project}.tar`) throw new Error();

    entries.push(Object.freeze({ project, path: archive, sha256: hash }));
  }
  return Object.freeze(entries);
}

/**
 * Forma pública do backup no resultado: diretório, primeiro caminho/hash e a
 * lista completa por projeto.
 *
 * @param {string} backupDir
 * @param {readonly Readonly<{ project: string, path: string, sha256: string }>[]} entries
 */
function backupResult(backupDir, entries) {
  return {
    dir: backupDir,
    path: entries[0]?.path ?? null,
    sha256: entries[0]?.sha256 ?? null,
    entries: [...entries],
  };
}

function refusedResult(config, stacks, refinements) {
  return {
    status: 'refused',
    ok: false,
    mode: config.mode,
    version: config.version,
    digest: null,
    stacks: stacks.stacks.map((entry) => entry.id),
    enabled: enabledIds(stacks),
    publications: 0,
    catalog: '',
    ...refinements,
  };
}

/**
 * Converte os bloqueios do preflight no contrato público do resultado:
 * `code`, `hostPort`, `protocol`, `requestedBy` (`{stack, service}`) e
 * `occupants` (`{owner, state}`) nos conflitos de porta.
 */
function mapBlockers(blockers, destination) {
  return blockers.map((blocker) => {
    if (blocker.port === undefined) {
      return {
        code: blocker.code,
        message: blocker.message,
        ...(blocker.stack === undefined ? {} : { stack: blocker.stack }),
        ...(blocker.stacks === undefined ? {} : { stacks: [...blocker.stacks] }),
      };
    }

    const port = blocker.port;
    const keys = port.requestedBy ?? (port.service === undefined ? [] : [port.service]);
    const requestedBy = [];
    const seen = new Set();
    for (const key of keys) {
      const slash = key.indexOf('/');
      const stack = slash === -1 ? (blocker.stack ?? '') : key.slice(0, slash);
      const service = slash === -1 ? key : key.slice(slash + 1);
      const identity = `${stack}/${service}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      requestedBy.push({ stack, service });
    }

    const occupants = [];
    const seenOccupants = new Set();
    for (const entry of destination) {
      if (entry === null || typeof entry !== 'object') continue;
      if (entry.hostPort !== port.hostPort || entry.protocol !== port.protocol) continue;
      const owner = typeof entry.owner === 'string' ? entry.owner : '';
      const state = entry.state;
      const identity = `${owner}\u0000${state ?? ''}`;
      if (seenOccupants.has(identity)) continue;
      seenOccupants.add(identity);
      occupants.push({ owner, ...(state === undefined ? {} : { state }) });
    }

    return {
      code: blocker.code,
      message: blocker.message,
      ...(port.hostPort === undefined ? {} : { hostPort: port.hostPort }),
      ...(port.protocol === undefined ? {} : { protocol: port.protocol }),
      requestedBy,
      occupants,
    };
  });
}

/** Executa o coletor. Qualquer falha é recusa explícita, nunca lista vazia. */
function collect(config) {
  const result = spawnSync(config.collector, [], {
    encoding: 'utf8',
    timeout: COLLECT_TIMEOUT_MS,
    maxBuffer: COLLECT_MAX_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (result.error !== undefined) {
    return { ok: false, message: 'coletor de portas não executou' };
  }
  if (result.status !== 0) {
    return { ok: false, message: `coletor de portas falhou (código ${String(result.status)})` };
  }

  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return { ok: false, message: 'coletor de portas não devolveu JSON válido' };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, message: 'coletor de portas não devolveu uma lista de portas' };
  }
  return { ok: true, entries: parsed };
}

/** Grava o resultado; falha de escrita é erro interno (70). */
function writeResult(path, payload) {
  try {
    writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    return true;
  } catch {
    return false;
  }
}

function reportRefusal(blockers) {
  for (const blocker of blockers) {
    process.stderr.write(`- [${blocker.code}] ${blocker.message}\n`);
  }
}

function reportUsage(message) {
  process.stderr.write(`stack-install-check: ${message}\n`);
}

/**
 * Lê o catálogo anterior sem alterá-lo. Ausente vira `null`; qualquer outra
 * falha de leitura é recusa pré-up.
 *
 * @param {string} path
 * @returns {{ ok: true, text: string | null } | { ok: false }}
 */
function readCatalogText(path) {
  try {
    return { ok: true, text: readFileSync(path, 'utf8') };
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
      return { ok: true, text: null };
    }
    return { ok: false };
  }
}

/**
 * Entradas de catálogo somente para os IDs habilitados, apontando para os
 * arquivos da árvore persistente. `project` só aparece quando declarado.
 *
 * @param {Readonly<{ stacks: readonly Readonly<{ id: string, compose: string, env?: string, project?: string }>[] }>} stacks
 * @param {string} tree
 * @param {readonly string[]} ids
 */
function buildCatalogEntries(stacks, tree, ids, plan, composeDir) {
  const byId = new Map(stacks.stacks.map((entry) => [entry.id, entry]));
  const entries = [];
  for (const id of ids) {
    const entry = byId.get(id);
    if (entry === undefined) continue;
    entries.push({
      id,
      compose: composeDir === '' ? join(tree, entry.compose) : join(composeDir, `${id}.yaml`),
      ...(entry.env === undefined ? {} : {
        env: plan.stacks.find((target) => target.id === entry.id).argv.at(-1),
      }),
      ...(entry.project === undefined ? {} : { project: entry.project }),
    });
  }
  return entries;
}


/** Comparação estrutural em memória, sem logar o conteúdo. */
function stableJson(value) {
  return JSON.stringify(value);
}

/**
 * Erro seguro para o resultado: código e mensagem dos helpers, sem saída bruta.
 *
 * @param {unknown} error
 * @param {string} fallbackCode
 * @param {string} fallbackMessage
 */
function safeError(error, fallbackCode, fallbackMessage) {
  const code =
    error !== null && typeof error === 'object' && typeof error.code === 'string'
      ? error.code
      : fallbackCode;
  const message = error instanceof Error && typeof error.message === 'string'
    ? error.message
    : fallbackMessage;
  return { code, message };
}

async function main(env) {
  let config;
  try {
    config = readConfig(env);
  } catch (error) {
    if (error instanceof UsageError) {
      reportUsage(error.message);
      return 64;
    }
    throw error;
  }

  let api;
  try {
    api = await loadApis();
  } catch (error) {
    if (error instanceof DependencyError) {
      reportUsage(error.message);
      return 69;
    }
    throw error;
  }

  let stacks = { stacks: [] };
  let release;
  try {
    release = api.loadManifestFile(config.manifestPath);
  } catch {
    const payload = refusedResult(config, { stacks: [] }, {
      reason: 'manifest-refused',
      blockers: [simpleBlocker('manifest-invalid', 'manifesto ou stacks inválido')],
    });
    if (!writeResult(config.resultPath, payload)) return 70;
    return 1;
  }

  if (release.version !== config.version) {
    const payload = refusedResult(config, stacks, {
      reason: 'manifest-refused',
      blockers: [
        simpleBlocker(
          'version-mismatch',
          `versão divergente: manifesto=${release.version} esperado=${config.version}`,
        ),
      ],
    });
    if (!writeResult(config.resultPath, payload)) return 70;
    reportRefusal(payload.blockers);
    return 1;
  }

  function refuseBundle(code, message) {
    const payload = refusedResult(config, stacks, {
      reason: 'bundle-refused',
      blockers: [simpleBlocker(code, message)],
    });
    reportRefusal(payload.blockers);
    return writeResult(config.resultPath, payload) ? 1 : 70;
  }
  const digests = new Set(release.artifacts.map((artifact) => artifact.digest));
  if (!/^sha256:[a-f0-9]{64}$/.test(config.digest) ||
      digests.size !== 1 || !digests.has(config.digest)) {
    return refuseBundle('digest-mismatch', 'digest único esperado não corresponde ao manifesto');
  }
  const bundleTool = fileURLToPath(new URL('./stack-target-bundle.py', import.meta.url));
  const extraction = spawnSync('python3', [
    bundleTool, '--bundle', config.bundle, '--sha256', config.digest,
    '--parent', config.workDir,
  ], { encoding: 'utf8', timeout: 120_000, maxBuffer: 65_536 });
  if (extraction.status !== 0) {
    return refuseBundle('bundle-verification-failed', 'bundle não pôde ser verificado e extraído');
  }
  let tree;
  try {
    ({ tree } = JSON.parse(extraction.stdout));
    if (typeof tree !== 'string' || dirname(tree) !== config.workDir) throw new Error();
  } catch {
    return refuseBundle('stack-manifest-invalid', 'manifesto de stacks inválido no bundle verificado');
  }

  // A árvore já existe. Em `apply` ela é retida depois de um `up` possível;
  // antes disso, qualquer falha remove somente a árvore de staging.
  const staged = { applyStarted: false };
  try {
    try {
      stacks = api.loadStackProductFile(join(tree, 'release', 'stacks.yaml'));
    } catch {
      return refuseBundle('stack-manifest-invalid', 'manifesto de stacks inválido no bundle verificado');
    }
    if (existsSync(join(tree, '.env'))) {
      return refuseBundle('bundle-env-not-allowed', '.env do bundle não é aceito');
    }

    const renderOptions = {
      manifest: stacks,
      root: tree,
      configRoot: config.configRoot,
      compose: config.compose,
    };

    let rendered;
    let renderedPlan = null;
    try {
      if (config.mode === 'apply') {
        const pair = await api.renderStackTargetsWithPlan(renderOptions);
        rendered = pair.renders;
        renderedPlan = pair.plan;
      } else {
        rendered = await api.renderStackTargets(renderOptions);
      }
    } catch (error) {
      const safe = safeError(error, 'render-failed', 'render interno falhou');
      const payload = refusedResult(config, stacks, {
        reason: 'render-failed',
        blockers: [simpleBlocker(safe.code, safe.message)],
      });
      if (!writeResult(config.resultPath, payload)) return 70;
      reportRefusal(payload.blockers);
      return 1;
    }

    const renderedList = Object.entries(rendered).map(([id, compose]) => ({ id, compose }));
    const base = {
      stacks,
      release,
      expectedDigest: config.digest,
      rendered: renderedList,
    };

    // Sondagem pura: publica porta de host real ou tem porta inválida?
    const dry = api.preflightStacks({ ...base, destination: [] });
    const needsCollection =
      dry.publications.length > 0 || dry.blockers.some((blocker) => blocker.port !== undefined);

    let destination = [];
    if (needsCollection) {
      const collected = collect(config);
      if (!collected.ok) {
        const payload = refusedResult(config, stacks, {
          reason: 'collect-failed',
          blockers: [simpleBlocker('collect-failed', collected.message)],
        });
        if (!writeResult(config.resultPath, payload)) return 70;
        reportRefusal(payload.blockers);
        return 1;
      }
      destination = collected.entries;
    }

    const final = api.preflightStacks({ ...base, destination });
    if (config.mode === 'check' && process.env.RELEASE_STACK_COLLECT === '1' &&
        final.blockers.every(({ code }) => code === 'duplicate-publication' || code === 'destination-conflict')) {
      const requests = final.publications.map(({ stack, service, hostPort, protocol }) =>
        ({ stack, service, hostPort, protocol }));
      const occupations = destination.map(({
        hostPort, protocol, owner, state, hostIp, composeProject, composeService, ssListener,
      }) => ({ hostPort, protocol, owner, state, hostIp, composeProject, composeService, ssListener }));
      const catalogPath = process.env.RELEASE_STACK_ASSOCIATION_CATALOG;
      if (!catalogPath) return writeResult(config.resultPath, { requests, occupations }) ? 0 : 70;
      if (!catalogPath.startsWith('/')) {
        return refuseBundle('catalog-path-invalid', 'catálogo de associação precisa ser absoluto');
      }
      const catalog = readCatalogText(catalogPath);
      if (!catalog.ok) return refuseBundle('catalog-read-failed', 'não foi possível ler o catálogo');
      let associations = [];
      try {
        if (catalog.text !== null) {
          const { entries } = parseCatalog(catalog.text);
          const assigned = JSON.parse(process.env.RELEASE_STACK_ASSOCIATION_IDS || '[]');
          if (!Array.isArray(assigned) || assigned.some((id) => typeof id !== 'string')) throw new Error();
          associations = stacks.stacks.flatMap(({ id, project = id, enabled }) =>
            enabled !== false && assigned.includes(id) &&
            entries.some((entry) => entry.id === id && entry.project === project && entry.enabled)
              ? [{ stack: id, project }] : []);
        }
      } catch {
        return refuseBundle('catalog-invalid', 'catálogo operacional inválido');
      }
      return writeResult(config.resultPath, { requests, occupations, associations }) ? 0 : 70;
    }
    if (!final.ok) {
      const payload = {
        status: 'refused',
        ok: false,
        mode: config.mode,
        version: config.version,
        digest: final.digest,
        stacks: [...final.stacks],
        enabled: enabledIds(stacks),
        publications: final.publications.length,
        catalog: '',
        reason: 'preflight-refused',
        blockers: mapBlockers(final.blockers, destination),
      };
      if (!writeResult(config.resultPath, payload)) return 70;
      reportRefusal(payload.blockers);
      return 1;
    }

    if (config.mode === 'apply') {
      const refusePreUp = (code, message) => {
        const payload = refusedResult(config, stacks, {
          reason: 'apply-refused',
          blockers: [simpleBlocker(code, message)],
        });
        if (!writeResult(config.resultPath, payload)) return 70;
        reportRefusal(payload.blockers);
        return 1;
      };

      // 0) O diretório operacional do Compose é validado antes de derivar
      //    `volumes/` e antes de qualquer up: precisa ser absoluto e ficar
      //    fora do workspace.
      if (config.composeDir !== '') {
        if (!isAbsolute(config.composeDir)) {
          return refusePreUp('compose-dir-invalid', 'RELEASE_STACK_COMPOSE_DIR precisa ser absoluto');
        }
        const workspace = (env.GITHUB_WORKSPACE ?? '').replace(/\/+$/, '');
        if (
          workspace !== '' &&
          (config.composeDir === workspace || config.composeDir.startsWith(`${workspace}/`))
        ) {
          return refusePreUp(
            'compose-dir-invalid',
            'RELEASE_STACK_COMPOSE_DIR precisa ficar fora do workspace',
          );
        }
      }

      // 1) Planeja o merge antes de qualquer up; nada é escrito aqui.
      const previous = readCatalogText(config.catalogPath);
      if (!previous.ok) {
        return refusePreUp('catalog-read-failed', 'não foi possível ler o catálogo anterior');
      }
      const associations = validatedAssociations(stacks, previous.text, config.assignedIds);

      // Metadado QA/PROD: versão canônica, commit/digests do manifesto e alvo
      // aprovado são construídos e validados antes de parar serviço ou fazer
      // backup. Nada é gravado aqui.
      let installedMetadata = null;
      let installedVersionPath = '';
      let publicMetadataPlan = null;
      try {
        installedMetadata = buildInstalledMetadata(api, {
          environment: config.metadataEnvironment,
          version: release.version,
          commit: release.commit,
          artifacts: release.artifacts,
        });
        if (installedMetadata !== null) {
          installedVersionPath = installedMetadataTarget(api, {
            configRoot: config.configRoot,
            environment: config.metadataEnvironment,
          });
        }
      } catch (error) {
        const safe = safeError(error, 'metadata-invalid', 'metadado de versão instalada recusado');
        return refusePreUp(safe.code, safe.message);
      }

      // Marcador público: a identidade declarada em `stacks.publicIdentity` só
      // pode ser projetada com o mesmo metadado oficial (QA/PROD) validado
      // acima. Sem ambiente declarado não há metadado e o marcador é recusado
      // antes de qualquer efeito.
      if (stacks.publicIdentity !== undefined && installedMetadata === null) {
        return refusePreUp(
          'metadata-public-required',
          'marcador público exige metadado oficial de versão instalada',
        );
      }

      // Volume operacional e marcador público derivados antes de qualquer
      // efeito: `prepareComposeDir` e as duas vias de `runBackup` reutilizam o
      // mesmo `volumesRoot`, e o marcador é pré-validado antes do backup. A
      // materialização continua depois da cópia e antes do up.
      const declaredFiles = Array.isArray(stacks.files) ? stacks.files : [];
      let volumesRoot = config.composeDir === '' ? '' : join(dirname(config.composeDir), 'volumes');
      let markerExists = false;
      if (stacks.publicIdentity !== undefined) {
        if (volumesRoot === '') {
          return refusePreUp(
            'compose-dir-required',
            'marcador público exige compose-dir operacional',
          );
        }
        try {
          markerExists = inspectPublicIdentityBeforeBackup(
            api,
            stacks,
            tree,
            volumesRoot,
            installedMetadata,
          ).markerExists;
        } catch (error) {
          const safe = safeError(
            error,
            'metadata-public-target-invalid',
            'marcador público recusado antes do backup',
          );
          return refusePreUp(safe.code, safe.message);
        }
      }

      // Diretório operacional do Compose preparado antes de backup/up: cria
      // se ausente e recusa symlink em qualquer componente.
      if (config.composeDir !== '') {
        const prepared = prepareComposeDir(config.composeDir, process.env.GITHUB_WORKSPACE ?? '');
        if (!prepared.ok) return refusePreUp('compose-dir-invalid', prepared.message);
      }

      let backupTaken = false;
      if (associations.length > 0) {
        if (config.composeDir === '') {
          return refusePreUp('compose-dir-required', 'atualização exige compose-dir operacional');
        }
        if (config.backupDir === '') {
          return refusePreUp('backup-dir-required', 'atualização exige backup-dir antes de parar serviços');
        }
        const backup = runBackup(
          config,
          tree,
          associations.map(({ project }) => ({ project, directory: volumesRoot })),
        );
        if (!backup.ok) return refusePreUp('backup-failed', backup.message);
        backupTaken = true;
      }

      // Publicação de conteúdo: exige diretório operacional de volumes e, se
      // já existe conteúdo no destino — ou um marcador público legado —,
      // backup antes do apply mesmo na primeira associação.
      if (declaredFiles.length > 0) {
        if (config.composeDir === '') {
          return refusePreUp('compose-dir-required', 'publicação de conteúdo exige compose-dir');
        }
        if (!backupTaken && (markerExists || hasExistingProductFiles(stacks, volumesRoot))) {
          if (config.backupDir === '') {
            return refusePreUp(
              'backup-dir-required',
              'publicação sobre conteúdo existente exige backup-dir',
            );
          }
          const ids = enabledIds(stacks);
          if (ids.length === 0) {
            return refusePreUp(
              'backup-target-required',
              'conteúdo existente exige ao menos um stack habilitado para backup',
            );
          }
          const backup = runBackup(
            config,
            tree,
            ids.map((id) => {
              const entry = stacks.stacks.find((item) => item.id === id);
              return { project: entry?.project ?? id, directory: volumesRoot };
            }),
          );
          if (!backup.ok) return refusePreUp('backup-failed', backup.message);
          backupTaken = true;
        }
      }

      let catalogPlan;
      try {
        catalogPlan = api.planStackCatalogMerge({
          catalogText: previous.text,
          entries: buildCatalogEntries(stacks, tree, enabledIds(stacks), renderedPlan, config.composeDir),
          assignedIds: config.assignedIds,
        });
      } catch (error) {
        const safe = safeError(error, 'catalog-plan-failed', 'planejamento do catálogo recusado');
        return refusePreUp(safe.code, safe.message);
      }

      // 2) Revalida o render efetivo com o mesmo contexto antes do up.
      let revalidated;
      try {
        revalidated = await api.renderStackTargetsWithPlan(renderOptions);
      } catch {
        return refusePreUp(
          'render-revalidation-failed',
          'render efetivo não pôde ser reconferido antes da aplicação',
        );
      }
      if (
        stableJson(revalidated.plan) !== stableJson(renderedPlan) ||
        stableJson(revalidated.renders) !== stableJson(rendered)
      ) {
        return refusePreUp(
          'render-revalidation-failed',
          'render efetivo divergiu antes da aplicação; nada foi aplicado',
        );
      }

      // 3) Com recibo habilitado, o staging privado e a ausência de recibo
      //    são validados antes de qualquer up; nada é escrito aqui.
      const receiptDir = config.receiptDir;
      if (receiptDir !== '') {
        let present = false;
        try {
          api.readReceipt({ dir: receiptDir });
          present = true;
        } catch (error) {
          const code = error !== null && typeof error === 'object' ? error.code : undefined;
          if (code !== 'receipt-not-found') {
            return refusePreUp(
              'receipt-staging-invalid',
              'staging do recibo inválido para esta execução',
            );
          }
          // Ausência de recibo é o estado esperado antes do up.
        }
        if (present) {
          return refusePreUp(
            'receipt-already-present',
            'recibo já existente; nada foi aplicado',
          );
        }
      }

      // 4) Valida origens/destinos e publica o conteúdo declarado antes de
      //    qualquer up: falha aqui não inicia serviço, não grava recibo nem
      //    resultado de sucesso, e a árvore ainda é descartada.
      let publishedFiles = 0;
      if (volumesRoot !== '') {
        let filesPlan;
        try {
          filesPlan = validateProductFiles(stacks, tree, volumesRoot);
        } catch (error) {
          const safe = safeError(error, 'files-invalid', 'conteúdo declarado recusado');
          return refusePreUp(safe.code, safe.message);
        }
        try {
          publishedFiles = publishProductFiles(filesPlan);
        } catch (error) {
          const safe = safeError(error, 'files-publish-failed', 'falha ao publicar conteúdo declarado');
          return refusePreUp(safe.code, safe.message);
        }
      }

      // 4.5) Marcador público de identidade: preparado e gravado depois de a
      //      árvore declarada estar publicada e antes de qualquer up. Usa o
      //      mesmo metadado oficial validado acima; `prepare` exige o pai já
      //      existente no layout publicado. No modo recibo a materialização
      //      também acontece antes do up; a verificação do recibo é externa.
      if (stacks.publicIdentity !== undefined) {
        if (volumesRoot === '') {
          return refusePreUp(
            'metadata-public-declaration-invalid',
            'marcador público exige files[] de árvore declarados',
          );
        }
        try {
          publicMetadataPlan = preparePublicInstalledMetadata(api, {
            volumesRoot,
            publicIdentity: stacks.publicIdentity,
            metadata: installedMetadata,
          });
          writePublicInstalledMetadata(publicMetadataPlan);
        } catch (error) {
          const safe = safeError(
            error,
            'metadata-public-write-failed',
            'falha ao materializar marcador público de identidade',
          );
          return refusePreUp(safe.code, safe.message);
        }
      }

      // 5) A partir daqui um up é possível: a árvore passa a ser retida.
      staged.applyStarted = true;
      let applied;
      try {
        applied = await api.applyStackTargets({
          plan: revalidated.plan,
          manifest: stacks,
          preflight: final,
        });
      } catch (error) {
        return incompleteApply(config, stacks, 'apply-failed', error);
      }

      // 6) Com recibo habilitado, grava `applied` e encerra com verificação e
      //    catálogo pendentes; verify e escrita do catálogo não são chamados.
      if (receiptDir !== '') {
        try {
          api.writeAppliedReceipt({
            dir: receiptDir,
            digest: config.digest,
            tree,
            applied: applied.applied,
          });
        } catch (error) {
          return incompleteApply(config, stacks, 'receipt-write-failed', error);
        }

        const receiptPayload = {
          status: 'ok',
          ok: true,
          mode: 'apply',
          version: config.version,
          digest: final.digest,
          stacks: [...final.stacks],
          enabled: enabledIds(stacks),
          publications: final.publications.length,
          catalog: config.catalogPath,
          applied: [...applied.applied],
          receipt: 'applied',
          verification: 'pending',
          catalogWrite: 'pending',
          files: publishedFiles,
        };
        if (!writeResult(config.resultPath, receiptPayload)) return 70;
        return 0;
      }

      // 7) Verifica somente o que foi realmente aplicado.
      if (applied.applied.length > 0) {
        try {
          await api.verifyStackTargets({
            plan: revalidated.plan,
            renders: revalidated.renders,
            appliedIds: applied.applied,
          });
        } catch (error) {
          return incompleteApply(config, stacks, 'verify-failed', error);
        }
      }

      // 7.4) Marcador público: verificado por bytes depois da verificação dos
      //      alvos e antes de persistir metadado e catálogo.
      if (publicMetadataPlan !== null) {
        try {
          verifyPublicInstalledMetadata(publicMetadataPlan);
        } catch (error) {
          return incompleteApply(config, stacks, 'metadata-public-verify-failed', error);
        }
      }

      // 7.5) Publica o Compose verificado no diretório operacional declarado,
      //      somente para os IDs realmente aplicados e sem seguir symlink.
      if (config.composeDir !== '') {
        try {
          for (const id of applied.applied) {
            const entry = stacks.stacks.find((item) => item.id === id);
            if (entry === undefined) {
              throw Object.assign(new Error(`stack aplicado ausente do manifesto: ${id}`), {
                code: 'compose-copy-invalid',
              });
            }
            const destination = join(config.composeDir, `${id}.yaml`);
            if (existsSync(destination)) {
              const current = lstatSync(destination);
              if (current.isSymbolicLink() || !current.isFile()) {
                throw Object.assign(new Error('destino do Compose não é arquivo regular'), {
                  code: 'compose-copy-invalid',
                });
              }
            }
            copyFileSync(join(tree, entry.compose), destination);
          }
        } catch (error) {
          return incompleteApply(config, stacks, 'compose-copy-failed', error);
        }
      }

      // 7.6) Metadado da versão instalada: atômico e somente depois da
      //      verificação local e do Compose, antes do catálogo. O modo recibo
      //      retorna acima, sem verificação local, e por isso não grava aqui.
      if (installedMetadata !== null) {
        try {
          writeInstalledMetadata(api, installedVersionPath, installedMetadata);
        } catch (error) {
          return incompleteApply(config, stacks, 'metadata-write-failed', error);
        }
      }

      // 8) Só depois de aplicar e verificar o catálogo é gravado.
      try {
        api.writeStackCatalogAtomic(config.catalogPath, catalogPlan);
      } catch (error) {
        return incompleteApply(config, stacks, 'catalog-write-failed', error);
      }

      const payload = {
        status: 'ok',
        ok: true,
        mode: 'apply',
        version: config.version,
        digest: final.digest,
        stacks: [...final.stacks],
        enabled: enabledIds(stacks),
        publications: final.publications.length,
        catalog: config.catalogPath,
        files: publishedFiles,
      };
      if (!writeResult(config.resultPath, payload)) return 70;
      return 0;
    }

    const payload = {
      status: 'ok',
      ok: true,
      mode: 'check',
      version: config.version,
      digest: final.digest,
      stacks: [...final.stacks],
      enabled: enabledIds(stacks),
      publications: final.publications.length,
      catalog: '',
    };

    if (!writeResult(config.resultPath, payload)) {
      process.stderr.write('stack-install-check: falha ao gravar o resultado\n');
      return 70;
    }
    return 0;
  } finally {
    if (config.mode === 'apply' && !staged.applyStarted) {
      rmSync(tree, { recursive: true, force: true });
    }
  }
}

/** Falha depois de um up possível: a árvore fica retida e o catálogo intocado. */
function incompleteApply(config, stacks, reason, error) {
  const safe = safeError(error, reason, 'aplicação não pôde ser concluída');
  const applied = error !== null && typeof error === 'object' && Array.isArray(error.applied)
    ? error.applied.filter((id) => typeof id === 'string')
    : undefined;
  const payload = refusedResult(config, stacks, {
    reason,
    blockers: [simpleBlocker(safe.code, safe.message)],
    ...(applied === undefined ? {} : { applied }),
  });
  if (!writeResult(config.resultPath, payload)) return 70;
  reportRefusal(payload.blockers);
  return 1;
}

function simpleBlocker(code, message) {
  return { code, message };
}

if (process.argv[1] !== undefined) {
  const { pathToFileURL } = await import('node:url');
  if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = await main(process.env);
  }
}

export { main, mapBlockers, readConfig };
