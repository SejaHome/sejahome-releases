import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse as parseYaml } from 'yaml';

import {
  prepareStackProduct,
  type PrepareStackProductInput,
} from '../cli/prepare-stack-product.js';

const TMP_ROOT = process.env.PREPARE_STACK_PRODUCT_TMP ?? '/tmp/opencode';
const IMAGE = `registry.sejahome.example/docs-public@sha256:${'b'.repeat(64)}`;
const VOLUMES_ROOT = '/usr/share/sejahome/data/sejahome-docs-public/volumes';

const COMPOSE = `# Compose operacional do portal público.
name: sejahome-docs-public-dev

services:
  docs-public:
    container_name: docs-public
    image: \${DOCS_PUBLIC_IMAGE:-sejahome-local-only/docs-public:dev}
    ports:
      - "\${DEV_BIND_ADDRESS:-127.0.0.1}:\${DEV_PORT:-8001}:8000"
    volumes:
      - ../volumes/docs-public:/app:ro
    restart: unless-stopped
`;

type Fixture = {
  readonly dir: string;
  readonly repo: string;
};

type TarEntry = {
  readonly path: string;
  readonly type: string;
  readonly data: Buffer;
};

function fixture(): Fixture {
  mkdirSync(TMP_ROOT, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(TMP_ROOT, 'prepare-stack-product-'));
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'config'), { recursive: true });
  mkdirSync(join(repo, 'docs'), { recursive: true });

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
install:
  dev: { method: compose, targetRef: docs-public }
  qa: { method: compose, targetRef: docs-public }
  prod: { method: compose, targetRef: docs-public }
`,
  );
  writeFileSync(join(repo, 'mkdocs.yml'), 'site_name: Docs\n');
  writeFileSync(join(repo, 'docs/index.md'), '# Docs\n');
  writeFileSync(join(repo, 'config/compose.yaml'), COMPOSE);

  return { dir, repo };
}

function input(fx: Fixture, output: string): PrepareStackProductInput {
  return {
    repo: fx.repo,
    environment: 'qa',
    image: IMAGE,
    project: 'sejahome-docs-public',
    id: 'docs-public',
    volumesRoot: VOLUMES_ROOT,
    bind: '127.0.0.1',
    port: 8123,
    output,
    env: 'docs-public/env',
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
    entries.push({ path, type, data: buffer.subarray(dataStart, dataStart + size) });
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

test('encadeia preparo e bundle do Docs Public e confere o tar', (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const output = join(fx.dir, 'docs-public.tar');

  const result = prepareStackProduct(input(fx, output));

  assert.equal(result.output, output);
  const tar = readFileSync(output);
  assert.equal(result.digest, `sha256:${createHash('sha256').update(tar).digest('hex')}`);
  assert.equal(result.size, tar.length);
  assert.equal(result.stack.id, 'docs-public');
  assert.equal(result.compose, 'stacks/docs-public/compose.yaml');

  const entries = readTarEntries(tar);
  const composeEntry = entries.find((entry) => entry.path === 'stacks/docs-public/compose.yaml');
  assert.ok(composeEntry);
  const compose = parseYaml(composeEntry.data.toString('utf8')) as {
    name: string;
    services: Record<string, { image: string; ports: string[]; volumes: string[] }>;
  };
  const service = compose.services['docs-public'];
  assert.ok(service);
  assert.equal(compose.name, 'sejahome-docs-public');
  assert.equal(service.image, IMAGE);
  assert.deepEqual(service.ports, ['127.0.0.1:8123:8000']);
  assert.deepEqual(service.volumes, [`${VOLUMES_ROOT}/docs-public:/app:ro`]);

  const stacksEntry = entries.find((entry) => entry.path === 'release/stacks.yaml');
  assert.ok(stacksEntry);
  const stacks = parseYaml(stacksEntry.data.toString('utf8')) as {
    stacks: Array<{ id: string; compose: string; project: string; env?: string }>;
  };
  assert.deepEqual(stacks.stacks, [
    {
      id: 'docs-public',
      compose: 'stacks/docs-public/compose.yaml',
      project: 'sejahome-docs-public',
      env: 'docs-public/env',
    },
  ]);

  const second = prepareStackProduct(input(fx, join(fx.dir, 'docs-public-2.tar')));
  assert.equal(second.digest, result.digest);
});

test('recusa imagem por tag sem deixar o tar de saída', (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const output = join(fx.dir, 'tagged.tar');

  assert.throws(
    () =>
      prepareStackProduct({
        ...input(fx, output),
        image: 'registry.sejahome.example/docs-public:qa',
      }),
    /fixada por digest/,
  );
  assert.equal(existsSync(output), false);
});
