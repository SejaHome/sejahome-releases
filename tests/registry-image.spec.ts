import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { test } from 'node:test';

import {
  OCI_MANIFEST_ACCEPT,
  RegistryImageError,
  RegistryImageIntegrityError,
  parseRegistryImageReference,
  verifyRegistryImage,
} from '../src/registry-image.js';

const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';

type Captured = { method: string; url: string; headers: IncomingMessage['headers'] };

function digestOf(data: Buffer): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

async function fakeRegistry(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const requests: Captured[] = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    req.on('end', () => handler(req, res));
    req.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('porta indisponível');
  return { server, requests, port: address.port, endpoint: `http://127.0.0.1:${address.port}` };
}

test('verifica imagem publicada pelo hash dos bytes do manifesto', async (t) => {
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: OCI_MANIFEST }));
  const digest = digestOf(manifest);
  const { server, requests, port, endpoint } = await fakeRegistry((_req, res) => {
    res.writeHead(200, {
      'content-type': `${OCI_MANIFEST}; charset=utf-8`,
      'docker-content-digest': digest,
    });
    res.end(manifest);
  });
  t.after(() => server.close());

  const reference = `127.0.0.1:${port}/sejahome/releases@${digest}`;
  const verified = await verifyRegistryImage({ endpoint }, reference);

  assert.equal(verified.reference, reference);
  assert.equal(verified.digest, digest);
  assert.equal(verified.repository, 'sejahome/releases');
  assert.equal(verified.size, manifest.length);
  assert.equal(verified.mediaType, OCI_MANIFEST);

  assert.equal(requests.length, 1);
  const only = requests[0];
  assert.ok(only);
  assert.equal(only.method, 'GET');
  assert.equal(only.url, `/v2/sejahome/releases/manifests/${digest}`);
  assert.equal(only.headers.accept, OCI_MANIFEST_ACCEPT);
  assert.equal(only.headers.authorization, undefined);
});

test('aceita tag existente sem tratá-la como versão CalVer', async (t) => {
  const manifest = Buffer.from('{"schemaVersion":2}');
  const digest = digestOf(manifest);
  const { server, requests, port, endpoint } = await fakeRegistry((_req, res) => {
    res.writeHead(200, { 'content-type': OCI_MANIFEST });
    res.end(manifest);
  });
  t.after(() => server.close());

  const reference = `127.0.0.1:${port}/sejahome/runner:releases-estavel@${digest}`;
  const verified = await verifyRegistryImage({ endpoint }, reference);

  assert.equal(verified.digest, digest);
  assert.equal(requests[0]?.url, `/v2/sejahome/runner/manifests/${digest}`);
});

test('não segue redirecionamento e encerra a consulta', async (t) => {
  const { server, requests, port, endpoint } = await fakeRegistry((_req, res) => {
    res.writeHead(307, { location: 'https://outro.invalid/v2/x/manifests/sha256:0' });
    res.end();
  });
  t.after(() => server.close());

  const digest = `sha256:${'a'.repeat(64)}`;
  await assert.rejects(
    verifyRegistryImage({ endpoint }, `127.0.0.1:${port}/sejahome/releases@${digest}`),
    (error: unknown) => error instanceof RegistryImageError
      && error.status === 307
      && /redirecionamento/.test(error.message),
  );
  assert.equal(requests.length, 1);
});

test('recusa referência para Registry diferente antes de qualquer requisição', async (t) => {
  const { server, requests, endpoint } = await fakeRegistry((_req, res) => {
    res.writeHead(200, { 'content-type': OCI_MANIFEST });
    res.end('{}');
  });
  t.after(() => server.close());

  const digest = `sha256:${'b'.repeat(64)}`;
  await assert.rejects(
    verifyRegistryImage({ endpoint }, `registry.nao-autorizado.example/sejahome/releases@${digest}`),
    /Registry não autorizado/,
  );
  assert.equal(requests.length, 0);
});

test('recusa corpo cujo hash diverge do digest pedido', async (t) => {
  const requested = `sha256:${'c'.repeat(64)}`;
  const { server, endpoint } = await fakeRegistry((_req, res) => {
    res.writeHead(200, { 'content-type': OCI_MANIFEST });
    res.end('{"schemaVersion":2,"adulterado":true}');
  });
  t.after(() => server.close());

  await assert.rejects(
    verifyRegistryImage({ endpoint }, `sejahome/releases@${requested}`),
    (error: unknown) => error instanceof RegistryImageIntegrityError
      && /não corresponde ao digest/.test(error.message),
  );
});

test('recusa Docker-Content-Digest divergente e manifesto sem tipo conhecido', async (t) => {
  const manifest = Buffer.from('{"schemaVersion":2}');
  const digest = digestOf(manifest);
  let body = manifest;
  let header = `sha256:${'d'.repeat(64)}`;
  let type = OCI_MANIFEST;
  const { server, endpoint } = await fakeRegistry((_req, res) => {
    res.writeHead(200, { 'content-type': type, 'docker-content-digest': header });
    res.end(body);
  });
  t.after(() => server.close());

  await assert.rejects(
    verifyRegistryImage({ endpoint }, `sejahome/releases@${digest}`),
    RegistryImageIntegrityError,
  );

  header = digest;
  type = 'text/plain';
  await assert.rejects(
    verifyRegistryImage({ endpoint }, `sejahome/releases@${digest}`),
    /Content-Type de manifesto não reconhecido/,
  );

  type = OCI_MANIFEST;
  body = Buffer.from('{"outro":true}');
  await assert.rejects(
    verifyRegistryImage({ endpoint }, `sejahome/releases@${digest}`),
    RegistryImageIntegrityError,
  );
});

test('reporta status não-200 e valida a referência imutável', async (t) => {
  const { server, endpoint } = await fakeRegistry((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"errors":[{"code":"MANIFEST_UNKNOWN"}]}');
  });
  t.after(() => server.close());

  const digest = `sha256:${'e'.repeat(64)}`;
  await assert.rejects(
    verifyRegistryImage({ endpoint }, `sejahome/releases@${digest}`),
    (error: unknown) => error instanceof RegistryImageError && error.status === 404,
  );
  await assert.rejects(
    verifyRegistryImage({ endpoint }, 'sejahome/releases:latest'),
    /único @sha256/,
  );
});

test('interpreta referência com e sem Registry e mantém a porta', () => {
  const digest = `sha256:${'f'.repeat(64)}`;
  assert.deepEqual(
    parseRegistryImageReference(`sejahome/releases@${digest}`, 'registry.interno:5000'),
    { registry: 'registry.interno:5000', repository: 'sejahome/releases', digest },
  );
  assert.deepEqual(
    parseRegistryImageReference(`registry.interno:5000/sejahome/releases:atual@${digest}`,
      'registry.interno:5000'),
    { registry: 'registry.interno:5000', repository: 'sejahome/releases', tag: 'atual', digest },
  );
  assert.throws(
    () => parseRegistryImageReference(`sejahome/releases@sha256:${'A'.repeat(64)}`, 'registry.interno'),
    /digest inválido/,
  );
});
