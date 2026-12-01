#!/usr/bin/env node
/**
 * stack-target-render.mjs — render interno dos stacks Compose do bundle.
 *
 * Recebe um manifesto de stacks já validado no contrato de
 * `src/stack-product.ts` (`validateStackProduct`, em `dist`) e o root
 * explícito do bundle, resolve os arquivos dentro desse root e executa, uma
 * vez por stack, `docker compose config --format json`.
 *
 * Regras deste recorte:
 *   - o manifesto é revalidado pelo módulo `dist/src/stack-product.js`; este
 *     helper não substitui a validação do produto;
 *   - `compose` e `env` são relativos ao root; caminho absoluto, travessia,
 *     symlink que saia do root e arquivo ausente são recusados;
 *   - a chamada usa `--project-directory <root>`, `-f <compose absoluto>`,
 *     `--project-name <project ou id>` e `--env-file <env absoluto>` somente
 *     quando o manifesto declara `env`;
 *   - `profiles` recebidos são repassados apenas como `COMPOSE_PROFILES` no
 *     ambiente do processo filho; `--profile` não é usado, e `COMPOSE_PROFILES`
 *     do processo chamador não é herdado. Profiles declarados no `--env-file`
 *     continuam valendo, como na PoC com Compose v5.3.1;
 *   - o stdout do Compose é apenas interpretado como JSON; nunca é impresso,
 *     e stdout/stderr brutos não entram em erro, resultado ou log;
 *   - o render é devolvido em memória por ID, no formato
 *     `{ "<stack-id>": <compose renderizado> }`, pronto para a integração
 *     posterior gravar fora do repositório sob o lock do host;
 *   - não aceita render externo: opções desconhecidas são recusadas;
 *   - não coleta portas, não aplica, não escreve arquivo e não faz rede.
 *
 * Requer `pnpm build` (módulo `dist` e `dist/schemas`).
 */

import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** Caminho relativo canônico dentro do artefato, igual ao de stack-product. */
const ARTIFACT_PATH_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F]/;

const ALLOWED_OPTIONS = new Set([
  'manifest',
  'root',
  'compose',
  'profiles',
  'timeoutMs',
  'maxOutputBytes',
]);

/**
 * Erro seguro do render. `message` nunca inclui stdout, stderr, conteúdo de
 * ambiente ou conteúdo de Compose.
 */
export class StackTargetRenderError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ id?: string, exitCode?: number }} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StackTargetRenderError';
    this.code = code;
    if (details.id !== undefined) this.id = details.id;
    if (details.exitCode !== undefined) this.exitCode = details.exitCode;
  }
}

/** @type {Promise<{ validateStackProduct: (raw: unknown, options?: { label?: string }) => { stacks: Array<{ id: string, compose: string, env?: string, project?: string, enabled?: boolean }> } }> | undefined} */
let validatorPromise;

function loadValidator() {
  if (validatorPromise === undefined) {
    const url = new URL('../dist/src/stack-product.js', import.meta.url);
    validatorPromise = import(url.href).catch(() => {
      validatorPromise = undefined;
      throw new StackTargetRenderError(
        'render-validator-unavailable',
        'módulo dist de stacks indisponível; execute pnpm build antes do render',
      );
    });
  }
  return validatorPromise;
}

/**
 * Renderiza todos os stacks declarados, inclusive `enabled: false`.
 *
 * @param {{
 *   manifest: unknown,
 *   root: string,
 *   compose?: string,
 *   profiles?: readonly string[],
 *   timeoutMs?: number,
 *   maxOutputBytes?: number,
 * }} options
 * @returns {Promise<Record<string, object>>} render por ID, na ordem do manifesto.
 */
export async function renderStackTargets(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new StackTargetRenderError('render-input-invalid', 'opções do render inválidas');
  }

  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTIONS.has(key)) {
      throw new StackTargetRenderError(
        'render-external-not-allowed',
        'opção não aceita: render externo é proibido',
      );
    }
  }

  const { manifest, root, compose = 'docker', profiles, timeoutMs, maxOutputBytes } = options;

  const executable = normalizeExecutable(compose);
  const profileList = normalizeProfiles(profiles);
  const timeout = normalizePositiveInteger('timeoutMs', timeoutMs, DEFAULT_TIMEOUT_MS, 600_000);
  const maxBytes = normalizePositiveInteger(
    'maxOutputBytes',
    maxOutputBytes,
    DEFAULT_MAX_OUTPUT_BYTES,
    64 * 1024 * 1024,
  );
  const rootDir = resolveRoot(root);

  const validator = await loadValidator();
  let validated;
  try {
    validated = validator.validateStackProduct(manifest, { label: 'manifesto de stacks' });
  } catch {
    throw new StackTargetRenderError('render-input-invalid', 'manifesto de stacks inválido');
  }

  const entries = validated.stacks;
  const seenIds = new Set();
  for (const entry of entries) {
    if (seenIds.has(entry.id)) {
      throw new StackTargetRenderError('render-duplicate-id', 'manifesto com id de stack duplicado', {
        id: entry.id,
      });
    }
    seenIds.add(entry.id);
  }

  const renders = {};
  for (const entry of entries) {
    const composePath = resolveArtifactFile(rootDir, entry.compose, entry.id, 'compose');
    const envPath =
      entry.env === undefined
        ? undefined
        : resolveArtifactFile(rootDir, entry.env, entry.id, 'env');
    const project = entry.project ?? entry.id;

    const args = [
      'compose',
      '--project-directory',
      rootDir,
      '--project-name',
      project,
      '-f',
      composePath,
    ];
    if (envPath !== undefined) args.push('--env-file', envPath);
    args.push('config', '--format', 'json');

    const chunk = await runCompose(executable, args, {
      cwd: rootDir,
      env: buildChildEnv(profileList),
      timeoutMs: timeout,
      maxOutputBytes: maxBytes,
      id: entry.id,
    });

    Object.defineProperty(renders, entry.id, {
      value: chunk,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }

  return Object.freeze(renders);
}

function normalizeExecutable(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim() !== value ||
    CONTROL_CHARACTER_PATTERN.test(value)
  ) {
    throw new StackTargetRenderError('render-input-invalid', 'comando do Compose inválido');
  }
  return value;
}

