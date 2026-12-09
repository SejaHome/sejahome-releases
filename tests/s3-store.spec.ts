import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { test } from 'node:test';

import { S3ConditionalError, S3ConditionalStore } from '../src/s3-store.js';

type Mode = 'ok' | 'exists' | 'conflict' | 'denied';
type Captured = { method: string; url: string; headers: IncomingMessage['headers']; body: Buffer };

async function serverFor(mode: () => Mode) {
  const captured: Captured[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      captured.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      if (mode() === 'denied') {
        res.writeHead(403, { 'content-type': 'application/xml' });
        res.end('<Error><Code>AccessDenied</Code></Error>');
        return;
      }
      if (req.method === 'GET' && req.url === '/bucket/objeto') {
        res.writeHead(200, { etag: '"abc"' });
        res.end('ok');
        return;
      }
      if (req.method === 'GET' && req.url === '/bucket/ausente') {
        res.writeHead(404).end();
        return;
      }
      if (req.method === 'PUT') {
        if (mode() === 'exists' || mode() === 'conflict') {
          res.writeHead(412, { 'content-type': 'application/xml' });
          res.end('<Error><Code>PreconditionFailed</Code></Error>');
          return;
        }
        res.writeHead(200, { etag: '"novo"' });
        res.end();
        return;
      }
      res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('porta indisponível');
  return { server, captured, port: address.port };
}

test('transporte envia precondições e mapeia respostas sem expor segredo', async (t) => {
  let mode: Mode = 'ok';
  const { server, captured, port } = await serverFor(() => mode);
  t.after(() => server.close());
  const store = new S3ConditionalStore({
    endpoint: `http://127.0.0.1:${port}`, bucket: 'bucket',
    accessKey: 'AK-FIXTURE', secretKey: 'SK-FIXTURE',
  }, () => new Date('2026-12-09T12:00:00.000Z'));

  const got = await store.get('objeto');
  assert.ok(got);
  assert.equal(got.data.toString(), 'ok');
  assert.equal(got.etag, 'abc');
  assert.equal(await store.get('ausente'), null);

  const absent = await store.putIfAbsent('novo', Buffer.from('x'));
  assert.ok(absent !== 'exists');
  assert.equal(absent.etag, 'novo');
  const put = captured.at(-1);
  assert.ok(put);
  assert.equal(put.headers['if-none-match'], '*');
  assert.equal(put.headers['x-amz-content-sha256'],
    createHash('sha256').update('x').digest('hex'));
  assert.match(String(put.headers.authorization), /^AWS4-HMAC-SHA256 Credential=AK-FIXTURE\//);
  assert.match(String(put.headers.authorization), /SignedHeaders=.*if-none-match/);
  assert.equal(put.body.toString(), 'x');
  assert.equal(put.headers['content-length'], '1');

  mode = 'exists';
  assert.equal(await store.putIfAbsent('novo', Buffer.from('x')), 'exists');
  mode = 'ok';

  const matched = await store.putIfMatch('objeto', Buffer.from('y'), 'abc');
  assert.ok(matched !== 'conflict');
  assert.equal(matched.etag, 'novo');
  const cas = captured.at(-1);
  assert.ok(cas);
  assert.equal(cas.headers['if-match'], '"abc"');
  assert.match(String(cas.headers.authorization), /SignedHeaders=.*if-match/);

  mode = 'conflict';
  assert.equal(await store.putIfMatch('objeto', Buffer.from('y'), 'abc'), 'conflict');
  mode = 'denied';
  await assert.rejects(store.get('objeto'), (error: unknown) =>
    error instanceof S3ConditionalError && error.status === 403);
});

test('configuração inválida é recusada antes de qualquer conexão', () => {
  const base = { bucket: 'bucket', accessKey: 'a', secretKey: 's' };
  assert.throws(() => new S3ConditionalStore({ ...base, endpoint: 'ftp://127.0.0.1' }), /http ou https/);
  assert.throws(() => new S3ConditionalStore({ ...base, endpoint: 'http://u:p@127.0.0.1' }), /credencial/);
  assert.throws(() => new S3ConditionalStore({ ...base, endpoint: 'http://127.0.0.1', bucket: 'A' }), /bucket/);
  assert.throws(() => new S3ConditionalStore({ ...base, endpoint: 'http://127.0.0.1', accessKey: '' }), /credenciais/);
});
