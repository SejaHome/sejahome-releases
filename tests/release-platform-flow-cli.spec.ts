import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  REAL_FLOW_ADAPTERS,
  runFlowCandidate,
  runFlowPromotion,
  s3ConditionalStore,
  type FlowAdapters,
  type FlowContext,
} from '../cli/release-platform.js';
import {
  HistoryStore,
  type ConditionalStore,
  type HistoryArtifact,
  type StoredObject,
} from '../src/history.js';
import {
  fileDevMetadata,
  type DestinationLock,
  type DevSyncWorker,
} from '../src/dev-reference-sync.js';
import { readInstalledVersion, writeInstalledVersion } from '../src/installed-version.js';
import type { PromotionAuthorization } from '../src/promotion.js';
import { S3ConditionalStore } from '../src/s3-store.js';

const COMMIT = 'b'.repeat(40);
const NOW = new Date('2026-12-15T12:00:00.000Z');
const PUBLISHED: HistoryArtifact = {
  kind: 'package',
  name: 'app.tar',
  uri: 'minio://app/rc/app.tar',
  digest: `sha256:${'a'.repeat(64)}`,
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
  const dir = mkdtempSync(join(tmpdir(), 'flow-cli-repo-'));
  writeFileSync(join(dir, 'AGENTS.md'), `# Identidade\n\n- Repositório: ${product}\n- Categoria: tool\n`);
  writeFileSync(join(dir, 'distribution.yaml'), 'schema: 1\nmode: standard\n');
  return dir;
}

function makeBundle(content: string): { dir: string; digest: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'flow-cli-bundle-'));
  const file = join(dir, 'app.tar');
  writeFileSync(file, content);
  return { dir, digest: `sha256:${createHash('sha256').update(content).digest('hex')}`, file };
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

function promotionPlan(candidateDigest: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    product: 'app',
    version: '2026.12.09',
    sourceCommit: COMMIT,
    candidateDigest,
    artifacts: [PUBLISHED],
    ...overrides,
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

function candidateAdapters(store: ConditionalStore, out: { text: string }): FlowAdapters {
  return {
    openStore: () => store,
    verifyPublished: () => () => {},
    now: () => NOW,
    write: (text) => { out.text += text; },
  };
}

const DEV_COMMIT = 'd'.repeat(40);
const DEV_RUNTIME_DIGEST = `sha256:${'9'.repeat(64)}`;

/** Worker DEV mínimo: metadado real em disco e lock injetado pelo teste. */
function makeDevWorker(lock: DestinationLock): {
  readonly dir: string;
  readonly file: string;
  readonly worker: DevSyncWorker;
} {
  const dir = mkdtempSync(join(tmpdir(), 'flow-cli-dev-'));
  const file = join(dir, 'version.json');
  writeInstalledVersion(file, {
    schema: 1,
    environment: 'dev',
    version: '2026.12.11+dev',
    commit: DEV_COMMIT,
    artifacts: [{ name: 'runtime', digest: DEV_RUNTIME_DIGEST }],
    installedAt: '2026-12-10T10:00:00Z',
  });
  return { dir, file, worker: { id: 'worker-dev', lock, metadata: fileDevMetadata(file) } };
}

for (const busy of [false, true]) {
  test(`candidate reconcilia DEV sem invalidar registro (lock ocupado: ${busy})`, async (t) => {
    const repo = makeRepo();
    const store = new MemoryStore();
    const out = { text: '' };
    let released = false;
    const dev = makeDevWorker({
      acquire: async () => busy ? null : { release: async () => { released = true; } },
    });
    t.after(() => {
      rmSync(repo, { recursive: true, force: true });
      rmSync(dev.dir, { recursive: true, force: true });
    });
    const plan = writePlan(repo, 'candidate.json', candidatePlan());
    await runFlowCandidate(['--plan', plan, '--repo', repo], {
      ...candidateAdapters(store, out),
      devReference: () => [dev.worker],
    });
    const [event] = await new HistoryStore(store, 'app').verify();
    const installed = readInstalledVersion(dev.file);
    assert.equal(event?.kind, 'candidate-published');
    assert.equal(installed?.commit, DEV_COMMIT);
    assert.equal(installed?.devReference?.version ?? null, busy ? null : event?.version);
    assert.equal(released, !busy);
    assert.match(out.text, busy ? /referência DEV pendente: worker-dev: lock-busy/ : /atualizada em worker-dev/);
  });
}

test('candidate confere o bundle local e registra pelo transporte injetado', async (t) => {
  const repo = makeRepo();
  const bundle = makeBundle('conteudo-qa');
  const out = { text: '' };
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(bundle.dir, { recursive: true, force: true });
  });
  const plan = writePlan(repo, 'candidate.json', candidatePlan({
    artifacts: [{ ...PUBLISHED, file: 'app.tar', digest: bundle.digest }],
  }));
  const store = new MemoryStore();
  await runFlowCandidate(['--plan', plan, '--repo', repo, '--bundle', bundle.dir], candidateAdapters(store, out));
  const history = new HistoryStore(store, 'app');
  const events = await history.verify();
  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, 'candidate-published');
  assert.equal(events[0]?.artifacts[0]?.digest, bundle.digest);
  assert.equal(events[0]?.artifacts.some((item) => 'file' in item), false);
  assert.match(out.text, /candidate registrado: app 2026\.12\.09-rc01/);
});

