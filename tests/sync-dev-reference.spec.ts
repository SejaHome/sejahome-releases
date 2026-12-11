import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { syncDevReference } from '../cli/sync-dev-reference.js';
import {
  HistoryStore,
  type ConditionalStore,
  type HistoryArtifact,
  type HistoryKind,
  type StoredObject,
} from '../src/history.js';
import {
  isDevVersion,
  readInstalledVersion,
  writeInstalledVersion,
  type InstalledVersion,
} from '../src/installed-version.js';

const PRODUCT = 'app';
const LOCAL_COMMIT = 'a'.repeat(40);
const CANDIDATE_COMMIT = 'b'.repeat(40);
const LOCAL_DIGEST = `sha256:${'1'.repeat(64)}`;
const CANDIDATE_DIGEST = `sha256:${'2'.repeat(64)}`;
const INSTALLED_AT = '2026-12-10T10:00:00Z';
const DEV_VERSION = '2026.12.11+dev';
const CANDIDATE_VERSION = '2026.12.10-rc08';
const NOW = new Date('2026-12-10T12:00:00.000Z');
const TEMP_ROOT = '/tmp/opencode';

const cleanups: string[] = [];
test.after(() => {
  for (const dir of cleanups) rmSync(dir, { recursive: true, force: true });
});

class MemoryStore implements ConditionalStore {
  private readonly map = new Map<string, StoredObject>();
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

/** Transporte indisponível: qualquer leitura ou escrita falha, sem tocar disco. */
class FailingStore implements ConditionalStore {
  async get(_key: string): Promise<StoredObject | null> {
    throw new Error('sem rota para o MinIO');
  }

  async putIfAbsent(_key: string, _data: Buffer): Promise<StoredObject | 'exists'> {
    throw new Error('sem rota para o MinIO');
  }

  async putIfMatch(
    _key: string,
    _data: Buffer,
    _etag: string,
  ): Promise<StoredObject | 'conflict'> {
    throw new Error('sem rota para o MinIO');
  }
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(TEMP_ROOT, `${prefix}-`));
  cleanups.push(dir);
  return dir;
}

function makeRepo(product = PRODUCT): string {
  const dir = tempDir('sync-dev-reference-repo');
  writeFileSync(
    join(dir, 'AGENTS.md'),
    `# Identidade\n\n- Repositório: ${product}\n- Categoria: tool\n`,
  );
  return dir;
}

type EventSeed = {
  readonly kind: HistoryKind;
  readonly version: string;
  readonly commit: string;
  readonly artifacts: readonly HistoryArtifact[];
};

function artifacts(digest: string): HistoryArtifact[] {
  return [
    { kind: 'package', name: 'app.tar', uri: 'minio://releases/app/app.tar', digest },
    { kind: 'oci', name: 'app-image', digest },
  ];
}

async function seededStore(events: readonly EventSeed[]): Promise<MemoryStore> {
  const store = new MemoryStore();
  const history = new HistoryStore(store, PRODUCT, () => NOW);
  let revision = 0;
  for (const [index, event] of events.entries()) {
    const result = await history.commit({
      expectedRevision: revision,
      operationId: `op-${index + 1}`,
      kind: event.kind,
      version: event.version,
      sourceCommit: event.commit,
      artifacts: event.artifacts,
    });
    revision = result.head.revision;
  }
  return store;
}

const CANDIDATE_EVENT: EventSeed = {
  kind: 'candidate-published',
  version: CANDIDATE_VERSION,
  commit: CANDIDATE_COMMIT,
  artifacts: artifacts(CANDIDATE_DIGEST),
};

function devIdentity(): InstalledVersion {
  return {
    schema: 1,
    environment: 'dev',
    version: DEV_VERSION,
    commit: LOCAL_COMMIT,
    artifacts: [{ name: 'bundle', digest: LOCAL_DIGEST }],
    installedAt: INSTALLED_AT,
    devReference: null,
  };
}

function makeDestination(): { repo: string; config: string; file: string } {
  const repo = makeRepo();
  const config = join(tempDir('sync-dev-reference-data'), 'config');
  mkdirSync(config);
  const file = join(config, 'version.json');
  writeInstalledVersion(file, devIdentity());
  return { repo, config, file };
}

test('aplica a última publicação oficial e grava somente devReference', async () => {
  const store = await seededStore([CANDIDATE_EVENT]);
  const { repo, config, file } = makeDestination();

  const report = await syncDevReference({ repo, config, store });

  assert.equal(report.product, PRODUCT);
  assert.equal(report.status, 'updated');
  assert.equal(report.version, CANDIDATE_VERSION);
  assert.equal(report.commit, CANDIDATE_COMMIT);
  assert.equal(report.reason, undefined);

  const value = readInstalledVersion(file);
  assert.equal(value.devReference?.version, CANDIDATE_VERSION);
  assert.equal(value.devReference?.commit, CANDIDATE_COMMIT);
  assert.deepEqual(value.devReference?.artifacts, [
    { name: 'app-image', digest: CANDIDATE_DIGEST },
    { name: 'app.tar', digest: CANDIDATE_DIGEST },
  ]);
});

test('repetição é idempotente: fica unchanged e não reescreve o arquivo', async () => {
  const store = await seededStore([CANDIDATE_EVENT]);
  const { repo, config, file } = makeDestination();

  const first = await syncDevReference({ repo, config, store });
  assert.equal(first.status, 'updated');
  const before = readFileSync(file, 'utf8');
  const inode = statSync(file).ino;

  const second = await syncDevReference({ repo, config, store });
  assert.equal(second.status, 'unchanged');
  assert.equal(second.version, CANDIDATE_VERSION);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(statSync(file).ino, inode, 'metadado não foi reescrito');
});

test('falha de transporte mantém version.json intacto e retorna pendência', async () => {
  const { repo, config, file } = makeDestination();
  const before = readFileSync(file, 'utf8');

  const report = await syncDevReference({ repo, config, store: new FailingStore() });

  assert.equal(report.product, PRODUCT);
  assert.equal(report.status, 'pending');
  assert.equal(report.reason, 'history-unavailable');
  assert.equal(report.version, null);
  assert.equal(report.commit, null);
  assert.equal(readFileSync(file, 'utf8'), before, 'version.json não foi alterado');
  assert.equal(readInstalledVersion(file).devReference, null);
});

test('preserva CalVer+dev, commit, artefatos e instalação ao atualizar', async () => {
  const store = await seededStore([CANDIDATE_EVENT]);
  const { repo, config, file } = makeDestination();
  const original = readInstalledVersion(file);

  const report = await syncDevReference({ repo, config, store });
  assert.equal(report.status, 'updated');

  const updated = readInstalledVersion(file);
  assert.equal(updated.version, DEV_VERSION);
  assert.match(updated.version ?? '', /^\d{4}\.\d{2}\.\d{2}\+dev$/);
  assert.ok(updated.version !== null && isDevVersion(updated.version));
  assert.equal(updated.commit, LOCAL_COMMIT);
  assert.deepEqual(updated.artifacts, original.artifacts);
  assert.equal(updated.installedAt, INSTALLED_AT);
  assert.equal(updated.environment, 'dev');
  assert.equal(updated.schema, 1);
  assert.notDeepEqual(updated.devReference, original.devReference);
});
