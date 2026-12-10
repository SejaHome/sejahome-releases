import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  StackPreflightInputError,
  loadDestinationFile,
  loadRenderedComposeFile,
  preflightStacks,
  type RenderedCompose,
  type StackPreflightBlocker,
  type StackPreflightBlockerCode,
  type StackPreflightInput,
} from '../cli/stack-preflight.js';
import { validateManifest, type ReleaseManifest } from '../src/manifest.js';
import type { DestinationPort } from '../src/stack-ports.js';
import {
  validateStackProduct,
  type StackProductManifest,
} from '../src/stack-product.js';

type RawObject = Record<string, unknown>;

const DIGEST = `sha256:${'a'.repeat(64)}`;
const OTHER_DIGEST = `sha256:${'b'.repeat(64)}`;

function stack(overrides: RawObject = {}): RawObject {
  return { id: 'alpha', compose: 'stacks/alpha.yaml', ...overrides };
}

function stackManifest(
  entries: readonly RawObject[] = [
    stack(),
    stack({ id: 'beta', compose: 'stacks/beta.yaml' }),
  ],
): StackProductManifest {
  return validateStackProduct({ schema: 1, stacks: entries });
}

function artifact(digest: string, name = 'app'): RawObject {
  return {
    name,
    image: `registry.example.local/exemplo/${name}:2026.11.04-rc1`,
    digest,
  };
}

function releaseManifest(overrides: RawObject = {}): ReleaseManifest {
  return validateManifest({
    schema: 1,
    product: 'exemplo',
    version: '2026.11.04~rc1',
    state: 'draft',
    basedOn: '2026.11.03',
    publishedAt: '2026-11-25T00:00:00Z',
    builtAt: '2026-11-25T00:00:00Z',
    commit: '0123456789abcdef0123456789abcdef01234567',
    artifacts: [artifact(DIGEST)],
    compatibility: {},
    migrations: { required: false, summary: 'Sem migration.' },
    rollback: { mode: 'image-compatible', summary: 'Reaplicar o digest anterior.' },
    knownIssues: [],
    audiences: ['customer'],
    actionRequired: false,
    publicLinks: [],
    approval: { status: 'pending', approvedBy: '', approvedAt: '' },
    ...overrides,
  });
}

function port(overrides: RawObject = {}): RawObject {
  return { target: 80, published: '8080', protocol: 'tcp', ...overrides };
}

function service(ports: readonly RawObject[] = [], overrides: RawObject = {}): RawObject {
  return { ports, ...overrides };
}

function compose(services: RawObject = {}): unknown {
  return { services };
}

function rendered(id: string, value: unknown = compose()): RenderedCompose {
  return { id, compose: value };
}

function destination(entries: readonly RawObject[] = []): readonly DestinationPort[] {
  return entries as unknown as readonly DestinationPort[];
}

function input(overrides: Partial<StackPreflightInput> = {}): StackPreflightInput {
  return {
    stacks: stackManifest(),
    release: releaseManifest(),
    expectedDigest: DIGEST,
    rendered: [rendered('alpha'), rendered('beta')],
    destination: destination(),
    ...overrides,
  };
}

function codes(blockers: readonly StackPreflightBlocker[]): StackPreflightBlockerCode[] {
  return blockers.map((blocker) => blocker.code);
}

function findBlocker(
  blockers: readonly StackPreflightBlocker[],
  code: StackPreflightBlockerCode,
): StackPreflightBlocker {
  const blocker = blockers.find((item) => item.code === code);
  assert.ok(blocker, `bloqueio ${code} ausente: ${blockers.map((item) => item.code).join(', ')}`);
  return blocker;
}

test('preflight aceita cobertura exata, digest único e portas sem conflito', () => {
  const result = preflightStacks(
    input({
      rendered: [
        rendered('alpha', compose({ web: service([port({ published: '8080' })]) })),
        rendered(
          'beta',
          compose({ api: service([port({ published: '8081', protocol: 'udp' })]) }),
        ),
      ],
    }),
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.digest, DIGEST);
  assert.deepEqual(result.stacks, ['alpha', 'beta']);
  assert.deepEqual(
    result.publications.map(
      (publication) =>
        `${publication.stack}:${publication.service}:${publication.hostPort}/${publication.protocol}`,
    ),
    ['alpha:web:8080/tcp', 'beta:api:8081/udp'],
  );
});

