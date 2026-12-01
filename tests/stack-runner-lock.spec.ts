import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(
  new URL('../scripts/stack-runner-lock.sh', import.meta.url),
);
const TEMP_ROOT = '/tmp/opencode';

function makeCase(): { dir: string; root: string } {
  const dir = mkdtempSync(join(TEMP_ROOT, 'stack-runner-lock-'));
  const root = join(dir, 'root');
  mkdirSync(root);
  return { dir, root };
}

function run(
  action: 'acquire' | 'release',
  root: string,
  destination: string,
  owner: string,
  receipt: string,
): ReturnType<typeof spawnSync> {
  return spawnSync(
    SCRIPT,
    [action, root, destination, owner, receipt],
    { encoding: 'utf8' },
  );
}

function readToken(path: string): string {
  return readFileSync(path, 'utf8').trim();
}

test('destino não canônico é recusado e nada é criado', () => {
  const { dir, root } = makeCase();
  try {
    for (const destination of ['../escape', 'a/b', '.', '..', 'Maiúscula', '-x']) {
      const receipt = join(dir, `receipt-${destination.replaceAll('/', '_')}`);
      const result = run('acquire', root, destination, 'repo/run/1', receipt);
      assert.equal(result.status, 64, destination);
      assert.equal(result.stdout, '');
      assert.equal(existsSync(receipt), false);
    }
    assert.equal(readdirSync(root).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mesmo destino bloqueia o segundo dono sem criar comprovante', () => {
  const { dir, root } = makeCase();
  const receiptA = join(dir, 'receipt-a');
  const receiptB = join(dir, 'receipt-b');
  try {
    const first = run('acquire', root, 'lxc-6090', 'repo/run/1', receiptA);
    assert.equal(first.status, 0);
    assert.equal(first.stdout, '');
    assert.equal(statSync(receiptA).mode & 0o777, 0o600);

    const token = readToken(receiptA);
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(first.stderr.includes(token), false);

    const lockDir = join(root, 'lxc-6090.lock');
    for (const file of readdirSync(lockDir)) {
      assert.equal(readFileSync(join(lockDir, file), 'utf8').includes(token), false);
    }

    const second = run('acquire', root, 'lxc-6090', 'repo/run/2', receiptB);
    assert.equal(second.status, 75);
    assert.equal(second.stdout, '');
    assert.equal(existsSync(receiptB), false);

    const release = run('release', root, 'lxc-6090', 'repo/run/1', receiptA);
    assert.equal(release.status, 0);
    assert.equal(existsSync(lockDir), false);
    assert.equal(existsSync(receiptA), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('destinos diferentes são independentes', () => {
  const { dir, root } = makeCase();
  const receiptA = join(dir, 'receipt-a');
  const receiptB = join(dir, 'receipt-b');
  try {
    assert.equal(run('acquire', root, 'destino-a', 'repo/run/1', receiptA).status, 0);
    assert.equal(run('acquire', root, 'destino-b', 'repo/run/2', receiptB).status, 0);
    assert.notEqual(readToken(receiptA), readToken(receiptB));

    assert.equal(run('release', root, 'destino-a', 'repo/run/1', receiptA).status, 0);
    assert.equal(run('release', root, 'destino-b', 'repo/run/2', receiptB).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dono ou comprovante errado não libera o lock', () => {
  const { dir, root } = makeCase();
  const receipt = join(dir, 'receipt');
  const wrongReceipt = join(dir, 'wrong-receipt');
  try {
    assert.equal(run('acquire', root, 'lxc-6090', 'repo/run/1', receipt).status, 0);
    const lockDir = join(root, 'lxc-6090.lock');
    const token = readToken(receipt);

    const wrongOwner = run('release', root, 'lxc-6090', 'repo/run/2', receipt);
    assert.equal(wrongOwner.status, 73);
    assert.equal(existsSync(join(lockDir, 'ready')), true);

    const otherToken = token === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
    writeFileSync(wrongReceipt, `${otherToken}\n`, { mode: 0o600 });
    const wrongProof = run('release', root, 'lxc-6090', 'repo/run/1', wrongReceipt);
    assert.equal(wrongProof.status, 73);
    assert.equal(existsSync(join(lockDir, 'ready')), true);

    assert.equal(run('release', root, 'lxc-6090', 'repo/run/1', receipt).status, 0);
    assert.equal(existsSync(lockDir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dono libera e o mesmo destino pode ser readquirido', () => {
  const { dir, root } = makeCase();
  const receiptA = join(dir, 'receipt-a');
  const receiptB = join(dir, 'receipt-b');
  try {
    assert.equal(run('acquire', root, 'lxc-6090', 'repo/run/1', receiptA).status, 0);
    const firstToken = readToken(receiptA);
    assert.equal(run('release', root, 'lxc-6090', 'repo/run/1', receiptA).status, 0);

    assert.equal(run('acquire', root, 'lxc-6090', 'repo/run/2', receiptB).status, 0);
    assert.notEqual(readToken(receiptB), firstToken);
    assert.equal(
      readFileSync(join(root, 'lxc-6090.lock', 'owner'), 'utf8').trim(),
      'repo/run/2',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lock órfão permanece e continua bloqueando', () => {
  const { dir, root } = makeCase();
  const receiptA = join(dir, 'receipt-a');
  const receiptB = join(dir, 'receipt-b');
  try {
    assert.equal(run('acquire', root, 'lxc-6090', 'repo/run/1', receiptA).status, 0);
    assert.equal(run('acquire', root, 'lxc-6090', 'repo/run/2', receiptB).status, 75);
    assert.equal(run('acquire', root, 'lxc-6090', 'repo/run/3', receiptB).status, 75);
    assert.equal(existsSync(join(root, 'lxc-6090.lock', 'ready')), true);
    assert.equal(existsSync(receiptA), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('root relativa ou inexistente é recusada', () => {
  const { dir } = makeCase();
  try {
    const receipt = join(dir, 'receipt');
    assert.equal(run('acquire', 'root-relativo', 'lxc-6090', 'repo/run/1', receipt).status, 64);
    assert.equal(
      run('acquire', join(dir, 'ausente'), 'lxc-6090', 'repo/run/1', receipt).status,
      64,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
