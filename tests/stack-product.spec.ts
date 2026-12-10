import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  StackProductValidationError,
  effectiveProjectName,
  loadStackProductFile,
  validateStackProduct,
  type StackProductEntry,
  type StackProductManifest,
} from '../src/stack-product.js';

type RawObject = Record<string, unknown>;

function stack(overrides: RawObject = {}): RawObject {
  return {
    id: 'alpha',
    compose: 'compose/alpha.yaml',
    ...overrides,
  };
}

function manifest(stacks: readonly RawObject[] = [stack()]): RawObject {
  return { schema: 1, stacks };
}

function firstStack(value: StackProductManifest): StackProductEntry {
  const first = value.stacks[0];
  assert.ok(first);
  return first;
}

test('manifesto de stacks válido aceita campos do catálogo stackctl', () => {
  const parsed = validateStackProduct(
    manifest([
      stack({ id: 'alpha', compose: 'stacks/alpha.yaml', env: '.env', project: 'alpha-dev' }),
      stack({
        id: 'beta',
        compose: 'stacks/beta.yaml',
        project: 'beta',
        enabled: false,
      }),
    ]),
  );

  assert.equal(parsed.schema, 1);
  assert.equal(parsed.stacks.length, 2);
  assert.equal(firstStack(parsed).id, 'alpha');
  assert.equal(firstStack(parsed).enabled, undefined);
  assert.equal(effectiveProjectName(firstStack(parsed)), 'alpha-dev');
  const second = parsed.stacks[1];
  assert.ok(second);
  assert.equal(effectiveProjectName(second), 'beta');
});

test('catálogo de stacks vazio é válido e o schema é obrigatório', () => {
  const parsed = validateStackProduct(manifest([]));
  assert.deepEqual(parsed.stacks, []);

  assert.throws(() => validateStackProduct({ stacks: [] }), StackProductValidationError);
  assert.throws(
    () => validateStackProduct({ schema: 2, stacks: [] }),
    StackProductValidationError,
  );
  assert.throws(() => validateStackProduct({ schema: 1 }), StackProductValidationError);
});

test('ids de stack são únicos e seguem o formato do stackctl', () => {
  assert.throws(
    () => validateStackProduct(manifest([stack(), stack({ compose: 'compose/outro.yaml' })])),
    StackProductValidationError,
  );

  for (const id of ['Alpha', '1alpha', 'alpha_1', 'alpha.beta', 'alpha beta', '']) {
    assert.throws(
      () => validateStackProduct(manifest([stack({ id })])),
      StackProductValidationError,
      id,
    );
  }
});

test('nomes Compose efetivos são únicos, inclusive contra o padrão de outro id', () => {
  assert.throws(
    () =>
      validateStackProduct(
        manifest([
          stack({ id: 'alpha', project: 'beta' }),
          stack({ id: 'beta', compose: 'compose/beta.yaml' }),
        ]),
      ),
    StackProductValidationError,
  );

  assert.throws(
    () =>
      validateStackProduct(
        manifest([
          stack({ id: 'alpha', project: 'shared' }),
          stack({ id: 'beta', compose: 'compose/beta.yaml', project: 'shared' }),
        ]),
      ),
    StackProductValidationError,
  );

  const parsed = validateStackProduct(
    manifest([
      stack({ id: 'alpha', project: 'alpha-prod' }),
      stack({ id: 'beta', compose: 'compose/beta.yaml', project: 'beta-qa' }),
    ]),
  );
  assert.deepEqual(
    parsed.stacks.map((entry) => effectiveProjectName(entry)),
    ['alpha-prod', 'beta-qa'],
  );
});

test('compose e env recusam caminho absoluto, travessia e separador inválido', () => {
  for (const compose of [
    '/compose.yaml',
    'C:/compose.yaml',
    'C:\\compose.yaml',
    '../compose.yaml',
    'compose/../../fora.yaml',
    './compose.yaml',
    'compose//app.yaml',
    'compose/',
    'compose\\app.yaml',
    'compose app.yaml',
  ]) {
    assert.throws(
      () => validateStackProduct(manifest([stack({ compose })])),
      StackProductValidationError,
      compose,
    );
  }

  for (const env of ['/etc/app.env', '../app.env', 'env/../../app.env', 'env\\app.env']) {
    assert.throws(
      () => validateStackProduct(manifest([stack({ env })])),
      StackProductValidationError,
      env,
    );
  }
});

