import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parse as parseYaml } from 'yaml';

import type { ConditionalStore, StoredObject } from '../src/history.js';
import { ManifestValidationError, validateManifest } from '../src/manifest.js';
import {
  RcManifestConflictError,
  RcManifestError,
  RcManifestStore,
  rcManifestKey,
  serializeRcManifest,
} from '../src/rc-manifest.js';

type RawManifest = Record<string, unknown>;

const PRODUCT = 'produto-exemplo';
const VERSION = '2026.12.01-rc01';
const KEY = `manifests/${PRODUCT}/${VERSION}/release.yaml`;

function rcManifest(): RawManifest {
  return {
    schema: 1,
    product: PRODUCT,
    version: VERSION,
    state: 'rc',
    basedOn: '2026.11.03',
    publishedAt: '2026-11-25T00:00:00Z',
    builtAt: '2026-11-25T00:00:00Z',
    commit: 'a'.repeat(40),
    artifacts: [
      {
        name: 'app',
        image: 'registry.example.local/produto-exemplo/app',
        file: 'sejahome-produto-exemplo.tar',
        digest: `sha256:${'b'.repeat(64)}`,
      },
    ],
    compatibility: { database: 'additive' },
    migrations: { required: false, summary: 'Sem migration.' },
    rollback: { mode: 'image-compatible', summary: 'Reaplicar o digest anterior.' },
    knownIssues: [],
    audiences: ['customer', 'partner'],
    actionRequired: false,
    publicLinks: [],
    approval: { status: 'pending', approvedBy: '', approvedAt: '' },
  };
}

function approvedRc(): RawManifest {
  const manifest = rcManifest();
  manifest.approval = {
    status: 'approved',
    approvedBy: 'revisor-humano',
    approvedAt: '2026-11-25T01:00:00Z',
  };
  return manifest;
}

class MemoryStore implements ConditionalStore {
  readonly map = new Map<string, Buffer>();
  readonly calls: string[] = [];
  private counter = 0;

  async get(key: string): Promise<StoredObject | null> {
    this.calls.push(`get ${key}`);
    const data = this.map.get(key);
    if (data === undefined) return null;
    return { data: Buffer.from(data), etag: `"${++this.counter}"` };
  }

  async putIfAbsent(key: string, data: Buffer): Promise<StoredObject | 'exists'> {
    this.calls.push(`putIfAbsent ${key}`);
    if (this.map.has(key)) return 'exists';
    this.map.set(key, Buffer.from(data));
    return { data: Buffer.alloc(0), etag: `"${++this.counter}"` };
  }

  async putIfMatch(): Promise<StoredObject | 'conflict'> {
    throw new Error('putIfMatch não deve ser usado pelo manifesto de RC');
  }
}

test('publica RC pendente na chave estrita manifests/<produto>/<versão>/release.yaml', async () => {
  const manifest = rcManifest();
  const transport = new MemoryStore();
  const store = new RcManifestStore(transport);

  const result = await store.store(manifest);

  assert.equal(result.key, KEY);
  assert.equal(result.created, true);
  assert.deepEqual(transport.calls, [`putIfAbsent ${KEY}`]);
  assert.deepEqual(transport.map.get(KEY), result.data);

  const written = parseYaml(result.data.toString('utf8')) as RawManifest;
  assert.equal(written.state, 'rc');
  assert.equal(written.version, VERSION);
  assert.deepEqual(written.approval, manifest.approval);
  assert.equal((written.approval as RawManifest).status, 'pending');
});

test('reentrada com bytes idênticos relê e não sobrescreve', async () => {
  const manifest = rcManifest();
  const transport = new MemoryStore();
  const store = new RcManifestStore(transport);

  const first = await store.store(manifest);
  const before = transport.map.get(KEY);
  const second = await store.store(structuredClone(manifest));

  assert.equal(second.created, false);
  assert.deepEqual(second.data, first.data);
  assert.deepEqual(transport.calls.slice(1), [`putIfAbsent ${KEY}`, `get ${KEY}`]);
  assert.deepEqual(transport.map.get(KEY), before);
  assert.ok(!transport.calls.some((call) => call.startsWith('putIfMatch')));
});

test('conteúdo semanticamente igual mas com bytes diferentes é recusado', async () => {
  const manifest = rcManifest();
  const transport = new MemoryStore();
  const store = new RcManifestStore(transport);

  const canonical = serializeRcManifest(validateManifest(manifest));
  const divergent = Buffer.concat([canonical, Buffer.from('# comentário diferente\n')]);
  transport.map.set(KEY, divergent);

  await assert.rejects(store.store(manifest), (error: unknown) =>
    error instanceof RcManifestConflictError && /idêntico/.test(error.message));

  assert.deepEqual(transport.calls, [`putIfAbsent ${KEY}`, `get ${KEY}`]);
  assert.deepEqual(transport.map.get(KEY), divergent);
});

test('RC pendente não recebe aprovação e o manifesto de entrada não é alterado', async () => {
  const manifest = rcManifest();
  const snapshot = structuredClone(manifest);
  const transport = new MemoryStore();
  const store = new RcManifestStore(transport);

  const result = await store.store(manifest);

  assert.deepEqual(manifest, snapshot);
  const written = parseYaml(result.data.toString('utf8')) as RawManifest;
  assert.deepEqual(written.approval, { status: 'pending', approvedBy: '', approvedAt: '' });
});

test('RC aprovada continua válida e é gravada sem reescrever a aprovação', async () => {
  const manifest = approvedRc();
  const transport = new MemoryStore();
  const store = new RcManifestStore(transport);

  const result = await store.store(manifest);
  const written = parseYaml(result.data.toString('utf8')) as RawManifest;

  assert.equal(result.created, true);
  assert.deepEqual(written.approval, manifest.approval);
});

test('RC sem basedOn falha antes de qualquer escrita', async () => {
  const manifest = rcManifest();
  delete manifest.basedOn;
  const transport = new MemoryStore();
  const store = new RcManifestStore(transport);

  await assert.rejects(store.store(manifest), ManifestValidationError);
  assert.deepEqual(transport.calls, []);
});

test('módulo aceita apenas state=rc', async () => {
  const stable = approvedRc();
  stable.state = 'stable';
  stable.version = '2026.12.01';
  stable.basedOn = VERSION;
  const transport = new MemoryStore();
  const store = new RcManifestStore(transport);

  await assert.rejects(store.store(stable), (error: unknown) =>
    error instanceof RcManifestError && /state deve ser rc/.test(error.message));
  assert.deepEqual(transport.calls, []);
});

test('chave exige versão estrita -rcNN e produto seguro', () => {
  assert.equal(rcManifestKey(PRODUCT, VERSION), KEY);
  assert.throws(() => rcManifestKey('Produto', VERSION), /produto inválido/);
  assert.throws(() => rcManifestKey(PRODUCT, '2026.12.01~rc1'), /YYYY\.MM\.DD-rcNN/);
  assert.throws(() => rcManifestKey(PRODUCT, '2026.12.01'), /YYYY\.MM\.DD-rcNN/);
  assert.throws(() => rcManifestKey(PRODUCT, '2026.13.01-rc01'), /versão inválida/);
  assert.throws(() => rcManifestKey('../fora', VERSION), /produto inválido/);
});
