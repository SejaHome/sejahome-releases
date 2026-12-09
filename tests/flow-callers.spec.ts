import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  HistoryConflictError,
  HistoryStore,
  type ConditionalStore,
  type HistoryArtifact,
  type StoredObject,
} from '../src/history.js';
import type { PromotionAuthorization } from '../src/promotion.js';
import { ReleaseFlow } from '../src/release-flow.js';
import {
  FlowPlanError,
  parseCandidatePlan,
  parsePromotionPlan,
  recordCandidate,
  recordPromotion,
} from '../src/flow-callers.js';

const COMMIT = 'b'.repeat(40);
const SECOND_COMMIT = 'd'.repeat(40);
const NOW = new Date('2026-12-15T12:00:00.000Z');
const ARTIFACTS: HistoryArtifact[] = [
  { kind: 'package', name: 'app.tar', uri: 'minio://app/rc/app.tar', digest: `sha256:${'a'.repeat(64)}` },
  { kind: 'oci', name: 'app', digest: `sha256:${'c'.repeat(64)}` },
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

  protected put(key: string, data: Buffer): StoredObject {
    const value = { data: Buffer.from(data), etag: `"${++this.counter}"` };
    this.map.set(key, value);
    return value;
  }
}

/** Segura as duas primeiras leituras de head para forçar disputa real de CAS. */
class BarrierStore extends MemoryStore {
  private headReads = 0;
  private releaseGate!: () => void;
  private readonly gate = new Promise<void>((resolve) => { this.releaseGate = resolve; });

  override async get(key: string): Promise<StoredObject | null> {
    if (key.endsWith('/head.json') && this.headReads < 2) {
      this.headReads += 1;
      if (this.headReads === 2) this.releaseGate();
      await this.gate;
    }
    return super.get(key);
  }
}

function releaseFlow(store: ConditionalStore): ReleaseFlow {
  return new ReleaseFlow(new HistoryStore(store, 'app', () => NOW), () => NOW);
}

function releaseFlowFor(store: ConditionalStore, product: string): ReleaseFlow {
  return new ReleaseFlow(new HistoryStore(store, product, () => NOW), () => NOW);
}

function candidateRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    product: 'app',
    version: '2026.12.01-rc01',
    sourceCommit: COMMIT,
    artifacts: ARTIFACTS,
    ...overrides,
  };
}

function promotionRaw(candidateDigest: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    product: 'app',
    version: '2026.12.01',
    sourceCommit: COMMIT,
    candidateDigest,
    artifacts: ARTIFACTS,
    ...overrides,
  };
}

function makeBundle(content: string): { dir: string; digest: string } {
  const dir = mkdtempSync(join(tmpdir(), 'flow-callers-'));
  writeFileSync(join(dir, 'app.tar'), content);
  return { dir, digest: `sha256:${createHash('sha256').update(content).digest('hex')}` };
}

function authorization(candidateDigest: string): PromotionAuthorization {
  return {
    candidateDigest,
    sourceCommit: COMMIT,
    reference: 'github:pr/42#review-7',
    artifacts: ARTIFACTS,
  };
}

test('candidate verifica arquivo e objeto autorizado e registra via CAS', async () => {
  const bundle = makeBundle('conteudo-qa');
  try {
    const store = new MemoryStore();
    const verified: string[] = [];
    const plan = parseCandidatePlan(candidateRaw({
      artifacts: [
        { kind: 'package', name: 'app.tar', uri: 'minio://app/rc/app.tar', file: 'app.tar', digest: bundle.digest },
        ARTIFACTS[1],
      ],
    }));
    const result = await recordCandidate(releaseFlow(store), plan, {
      bundle: bundle.dir,
      verifyPublished: (artifact) => { verified.push(artifact.name); },
    });
    assert.equal(result.created, true);
    assert.equal(result.head.revision, 1);
    assert.equal(result.record.event.kind, 'candidate-published');
    assert.deepEqual(verified, ['app']);
    assert.equal(result.record.event.artifacts.find((item) => item.name === 'app.tar')?.digest, bundle.digest);
    assert.equal(result.record.event.artifacts.some((item) => 'file' in item), false);
    assert.equal((await new HistoryStore(store, 'app').verify()).length, 1);
  } finally {
    rmSync(bundle.dir, { recursive: true, force: true });
  }
});

