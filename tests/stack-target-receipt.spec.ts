import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const RECEIPT_URL = new URL('../scripts/stack-target-receipt.mjs', import.meta.url).href;
const TEMP_ROOT = '/tmp/opencode';
const HEX = 'a'.repeat(64);

type Receipt = {
  readonly schema: number;
  readonly digest: string;
  readonly tree: string;
  readonly applied: readonly string[];
  readonly stage: 'applied' | 'verified' | 'cataloged';
};

type AppliedResult = Receipt & { readonly written: boolean };

type ReceiptErrorShape = Error & { readonly code: string; readonly id?: string };

type ReceiptModule = {
  readonly writeAppliedReceipt: (options: Record<string, unknown>) => AppliedResult;
  readonly markReceiptVerified: (options: Record<string, unknown>) => Receipt;
  readonly markReceiptCataloged: (options: Record<string, unknown>) => Receipt;
  readonly readReceipt: (options: Record<string, unknown>) => Receipt;
  readonly StackTargetReceiptError: new (...args: never[]) => ReceiptErrorShape;
};

const receiptModule = (await import(RECEIPT_URL)) as ReceiptModule;
const {
  writeAppliedReceipt,
  markReceiptVerified,
  markReceiptCataloged,
  readReceipt,
} = receiptModule;

function privateStage(): string {
  return mkdtempSync(`${TEMP_ROOT}/stack-receipt-`);
}

