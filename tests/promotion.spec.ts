import assert from 'node:assert/strict';
import { test } from 'node:test';

import { digestOf, type HistoryArtifact, type HistoryEvent, type HistoryRecord } from '../src/history.js';
import { PromotionError, validatePromotion, type PromotionRequest } from '../src/promotion.js';
import type { StateRecord } from '../src/state-machine.js';

const COMMIT = 'b'.repeat(40);
const ARTIFACTS: HistoryArtifact[] = [
  { kind: 'package', name: 'app.tar', uri: 'minio://app/1.0.0/app.tar', digest: `sha256:${'a'.repeat(64)}` },
  { kind: 'oci', name: 'app', digest: `sha256:${'c'.repeat(64)}` },
];

function candidate(overrides: Partial<HistoryEvent> = {}): HistoryRecord {
  const event: HistoryEvent = {
    schema: 1,
    product: 'app',
    revision: 2,
    previous: `sha256:${'d'.repeat(64)}`,
    operationId: 'op-candidate',
    kind: 'candidate-published',
    version: '2026.12.01-rc01',
    sourceCommit: COMMIT,
    artifacts: ARTIFACTS,
    at: '2026-12-01T12:00:00.000Z',
    ...overrides,
  };
  return { digest: digestOf(event), event };
}

function stable(overrides: Partial<StateRecord> = {}): StateRecord {
  return {
    state: 'PRODUCTION_PREPARED',
    product: 'app',
    version: '2026.12.01',
    commit: COMMIT,
    artifacts: ARTIFACTS.map((item) => ({ name: item.name, digest: item.digest })),
    ...overrides,
  };
}

function request(overrides: Partial<PromotionRequest> = {}): PromotionRequest {
  const record = candidate();
  return {
    candidate: record,
    authorization: {
      candidateDigest: record.digest,
      sourceCommit: COMMIT,
      reference: 'github:pr/42',
      artifacts: ARTIFACTS,
    },
    stable: stable(),
    now: new Date('2026-12-15T12:00:00.000Z'),
    ...overrides,
  };
}

test('promoção válida conserva versão, commit e conjunto exato', () => {
  const plan = validatePromotion(request());
  assert.equal(plan.version, '2026.12.01');
  assert.equal(plan.candidateDigest, candidate().digest);
  assert.deepEqual(plan.artifacts, ARTIFACTS);
});

test('autorização de outro candidate ou commit é recusada', () => {
  const base = request();
  const other = { ...base, authorization: {
    ...base.authorization, candidateDigest: `sha256:${'e'.repeat(64)}` } };
  assert.throws(() => validatePromotion(other), PromotionError);
  const commit = { ...base, authorization: { ...base.authorization, sourceCommit: 'f'.repeat(40) } };
  assert.throws(() => validatePromotion(commit), /commit diverge/);
});

test('conjunto autorizado ou artefato final divergente é recusado', () => {
  const base = request();
  const auth = { ...base, authorization: {
    ...base.authorization,
    artifacts: [...ARTIFACTS, { kind: 'oci', name: 'extra', digest: `sha256:${'f'.repeat(64)}` }],
  } };
  assert.throws(() => validatePromotion(auth), /artefatos autorizado/);
  const final = { ...base, stable: stable({ artifacts: [{ name: 'app.tar', digest: `sha256:${'a'.repeat(64)}` }] }) };
  assert.throws(() => validatePromotion(final), /não conserva/);
});

test('draft, revisão ausente e candidate vencido são recusados', () => {
  const reserve = candidate({ kind: 'reserve' });
  const invalid = request({ candidate: reserve, authorization: {
    candidateDigest: reserve.digest, sourceCommit: COMMIT, reference: 'github:pr/42', artifacts: ARTIFACTS,
  } });
  assert.throws(() => validatePromotion(invalid), /não é um candidate/);
  assert.throws(() => validatePromotion(request({ stable: stable({ state: 'BUILT' }) })),
    /exige candidate homologado/);
  assert.throws(() => validatePromotion(request({ now: new Date('2027-01-05T12:00:00.000Z') })),
    /fora do mês elegível/);
});

test('referência vazia não concede autorização', () => {
  const base = request();
  const empty = { ...base, authorization: { ...base.authorization, reference: ' ' } };
  assert.throws(() => validatePromotion(empty), /referência da autorização ausente/);
});
