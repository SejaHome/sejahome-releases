import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  HistoryStore,
  type ConditionalStore,
  type HistoryArtifact,
  type StoredObject,
  sameArtifacts,
} from '../src/history.js';
import { validateProductManifest } from '../src/product.js';
import { ReleaseFlow, ReleaseFlowError } from '../src/release-flow.js';
import { S3ConditionalStore } from '../src/s3-store.js';
import type { StateRecord } from '../src/state-machine.js';

const COMMIT = 'b'.repeat(40);
const ARTIFACTS: HistoryArtifact[] = [
  { kind: 'package', name: 'app.tar', uri: 'minio://app/rc/app.tar', digest: `sha256:${'a'.repeat(64)}` },
  { kind: 'oci', name: 'app', digest: `sha256:${'c'.repeat(64)}` },
];
const NOW = new Date('2026-12-15T12:00:00.000Z');

class MemoryStore implements ConditionalStore {
  readonly map = new Map<string, StoredObject>();
  private counter = 0;
  async get(key: string) { return this.map.get(key) ?? null; }
  async putIfAbsent(key: string, data: Buffer) {
    if (this.map.has(key)) return 'exists' as const;
    return this.put(key, data);
  }
  async putIfMatch(key: string, data: Buffer, etag: string) {
    const current = this.map.get(key);
    if (!current || current.etag !== etag) return 'conflict' as const;
    return this.put(key, data);
  }
  private put(key: string, data: Buffer) {
    const value = { data: Buffer.from(data), etag: `"${++this.counter}"` };
    this.map.set(key, value);
    return value;
  }
}

function stable(): StateRecord {
  return {
    state: 'PRODUCTION_PREPARED',
    product: 'app',
    version: '2026.12.01',
    commit: COMMIT,
    artifacts: ARTIFACTS.map((item) => ({ name: item.name, digest: item.digest })),
  };
}

function authorization(candidateDigest: string) {
  return {
    candidateDigest,
    sourceCommit: COMMIT,
    reference: 'github:pr/42',
    artifacts: ARTIFACTS,
  };
}

function flow(store: ConditionalStore = new MemoryStore()) {
  return new ReleaseFlow(new HistoryStore(store, 'app', () => NOW), () => NOW);
}

