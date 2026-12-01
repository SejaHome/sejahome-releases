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

function normalizeTimeout(value) {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new StackTargetApplyError('apply-input-invalid', 'timeoutMs inválido');
  }
  return value;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Executa `up -d` para um alvo. Saída e erro do processo filho são ignorados
 * por completo; nenhum conteúdo bruto é capturado ou propagado.
 *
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
  const args = [...target.argv, 'up', '-d'];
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
          'apply-timeout',
          `${id}: aplicação do Compose expirou`,
          { id, applied: [...applied] },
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
          'apply-compose-unavailable',
          `${id}: Compose indisponível para aplicar`,
          { id, applied: [...applied] },
        ),
      );
      return;
    }

    child.on('error', () => {
      fail(
        new StackTargetApplyError(
          'apply-compose-unavailable',
          `${id}: Compose indisponível para aplicar`,
          { id, applied: [...applied] },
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
        new StackTargetApplyError('apply-failed', `${id}: Compose up falhou`, {
          id,
          ...(typeof code === 'number' ? { exitCode: code } : {}),
          applied: [...applied],
        }),
      );
    });
  });
}
