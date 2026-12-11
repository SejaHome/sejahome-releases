import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { planStandardRelease } from '../cli/plan-standard-release.js';
import {
  HistoryStore,
  type ConditionalStore,
  type HistoryArtifact,
  type StoredObject,
} from '../src/history.js';
import { rcManifestKey, serializeRcManifest } from '../src/rc-manifest.js';
import { buildStackRcPayload } from '../src/stack-rc-payload.js';

const TMP_ROOT = process.env.PLAN_STANDARD_RELEASE_TMP ?? '/tmp/opencode';
const PRODUCT = 'docs-public';
const VERSION = '2026.12.11-rc01';
const BASED_ON = '2026.11.04';
const TIMESTAMP = '2026-12-11T12:00:00Z';
const IMAGE_NAME = 'registry.sejahome.example/docs-public';
const IMAGE_DIGEST = `sha256:${'b'.repeat(64)}`;
const BUNDLE_DIGEST = `sha256:${'c'.repeat(64)}`;

const BUNDLE: HistoryArtifact = {
  kind: 'package',
  name: 'docs-public.tar',
  uri: 'minio://releases/docs-public.tar',
  digest: BUNDLE_DIGEST,
};
const IMAGE_ARTIFACT: HistoryArtifact = {
  kind: 'oci',
  name: IMAGE_NAME,
  uri: IMAGE_NAME,
  digest: IMAGE_DIGEST,
};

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

function git(dir: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function gitFixture(t: { after(callback: () => void): void }): {
  readonly repo: string;
  readonly source: string;
  readonly merge: string;
} {
  mkdirSync(TMP_ROOT, { recursive: true, mode: 0o700 });
  const repo = mkdtempSync(join(TMP_ROOT, 'plan-standard-release-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.name', 'Teste']);
  git(repo, ['config', 'user.email', 'teste@example.invalid']);
  git(repo, ['config', 'commit.gpgsign', 'false']);

  writeFileSync(join(repo, 'conteudo.txt'), 'v1\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'origem']);
  const source = git(repo, ['rev-parse', 'HEAD']);

  git(repo, ['commit', '--allow-empty', '-q', '-m', 'merge equivalente']);
  const merge = git(repo, ['rev-parse', 'HEAD']);
  assert.notEqual(source, merge);
  return { repo, source, merge };
}

test('MAIN automática resolve merge distinto equivalente preservando os dois SHAs', async (t) => {
  const { repo, source, merge } = gitFixture(t);
  const transport = new MemoryStore();
  const store = new HistoryStore(
    transport,
    PRODUCT,
    () => new Date('2026-12-11T12:00:00.000Z'),
  );

  const committed = await store.commit({
    expectedRevision: 0,
    operationId: 'qa:2026.12.11-rc01',
    kind: 'candidate-published',
    version: VERSION,
    sourceCommit: source,
    artifacts: [BUNDLE, IMAGE_ARTIFACT],
  });

  const manifest = buildStackRcPayload(
    {
      product: PRODUCT,
      version: VERSION,
      sourceCommit: source,
      bundle: {
        kind: 'package',
        name: BUNDLE.name,
        file: BUNDLE.name,
        digest: BUNDLE.digest,
        uri: BUNDLE.uri,
      },
      image: {
        kind: 'oci',
        name: IMAGE_NAME,
        digest: IMAGE_DIGEST,
        uri: IMAGE_NAME,
      },
    },
    { basedOn: BASED_ON, timestamp: TIMESTAMP },
  );
  const key = rcManifestKey(PRODUCT, VERSION);
  await transport.putIfAbsent(key, serializeRcManifest(manifest));

  const result = await planStandardRelease(
    {
      product: PRODUCT,
      ref: 'main',
      repo,
      commit: merge,
      date: '2026-12-11',
    },
    { transport },
  );

  assert.equal(result.auditedCommit, merge);
  assert.equal(result.sourceCommit, source);
  assert.equal(result.resolution.ref, 'main');
  assert.equal(result.resolution.sourceCommit, source);
  assert.equal(result.resolution.version, VERSION);
  assert.equal(result.resolution.candidateDigest, committed.record.digest);
  assert.equal(result.runtimeBasis.sourceCommit, source);
  assert.equal(result.runtimeBasis.replay, true);
  assert.equal(result.runtimeBasis.image, `${IMAGE_NAME}@${IMAGE_DIGEST}`);
});
