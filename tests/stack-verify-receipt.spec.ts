import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const RECEIPT_URL = new URL('../scripts/stack-target-receipt.mjs', import.meta.url).href;
const VERIFY_RECEIPT_URL = new URL('../scripts/stack-verify-receipt.mjs', import.meta.url).href;
const TEMP_ROOT = '/tmp/opencode';
const DIGEST = 'a'.repeat(64);

type Receipt = {
  readonly schema: number;
  readonly digest: string;
  readonly tree: string;
  readonly applied: readonly string[];
  readonly stage: 'applied' | 'verified' | 'cataloged';
};

type ReceiptModule = {
  readonly writeAppliedReceipt: (options: Record<string, unknown>) => Receipt & { written: boolean };
  readonly readReceipt: (options: Record<string, unknown>) => Receipt;
};

type VerifyError = Error & { readonly code: string };

type VerifyReceiptModule = {
  readonly verifyReceiptTargets: (options: Record<string, unknown>) => Promise<Receipt>;
};

const receiptModule = (await import(RECEIPT_URL)) as ReceiptModule;
const verifyReceiptModule = (await import(VERIFY_RECEIPT_URL)) as VerifyReceiptModule;

const ALPHA_RENDER = JSON.stringify({
  name: 'alpha',
  services: { api: {}, worker: {} },
});
const BETA_RENDER = JSON.stringify({
  name: 'beta',
  services: { 'beta-api': {} },
});

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function writeComposeMock(dir: string, log: string, psFile: string): string {
  const path = join(dir, 'compose-mock');
  const body = [
    `log=${shellQuote(log)}`,
    `ps_file=${shellQuote(psFile)}`,
    '{',
    '  printf "cwd\\t%s\\n" "$PWD"',
    '  for arg in "$@"; do printf "arg\\t%s\\n" "$arg"; done',
    '} >> "$log"',
    'command=',
    'compose_file=',
    'previous=',
    'for arg in "$@"; do',
    '  if [ "$previous" = "-f" ]; then compose_file=$arg; fi',
    '  case "$arg" in config|ps) command=$arg ;; esac',
    '  previous=$arg',
    'done',
    'stack=$(basename "$(dirname "$compose_file")")',
    'if [ "$command" = "config" ]; then',
    `  if [ "$stack" = "alpha" ]; then printf '%s\\n' '${ALPHA_RENDER}';`,
    `  elif [ "$stack" = "beta" ]; then printf '%s\\n' '${BETA_RENDER}';`,
    '  else printf \'{"name":"%s","services":{}}\\n\' "$stack"; fi',
    'else',
    '  cat "$ps_file"',
    'fi',
  ].join('\n');
  writeFileSync(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function setup(t: TestContext): {
  readonly dir: string;
  readonly receiptDir: string;
  readonly receiptFile: string;
  readonly compose: string;
  readonly log: string;
  readonly psFile: string;
} {
  mkdirSync(TEMP_ROOT, { recursive: true });
  const dir = mkdtempSync(join(TEMP_ROOT, 'stack-verify-receipt-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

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
      '  - id: beta',
      '    compose: stacks/beta/compose.yaml',
      '',
    ].join('\n'),
  );
  chmodSync(tree, 0o700);

  const receiptDir = join(dir, 'receipt');
  mkdirSync(receiptDir, { mode: 0o700 });
  receiptModule.writeAppliedReceipt({
    dir: receiptDir,
    digest: DIGEST,
    tree,
    applied: ['alpha'],
  });

  const log = join(dir, 'compose.log');
  const psFile = join(dir, 'ps.json');
  writeFileSync(
    psFile,
    JSON.stringify([
      { Service: 'api', State: 'running', Health: 'healthy' },
      { Service: 'worker', State: 'running' },
    ]),
  );
  const compose = writeComposeMock(dir, log, psFile);

  return { dir, receiptDir, receiptFile: join(receiptDir, 'receipt.json'), compose, log, psFile };
}

function readInvocations(logPath: string): { args: string[]; cwd: string }[] {
  let raw: string;
  try {
    raw = readFileSync(logPath, 'utf8');
  } catch {
    return [];
  }
  const records: { args: string[]; cwd: string }[] = [];
  let current: { args: string[]; cwd: string } | undefined;
  for (const line of raw.split('\n')) {
    if (line === '') continue;
    const separator = line.indexOf('\t');
    const kind = separator === -1 ? line : line.slice(0, separator);
    const value = separator === -1 ? '' : line.slice(separator + 1);
    if (kind === 'cwd') {
      current = { args: [], cwd: value };
      records.push(current);
    } else if (kind === 'arg') {
      assert.ok(current, 'arg sem cabeçalho de invocação');
      current.args.push(value);
    }
  }
  return records;
}

async function rejectionOf(promise: Promise<unknown>): Promise<VerifyError> {
  try {
    await promise;
  } catch (error) {
    return error as VerifyError;
  }
  assert.fail('esperava rejeição');
}

test('verifica só IDs aplicados e só então marca o recibo como verified', async (t) => {
  const { receiptDir, compose, log, psFile } = setup(t);

  const result = await verifyReceiptTargetsForTest({
    dir: receiptDir,
    digest: DIGEST,
    compose,
  });

  assert.equal(result.stage, 'verified');
  assert.deepEqual(result.applied, ['alpha']);
  assert.deepEqual(Object.keys(result).sort(), ['applied', 'digest', 'schema', 'stage', 'tree']);
  assert.equal(receiptModule.readReceipt({ dir: receiptDir }).stage, 'verified');

  const invocations = readInvocations(log);
  // O plano renderiza todo o manifesto; a consulta de estado cobre só `alpha`.
  assert.equal(invocations.filter(({ args }) => args.includes('config')).length, 2);
  const psInvocations = invocations.filter(({ args }) => args.includes('ps'));
  assert.equal(psInvocations.length, 1);
  assert.deepEqual(psInvocations[0]?.args.slice(-3), ['ps', '--format', 'json']);

  writeFileSync(psFile, '[]\n');
  assert.equal(readInvocations(log).length, 3);
});

test('erro de verificação não altera o recibo aplicado', async (t) => {
  const { receiptDir, receiptFile, compose, psFile } = setup(t);
  const before = readFileSync(receiptFile, 'utf8');

  writeFileSync(
    psFile,
    JSON.stringify([{ Service: 'api', State: 'running', Health: 'healthy' }]),
  );
  const failure = await rejectionOf(
    verifyReceiptTargetsForTest({ dir: receiptDir, digest: DIGEST, compose }),
  );
  assert.equal(failure.code, 'verify-service-missing');
  assert.equal(receiptModule.readReceipt({ dir: receiptDir }).stage, 'applied');
  assert.equal(readFileSync(receiptFile, 'utf8'), before);
  assert.equal(readdirSync(receiptDir).filter((name) => name.endsWith('.tmp')).length, 0);

  writeFileSync(psFile, JSON.stringify([{ Service: 'api', State: 'running', Health: 'healthy' }]));
  const mismatch = await rejectionOf(
    verifyReceiptTargetsForTest({ dir: receiptDir, digest: 'b'.repeat(64), compose }),
  );
  assert.equal(mismatch.code, 'verify-receipt-digest-mismatch');
  assert.equal(receiptModule.readReceipt({ dir: receiptDir }).stage, 'applied');
  assert.equal(readFileSync(receiptFile, 'utf8'), before);
});

function verifyReceiptTargetsForTest(options: Record<string, unknown>): Promise<Receipt> {
  return verifyReceiptModule.verifyReceiptTargets(options);
}
