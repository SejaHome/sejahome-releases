import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse as parseYaml } from 'yaml';

import {
  buildStackProductBundle,
  StackProductBundleError,
  type StackProductBundleInput,
} from '../cli/stack-product-bundle.js';

const TMP_ROOT = process.env.STACK_PRODUCT_BUNDLE_TMP ?? '/tmp/opencode';
const COMPOSE = 'services:\n  docs:\n    image: example:qa\n';

type Fixture = {
  readonly dir: string;
  readonly repo: string;
};

type TarEntry = {
  readonly path: string;
  readonly type: string;
  readonly data: Buffer;
  readonly header: Buffer;
};

function fixture(): Fixture {
  mkdirSync(TMP_ROOT, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(TMP_ROOT, 'stack-product-bundle-'));
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'docs'), { recursive: true });
  mkdirSync(join(repo, 'deploy'), { recursive: true });

  writeFileSync(
    join(repo, 'AGENTS.md'),
    '# Identidade\n\n- Repositório: docs-public\n- Categoria: service\n',
  );
  writeFileSync(
    join(repo, 'distribution.yaml'),
    `schema: 1
mode: standard
publicIdentity: docs-public/docs/version.json
files:
  - source: mkdocs.yml
    target: docs-public/mkdocs.yml
  - source: docs
    target: docs-public/docs
  - source: deploy/qa.settings
    target: docs-public/qa.settings
    environments: [qa]
  - source: deploy/prod.settings
    target: docs-public/prod.settings
    environments: [prod]
install:
  dev: { method: compose, targetRef: docs-public }
  qa: { method: compose, targetRef: docs-public }
  prod: { method: compose, targetRef: docs-public }
`,
  );
  writeFileSync(join(repo, 'mkdocs.yml'), 'site_name: Docs\n');
  writeFileSync(join(repo, 'docs/index.md'), '# Docs\n');
  writeFileSync(join(repo, 'deploy/qa.settings'), 'QA=1\n');
  writeFileSync(join(repo, 'deploy/prod.settings'), 'PROD=1\n');
  writeFileSync(join(repo, 'deploy/qa.compose.yaml'), COMPOSE);

  return { dir, repo };
}

function writeReservedMarker(fx: Fixture): void {
  writeFileSync(join(fx.repo, 'docs/version.json'), '{"version":"stale"}\n');
}

function input(fx: Fixture, output: string, overrides: Partial<StackProductBundleInput> = {}): StackProductBundleInput {
  return {
    repo: fx.repo,
    environment: 'qa',
    compose: join(fx.repo, 'deploy/qa.compose.yaml'),
    id: 'docs-public',
    project: 'sejahome-docs-public',
    output,
    ...overrides,
  };
}

function readString(buffer: Buffer, offset: number, length: number): string {
  const slice = buffer.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

function readTarEntries(buffer: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const path = prefix === '' ? name : `${prefix}/${name}`;
    const size = Number.parseInt(readString(header, 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] ?? 0);
    const dataStart = offset + 512;
    const data = buffer.subarray(dataStart, dataStart + size);
    entries.push({ path, type, data, header });
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function tarChecksum(header: Buffer): number {
  let sum = 0;
  for (let index = 0; index < 512; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : (header[index] ?? 0);
  }
  return sum;
}

test('recusa o marcador reservado e gera tar determinístico sem publicIdentity embutido', (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));

  writeReservedMarker(fx);
  assert.throws(
    () => buildStackProductBundle(input(fx, join(fx.dir, 'refused.tar'))),
    (error: unknown) =>
      error instanceof StackProductBundleError &&
      error.message.includes('publicIdentity') &&
      error.message.includes('files/docs/version.json'),
  );

  rmSync(join(fx.repo, 'docs/version.json'));
  mkdirSync(join(fx.repo, 'docs/extra'), { recursive: true });
  writeFileSync(join(fx.repo, 'docs/extra/version.json'), '{"version":"permitido"}\n');

  const first = buildStackProductBundle(
    input(fx, join(fx.dir, 'first.tar'), { sidecar: join(fx.dir, 'first.tar.sha256') }),
  );
  const second = buildStackProductBundle(input(fx, join(fx.dir, 'second.tar')));

  assert.match(first.digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(first.digest, second.digest);
  const firstBytes = readFileSync(first.output);
  const secondBytes = readFileSync(second.output);
  assert.deepEqual(firstBytes, secondBytes);
  assert.notEqual(firstBytes.subarray(0, 2).toString('hex'), '1f8b');

  const sidecar = first.sidecar;
  assert.ok(sidecar);
  assert.equal(readFileSync(sidecar, 'utf8'), `${first.digest}\n`);

  const entries = readTarEntries(firstBytes);
  const paths = entries.map((entry) => entry.path);
  assert.ok(paths.includes('release/stacks.yaml'));
  assert.ok(paths.includes('stacks/docs-public/compose.yaml'));
  assert.ok(paths.includes('files/mkdocs.yml'));
  assert.ok(paths.includes('files/docs/index.md'));
  assert.ok(paths.includes('files/docs/extra/version.json'));
  assert.ok(!paths.includes('files/docs/version.json'));
  assert.ok(paths.includes('files/deploy/qa.settings'));
  assert.ok(!paths.includes('files/deploy/prod.settings'));

  const stackEntry = entries.find((entry) => entry.path === 'release/stacks.yaml');
  assert.ok(stackEntry);
  const stacks = parseYaml(stackEntry.data.toString('utf8')) as {
    publicIdentity?: string;
    files?: unknown;
    stacks?: unknown;
  };
  assert.equal(stacks.publicIdentity, 'docs-public/docs/version.json');
  assert.deepEqual(stacks.files, [
    { source: 'files/mkdocs.yml', target: 'docs-public/mkdocs.yml' },
    { source: 'files/docs', target: 'docs-public/docs' },
    { source: 'files/deploy/qa.settings', target: 'docs-public/qa.settings' },
  ]);
  assert.deepEqual(stacks.stacks, [
    {
      id: 'docs-public',
      compose: 'stacks/docs-public/compose.yaml',
      project: 'sejahome-docs-public',
    },
  ]);

  const composeEntry = entries.find((entry) => entry.path === 'stacks/docs-public/compose.yaml');
  assert.ok(composeEntry);
  assert.equal(composeEntry.data.toString('utf8'), COMPOSE);

  const header = entries[0]?.header;
  assert.ok(header);
  assert.equal(readString(header, 0, 100), 'files/');
  assert.equal(String.fromCharCode(header[156] ?? 0), '5');
  assert.equal(readString(header, 108, 8), '0000000 ');
  assert.equal(readString(header, 116, 8), '0000000 ');
  assert.equal(readString(header, 136, 12), '00000000000 ');
  assert.equal(readString(header, 257, 6), 'ustar');
  assert.equal(readString(header, 263, 2), '00');
  assert.equal(
    Number.parseInt(readString(header, 148, 8).trim(), 8),
    tarChecksum(header),
  );
});

test('recusa symlink em árvore de files[]', (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  symlinkSync(join(fx.repo, 'docs/index.md'), join(fx.repo, 'docs/link.md'));

  assert.throws(
    () => buildStackProductBundle(input(fx, join(fx.dir, 'bundle.tar'))),
    (error: unknown) =>
      error instanceof StackProductBundleError && error.message.includes('symlink'),
  );
});
