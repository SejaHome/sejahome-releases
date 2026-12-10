import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse as parseYaml } from 'yaml';

import {
  RunStackCandidateError,
  credentialJson,
  gitCommitTimestamp,
  gitHead,
  main,
  parseCredential,
  runStackCandidate,
  type RunStackCandidateDeps,
  type RunStackCandidateInput,
} from '../cli/run-stack-candidate.js';
import type { FlowAdapters } from '../cli/release-platform.js';
import { bundleKey } from '../src/bundle-store.js';
import {
  HistoryStore,
  type ConditionalStore,
  type StoredObject,
} from '../src/history.js';
import type { VerifiedRegistryImage } from '../src/registry-image.js';

const TMP_ROOT = process.env.RUN_STACK_CANDIDATE_TMP ?? '/tmp/opencode';
const VERSION = '2026.12.01-rc01';
const BASED_ON = '2026.11.04';
const TIMESTAMP = '2026-12-10T12:00:00Z';
const COMMIT = 'd'.repeat(40);
const IMAGE_DIGEST = `sha256:${'b'.repeat(64)}`;
const IMAGE = `registry.sejahome.example/docs-public@${IMAGE_DIGEST}`;
const REGISTRY = 'https://registry.sejahome.example';
const NOW = new Date('2026-12-10T12:00:00.000Z');

// Mesma fixture de repositório usada em `prepare-and-record-stack-candidate.spec.ts`.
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
  readonly outputDir: string;
  readonly volumesRoot: string;
};

function fixture(): Fixture {
  mkdirSync(TMP_ROOT, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(TMP_ROOT, 'run-stack-candidate-'));
  const repo = join(dir, 'repo');
  const outputDir = join(dir, 'bundle');
  const volumesRoot = join(dir, 'volumes');
  mkdirSync(join(repo, 'config'), { recursive: true });
  mkdirSync(join(repo, 'docs'), { recursive: true });
  mkdirSync(outputDir, { recursive: true });
  mkdirSync(volumesRoot, { recursive: true });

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

  return { dir, repo, outputDir, volumesRoot };
}

function baseInput(fx: Fixture): RunStackCandidateInput {
  return {
    repo: fx.repo,
    product: 'docs-public',
    environment: 'qa',
    version: VERSION,
    basedOn: BASED_ON,
    commit: COMMIT,
    timestamp: TIMESTAMP,
    project: 'sejahome-docs-public',
    id: 'docs-public',
    volumesRoot: fx.volumesRoot,
    bind: '127.0.0.1',
    port: 8123,
    env: 'docs-public/env',
    outputDir: fx.outputDir,
    image: IMAGE,
    registry: REGISTRY,
  };
}

function memoryDeps(
  store: MemoryStore,
  verifyImage: (reference: string) => Promise<VerifiedRegistryImage>,
  write: (text: string) => void,
  bundleUri: RunStackCandidateDeps['bundleUri'] = (reference) => `minio://releases/${reference.key}`,
): RunStackCandidateDeps {
  const adapters: FlowAdapters = {
    openStore: () => store,
    now: () => NOW,
    write,
  };
  return { store, adapters, verifyImage, bundleUri, write };
}

