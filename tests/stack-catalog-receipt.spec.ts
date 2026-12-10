import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const RECEIPT_URL = new URL('../scripts/stack-target-receipt.mjs', import.meta.url).href;
const CATALOG_RECEIPT_URL = new URL('../scripts/stack-catalog-receipt.mjs', import.meta.url).href;
const TEMP_ROOT = '/tmp/opencode';
const DIGEST = 'c'.repeat(64);

type Receipt = {
  readonly stage: 'applied' | 'verified' | 'cataloged';
};

type ReceiptModule = {
  readonly writeAppliedReceipt: (options: Record<string, unknown>) => Receipt;
  readonly markReceiptVerified: (options: Record<string, unknown>) => Receipt;
  readonly readReceipt: (options: Record<string, unknown>) => Receipt;
};

type CatalogReceiptModule = {
  readonly updateCatalogFromVerifiedReceipt: (options: Record<string, unknown>) => Promise<{
    readonly stage: 'cataloged';
    readonly applied: readonly string[];
    readonly changed: boolean;
    readonly written: boolean;
  }>;
};

const receiptModule = (await import(RECEIPT_URL)) as ReceiptModule;
const catalogReceiptModule = (await import(CATALOG_RECEIPT_URL)) as CatalogReceiptModule;

const NEIGHBOR = '  - id: beta\n    compose: /fixture/beta.yml\n    enabled: false\n';

const ALPHA_MANIFEST = [
  'schema: 1',
  'stacks:',
  '  - id: alpha',
  '    compose: stacks/alpha/compose.yaml',
  '',
].join('\n');

function setupFixture(): {
  readonly dir: string;
  readonly tree: string;
  readonly receiptDir: string;
  readonly catalogPath: string;
} {
  const dir = mkdtempSync(`${TEMP_ROOT}/stack-catalog-receipt-`);
  const tree = join(dir, 'tree');
  mkdirSync(join(tree, 'release'), { recursive: true });
  mkdirSync(join(tree, 'stacks/alpha'), { recursive: true });
  writeFileSync(join(tree, 'stacks/alpha/compose.yaml'), 'services: {}\n');
  writeFileSync(join(tree, 'release/stacks.yaml'), ALPHA_MANIFEST);
  chmodSync(tree, 0o700);

  const receiptDir = join(dir, 'receipt');
  mkdirSync(receiptDir, { mode: 0o700 });
  receiptModule.writeAppliedReceipt({
    dir: receiptDir,
    digest: DIGEST,
    tree,
    applied: ['alpha'],
  });
  receiptModule.markReceiptVerified({ dir: receiptDir, verified: ['alpha'] });

  const catalogPath = join(dir, 'stacks.yaml');
  writeFileSync(catalogPath, 'stacks:\n');
  return { dir, tree, receiptDir, catalogPath };
}

