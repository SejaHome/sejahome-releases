/**
 * Seleção do `sourceCommit` de um candidate para a MAIN.
 *
 * Em um merge para `main`, o SHA auditado pode ser o commit de merge e não o
 * commit que gerou o candidate em `qa`. Este helper resolve essa diferença
 * usando apenas o Git local do checkout, sem fetch, push, remoto, publicação
 * ou promoção:
 *
 * - o match exato do SHA tem prioridade;
 * - para um SHA distinto, o `sourceCommit` do candidate precisa ser ancestral
 *   do commit auditado e ter a mesma árvore (conteúdo integral);
 * - mais de um registro elegível ou histórico local insuficiente falha;
 * - a posição do registro no histórico (head) nunca é usada como escolha.
 */
import { spawnSync } from 'node:child_process';

import type { HistoryRecord } from './history.js';

export type MainSourceMatch = 'exact' | 'tree-equivalent';

export type MainSourceSelection = {
  /** Commit de origem do candidate, para alimentar a resolução da MAIN. */
  readonly sourceCommit: string;
  /** Registro `candidate-published` escolhido; nunca o head por posição. */
  readonly candidateDigest: string;
  /** `exact` quando o SHA auditado é o próprio `sourceCommit`. */
  readonly matchedBy: MainSourceMatch;
};

export type MainSourceSelectionInput = {
  /** Caminho do checkout cujo Git local será consultado. */
  readonly repo: string;
  /** SHA completo do commit auditado na MAIN (pode ser o merge). */
  readonly commit: string;
  /** Histórico já verificado, como exposto por `HistoryStore.verify()`. */
  readonly records: readonly HistoryRecord[];
};

export class MainSourceSelectionError extends Error {
  override readonly name: string = 'MainSourceSelectionError';
}

const COMMIT = /^[0-9a-f]{40}$/;

type GitResult = {
  readonly status: number | null;
  readonly stdout: string;
};

function fail(message: string): never {
  throw new MainSourceSelectionError(message);
}

function checkedCommit(value: unknown, label: string): string {
  if (typeof value !== 'string' || !COMMIT.test(value)) {
    fail(`${label} deve ser SHA completo de 40 hex minúsculos`);
  }
  return value;
}

function checkedRepo(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail('repo deve ser um caminho não vazio');
  }
  return value;
}

/** Executa Git local sem herdar entrada interativa e sem repassar stderr cru. */
function git(repo: string, args: readonly string[]): GitResult {
  const result = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error !== undefined) {
    fail(`não foi possível executar o Git local em ${repo}: ${result.error.message}`);
  }
  return { status: result.status, stdout: (result.stdout ?? '').trim() };
}

function requireCommitObject(repo: string, commit: string, label: string): void {
  const result = git(repo, ['cat-file', '-e', `${commit}^{commit}`]);
  if (result.status !== 0) {
    fail(`histórico local insuficiente: ${label} ${commit} ausente em ${repo}`);
  }
}

function treeOf(repo: string, commit: string): string {
  const result = git(repo, ['rev-parse', '--verify', `${commit}^{tree}`]);
  if (result.status !== 0 || !COMMIT.test(result.stdout)) {
    fail(`histórico local insuficiente: árvore de ${commit} não pode ser lida em ${repo}`);
  }
  return result.stdout;
}

function isAncestor(repo: string, ancestor: string, descendant: string): boolean {
  const result = git(repo, ['merge-base', '--is-ancestor', ancestor, descendant]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  fail(
    `histórico local insuficiente: ancestralidade de ${ancestor} em ${descendant} `
      + `não pode ser verificada em ${repo}`,
  );
}

function candidatesFor(records: readonly HistoryRecord[]): readonly HistoryRecord[] {
  return records.filter((record) => record.event.kind === 'candidate-published');
}

function selection(record: HistoryRecord, matchedBy: MainSourceMatch): MainSourceSelection {
  return {
    sourceCommit: record.event.sourceCommit,
    candidateDigest: record.digest,
    matchedBy,
  };
}

/**
 * Seleciona exatamente um candidate cujo `sourceCommit` representa o mesmo
 * conteúdo do commit auditado. Função sem efeito externo: apenas lê o Git
 * local e nunca publica, promove ou instala.
 */
export function selectMainSourceCommit(input: MainSourceSelectionInput): MainSourceSelection {
  const repo = checkedRepo(input.repo);
  const auditedCommit = checkedCommit(input.commit, 'commit auditado');
  requireCommitObject(repo, auditedCommit, 'commit auditado');

  const published = candidatesFor(input.records);
  for (const record of published) {
    checkedCommit(record.event.sourceCommit, `records[${record.event.revision}].sourceCommit`);
  }

  // Prioridade absoluta ao SHA exato; o head e a ordem dos registros não
  // participam da decisão.
  const exact = published.filter((record) => record.event.sourceCommit === auditedCommit);
  if (exact.length > 1) {
    fail(
      `múltiplos registros elegíveis para o commit ${auditedCommit}: `
        + `${exact.length} candidates exatos`,
    );
  }
  const exactRecord = exact[0];
  if (exactRecord !== undefined) return selection(exactRecord, 'exact');

  const auditedTree = treeOf(repo, auditedCommit);
  const eligible: HistoryRecord[] = [];
  for (const record of published) {
    const sourceCommit = record.event.sourceCommit;
    if (sourceCommit === auditedCommit) continue;
    requireCommitObject(repo, sourceCommit, 'sourceCommit do candidate');
    if (!isAncestor(repo, sourceCommit, auditedCommit)) continue;
    if (treeOf(repo, sourceCommit) !== auditedTree) continue;
    eligible.push(record);
  }

  if (eligible.length === 0) {
    fail(
      `nenhum candidate tem sourceCommit equivalente ao commit ${auditedCommit}: `
        + 'é exigido ancestral com árvore idêntica',
    );
  }
  if (eligible.length > 1) {
    fail(
      `múltiplos registros elegíveis para o commit ${auditedCommit}: `
        + `${eligible.length} candidates equivalentes`,
    );
  }
  const chosen = eligible[0];
  if (chosen === undefined) fail(`candidate ausente para o commit ${auditedCommit}`);
  return selection(chosen, 'tree-equivalent');
}
