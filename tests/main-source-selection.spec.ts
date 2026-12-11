import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  MainSourceSelectionError,
  selectMainSourceCommit,
} from '../src/main-source-selection.js';
import {
  digestOf,
  type HistoryEvent,
  type HistoryRecord,
} from '../src/history.js';

const TMP_ROOT = process.env.MAIN_SOURCE_SELECTION_TMP ?? '/tmp/opencode';

function git(dir: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function fixture(t: { after(callback: () => void): void }): string {
  mkdirSync(TMP_ROOT, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(TMP_ROOT, 'main-source-selection-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.name', 'Teste']);
  git(dir, ['config', 'user.email', 'teste@example.invalid']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

function commitAll(dir: string, file: string, content: string, message: string): string {
  writeFileSync(join(dir, file), content);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function emptyCommit(dir: string, message: string): string {
  git(dir, ['commit', '--allow-empty', '-q', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function candidate(sourceCommit: string, revision: number): HistoryRecord {
  const event: HistoryEvent = {
    schema: 1,
    product: 'docs-public',
    revision,
    previous: revision === 1 ? null : `sha256:${'0'.repeat(64)}`,
    operationId: `qa:${revision}`,
    kind: 'candidate-published',
    version: '2026.12.11-rc01',
    sourceCommit,
    artifacts: [],
    at: '2026-12-11T00:00:00.000Z',
  };
  return { digest: digestOf(event), event };
}

function errorOf(pattern: RegExp): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof MainSourceSelectionError);
    assert.match(error.message, pattern);
    return true;
  };
}

test('prioriza o match exato e não escolhe o head do histórico', (t) => {
  const repo = fixture(t);
  const source = commitAll(repo, 'conteudo.txt', 'v1\n', 'origem');
  const merge = emptyCommit(repo, 'merge equivalente');

  // O registro equivalente vem por último, no head; a escolha deve ser o exato.
  const exact = candidate(merge, 1);
  const records = [exact, candidate(source, 2)];

  assert.deepEqual(selectMainSourceCommit({ repo, commit: merge, records }), {
    sourceCommit: merge,
    candidateDigest: exact.digest,
    matchedBy: 'exact',
  });
});

test('seleciona sourceCommit distinto equivalente por ancestralidade e árvore', (t) => {
  const repo = fixture(t);
  const source = commitAll(repo, 'conteudo.txt', 'v1\n', 'origem');
  const merge = emptyCommit(repo, 'merge sem mudança de conteúdo');
  assert.notEqual(source, merge);

  const record = candidate(source, 1);
  assert.deepEqual(selectMainSourceCommit({ repo, commit: merge, records: [record] }), {
    sourceCommit: source,
    candidateDigest: record.digest,
    matchedBy: 'tree-equivalent',
  });
});

test('recusa árvore divergente mesmo com sourceCommit ancestral', (t) => {
  const repo = fixture(t);
  const source = commitAll(repo, 'conteudo.txt', 'v1\n', 'origem');
  const merge = commitAll(repo, 'conteudo.txt', 'v2\n', 'merge com conteúdo diferente');

  assert.notEqual(
    git(repo, ['rev-parse', `${source}^{tree}`]),
    git(repo, ['rev-parse', `${merge}^{tree}`]),
  );

  assert.throws(
    () => selectMainSourceCommit({ repo, commit: merge, records: [candidate(source, 1)] }),
    errorOf(/árvore idêntica/),
  );
});

test('recusa ambiguidade quando mais de um candidate é elegível', (t) => {
  const repo = fixture(t);
  const first = commitAll(repo, 'conteudo.txt', 'v1\n', 'origem');
  const second = emptyCommit(repo, 'segundo commit equivalente');
  const merge = emptyCommit(repo, 'merge equivalente');
  assert.notEqual(first, second);
  assert.notEqual(second, merge);

  assert.throws(
    () => selectMainSourceCommit({
      repo,
      commit: merge,
      records: [candidate(first, 1), candidate(second, 2)],
    }),
    errorOf(/múltiplos registros elegíveis/),
  );
});

test('falha fechado quando o histórico local é insuficiente', (t) => {
  const repo = fixture(t);
  commitAll(repo, 'conteudo.txt', 'v1\n', 'origem');
  const merge = emptyCommit(repo, 'merge');
  const missing = 'f'.repeat(40);

  assert.throws(
    () => selectMainSourceCommit({ repo, commit: merge, records: [candidate(missing, 1)] }),
    errorOf(/histórico local insuficiente/),
  );
});