test('release com dois artefatos e o mesmo digest continua tendo um único digest', () => {
  const result = preflightStacks(
    input({
      release: releaseManifest({
        artifacts: [artifact(DIGEST, 'app'), artifact(DIGEST, 'worker')],
      }),
    }),
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.digest, DIGEST);
});

test('digest divergente falha com diagnóstico e sem digest conferido', () => {
  const result = preflightStacks(
    input({ release: releaseManifest({ artifacts: [artifact(OTHER_DIGEST)] }) }),
  );

  assert.equal(result.ok, false);
  assert.equal(result.digest, null);
  const blocker = findBlocker(result.blockers, 'release-digest-mismatch');
  assert.match(blocker.message, /digest divergente/);
  assert.match(blocker.message, new RegExp(DIGEST));
  assert.match(blocker.message, new RegExp(OTHER_DIGEST));
});

test('mais de um digest declarado falha mesmo que um deles seja o esperado', () => {
  const result = preflightStacks(
    input({
      release: releaseManifest({
        artifacts: [artifact(DIGEST, 'app'), artifact(OTHER_DIGEST, 'worker')],
      }),
    }),
  );

  assert.equal(result.ok, false);
  assert.equal(result.digest, null);
  const blocker = findBlocker(result.blockers, 'release-digest-multiple');
  assert.match(blocker.message, /único digest/);
  assert.match(blocker.message, /encontrados 2/);
});

test('expected-digest inválido falha antes de comparar', () => {
  const result = preflightStacks(input({ expectedDigest: 'sha256:abc' }));

  assert.equal(result.ok, false);
  assert.equal(result.digest, null);
  assert.ok(codes(result.blockers).includes('expected-digest-invalid'));
});

test('cobertura exata recusa stack ausente, extra e duplicado', () => {
  const missing = preflightStacks(input({ rendered: [rendered('alpha')] }));
  assert.equal(missing.ok, false);
  assert.deepEqual(codes(missing.blockers), ['rendered-missing']);
  assert.equal(missing.blockers[0]?.stack, 'beta');

  const extra = preflightStacks(
    input({ rendered: [rendered('alpha'), rendered('beta'), rendered('gamma')] }),
  );
  assert.equal(extra.ok, false);
  assert.deepEqual(codes(extra.blockers), ['rendered-extra']);
  assert.equal(extra.blockers[0]?.stack, 'gamma');

  const duplicate = preflightStacks(
    input({ rendered: [rendered('alpha'), rendered('alpha'), rendered('beta')] }),
  );
  assert.equal(duplicate.ok, false);
  assert.deepEqual(codes(duplicate.blockers), ['rendered-duplicate']);
  assert.equal(duplicate.blockers[0]?.stack, 'alpha');
});

test('cobertura acumula ausente, extra e duplicado em vez de aceitar o primeiro', () => {
  const result = preflightStacks(
    input({
      rendered: [rendered('alpha'), rendered('alpha'), rendered('gamma')],
    }),
  );

  assert.equal(result.ok, false);
  assert.deepEqual(new Set(codes(result.blockers)), new Set([
    'rendered-duplicate',
    'rendered-extra',
    'rendered-missing',
  ]));
});

test('ID declarado duplicado também bloqueia a cobertura', () => {
  const duplicated: StackProductManifest = {
    schema: 1,
    stacks: [
      { id: 'alpha', compose: 'stacks/alpha.yaml' },
      { id: 'alpha', compose: 'stacks/alpha-2.yaml' },
      { id: 'beta', compose: 'stacks/beta.yaml' },
    ],
  };

  const result = preflightStacks(input({ stacks: duplicated }));

  assert.equal(result.ok, false);
  const blocker = findBlocker(result.blockers, 'stacks-duplicate');
  assert.equal(blocker.stack, 'alpha');
});

