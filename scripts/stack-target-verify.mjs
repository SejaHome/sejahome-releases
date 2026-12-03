#!/usr/bin/env node
/**
 * stack-target-verify.mjs — verificação dos alvos aplicados antes do catálogo.
 *
 * Recebe em memória o plano e os renders produzidos por
 * `stack-target-render.mjs` (mesmo processo, sem reler argv nem callback
 * externo) e consulta o estado observado com `docker compose ps --format
 * json`, usando o cwd, o executável, o argv base e o ambiente do próprio
 * plano. Nada é reaplicado, gravado ou buscado na rede.
 *
 * Regras deste recorte:
 *   - só são verificados os alvos aplicados: `appliedIds` é obrigatório, é
 *     validado contra o plano e seleciona os stacks na ordem do próprio plano;
 *     ids desconhecidos, repetidos ou lista vazia bloqueiam;
 *   - o conjunto esperado por stack é o de todos os serviços do render
 *     recebido, exceto `deploy.replicas: 0`; `profiles` não é reinterpretado
 *     com o ambiente do processo, porque a seleção já foi feita por `compose
 *     config` (inclusive via `COMPOSE_PROFILES` do `--env-file`), que devolve
 *     apenas os serviços ativos;
 *   - a verificação inicial cobre apenas serviços de longa duração. Serviços
 *     observados fora do conjunto esperado — por exemplo, jobs one-shot de
 *     produtos legados já presentes no mesmo projeto Compose — são ignorados,
 *     nunca promovidos a falha nem reescritos; o render ativo não distingue um
 *     one-shot declarado como serviço comum, então esse caso entra no conjunto
 *     esperado e bloqueia, limite anotado no retorno da entrega;
 *   - cada serviço esperado precisa ter ao menos um contêiner observado;
 *     estado diferente de `running`, saúde `unhealthy`/`starting` ou saúde
 *     desconhecida bloqueiam;
 *   - a resposta de `compose ps --format json` é aceita como lista JSON (forma
 *     observada nesta camada) ou como NDJSON, uma linha por objeto, sempre
 *     exigindo `Service` e `State` textuais; formato diferente bloqueia.
 *     A forma NDJSON entra como defensiva testada, não como suposição de que
 *     o Compose a emita nesta versão;
 *   - stdout e stderr brutos do Compose nunca são impressos, anexados ao
 *     erro, ao resultado ou a log; mensagens citam apenas id de stack e nome
 *     de serviço esperado, e nenhum código de estado bruto é propagado;
 *   - não aceita estado, plano ou render externos: opções desconhecidas são
 *     recusadas;
 *   - não liga ao instalador, não altera catálogo, não adquire lock e não
 *     faz rede.
 */

import { spawn } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

const ALLOWED_OPTIONS = new Set([
  'plan',
  'renders',
  'appliedIds',
  'timeoutMs',
  'maxOutputBytes',
]);

/** Saúde aceita para um contêiner em execução. Ausente/vazia = sem healthcheck. */
const HEALTHY = new Set(['', 'healthy']);

/**
 * Erro seguro da verificação. `message` nunca inclui stdout, stderr, conteúdo
 * de ambiente ou código bruto de estado/saúde do Compose.
 */
export class StackTargetVerifyError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ id?: string, service?: string, exitCode?: number }} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StackTargetVerifyError';
    this.code = code;
    if (details.id !== undefined) this.id = details.id;
    if (details.service !== undefined) this.service = details.service;
    if (details.exitCode !== undefined) this.exitCode = details.exitCode;
  }
}

