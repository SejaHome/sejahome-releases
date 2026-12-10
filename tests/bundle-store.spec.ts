import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { test } from 'node:test';

import {
  BundleIntegrityError,
  BundleStoreError,
  CandidateBundleStore,
  bundleDigest,
  bundleKey,
  bundleReference,
} from '../src/bundle-store.js';
import { S3ConditionalStore } from '../src/s3-store.js';

type Request = { method: string; url: string; headers: IncomingMessage['headers']; body: Buffer };

async function minioFake() {
  const objects = new Map<string, Buffer>();
  const requests: Request[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, headers: req.headers, body });
      if (req.method === 'GET') {
        const object = objects.get(url);
        if (object === undefined) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { etag: `"${createHash('sha256').update(object).digest('hex')}"` });
        res.end(object);
        return;
      }
      if (req.method === 'PUT') {
        if (req.headers['if-none-match'] === '*' && objects.has(url)) {
          res.writeHead(412).end();
          return;
        }
        objects.set(url, body);
        res.writeHead(200, { etag: `"${createHash('sha256').update(body).digest('hex')}"` });
        res.end();
        return;
      }
      res.writeHead(405).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('porta indisponível');
  const store = new S3ConditionalStore({
    endpoint: `http://127.0.0.1:${address.port}`, bucket: 'bucket',
    accessKey: 'AK-FIXTURE', secretKey: 'SK-FIXTURE',
  }, () => new Date('2026-12-10T12:00:00.000Z'));
  return { server, objects, requests, store };
}

const BUNDLE = Buffer.from('conteúdo tar do bundle candidato');
const DIGEST = bundleDigest(BUNDLE);
const HEX = DIGEST.slice('sha256:'.length);
const KEY = `artifacts/produto-exemplo/bundles/sha256/${HEX}.tar`;

test('grava na chave aprovada com PUT condicional e reentrada confere o hash', async (t) => {
  const { server, objects, requests, store } = await minioFake();
  t.after(() => server.close());
  const bundles = new CandidateBundleStore(store, 'produto-exemplo');

  const first = await bundles.store(BUNDLE, DIGEST);
  assert.equal(first.created, true);
  assert.deepEqual(first.reference, { product: 'produto-exemplo', key: KEY, digest: DIGEST, size: BUNDLE.length });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.method, 'PUT');
  assert.equal(requests[0]?.url, `/bucket/${KEY}`);
  assert.equal(requests[0]?.headers['if-none-match'], '*');
  assert.deepEqual(objects.get(`/bucket/${KEY}`), BUNDLE);

  const again = await bundles.store(BUNDLE);
  assert.equal(again.created, false);
  assert.deepEqual(again.reference, first.reference);
  assert.deepEqual(requests.map((item) => item.method), ['PUT', 'PUT', 'GET']);
  assert.equal(requests[2]?.url, `/bucket/${KEY}`);

  const verified = await bundles.verify(DIGEST);
  assert.deepEqual(verified, first.reference);
  assert.equal(requests.at(-1)?.method, 'GET');
});

test('conteúdo divergente ou ausente falha e preserva o objeto existente', async (t) => {
  const { server, objects, requests, store } = await minioFake();
  t.after(() => server.close());
  const bundles = new CandidateBundleStore(store, 'produto-exemplo');
  const path = `/bucket/${KEY}`;

  await assert.rejects(bundles.verify(DIGEST), (error: unknown) =>
    error instanceof BundleIntegrityError && /ausente/.test(error.message));
  assert.equal(requests.at(-1)?.method, 'GET');

  objects.set(path, Buffer.from('adulterado'));
  await assert.rejects(bundles.store(BUNDLE), (error: unknown) =>
    error instanceof BundleIntegrityError && /diverge/.test(error.message));
  await assert.rejects(bundles.verify(DIGEST), (error: unknown) =>
    error instanceof BundleIntegrityError && /diverge/.test(error.message));
  assert.deepEqual(objects.get(path), Buffer.from('adulterado'));
  assert.ok(requests.every((item) => item.method !== 'DELETE'));
});

test('entrada inválida é recusada antes de qualquer escrita', async (t) => {
  const { server, requests, store } = await minioFake();
  t.after(() => server.close());
  const bundles = new CandidateBundleStore(store, 'produto-exemplo');

  await assert.rejects(bundles.store(BUNDLE, `sha256:${'0'.repeat(64)}`), (error: unknown) =>
    error instanceof BundleIntegrityError && /digest informado/.test(error.message));
  await assert.rejects(bundles.store(Buffer.alloc(0)), BundleStoreError);
  await assert.rejects(bundles.verify('sha256:abc'), BundleStoreError);
  assert.throws(() => new CandidateBundleStore(store, 'Produto'), /produto inválido/);
  assert.throws(() => bundleKey('produto-exemplo', `${DIGEST}0`), /digest inválido/);
  assert.equal(requests.length, 0);
});

test('referência é estável e independente de versão ou release', () => {
  const a = bundleReference('produto-exemplo', DIGEST, BUNDLE.length);
  const b = bundleReference('produto-exemplo', DIGEST, BUNDLE.length);
  assert.deepEqual(a, b);
  assert.equal(a.key, KEY);
  assert.equal(bundleKey('produto-exemplo', DIGEST), KEY);
  assert.throws(() => bundleReference('produto-exemplo', DIGEST, -1), BundleStoreError);
});
