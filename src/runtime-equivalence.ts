/**
 * Equivalência de runtime entre dois commits no Git local.
 *
 * O runtime de um produto é o `Dockerfile` da raiz mais cada `files[].source`
 * declarado no `distribution.yaml` do commit auditado. A decisão compara os
 * objetos já presentes no repositório com
 * `git diff --quiet <auditado> <origem> -- <caminhos>`: nada aqui faz fetch,
 * checkout, build ou conexão. Objeto ausente, `distribution.yaml` ausente ou
 * Git indisponível falham de forma explícita, nunca com "equivalente".
 *
 * A função aceita um runner injetável para testes; o runner padrão executa o
 * Git local do `repo` informado.
 */
import { spawnSync } from 'node:child_process';
import { posix } from 'node:path';

import { parse as parseYaml } from 'yaml';

/** Caminho fixo do runtime de contêiner na raiz do checkout. */
export const RUNTIME_DOCKERFILE = 'Dockerfile';
/** Contrato que declara as origens adicionais do runtime. */
export const RUNTIME_DISTRIBUTION = 'distribution.yaml';

export type RuntimeGitResult = {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

/** Executa um comando Git no repositório do chamador. */
export type RuntimeGitRunner = (args: readonly string[]) => RuntimeGitResult;

export type RuntimeEquivalenceInput = {
  /** Checkout cujo Git local será consultado; nunca acessa remoto. */
  readonly repo: string;
  /** Commit auditado: a origem dos caminhos de runtime e um dos lados. */
  readonly auditedCommit: string;
  /** Commit de origem do RC comparado com o auditado. */
  readonly originCommit: string;
};

export type RuntimeEquivalence = {
  readonly equivalent: boolean;
  readonly auditedCommit: string;
  readonly originCommit: string;
  /** Caminhos comparados, derivados do commit auditado. */
  readonly paths: readonly string[];
};

export class RuntimeEquivalenceError extends Error {
  override readonly name: string = 'RuntimeEquivalenceError';
}

const COMMIT = /^[0-9a-f]{40}$/;

function fail(message: string): never {
  throw new RuntimeEquivalenceError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkedRepo(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail('repo deve ser um caminho não vazio');
  }
  return value;
}

function checkedCommit(value: unknown, label: string): string {
  if (typeof value !== 'string' || !COMMIT.test(value)) {
    fail(`${label} deve ser SHA completo de 40 hex minúsculos`);
  }
  return value;
}

/** Caminho relativo seguro para o Git: sem absoluto, sem escape do repositório. */
function checkedPath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${label}: caminho relativo obrigatório`);
  }
  if (value.includes('\0') || value.includes('\\')) {
    fail(`${label}: caminho inválido: ${value}`);
  }
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    fail(`${label}: caminho deve ser relativo: ${value}`);
  }
  const normalized = posix.normalize(value).replace(/\/+$/, '');
  if (normalized === '' || normalized === '.' || normalized === '..'
    || normalized.startsWith('../')) {
    fail(`${label}: caminho escapa do repositório: ${value}`);
  }
  return normalized;
}

/** Lista determinística: Dockerfile da raiz e origens de `files[].source`. */
function runtimePaths(distribution: string, label: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = parseYaml(distribution) as unknown;
  } catch (error) {
    fail(`${label}: YAML inválido: ${
      error instanceof Error ? error.message : 'não foi possível interpretar'
    }`);
  }
  if (!isRecord(parsed)) fail(`${label}: deve ser um objeto`);
  const files = parsed.files;
  const sources = new Set<string>();
  if (files !== undefined) {
    if (!Array.isArray(files)) fail(`${label}: files deve ser uma lista`);
    files.forEach((file, index) => {
      if (!isRecord(file)) fail(`${label}: files[${index}] deve ser um objeto`);
      sources.add(checkedPath(file.source, `${label}: files[${index}].source`));
    });
  }
  const extra = [...sources].filter((source) => source !== RUNTIME_DOCKERFILE).sort();
  return [RUNTIME_DOCKERFILE, ...extra];
}

/** Git local sem entrada interativa e sem repassar stderr cru. */
function spawnRunner(repo: string): RuntimeGitRunner {
  return (args) => {
    const result = spawnSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error !== undefined) {
      fail(`não foi possível executar o Git local em ${repo}: ${result.error.message}`);
    }
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    };
  };
}

function requireCommit(
  git: RuntimeGitRunner,
  repo: string,
  commit: string,
  label: string,
): void {
  const result = git(['cat-file', '-e', `${commit}^{commit}`]);
  if (result.status !== 0) {
    fail(`histórico local insuficiente: ${label} ${commit} ausente em ${repo}`);
  }
}

/**
 * Decide se o runtime do commit auditado e o do commit de origem do RC são
 * idênticos. Função somente leitura: não publica, não promove e não constrói.
 */
export function runtimeEquivalent(
  input: RuntimeEquivalenceInput,
  runner?: RuntimeGitRunner,
): RuntimeEquivalence {
  const repo = checkedRepo(input.repo);
  const auditedCommit = checkedCommit(input.auditedCommit, 'commit auditado');
  const originCommit = checkedCommit(input.originCommit, 'commit de origem do RC');
  const git = runner ?? spawnRunner(repo);

  requireCommit(git, repo, auditedCommit, 'commit auditado');
  requireCommit(git, repo, originCommit, 'commit de origem do RC');

  const shown = git(['show', `${auditedCommit}:${RUNTIME_DISTRIBUTION}`]);
  if (shown.status !== 0) {
    fail(
      `histórico local insuficiente: ${RUNTIME_DISTRIBUTION} ausente no commit auditado `
        + `${auditedCommit} em ${repo}`,
    );
  }
  const paths = runtimePaths(
    shown.stdout,
    `${RUNTIME_DISTRIBUTION} do commit ${auditedCommit}`,
  );

  const diff = git(['diff', '--quiet', auditedCommit, originCommit, '--', ...paths]);
  if (diff.status === 0) {
    return { equivalent: true, auditedCommit, originCommit, paths };
  }
  if (diff.status === 1) {
    return { equivalent: false, auditedCommit, originCommit, paths };
  }
  fail(
    `não foi possível comparar o runtime entre ${auditedCommit} e ${originCommit} em ${repo}`,
  );
}
