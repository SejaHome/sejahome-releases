import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  HistoryStore,
  digestOf,
  type ConditionalStore,
  type HistoryArtifact,
  type HistoryKind,
  type HistoryRecord,
  type StoredObject,
} from '../src/history.js';
import {
  StandardResolutionError,
  resolveStandard,
  type MainResolution,
  type QaResolution,
} from '../src/standard-resolution.js';

const PRODUCT = 'docs-public';
const COMMIT = 'a'.repeat(40);
const OTHER_COMMIT = 'b'.repeat(40);
const ARTIFACTS: HistoryArtifact[] = [
  { kind: 'package', name: 'app.tar', uri: 'minio://app/rc/app.tar', digest: `sha256:${'c'.repeat(64)}` },
];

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

function history(): { store: HistoryStore; memory: MemoryStore } {
  const memory = new MemoryStore();
  let tick = 0;
  const base = Date.parse('2026-11-20T12:00:00.000Z');
  const store = new HistoryStore(memory, PRODUCT, () => new Date(base + tick++ * 1000));
  return { store, memory };
}

async function append(
  store: HistoryStore,
  input: {
    readonly operationId: string;
    readonly version: string;
    readonly commit?: string;
    readonly kind?: HistoryKind;
    readonly artifacts?: readonly HistoryArtifact[];
  },
) {
  const head = await store.readHead();
  return store.commit({
    expectedRevision: head?.head.revision ?? 0,
    operationId: input.operationId,
    kind: input.kind ?? 'candidate-published',
    version: input.version,
    sourceCommit: input.commit ?? COMMIT,
    artifacts: input.artifacts ?? [],
  });
}

async function verified(store: HistoryStore): Promise<HistoryRecord[]> {
  return (await store.verify()).map((event) => ({ digest: digestOf(event), event }));
}

function request(
  ref: 'qa' | 'main',
  records: readonly HistoryRecord[],
  options: {
    readonly commit?: string;
    readonly date?: string | Date;
    readonly overrides?: unknown;
  } = {},
): unknown {
  return {
    product: PRODUCT,
    ref,
    commit: options.commit ?? COMMIT,
    date: options.date ?? '2026-12-11',
    records,
    ...(options.overrides === undefined ? {} : { overrides: options.overrides }),
  };
}

function qa(result: unknown): QaResolution {
  assert.equal((result as QaResolution).ref, 'qa');
  return result as QaResolution;
}

function main(result: unknown): MainResolution {
  assert.equal((result as MainResolution).ref, 'main');
  return result as MainResolution;
}

function resolutionError(pattern?: RegExp): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof StandardResolutionError);
    if (pattern) assert.match(error.message, pattern);
    return true;
  };
}

test('QA sem histórico resolve a primeira RC na data UTC', async () => {
  const { store } = history();
  const result = qa(resolveStandard(request('qa', await verified(store))));
  assert.deepEqual(result, {
    ref: 'qa',
    product: PRODUCT,
    version: '2026.12.01-rc01',
    sourceCommit: COMMIT,
    date: '2026-12-11',
    replay: false,
    candidateDigest: null,
  });
});

test('QA usa a data UTC mesmo quando o instante cai no mês anterior em São Paulo', async () => {
  const { store } = history();
  const result = qa(resolveStandard(request('qa', await verified(store), {
    date: new Date('2026-12-01T02:30:00.000Z'),
  })));
  assert.equal(result.version, '2026.12.01-rc01');
  assert.equal(result.date, '2026-12-01');
});

test('QA deriva a próxima RC da maior versão do histórico, inclusive final', async () => {
  const { store } = history();
  await append(store, { operationId: 'qa:1', version: '2026.11.03-rc02' });
  await append(store, { operationId: 'final:1', version: '2026.11.03', kind: 'final-published' });
  const result = qa(resolveStandard(request('qa', await verified(store), {
    commit: OTHER_COMMIT,
    date: '2026-11-20',
  })));
  assert.equal(result.version, '2026.11.04-rc01');
  assert.equal(result.replay, false);
});

