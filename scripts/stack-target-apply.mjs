#!/usr/bin/env node
/**
 * stack-target-apply.mjs — aplica o plano in-memory produzido pelo render.
 *
 * Este helper existe para uso futuro DENTRO do instalador comum, no mesmo
 * processo e sob o mesmo lock de host already adquirido pelo chamador. Ele não
 * adquire lock, não relê arquivos, não executa `config` de novo e não aceita
 * argv, ambiente, JSON externo ou callback: consome apenas objetos em memória
 * do próprio processo.
 *
 * Contrato:
 *   - `plan` é o plano exato devolvido por `renderStackTargetsWithPlan`
 *     (`root`, `stacks` congelados com `cwd`, `executable`, `argv` e `env`);
 *   - `manifest` é o manifesto de stacks já validado usado no render; dele vem
 *     somente `id` e `enabled` (ausente = habilitado);
 *   - `preflight` é o resultado de `preflightStacks` para o lote completo,
 *     inclusive IDs `enabled: false`;
 *   - a cobertura é exata e na mesma ordem: plano, manifesto e preflight
 *     precisam listar os mesmos IDs, sem ausência, extra ou duplicidade;
 *   - `preflight.ok` precisa ser `true` e `blockers` precisa estar vazio;
 *     qualquer recusa encerra antes de qualquer `up`;
 *   - o `up` usa `[...argv, 'up', '-d']`, o mesmo `cwd`, `executable` e `env`
 *     do plano; somente IDs habilitados são aplicados e desabilitados são
 *     devolvidos como preservados;
 *   - os processos são sequenciais e a primeira falha interrompe a aplicação;
 *   - stdout/stderr do Compose são descartados e nunca entram em erro, retorno
 *     ou log; o erro traz apenas código, ID, código de saída e os IDs já
 *     aplicados;
 *   - `timeoutMs` é a única opção numérica aceita. Chaves desconhecidas,
 *     valores de função e planos mutáveis são recusados.
 *
 * Recorte de parada:
 *   - `stopStackTargets({ plan, manifest, appliedIds, timeoutMs })` é uma
 *     função separada e opcional; não altera o comportamento de
 *     `applyStackTargets` e não é chamada pelo instalador;
 *   - usa o mesmo `cwd`, `executable`, `argv` e `env` do plano do render e
 *     executa somente `[...argv, 'stop']` para os alvos habilitados listados em
 *     `appliedIds`; nunca aplica `down`, `rm`, `--volumes` ou `-v`;
 *   - `appliedIds` precisa ser subconjunto dos IDs do plano/manifesto, sem
 *     duplicidade, e todos precisam estar habilitados;
 *   - a falha segue o mesmo contrato seguro de erro, sem expor saída.
 *
 * Limites deste recorte:
 *   - não é chamado pelo instalador, não verifica estado final, não escreve
 *     catálogo/resultado e não faz rollback;
 *   - o plano não congela o conteúdo dos arquivos referenciados; o chamador
 *     precisa garantir que Compose e `env` não mudaram entre render,
 *     preflight e aplicação;
 *   - não executa Docker real nem host nos testes.
 */

import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';

const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 1_800_000;

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F]/;

const ALLOWED_OPTIONS = new Set(['plan', 'manifest', 'preflight', 'timeoutMs']);
const STOP_ALLOWED_OPTIONS = new Set(['plan', 'manifest', 'appliedIds', 'timeoutMs']);

const FORBIDDEN_STOP_ARGUMENTS = new Set(['down', 'rm', '-v', '--volumes']);

/**
 * Erro seguro da aplicação. `message` nunca inclui stdout, stderr, ambiente,
 * conteúdo de Compose ou saída bruta do Compose.
 */
export class StackTargetApplyError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ id?: string, exitCode?: number, applied?: readonly string[] }} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StackTargetApplyError';
    this.code = code;
    if (details.id !== undefined) this.id = details.id;
    if (details.exitCode !== undefined) this.exitCode = details.exitCode;
    if (details.applied !== undefined) this.applied = Object.freeze([...details.applied]);
  }
}

