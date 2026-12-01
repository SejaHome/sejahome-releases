#!/usr/bin/env node
/**
 * stack-install-check.mjs — corpo do `mode=check` do instalador de stacks.
 *
 * É chamado por `scripts/stack-install.sh` já sob o lock do host, com o
 * contrato `RELEASE_*` no ambiente. Este arquivo não adquire lock, não aplica,
 * não escreve catálogo e não faz rede; usa as APIs `dist` existentes.
 *
 * Ordem:
 *   1. lê `release/stacks.yaml` e `release.yaml` com os carregadores do produto;
 *   2. confere `RELEASE_VERSION` contra a versão do manifesto;
 *   3. renderiza internamente com `renderStackTargets` (um Compose por stack);
 *   4. decide a coleta por `preflightStacks` puro sobre inventário vazio: só
 *      coleta quando há publicação de host real ou porta inválida;
 *   5. coleta com `RELEASE_STACK_COLLECTOR` e recusa inventário falho, nunca
 *      presumindo lista vazia;
 *   6. roda o preflight final e grava o resultado JSON em `RELEASE_RESULT`,
 *      com todos os conflitos no mesmo retorno.
 *
 * `mode=apply` é recusado (78). Nada é aplicado neste recorte.
 *
 * Códigos de saída: 0 ok; 1 recusa com resultado gravado; 64 uso/ambiente;
 * 69 dependência (módulo `dist`) ausente; 70 falha interna ao gravar; 78
 * `apply` recusado.
 */

import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { writeFileSync } from 'node:fs';

const COLLECT_TIMEOUT_MS = 120_000;
const COLLECT_MAX_BYTES = 4 * 1024 * 1024;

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

class ApplyRefusedError extends Error {
  constructor() {
    super('mode=apply não implementado neste recorte; nada foi aplicado');
    this.name = 'ApplyRefusedError';
  }
}

/** Lê o contrato de ambiente. O shell já validou a maior parte disto. */
function readConfig(env) {
  const mode = env.RELEASE_MODE ?? 'check';
  if (mode === 'apply') throw new ApplyRefusedError();
  if (mode !== 'check') {
    throw new UsageError('RELEASE_MODE inválido: use check; apply é recusado');
  }

  const required = [
    'RELEASE_LOCK',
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
  if ((env.RELEASE_STACK_CATALOG ?? '') !== '') {
    throw new UsageError('RELEASE_STACK_CATALOG precisa ficar vazio em mode=check');
  }
  if (env.RELEASE_STACKS) throw new UsageError('manifesto de stacks externo recusado');
  if ((env.RENDER_JSON ?? '') !== '' || (env.DESTINATION_JSON ?? '') !== '') {
    throw new UsageError('render e inventário são internos; JSON externo é recusado');
  }

  return {
    mode: 'check',
    manifestPath: env.RELEASE_MANIFEST,
    workDir: env.RELEASE_WORK_DIR,
    version: env.RELEASE_VERSION,
    digest: env.RELEASE_DIGEST,
    bundle: env.RELEASE_BUNDLE,
    resultPath: env.RELEASE_RESULT,
    compose:
      env.RELEASE_STACK_COMPOSE === undefined || env.RELEASE_STACK_COMPOSE === ''
        ? 'docker'
        : env.RELEASE_STACK_COMPOSE,
    collector: env.RELEASE_STACK_COLLECTOR,
  };
}

/**
 * Carrega as APIs `dist` e o render interno. `dist` precisa existir: o helper
 * não reimplementa validação nem regra de portas.
 */
async function loadApis() {
  let manifest;
  let product;
  let preflight;
  let render;
  try {
    [manifest, product, preflight, render] = await Promise.all([
      import('../dist/src/manifest.js'),
      import('../dist/src/stack-product.js'),
      import('../dist/cli/stack-preflight.js'),
      import('./stack-target-render.mjs'),
    ]);
  } catch {
    throw new DependencyError('módulos dist indisponíveis; execute pnpm build');
  }

  if (
    typeof manifest.loadManifestFile !== 'function' ||
    typeof product.loadStackProductFile !== 'function' ||
    typeof preflight.preflightStacks !== 'function' ||
    typeof render.renderStackTargets !== 'function'
  ) {
    throw new DependencyError('módulos dist incompletos; execute pnpm build');
  }

  return {
    loadManifestFile: manifest.loadManifestFile,
    loadStackProductFile: product.loadStackProductFile,
    preflightStacks: preflight.preflightStacks,
    renderStackTargets: render.renderStackTargets,
  };
}

function enabledIds(stacks) {
  return stacks.stacks.filter((entry) => entry.enabled !== false).map((entry) => entry.id);
}

function refusedResult(config, stacks, refinements) {
  return {
    status: 'refused',
    ok: false,
    mode: 'check',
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

async function main(env) {
  let config;
  try {
    config = readConfig(env);
  } catch (error) {
    if (error instanceof ApplyRefusedError) {
      reportUsage(error.message);
      return 78;
    }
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
    stacks = api.loadStackProductFile(join(tree, 'release', 'stacks.yaml'));
  } catch {
    return refuseBundle('stack-manifest-invalid', 'manifesto de stacks inválido no bundle verificado');
  }
  if (existsSync(join(tree, '.env')) || stacks.stacks.some((stack) => stack.env !== undefined)) {
    return refuseBundle('env-not-configured', 'ambiente local exige configuração explícita; .env do bundle não é usado');
  }

  let rendered;
  try {
    rendered = await api.renderStackTargets({
      manifest: stacks,
      root: tree,
      compose: config.compose,
    });
  } catch (error) {
    const code = error !== null && typeof error === 'object' && typeof error.code === 'string'
      ? error.code
      : 'render-failed';
    const message = error instanceof Error ? error.message : 'render interno falhou';
    const payload = refusedResult(config, stacks, {
      reason: 'render-failed',
      blockers: [simpleBlocker(code, message)],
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
  const payload = {
    status: final.ok ? 'ok' : 'refused',
    ok: final.ok,
    mode: 'check',
    version: config.version,
    digest: final.digest,
    stacks: [...final.stacks],
    enabled: enabledIds(stacks),
    publications: final.publications.length,
    catalog: '',
    ...(final.ok
      ? {}
      : { reason: 'preflight-refused', blockers: mapBlockers(final.blockers, destination) }),
  };

  if (!writeResult(config.resultPath, payload)) {
    process.stderr.write('stack-install-check: falha ao gravar o resultado\n');
    return 70;
  }
  if (!final.ok) {
    reportRefusal(payload.blockers);
    return 1;
  }
  return 0;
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