test('porta igual em stacks diferentes falha como duplicidade do lote único', () => {
  const result = preflightStacks(
    input({
      rendered: [
        rendered(
          'alpha',
          compose({
            web: service([port({ published: '8080', host_ip: '127.0.0.1', mode: 'host' })]),
          }),
        ),
        rendered(
          'beta',
          compose({
            web: service([port({ published: '8080', host_ip: '::1', mode: 'ingress' })]),
          }),
        ),
      ],
    }),
  );

  assert.equal(result.ok, false);
  const blocker = findBlocker(result.blockers, 'duplicate-publication');
  assert.match(blocker.message, /alpha\/web/);
  assert.match(blocker.message, /beta\/web/);
  assert.deepEqual(blocker.stacks, ['alpha', 'beta']);
  assert.deepEqual(blocker.port?.requestedBy, ['alpha/web', 'beta/web']);
});

test('porta já publicada ou ocupada no destino falha independentemente do dono', () => {
  const result = preflightStacks(
    input({
      rendered: [
        rendered('alpha', compose({ web: service([port({ published: '8080' })]) })),
        rendered('beta'),
      ],
      destination: destination([
        { hostPort: 8080, protocol: 'tcp', owner: 'legacy', state: 'occupied' },
      ]),
    }),
  );

  assert.equal(result.ok, false);
  const blocker = findBlocker(result.blockers, 'destination-conflict');
  assert.match(blocker.message, /8080\/tcp/);
  assert.deepEqual(blocker.port?.destinationOwners, ['legacy']);
  assert.deepEqual(blocker.stacks, ['alpha']);
});

test('porta do próprio stack em atualização não é conflito', () => {
  const result = preflightStacks(
    input({
      rendered: [
        rendered('alpha', compose({ web: service([port({ published: '8080' })]) })),
        rendered('beta'),
      ],
      destination: destination([
        { hostPort: 8080, protocol: 'tcp', owner: 'alpha', state: 'running' },
      ]),
    }),
  );

  assert.equal(result.ok, true);
});

test('inventário inválido bloqueia em vez de ser ignorado', () => {
  const result = preflightStacks(
    input({ destination: destination([{ hostPort: 0, protocol: 'tcp' }]) }),
  );

  assert.equal(result.ok, false);
  assert.ok(codes(result.blockers).includes('destination-invalid'));
});

test('Compose sem estrutura esperada falha por stack em vez de ser ignorado', () => {
  for (const [value, code] of [
    [null, 'compose-invalid'],
    [{}, 'services-invalid'],
  ] as const) {
    const result = preflightStacks(
      input({ rendered: [rendered('alpha', value), rendered('beta')] }),
    );

    assert.equal(result.ok, false, code);
    const blocker = findBlocker(result.blockers, code);
    assert.equal(blocker.stack, 'alpha');
  }
});

test('loader de Compose por ID recusa chave duplicada sem reproduzir o JSON', () => {
  const directory = mkdtempSync(join(tmpdir(), 'stack-preflight-'));
  try {
    const path = join(directory, 'compose.json');
    writeFileSync(
      path,
      '{"alpha":{"services":{"web":{"image":"registry.example.local/app"}}},"alpha":{"services":{}}}',
    );

    assert.throws(
      () => loadRenderedComposeFile(path),
      (error: unknown) =>
        error instanceof StackPreflightInputError &&
        /chave duplicada/.test(error.message) &&
        !error.message.includes('registry.example.local') &&
        !error.message.includes('"services"'),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('loaders leem Compose por ID e inventário normalizado', () => {
  const directory = mkdtempSync(join(tmpdir(), 'stack-preflight-'));
  try {
    const composePath = join(directory, 'compose.json');
    writeFileSync(
      composePath,
      JSON.stringify({
        alpha: { services: { web: { ports: [] } } },
        beta: { services: {} },
      }),
    );
    const renderedEntries = loadRenderedComposeFile(composePath);
    assert.deepEqual(renderedEntries.map((entry) => entry.id), ['alpha', 'beta']);

    const destinationPath = join(directory, 'destination.json');
    writeFileSync(
      destinationPath,
      JSON.stringify([{ hostPort: 8080, protocol: 'tcp', owner: 'legacy' }]),
    );
    const destinationEntries = loadDestinationFile(destinationPath);
    assert.equal(destinationEntries.length, 1);

    const invalidPath = join(directory, 'invalid.json');
    writeFileSync(invalidPath, JSON.stringify({ hostPort: 8080 }));
    assert.throws(() => loadDestinationFile(invalidPath), StackPreflightInputError);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
