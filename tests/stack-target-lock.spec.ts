import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const WRAPPER = fileURLToPath(
  new URL('../scripts/stack-target-lock.sh', import.meta.url),
);
const TEMP_ROOT = '/tmp/opencode';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(path: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) {
      throw new Error(`arquivo não apareceu: ${path}`);
    }
    await delay(20);
  }
}

function makeTempDir(): string {
  return mkdtempSync(join(TEMP_ROOT, 'stack-target-lock-'));
}

function writeCallback(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env bash\nset -u\n${body}\n`, 'utf8');
  chmodSync(path, 0o755);
  return path;
}

function run(
  lockPath: string,
  callback: string,
  args: readonly string[] = [],
): ReturnType<typeof spawnSync> {
  return spawnSync(WRAPPER, [lockPath, callback, ...args], {
    encoding: 'utf8',
  });
}

test('lock relativo é recusado e o callback não roda', () => {
  const dir = makeTempDir();
  try {
    const marker = join(dir, 'marker');
    const callback = writeCallback(dir, 'callback.sh', `touch '${marker}'`);
    const result = run('relative.lock', callback);
    assert.equal(result.status, 64);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fail closed quando o lock não pode ser aberto', () => {
  const dir = makeTempDir();
  try {
    const marker = join(dir, 'marker');
    const callback = writeCallback(dir, 'callback.sh', `touch '${marker}'`);
    const result = run(join(dir, 'diretorio-inexistente', 'stack.lock'), callback);
    assert.equal(result.status, 75);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exclusão concorrente: segundo chamador falha sem tocar o callback', async () => {
  const dir = makeTempDir();
  const lockPath = join(dir, 'stack.lock');
  const started = join(dir, 'started');
  const finished = join(dir, 'finished');
  const secondMarker = join(dir, 'second-marker');

  try {
    const firstCallback = writeCallback(
      dir,
      'first.sh',
      `touch '${started}'\nsleep 0.8\ntouch '${finished}'`,
    );
    const secondCallback = writeCallback(
      dir,
      'second.sh',
      `touch '${secondMarker}'`,
    );

    const first = spawn(WRAPPER, [lockPath, firstCallback], {
      stdio: 'ignore',
    });
    const firstExit = new Promise<number | null>((resolve, reject) => {
      first.once('error', reject);
      first.once('exit', (code) => resolve(code));
    });

    await waitForFile(started);

    const second = run(lockPath, secondCallback);
    assert.equal(second.status, 75);
    assert.equal(existsSync(secondMarker), false);

    assert.equal(await firstExit, 0);
    assert.equal(existsSync(finished), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('status do callback é propagado e o lock fica reutilizável', () => {
  const dir = makeTempDir();
  const lockPath = join(dir, 'stack.lock');
  const marker = join(dir, 'marker');
  try {
    const failing = writeCallback(dir, 'failing.sh', 'exit 7');
    const failed = run(lockPath, failing);
    assert.equal(failed.status, 7);

    const succeeding = writeCallback(dir, 'succeeding.sh', `touch '${marker}'`);
    const succeeded = run(lockPath, succeeding);
    assert.equal(succeeded.status, 0);
    assert.equal(existsSync(marker), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('argumentos são preservados sem eval', () => {
  const dir = makeTempDir();
  const lockPath = join(dir, 'stack.lock');
  const output = join(dir, 'args.txt');
  const pwned = join(dir, 'pwned');
  try {
    const callback = writeCallback(
      dir,
      'args.sh',
      `printf '%s\\n' "$@" > '${output}'`,
    );
    const args = [
      'alpha',
      'com espaço',
      `$(touch ${pwned})`,
      `; touch ${pwned}`,
      '',
    ];
    const result = run(lockPath, callback, args);
    assert.equal(result.status, 0);

    const received = readFileSync(output, 'utf8').split('\n');
    assert.deepEqual(received, [...args, '']);
    assert.equal(existsSync(pwned), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
