import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ProductManifest } from '../src/product.js';
import {
  buildStackProductRecipe,
  type StackProductRecipeEnvironment,
  type StackProductRecipeInput,
} from '../src/stack-product-recipe.js';
import {
  StackProductValidationError,
  effectiveProjectName,
  type StackProductManifest,
} from '../src/stack-product.js';

const manifest: ProductManifest = {
  schema: 1,
  mode: 'standard',
  publicIdentity: 'docs-public/docs/version.json',
  files: [
    { source: 'mkdocs.yml', target: 'docs-public/mkdocs.yml' },
    { source: 'docs', target: 'docs-public/docs' },
    { source: 'deploy/qa.settings', target: 'docs-public/qa.settings', environments: ['qa'] },
    { source: 'deploy/prod.settings', target: 'docs-public/prod.settings', environments: ['prod'] },
    { source: 'deploy/dev.settings', target: 'docs-public/dev.settings', environments: ['dev'] },
  ],
  install: {
    dev: { method: 'compose', targetRef: 'docs-public' },
    qa: { method: 'compose', targetRef: 'docs-public' },
    prod: { method: 'compose', targetRef: 'docs-public' },
  },
  requires: { env: ['DEV_BIND_ADDRESS'] },
};

function input(overrides: Partial<StackProductRecipeInput> = {}): StackProductRecipeInput {
  return {
    environment: 'qa',
    stackId: 'docs-public',
    project: 'sejahome-docs-public',
    compose: 'stacks/docs-public/compose.yaml',
    env: 'app.env',
    ...overrides,
  };
}

function firstStack(recipe: StackProductManifest): StackProductManifest['stacks'][number] {
  const entry = recipe.stacks[0];
  assert.ok(entry);
  return entry;
}

test('projeta o manifesto de stacks do ambiente com origens sob files/', () => {
  const recipe = buildStackProductRecipe(manifest, input());

  assert.deepEqual(recipe, {
    schema: 1,
    files: [
      { source: 'files/mkdocs.yml', target: 'docs-public/mkdocs.yml' },
      { source: 'files/docs', target: 'docs-public/docs' },
      { source: 'files/deploy/qa.settings', target: 'docs-public/qa.settings' },
    ],
    publicIdentity: 'docs-public/docs/version.json',
    stacks: [
      {
        id: 'docs-public',
        compose: 'stacks/docs-public/compose.yaml',
        env: 'app.env',
        project: 'sejahome-docs-public',
      },
    ],
  });
  assert.equal(effectiveProjectName(firstStack(recipe)), 'sejahome-docs-public');
});

test('seleciona somente files aplicáveis ao ambiente escolhido', () => {
  const qa = buildStackProductRecipe(manifest, input({ environment: 'qa' }));
  const prod = buildStackProductRecipe(manifest, input({ environment: 'prod' }));
  const sources = (recipe: StackProductManifest): string[] =>
    (recipe.files ?? []).map((file) => file.source);

  assert.deepEqual(sources(qa), [
    'files/mkdocs.yml',
    'files/docs',
    'files/deploy/qa.settings',
  ]);
  assert.deepEqual(sources(prod), [
    'files/mkdocs.yml',
    'files/docs',
    'files/deploy/prod.settings',
  ]);
  assert.ok(!sources(qa).includes('files/deploy/dev.settings'));
  assert.ok(!sources(prod).includes('files/deploy/dev.settings'));
});

test('omite project e env ausentes e publicIdentity não declarado', () => {
  const withoutOptional: ProductManifest = {
    schema: 1,
    files: [{ source: 'docs', target: 'docs-public/docs' }],
    install: {
      dev: { method: 'compose', targetRef: 'docs-public' },
      prod: { method: 'compose', targetRef: 'docs-public' },
    },
  };
  const recipe = buildStackProductRecipe(
    withoutOptional,
    input({ environment: 'prod', env: undefined, project: undefined }),
  );

  assert.equal(recipe.publicIdentity, undefined);
  assert.deepEqual(firstStack(recipe), {
    id: 'docs-public',
    compose: 'stacks/docs-public/compose.yaml',
  });
  assert.equal(effectiveProjectName(firstStack(recipe)), 'docs-public');
});

test('produto sem files gera lista vazia, ainda validada pelo contrato', () => {
  const recipe = buildStackProductRecipe(
    { schema: 1 },
    input({ project: undefined, env: undefined }),
  );

  assert.deepEqual(recipe.files, []);
  assert.equal(recipe.stacks.length, 1);
});

test('recusa ambiente fora de qa/prod e modalidade override', () => {
  assert.throws(
    () =>
      buildStackProductRecipe(manifest, {
        ...input(),
        environment: 'dev' as StackProductRecipeEnvironment,
      }),
    StackProductValidationError,
  );
  assert.throws(
    () =>
      buildStackProductRecipe({ ...manifest, mode: 'override' }, input()),
    (error: unknown) =>
      error instanceof StackProductValidationError &&
      error.message.includes('override'),
  );
});

test('recusa caminhos fora do contrato do artefato', () => {
  for (const compose of ['../fora/compose.yaml', '/stacks/compose.yaml', 'stacks\\compose.yaml']) {
    assert.throws(
      () => buildStackProductRecipe(manifest, input({ compose })),
      StackProductValidationError,
      compose,
    );
  }
  for (const env of ['../app.env', 'stacks/[env]', 'app.env:ro']) {
    assert.throws(
      () => buildStackProductRecipe(manifest, input({ env })),
      StackProductValidationError,
      env,
    );
  }
});

test('publicIdentity precisa caber em files[] aplicável ao ambiente', () => {
  const devOnlyIdentity: ProductManifest = {
    schema: 1,
    publicIdentity: 'docs-public/docs/version.json',
    files: [
      { source: 'docs', target: 'docs-public/docs', environments: ['dev'] },
    ],
    install: {
      dev: { method: 'compose', targetRef: 'docs-public' },
      prod: { method: 'compose', targetRef: 'docs-public' },
    },
  };

  assert.throws(
    () => buildStackProductRecipe(devOnlyIdentity, input({ environment: 'prod' })),
    StackProductValidationError,
  );
});

test('não altera o manifesto de produto recebido', () => {
  const before = structuredClone(manifest);
  buildStackProductRecipe(manifest, input());
  assert.deepEqual(manifest, before);
});