test('candidate publicado sem verificador é recusado e não grava', async (t) => {
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const plan = writePlan(repo, 'candidate.json', candidatePlan());
  const store = new MemoryStore();
  await assert.rejects(
    runFlowCandidate(['--plan', plan, '--repo', repo], {
      openStore: () => store,
      now: () => NOW,
      write: () => {},
    }),
    /verificador autorizado do objeto publicado/,
  );
  assert.equal(store.map.size, 0);
});

test('candidate entrega o verificador injetado para artefato publicado', async (t) => {
  const repo = makeRepo();
  const out = { text: '' };
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const plan = writePlan(repo, 'candidate.json', candidatePlan());
  const store = new MemoryStore();
  const verified: string[] = [];
  await runFlowCandidate(['--plan', plan, '--repo', repo], {
    openStore: () => store,
    verifyPublished: () => (artifact) => { verified.push(artifact.name); },
    now: () => NOW,
    write: (text) => { out.text += text; },
  });
  assert.deepEqual(verified, ['app.tar']);
  assert.equal((await new HistoryStore(store, 'app').verify()).length, 1);
});

test('produto divergente da receita é recusado antes de abrir o transporte', async (t) => {
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const plan = writePlan(repo, 'candidate.json', candidatePlan({ product: 'outro' }));
  let opened = false;
  await assert.rejects(
    runFlowCandidate(['--plan', plan, '--repo', repo], {
      openStore: () => {
        opened = true;
        return new MemoryStore();
      },
      now: () => NOW,
      write: () => {},
    }),
    /plano declara produto outro, mas a receita identifica app/,
  );
  assert.equal(opened, false);
});

test('promoção sem fonte externa de autorização falha fechada e não grava', async (t) => {
  const repo = makeRepo();
  const out = { text: '' };
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const store = new MemoryStore();
  const candidate = writePlan(repo, 'candidate.json', candidatePlan());
  await runFlowCandidate(['--plan', candidate, '--repo', repo], candidateAdapters(store, out));
  const digest = (await new HistoryStore(store, 'app').verify())[0];
  assert.ok(digest);
  const final = writePlan(repo, 'final.json', promotionPlan(`sha256:${'0'.repeat(64)}`));
  await assert.rejects(
    runFlowPromotion(['--plan', final, '--repo', repo], {
      openStore: () => store,
      now: () => NOW,
      write: () => {},
    }),
    /fonte externa já verificada/,
  );
  assert.equal((await new HistoryStore(store, 'app').readHead())?.head.revision, 1);
});

test('promoção não aceita arquivo de autorização do checkout pela CLI', async (t) => {
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const approval = writePlan(repo, 'approval.json', authorization(`sha256:${'0'.repeat(64)}`));
  const plan = writePlan(repo, 'final.json', promotionPlan(`sha256:${'0'.repeat(64)}`));
  await assert.rejects(
    runFlowPromotion(['--plan', plan, '--repo', repo, '--authorization', approval], {
      openStore: () => new MemoryStore(),
      now: () => NOW,
      write: () => {},
    }),
    /Unknown option '--authorization'/,
  );
});

