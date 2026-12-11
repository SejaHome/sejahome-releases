import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  HistoryStore,
  type ConditionalStore,
  type StoredObject,
} from '../src/history.js';
import { planFromHistory } from '../src/plan-from-history.js';

const PRODUCT = 'docs-public';
const COMMIT = 'a'.repeat(40);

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

test('planFromHistory verifica o histórico e resolve o candidate existente', async () => {
  const store = new HistoryStore(
    new MemoryStore(),
    PRODUCT,
    () => new Date('2026-12-11T12:00:00.000Z'),
  );
  const committed = await store.commit({
    expectedRevision: 0,
    operationId: 'qa:plan',
    kind: 'candidate-published',
    version: '2026.12.01-rc01',
    sourceCommit: COMMIT,
    artifacts: [],
  });

  const result = await planFromHistory(store, {
    product: PRODUCT,
    ref: 'qa',
    commit: COMMIT,
    date: '2026-12-11',
  });

  assert.equal(result.ref, 'qa');
  assert.equal(result.version, '2026.12.01-rc01');
  assert.equal(result.sourceCommit, COMMIT);
  assert.equal(result.replay, true);
  assert.equal(result.candidateDigest, committed.record.digest);
});
