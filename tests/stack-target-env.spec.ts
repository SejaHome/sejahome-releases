import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';

const SCRIPT_URL = new URL('../scripts/stack-target-env.mjs', import.meta.url).href;
const TEMP_ROOT = '/tmp/opencode';

type EnvErrorShape = Error & {
  readonly code: string;
  readonly id?: string;
};

type EnvPlan = {
  readonly id?: string;
  readonly envFile: string | null;
  readonly profiles: readonly string[] | null;
};

type EnvModule = {
  readonly resolveStackTargetEnv: (options: Record<string, unknown>) => EnvPlan;
  readonly StackTargetEnvError: new (...args: never[]) => EnvErrorShape;
};

const envModule = (await import(SCRIPT_URL)) as EnvModule;
const { resolveStackTargetEnv } = envModule;

type Fixture = {
  readonly dir: string;
  readonly root: string;
};

function makeFixture(t: TestContext, files: Readonly<Record<string, string>> = {}): Fixture {
  mkdirSync(TEMP_ROOT, { recursive: true });
  const dir = mkdtempSync(join(TEMP_ROOT, 'stack-env-'));
  const root = join(dir, 'config');
  mkdirSync(root, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, root };
}

function catchError(run: () => unknown): EnvErrorShape {
  try {
    run();
  } catch (error) {
    return error as EnvErrorShape;
  }
  assert.fail('esperava erro');
}

test('resolve caminho válido sob o root local, sem ler conteúdo', (t) => {
  const secret = 'SEGREDO-NAO-DEVE-VAZAR';
  const { root } = makeFixture(t, { 'stacks/alpha/app.env': `TOKEN=${secret}\n` });

  const plan = resolveStackTargetEnv({
    id: 'alpha',
    env: 'stacks/alpha/app.env',
    configRoot: root,
  });

  assert.equal(plan.id, 'alpha');
  assert.equal(plan.envFile, realpathSync(join(root, 'stacks/alpha/app.env')));
  assert.equal(plan.profiles, null);
  assert.equal(JSON.stringify(plan).includes(secret), false);
  assert.equal(Object.isFrozen(plan), true);
});

test('env não declarado devolve null sem exigir root', () => {
  const plan = resolveStackTargetEnv({ id: 'alpha' });
  assert.equal(plan.envFile, null);
  assert.equal(plan.profiles, null);
});

test('env declarado sem root local falha', () => {
  const code = catchError(() => resolveStackTargetEnv({ env: 'app.env' })).code;
  assert.equal(code, 'env-root-missing');
});

test('env declarado com root relativo falha', () => {
  const code = catchError(() =>
    resolveStackTargetEnv({ env: 'app.env', configRoot: 'config' }),
  ).code;
  assert.equal(code, 'env-root-missing');
});

test('env declarado com root inexistente falha', (t) => {
  const { dir } = makeFixture(t);
  const code = catchError(() =>
    resolveStackTargetEnv({ env: 'app.env', configRoot: join(dir, 'nao-existe') }),
  ).code;
  assert.equal(code, 'env-root-missing');
});

test('env declarado ausente no root falha', (t) => {
  const { root } = makeFixture(t);
  const code = catchError(() =>
    resolveStackTargetEnv({ env: 'stacks/alpha/app.env', configRoot: root }),
  ).code;
  assert.equal(code, 'env-file-missing');
});

test('arquivo de env precisa ser regular', (t) => {
  const { root } = makeFixture(t);
  mkdirSync(join(root, 'stacks/alpha/app.env'), { recursive: true });
  const code = catchError(() =>
    resolveStackTargetEnv({ env: 'stacks/alpha/app.env', configRoot: root }),
  ).code;
  assert.equal(code, 'env-file-not-regular');
});

test('link simbólico para fora do root é recusado sem expor conteúdo', (t) => {
  const secret = 'TOKEN-DE-FORA-NAO-VAZAR';
  const { dir, root } = makeFixture(t);
  const outside = join(dir, 'fora.env');
  writeFileSync(outside, `TOKEN=${secret}\n`);
  symlinkSync(outside, join(root, 'escape.env'));

  const error = catchError(() =>
    resolveStackTargetEnv({ id: 'alpha', env: 'escape.env', configRoot: root }),
  );
  assert.equal(error.code, 'env-path-escape');
  assert.equal(error.message.includes(secret), false);
  assert.equal(error.message.includes('fora.env'), false);
  assert.equal(error.message.includes(outside), false);
});

test('diretório simbólico que escapa do root é recusado', (t) => {
  const { dir, root } = makeFixture(t);
  const outside = join(dir, 'fora');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'app.env'), 'TOKEN=externo\n');
  symlinkSync(outside, join(root, 'link'));

  const code = catchError(() =>
    resolveStackTargetEnv({ env: 'link/app.env', configRoot: root }),
  ).code;
  assert.equal(code, 'env-path-escape');
});

test('aliases e caminhos fora do formato relativo são recusados', (t) => {
  const { dir, root } = makeFixture(t);
  const invalid = [
    '/etc/passwd',
    '../fora.env',
    'a/../../fora.env',
    './app.env',
    'a/./app.env',
    'a//app.env',
    'C:\\app.env',
    'a\\app.env',
    '',
  ];
  for (const env of invalid) {
    const error = catchError(() =>
      resolveStackTargetEnv({ env, configRoot: root }),
    );
    assert.equal(error.code, 'env-ref-invalid', `env inválido aceito: ${env}`);
  }
  assert.equal(dir.length > 0, true);
});

test('env ilegível falha sem imprimir conteúdo', (t) => {
  const secret = 'SEGREDO-ILEGIVEL';
  const { root } = makeFixture(t, { 'app.env': `TOKEN=${secret}\n` });
  chmodSync(join(root, 'app.env'), 0o000);

  const error = catchError(() =>
    resolveStackTargetEnv({ env: 'app.env', configRoot: root }),
  );
  assert.equal(error.code, 'env-file-unreadable');
  assert.equal(error.message.includes(secret), false);
});

test('profiles explícitos são validados e congelados', (t) => {
  const { root } = makeFixture(t, { 'app.env': 'COMPOSE_PROFILES=edge\n' });

  const plan = resolveStackTargetEnv({
    env: 'app.env',
    configRoot: root,
    profiles: ['edge', 'web'],
  });
  assert.deepEqual(plan.profiles, ['edge', 'web']);
  assert.equal(Object.isFrozen(plan.profiles), true);

  const none = resolveStackTargetEnv({ profiles: [] });
  assert.deepEqual(none.profiles, []);
});

test('profiles omitidos deixam null para o env-file local', (t) => {
  const { root } = makeFixture(t, { 'app.env': 'COMPOSE_PROFILES=edge\n' });
  const plan = resolveStackTargetEnv({ env: 'app.env', configRoot: root });
  assert.equal(plan.profiles, null);
});

test('profiles inválidos falham', () => {
  const invalid: unknown[] = [
    'edge',
    ['edge', 'edge'],
    ['edge web'],
    [''],
    [1],
  ];
  for (const profiles of invalid) {
    const error = catchError(() => resolveStackTargetEnv({ profiles }));
    assert.equal(error.code, 'env-profiles-invalid');
  }
});

test('opções desconhecidas são recusadas', () => {
  const error = catchError(() =>
    resolveStackTargetEnv({ env: 'app.env', configRoot: '/tmp', bundle: '/tmp' }),
  );
  assert.equal(error.code, 'env-input-invalid');
});
