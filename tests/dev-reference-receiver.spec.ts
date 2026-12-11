import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  OfficialReferenceDecisionError,
  decideOfficialReferenceUpdate,
  type OfficialReferenceDecision,
  type OfficialReferencePayload,
  type PersistedOfficialReference,
} from '../src/dev-reference-receiver.js';

const PRODUCT = 'app';
const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const DIGEST_A = `sha256:${'1'.repeat(64)}`;
const DIGEST_B = `sha256:${'2'.repeat(64)}`;
const RECORD_1 = `sha256:${'3'.repeat(64)}`;
const RECORD_2 = `sha256:${'4'.repeat(64)}`;
const RECORD_3 = `sha256:${'5'.repeat(64)}`;
const RECORD_4 = `sha256:${'6'.repeat(64)}`;
const VERSION_RC1 = '2026.12.10-rc01';
const VERSION_RC2 = '2026.12.10-rc02';
const VERSION_FINAL = '2026.12.10';

const ARTIFACTS_A = [
  { name: 'app-image', digest: DIGEST_A },
  { name: 'app.tar', digest: DIGEST_A },
] as const;

function payload(overrides: Partial<OfficialReferencePayload> = {}): OfficialReferencePayload {
  return {
    product: PRODUCT,
    kind: 'candidate-published',
    revision: 1,
    record: RECORD_1,
    version: VERSION_RC1,
    commit: COMMIT_A,
    artifacts: ARTIFACTS_A,
    ...overrides,
  };
}

function persisted(
  overrides: Partial<PersistedOfficialReference> = {},
): PersistedOfficialReference {
  return {
    revision: 1,
    record: RECORD_1,
    version: VERSION_RC1,
    commit: COMMIT_A,
    artifacts: ARTIFACTS_A,
    ...overrides,
  };
}

/**
 * Simula a persistência sob o lock: só a decisão `accept` altera o estado.
 * Repetição (`unchanged`) e recusa (`reject`) preservam exatamente o estado.
 */
function apply(
  state: PersistedOfficialReference | null,
  incoming: OfficialReferencePayload,
): { readonly state: PersistedOfficialReference | null; readonly decision: OfficialReferenceDecision } {
  const decision = decideOfficialReferenceUpdate({ persisted: state, incoming });
  if (decision.action !== 'accept') return { state, decision };
  return {
    state: {
      revision: incoming.revision,
      record: incoming.record,
      version: incoming.version,
      commit: incoming.commit,
      artifacts: incoming.artifacts,
    },
    decision,
  };
}

test('sem referência persistida aceita a primeira publicação como initial', () => {
  const decision = decideOfficialReferenceUpdate({
    persisted: null,
    incoming: payload(),
  });

  assert.deepEqual(decision, {
    action: 'accept',
    reason: 'initial',
    revision: 1,
    record: RECORD_1,
  });
});

test('revisão maior é aceita mesmo com conteúdo aparentemente anterior', () => {
  const decision = decideOfficialReferenceUpdate({
    persisted: persisted({
      revision: 2,
      record: RECORD_2,
      version: VERSION_FINAL,
      commit: COMMIT_B,
      artifacts: [{ name: 'app.tar', digest: DIGEST_B }],
    }),
    incoming: payload({
      revision: 3,
      record: RECORD_3,
      version: VERSION_RC1,
      commit: COMMIT_A,
      artifacts: ARTIFACTS_A,
    }),
  });

  assert.deepEqual(decision, {
    action: 'accept',
    reason: 'newer',
    revision: 3,
    record: RECORD_3,
  });
});

test('revisão menor é recusada mesmo com conteúdo idêntico', () => {
  const decision = decideOfficialReferenceUpdate({
    persisted: persisted({ revision: 2, record: RECORD_2 }),
    incoming: payload({ revision: 1, record: RECORD_1 }),
  });

  assert.deepEqual(decision, {
    action: 'reject',
    reason: 'stale',
    persistedRevision: 2,
    incomingRevision: 1,
  });
});

test('revisão igual com registro e conteúdo idênticos fica unchanged, sem depender da ordem dos artefatos', () => {
  const decision = decideOfficialReferenceUpdate({
    persisted: persisted({
      artifacts: [
        { name: 'app-image', digest: DIGEST_A },
        { name: 'app.tar', digest: DIGEST_A },
      ],
    }),
    incoming: payload({
      artifacts: [
        { name: 'app.tar', digest: DIGEST_A },
        { name: 'app-image', digest: DIGEST_A },
      ],
    }),
  });

  assert.deepEqual(decision, {
    action: 'unchanged',
    reason: 'identical',
    revision: 1,
    record: RECORD_1,
  });
});

test('revisão igual com registro divergente é recusada', () => {
  const decision = decideOfficialReferenceUpdate({
    persisted: persisted({ record: RECORD_1 }),
    incoming: payload({ record: RECORD_2 }),
  });

  assert.deepEqual(decision, {
    action: 'reject',
    reason: 'divergent',
    revision: 1,
    persistedRecord: RECORD_1,
    incomingRecord: RECORD_2,
  });
});