test('QA repete a mesma versão e o mesmo digest para o mesmo commit', async () => {
  const { store } = history();
  const committed = await append(store, {
    operationId: 'qa:replay',
    version: '2026.11.04-rc02',
    artifacts: ARTIFACTS,
  });
  const records = await verified(store);
  const later = new Date('2027-02-15T00:00:00.000Z');
  const first = qa(resolveStandard(request('qa', records)));
  const second = qa(resolveStandard(request('qa', records, { date: later })));
  assert.equal(first.version, second.version);
  assert.equal(first.candidateDigest, second.candidateDigest);
  assert.equal(first.version, '2026.11.04-rc02');
  assert.equal(first.replay, true);
  assert.equal(first.candidateDigest, committed.record.digest);
});

test('QA de um novo commit avança a sequência da RC anterior', async () => {
  const { store } = history();
  await append(store, { operationId: 'qa:old', version: '2026.11.04-rc02' });
  const result = qa(resolveStandard(request('qa', await verified(store), {
    commit: OTHER_COMMIT,
    date: '2026-11-20',
  })));
  assert.equal(result.version, '2026.11.04-rc03');
  assert.equal(result.candidateDigest, null);
});

test('QA recusa replay ambíguo e aceita override de versão para desempatar', async () => {
  const { store } = history();
  await append(store, { operationId: 'qa:a', version: '2026.11.04-rc01' });
  const second = await append(store, { operationId: 'qa:b', version: '2026.11.04-rc02' });
  const records = await verified(store);

  assert.throws(() => resolveStandard(request('qa', records)), resolutionError(/dois|candidates/));

  const result = qa(resolveStandard(request('qa', records, {
    overrides: { version: '2026.11.04-rc02' },
  })));
  assert.equal(result.version, '2026.11.04-rc02');
  assert.equal(result.replay, true);
  assert.equal(result.candidateDigest, second.record.digest);
});

test('QA valida os overrides sem reutilizar versão ou aceitar digest', async () => {
  const { store } = history();
  await append(store, { operationId: 'qa:taken', version: '2026.12.01-rc01' });
  const records = await verified(store);

  assert.throws(() => resolveStandard(request('qa', records, {
    commit: OTHER_COMMIT,
    overrides: { version: '2026.12.01-rc01' },
  })), resolutionError(/já registrada/));

  assert.throws(() => resolveStandard(request('qa', records, {
    commit: OTHER_COMMIT,
    overrides: { version: '2026.12.01-rc1' },
  })), resolutionError(/estrita/));

  assert.throws(() => resolveStandard(request('qa', records, {
    overrides: { candidateDigest: `sha256:${'d'.repeat(64)}` },
  })), resolutionError(/ref main/));
});

test('MAIN escolhe o candidate do commit mesmo com o head em um evento final', async () => {
  const { store } = history();
  const candidate = await append(store, { operationId: 'qa:main', version: '2026.12.01-rc01' });
  const final = await append(store, {
    operationId: 'final:main',
    version: '2026.12.01',
    kind: 'final-published',
  });
  const records = await verified(store);
  assert.equal(records.at(-1)?.digest, final.record.digest);

  const before = JSON.parse(JSON.stringify(records)) as HistoryRecord[];
  const result = main(resolveStandard(request('main', records)));
  assert.deepEqual(result, {
    ref: 'main',
    product: PRODUCT,
    version: '2026.12.01-rc01',
    sourceCommit: COMMIT,
    date: '2026-12-11',
    candidateDigest: candidate.record.digest,
    authorizationRequired: true,
    promotionExecuted: false,
  });
  assert.notEqual(result.candidateDigest, final.record.digest);
  assert.deepEqual(records, before);
});