test('artefato sem arquivo e sem verificador autorizado é recusado sem gravar', async () => {
  const store = new MemoryStore();
  const plan = parseCandidatePlan(candidateRaw());
  await assert.rejects(
    recordCandidate(releaseFlow(store), plan),
    (error) => error instanceof FlowPlanError && /verificador autorizado/.test(error.message),
  );
  assert.equal(await new HistoryStore(store, 'app').readHead(), null);
});

test('verificador autorizado que falha recusa o candidate sem gravar', async () => {
  const store = new MemoryStore();
  const plan = parseCandidatePlan(candidateRaw());
  await assert.rejects(
    recordCandidate(releaseFlow(store), plan, {
      verifyPublished: () => { throw new Error('objeto ausente no Registry'); },
    }),
    /falhou: objeto ausente no Registry/,
  );
  assert.equal(await new HistoryStore(store, 'app').readHead(), null);
});

test('digest declarado que diverge do arquivo do bundle é recusado', async () => {
  const bundle = makeBundle('conteudo-real');
  try {
    const store = new MemoryStore();
    const plan = parseCandidatePlan(candidateRaw({
      artifacts: [
        { kind: 'package', name: 'app.tar', file: 'app.tar', digest: `sha256:${'0'.repeat(64)}` },
      ],
    }));
    await assert.rejects(
      recordCandidate(releaseFlow(store), plan, { bundle: bundle.dir }),
      /diverge do arquivo do bundle/,
    );
    assert.equal(await new HistoryStore(store, 'app').readHead(), null);
  } finally {
    rmSync(bundle.dir, { recursive: true, force: true });
  }
});

test('caminho de arquivo fora do bundle é recusado no plano', () => {
  for (const file of ['../fora.tar', '/fora.tar', 'a/../../fora.tar']) {
    assert.throws(
      () => parseCandidatePlan(candidateRaw({
        artifacts: [{ kind: 'package', name: 'app.tar', file, digest: `sha256:${'a'.repeat(64)}` }],
      })),
      /caminho relativo dentro do bundle/,
    );
  }
});

test('CAS recusa o segundo candidate concorrente e mantém uma revisão', async () => {
  const store = new BarrierStore();
  const release = releaseFlow(store);
  const first = parseCandidatePlan(candidateRaw({ version: '2026.12.01-rc01', sourceCommit: COMMIT, artifacts: ARTIFACTS }));
  const second = parseCandidatePlan(candidateRaw({ version: '2026.12.01-rc02', sourceCommit: SECOND_COMMIT, artifacts: ARTIFACTS }));
  const results = await Promise.allSettled([
    recordCandidate(release, first, { verifyPublished: () => {} }),
    recordCandidate(release, second, { verifyPublished: () => {} }),
  ]);
  const fulfilled = results.filter((result) => result.status === 'fulfilled');
  const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0]?.reason instanceof HistoryConflictError);
  const history = new HistoryStore(store, 'app');
  assert.equal((await history.readHead())?.head.revision, 1);
  assert.equal((await history.verify()).length, 1);
});

test('QA idempotente por versão+commit e aceita RC distinto no mesmo commit', async () => {
  const store = new MemoryStore();
  const release = releaseFlow(store);
  let verifications = 0;
  const plan = parseCandidatePlan(candidateRaw());
  const first = await recordCandidate(release, plan, {
    verifyPublished: () => { verifications += 1; },
  });
  const replay = await recordCandidate(release, plan, {
    verifyPublished: () => { throw new Error('replay não deve reverificar'); },
  });
  assert.equal(first.created, true);
  assert.equal(replay.created, false);
  assert.equal(replay.record.digest, first.record.digest);
  assert.equal(verifications, plan.artifacts.length);

  const next = parseCandidatePlan(candidateRaw({ version: '2026.12.01-rc02' }));
  const second = await recordCandidate(release, next, { verifyPublished: () => {} });
  assert.equal(second.created, true);
  assert.equal(second.head.revision, 2);
  const history = new HistoryStore(store, 'app');
  assert.deepEqual((await history.verify()).map((event) => event.version),
    ['2026.12.01-rc01', '2026.12.01-rc02']);

  await assert.rejects(
    recordCandidate(release, parseCandidatePlan(candidateRaw({
      artifacts: [ARTIFACTS[0]],
    })), { verifyPublished: () => { throw new Error('não deve reverificar'); } }),
    /identidade divergente/,
  );
  assert.equal((await history.verify()).length, 2);
});

