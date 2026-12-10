import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import type { FlowAdapters } from '../cli/release-platform.js';
import { prepareAndRecordStackCandidate } from '../cli/prepare-and-record-stack-candidate.js';
import {
  HistoryStore,
  type ConditionalStore,
  type StoredObject,
} from '../src/history.js';

const TMP_ROOT = process.env.PREPARE_AND_RECORD_STACK_CANDIDATE_TMP ?? '/tmp/opencode';
const IMAGE = `registry.sejahome.example/docs-public@sha256:${'b'.repeat(64)}`;
const IMAGE_URI = 'registry.sejahome.example/docs-public';
const VOLUMES_ROOT = '/usr/share/sejahome/data/sejahome-docs-public/volumes';
const VERSION = '2026.12.01-rc01';
const SOURCE_COMMIT = 'd'.repeat(40);
const NOW = new Date('2026-12-10T12:00:00.000Z');
const BUNDLE_URI = 'minio://releases/qa/docs-public/docs-public.tar';

// Mesma fixture de repositório já usada em `prepare-stack-candidate.spec.ts`:
// `distribution.yaml`, `AGENTS.md` e `config/compose.yaml` mínimos e válidos.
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

class MemoryStore implements ConditionalStore {
  readonly map = new Map<string, StoredObject>();
  private counter = 0;

  async get(key: string): Promise<StoredObject | null> {
    return this.map.get(key) ?? null;
  }

  async putIfAbsent(key: string, data: Buffer): Promise<StoredObject | 'exists'> {
    if (this.map.has(key)) return 'exists';
    return this.put(key, data);
  }

  async putIfMatch(key: string, data: Buffer, etag: string): Promise<StoredObject | 'conflict'> {
    const current = this.map.get(key);
    if (!current || current.etag !== etag) return 'conflict';
    return this.put(key, data);
  }

  private put(key: string, data: Buffer): StoredObject {
    const value = { data: Buffer.from(data), etag: `"${++this.counter}"` };
    this.map.set(key, value);
    return value;
  }
}

type Fixture = {
  readonly dir: string;
  readonly repo: string;
  readonly bundleDir: string;
};

function fixture(): Fixture {
  mkdirSync(TMP_ROOT, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(TMP_ROOT, 'prepare-and-record-stack-candidate-'));
  const repo = join(dir, 'repo');
  const bundleDir = join(dir, 'bundle');
  mkdirSync(join(repo, 'config'), { recursive: true });
  mkdirSync(join(repo, 'docs'), { recursive: true });
  mkdirSync(bundleDir, { recursive: true });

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

  return { dir, repo, bundleDir };
}

test('encadeia imagem, bundle armazenado e registro com versão e commit', async (t) => {
  const fx = fixture();
  const store = new MemoryStore();
  const out = { text: '' };
  const log: string[] = [];
  const output = join(fx.bundleDir, 'docs-public.tar');
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));

  const adapters: FlowAdapters = {
    openStore: () => store,
    now: () => NOW,
    write: (text) => { out.text += text; },
  };

  const result = await prepareAndRecordStackCandidate(
    {
      repo: fx.repo,
      product: 'docs-public',
      version: VERSION,
      sourceCommit: SOURCE_COMMIT,
      environment: 'qa',
      project: 'sejahome-docs-public',
      id: 'docs-public',
      volumesRoot: VOLUMES_ROOT,
      bind: '127.0.0.1',
      port: 8123,
      env: 'docs-public/env',
      outputDir: fx.bundleDir,
    },
    {
      callbacks: {
        resolveImage: (identity) => {
          // A imagem imutável vem antes de qualquer tar existir.
          assert.equal(existsSync(output), false);
          log.push(`image:${identity.product}:${identity.version}`);
          return IMAGE;
        },
        storeBundle: (bundle) => {
          log.push(`store:${bundle.file}`);
          assert.equal(bundle.path, output);
          assert.equal(bundle.identity.sourceCommit, SOURCE_COMMIT);
          assert.equal(statSync(bundle.path).size, bundle.size);
          assert.equal(
            bundle.digest,
            `sha256:${createHash('sha256').update(readFileSync(bundle.path)).digest('hex')}`,
          );
          return { uri: BUNDLE_URI };
        },
      },
      adapters,
      verifyPublished: (artifact) => { log.push(`verify:${artifact.name}`); },
    },
  );

  assert.deepEqual(log, [
    `image:docs-public:${VERSION}`,
    'store:docs-public.tar',
    'verify:docs-public.tar',
    `verify:${IMAGE_URI}`,
  ]);

  assert.equal(result.image, IMAGE);
  assert.equal(result.bundle.path, output);
  assert.equal(result.bundle.file, 'docs-public.tar');
  assert.equal(result.bundle.name, 'docs-public.tar');
  assert.equal(result.bundle.kind, 'package');
  assert.equal(result.bundle.uri, BUNDLE_URI);
  assert.equal(result.bundle.digest, result.input.bundle.digest);
  assert.match(result.bundle.digest, /^sha256:[0-9a-f]{64}$/);

  assert.equal(result.input.product, 'docs-public');
  assert.equal(result.input.version, VERSION);
  assert.equal(result.input.sourceCommit, SOURCE_COMMIT);
  assert.equal(result.input.bundle.uri, BUNDLE_URI);
  assert.equal(result.input.bundle.file, 'docs-public.tar');
  assert.equal(result.input.image.uri, IMAGE_URI);
  assert.equal(result.input.image.digest, `sha256:${'b'.repeat(64)}`);
  assert.equal(`${result.input.image.uri}@${result.input.image.digest}`, IMAGE);

  const events = await new HistoryStore(store, 'docs-public').verify();
  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, 'candidate-published');
  assert.equal(events[0]?.version, VERSION);
  assert.equal(events[0]?.sourceCommit, SOURCE_COMMIT);
  assert.deepEqual(events[0]?.artifacts.map((artifact) => artifact.name).sort(), [
    'docs-public.tar',
    IMAGE_URI,
  ]);
  assert.equal(events[0]?.artifacts.some((artifact) => 'file' in artifact), false);
});