function normalizeProfiles(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new StackTargetRenderError('render-profile-invalid', 'profiles precisa ser lista');
  }
  const profiles = [];
  for (const profile of value) {
    if (typeof profile !== 'string' || !PROFILE_PATTERN.test(profile)) {
      throw new StackTargetRenderError('render-profile-invalid', 'profile inválido');
    }
    if (!profiles.includes(profile)) profiles.push(profile);
  }
  return profiles;
}

function normalizePositiveInteger(name, value, fallback, maximum) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0 || value > maximum) {
    throw new StackTargetRenderError('render-input-invalid', `${name} inválido`);
  }
  return value;
}

function resolveRoot(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) {
    throw new StackTargetRenderError('render-input-invalid', 'root do bundle precisa ser absoluto');
  }
  let root;
  try {
    root = realpathSync(value);
  } catch {
    throw new StackTargetRenderError('render-input-invalid', 'root do bundle não existe');
  }
  let stat;
  try {
    stat = statSync(root);
  } catch {
    throw new StackTargetRenderError('render-input-invalid', 'root do bundle inacessível');
  }
  if (!stat.isDirectory()) {
    throw new StackTargetRenderError('render-input-invalid', 'root do bundle não é diretório');
  }
  return root;
}

function resolveArtifactFile(rootDir, relativePath, id, field) {
  if (typeof relativePath !== 'string' || !ARTIFACT_PATH_PATTERN.test(relativePath)) {
    throw new StackTargetRenderError('render-input-invalid', `${id}: ${field} com caminho inválido`, {
      id,
    });
  }

  let absolutePath;
  try {
    absolutePath = realpathSync(resolve(rootDir, relativePath));
  } catch {
    throw new StackTargetRenderError('render-file-missing', `${id}: ${field} ausente no bundle`, {
      id,
    });
  }

  if (!isInside(rootDir, absolutePath)) {
    throw new StackTargetRenderError('render-path-escape', `${id}: ${field} escapa do bundle`, {
      id,
    });
  }

  let stat;
  try {
    stat = statSync(absolutePath);
  } catch {
    throw new StackTargetRenderError('render-file-missing', `${id}: ${field} ausente no bundle`, {
      id,
    });
  }
  if (!stat.isFile()) {
    throw new StackTargetRenderError('render-file-missing', `${id}: ${field} não é arquivo`, {
      id,
    });
  }

  return absolutePath;
}

function isInside(rootDir, candidate) {
  if (candidate === rootDir) return true;
  const prefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  return candidate.startsWith(prefix);
}

function buildChildEnv(profiles) {
  const env = { ...process.env };
  delete env.COMPOSE_PROFILES;
  if (profiles.length > 0) env.COMPOSE_PROFILES = profiles.join(',');
  return env;
}

/**
 * @returns {Promise<object>} JSON do Compose já interpretado.
 */
function runCompose(executable, args, options) {
  const { cwd, env, timeoutMs, maxOutputBytes, id } = options;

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
        new StackTargetRenderError('render-timeout', `${id}: render do Compose expirou`, { id }),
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
      fail(
        new StackTargetRenderError(
          'render-compose-unavailable',
          `${id}: Compose indisponível para render`,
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
        fail(
          new StackTargetRenderError(
            'render-output-too-large',
            `${id}: saída do Compose excede o limite`,
            { id },
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    child.on('error', () => {
      fail(
        new StackTargetRenderError(
          'render-compose-unavailable',
          `${id}: Compose indisponível para render`,
          { id },
        ),
      );
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        fail(
          new StackTargetRenderError('render-failed', `${id}: Compose falhou no render`, {
            id,
            ...(typeof code === 'number' ? { exitCode: code } : {}),
          }),
        );
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        fail(
          new StackTargetRenderError(
            'render-invalid-output',
            `${id}: saída do Compose não é JSON válido`,
            { id },
          ),
        );
        return;
      }

      if (
        parsed === null ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        parsed.services === null ||
        typeof parsed.services !== 'object' ||
        Array.isArray(parsed.services)
      ) {
        fail(
          new StackTargetRenderError(
            'render-invalid-output',
            `${id}: saída do Compose não é um render válido`,
            { id },
          ),
        );
        return;
      }

      settled = true;
      clearTimeout(timer);
      resolvePromise(parsed);
    });
  });
}
