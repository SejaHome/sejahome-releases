import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createOfficialFlowAdapters } from '../cli/official-flow-adapters.js';
import {
  runFlowCandidate,
  runFlowPromotion,
  type FlowContext,
} from '../cli/release-platform.js';
import {
  HistoryStore,
  type ConditionalStore,
  type HistoryArtifact,
  type StoredObject,
} from '../src/history.js';
import type { PromotionAuthorization } from '../src/promotion.js';
import { S3ConditionalStore, type S3ConditionalConfig } from '../src/s3-store.js';

const COMMIT = 'b'.repeat(40);
const NOW = new Date('2026-12-15T12:00:00.000Z');
const PUBLISHED: HistoryArtifact = {
  kind: 'package',
  name: 'app.tar',
  uri: 'minio://app/rc/app.tar',
  digest: `sha256:${'a'.repeat(64)}`,
};
const S3_CONFIG: S3ConditionalConfig = {
  endpoint: 'http://127.0.0.1:9000',
  bucket: 'historico-fixture',
  accessKey: 'AK-FIXTURE',
  secretKey: 'SK-FIXTURE',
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

function makeRepo(product = 'app'): string {
  const dir = mkdtempSync(join(tmpdir(), 'official-adapters-repo-'));
  writeFileSync(join(dir, 'AGENTS.md'), `# Identidade\n\n- Repositório: ${product}\n- Categoria: tool\n`);
  writeFileSync(join(dir, 'distribution.yaml'), 'schema: 1\nmode: standard\n');
  return dir;
}

function writePlan(dir: string, name: string, value: unknown): string {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(value));
  return file;
}

function candidatePlan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    product: 'app',
    version: '2026.12.09-rc01',
    sourceCommit: COMMIT,
    artifacts: [PUBLISHED],
    ...overrides,
  };
}

function promotionPlan(candidateDigest: string): Record<string, unknown> {
  return {
    schema: 1,
    product: 'app',
    version: '2026.12.09',
    sourceCommit: COMMIT,
    candidateDigest,
    artifacts: [PUBLISHED],
  };
}

function authorization(candidateDigest: string): PromotionAuthorization {
  return {
    candidateDigest,
    sourceCommit: COMMIT,
    reference: 'github:environment/main#review-7',
    artifacts: [PUBLISHED],
  };
}

const CONTEXT: FlowContext = {
  product: 'app',
  repoDir: '/tmp/app',
  plan: {
    schema: 1,
    product: 'app',
    version: '2026.12.09-rc01',
    sourceCommit: COMMIT,
    artifacts: [PUBLISHED],
  },
};

test('fábrica compõe store S3 e encaminha adaptadores explícitos sem rede', () => {
  const out = { text: '' };
  const approved = authorization(`sha256:${'c'.repeat(64)}`);
  const verified: string[] = [];
  const adapters = createOfficialFlowAdapters({
    store: S3_CONFIG,
    now: () => NOW,
    write: (text) => { out.text += text; },
    authorization: () => approved,
    verifyPublished: () => (artifact) => { verified.push(artifact.name); },
    devReference: () => [],
  });

  // Construir o store não abre conexão; nenhum get/put é chamado aqui.
  const store = adapters.openStore(CONTEXT);
  assert.equal(store instanceof S3ConditionalStore, true);
  assert.equal(adapters.now?.(), NOW);
  assert.equal(adapters.authorization?.(CONTEXT), approved);
  const verifier = adapters.verifyPublished?.(CONTEXT);
  assert.equal(typeof verifier, 'function');
  verifier?.(PUBLISHED);
  assert.deepEqual(verified, ['app.tar']);
  assert.deepEqual(adapters.devReference?.(CONTEXT), []);
  adapters.write?.('ok');
  assert.equal(out.text, 'ok');
});

test('fábrica sem fontes externas omite adaptadores e delega a falha fechada', () => {
  const adapters = createOfficialFlowAdapters({ store: S3_CONFIG });
  assert.equal(adapters.authorization, undefined);
  assert.equal(adapters.verifyPublished, undefined);
  assert.equal(adapters.devReference, undefined);
  assert.equal(adapters.write, undefined);
  assert.equal(adapters.openStore(CONTEXT) instanceof S3ConditionalStore, true);
});

test('fábrica recusa credencial ausente antes de qualquer operação', () => {
  assert.throws(
    () => createOfficialFlowAdapters({
      store: { ...S3_CONFIG, accessKey: '', secretKey: '' },
    }),
    /credenciais ausentes/,
  );
});

test('promoção sem autorização injetada falha fechada antes de abrir o store', async (t) => {
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const adapters = createOfficialFlowAdapters({ store: S3_CONFIG });
  const plan = writePlan(repo, 'final.json', promotionPlan(`sha256:${'0'.repeat(64)}`));
  await assert.rejects(
    runFlowPromotion(['--plan', plan, '--repo', repo], adapters),
    /fonte externa já verificada/,
  );
});

test('candidate sem verificador injetado falha fechada sem gravar', async (t) => {
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const memory = new MemoryStore();
  const adapters = createOfficialFlowAdapters({ store: S3_CONFIG, now: () => NOW });
  const plan = writePlan(repo, 'candidate.json', candidatePlan({ artifacts: [PUBLISHED] }));
  await assert.rejects(
    runFlowCandidate(['--plan', plan, '--repo', repo], {
      ...adapters,
      openStore: () => memory,
    }),
    /verificador autorizado do objeto publicado/,
  );
  assert.equal(memory.map.size, 0);
});

test('fábrica encadeia candidate e promoção com autorização e verificador explícitos', async (t) => {
  const repo = makeRepo();
  const out = { text: '' };
  const verified: string[] = [];
  const memory = new MemoryStore();
  let candidateDigest = '';
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  const adapters = createOfficialFlowAdapters({
    store: S3_CONFIG,
    now: () => NOW,
    write: (text) => { out.text += text; },
    verifyPublished: () => (artifact) => { verified.push(artifact.name); },
    authorization: () => authorization(candidateDigest),
  });
  const memoryAdapters = { ...adapters, openStore: () => memory };

  const candidate = writePlan(repo, 'candidate.json', candidatePlan());
  await runFlowCandidate(['--plan', candidate, '--repo', repo], memoryAdapters);

  const history = new HistoryStore(memory, 'app');
  const candidateEvent = (await history.verify())[0];
  assert.ok(candidateEvent);
  candidateDigest = (await history.readHead())?.head.record ?? '';
  assert.notEqual(candidateDigest, '');

  const final = writePlan(repo, 'final.json', promotionPlan(candidateDigest));
  await runFlowPromotion(['--plan', final, '--repo', repo], memoryAdapters);

  const events = await history.verify();
  assert.equal(events.length, 2);
  assert.equal(events[1]?.kind, 'final-published');
  assert.deepEqual(events[1]?.artifacts, candidateEvent.artifacts);
  assert.equal(events[1]?.authorization?.candidateDigest, candidateDigest);
  assert.deepEqual(verified, ['app.tar']);
  assert.match(out.text, /candidate registrado: app 2026\.12\.09-rc01/);
  assert.match(out.text, /promoção registrada: app 2026\.12\.09/);
});
