import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  DevReferenceSyncError,
  createHistoryDevSource,
  fileDevMetadata,
  synchronizeDevReferences,
  type DestinationLock,
  type DestinationLockHandle,
  type DevHistoryReference,
  type DevHistorySource,
  type DevMetadataAccess,
} from '../src/dev-reference-sync.js';
import {
  HistoryStore,
  type ConditionalStore,
  type HistoryArtifact,
  type HistoryKind,
  type StoredObject,
} from '../src/history.js';
import {
  formatInstalledLabel,
  readInstalledVersion,
  writeInstalledVersion,
  type DevReference,
  type InstalledVersion,
} from '../src/installed-version.js';

const PRODUCT = 'app';
const LOCAL_COMMIT = 'a'.repeat(40);
const CANDIDATE_COMMIT = 'b'.repeat(40);
const FINAL_COMMIT = 'c'.repeat(40);
const LOCAL_DIGEST = `sha256:${'1'.repeat(64)}`;
const CANDIDATE_DIGEST = `sha256:${'2'.repeat(64)}`;
const FINAL_DIGEST = `sha256:${'3'.repeat(64)}`;
const INSTALLED_AT = '2026-12-10T10:00:00Z';
const NOW = new Date('2026-12-10T12:00:00.000Z');

const cleanups: string[] = [];
test.after(() => {
  for (const dir of cleanups) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dev-reference-sync-'));
  cleanups.push(dir);
  return dir;
}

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

async function seededHistory(seeds: readonly EventSeed[]): Promise<HistoryStore> {
  const history = new HistoryStore(new MemoryStore(), PRODUCT, () => NOW);
  let revision = 0;
  for (const [index, seed] of seeds.entries()) {
    const result = await history.commit({
      expectedRevision: revision,
      operationId: `op-${index + 1}`,
      kind: seed.kind,
      version: seed.version,
      sourceCommit: seed.commit,
      artifacts: seed.artifacts,
    });
    revision = result.head.revision;
  }
  return history;
}

const CANDIDATE_EVENT: EventSeed = {
  kind: 'candidate-published',
  version: '2026.12.10-rc08',
  commit: CANDIDATE_COMMIT,
  artifacts: artifacts(CANDIDATE_DIGEST),
};

const FINAL_EVENT: EventSeed = {
  kind: 'final-published',
  version: '2026.12.10',
  commit: FINAL_COMMIT,
  artifacts: artifacts(FINAL_DIGEST),
};

function dev(overrides: Partial<InstalledVersion> = {}): InstalledVersion {
  return {
    schema: 1,
    environment: 'dev',
    version: '2026.12.10+dev',
    commit: LOCAL_COMMIT,
    artifacts: [{ name: 'bundle', digest: LOCAL_DIGEST }],
    installedAt: INSTALLED_AT,
    devReference: null,
    ...overrides,
  };
}

function qa(overrides: Partial<InstalledVersion> = {}): InstalledVersion {
  return {
    schema: 1,
    environment: 'qa',
    version: '2026.12.10-rc08',
    commit: LOCAL_COMMIT,
    artifacts: [{ name: 'bundle', digest: LOCAL_DIGEST }],
    installedAt: INSTALLED_AT,
    ...overrides,
  };
}

class MemoryMetadata implements DevMetadataAccess {
  readonly writes: DevReference[] = [];
  failRead = false;

  constructor(public value: InstalledVersion | null) {}

  read(): InstalledVersion | null {
    if (this.failRead) throw new Error('worker fora do ar');
    return this.value;
  }

  write(reference: DevReference): void {
    if (this.value === null) throw new Error('metadata ausente');
    this.value = { ...this.value, devReference: reference };
    this.writes.push(reference);
  }
}

class MockLock implements DestinationLock {
  busy = false;
  failAcquire = false;
  failRelease = false;
  acquires = 0;
  releases = 0;

  async acquire(): Promise<DestinationLockHandle | null> {
    this.acquires += 1;
    if (this.failAcquire) throw new Error('destino indisponível');
    if (this.busy) return null;
    return {
      release: async () => {
        if (this.failRelease) throw new Error('falha ao liberar');
        this.releases += 1;
      },
    };
  }
}

function worker(id: string, metadata: DevMetadataAccess, lock: DestinationLock = new MockLock()) {
  return { id, metadata, lock };
}

class ConcurrencyCounter {
  active = 0;
  maximum = 0;
}

class TrackingLock implements DestinationLock {
  acquires = 0;
  releases = 0;

  constructor(private readonly counter: ConcurrencyCounter) {}

  async acquire(): Promise<DestinationLockHandle | null> {
    this.acquires += 1;
    this.counter.active += 1;
    this.counter.maximum = Math.max(this.counter.maximum, this.counter.active);
    return {
      release: async () => {
        this.counter.active -= 1;
        this.releases += 1;
      },
    };
  }
}

/** Lock que segura a aquisição até `open()`, simulando espera por outro dono. */
class GatedLock implements DestinationLock {
  acquires = 0;
  releases = 0;
  private readonly gate: Promise<void>;
  private openGate!: () => void;
  readonly entered: Promise<void>;
  private markEntered!: () => void;

  constructor() {
    this.gate = new Promise<void>((resolve) => {
      this.openGate = resolve;
    });
    this.entered = new Promise<void>((resolve) => {
      this.markEntered = resolve;
    });
  }

  async acquire(): Promise<DestinationLockHandle | null> {
    this.acquires += 1;
    this.markEntered();
    await this.gate;
    return {
      release: async () => {
        this.releases += 1;
      },
    };
  }

  open(): void {
    this.openGate();
  }
}

/** Histórico controlável: permite trocar a publicação entre chamadas. */
class MutableHistory implements DevHistorySource {
  readonly product = PRODUCT;
  current: DevHistoryReference | null = null;
  calls = 0;
  failAfter = Number.POSITIVE_INFINITY;

  async latestReference(): Promise<DevHistoryReference | null> {
    this.calls += 1;
    if (this.calls > this.failAfter) throw new Error('histórico indisponível');
    return this.current;
  }
}

const CANDIDATE_REFERENCE: DevHistoryReference = {
  product: PRODUCT,
  kind: 'candidate-published',
  revision: 1,
  record: `sha256:${'4'.repeat(64)}`,
  version: '2026.12.10-rc08',
  commit: CANDIDATE_COMMIT,
  artifacts: [{ name: 'app.tar', digest: CANDIDATE_DIGEST }],
};

const FINAL_REFERENCE: DevHistoryReference = {
  product: PRODUCT,
  kind: 'final-published',
  revision: 2,
  record: `sha256:${'5'.repeat(64)}`,
  version: '2026.12.10',
  commit: FINAL_COMMIT,
  artifacts: [{ name: 'app.tar', digest: FINAL_DIGEST }],
};

test('após candidate grava a referência no worker e repetição fica inalterada', async () => {
  const history = await seededHistory([CANDIDATE_EVENT]);
  const source = createHistoryDevSource(history);
  const metadata = new MemoryMetadata(dev());
  const lock = new MockLock();

  const report = await synchronizeDevReferences({
    product: PRODUCT,
    history: source,
    workers: [worker('worker-a', metadata, lock)],
  });

  assert.equal(report.target?.kind, 'candidate-published');
  assert.equal(report.target?.version, '2026.12.10-rc08');
  assert.equal(report.target?.commit, CANDIDATE_COMMIT);
  assert.equal(report.target?.revision, 1);
  assert.deepEqual(report.pending, []);
  assert.equal(report.outcomes[0]?.status, 'updated');
  assert.equal(lock.acquires, 1);
  assert.equal(lock.releases, 1);
  assert.equal(metadata.writes.length, 1);

  const value = metadata.value;
  assert.ok(value !== null);
  assert.equal(value.commit, LOCAL_COMMIT);
  assert.equal(value.version, '2026.12.10+dev');
  assert.deepEqual(value.artifacts, [{ name: 'bundle', digest: LOCAL_DIGEST }]);
  assert.equal(value.devReference?.version, '2026.12.10-rc08');
  assert.equal(value.devReference?.commit, CANDIDATE_COMMIT);
  assert.equal(formatInstalledLabel(value, 'APP'), 'APP-DEV 2026.12.10+dev');

  const again = await synchronizeDevReferences({
    product: PRODUCT,
    history: source,
    workers: [worker('worker-a', metadata, lock)],
  });
  assert.equal(again.outcomes[0]?.status, 'unchanged');
  assert.equal(metadata.writes.length, 1);
  assert.equal(lock.acquires, 2);
  assert.equal(lock.releases, 2);
});

test('usa um lock por destino e nunca mantém dois locks ao mesmo tempo', async () => {
  const history = await seededHistory([CANDIDATE_EVENT]);
  const source = createHistoryDevSource(history);
  const counter = new ConcurrencyCounter();
  const first = new TrackingLock(counter);
  const second = new TrackingLock(counter);
  const firstMetadata = new MemoryMetadata(dev());
  const secondMetadata = new MemoryMetadata(dev());

  const report = await synchronizeDevReferences({
    product: PRODUCT,
    history: source,
    workers: [
      worker('worker-a', firstMetadata, first),
      worker('worker-b', secondMetadata, second),
    ],
  });

  assert.deepEqual(report.pending, []);
  assert.equal(report.outcomes[0]?.status, 'updated');
  assert.equal(report.outcomes[1]?.status, 'updated');
  assert.equal(first.acquires, 1);
  assert.equal(second.acquires, 1);
  assert.equal(first.releases, 1);
  assert.equal(second.releases, 1);
  assert.equal(counter.maximum, 1, 'locks de destinos diferentes não são mantidos em paralelo');
});

test('final posterior e evento failed não apagam a última publicação; reentrada recupera', async () => {
  const history = await seededHistory([
    CANDIDATE_EVENT,
    FINAL_EVENT,
    {
      kind: 'failed',
      version: '2026.12.10',
      commit: FINAL_COMMIT,
      artifacts: artifacts(FINAL_DIGEST),
    },
  ]);
  const source = createHistoryDevSource(history);
  const stale: DevReference = {
    version: '2026.12.09-rc07',
    commit: CANDIDATE_COMMIT,
    artifacts: [{ name: 'app.tar', digest: CANDIDATE_DIGEST }],
  };
  const metadata = new MemoryMetadata(dev({ devReference: stale }));
  const lock = new MockLock();

  lock.busy = true;
  const busy = await synchronizeDevReferences({
    product: PRODUCT,
    history: source,
    workers: [worker('worker-a', metadata, lock)],
  });
  assert.equal(busy.target?.version, '2026.12.10');
  assert.equal(busy.outcomes[0]?.status, 'pending');
  assert.equal(busy.outcomes[0]?.reason, 'lock-busy');
  assert.deepEqual(busy.pending, ['worker-a']);
  assert.equal(metadata.writes.length, 0);

  lock.busy = false;
  metadata.failRead = true;
  const unavailable = await synchronizeDevReferences({
    product: PRODUCT,
    history: source,
    workers: [worker('worker-a', metadata, lock)],
  });
  assert.equal(unavailable.outcomes[0]?.reason, 'worker-unavailable');
  assert.equal(metadata.writes.length, 0);

  metadata.failRead = false;
  const recovered = await synchronizeDevReferences({
    product: PRODUCT,
    history: source,
    workers: [worker('worker-a', metadata, lock)],
  });
  assert.equal(recovered.outcomes[0]?.status, 'updated');
  assert.equal(metadata.value?.devReference?.version, '2026.12.10');
  assert.equal(metadata.value?.devReference?.commit, FINAL_COMMIT);
  assert.deepEqual(metadata.value?.devReference?.artifacts, [
    { name: 'app-image', digest: FINAL_DIGEST },
    { name: 'app.tar', digest: FINAL_DIGEST },
  ]);
  assert.equal(metadata.value?.commit, LOCAL_COMMIT);
  assert.equal(metadata.writes.length, 1);
  assert.equal(lock.acquires, 3, 'uma única tentativa por chamada, sem polling');
  assert.equal(lock.releases, 2);
});

test('worker sem metadado ou em ambiente não DEV é pendência sem gravação', async () => {
  const history = await seededHistory([CANDIDATE_EVENT]);
  const absent = new MemoryMetadata(null);
  const nonDev = new MemoryMetadata(qa());
  const absentLock = new MockLock();
  const nonDevLock = new MockLock();

  const report = await synchronizeDevReferences({
    product: PRODUCT,
    history: createHistoryDevSource(history),
    workers: [
      worker('ausente', absent, absentLock),
      worker('qa', nonDev, nonDevLock),
    ],
  });

  assert.deepEqual(report.pending, ['ausente', 'qa']);
  assert.equal(report.outcomes[0]?.reason, 'metadata-absent');
  assert.equal(report.outcomes[1]?.reason, 'not-dev');
  assert.equal(absent.writes.length, 0);
  assert.equal(nonDev.writes.length, 0);
  assert.equal(absentLock.releases, 1);
  assert.equal(nonDevLock.releases, 1);
  assert.equal(nonDev.value?.environment, 'qa');
  assert.equal(nonDev.value?.devReference, undefined);
});

test('falha ao liberar o lock é reportada e a próxima chamada reconcilia', async () => {
  const history = await seededHistory([CANDIDATE_EVENT]);
  const metadata = new MemoryMetadata(dev());
  const lock = new MockLock();
  lock.failRelease = true;

  const failed = await synchronizeDevReferences({
    product: PRODUCT,
    history: createHistoryDevSource(history),
    workers: [worker('worker-a', metadata, lock)],
  });
  assert.equal(failed.outcomes[0]?.status, 'pending');
  assert.equal(failed.outcomes[0]?.reason, 'release-failed');
  assert.equal(metadata.writes.length, 1, 'a referência já havia sido gravada');

  lock.failRelease = false;
  const recovered = await synchronizeDevReferences({
    product: PRODUCT,
    history: createHistoryDevSource(history),
    workers: [worker('worker-a', metadata, lock)],
  });
  assert.equal(recovered.outcomes[0]?.status, 'unchanged');
  assert.equal(metadata.writes.length, 1);
});

test('sem publicação oficial não adquire lock nem grava', async () => {
  const history = await seededHistory([
    {
      kind: 'reserve',
      version: '2026.12.10-rc08',
      commit: CANDIDATE_COMMIT,
      artifacts: artifacts(CANDIDATE_DIGEST),
    },
  ]);
  const metadata = new MemoryMetadata(dev());
  const lock = new MockLock();

  const report = await synchronizeDevReferences({
    product: PRODUCT,
    history: createHistoryDevSource(history),
    workers: [worker('worker-a', metadata, lock)],
  });

  assert.equal(report.target, null);
  assert.equal(report.outcomes[0]?.status, 'skipped');
  assert.equal(report.outcomes[0]?.reason, 'no-official');
  assert.deepEqual(report.pending, []);
  assert.equal(lock.acquires, 0);
  assert.equal(metadata.writes.length, 0);
});

test('adaptador de arquivo usa installed-version e preserva identidade; QA é recusado', async () => {
  const dir = tempDir();
  const file = join(dir, 'data', 'app', 'config', 'version.json');
  writeInstalledVersion(file, dev({ devReference: null }));

  const history = await seededHistory([CANDIDATE_EVENT]);
  const lock = new MockLock();
  const report = await synchronizeDevReferences({
    product: PRODUCT,
    history: createHistoryDevSource(history),
    workers: [{ id: 'worker-a', lock, metadata: fileDevMetadata(file) }],
  });
  assert.equal(report.outcomes[0]?.status, 'updated');

  const reread = readInstalledVersion(file);
  assert.equal(reread.environment, 'dev');
  assert.equal(reread.version, '2026.12.10+dev');
  assert.equal(reread.commit, LOCAL_COMMIT);
  assert.deepEqual(reread.artifacts, [{ name: 'bundle', digest: LOCAL_DIGEST }]);
  assert.equal(reread.installedAt, INSTALLED_AT);
  assert.equal(reread.devReference?.version, '2026.12.10-rc08');
  assert.equal(reread.devReference?.commit, CANDIDATE_COMMIT);
  assert.equal(formatInstalledLabel(reread, 'APP'), 'APP-DEV 2026.12.10+dev');

  writeInstalledVersion(file, qa());
  const before = readFileSync(file, 'utf8');
  const rejected = await synchronizeDevReferences({
    product: PRODUCT,
    history: createHistoryDevSource(history),
    workers: [{ id: 'worker-a', lock, metadata: fileDevMetadata(file) }],
  });
  assert.equal(rejected.outcomes[0]?.reason, 'not-dev');
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('origem do histórico é injetada e divergência de produto/worker é recusada', async () => {
  const empty: DevHistorySource = {
    product: PRODUCT,
    latestReference: async () => null,
  };
  const metadata = new MemoryMetadata(dev());
  await assert.rejects(
    synchronizeDevReferences({
      product: 'other',
      history: empty,
      workers: [],
    }),
    DevReferenceSyncError,
  );
  await assert.rejects(
    synchronizeDevReferences({
      product: PRODUCT,
      history: empty,
      workers: [worker('worker-a', metadata), worker('worker-a', metadata)],
    }),
    /worker duplicado/,
  );

  const source: DevHistorySource = {
    product: PRODUCT,
    latestReference: async () => ({
      product: PRODUCT,
      kind: 'candidate-published',
      revision: 1,
      record: `sha256:${'f'.repeat(64)}`,
      version: '2026.12.10-rc08',
      commit: CANDIDATE_COMMIT,
      artifacts: [{ name: 'app.tar', digest: CANDIDATE_DIGEST }],
    }),
  };
  const report = await synchronizeDevReferences({
    product: PRODUCT,
    history: source,
    workers: [worker('worker-a', metadata)],
  });
  assert.equal(report.outcomes[0]?.status, 'updated');
});

test('chamada que espera o lock relê o histórico e não sobrescreve referência mais nova', async () => {
  const source = new MutableHistory();
  source.current = CANDIDATE_REFERENCE;
  const metadata = new MemoryMetadata(dev());
  const blocked = new GatedLock();

  // Chamada antiga: lê a publicação candidate e fica esperando o lock.
  const older = synchronizeDevReferences({
    product: PRODUCT,
    history: source,
    workers: [worker('worker-a', metadata, blocked)],
  });
  await blocked.entered;

  // Enquanto a antiga espera, uma publicação final é reconciliada por outra chamada.
  source.current = FINAL_REFERENCE;
  const newer = await synchronizeDevReferences({
    product: PRODUCT,
    history: source,
    workers: [worker('worker-a', metadata, new MockLock())],
  });
  assert.equal(newer.outcomes[0]?.status, 'updated');
  assert.equal(metadata.value?.devReference?.version, '2026.12.10');
  assert.equal(metadata.writes.length, 1);

  blocked.open();
  const stale = await older;
  assert.equal(stale.outcomes[0]?.status, 'unchanged', 'relê o histórico sob o lock');
  assert.equal(stale.target?.version, '2026.12.10', 'relatório reflete a publicação relida');
  assert.equal(metadata.writes.length, 1, 'não regrava a referência antiga');
  assert.equal(metadata.value?.devReference?.version, '2026.12.10');
  assert.equal(metadata.value?.devReference?.commit, FINAL_COMMIT);
  assert.equal(blocked.acquires, 1);
  assert.equal(blocked.releases, 1);
});

test('falha na releitura sob o lock reporta pendência e libera o destino', async () => {
  const source = new MutableHistory();
  source.current = CANDIDATE_REFERENCE;
  source.failAfter = 1; // leitura inicial (pré-lock) funciona; a releitura falha
  const metadata = new MemoryMetadata(dev());
  const lock = new MockLock();

  const report = await synchronizeDevReferences({
    product: PRODUCT,
    history: source,
    workers: [worker('worker-a', metadata, lock)],
  });
  assert.equal(report.outcomes[0]?.status, 'pending');
  assert.equal(report.outcomes[0]?.reason, 'worker-unavailable');
  assert.match(report.outcomes[0]?.detail ?? '', /releitura do histórico/);
  assert.deepEqual(report.pending, ['worker-a']);
  assert.equal(lock.acquires, 1);
  assert.equal(lock.releases, 1);
  assert.equal(metadata.writes.length, 0);
  assert.equal(metadata.value?.devReference, null);
});

test('releitura sem publicação oficial sob o lock não grava e libera', async () => {
  const source = new MutableHistory();
  source.current = CANDIDATE_REFERENCE;
  const metadata = new MemoryMetadata(dev());
  const gated = new GatedLock();

  const running = synchronizeDevReferences({
    product: PRODUCT,
    history: source,
    workers: [worker('worker-a', metadata, gated)],
  });
  await gated.entered;

  source.current = null;
  gated.open();
  const report = await running;
  assert.equal(report.outcomes[0]?.status, 'skipped');
  assert.equal(report.outcomes[0]?.reason, 'no-official');
  assert.deepEqual(report.pending, []);
  assert.equal(report.target?.version, '2026.12.10-rc08', 'mantém a leitura inicial no relatório');
  assert.equal(metadata.writes.length, 0);
  assert.equal(metadata.value?.devReference, null);
  assert.equal(gated.acquires, 1);
  assert.equal(gated.releases, 1);
});
