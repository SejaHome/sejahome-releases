import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(
  new URL('../scripts/stack-install-lock.sh', import.meta.url),
);
const RUNNER_LOCK = fileURLToPath(
  new URL('../scripts/stack-runner-lock.sh', import.meta.url),
);
const TEMP_ROOT = '/tmp/opencode';

function makeCase(): { dir: string; root: string } {
  const dir = mkdtempSync(join(TEMP_ROOT, 'stack-install-lock-'));
  const root = join(dir, 'root');
  mkdirSync(root);
  return { dir, root };
}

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

function writeCallback(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env bash\nset -u\n${body}\n`, 'utf8');
  chmodSync(path, 0o755);
  return path;
}

function run(
  action: 'acquire' | 'release',
  root: string,
  destination: string,
  owner: string,
  receipt: string,
): ReturnType<typeof spawnSync> {
  return spawnSync(SCRIPT, [action, root, destination, owner, receipt], {
    encoding: 'utf8',
  });
}

function runRunner(
  action: 'acquire' | 'release',
  root: string,
  destination: string,
  owner: string,
  receipt: string,
): ReturnType<typeof spawnSync> {
  return spawnSync(RUNNER_LOCK, [action, root, destination, owner, receipt], {
    encoding: 'utf8',
  });
}

function spawnRun(
  root: string,
  destination: string,
  owner: string,
  receipt: string,
  command: readonly string[],
) {
  return spawn(
    SCRIPT,
    ['run', root, destination, owner, receipt, '--', ...command],
    { stdio: 'ignore' },
  );
}

function waitForExit(
  child: ReturnType<typeof spawn>,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

test('acquire e release compartilham o mesmo lock do runner', () => {
  const { dir, root } = makeCase();
  const receiptA = join(dir, 'receipt-a');
  const receiptB = join(dir, 'receipt-b');
  try {
    assert.equal(run('acquire', root, 'lxc-6090', 'repo/run/1', receiptA).status, 0);

    // O mesmo destino no lock do runner não é um lock independente.
    const runner = runRunner('acquire', root, 'lxc-6090', 'repo/run/2', receiptB);
    assert.equal(runner.status, 75);
    assert.equal(existsSync(receiptB), false);

    assert.equal(run('release', root, 'lxc-6090', 'repo/run/1', receiptA).status, 0);
    assert.equal(existsSync(join(root, 'lxc-6090.lock')), false);
    assert.equal(existsSync(receiptA), false);

    assert.equal(runRunner('acquire', root, 'lxc-6090', 'repo/run/2', receiptB).status, 0);
    assert.equal(run('release', root, 'lxc-6090', 'repo/run/2', receiptB).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run segura o lock durante o comando e libera no sucesso', async () => {
  const { dir, root } = makeCase();
  const receipt = join(dir, 'receipt');
  const receiptB = join(dir, 'receipt-b');
  const started = join(dir, 'started');
  const finished = join(dir, 'finished');
  try {
    const callback = writeCallback(
      dir,
      'callback.sh',
      `touch '${started}'\nsleep 0.6\ntouch '${finished}'`,
    );
    const child = spawnRun(root, 'lxc-6090', 'repo/run/1', receipt, [callback]);
    const exit = waitForExit(child);

    await waitForFile(started);
    const blocked = run('acquire', root, 'lxc-6090', 'repo/run/2', receiptB);
    assert.equal(blocked.status, 75);
    assert.equal(existsSync(receiptB), false);

    assert.deepEqual(await exit, { code: 0, signal: null });
    assert.equal(existsSync(finished), true);
    assert.equal(existsSync(join(root, 'lxc-6090.lock')), false);
    assert.equal(existsSync(receipt), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run libera na falha controlada do comando', () => {
  const { dir, root } = makeCase();
  const receipt = join(dir, 'receipt');
  const receiptB = join(dir, 'receipt-b');
  try {
    const callback = writeCallback(dir, 'failing.sh', 'exit 7');
    const result = spawnSync(
      SCRIPT,
      ['run', root, 'lxc-6090', 'repo/run/1', receipt, '--', callback],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 7);
    assert.equal(existsSync(join(root, 'lxc-6090.lock')), false);
    assert.equal(existsSync(receipt), false);

    assert.equal(run('acquire', root, 'lxc-6090', 'repo/run/2', receiptB).status, 0);
    assert.equal(run('release', root, 'lxc-6090', 'repo/run/2', receiptB).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cancelamento por SIGTERM encerra subprocesso e só então libera', async () => {
  const { dir, root } = makeCase();
  const receipt = join(dir, 'receipt');
  const started = join(dir, 'started');
  const mutated = join(dir, 'mutated');
  try {
    // O subprocesso continua no grupo do comando e tentaria mutar depois.
    const callback = writeCallback(
      dir,
      'sleeping.sh',
      `touch '${started}'\n( sleep 1; touch '${mutated}' ) &\nexec sleep 30`,
    );
    const child = spawnRun(root, 'lxc-6090', 'repo/run/1', receipt, [callback]);
    const exit = waitForExit(child);

    await waitForFile(started);
    assert.equal(child.kill('SIGTERM'), true);

    assert.deepEqual(await exit, { code: 143, signal: null });
    await delay(1500);
    assert.equal(existsSync(mutated), false);
    assert.equal(existsSync(join(root, 'lxc-6090.lock')), false);
    assert.equal(existsSync(receipt), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run comum também espera subprocesso antes de liberar', async () => {
  const { dir, root } = makeCase();
  const receipt = join(dir, 'receipt');
  const finished = join(dir, 'finished');
  const mutated = join(dir, 'mutated');
  try {
    const callback = writeCallback(
      dir,
      'lingering.sh',
      `( sleep 1; touch '${mutated}' ) &\ntouch '${finished}'`,
    );
    const result = spawnSync(
      SCRIPT,
      ['run', root, 'lxc-6090', 'repo/run/1', receipt, '--', callback],
      { encoding: 'utf8' },
    );

    assert.equal(result.status, 0);
    assert.equal(existsSync(finished), true);
    await delay(1500);
    assert.equal(existsSync(mutated), false);
    assert.equal(existsSync(join(root, 'lxc-6090.lock')), false);
    assert.equal(existsSync(receipt), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SIGKILL deixa lock órfão que só a liberação manual remove', async () => {
  const { dir, root } = makeCase();
  const receipt = join(dir, 'receipt');
  const receiptB = join(dir, 'receipt-b');
  const started = join(dir, 'started');
  const childPidFile = join(dir, 'child.pid');
  let childPid = 0;
  try {
    const callback = writeCallback(
      dir,
      'abrupt.sh',
      `echo $$ > '${childPidFile}'\ntouch '${started}'\nexec sleep 30`,
    );
    const child = spawnRun(root, 'lxc-6090', 'repo/run/1', receipt, [callback]);
    const exit = waitForExit(child);

    await waitForFile(started);
    childPid = Number(readFileSync(childPidFile, 'utf8').trim());
    assert.equal(child.kill('SIGKILL'), true);

    const result = await exit;
    assert.equal(result.code, null);
    assert.equal(result.signal, 'SIGKILL');

    try {
      process.kill(childPid, 'SIGKILL');
    } catch {
      // O processo do comando já pode ter terminado.
    }
    await delay(100);

    const lockDir = join(root, 'lxc-6090.lock');
    assert.equal(existsSync(join(lockDir, 'ready')), true);
    assert.equal(existsSync(join(lockDir, 'owner')), true);
    assert.equal(existsSync(join(lockDir, 'receipt.sha256')), true);
    assert.equal(existsSync(receipt), true);

    const blocked = run('acquire', root, 'lxc-6090', 'repo/run/2', receiptB);
    assert.equal(blocked.status, 75);
    assert.equal(existsSync(receiptB), false);

    // Não há TTL/steal: a recuperação é explícita, com dono e comprovante.
    assert.equal(run('release', root, 'lxc-6090', 'repo/run/1', receipt).status, 0);
    assert.equal(existsSync(lockDir), false);
    assert.equal(existsSync(receipt), false);
  } finally {
    if (childPid > 0) {
      try {
        process.kill(childPid, 'SIGKILL');
      } catch {
        // Melhor esforço de limpeza da fixture.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('destinos diferentes não se bloqueiam sob run', async () => {
  const { dir, root } = makeCase();
  const receiptA = join(dir, 'receipt-a');
  const receiptB = join(dir, 'receipt-b');
  const started = join(dir, 'started');
  try {
    const callback = writeCallback(
      dir,
      'callback.sh',
      `touch '${started}'\nsleep 0.5`,
    );
    const child = spawnRun(root, 'destino-a', 'repo/run/1', receiptA, [callback]);
    const exit = waitForExit(child);

    await waitForFile(started);
    assert.equal(run('acquire', root, 'destino-b', 'repo/run/2', receiptB).status, 0);
    assert.equal(run('release', root, 'destino-b', 'repo/run/2', receiptB).status, 0);

    assert.deepEqual(await exit, { code: 0, signal: null });
    assert.equal(existsSync(receiptA), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run exige separador e comando; ação desconhecida é recusada', () => {
  const { dir, root } = makeCase();
  const receipt = join(dir, 'receipt');
  try {
    const noSeparator = spawnSync(
      SCRIPT,
      ['run', root, 'lxc-6090', 'repo/run/1', receipt, 'echo'],
      { encoding: 'utf8' },
    );
    assert.equal(noSeparator.status, 64);

    const noCommand = spawnSync(
      SCRIPT,
      ['run', root, 'lxc-6090', 'repo/run/1', receipt, '--'],
      { encoding: 'utf8' },
    );
    assert.equal(noCommand.status, 64);

    const unknown = spawnSync(
      SCRIPT,
      ['steal', root, 'lxc-6090', 'repo/run/1', receipt],
      { encoding: 'utf8' },
    );
    assert.equal(unknown.status, 64);

    assert.equal(existsSync(join(root, 'lxc-6090.lock')), false);
    assert.equal(existsSync(receipt), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
