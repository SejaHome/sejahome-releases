import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  RuntimeEquivalenceError,
  runtimeEquivalent,
} from '../src/runtime-equivalence.js';

const TMP_ROOT = process.env.RUNTIME_EQUIVALENCE_TMP ?? '/tmp/opencode';

function git(dir: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

type Fixture = {
  readonly repo: string;
  readonly base: string;
  readonly identical: string;
  readonly divergent: string;
};

/**
 * Três commits: base com o runtime declarado, um commit que muda apenas
 * conteúdo fora do runtime e um que altera o Dockerfile.
 */
function gitFixture(t: { after(callback: () => void): void }): Fixture {
  mkdirSync(TMP_ROOT, { recursive: true, mode: 0o700 });
  const repo = mkdtempSync(join(TMP_ROOT, 'runtime-equivalence-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.name', 'Teste']);
  git(repo, ['config', 'user.email', 'teste@example.invalid']);
  git(repo, ['config', 'commit.gpgsign', 'false']);

  writeFileSync(
    join(repo, 'distribution.yaml'),
    'schema: 1\nmode: standard\nfiles:\n'
      + '  - source: files/app.conf\n    target: etc/app.conf\n',
  );
  writeFileSync(join(repo, 'Dockerfile'), 'FROM node:22\n');
  mkdirSync(join(repo, 'files'));
  writeFileSync(join(repo, 'files', 'app.conf'), 'porta=8080\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'runtime base']);
  const base = git(repo, ['rev-parse', 'HEAD']);

  writeFileSync(join(repo, 'README.md'), 'fora do runtime\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'conteúdo fora do runtime']);
  const identical = git(repo, ['rev-parse', 'HEAD']);

  writeFileSync(join(repo, 'Dockerfile'), 'FROM node:24\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'runtime divergente']);
  const divergent = git(repo, ['rev-parse', 'HEAD']);

  return { repo, base, identical, divergent };
}

test('runtime idêntico compara Dockerfile e files[].source do commit auditado', (t) => {
  const { repo, base, identical } = gitFixture(t);
  const result = runtimeEquivalent({ repo, auditedCommit: base, originCommit: identical });
  assert.equal(result.equivalent, true);
  assert.deepEqual([...result.paths], ['Dockerfile', 'files/app.conf']);
});

test('runtime divergente no Dockerfile não é equivalente', (t) => {
  const { repo, base, divergent } = gitFixture(t);
  const result = runtimeEquivalent({ repo, auditedCommit: base, originCommit: divergent });
  assert.equal(result.equivalent, false);
});

test('objeto ausente falha de forma explícita', (t) => {
  const { repo, base } = gitFixture(t);
  assert.throws(
    () => runtimeEquivalent({ repo, auditedCommit: base, originCommit: 'f'.repeat(40) }),
    (error: unknown) => {
      assert.ok(error instanceof RuntimeEquivalenceError);
      assert.match(error.message, /ausente/);
      return true;
    },
  );
});

test('runner injetável recebe os caminhos derivados e devolve a decisão', () => {
  const audited = 'a'.repeat(40);
  const origin = 'b'.repeat(40);
  const calls: string[][] = [];
  const runner = (args: readonly string[]) => {
    calls.push([...args]);
    if (args[0] === 'cat-file') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'show') {
      return {
        status: 0,
        stdout: 'schema: 1\nfiles:\n'
          + '  - source: files/z.conf\n    target: z.conf\n'
          + '  - source: files/a.conf\n    target: a.conf\n',
        stderr: '',
      };
    }
    if (args[0] === 'diff') return { status: 1, stdout: '', stderr: '' };
    return { status: 2, stdout: '', stderr: '' };
  };

  const result = runtimeEquivalent(
    { repo: '/qualquer', auditedCommit: audited, originCommit: origin },
    runner,
  );
  assert.equal(result.equivalent, false);
  assert.deepEqual(
    calls.find((call) => call[0] === 'diff'),
    ['diff', '--quiet', audited, origin, '--', 'Dockerfile', 'files/a.conf', 'files/z.conf'],
  );
});
