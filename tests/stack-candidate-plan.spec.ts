import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseCandidatePlan } from '../src/flow-callers.js';
import { buildStackCandidatePlan, type StackCandidateInput } from '../src/stack-candidate-plan.js';

const COMMIT = 'b'.repeat(40);
const BUNDLE_DIGEST = `sha256:${'a'.repeat(64)}`;
const IMAGE_DIGEST = `sha256:${'c'.repeat(64)}`;

function input(overrides: Partial<StackCandidateInput> = {}): StackCandidateInput {
  return {
    product: 'app',
    version: '2026.12.01-rc01',
    sourceCommit: COMMIT,
    bundle: {
      kind: 'package',
      name: 'app.tar',
      file: 'app.tar',
      digest: BUNDLE_DIGEST,
      uri: 'minio://app/rc/app.tar',
    },
    image: {
      kind: 'oci',
      name: 'app',
      digest: IMAGE_DIGEST,
      uri: 'registry.example/app',
    },
    ...overrides,
  };
}

test('plano candidate declara bundle local e imagem publicada sem autorização', () => {
  const plan = buildStackCandidatePlan({
    ...input(),
    ...({ authorization: { reference: 'externa' } } as object),
  });

  assert.deepEqual(plan, {
    schema: 1,
    product: 'app',
    version: '2026.12.01-rc01',
    sourceCommit: COMMIT,
    artifacts: [
      {
        kind: 'package',
        name: 'app.tar',
        digest: BUNDLE_DIGEST,
        file: 'app.tar',
        uri: 'minio://app/rc/app.tar',
      },
      {
        kind: 'oci',
        name: 'app',
        digest: IMAGE_DIGEST,
        uri: 'registry.example/app',
      },
    ],
  });
  assert.equal('authorization' in plan, false);
  assert.deepEqual(parseCandidatePlan(plan), plan);
});

test('versão fora do formato candidate estrito é recusada', () => {
  assert.throws(
    () => buildStackCandidatePlan(input({ version: '2026.12.01' })),
    /version deve ser candidate/,
  );
});