test('revisão igual com mesmo registro e conteúdo divergente é recusada', () => {
  const cases: readonly Partial<OfficialReferencePayload>[] = [
    { version: VERSION_RC2 },
    { commit: COMMIT_B },
    { artifacts: [{ name: 'app.tar', digest: DIGEST_B }] },
  ];

  for (const change of cases) {
    const decision = decideOfficialReferenceUpdate({
      persisted: persisted(),
      incoming: payload(change),
    });
    assert.deepEqual(
      decision,
      {
        action: 'reject',
        reason: 'divergent',
        revision: 1,
        persistedRecord: RECORD_1,
        incomingRecord: RECORD_1,
      },
      `divergência de conteúdo não pode ser aceita: ${JSON.stringify(change)}`,
    );
  }

  const legacy = decideOfficialReferenceUpdate({
    persisted: persisted({ version: null }),
    incoming: payload(),
  });
  assert.deepEqual(legacy, {
    action: 'reject',
    reason: 'divergent',
    revision: 1,
    persistedRecord: RECORD_1,
    incomingRecord: RECORD_1,
  });
});

test('sequência fora de ordem não regride: repetição é no-op, atraso é recusado e avanço é aceito', () => {
  let state: PersistedOfficialReference | null = null;

  const first = apply(state, payload({ revision: 1, record: RECORD_1 }));
  assert.deepEqual(first.decision, {
    action: 'accept',
    reason: 'initial',
    revision: 1,
    record: RECORD_1,
  });
  state = first.state;

  const ahead = apply(state, payload({
    revision: 3,
    record: RECORD_3,
    version: VERSION_RC2,
    commit: COMMIT_B,
    artifacts: [{ name: 'app.tar', digest: DIGEST_B }],
  }));
  assert.deepEqual(ahead.decision, {
    action: 'accept',
    reason: 'newer',
    revision: 3,
    record: RECORD_3,
  });
  state = ahead.state;

  const late = apply(state, payload({ revision: 2, record: RECORD_2 }));
  assert.deepEqual(late.decision, {
    action: 'reject',
    reason: 'stale',
    persistedRevision: 3,
    incomingRevision: 2,
  });
  assert.equal(late.state, state, 'atraso não altera a referência persistida');

  const repeat = apply(state, payload({
    revision: 3,
    record: RECORD_3,
    version: VERSION_RC2,
    commit: COMMIT_B,
    artifacts: [{ name: 'app.tar', digest: DIGEST_B }],
  }));
  assert.deepEqual(repeat.decision, {
    action: 'unchanged',
    reason: 'identical',
    revision: 3,
    record: RECORD_3,
  });
  assert.equal(repeat.state, state, 'repetição não reescreve a referência');

  const divergent = apply(state, payload({
    revision: 3,
    record: RECORD_4,
    version: VERSION_RC2,
    commit: COMMIT_B,
    artifacts: [{ name: 'app.tar', digest: DIGEST_B }],
  }));
  assert.deepEqual(divergent.decision, {
    action: 'reject',
    reason: 'divergent',
    revision: 3,
    persistedRecord: RECORD_3,
    incomingRecord: RECORD_4,
  });
  assert.equal(divergent.state, state, 'divergência não altera a referência persistida');

  const next = apply(state, payload({
    revision: 4,
    record: RECORD_4,
    version: VERSION_FINAL,
    commit: COMMIT_B,
    artifacts: [{ name: 'app.tar', digest: DIGEST_B }],
  }));
  assert.deepEqual(next.decision, {
    action: 'accept',
    reason: 'newer',
    revision: 4,
    record: RECORD_4,
  });
  assert.equal(next.state?.revision, 4);
  assert.equal(next.state?.record, RECORD_4);
  assert.equal(next.state?.version, VERSION_FINAL);
  assert.equal(next.state?.commit, COMMIT_B);
  assert.deepEqual(next.state?.artifacts, [{ name: 'app.tar', digest: DIGEST_B }]);
});

test('não muta a referência persistida nem o payload recebido', () => {
  const persistedValue = persisted({ revision: 2, record: RECORD_2 });
  const incoming = payload({ revision: 2, record: RECORD_2 });
  const persistedBefore = structuredClone(persistedValue);
  const incomingBefore = structuredClone(incoming);

  decideOfficialReferenceUpdate({ persisted: persistedValue, incoming });

  assert.deepEqual(persistedValue, persistedBefore);
  assert.deepEqual(incoming, incomingBefore);
});

test('revisão ou registro inválidos falham fechado nos dois lados', () => {
  for (const revision of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => decideOfficialReferenceUpdate({
        persisted: null,
        incoming: payload({ revision }),
      }),
      OfficialReferenceDecisionError,
      `revisão de entrada inválida deveria falhar: ${revision}`,
    );
  }

  for (const record of ['', 'sha256:', `sha256:${'A'.repeat(64)}`, `sha256:${'a'.repeat(63)}`]) {
    assert.throws(
      () => decideOfficialReferenceUpdate({
        persisted: null,
        incoming: payload({ record }),
      }),
      OfficialReferenceDecisionError,
      `registro de entrada inválido deveria falhar: ${record}`,
    );
  }

  assert.throws(
    () => decideOfficialReferenceUpdate({
      persisted: persisted({ revision: 0 }),
      incoming: payload(),
    }),
    OfficialReferenceDecisionError,
  );
  assert.throws(
    () => decideOfficialReferenceUpdate({
      persisted: persisted({ record: 'invalido' }),
      incoming: payload(),
    }),
    OfficialReferenceDecisionError,
  );
});