test('PR valida o contrato sem gravar histórico', () => {
  const store = new MemoryStore();
  const dir = mkdtempSync(join(tmpdir(), 'flow-pr-'));
  try {
    writeFileSync(join(dir, 'AGENTS.md'), '- Repositório: fixture\n- Categoria: repository\n');
    validateProductManifest({ schema: 1 }, { repoDir: dir });
    assert.equal(store.map.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('QA registra candidate após verificação, com CAS', async () => {
  let verified = 0;
  const store = new MemoryStore();
  const result = await flow(store).candidate({
    version: '2026.12.01-rc01', sourceCommit: COMMIT, operationId: 'qa-1',
    artifacts: ARTIFACTS, verify: async () => { verified += 1; },
  });
  assert.equal(verified, 1);
  assert.equal(result.head.revision, 1);
  assert.equal(result.record.event.kind, 'candidate-published');
  assert.equal(sameArtifacts(result.record.event.artifacts, ARTIFACTS), true);
});

test('repositório sem artefatos registra candidate vazio proporcionalmente', async () => {
  const result = await flow().candidate({
    version: '2026.12.01-rc01', sourceCommit: COMMIT, operationId: 'qa-empty', artifacts: [],
  });
  assert.equal(result.head.revision, 1);
  assert.deepEqual(result.record.event.artifacts, []);
});

test('MAIN promove com autorização e os mesmos digests, sem novo artefato', async () => {
  const store = new MemoryStore();
  const release = flow(store);
  const candidate = await release.candidate({
    version: '2026.12.01-rc01', sourceCommit: COMMIT, operationId: 'qa-1', artifacts: ARTIFACTS,
  });
  const final = await release.promote({
    candidateDigest: candidate.record.digest,
    authorization: authorization(candidate.record.digest),
    stable: stable(),
    now: NOW,
  });
  assert.equal(final.record.event.kind, 'final-published');
  assert.equal(final.record.event.version, '2026.12.01');
  assert.equal(sameArtifacts(final.record.event.artifacts, ARTIFACTS), true);
  assert.equal(final.record.event.authorization?.reference, 'github:pr/42');
  assert.equal((await new HistoryStore(store, 'app').verify()).length, 2);
});

test('promoção é bloqueada por commit, conteúdo, autorização, vencimento ou candidate ausente', async () => {
  const store = new MemoryStore();
  const release = flow(store);
  const candidate = await release.candidate({
    version: '2026.12.01-rc01', sourceCommit: COMMIT, operationId: 'qa-1', artifacts: ARTIFACTS,
  });
  const digest = candidate.record.digest;
  const cases = [
    { authorization: { ...authorization(digest), sourceCommit: 'f'.repeat(40) } },
    { authorization: { ...authorization(digest), artifacts: [...ARTIFACTS, { kind: 'oci', name: 'x', digest: `sha256:${'e'.repeat(64)}` }] } },
    { authorization: { ...authorization(digest), reference: ' ' } },
    { stable: { ...stable(), state: 'BUILT' as const } },
    { now: new Date('2027-01-05T12:00:00.000Z') },
  ];
  for (const change of cases) {
    await assert.rejects(release.promote({
      candidateDigest: digest, authorization: authorization(digest), stable: stable(), now: NOW, ...change,
    }), ReleaseFlowError);
  }
  await assert.rejects(release.promote({
    candidateDigest: `sha256:${'0'.repeat(64)}`, authorization: authorization(`sha256:${'0'.repeat(64)}`),
    stable: stable(), now: NOW,
  }), ReleaseFlowError);
  assert.equal((await new HistoryStore(store, 'app').verify()).length, 1);
});

test('retry de MAIN devolve o final já registrado sem duplicar histórico', async () => {
  const store = new MemoryStore();
  const release = flow(store);
  const candidate = await release.candidate({
    version: '2026.12.01-rc01', sourceCommit: COMMIT, operationId: 'qa-1', artifacts: ARTIFACTS,
  });
  const request = {
    candidateDigest: candidate.record.digest,
    authorization: authorization(candidate.record.digest),
    stable: stable(),
    now: NOW,
  };
  const first = await release.promote(request);
  const retry = await release.promote(request);
  assert.equal(first.created, true);
  assert.equal(retry.created, false);
  assert.equal(retry.record.digest, first.record.digest);
  assert.equal(retry.head.revision, first.head.revision);
  await assert.rejects(release.promote({ ...request, now: new Date('2027-01-05T12:00:00.000Z') }),
    ReleaseFlowError);
  assert.equal((await new HistoryStore(store, 'app').verify()).length, 2);
});

test('mesma referência de autorização para pedido diferente é rejeitada', async () => {
  const store = new MemoryStore();
  const release = flow(store);
  const candidate = await release.candidate({
    version: '2026.12.01-rc01', sourceCommit: COMMIT, operationId: 'qa-1', artifacts: ARTIFACTS,
  });
  await release.promote({
    candidateDigest: candidate.record.digest,
    authorization: authorization(candidate.record.digest),
    stable: stable(), now: NOW,
  });
  const other = await release.candidate({
    version: '2026.12.01-rc02', sourceCommit: COMMIT, operationId: 'qa-2', artifacts: ARTIFACTS,
  });
  await assert.rejects(release.promote({
    candidateDigest: other.record.digest,
    authorization: authorization(other.record.digest),
    stable: stable(), now: NOW,
  }), ReleaseFlowError);
  await assert.rejects(release.promote({
    candidateDigest: candidate.record.digest,
    authorization: authorization(candidate.record.digest),
    stable: { ...stable(), version: '2026.12.02' }, now: NOW,
  }), ReleaseFlowError);
  assert.equal((await new HistoryStore(store, 'app').verify()).length, 3);
});

test('integra HistoryStore, S3ConditionalStore e validatePromotion no mesmo fluxo', async (t) => {
  const objects = new Map<string, { data: Buffer; etag: string }>();
  let serial = 0;
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const key = decodeURIComponent((req.url ?? '').replace('/bucket/', ''));
      requests.push(`${req.method} ${key} inm=${String(req.headers['if-none-match'] ?? '')} im=${String(req.headers['if-match'] ?? '')}`);
      const body = Buffer.concat(chunks);
      const current = objects.get(key);
      if (req.method === 'GET') {
        if (!current) { res.writeHead(404).end(); return; }
        res.writeHead(200, { etag: `"${current.etag}"` }).end(current.data);
        return;
      }
      if (req.method === 'PUT') {
        if (req.headers['if-none-match'] === '*' && current) { res.writeHead(412).end(); return; }
        const expected = String(req.headers['if-match'] ?? '').replace(/^"|"$/g, '');
        if (req.headers['if-match'] && (!current || current.etag !== expected)) {
          res.writeHead(412).end(); return;
        }
        const etag = String(++serial);
        objects.set(key, { data: body, etag });
        res.writeHead(200, { etag: `"${etag}"` }).end();
        return;
      }
      res.writeHead(405).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('porta indisponível');
  const transport = new S3ConditionalStore({
    endpoint: `http://127.0.0.1:${address.port}`, bucket: 'bucket',
    accessKey: 'AK-FIXTURE', secretKey: 'SK-FIXTURE',
  }, () => NOW);
  const history = new HistoryStore(transport, 'app', () => NOW);
  const release = new ReleaseFlow(history, () => NOW);
  const candidate = await release.candidate({
    version: '2026.12.01-rc01', sourceCommit: COMMIT, operationId: 'qa-1', artifacts: ARTIFACTS,
  });
  const final = await release.promote({
    candidateDigest: candidate.record.digest,
    authorization: authorization(candidate.record.digest),
    stable: stable(), now: NOW,
  });
  assert.equal(final.head.revision, 2);
  assert.equal((await history.verify()).length, 2);
  assert.ok(objects.has('releases-v1/app/head.json'));
  assert.ok([...objects.keys()].some((key) => key.startsWith('releases-v1/app/records/')));
  assert.ok(requests.some((line) => line.includes('inm=*')));
  assert.ok(requests.some((line) => line.includes('im="')));
});
