import assert from 'node:assert/strict';
import { test } from 'node:test';

import { validateManifest } from '../src/manifest.js';
import {
  buildStackRcPayload,
  type StackRcPayloadOptions,
} from '../src/stack-rc-payload.js';
import type { StackCandidateInput } from '../src/stack-candidate-plan.js';

const COMMIT = 'b'.repeat(40);
const BUNDLE_DIGEST = `sha256:${'a'.repeat(64)}`;
const IMAGE_DIGEST = `sha256:${'c'.repeat(64)}`;
const TIMESTAMP = '2026-12-10T12:00:00Z';

function candidate(): StackCandidateInput {
  return {
    product: 'app',
    version: '2026.12.01-rc01',
    sourceCommit: COMMIT,
    bundle: {
      kind: 'package',
      name: 'app.tar',
      file: 'app.tar',
      digest: BUNDLE_DIGEST,
      uri: 'minio://releases/app/2026.12.01-rc01/app.tar',
    },
    image: {
      kind: 'oci',
      name: 'app',
      digest: IMAGE_DIGEST,
      uri: 'registry.example.local/app',
    },
  };
}

function options(overrides: Partial<StackRcPayloadOptions> = {}): StackRcPayloadOptions {
  return { basedOn: '2026.11.03', timestamp: TIMESTAMP, ...overrides };
}

test('gera payload RC pendente, preserva artefatos e valida pelo contrato', () => {
  const input = candidate();
  const snapshot = structuredClone(input);

  const manifest = buildStackRcPayload(input, options());

  assert.deepEqual(input, snapshot);
  assert.equal(manifest.state, 'rc');
  assert.equal(manifest.product, 'app');
  assert.equal(manifest.version, '2026.12.01-rc01');
  assert.equal(manifest.basedOn, '2026.11.03');
  assert.equal(manifest.commit, COMMIT);
  assert.equal(manifest.publishedAt, TIMESTAMP);
  assert.equal(manifest.builtAt, TIMESTAMP);
  assert.deepEqual(manifest.approval, {
    status: 'pending',
    approvedBy: '',
    approvedAt: '',
  });
  assert.deepEqual(manifest.artifacts, [
    {
      name: 'app.tar',
      image: 'minio://releases/app/2026.12.01-rc01/app.tar',
      digest: BUNDLE_DIGEST,
      file: 'app.tar',
    },
    {
      name: 'app',
      image: 'registry.example.local/app',
      digest: IMAGE_DIGEST,
    },
  ]);
  assert.equal('kind' in manifest.artifacts[0]!, false);
  assert.equal('uri' in manifest.artifacts[0]!, false);
  assert.deepEqual(validateManifest(manifest), manifest);
});

test('mesma entrada e opções produzem o mesmo payload; basedOn e timestamp são explícitos', () => {
  const input = candidate();
  const first = buildStackRcPayload(input, options());

  assert.deepEqual(buildStackRcPayload(input, options()), first);
  assert.notEqual(
    buildStackRcPayload(input, options({ basedOn: '2026.11.04' })).basedOn,
    first.basedOn,
  );
  assert.notEqual(
    buildStackRcPayload(input, options({ timestamp: '2026-12-10T13:00:00Z' })).builtAt,
    first.builtAt,
  );
});

test('basedOn e timestamp inválidos são recusados pelo contrato antes de qualquer efeito', () => {
  assert.throws(
    () => buildStackRcPayload(candidate(), options({ basedOn: '' })),
    /basedOn/,
  );
  assert.throws(
    () => buildStackRcPayload(candidate(), options({ timestamp: '2026-12-10 12:00:00' })),
    /publishedAt/,
  );
});