/**
 * Aplica somente os alvos habilitados do plano do render.
 *
 * Deve ser chamado no mesmo processo e sob o mesmo lock do render e do
 * preflight. Não recebe callback, argv, ambiente nem JSON externo.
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
 *   manifest: Readonly<{
 *     schema: 1,
 *     stacks: readonly Readonly<{ id: string, enabled?: boolean }>[],
 *   }>,
 *   preflight: Readonly<{
 *     ok: boolean,
 *     stacks: readonly string[],
 *     blockers: readonly unknown[],
 *   }>,
 *   timeoutMs?: number,
 * }} options
 * @returns {Promise<Readonly<{
 *   applied: readonly string[],
 *   skipped: readonly string[],
 * }>>}
 */
export async function applyStackTargets(options) {
  const { plan, manifest, preflight, timeoutMs } = readOptions(options);
  const targetPlan = readPlan(plan);
  const targetManifest = readManifest(manifest);
  const targetPreflight = readPreflight(preflight);

  verifyCoverage(targetPlan, targetManifest, targetPreflight);

  const applied = [];
  const skipped = [];

  for (const target of targetPlan.stacks) {
    if (!targetManifest.enabledById.get(target.id)) {
      skipped.push(target.id);
      continue;
    }

    await runComposeUp(target, timeoutMs, applied);
    applied.push(target.id);
  }

  return Object.freeze({
    applied: Object.freeze(applied),
    skipped: Object.freeze(skipped),
  });
}

/**
 * Para somente os alvos habilitados informados em `appliedIds`, usando o mesmo
 * alvo do plano do render. Executa `[...argv, 'stop']`, sem lista de serviços,
 * de modo que o Compose pare apenas os serviços do projeto do alvo e nunca
 * execute `down` ou remova volumes.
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
 *   manifest: Readonly<{
 *     schema: 1,
 *     stacks: readonly Readonly<{ id: string, enabled?: boolean }>[],
 *   }>,
 *   appliedIds: readonly string[],
 *   timeoutMs?: number,
 * }} options
 * @returns {Promise<Readonly<{ stopped: readonly string[] }>>}
 */
export async function stopStackTargets(options) {
  const { plan, manifest, appliedIds, timeoutMs } = readStopOptions(options);
  const targetPlan = readPlan(plan);
  const targetManifest = readManifest(manifest);
  const targets = readStopTargets(appliedIds, targetPlan, targetManifest);

  const stopped = [];
  for (const target of targets) {
    await runComposeCommand(target, timeoutMs, stopped, STOP_COMMAND);
    stopped.push(target.id);
  }

  return Object.freeze({ stopped: Object.freeze(stopped) });
}

const STOP_COMMAND = Object.freeze({
  extraArgs: Object.freeze(['stop']),
  timeoutCode: 'stop-timeout',
  timeoutMessage: 'parada do Compose expirou',
  unavailableCode: 'stop-compose-unavailable',
  unavailableMessage: 'Compose indisponível para parar',
  failedCode: 'stop-failed',
  failedMessage: 'Compose stop falhou',
});

function readStopOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new StackTargetApplyError('stop-input-invalid', 'opções de parada inválidas');
  }

  for (const key of Object.keys(options)) {
    if (!STOP_ALLOWED_OPTIONS.has(key)) {
      throw new StackTargetApplyError(
        'stop-external-not-allowed',
        'opção não aceita: argumento externo é proibido',
      );
    }
  }

  for (const key of STOP_ALLOWED_OPTIONS) {
    if (typeof options[key] === 'function') {
      throw new StackTargetApplyError(
        'stop-external-not-allowed',
        'callback não é aceito na parada',
      );
    }
  }

  return {
    plan: options.plan,
    manifest: options.manifest,
    appliedIds: options.appliedIds,
    timeoutMs: normalizeTimeout(options.timeoutMs, 'stop-input-invalid'),
  };
}

