import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';

const SCRIPT_URL = new URL('../scripts/stack-target-render.mjs', import.meta.url).href;
const TEMP_ROOT = '/tmp/opencode';

type RenderedCompose = {
  readonly name?: string;
  readonly services: Record<string, { readonly profiles?: readonly string[] }>;
};

type RenderErrorShape = Error & {
  readonly code: string;
  readonly id?: string;
  readonly exitCode?: number;
};

type RenderPlanEntry = {
  readonly id: string;
  readonly cwd: string;
  readonly executable: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
};

type RenderPlan = {
  readonly root: string;
  readonly stacks: readonly RenderPlanEntry[];
};

type RenderModule = {
  readonly renderStackTargets: (
    options: Record<string, unknown>,
  ) => Promise<Record<string, RenderedCompose>>;
  readonly planStackTargets: (options: Record<string, unknown>) => Promise<RenderPlan>;
  readonly renderStackTargetsWithPlan: (options: Record<string, unknown>) => Promise<{
    readonly plan: RenderPlan;
    readonly renders: Record<string, RenderedCompose>;
  }>;
  readonly StackTargetRenderError: new (...args: never[]) => RenderErrorShape;
};

const renderModule = (await import(SCRIPT_URL)) as RenderModule;
const { planStackTargets, renderStackTargets, renderStackTargetsWithPlan } = renderModule;

type Fixture = {
  readonly dir: string;
  readonly root: string;
};

type Invocation = {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly profiles: string;
};

const OK_BODY = [
  'log="${FAKE_COMPOSE_LOG:?}"',
  '{',
  '  printf "cwd\\t%s\\n" "$PWD"',
  '  printf "profiles\\t%s\\n" "${COMPOSE_PROFILES-}"',
  '  for arg in "$@"; do printf "arg\\t%s\\n" "$arg"; done',
  '} >> "$log"',
  'compose_file=',
  'previous=',
  'for arg in "$@"; do',
  '  if [ "$previous" = "-f" ]; then compose_file=$arg; fi',
  '  previous=$arg',
  'done',
  'stack=$(basename "$(dirname "$compose_file")")',
  'printf \'{"name":"%s","services":{"web":{"profiles":["edge"],"ports":["127.0.0.1:8080:80"]}}}\\n\' "$stack"',
].join('\n');

const FAIL_BODY = [
  'printf "SAIDA-BRUTA-NAO-VAZAR\\n"',
  'printf "ERRO-BRUTO-SEGREDO-NAO-VAZAR\\n" >&2',
  'exit 7',
].join('\n');

const INVALID_JSON_BODY = ['printf \'{"services":\'', ''].join('\n');

function writeExecutable(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function makeBundle(t: TestContext, files: Readonly<Record<string, string>>): Fixture {
  mkdirSync(TEMP_ROOT, { recursive: true });
  const dir = mkdtempSync(join(TEMP_ROOT, 'stack-render-'));
  const root = join(dir, 'bundle');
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

function withEnv(t: TestContext, values: Readonly<Record<string, string>>): void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function manifest(stacks: readonly Record<string, unknown>[]): Record<string, unknown> {
  return { schema: 1, stacks };
}

function readInvocations(logPath: string): Invocation[] {
  let raw: string;
  try {
    raw = readFileSync(logPath, 'utf8');
  } catch {
    return [];
  }
  const records: Invocation[] = [];
  let current: { args: string[]; cwd: string; profiles: string } | undefined;
  for (const line of raw.split('\n')) {
    if (line === '') continue;
    const separator = line.indexOf('\t');
    const kind = separator === -1 ? line : line.slice(0, separator);
    const value = separator === -1 ? '' : line.slice(separator + 1);
    if (kind === 'cwd') {
      current = { args: [], cwd: value, profiles: '' };
      records.push(current);
    } else if (kind === 'profiles') {
      assert.ok(current, 'profiles sem cabeçalho de invocação');
      current.profiles = value;
    } else if (kind === 'arg') {
      assert.ok(current, 'arg sem cabeçalho de invocação');
      current.args.push(value);
    }
  }
  return records;
}

function firstInvocation(invocations: readonly Invocation[]): Invocation {
  const [first] = invocations;
  assert.ok(first, 'esperava ao menos uma chamada ao Compose');
  return first;
}

function renderOf(
  renders: Readonly<Record<string, RenderedCompose>>,
  id: string,
): RenderedCompose {
  const value = renders[id];
  assert.ok(value, `render ausente para ${id}`);
  return value;
}

async function rejectionOf(promise: Promise<unknown>): Promise<RenderErrorShape> {
  try {
    await promise;
  } catch (error) {
    return error as RenderErrorShape;
  }
  assert.fail('esperava rejeição');
}

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.equal((error as RenderErrorShape).code, code);
    return true;
  };
}