/** @param {string} code @param {string} message @param {{ id?: string, service?: string }} [details] @returns {never} */
function fail(code, message, details = {}) {
  throw new StackTargetVerifyError(code, message, details);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Verifica somente os alvos aplicados declarados em `appliedIds`, na ordem do
 * plano, e devolve apenas o conjunto efetivamente aprovado por stack.
 *
 * @param {{
 *   plan: Readonly<{
 *     root: string,
 *     stacks: readonly Readonly<{
 *       id: string,
 *       cwd: string,
 *       executable: string,
 *       argv: readonly string[],
 *       env: Readonly<Record<string, string | undefined>>,
 *     }>[],
 *   }>,
 *   renders: Record<string, object>,
 *   appliedIds: readonly string[],
 *   timeoutMs?: number,
 *   maxOutputBytes?: number,
 * }} options
 * @returns {Promise<Readonly<{
 *   ok: true,
 *   stacks: readonly Readonly<{
 *     id: string,
 *     services: readonly string[],
 *   }>[],
 * }>>}
 */
export async function verifyStackTargets(options) {
  if (!isPlainObject(options)) {
    fail('verify-input-invalid', 'opções da verificação inválidas');
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTIONS.has(key)) {
      fail('verify-external-not-allowed', 'opção não aceita: estado ou render externo é proibido');
    }
  }

  const { plan, renders, appliedIds, timeoutMs, maxOutputBytes } = options;
  const timeout = normalizePositiveInteger('timeoutMs', timeoutMs, DEFAULT_TIMEOUT_MS, 600_000);
  const maxBytes = normalizePositiveInteger(
    'maxOutputBytes',
    maxOutputBytes,
    DEFAULT_MAX_OUTPUT_BYTES,
    64 * 1024 * 1024,
  );

  const targets = readPlan(plan);
  if (!isPlainObject(renders)) {
    fail('verify-render-invalid', 'renders do plano precisam ser objeto');
  }
  const applied = readAppliedIds(appliedIds, targets);

  const verifiedStacks = [];
  for (const target of targets) {
    if (!applied.has(target.id)) continue;
    const render = readRender(renders, target.id);
    const expected = expectedServices(render);
    if (expected.length === 0) {
      verifiedStacks.push(Object.freeze({ id: target.id, services: Object.freeze([]) }));
      continue;
    }

    // Containers recém-criados podem ainda estar iniciando; aguarda até 120 s
    // por um estado saudável antes de considerar a verificação falha.
    const deadline = Date.now() + 120_000;
    for (;;) {
      const raw = await runComposePs(target, { timeoutMs: timeout, maxOutputBytes: maxBytes });
      const observed = parsePsOutput(raw, target.id);
      try {
        verifyObserved(target, expected, observed);
        break;
      } catch (error) {
        const retryable = error !== null && typeof error === 'object' &&
          ['verify-health-blocked', 'verify-service-missing', 'verify-state-unexpected'].includes(error.code);
        if (!retryable || Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }

    verifiedStacks.push(
      Object.freeze({ id: target.id, services: Object.freeze(expected.slice()) }),
    );
  }

  return Object.freeze({ ok: true, stacks: Object.freeze(verifiedStacks) });
}

/**
 * Valida a prova explícita de quais alvos foram aplicados. A lista precisa ser
 * não vazia, sem repetição e conter apenas ids presentes no plano.
 *
 * @param {unknown} value
 * @param {readonly { id: string }[]} targets
 * @returns {Set<string>}
 */
function readAppliedIds(value, targets) {
  if (!Array.isArray(value) || value.length === 0) {
    fail('verify-input-invalid', 'appliedIds precisa ser uma lista não vazia de alvos aplicados');
  }
  const known = new Set(targets.map((target) => target.id));
  const applied = new Set();
  for (const id of value) {
    if (typeof id !== 'string' || id.length === 0) {
      fail('verify-input-invalid', 'appliedIds contém id inválido');
    }
    if (!known.has(id)) {
      fail('verify-input-invalid', `appliedIds contém alvo fora do plano: ${id}`, { id });
    }
    if (applied.has(id)) {
      fail('verify-input-invalid', `appliedIds repetido: ${id}`, { id });
    }
    applied.add(id);
  }
  return applied;
}

/**
 * @param {unknown} plan
 * @returns {readonly {
 *   id: string,
 *   cwd: string,
 *   executable: string,
 *   argv: readonly string[],
 *   env: Readonly<Record<string, string | undefined>>,
 * }[]}
 */
function readPlan(plan) {
  if (!isPlainObject(plan) || !Array.isArray(plan.stacks)) {
    fail('verify-input-invalid', 'plano do render inválido');
  }
  const targets = [];
  const seen = new Set();
  for (const entry of plan.stacks) {
    if (!isPlainObject(entry)) {
      fail('verify-input-invalid', 'entrada do plano inválida');
    }
    const { id, cwd, executable, argv, env } = entry;
    if (typeof id !== 'string' || id.length === 0) {
      fail('verify-input-invalid', 'entrada do plano sem id');
    }
    if (seen.has(id)) {
      fail('verify-input-invalid', 'plano com id de stack duplicado');
    }
    seen.add(id);
    if (typeof cwd !== 'string' || cwd.length === 0) {
      fail('verify-input-invalid', `${id}: cwd do plano inválido`, { id });
    }
    if (typeof executable !== 'string' || executable.length === 0) {
      fail('verify-input-invalid', `${id}: executável do plano inválido`, { id });
    }
    if (!Array.isArray(argv) || argv.some((arg) => typeof arg !== 'string')) {
      fail('verify-input-invalid', `${id}: argv do plano inválido`, { id });
    }
    if (!isPlainObject(env) || Object.values(env).some((value) => typeof value !== 'string')) {
      fail('verify-input-invalid', `${id}: ambiente do plano inválido`, { id });
    }
    targets.push(
      Object.freeze({
        id,
        cwd,
        executable,
        argv: Object.freeze([...argv]),
        env,
      }),
    );
  }
  return Object.freeze(targets);
}

/**
 * @param {Record<string, object>} renders
 * @param {string} id
 * @returns {{ services: Record<string, unknown> }}
 */
function readRender(renders, id) {
  if (!Object.hasOwn(renders, id)) {
    fail('verify-render-invalid', `${id}: render ausente para a verificação`, { id });
  }
  const render = renders[id];
  if (
    !isPlainObject(render) ||
    !isPlainObject(render.services)
  ) {
    fail('verify-render-invalid', `${id}: render inválido para a verificação`, { id });
  }
  return render;
}

/**
 * Serviços do render recebido que devem estar em execução. O render já foi
 * filtrado pelo `compose config` do plano ativo, inclusive por
 * `COMPOSE_PROFILES` vindo do `--env-file`; portanto nenhuma seleção de perfil
 * é refeita aqui. Apenas réplicas zeradas ficam fora, e formato inesperado no
 * render bloqueia.
 *
 * @param {{ services: Record<string, unknown> }} render
 * @returns {string[]}
 */
function expectedServices(render) {
  const expected = [];
  for (const [name, service] of Object.entries(render.services)) {
    if (name.length === 0) {
      fail('verify-render-invalid', 'render com nome de serviço vazio');
    }
    if (!isPlainObject(service)) {
      fail('verify-render-invalid', `serviço ${name} inválido no render`, { service: name });
    }

    const deploy = service.deploy;
    if (deploy !== undefined) {
      if (!isPlainObject(deploy)) {
        fail('verify-render-invalid', `serviço ${name} com deploy inválido`, { service: name });
      }
      const replicas = deploy.replicas;
      if (replicas !== undefined) {
        if (!Number.isInteger(replicas) || replicas < 0) {
          fail('verify-render-invalid', `serviço ${name} com replicas inválidas`, { service: name });
        }
        if (replicas === 0) continue;
      }
    }

    expected.push(name);
  }
  return expected;
}

/**
 * Interpreta a resposta de `compose ps --format json` sem expor o conteúdo.
 * Aceita a lista JSON observada e, defensivamente, NDJSON de um objeto por
 * linha; qualquer outro formato bloqueia.
 *
 * @param {string} raw
 * @param {string} id
 * @returns {{ service: string, state: string, health: string }[]}
 */
function parsePsOutput(raw, id) {
  const items = parsePsItems(raw, id);

  const containers = [];
  for (const item of items) {
    if (!isPlainObject(item)) {
      fail('verify-invalid-output', `${id}: item inválido na resposta do Compose ps`, { id });
    }
    const service = item.Service;
    if (typeof service !== 'string' || service.length === 0) {
      fail('verify-invalid-output', `${id}: contêiner sem Service na resposta do Compose ps`, { id });
    }
    const state = item.State;
    if (typeof state !== 'string' || state.length === 0) {
      fail('verify-invalid-output', `${id}: contêiner sem State na resposta do Compose ps`, { id });
    }
    const health = item.Health;
    if (health !== undefined && typeof health !== 'string') {
      fail('verify-invalid-output', `${id}: Health inválido na resposta do Compose ps`, { id });
    }
    containers.push({ service, state, health: health ?? '' });
  }
  return containers;
}

/**
 * @param {string} raw
 * @param {string} id
 * @returns {unknown[]}
 */
function parsePsItems(raw, id) {
  const text = raw.trim();
  if (text === '') {
    fail('verify-invalid-output', `${id}: resposta do Compose ps vazia`, { id });
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (parsed !== undefined) {
    // Uma única linha de NDJSON também é um objeto JSON completo.
    if (isPlainObject(parsed)) return [parsed];
    if (!Array.isArray(parsed)) {
      fail('verify-invalid-output', `${id}: resposta do Compose ps não é uma lista`, { id });
    }
    return parsed;
  }

  const items = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let item;
    try {
      item = JSON.parse(trimmed);
    } catch {
      fail('verify-invalid-output', `${id}: resposta do Compose ps não é JSON válido`, { id });
    }
    items.push(item);
  }
  if (items.length === 0) {
    fail('verify-invalid-output', `${id}: resposta do Compose ps vazia`, { id });
  }
  return items;
}

/**
 * @param {{ id: string, service?: string }} target
 * @param {readonly string[]} expected
 * @param {{ service: string, state: string, health: string }[]} observed
 */
function verifyObserved(target, expected, observed) {
  const byService = new Map();
  for (const container of observed) {
    const list = byService.get(container.service);
    if (list === undefined) byService.set(container.service, [container]);
    else list.push(container);
  }

  for (const service of expected) {
    const containers = byService.get(service);
    if (containers === undefined || containers.length === 0) {
      fail('verify-service-missing', `${target.id}: serviço esperado ausente: ${service}`, {
        id: target.id,
        service,
      });
    }
    for (const container of containers) {
      if (container.state !== 'running') {
        fail('verify-state-unexpected', `${target.id}: ${service} não está em execução`, {
          id: target.id,
          service,
        });
      }
      if (!HEALTHY.has(container.health)) {
        fail('verify-health-blocked', `${target.id}: ${service} sem saúde confirmada`, {
          id: target.id,
          service,
        });
      }
    }
  }
}

function normalizePositiveInteger(name, value, fallback, maximum) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0 || value > maximum) {
    fail('verify-input-invalid', `${name} inválido`);
  }
  return value;
}