test('recibo applied não altera o catálogo; verified cadastra só o aplicado e preserva vizinho', async () => {
  const dir = mkdtempSync(`${TEMP_ROOT}/stack-catalog-receipt-`);
  try {
    const tree = join(dir, 'tree');
    mkdirSync(join(tree, 'release'), { recursive: true });
    mkdirSync(join(tree, 'stacks/alpha'), { recursive: true });
    mkdirSync(join(tree, 'stacks/beta'), { recursive: true });
    writeFileSync(join(tree, 'stacks/alpha/compose.yaml'), 'services: {}\n');
    writeFileSync(join(tree, 'stacks/beta/compose.yaml'), 'services: {}\n');
    writeFileSync(
      join(tree, 'release/stacks.yaml'),
      [
        'schema: 1',
        'stacks:',
        '  - id: alpha',
        '    compose: stacks/alpha/compose.yaml',
        '    env: alpha.env',
        '  - id: beta',
        '    compose: stacks/beta/compose.yaml',
        '',
      ].join('\n'),
    );
    chmodSync(tree, 0o700);

    const configRoot = join(dir, 'config');
    mkdirSync(configRoot, { mode: 0o700 });
    writeFileSync(join(configRoot, 'alpha.env'), 'ALPHA=1\n');

    const receiptDir = join(dir, 'receipt');
    mkdirSync(receiptDir, { mode: 0o700 });
    receiptModule.writeAppliedReceipt({
      dir: receiptDir,
      digest: DIGEST,
      tree,
      applied: ['alpha'],
    });

    const catalogPath = join(dir, 'stacks.yaml');
    writeFileSync(catalogPath, `stacks:\n${NEIGHBOR}`);
    const before = readFileSync(catalogPath, 'utf8');

    await assert.rejects(
      catalogReceiptModule.updateCatalogFromVerifiedReceipt({
        dir: receiptDir,
        digest: DIGEST,
        catalogPath,
        configRoot,
      }),
      { code: 'catalog-receipt-stage-invalid' },
    );
    assert.equal(readFileSync(catalogPath, 'utf8'), before);
    assert.equal(receiptModule.readReceipt({ dir: receiptDir }).stage, 'applied');

    receiptModule.markReceiptVerified({ dir: receiptDir, verified: ['alpha'] });

    await assert.rejects(
      catalogReceiptModule.updateCatalogFromVerifiedReceipt({
        dir: receiptDir,
        digest: 'd'.repeat(64),
        catalogPath,
        configRoot,
      }),
      { code: 'catalog-receipt-digest-mismatch' },
    );
    assert.equal(readFileSync(catalogPath, 'utf8'), before);
    assert.equal(receiptModule.readReceipt({ dir: receiptDir }).stage, 'verified');

    await assert.rejects(
      catalogReceiptModule.updateCatalogFromVerifiedReceipt({
        dir: receiptDir, digest: DIGEST, catalogPath, configRoot, assignedIds: [],
      }),
      { code: 'unassigned-id' },
    );
    assert.equal(readFileSync(catalogPath, 'utf8'), before);
    const result = await catalogReceiptModule.updateCatalogFromVerifiedReceipt({
      assignedIds: ['alpha'],
      dir: receiptDir,
      digest: DIGEST,
      catalogPath,
      configRoot,
    });
    assert.equal(result.stage, 'cataloged');
    assert.deepEqual(result.applied, ['alpha']);
    assert.equal(result.changed, true);
    assert.equal(result.written, true);

    const after = readFileSync(catalogPath, 'utf8');
    assert.ok(after.includes(NEIGHBOR));
    assert.ok(after.includes('id: alpha'));
    assert.ok(after.includes(`compose: ${join(tree, 'stacks/alpha/compose.yaml')}`));
    assert.ok(after.includes(`env: ${join(configRoot, 'alpha.env')}`));
    assert.ok(!after.includes(join(tree, 'stacks/beta/compose.yaml')));
    assert.equal(receiptModule.readReceipt({ dir: receiptDir }).stage, 'cataloged');

    await assert.rejects(
      catalogReceiptModule.updateCatalogFromVerifiedReceipt({
        dir: receiptDir,
        digest: DIGEST,
        catalogPath,
        configRoot,
      }),
      { code: 'catalog-receipt-stage-invalid' },
    );
    assert.equal(readFileSync(catalogPath, 'utf8'), after);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('composeDir publica o Compose operacional em vez da árvore transitória', async () => {
  const { dir, tree, receiptDir, catalogPath } = setupFixture();
  try {
    const composeDir = join(dir, 'compose');
    mkdirSync(composeDir, { mode: 0o755 });
    writeFileSync(join(composeDir, 'alpha.yaml'), 'services: {}\n');

    const result = await catalogReceiptModule.updateCatalogFromVerifiedReceipt({
      dir: receiptDir,
      digest: DIGEST,
      catalogPath,
      assignedIds: ['alpha'],
      composeDir,
    });
    assert.equal(result.stage, 'cataloged');
    assert.deepEqual(result.applied, ['alpha']);

    const after = readFileSync(catalogPath, 'utf8');
    assert.ok(after.includes(`compose: ${join(composeDir, 'alpha.yaml')}`));
    assert.ok(!after.includes(join(tree, 'stacks/alpha/compose.yaml')));
    assert.equal(receiptModule.readReceipt({ dir: receiptDir }).stage, 'cataloged');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('composeDir sem o Compose do ID falha sem escrever e mantém o recibo em verified', async () => {
  const { dir, tree, receiptDir, catalogPath } = setupFixture();
  try {
    const composeDir = join(dir, 'compose');
    mkdirSync(composeDir, { mode: 0o755 });
    const before = readFileSync(catalogPath, 'utf8');

    await assert.rejects(
      catalogReceiptModule.updateCatalogFromVerifiedReceipt({
        dir: receiptDir,
        digest: DIGEST,
        catalogPath,
        assignedIds: ['alpha'],
        composeDir,
      }),
      { code: 'catalog-receipt-file-missing' },
    );
    assert.equal(readFileSync(catalogPath, 'utf8'), before);
    assert.equal(receiptModule.readReceipt({ dir: receiptDir }).stage, 'verified');

    symlinkSync(join(tree, 'stacks/alpha/compose.yaml'), join(composeDir, 'alpha.yaml'));
    await assert.rejects(
      catalogReceiptModule.updateCatalogFromVerifiedReceipt({
        dir: receiptDir,
        digest: DIGEST,
        catalogPath,
        assignedIds: ['alpha'],
        composeDir,
      }),
      { code: 'catalog-receipt-file-missing' },
    );
    assert.equal(readFileSync(catalogPath, 'utf8'), before);
    assert.equal(receiptModule.readReceipt({ dir: receiptDir }).stage, 'verified');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