test('renderiza todos os IDs com argv e cwd explícitos, inclusive enabled false', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
    'stacks/alpha/app.env': 'SECRET_ENV=NAO_VAZAR\nCOMPOSE_PROFILES=edge\n',
    'stacks/beta/compose.yaml': 'services: {}\n',
  });
  const docker = writeExecutable(dir, 'docker', OK_BODY);
  const log = join(dir, 'compose.log');
  withEnv(t, { FAKE_COMPOSE_LOG: log });

  const renders = await renderStackTargets({
    manifest: manifest([
      {
        id: 'alpha',
        compose: 'stacks/alpha/compose.yaml',
        env: 'stacks/alpha/app.env',
        project: 'alpha-dev',
      },
      {
        id: 'beta',
        compose: 'stacks/beta/compose.yaml',
        enabled: false,
      },
    ]),
    root,
    compose: docker,
  });

  assert.deepEqual(Object.keys(renders), ['alpha', 'beta']);
  assert.deepEqual(renderOf(renders, 'alpha').services.web?.profiles, ['edge']);
  assert.equal(renderOf(renders, 'beta').name, 'beta');
  assert.ok(!JSON.stringify(renders).includes('NAO_VAZAR'));

  const rootReal = realpathSync(root);
  const invocations = readInvocations(log);
  assert.equal(invocations.length, 2);

  const alpha = firstInvocation(invocations);
  assert.equal(alpha.cwd, rootReal);
  assert.equal(alpha.profiles, '');
  assert.deepEqual(alpha.args, [
    'compose',
    '--project-directory',
    rootReal,
    '--project-name',
    'alpha-dev',
    '-f',
    realpathSync(join(root, 'stacks/alpha/compose.yaml')),
    '--env-file',
    realpathSync(join(root, 'stacks/alpha/app.env')),
    'config',
    '--format',
    'json',
  ]);

  const beta = invocations[1];
  assert.ok(beta, 'esperava a chamada de beta');
  assert.equal(beta.cwd, rootReal);
  assert.deepEqual(beta.args, [
    'compose',
    '--project-directory',
    rootReal,
    '--project-name',
    'beta',
    '-f',
    realpathSync(join(root, 'stacks/beta/compose.yaml')),
    'config',
    '--format',
    'json',
  ]);
});

test('plano compartilhado gera o mesmo argv e resultado do render histórico', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
    'stacks/alpha/app.env': 'COMPOSE_PROFILES=edge\n',
    'stacks/beta/compose.yaml': 'services: {}\n',
  });
  const docker = writeExecutable(dir, 'docker', OK_BODY);
  const log = join(dir, 'compose.log');
  withEnv(t, { FAKE_COMPOSE_LOG: log, COMPOSE_PROFILES: 'herdado-nao-usar' });

  const options = {
    manifest: manifest([
      {
        id: 'alpha',
        compose: 'stacks/alpha/compose.yaml',
        env: 'stacks/alpha/app.env',
        project: 'alpha-dev',
      },
      {
        id: 'beta',
        compose: 'stacks/beta/compose.yaml',
        enabled: false,
      },
    ]),
    root,
    compose: docker,
  };

  const legacy = await renderStackTargets(options);
  const { plan, renders } = await renderStackTargetsWithPlan(options);
  const planned = await planStackTargets(options);

  assert.deepEqual(renders, legacy);
  assert.deepEqual(planned, plan);

  assert.ok(Object.isFrozen(plan));
  assert.ok(Object.isFrozen(plan.stacks));
  assert.equal(plan.stacks.length, 2);
  for (const entry of plan.stacks) {
    assert.ok(Object.isFrozen(entry));
    assert.ok(Object.isFrozen(entry.argv));
    assert.ok(Object.isFrozen(entry.env));
    assert.equal(entry.cwd, realpathSync(root));
    assert.equal(entry.executable, docker);
    assert.equal(entry.env.COMPOSE_PROFILES, undefined);
  }

  const profiled = await planStackTargets({ ...options, profiles: ['edge', 'debug'] });
  assert.equal(profiled.stacks[0]?.env.COMPOSE_PROFILES, 'edge,debug');

  const invocations = readInvocations(log);
  assert.equal(invocations.length, 4);
  for (const [index, entry] of plan.stacks.entries()) {
    const legacyInvocation = invocations[index];
    const renderInvocation = invocations[index + 2];
    assert.ok(legacyInvocation && renderInvocation);
    assert.deepEqual(renderInvocation, legacyInvocation);
    assert.equal(renderInvocation.cwd, entry.cwd);
    assert.deepEqual([...entry.argv, 'config', '--format', 'json'], renderInvocation.args);
  }
});

test('profiles vão apenas como COMPOSE_PROFILES e não são herdados do chamador', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
  });
  const docker = writeExecutable(dir, 'docker', OK_BODY);
  const log = join(dir, 'compose.log');
  withEnv(t, { FAKE_COMPOSE_LOG: log, COMPOSE_PROFILES: 'herdado-nao-usar' });

  const options = {
    manifest: manifest([{ id: 'alpha', compose: 'stacks/alpha/compose.yaml' }]),
    root,
    compose: docker,
  };

  await renderStackTargets(options);
  const renders = await renderStackTargets({ ...options, profiles: ['edge', 'debug'] });

  const invocations = readInvocations(log);
  assert.equal(invocations.length, 2);
  assert.equal(firstInvocation(invocations).profiles, '');
  const selected = invocations[1];
  assert.ok(selected);
  assert.equal(selected.profiles, 'edge,debug');
  assert.ok(selected.args.every((arg) => arg !== '--profile'));
  assert.deepEqual(renderOf(renders, 'alpha').services.web?.profiles, ['edge']);

  await assert.rejects(
    renderStackTargets({ ...options, profiles: ['edge,debug'] }),
    isCode('render-profile-invalid'),
  );
});