/**
 * Executa `compose ps --format json` com o plano já montado. O argv base é
 * copiado e recebe apenas o subcomando de consulta.
 *
 * @param {{
 *   id: string,
 *   cwd: string,
 *   executable: string,
 *   argv: readonly string[],
 *   env: Readonly<Record<string, string | undefined>>,
 * }} target
 * @param {{ timeoutMs: number, maxOutputBytes: number }} execution
 * @returns {Promise<string>}
 */
function runComposePs(target, execution) {
  const { cwd, executable, env, id } = target;
  const args = [...target.argv, 'ps', '--format', 'json'];
  const { timeoutMs, maxOutputBytes } = execution;

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let child;

    const failWith = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child !== undefined) child.kill('SIGKILL');
      rejectPromise(error);
    };

    const timer = setTimeout(() => {
      failWith(
        new StackTargetVerifyError('verify-timeout', `${id}: consulta do Compose expirou`, { id }),
      );
    }, timeoutMs);

    try {
      child = spawn(executable, args, {
        cwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      failWith(
        new StackTargetVerifyError(
          'verify-compose-unavailable',
          `${id}: Compose indisponível para verificação`,
          { id },
        ),
      );
      return;
    }

    const chunks = [];
    let size = 0;

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxOutputBytes) {
        failWith(
          new StackTargetVerifyError(
            'verify-output-too-large',
            `${id}: saída do Compose excede o limite`,
            { id },
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    child.on('error', () => {
      failWith(
        new StackTargetVerifyError(
          'verify-compose-unavailable',
          `${id}: Compose indisponível para verificação`,
          { id },
        ),
      );
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        failWith(
          new StackTargetVerifyError('verify-failed', `${id}: Compose falhou na verificação`, {
            id,
            ...(typeof code === 'number' ? { exitCode: code } : {}),
          }),
        );
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolvePromise(Buffer.concat(chunks).toString('utf8'));
    });
  });
}
