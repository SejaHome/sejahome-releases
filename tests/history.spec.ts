import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  HistoryConflictError,
  HistoryIntegrityError,
  HistoryStore,
  headKey,
  recordKey,
  sameArtifacts,
  type CommitInput,
  type ConditionalStore,
  type HistoryArtifact,
  type StoredObject,
} from '../src/history.js';

const COMMIT = 'b'.repeat(40);
const ARTIFACTS: HistoryArtifact[] = [
  { kind: 'package', name: 'app.tar', uri: 'minio://releases/app/1.0.0/app.tar', digest: `sha256:${'a'.repeat(64)}` },
  { kind: 'oci', name: 'app', digest: `sha256:${'c'.repeat(64)}` },
];

function input(operationId: string, overrides: Partial<CommitInput> = {}): CommitInput {
  return {
    expectedRevision: 0,
    operationId,
    kind: 'reserve',
    version: '2026.12.01-rc01',
    sourceCommit: COMMIT,
    artifacts: ARTIFACTS,
    ...overrides,
  };
}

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
    const stored = { data: Buffer.from(data), etag: `"${++this.counter}"` };
    this.map.set(key, stored);
    return stored;
  }
}

class FailHeadOnce implements ConditionalStore {
  failed = false;
  constructor(private readonly inner: MemoryStore) {}
  get(key: string) { return this.inner.get(key); }
  putIfAbsent(key: string, data: Buffer) {
    if (!this.failed && key.endsWith('/head.json')) {
      this.failed = true;
      return Promise.resolve('exists' as const);
    }
    return this.inner.putIfAbsent(key, data);
  }
  putIfMatch(key: string, data: Buffer, etag: string) {
    return this.inner.putIfMatch(key, data, etag);
  }
}

test('primeira e segunda revisões mantêm cadeia e anterior', async () => {
  const store = new MemoryStore();
  const history = new HistoryStore(store, 'app', () => new Date('2026-12-01T12:00:00.000Z'));
  const first = await history.commit(input('op-1'));
  assert.equal(first.created, true);
  assert.equal(first.head.revision, 1);
  assert.equal(first.record.event.previous, null);
  const second = await history.commit(input('op-2', { expectedRevision: 1, kind: 'candidate-published' }));
  assert.equal(second.head.revision, 2);
  assert.equal(second.record.event.previous, first.record.digest);
  const events = await history.verify();
  assert.deepEqual(events.map((event) => event.revision), [1, 2]);
  assert.deepEqual(await history.findOperation('op-2'), second.record.event);
});

test('repetição da mesma operação é idempotente e não cria revisão nova', async () => {
  const store = new MemoryStore();
  const history = new HistoryStore(store, 'app');
  const first = await history.commit(input('op-1'));
  const again = await history.commit(input('op-1'));
  assert.equal(again.created, false);
  assert.equal(again.record.digest, first.record.digest);
  assert.equal(again.head.revision, 1);
  assert.equal((await history.verify()).length, 1);
});

test('revisão esperada obsoleta conflita com o head atual', async () => {
  const store = new MemoryStore();
  const history = new HistoryStore(store, 'app');
  await history.commit(input('op-1'));
  await assert.rejects(history.commit(input('op-2', { expectedRevision: 0 })),
    (error: unknown) => error instanceof HistoryConflictError
      && error.current?.revision === 1);
});

test('dois committers na mesma revisão produzem um único vencedor', async () => {
  const store = new MemoryStore();
  const first = new HistoryStore(store, 'app');
  const second = new HistoryStore(store, 'app');
  const results = await Promise.allSettled([
    first.commit(input('op-a')),
    second.commit(input('op-b')),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  assert.equal((await first.verify()).length, 1);
});

test('falha entre registro e cursor é recuperável sem anunciar publicação', async () => {
  const memory = new MemoryStore();
  const failing = new FailHeadOnce(memory);
  const history = new HistoryStore(failing, 'app');
  await assert.rejects(history.commit(input('op-1')), HistoryConflictError);
  assert.equal(await history.readHead(), null);
  const events = await history.verify();
  assert.equal(events.length, 0);
  const retry = await history.commit(input('op-1'));
  assert.equal(retry.created, true);
  assert.equal(retry.head.revision, 1);
});

test('registro adulterado é recusado na leitura e na verificação', async () => {
  const store = new MemoryStore();
  const history = new HistoryStore(store, 'app');
  const result = await history.commit(input('op-1'));
  const key = recordKey('app', result.record.digest);
  const stored = store.map.get(key);
  assert.ok(stored);
  store.map.set(key, { ...stored, data: Buffer.from('{"schema":1}\n') });
  await assert.rejects(history.readRecord(result.record.digest), HistoryIntegrityError);
  await assert.rejects(history.verify(), HistoryIntegrityError);
});

test('valida produto, digest e artefatos duplicados', async () => {
  assert.throws(() => headKey('../fora'), /produto inválido/);
  assert.throws(() => recordKey('app', 'sha256:abc'), /digest inválido/);
  const history = new HistoryStore(new MemoryStore(), 'app');
  await assert.rejects(history.commit(input('op-1', {
    artifacts: [ARTIFACTS[0]!, ARTIFACTS[0]!],
  })), /artefato duplicado/);
});

test('comparação de artefatos ignora a ordem de entrada', () => {
  assert.equal(sameArtifacts(ARTIFACTS, [...ARTIFACTS].reverse()), true);
  assert.equal(sameArtifacts(ARTIFACTS, ARTIFACTS.slice(1)), false);
});