test('recibo privado: escrita atômica, sem ambiente e transições estritas', () => {
  const dir = privateStage();
  try {
    const tree = join(dir, 'tree');
    const result = writeAppliedReceipt({
      dir,
      digest: HEX,
      tree,
      applied: ['alpha', 'beta'],
    });
    assert.equal(result.written, true);
    assert.equal(result.stage, 'applied');
    assert.equal(result.digest, `sha256:${HEX}`);
    assert.deepEqual(result.applied, ['alpha', 'beta']);

    const file = join(dir, 'receipt.json');
    const info = statSync(file);
    assert.equal(info.mode & 0o777, 0o600);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(stored).sort(), ['applied', 'digest', 'schema', 'stage', 'tree']);
    assert.equal(stored.schema, 1);
    assert.equal(readdirSync(dir).filter((name) => name.endsWith('.tmp')).length, 0);

    // Idempotente apenas com o mesmo conteúdo; nenhum arquivo é reescrito.
    const again = writeAppliedReceipt({ dir, digest: `sha256:${HEX}`, tree, applied: ['alpha', 'beta'] });
    assert.equal(again.written, false);
    assert.equal(statSync(file).ino, info.ino);
    assert.equal(statSync(file).mtimeMs, info.mtimeMs);

    assert.throws(() => markReceiptCataloged({ dir }), { code: 'receipt-stage-invalid' });
    assert.throws(
      () => markReceiptVerified({ dir, verified: ['alpha'] }),
      { code: 'receipt-transition-invalid' },
    );
    assert.equal(readReceipt({ dir }).stage, 'applied');

    const verified = markReceiptVerified({ dir, verified: ['alpha', 'beta'] });
    assert.equal(verified.stage, 'verified');
    assert.equal(verified.digest, `sha256:${HEX}`);
    assert.throws(
      () => markReceiptVerified({ dir, verified: ['alpha', 'beta'] }),
      { code: 'receipt-stage-invalid' },
    );
    assert.throws(
      () => writeAppliedReceipt({ dir, digest: HEX, tree, applied: ['alpha', 'beta'] }),
      { code: 'receipt-stage-invalid' },
    );

    const cataloged = markReceiptCataloged({ dir });
    assert.equal(cataloged.stage, 'cataloged');
    assert.equal(readReceipt({ dir }).stage, 'cataloged');
    assert.throws(() => markReceiptCataloged({ dir }), { code: 'receipt-stage-invalid' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recibo: apply divergente não sobrescreve e recusa env/callback/etapa', () => {
  const dir = privateStage();
  try {
    const tree = join(dir, 'tree');
    writeAppliedReceipt({ dir, digest: HEX, tree, applied: ['alpha', 'beta'] });
    const file = join(dir, 'receipt.json');
    const before = readFileSync(file, 'utf8');

    assert.throws(
      () => writeAppliedReceipt({ dir, digest: 'b'.repeat(64), tree, applied: ['alpha', 'beta'] }),
      { code: 'receipt-conflict' },
    );
    assert.throws(
      () => writeAppliedReceipt({ dir, digest: HEX, tree: `${tree}-outra`, applied: ['alpha', 'beta'] }),
      { code: 'receipt-conflict' },
    );
    assert.throws(
      () => writeAppliedReceipt({ dir, digest: HEX, tree, applied: ['alpha'] }),
      { code: 'receipt-conflict' },
    );
    assert.equal(readFileSync(file, 'utf8'), before);

    assert.throws(
      () => writeAppliedReceipt({ dir, digest: HEX, tree, applied: ['alpha'], env: { TOKEN: 'x' } }),
      { code: 'receipt-external-not-allowed' },
    );
    assert.throws(
      () => writeAppliedReceipt({ dir, digest: HEX, tree, applied: ['alpha'], callback: () => {} }),
      { code: 'receipt-external-not-allowed' },
    );
    assert.throws(
      () => writeAppliedReceipt({ dir: 'relativo', digest: HEX, tree, applied: ['alpha'] }),
      { code: 'receipt-dir-invalid' },
    );
    assert.throws(
      () => writeAppliedReceipt({ dir, digest: 'nao-e-digest', tree, applied: ['alpha'] }),
      { code: 'receipt-digest-invalid' },
    );
    assert.throws(
      () => writeAppliedReceipt({ dir, digest: HEX, tree: 'relativa', applied: ['alpha'] }),
      { code: 'receipt-tree-invalid' },
    );
    assert.throws(
      () => writeAppliedReceipt({ dir, digest: HEX, tree, applied: ['Alpha'] }),
      { code: 'receipt-ids-invalid' },
    );
    assert.throws(
      () => writeAppliedReceipt({ dir, digest: HEX, tree, applied: ['alpha', 'alpha'] }),
      { code: 'receipt-ids-invalid' },
    );
    assert.throws(() => readReceipt({ dir, extra: true }), { code: 'receipt-external-not-allowed' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recibo: staging/arquivo privados e sem symlink', () => {
  const dir = privateStage();
  const loose = privateStage();
  try {
    chmodSync(loose, 0o750);
    assert.throws(
      () => writeAppliedReceipt({ dir: loose, digest: HEX, tree: dir, applied: ['alpha'] }),
      { code: 'receipt-dir-invalid' },
    );

    const link = join(dir, 'link');
    symlinkSync(loose, link);
    assert.throws(
      () => writeAppliedReceipt({ dir: link, digest: HEX, tree: dir, applied: ['alpha'] }),
      { code: 'receipt-dir-invalid' },
    );

    writeAppliedReceipt({ dir, digest: HEX, tree: dir, applied: ['alpha'] });
    const file = join(dir, 'receipt.json');
    chmodSync(file, 0o644);
    assert.throws(() => readReceipt({ dir }), { code: 'receipt-corrupt' });
    chmodSync(file, 0o600);

    writeFileSync(file, '{"schema":1}\n');
    assert.throws(() => readReceipt({ dir }), { code: 'receipt-corrupt' });
    writeFileSync(file, '{nao-json}\n');
    assert.throws(() => readReceipt({ dir }), { code: 'receipt-corrupt' });
    writeFileSync(file, `${JSON.stringify({
      schema: 1, digest: `sha256:${HEX}`, tree: dir, applied: ['alpha'], stage: 'verified', extra: 1,
    })}\n`);
    assert.throws(() => readReceipt({ dir }), { code: 'receipt-corrupt' });
    writeFileSync(file, `${JSON.stringify({
      schema: 1, digest: `sha256:${HEX}`, tree: dir, applied: ['alpha'], stage: 'pronto',
    })}\n`);
    assert.throws(() => readReceipt({ dir }), { code: 'receipt-corrupt' });

    rmSync(file);
    assert.throws(() => markReceiptVerified({ dir, verified: ['alpha'] }), { code: 'receipt-not-found' });
    assert.throws(() => markReceiptCataloged({ dir }), { code: 'receipt-not-found' });
    assert.throws(() => readReceipt({ dir }), { code: 'receipt-not-found' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(loose, { recursive: true, force: true });
  }
});
