import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { main as receiveOfficialReference } from '../cli/receive-official-reference.js';
import type { OfficialReferencePayload } from '../src/dev-reference-receiver.js';
import {
  HistoryStore,
  digestOf,
  type ConditionalStore,
  type HistoryArtifact,
  type HistoryKind,
  type StoredObject,
} from '../src/history.js';
import {
  readInstalledVersion,
  writeInstalledVersion,
  type InstalledVersion,
} from '../src/installed-version.js';
import { latestOfficialReferencePayload } from '../src/official-reference-payload.js';

const PRODUCT = 'app';
const CANDIDATE_COMMIT = 'b'.repeat(40);
const FINAL_COMMIT = 'c'.repeat(40);
const CANDIDATE_DIGEST = `sha256:${'2'.repeat(64)}`;
const FINAL_DIGEST = `sha256:${'3'.repeat(64)}`;
const LOCAL_COMMIT = 'a'.repeat(40);
const LOCAL_DIGEST = `sha256:${'1'.repeat(64)}`;
const INSTALLED_AT = '2026-12-10T10:00:00Z';
const NOW = new Date('2026-12-10T12:00:00.000Z');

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

/** Armazenamento que sempre falha na leitura, para provar propagação do erro. */
class FailingStore implements ConditionalStore {
  constructor(private readonly error: Error) {}

  async get(_key: string): Promise<StoredObject | null> {
    throw this.error;
  }

  async putIfAbsent(_key: string, _data: Buffer): Promise<StoredObject | 'exists'> {
    throw this.error;
  }

  async putIfMatch(_key: string, _data: Buffer, _etag: string): Promise<StoredObject | 'conflict'> {
    throw this.error;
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

function devMetadata(): InstalledVersion {
  return {
    schema: 1,
    environment: 'dev',
    version: '2026.12.11+dev',
    commit: LOCAL_COMMIT,
    artifacts: [{ name: 'bundle', digest: LOCAL_DIGEST }],
    installedAt: INSTALLED_AT,
    devReference: null,
  };
}

test('gera payload da última publicação oficial a partir da cadeia verificada', async () => {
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

  const payload = await latestOfficialReferencePayload(history);
  assert.ok(payload !== null);

  const events = await history.verify();
  const final = events.find((event) => event.kind === 'final-published');
  assert.ok(final);

  const parsed = JSON.parse(payload) as OfficialReferencePayload;
  assert.deepEqual(parsed, {
    product: PRODUCT,
    kind: 'final-published',
    revision: final.revision,
    record: digestOf(final),
    version: final.version,
    commit: final.sourceCommit,
    artifacts: final.artifacts.map(({ name, digest }) => ({ name, digest })),
  });
  assert.deepEqual(Object.keys(parsed).sort(), [
    'artifacts',
    'commit',
    'kind',
    'product',
    'record',
    'revision',
    'version',
  ]);
  for (const artifact of parsed.artifacts) {
    assert.deepEqual(Object.keys(artifact).sort(), ['digest', 'name']);
  }
  assert.equal(payload.includes('minio://'), false, 'payload não expõe URI interna');
  assert.equal(payload.includes('operationId'), false, 'payload não expõe campos do evento');
  assert.equal(payload.includes('\n'), false, 'payload é uma única linha JSON');
});

test('histórico sem publicação oficial devolve null', async () => {
  const history = await seededHistory([
    {
      kind: 'reserve',
      version: '2026.12.10-rc08',
      commit: CANDIDATE_COMMIT,
      artifacts: artifacts(CANDIDATE_DIGEST),
    },
  ]);

  assert.equal(await latestOfficialReferencePayload(history), null);
});

test('erro da cadeia verificada é propagado sem conversão', async () => {
  const failure = new Error('histórico indisponível');
  const history = new HistoryStore(new FailingStore(failure), PRODUCT, () => NOW);

  await assert.rejects(
    latestOfficialReferencePayload(history),
    (error) => error === failure,
  );
});

test('payload gerado é aceito pelo CLI existente via stdin e preserva revisão/registro', async () => {
  const history = await seededHistory([CANDIDATE_EVENT]);
  const payload = await latestOfficialReferencePayload(history);
  assert.ok(payload !== null);

  const root = mkdtempSync(join(tmpdir(), 'official-reference-payload-'));
  cleanups.push(root);
  const config = join(root, 'config');
  const volumes = join(root, 'volumes');
  mkdirSync(config);
  mkdirSync(join(volumes, PRODUCT), { recursive: true });
  const versionFile = join(config, 'version.json');
  writeInstalledVersion(versionFile, devMetadata());

  const out: string[] = [];
  const err: string[] = [];
  const code = await receiveOfficialReference(
    [
      '--product', PRODUCT,
      '--config', config,
      '--public-identity', `${PRODUCT}/version.json`,
    ],
    {
      stdin: Readable.from([payload]),
      write: (text) => { out.push(text); },
      error: (text) => { err.push(text); },
    },
  );

  assert.equal(code, 0, err.join(''));
  const report = JSON.parse(out.join('')) as {
    decision: { action: string; revision: number; record: string };
  };
  assert.equal(report.decision.action, 'accept');
  assert.equal(report.decision.revision, 1);
  assert.equal(report.decision.record, digestOf((await history.verify())[0]!));

  const applied = readInstalledVersion(versionFile).devReference;
  assert.equal(applied?.version, CANDIDATE_EVENT.version);
  assert.equal(applied?.commit, CANDIDATE_COMMIT);
  assert.equal(applied?.revision, 1);
  assert.equal(applied?.record, report.decision.record);
  assert.deepEqual(applied?.artifacts, [
    { name: 'app-image', digest: CANDIDATE_DIGEST },
    { name: 'app.tar', digest: CANDIDATE_DIGEST },
  ]);
});