function readStopTargets(appliedIds, plan, manifest) {
  if (!Array.isArray(appliedIds) || !appliedIds.every((id) => typeof id === 'string')) {
    throw new StackTargetApplyError('stop-coverage-invalid', 'IDs aplicados inválidos');
  }

  const planIds = plan.stacks.map((entry) => entry.id);
  if (
    planIds.length !== manifest.ids.length ||
    planIds.some((id, index) => id !== manifest.ids[index])
  ) {
    throw new StackTargetApplyError(
      'stop-coverage-invalid',
      'plano e manifesto não cobrem exatamente os mesmos stacks; nada foi parado',
    );
  }

  const requested = new Set();
  for (const id of appliedIds) {
    if (requested.has(id)) {
      throw new StackTargetApplyError('stop-coverage-invalid', 'ID repetido em appliedIds', {
        id,
      });
    }
    requested.add(id);

    if (!manifest.enabledById.has(id)) {
      throw new StackTargetApplyError('stop-coverage-invalid', `${id}: ID fora do plano`, { id });
    }
    if (!manifest.enabledById.get(id)) {
      throw new StackTargetApplyError(
        'stop-coverage-invalid',
        `${id}: alvo desabilitado não pode ser parado`,
        { id },
      );
    }
  }

  const targets = [];
  for (const target of plan.stacks) {
    if (!requested.has(target.id)) continue;

    if (target.argv.some((argument) => FORBIDDEN_STOP_ARGUMENTS.has(argument))) {
      throw new StackTargetApplyError('stop-coverage-invalid', `${target.id}: argv destrutivo`, {
        id: target.id,
      });
    }

    targets.push(target);
  }

  return targets;
}

function readOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new StackTargetApplyError('apply-input-invalid', 'opções de aplicação inválidas');
  }

  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTIONS.has(key)) {
      throw new StackTargetApplyError(
        'apply-external-not-allowed',
        'opção não aceita: argumento externo é proibido',
      );
    }
  }

  for (const key of ALLOWED_OPTIONS) {
    if (typeof options[key] === 'function') {
      throw new StackTargetApplyError(
        'apply-external-not-allowed',
        'callback não é aceito na aplicação',
      );
    }
  }

  const { plan, manifest, preflight, timeoutMs } = options;
  return {
    plan,
    manifest,
    preflight,
    timeoutMs: normalizeTimeout(timeoutMs),
  };
}

