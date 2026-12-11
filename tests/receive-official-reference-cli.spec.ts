import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import {
  STDIN_LIMIT_BYTES,
  main,
} from '../cli/receive-official-reference.js';
import type { OfficialReferencePayload } from '../src/dev-reference-receiver.js';
import {
  readInstalledVersion,
  writeInstalledVersion,
  type InstalledVersion,
} from '../src/installed-version.js';

const PRODUCT = 'app';
const DEV_VERSION = '2026.12.11+dev';
const OFFICIAL_VERSION = '2026.12.10-rc01';
const LOCAL_COMMIT = 'a'.repeat(40);
const OFFICIAL_COMMIT = 'b'.repeat(40);
const DIGEST = `sha256:${'1'.repeat(64)}`;
const RECORD_1 = `sha256:${'2'.repeat(64)}`;
const RECORD_2 = `sha256:${'3'.repeat(64)}`;

const cleanups: string[] = [];
test.after(() => {
  for (const dir of cleanups) rmSync(dir, { recursive: true, force: true });
});

function devMetadata(): InstalledVersion {
  return {
    schema: 1,
    environment: 'dev',
    version: DEV_VERSION,
    commit: LOCAL_COMMIT,
    artifacts: [{ name: 'bundle', digest: DIGEST }],
    installedAt: '2026-12-10T10:00:00Z',
    devReference: null,
  };
}

function payload(overrides: Partial<OfficialReferencePayload> = {}): OfficialReferencePayload {
  return {
    product: PRODUCT,
    kind: 'candidate-published',
    revision: 1,
    record: RECORD_1,
    version: OFFICIAL_VERSION,
    commit: OFFICIAL_COMMIT,
    artifacts: [{ name: 'app.tar', digest: DIGEST }],
    ...overrides,
  };
}

type Fixture = {
  readonly root: string;
  readonly config: string;
  readonly versionFile: string;
  readonly projectionFile: string;
  readonly argv: readonly string[];
};

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'receive-official-reference-cli-'));
  cleanups.push(root);
  const config = join(root, 'config');
  const volumes = join(root, 'volumes');
  mkdirSync(config);
  mkdirSync(volumes);
  mkdirSync(join(volumes, 'app'));
  const versionFile = join(config, 'version.json');
  writeInstalledVersion(versionFile, devMetadata());
  return {
    root,
    config,
    versionFile,
    projectionFile: join(volumes, 'app', 'version.json'),
    argv: [
      '--product', PRODUCT,
      '--config', config,
      '--public-identity', 'app/version.json',
    ],
  };
}

function input(value: unknown): Readable {
  return Readable.from([Buffer.from(JSON.stringify(value), 'utf8')]);
}

async function invoke(
  files: Fixture,
  incoming: unknown = payload(),
  argv: readonly string[] = files.argv,
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    stdin: input(incoming),
    write: (text) => { out.push(text); },
    error: (text) => { err.push(text); },
  });
  return { code, out: out.join(''), err: err.join('') };
}

test('aplica a referência oficial e projeta a identidade pública sob lock externo', async () => {
  const files = fixture();
  const result = await invoke(files);

  assert.equal(result.code, 0, result.err);
  const report = JSON.parse(result.out) as {
    product: string;
    decision: { action: string; reason: string };
    metadataWritten: boolean;
    projection: string;
  };
  assert.equal(report.product, PRODUCT);
  assert.deepEqual(report.decision, { action: 'accept', reason: 'initial', revision: 1, record: RECORD_1 });
  assert.equal(report.metadataWritten, true);
  assert.equal(report.projection, 'written');

  assert.deepEqual(readInstalledVersion(files.versionFile).devReference, {
    version: OFFICIAL_VERSION,
    commit: OFFICIAL_COMMIT,
    artifacts: [{ name: 'app.tar', digest: DIGEST }],
    revision: 1,
    record: RECORD_1,
  });
  const project = JSON.parse(readFileSync(files.projectionFile, 'utf8')) as {
    devReference?: string;
  };
  assert.equal(project.devReference, OFFICIAL_VERSION);
  assert.equal(result.out.includes(OFFICIAL_COMMIT), false, 'saída não expõe commit oficial');
});

test('recusa argumentos não normalizados sem tocar o destino', async () => {
  const files = fixture();
  const before = readFileSync(files.versionFile, 'utf8');

  for (const badConfig of [
    `${files.config}/`,
    `${files.config}/../config`,
    'config',
  ]) {
    const result = await invoke(files, payload(), [
      '--product', PRODUCT,
      '--config', badConfig,
      '--public-identity', 'app/version.json',
    ]);
    assert.equal(result.code, 2, `config ${badConfig} deveria falhar como uso`);
    assert.match(result.err, /erro de uso/);
  }

  const badProduct = await invoke(files, payload(), [
    '--product', 'App',
    '--config', files.config,
    '--public-identity', 'app/version.json',
  ]);
  assert.equal(badProduct.code, 2);

  const badIdentity = await invoke(files, payload(), [
    '--product', PRODUCT,
    '--config', files.config,
    '--public-identity', 'app/../app/version.json',
  ]);
  assert.equal(badIdentity.code, 2);

  assert.equal(readFileSync(files.versionFile, 'utf8'), before);
  assert.equal(existsSync(files.projectionFile), false);
});

test('payload acima do limite e revisão atrasada falham sem efeito', async () => {
  const files = fixture();
  const big = 'x'.repeat(STDIN_LIMIT_BYTES + 1);
  const tooLarge = await main(files.argv, {
    stdin: Readable.from([big]),
    write: () => undefined,
    error: () => undefined,
  });
  assert.equal(tooLarge, 2);
  assert.equal(readInstalledVersion(files.versionFile).devReference, null);

  const first = await invoke(files);
  assert.equal(first.code, 0);
  const before = readFileSync(files.versionFile, 'utf8');

  const malformed = await main(files.argv, {
    stdin: Readable.from(['{não é json']),
    write: () => undefined,
    error: () => undefined,
  });
  assert.equal(malformed, 2, 'JSON inválido é payload inválido');

  const divergent = await invoke(files, payload({ record: RECORD_2 }));
  assert.equal(divergent.code, 1);
  assert.equal(JSON.parse(divergent.out).decision.action, 'reject');
  assert.equal(readFileSync(files.versionFile, 'utf8'), before);
});