test('prepara, armazena e registra o candidate QA com verificação OCI', async (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const store = new MemoryStore();
  const out = { text: '' };
  const verified: string[] = [];
  const deps = memoryDeps(
    store,
    async (reference) => {
      verified.push(reference);
      return {
        reference,
        repository: 'docs-public',
        digest: IMAGE_DIGEST,
        size: 1,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
      };
    },
    (text) => { out.text += text; },
  );

  const result = await runStackCandidate(baseInput(fx), deps);

  assert.deepEqual(verified, [IMAGE]);
  assert.equal(result.product, 'docs-public');
  assert.equal(result.version, VERSION);
  assert.equal(result.commit, COMMIT);
  assert.equal(result.image, IMAGE);
  assert.equal(result.candidate.image.digest, IMAGE_DIGEST);

  const key = bundleKey('docs-public', result.bundle.digest);
  assert.equal(result.bundle.key, key);
  assert.equal(result.bundle.uri, `minio://releases/${key}`);
  assert.equal(store.map.has(key), true);
  assert.match(result.bundle.digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(result.bundle.size, store.map.get(key)?.data.length);
  assert.equal(result.bundle.kind, 'package');

  assert.match(out.text, /candidate registrado: docs-public 2026\.12\.01-rc01/);
  assert.match(out.text, /minio:\/\/releases\/artifacts\/docs-public\/bundles\/sha256\//);

  const rcKey = `manifests/docs-public/${VERSION}/release.yaml`;
  const rcObject = store.map.get(rcKey);
  assert.notEqual(rcObject, undefined);
  const rcManifest = parseYaml(rcObject?.data.toString('utf8') ?? '') as {
    basedOn?: string;
    builtAt?: string;
    approval?: { status?: string };
  };
  assert.equal(rcManifest.basedOn, BASED_ON);
  assert.equal(rcManifest.builtAt, TIMESTAMP);
  assert.equal(rcManifest.approval?.status, 'pending');

  const events = await new HistoryStore(store, 'docs-public').verify();
  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, 'candidate-published');
  assert.equal(events[0]?.version, VERSION);
  assert.equal(events[0]?.sourceCommit, COMMIT);
  assert.deepEqual(
    events[0]?.artifacts.map((artifact) => artifact.name).sort(),
    ['docs-public.tar', 'registry.sejahome.example/docs-public'],
  );
});

test('falha fechado antes de qualquer efeito para destino fora de qa', async (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const store = new MemoryStore();
  const verified: string[] = [];
  const deps = memoryDeps(
    store,
    async (reference) => {
      verified.push(reference);
      return {
        reference,
        repository: 'docs-public',
        digest: IMAGE_DIGEST,
        size: 1,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
      };
    },
    () => {},
  );

  await assert.rejects(
    runStackCandidate({ ...baseInput(fx), environment: 'prod' }, deps),
    /apenas em qa/,
  );
  assert.deepEqual(verified, []);
  assert.equal(store.map.size, 0);
});

test('recusa imagem sem digest e argumento secreto no argv', async (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const store = new MemoryStore();
  const deps = memoryDeps(
    store,
    async (reference) => ({
      reference,
      repository: 'docs-public',
      digest: IMAGE_DIGEST,
      size: 1,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
    }),
    () => {},
  );

  await assert.rejects(
    runStackCandidate({ ...baseInput(fx), image: 'registry/repo:tag' }, deps),
    /referência imutável/,
  );
  assert.equal(store.map.size, 0);
  // A credencial não é opção: o parser estrito recusa a flag.
  await assert.rejects(main(['--credential', '{}']), /credencial|Unknown option|argumentos inválidos/);
});

test('exige fonte única e objeto estrito de credencial', () => {
  const secret = 'SK-SEGREDO-NAO-VAZAR';
  const valid = JSON.stringify({
    endpoint: 'https://minio.example',
    bucket: 'releases',
    accessKey: 'AK-FIXTURE',
    secretKey: secret,
  });
  const parsed = parseCredential(valid);
  assert.equal(parsed.bucket, 'releases');
  assert.equal(parsed.secretKey, secret);

  assert.throws(
    () => parseCredential(JSON.stringify({
      endpoint: 'https://minio.example',
      bucket: 'releases',
      accessKey: 'AK-FIXTURE',
      secretKey: secret,
      extra: 'campo',
    })),
    (error: unknown) => error instanceof RunStackCandidateError
      && /extra/.test(error.message)
      && !error.message.includes(secret),
  );
  assert.throws(
    () => parseCredential(JSON.stringify({
      endpoint: 'https://minio.example', bucket: 'releases', accessKey: 'AK', secretKey: '',
    })),
    (error: unknown) => error instanceof RunStackCandidateError
      && !error.message.includes(secret),
  );
  assert.throws(
    () => credentialJson({ stdin: true, environment: { SEJAHOME_RELEASES_CREDENTIAL: valid } }),
    /ambígua/,
  );
  assert.throws(
    () => credentialJson({ stdin: false, environment: {} }),
    /credencial ausente/,
  );
  assert.equal(
    credentialJson({ stdin: true, environment: {} }, () => valid),
    valid,
  );
  assert.equal(
    credentialJson({ stdin: false, environment: { SEJAHOME_RELEASES_CREDENTIAL: valid } }),
    valid,
  );
});

test('deriva o commit do git HEAD do checkout', (t) => {
  const dir = mkdtempSync(join(TMP_ROOT, 'run-stack-candidate-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'placeholder'), 'fixture\n');
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, 'add', '.']);
  execFileSync('git', [
    '-C', dir,
    '-c', 'user.name=Teste',
    '-c', 'user.email=teste@example.invalid',
    'commit', '-q', '-m', 'fixture',
  ]);

  assert.match(gitHead(dir), /^[0-9a-f]{40}$/);
  assert.match(
    gitCommitTimestamp(dir, gitHead(dir)),
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
  );
});

test('--help responde sem exigir credencial', async () => {
  const original = process.stdout.write;
  let text = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    text += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    assert.equal(await main(['--help']), 0);
  } finally {
    process.stdout.write = original;
  }
  assert.match(text, /--credential-stdin/);
  assert.match(text, /SEJAHOME_RELEASES_CREDENTIAL/);
});