test('plano não cruza store: produto do histórico/fluxo precisa coincidir', async () => {
  const store = new MemoryStore();
  const appFlow = releaseFlow(store);
  const otherFlow = releaseFlowFor(store, 'outro');
  await assert.rejects(
    recordCandidate(otherFlow, parseCandidatePlan(candidateRaw()), { verifyPublished: () => {} }),
    /diverge do histórico do fluxo/,
  );
  assert.equal(await new HistoryStore(store, 'app').readHead(), null);

  const candidate = await recordCandidate(appFlow, parseCandidatePlan(candidateRaw()), {
    verifyPublished: () => {},
  });
  const history = new HistoryStore(store, 'app');
  const plan = parsePromotionPlan(promotionRaw(candidate.record.digest));
  const evidence = authorization(candidate.record.digest);
  await assert.rejects(
    recordPromotion(new HistoryStore(store, 'outro'), appFlow, plan, evidence, NOW),
    /diverge do histórico de origem/,
  );
  await assert.rejects(
    recordPromotion(history, otherFlow, plan, evidence, NOW),
    /diverge do histórico do fluxo/,
  );
  assert.equal((await history.verify()).length, 1);
});

test('conjunto vazio é recusado no chamador até existir vínculo de receita autorizada', async () => {
  const store = new MemoryStore();
  const release = releaseFlow(store);
  await assert.rejects(
    recordCandidate(release, parseCandidatePlan(candidateRaw({ artifacts: [] }))),
    /receita autorizada sem artefatos/,
  );
  assert.equal(await new HistoryStore(store, 'app').readHead(), null);

  const candidate = await recordCandidate(release, parseCandidatePlan(candidateRaw()), {
    verifyPublished: () => {},
  });
  await assert.rejects(
    recordPromotion(new HistoryStore(store, 'app'), release,
      parsePromotionPlan(promotionRaw(candidate.record.digest, { artifacts: [] })),
      authorization(candidate.record.digest), NOW),
    /receita autorizada sem artefatos/,
  );
  assert.equal((await new HistoryStore(store, 'app').verify()).length, 1);
});

test('promoção usa autorização independente e conserva o conjunto sem rebuild', async () => {
  const store = new MemoryStore();
  const release = releaseFlow(store);
  const candidate = await recordCandidate(release, parseCandidatePlan(candidateRaw()), {
    verifyPublished: () => {},
  });
  const history = new HistoryStore(store, 'app');
  const plan = parsePromotionPlan(promotionRaw(candidate.record.digest));
  const final = await recordPromotion(history, release, plan, authorization(candidate.record.digest), NOW);
  assert.equal(final.head.revision, 2);
  assert.equal(final.record.event.kind, 'final-published');
  assert.equal(final.record.event.version, '2026.12.01');
  assert.deepEqual(final.record.event.artifacts, candidate.record.event.artifacts);
  assert.equal(final.record.event.authorization?.reference, 'github:pr/42#review-7');
  assert.equal((await history.readRecord(candidate.record.digest)).kind, 'candidate-published');
  assert.equal((await history.verify()).length, 2);
});

test('plano de promoção não aceita autorização embutida nem arquivo local', () => {
  const digest = `sha256:${'e'.repeat(64)}`;
  assert.throws(
    () => parsePromotionPlan({ ...promotionRaw(digest), authorization: 'github:pr/42' }),
    /campo não suportado: authorization/,
  );
  assert.throws(
    () => parsePromotionPlan(promotionRaw(digest, {
      artifacts: [{ ...ARTIFACTS[0], file: 'app.tar' }],
    })),
    /campo não suportado: file/,
  );
});