function readPlan(value) {
  if (!isRecord(value) || !Object.isFrozen(value)) {
    throw new StackTargetApplyError('apply-plan-invalid', 'plano do render inválido');
  }

  const root = value.root;
  if (typeof root !== 'string' || !isAbsolute(root) || CONTROL_CHARACTER_PATTERN.test(root)) {
    throw new StackTargetApplyError('apply-plan-invalid', 'root do plano inválido');
  }

  if (!Array.isArray(value.stacks) || !Object.isFrozen(value.stacks)) {
    throw new StackTargetApplyError('apply-plan-invalid', 'stacks do plano inválido');
  }

  const ids = new Set();
  const stacks = [];
  for (const entry of value.stacks) {
    if (!isRecord(entry) || !Object.isFrozen(entry)) {
      throw new StackTargetApplyError('apply-plan-invalid', 'entrada do plano inválida');
    }

    const id = entry.id;
    if (typeof id !== 'string' || id.length === 0 || CONTROL_CHARACTER_PATTERN.test(id)) {
      throw new StackTargetApplyError('apply-plan-invalid', 'id do plano inválido');
    }
    if (ids.has(id)) {
      throw new StackTargetApplyError('apply-plan-invalid', 'id de stack duplicado no plano', {
        id,
      });
    }
    ids.add(id);

    if (
      typeof entry.cwd !== 'string' ||
      entry.cwd !== root ||
      !isAbsolute(entry.cwd) ||
      CONTROL_CHARACTER_PATTERN.test(entry.cwd)
    ) {
      throw new StackTargetApplyError('apply-plan-invalid', `${id}: cwd do plano inválido`, {
        id,
      });
    }

    if (
      typeof entry.executable !== 'string' ||
      entry.executable.length === 0 ||
      entry.executable.trim() !== entry.executable ||
      CONTROL_CHARACTER_PATTERN.test(entry.executable)
    ) {
      throw new StackTargetApplyError('apply-plan-invalid', `${id}: executável do plano inválido`, {
        id,
      });
    }

    if (
      !Array.isArray(entry.argv) ||
      !Object.isFrozen(entry.argv) ||
      entry.argv.length === 0 ||
      entry.argv.some((argument) => typeof argument !== 'string') ||
      entry.argv[0] !== 'compose'
    ) {
      throw new StackTargetApplyError('apply-plan-invalid', `${id}: argv do plano inválido`, {
        id,
      });
    }

    if (!isRecord(entry.env) || !Object.isFrozen(entry.env)) {
      throw new StackTargetApplyError('apply-plan-invalid', `${id}: ambiente do plano inválido`, {
        id,
      });
    }
    for (const [name, envValue] of Object.entries(entry.env)) {
      if (name.length === 0 || CONTROL_CHARACTER_PATTERN.test(name)) {
        throw new StackTargetApplyError('apply-plan-invalid', `${id}: ambiente do plano inválido`, {
          id,
        });
      }
      if (envValue !== undefined && typeof envValue !== 'string') {
        throw new StackTargetApplyError('apply-plan-invalid', `${id}: ambiente do plano inválido`, {
          id,
        });
      }
    }

    stacks.push(
      Object.freeze({
        id,
        cwd: entry.cwd,
        executable: entry.executable,
        argv: entry.argv,
        env: entry.env,
      }),
    );
  }

  return Object.freeze({ root, stacks: Object.freeze(stacks) });
}

function readManifest(value) {
  if (!isRecord(value) || value.schema !== 1 || !Array.isArray(value.stacks)) {
    throw new StackTargetApplyError('apply-manifest-invalid', 'manifesto de stacks inválido');
  }

  const ids = [];
  const enabledById = new Map();
  for (const entry of value.stacks) {
    if (!isRecord(entry)) {
      throw new StackTargetApplyError('apply-manifest-invalid', 'entrada do manifesto inválida');
    }

    const id = entry.id;
    if (typeof id !== 'string' || id.length === 0 || CONTROL_CHARACTER_PATTERN.test(id)) {
      throw new StackTargetApplyError('apply-manifest-invalid', 'id do manifesto inválido');
    }
    if (enabledById.has(id)) {
      throw new StackTargetApplyError('apply-manifest-invalid', 'id de stack duplicado no manifesto', {
        id,
      });
    }

    const enabled = entry.enabled;
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new StackTargetApplyError('apply-manifest-invalid', `${id}: enabled inválido`, { id });
    }

    enabledById.set(id, enabled !== false);
    ids.push(id);
  }

  return { ids, enabledById };
}

function readPreflight(value) {
  if (!isRecord(value) || typeof value.ok !== 'boolean' || !Array.isArray(value.stacks)) {
    throw new StackTargetApplyError('apply-preflight-invalid', 'resultado de preflight inválido');
  }
  if (!value.stacks.every((id) => typeof id === 'string')) {
    throw new StackTargetApplyError('apply-preflight-invalid', 'stacks do preflight inválido');
  }
  if (!Array.isArray(value.blockers)) {
    throw new StackTargetApplyError('apply-preflight-invalid', 'bloqueios do preflight inválidos');
  }

  if (value.ok !== true || value.blockers.length > 0) {
    throw new StackTargetApplyError(
      'apply-preflight-refused',
      `preflight recusado: ${value.blockers.length} bloqueio(s); nada foi aplicado`,
    );
  }

  return { ids: [...value.stacks] };
}