test('promoção com autorização externa injetada conserva os artefatos', async (t) => {
  const repo = makeRepo();
  const out = { text: '' };
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const store = new MemoryStore();
  const candidate = writePlan(repo, 'candidate.json', candidatePlan());
  await runFlowCandidate(['--plan', candidate, '--repo', repo], candidateAdapters(store, out));
  const candidateDigest = (await new HistoryStore(store, 'app').readHead())?.head.record;
  assert.ok(candidateDigest);
  const final = writePlan(repo, 'final.json', promotionPlan(candidateDigest));
  const contextSeen: FlowContext[] = [];
  await runFlowPromotion(['--plan', final, '--repo', repo], {
    openStore: (context) => {
      contextSeen.push(context);
      return store;
    },
    authorization: (context) => {
      contextSeen.push(context);
      return authorization(candidateDigest);
    },
    now: () => NOW,
    write: (text) => { out.text += text; },
  });
  const history = new HistoryStore(store, 'app');
  const events = await history.verify();
  assert.equal(events.length, 2);
  assert.equal(events[1]?.kind, 'final-published');
  assert.equal(events[1]?.version, '2026.12.09');
  assert.deepEqual(events[1]?.artifacts, events[0]?.artifacts);
  assert.equal(events[1]?.authorization?.reference, 'github:environment/main#review-7');
  assert.equal(contextSeen.every((context) => context.product === 'app'), true);
  assert.match(out.text, /promoção registrada: app 2026\.12\.09/);
});

test('candidate real encadeia promoção sem o bundle local e exige autorização injetada', async (t) => {
  const repo = makeRepo();
  const bundle = makeBundle('conteudo-promovido');
  const out = { text: '' };
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(bundle.dir, { recursive: true, force: true });
  });
  const store = new MemoryStore();
  const candidate = writePlan(repo, 'candidate.json', candidatePlan({
    artifacts: [{ ...PUBLISHED, file: 'app.tar', digest: bundle.digest }],
  }));
  await runFlowCandidate(['--plan', candidate, '--repo', repo, '--bundle', bundle.dir], candidateAdapters(store, out));

  const history = new HistoryStore(store, 'app');
  const candidateEvent = (await history.verify())[0];
  assert.ok(candidateEvent);
  const candidateDigest = (await history.readHead())?.head.record;
  assert.ok(candidateDigest);
  assert.equal(candidateEvent.artifacts[0]?.digest, bundle.digest);

  rmSync(bundle.dir, { recursive: true, force: true });
  const final = writePlan(repo, 'final.json', promotionPlan(candidateDigest, {
    artifacts: candidateEvent.artifacts,
  }));

  await assert.rejects(
    runFlowPromotion(['--plan', final, '--repo', repo], {
      openStore: () => store,
      now: () => NOW,
      write: () => {},
    }),
    /fonte externa já verificada/,
  );
  assert.equal((await history.readHead())?.head.revision, 1);

  const contextSeen: FlowContext[] = [];
  await runFlowPromotion(['--plan', final, '--repo', repo], {
    openStore: (context) => {
      contextSeen.push(context);
      return store;
    },
    authorization: () => ({
      ...authorization(candidateDigest),
      artifacts: candidateEvent.artifacts,
    }),
    now: () => NOW,
    write: (text) => { out.text += text; },
  });

  const events = await history.verify();
  assert.equal(events.length, 2);
  assert.equal(events[0]?.kind, 'candidate-published');
  assert.equal(events[1]?.kind, 'final-published');
  assert.deepEqual(events[1]?.artifacts, candidateEvent.artifacts);
  assert.equal(events[1]?.authorization?.candidateDigest, candidateDigest);
  assert.equal(contextSeen.every((context) => context.product === 'app'), true);
  assert.match(out.text, /promoção registrada: app 2026\.12\.09/);
});

test('modo real sem adaptador falha fechado no candidate e na promoção', async (t) => {
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const candidate = writePlan(repo, 'candidate.json', candidatePlan());
  await assert.rejects(
    runFlowCandidate(['--plan', candidate, '--repo', repo], REAL_FLOW_ADAPTERS),
    /adaptador autorizado ausente/,
  );
  const final = writePlan(repo, 'final.json', promotionPlan(`sha256:${'a'.repeat(64)}`));
  await assert.rejects(
    runFlowPromotion(['--plan', final, '--repo', repo], REAL_FLOW_ADAPTERS),
    /fonte externa já verificada/,
  );
});

test('fonte S3 só é construída com configuração explícita', () => {
  const store = s3ConditionalStore({
    endpoint: 'http://127.0.0.1:9000',
    bucket: 'historico-fixture',
    accessKey: 'AK-FIXTURE',
    secretKey: 'SK-FIXTURE',
  }, () => NOW);
  assert.equal(store instanceof S3ConditionalStore, true);
  assert.throws(
    () => s3ConditionalStore({
      endpoint: 'http://127.0.0.1:9000',
      bucket: 'historico-fixture',
      accessKey: '',
      secretKey: '',
    }),
    /credenciais ausentes/,
  );
});