test('promoção sem autorização independente é recusada sem gravar final', async () => {
  const store = new MemoryStore();
  const release = releaseFlow(store);
  const candidate = await recordCandidate(release, parseCandidatePlan(candidateRaw()), {
    verifyPublished: () => {},
  });
  const history = new HistoryStore(store, 'app');
  const plan = parsePromotionPlan(promotionRaw(candidate.record.digest));
  await assert.rejects(
    recordPromotion(history, release, plan, undefined as unknown as PromotionAuthorization),
    /autorização: deve ser um objeto/,
  );
  assert.equal((await history.verify()).length, 1);
});

test('autorização divergente do candidate é recusada sem gravar final', async () => {
  const store = new MemoryStore();
  const release = releaseFlow(store);
  const candidate = await recordCandidate(release, parseCandidatePlan(candidateRaw()), {
    verifyPublished: () => {},
  });
  const history = new HistoryStore(store, 'app');
  const plan = parsePromotionPlan(promotionRaw(candidate.record.digest));
  const base = authorization(candidate.record.digest);
  const cases: PromotionAuthorization[] = [
    { ...base, candidateDigest: `sha256:${'e'.repeat(64)}` },
    { ...base, sourceCommit: 'f'.repeat(40) },
    { ...base, reference: '  ' },
    { ...base, artifacts: [] },
    {
      ...base,
      artifacts: [...ARTIFACTS, { kind: 'oci', name: 'extra', digest: `sha256:${'f'.repeat(64)}` }],
    },
  ];
  for (const evidence of cases) {
    await assert.rejects(
      recordPromotion(history, release, plan, evidence, NOW),
      FlowPlanError,
    );
  }
  assert.equal((await history.verify()).length, 1);
});

test('promoção recusa plano com commit, produto ou conjunto divergente', async () => {
  const store = new MemoryStore();
  const release = releaseFlow(store);
  const candidate = await recordCandidate(release, parseCandidatePlan(candidateRaw()), {
    verifyPublished: () => {},
  });
  const history = new HistoryStore(store, 'app');
  const digest = candidate.record.digest;
  const plans = [
    parsePromotionPlan(promotionRaw(digest, { sourceCommit: 'f'.repeat(40) })),
    parsePromotionPlan(promotionRaw(digest, { product: 'outro' })),
    parsePromotionPlan(promotionRaw(digest, {
      artifacts: [{ ...ARTIFACTS[0], digest: `sha256:${'0'.repeat(64)}` }, ARTIFACTS[1]],
    })),
  ];
  for (const plan of plans) {
    await assert.rejects(
      recordPromotion(history, release, plan, authorization(digest), NOW),
      FlowPlanError,
    );
  }
  assert.equal((await history.verify()).length, 1);
});

test('promoção recusa candidate ausente, registro final e mês vencido', async () => {
  const store = new MemoryStore();
  const release = releaseFlow(store);
  const history = new HistoryStore(store, 'app');
  const missing = `sha256:${'0'.repeat(64)}`;
  await assert.rejects(
    recordPromotion(history, release, parsePromotionPlan(promotionRaw(missing)), authorization(missing), NOW),
    /registro ausente/,
  );

  const candidate = await recordCandidate(release, parseCandidatePlan(candidateRaw()), {
    verifyPublished: () => {},
  });
  const plan = parsePromotionPlan(promotionRaw(candidate.record.digest));
  const final = await recordPromotion(history, release, plan, authorization(candidate.record.digest), NOW);
  assert.equal(final.record.event.kind, 'final-published');
  await assert.rejects(
    recordPromotion(history, release, parsePromotionPlan(promotionRaw(final.record.digest)),
      authorization(final.record.digest), NOW),
    /não é um candidate publicado/,
  );
  await assert.rejects(
    recordPromotion(history, release,
      parsePromotionPlan(promotionRaw(candidate.record.digest)),
      authorization(candidate.record.digest),
      new Date('2027-01-05T12:00:00.000Z')),
    /fora do mês elegível/,
  );
  assert.equal((await history.verify()).length, 2);
});