function verifyCoverage(plan, manifest, preflight) {
  const planIds = plan.stacks.map((entry) => entry.id);

  if (
    planIds.length !== manifest.ids.length ||
    planIds.some((id, index) => id !== manifest.ids[index]) ||
    preflight.ids.length !== manifest.ids.length ||
    preflight.ids.some((id, index) => id !== manifest.ids[index])
  ) {
    throw new StackTargetApplyError(
      'apply-coverage-invalid',
      'plano, manifesto e preflight não cobrem exatamente os mesmos stacks; nada foi aplicado',
    );
  }
}

function normalizeTimeout(value, code = 'apply-input-invalid') {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new StackTargetApplyError(code, 'timeoutMs inválido');
  }
  return value;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const UP_COMMAND = Object.freeze({
  extraArgs: Object.freeze(['up', '-d']),
  timeoutCode: 'apply-timeout',
  timeoutMessage: 'aplicação do Compose expirou',
  unavailableCode: 'apply-compose-unavailable',
  unavailableMessage: 'Compose indisponível para aplicar',
  failedCode: 'apply-failed',
  failedMessage: 'Compose up falhou',
});

/**
 * Executa uma etapa do Compose para um alvo. Saída e erro do processo filho são
 * ignorados por completo; nenhum conteúdo bruto é capturado ou propagado.
 *
 * @param {Readonly<{
 *   id: string,
 *   cwd: string,
 *   executable: string,
 *   argv: readonly string[],
 *   env: Readonly<Record<string, string | undefined>>,
 * }>} target
 * @param {number} timeoutMs
 * @param {readonly string[]} completed IDs concluídos até aqui
 * @param {Readonly<{
 *   extraArgs: readonly string[],
 *   timeoutCode: string,
 *   timeoutMessage: string,
 *   unavailableCode: string,
 *   unavailableMessage: string,
 *   failedCode: string,
 *   failedMessage: string,
 * }>} command
 * @returns {Promise<void>}
 */
function runComposeCommand(target, timeoutMs, completed, command) {
  const args = [...target.argv, ...command.extraArgs];
  const id = target.id;

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let child;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child !== undefined) child.kill('SIGKILL');
      rejectPromise(error);
    };

    const timer = setTimeout(() => {
      fail(
        new StackTargetApplyError(
          command.timeoutCode,
          `${id}: ${command.timeoutMessage}`,
          { id, applied: [...completed] },
        ),
      );
    }, timeoutMs);

    try {
      child = spawn(target.executable, args, {
        cwd: target.cwd,
        env: target.env,
        shell: false,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
    } catch {
      fail(
        new StackTargetApplyError(
          command.unavailableCode,
          `${id}: ${command.unavailableMessage}`,
          { id, applied: [...completed] },
        ),
      );
      return;
    }

    child.on('error', () => {
      fail(
        new StackTargetApplyError(
          command.unavailableCode,
          `${id}: ${command.unavailableMessage}`,
          { id, applied: [...completed] },
        ),
      );
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code === 0) {
        settled = true;
        clearTimeout(timer);
        resolvePromise();
        return;
      }

      fail(
        new StackTargetApplyError(command.failedCode, `${id}: ${command.failedMessage}`, {
          id,
          ...(typeof code === 'number' ? { exitCode: code } : {}),
          applied: [...completed],
        }),
      );
    });
  });
}

/**
 * @param {Readonly<{
 *   id: string,
 *   cwd: string,
 *   executable: string,
 *   argv: readonly string[],
 *   env: Readonly<Record<string, string | undefined>>,
 * }>} target
 * @param {number} timeoutMs
 * @param {readonly string[]} applied
 * @returns {Promise<void>}
 */
function runComposeUp(target, timeoutMs, applied) {
  return runComposeCommand(target, timeoutMs, applied, UP_COMMAND);
}