test('manifesto não duplica digest nem aceita segredo inline', () => {
  assert.throws(
    () => validateStackProduct(manifest([stack({ digest: `sha256:${'a'.repeat(64)}` })])),
    StackProductValidationError,
  );
  assert.throws(
    () =>
      validateStackProduct(
        manifest([
          stack({
            env: { DATABASE_PASSWORD: 'valor' },
          }),
        ]),
      ),
    StackProductValidationError,
  );
  assert.throws(
    () => validateStackProduct({ ...manifest(), secrets: { token: 'valor' } }),
    StackProductValidationError,
  );
  assert.throws(
    () => validateStackProduct(manifest([stack({ compose: 'stacks/ghp_abcdefghijklmnopqrstuvwxyz012345.yaml' })])),
    StackProductValidationError,
  );
  assert.throws(
    () => validateStackProduct(manifest([stack({ env: 'env/token=valor.env' })])),
    StackProductValidationError,
  );
});

test('enabled, project e chaves desconhecidas são estritos', () => {
  assert.throws(
    () => validateStackProduct(manifest([stack({ enabled: 'true' })])),
    StackProductValidationError,
  );
  assert.throws(
    () => validateStackProduct(manifest([stack({ project: 'Alpha' })])),
    StackProductValidationError,
  );
  assert.throws(
    () => validateStackProduct(manifest([stack({ image: 'registry.local/app' })])),
    StackProductValidationError,
  );
  assert.throws(
    () => validateStackProduct({ ...manifest(), product: 'exemplo' }),
    StackProductValidationError,
  );
});

test('publicIdentity opcional exige marcador version.json em árvore declarada', () => {
  const files: RawObject[] = [
    { source: 'docs', target: 'data/docs' },
    { source: 'stacks', target: 'stacks' },
  ];
  const base: RawObject = { schema: 1, files, stacks: [stack()] };

  assert.equal(validateStackProduct(base).publicIdentity, undefined);
  assert.equal(
    validateStackProduct({ ...base, publicIdentity: 'data/docs/version.json' }).publicIdentity,
    'data/docs/version.json',
  );

  for (const publicIdentity of [
    'version.json',
    '/data/docs/version.json',
    'data\\docs\\version.json',
    'data/docs/../version.json',
    'data/docs/identity.json',
    'data/outro/version.json',
    'volumes/data/docs/version.json',
  ]) {
    assert.throws(
      () => validateStackProduct({ ...base, publicIdentity }),
      StackProductValidationError,
      publicIdentity,
    );
  }

  for (const target of ['data/docs/version.json', 'data/docs/version.json/assets']) {
    assert.throws(
      () =>
        validateStackProduct({
          ...base,
          files: [...files, { source: 'identity', target }],
          publicIdentity: 'data/docs/version.json',
        }),
      StackProductValidationError,
      target,
    );
  }

  assert.throws(
    () =>
      validateStackProduct({
        schema: 1,
        stacks: [stack()],
        publicIdentity: 'data/docs/version.json',
      }),
    StackProductValidationError,
  );
});

test('carrega release/stacks.yaml e usa o caminho como rótulo de erro', () => {
  const directory = mkdtempSync(join(tmpdir(), 'stack-product-'));
  try {
    const validPath = join(directory, 'stacks.yaml');
    writeFileSync(
      validPath,
      [
        'schema: 1',
        'stacks:',
        '  - id: alpha',
        '    compose: compose/alpha.yaml',
        '    env: .env',
        '    enabled: true',
        '',
      ].join('\n'),
    );
    const parsed = loadStackProductFile(validPath);
    assert.equal(parsed.stacks.length, 1);

    const invalidPath = join(directory, 'invalid.yaml');
    writeFileSync(invalidPath, 'schema: 1\nstacks:\n  - id: alpha\n    compose: ../fora.yaml\n');
    assert.throws(
      () => loadStackProductFile(invalidPath),
      (error: unknown) =>
        error instanceof StackProductValidationError && error.message.includes(invalidPath),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