test('MAIN não usa o head quando não existe candidate para o commit', async () => {
  const { store } = history();
  await append(store, { operationId: 'qa:other', version: '2026.12.01-rc01' });
  const records = await verified(store);
  assert.throws(() => resolveStandard(request('main', records, {
    commit: OTHER_COMMIT,
  })), resolutionError(/nenhum candidate/));
});

test('MAIN exige digest quando o commit tem mais de um candidate', async () => {
  const { store } = history();
  const first = await append(store, { operationId: 'qa:cmp1', version: '2026.12.01-rc01' });
  const second = await append(store, { operationId: 'qa:cmp2', version: '2026.12.01-rc02' });
  const records = await verified(store);

  assert.throws(() => resolveStandard(request('main', records)), resolutionError(/informe overrides/));

  const result = main(resolveStandard(request('main', records, {
    overrides: { candidateDigest: second.record.digest },
  })));
  assert.equal(result.version, '2026.12.01-rc02');
  assert.equal(result.candidateDigest, second.record.digest);
  assert.notEqual(result.candidateDigest, first.record.digest);

  assert.throws(() => resolveStandard(request('main', records, {
    overrides: { candidateDigest: second.record.digest, version: '2026.12.01-rc01' },
  })), resolutionError(/não corresponde à versão/));
});

test('MAIN recusa digest inexistente, de outro commit ou que não seja candidate', async () => {
  const { store } = history();
  await append(store, { operationId: 'qa:mine', version: '2026.12.01-rc01' });
  const foreign = await append(store, {
    operationId: 'qa:foreign',
    version: '2026.12.02-rc01',
    commit: OTHER_COMMIT,
  });
  const final = await append(store, {
    operationId: 'final:mine',
    version: '2026.12.01',
    kind: 'final-published',
  });
  const records = await verified(store);

  assert.throws(() => resolveStandard(request('main', records, {
    overrides: { candidateDigest: `sha256:${'e'.repeat(64)}` },
  })), resolutionError(/não pertence/));

  assert.throws(() => resolveStandard(request('main', records, {
    overrides: { candidateDigest: foreign.record.digest },
  })), resolutionError(/outro commit/));

  assert.throws(() => resolveStandard(request('main', records, {
    overrides: { candidateDigest: final.record.digest },
  })), resolutionError(/candidate publicado/));
});

test('MAIN valida a versão declarada contra o candidate único', async () => {
  const { store } = history();
  await append(store, { operationId: 'qa:ver', version: '2026.12.01-rc01' });
  const records = await verified(store);
  assert.throws(() => resolveStandard(request('main', records, {
    overrides: { version: '2026.12.01-rc02' },
  })), resolutionError(/não usa a versão/));
});

test('entrada recusa promoção/autorização embutida e ref fora do contrato', async () => {
  const { store } = history();
  const records = await verified(store);
  const base = request('qa', records) as Record<string, unknown>;

  assert.throws(() => resolveStandard({ ...base, authorization: { reference: 'x' } }),
    resolutionError(/campo não suportado: authorization/));
  assert.throws(() => resolveStandard({ ...base, ref: 'QA' }),
    resolutionError(/qa ou main/));
  assert.throws(() => resolveStandard({ ...base, date: '2026-02-30' }),
    resolutionError(/date inválida/));
});

test('histórico adulterado ou com elo faltante é recusado antes da decisão', async () => {
  const { store } = history();
  await append(store, { operationId: 'qa:one', version: '2026.12.01-rc01' });
  await append(store, { operationId: 'qa:two', version: '2026.12.01-rc02', commit: OTHER_COMMIT });
  const records = await verified(store);
  const first = records[0];
  assert.ok(first);

  const tampered = [{
    digest: first.digest,
    event: { ...first.event, version: '2026.12.01-rc09' },
  }];
  assert.throws(() => resolveStandard(request('qa', tampered, {
    commit: OTHER_COMMIT,
  })), resolutionError(/digest não corresponde/));

  assert.throws(() => resolveStandard(request('qa', records.slice(1))),
    resolutionError(/revisão fora de ordem/));
});