test('recusa symlink que escapa do root para compose e env', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
    'stacks/alpha/app.env': 'X=1\n',
  });
  const outside = join(dir, 'fora');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'compose.yaml'), 'services: {}\n');
  writeFileSync(join(outside, 'app.env'), 'X=1\n');
  symlinkSync(join(outside, 'compose.yaml'), join(root, 'stacks/link.yaml'));
  symlinkSync(join(outside, 'app.env'), join(root, 'stacks/alpha/env.link'));

  const docker = writeExecutable(dir, 'docker', OK_BODY);
  const log = join(dir, 'compose.log');
  withEnv(t, { FAKE_COMPOSE_LOG: log });

  await assert.rejects(
    renderStackTargets({
      manifest: manifest([
        { id: 'alpha', compose: 'stacks/link.yaml', env: 'stacks/alpha/app.env' },
      ]),
      root,
      compose: docker,
    }),
    isCode('render-path-escape'),
  );

  await assert.rejects(
    renderStackTargets({
      manifest: manifest([
        { id: 'alpha', compose: 'stacks/alpha/compose.yaml', env: 'stacks/alpha/env.link' },
      ]),
      root,
      compose: docker,
    }),
    isCode('render-path-escape'),
  );

  assert.deepEqual(readInvocations(log), []);
});

test('recusa travessia relativa e id duplicado antes de executar o Compose', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
  });
  const docker = writeExecutable(dir, 'docker', OK_BODY);
  const log = join(dir, 'compose.log');
  withEnv(t, { FAKE_COMPOSE_LOG: log });

  await assert.rejects(
    renderStackTargets({
      manifest: manifest([{ id: 'alpha', compose: '../fora/compose.yaml' }]),
      root,
      compose: docker,
    }),
    isCode('render-input-invalid'),
  );
  await assert.rejects(
    renderStackTargets({
      manifest: manifest([
        { id: 'alpha', compose: 'stacks/alpha/compose.yaml' },
        { id: 'alpha', compose: 'stacks/alpha/compose.yaml' },
      ]),
      root,
      compose: docker,
    }),
    isCode('render-input-invalid'),
  );
  assert.deepEqual(readInvocations(log), []);
});

test('recusa render externo e Compose indisponível', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
  });
  const log = join(dir, 'compose.log');
  withEnv(t, { FAKE_COMPOSE_LOG: log });

  await assert.rejects(
    renderStackTargets({
      manifest: manifest([{ id: 'alpha', compose: 'stacks/alpha/compose.yaml' }]),
      root,
      renders: { alpha: { services: {} } },
    }),
    isCode('render-external-not-allowed'),
  );

  await assert.rejects(
    renderStackTargets({
      manifest: manifest([{ id: 'alpha', compose: 'stacks/alpha/compose.yaml' }]),
      root,
      compose: join(dir, 'docker-inexistente'),
    }),
    isCode('render-compose-unavailable'),
  );
});

test('falha do Compose não vaza stdout nem stderr', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
  });
  const docker = writeExecutable(dir, 'docker', FAIL_BODY);
  withEnv(t, { FAKE_COMPOSE_LOG: join(dir, 'compose.log') });

  const error = await rejectionOf(
    renderStackTargets({
      manifest: manifest([{ id: 'alpha', compose: 'stacks/alpha/compose.yaml' }]),
      root,
      compose: docker,
    }),
  );

  assert.equal(error.code, 'render-failed');
  assert.equal(error.exitCode, 7);
  assert.equal(error.id, 'alpha');
  const serialized = `${error.message}\n${String(error.stack)}\n${JSON.stringify(error)}`;
  assert.ok(!serialized.includes('BRUTO'));
  assert.ok(!serialized.includes('VAZAR'));
  assert.ok(!Object.prototype.hasOwnProperty.call(error, 'stdout'));
  assert.ok(!Object.prototype.hasOwnProperty.call(error, 'stderr'));
});

test('saída inválida do Compose falha sem expor o conteúdo', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
  });
  const docker = writeExecutable(dir, 'docker', INVALID_JSON_BODY);
  withEnv(t, { FAKE_COMPOSE_LOG: join(dir, 'compose.log') });

  const error = await rejectionOf(
    renderStackTargets({
      manifest: manifest([{ id: 'alpha', compose: 'stacks/alpha/compose.yaml' }]),
      root,
      compose: docker,
    }),
  );

  assert.equal(error.code, 'render-invalid-output');
  assert.ok(!error.message.includes('services'));
  assert.ok(!JSON.stringify(error).includes('services'));
});
