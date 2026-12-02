import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';

const APPLY_URL = new URL('../scripts/stack-target-apply.mjs', import.meta.url).href;
const RENDER_URL = new URL('../scripts/stack-target-render.mjs', import.meta.url).href;
const TEMP_ROOT = '/tmp/opencode';

type ApplyPlanEntry = {
  readonly id: string;
  readonly cwd: string;
  readonly executable: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
};

type ApplyPlan = {
  readonly root: string;
  readonly stacks: readonly ApplyPlanEntry[];
};

type RenderedCompose = {
  readonly name?: string;
  readonly services: Record<string, { readonly ports?: readonly string[] }>;
};

type ApplyManifest = {
  readonly schema: 1;
  readonly stacks: readonly { readonly id: string; readonly enabled?: boolean }[];
};

type ApplyPreflight = {
  readonly ok: boolean;
  readonly digest: string | null;
  readonly stacks: readonly string[];
  readonly publications: readonly unknown[];
  readonly blockers: readonly unknown[];
};

type ApplyResult = {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
};

type StopResult = {
  readonly stopped: readonly string[];
};

type ApplyErrorShape = Error & {
  readonly code: string;
  readonly id?: string;
  readonly exitCode?: number;
  readonly applied?: readonly string[];
};

type ApplyModule = {
  readonly applyStackTargets: (options: Record<string, unknown>) => Promise<ApplyResult>;
  readonly stopStackTargets: (options: Record<string, unknown>) => Promise<StopResult>;
  readonly StackTargetApplyError: new (...args: never[]) => ApplyErrorShape;
};

type RenderModule = {
  readonly renderStackTargetsWithPlan: (options: Record<string, unknown>) => Promise<{
    readonly plan: ApplyPlan;
    readonly renders: Record<string, RenderedCompose>;
  }>;
};

const applyModule = (await import(APPLY_URL)) as ApplyModule;
const renderModule = (await import(RENDER_URL)) as RenderModule;
const { applyStackTargets, stopStackTargets } = applyModule;
const { renderStackTargetsWithPlan } = renderModule;

type Fixture = {
  readonly dir: string;
  readonly root: string;
};

type Invocation = {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly profiles: string;
};

const COMPOSE_BODY = [
  'log="${FAKE_COMPOSE_LOG:?}"',
  '{',
  '  printf "cwd\\t%s\\n" "$PWD"',
  '  printf "profiles\\t%s\\n" "${COMPOSE_PROFILES-}"',
  '  for arg in "$@"; do printf "arg\\t%s\\n" "$arg"; done',
  '} >> "$log"',
  'project=',
  'compose_file=',
  'previous=',
  'is_up=0',
  'is_stop=0',
  'for arg in "$@"; do',
  '  if [ "$previous" = "--project-name" ]; then project=$arg; fi',
  '  if [ "$previous" = "-f" ]; then compose_file=$arg; fi',
  '  if [ "$arg" = "up" ]; then is_up=1; fi',
  '  if [ "$arg" = "stop" ]; then is_stop=1; fi',
  '  previous=$arg',
  'done',
  'if [ "$is_up" -eq 1 ]; then',
  '  if [ -n "${FAKE_COMPOSE_FAIL_PROJECT:-}" ] && [ "$project" = "$FAKE_COMPOSE_FAIL_PROJECT" ]; then',
  '    printf "SAIDA-BRUTA-NAO-VAZAR\\n"',
  '    printf "ERRO-BRUTO-SEGREDO-NAO-VAZAR\\n" >&2',
  '    exit 7',
  '  fi',
  '  exit 0',
  'fi',
  'if [ "$is_stop" -eq 1 ]; then',
  '  if [ -n "${FAKE_COMPOSE_FAIL_STOP_PROJECT:-}" ] && [ "$project" = "$FAKE_COMPOSE_FAIL_STOP_PROJECT" ]; then',
  '    printf "SAIDA-BRUTA-NAO-VAZAR\\n"',
  '    printf "ERRO-BRUTO-SEGREDO-NAO-VAZAR\\n" >&2',
  '    exit 9',
  '  fi',
  '  exit 0',
  'fi',
  'stack=$(basename "$(dirname "$compose_file")")',
  'printf \'{"name":"%s","services":{"web":{"ports":["127.0.0.1:8080:80"]}}}\\n\' "$stack"',
].join('\n');

function writeExecutable(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function makeBundle(t: TestContext, files: Readonly<Record<string, string>>): Fixture {
  mkdirSync(TEMP_ROOT, { recursive: true });
  const dir = mkdtempSync(join(TEMP_ROOT, 'stack-apply-'));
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

function stackManifest(stacks: readonly Record<string, unknown>[]): Record<string, unknown> {
  return { schema: 1, stacks };
}

function asManifest(value: Record<string, unknown>): ApplyManifest {
  return value as unknown as ApplyManifest;
}

function makePreflight(ids: readonly string[], ok = true): ApplyPreflight {
  return {
    ok,
    digest: ok ? `sha256:${'a'.repeat(64)}` : null,
    stacks: [...ids],
    publications: [],
    blockers: ok ? [] : [{ code: 'destination-conflict', message: 'conflito simulado' }],
  };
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

function upInvocations(invocations: readonly Invocation[]): Invocation[] {
  return invocations.filter((invocation) => invocation.args.includes('up'));
}

async function rejectionOf(promise: Promise<unknown>): Promise<ApplyErrorShape> {
  try {
    await promise;
  } catch (error) {
    return error as ApplyErrorShape;
  }
  assert.fail('esperava rejeição');
}

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.equal((error as ApplyErrorShape).code, code);
    return true;
  };
}

test('aplica somente habilitados com argv, cwd e ambiente do plano do render', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
    'stacks/beta/compose.yaml': 'services: {}\n',
    'stacks/gamma/compose.yaml': 'services: {}\n',
  });
  const docker = writeExecutable(dir, 'docker', COMPOSE_BODY);
  const log = join(dir, 'compose.log');
  withEnv(t, { FAKE_COMPOSE_LOG: log, COMPOSE_PROFILES: 'herdado-nao-usar' });

  const manifest = asManifest(
    stackManifest([
      { id: 'alpha', compose: 'stacks/alpha/compose.yaml', project: 'alpha-dev' },
      { id: 'beta', compose: 'stacks/beta/compose.yaml', enabled: false },
      { id: 'gamma', compose: 'stacks/gamma/compose.yaml' },
    ]),
  );

  const { plan, renders } = await renderStackTargetsWithPlan({
    manifest,
    root,
    compose: docker,
  });
  assert.deepEqual(Object.keys(renders), ['alpha', 'beta', 'gamma']);

  const preflight = makePreflight(['alpha', 'beta', 'gamma']);
  const result = await applyStackTargets({ plan, manifest, preflight });

  assert.deepEqual(result.applied, ['alpha', 'gamma']);
  assert.deepEqual(result.skipped, ['beta']);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.applied));
  assert.ok(Object.isFrozen(result.skipped));

  const invocations = readInvocations(log);
  assert.equal(invocations.length, 3 + 2);

  const rootReal = realpathSync(root);
  for (const [index, entry] of plan.stacks.entries()) {
    const renderInvocation = invocations[index];
    assert.ok(renderInvocation);
    assert.equal(renderInvocation.cwd, rootReal);
    assert.equal(renderInvocation.cwd, entry.cwd);
    assert.deepEqual(renderInvocation.args, [...entry.argv, 'config', '--format', 'json']);
  }

  const up = upInvocations(invocations);
  assert.deepEqual(
    up.map((invocation) => invocation.args[upAvailableProjectIndex(invocation.args)]),
    ['alpha-dev', 'gamma'],
  );
  assert.equal(up.length, 2);
  for (const [index, entry] of plan.stacks.filter((candidate) => candidate.id !== 'beta').entries()) {
    const invocation = up[index];
    assert.ok(invocation);
    assert.equal(invocation.cwd, entry.cwd);
    assert.equal(invocation.profiles, '');
    assert.deepEqual(invocation.args, [...entry.argv, 'up', '-d']);
  }
  assert.ok(!up.some((invocation) => invocation.args.includes('beta')));
});

function upAvailableProjectIndex(args: readonly string[]): number {
  const index = args.indexOf('--project-name');
  assert.ok(index !== -1, 'esperava --project-name no argv');
  return index + 1;
}

test('preflight negado e cobertura incoerente nunca chamam up', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
    'stacks/beta/compose.yaml': 'services: {}\n',
  });
  const docker = writeExecutable(dir, 'docker', COMPOSE_BODY);
  const log = join(dir, 'compose.log');
  withEnv(t, { FAKE_COMPOSE_LOG: log });

  const manifest = asManifest(
    stackManifest([
      { id: 'alpha', compose: 'stacks/alpha/compose.yaml' },
      { id: 'beta', compose: 'stacks/beta/compose.yaml' },
    ]),
  );

  const { plan } = await renderStackTargetsWithPlan({ manifest, root, compose: docker });
  const afterRender = readInvocations(log);
  assert.equal(afterRender.length, 2);
  assert.deepEqual(upInvocations(afterRender), []);

  await assert.rejects(
    applyStackTargets({
      plan,
      manifest,
      preflight: makePreflight(['alpha', 'beta'], false),
    }),
    isCode('apply-preflight-refused'),
  );
  assert.deepEqual(readInvocations(log), afterRender);

  await assert.rejects(
    applyStackTargets({
      plan,
      manifest,
      preflight: makePreflight(['alpha']),
    }),
    isCode('apply-coverage-invalid'),
  );
  assert.deepEqual(readInvocations(log), afterRender);

  const onlyAlpha = asManifest(
    stackManifest([{ id: 'alpha', compose: 'stacks/alpha/compose.yaml' }]),
  );
  await assert.rejects(
    applyStackTargets({
      plan,
      manifest: onlyAlpha,
      preflight: makePreflight(['alpha']),
    }),
    isCode('apply-coverage-invalid'),
  );
  assert.deepEqual(readInvocations(log), afterRender);
});

test('falha do up é propagada sem vazar stdout, stderr ou ambiente', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
    'stacks/beta/compose.yaml': 'services: {}\n',
  });
  const docker = writeExecutable(dir, 'docker', COMPOSE_BODY);
  const log = join(dir, 'compose.log');
  withEnv(t, { FAKE_COMPOSE_LOG: log, FAKE_COMPOSE_FAIL_PROJECT: 'alpha' });

  const manifest = asManifest(
    stackManifest([
      { id: 'alpha', compose: 'stacks/alpha/compose.yaml' },
      { id: 'beta', compose: 'stacks/beta/compose.yaml' },
    ]),
  );

  const { plan } = await renderStackTargetsWithPlan({ manifest, root, compose: docker });
  const error = await rejectionOf(
    applyStackTargets({
      plan,
      manifest,
      preflight: makePreflight(['alpha', 'beta']),
    }),
  );

  assert.equal(error.code, 'apply-failed');
  assert.equal(error.id, 'alpha');
  assert.equal(error.exitCode, 7);
  assert.deepEqual(error.applied, []);

  const serialized = `${error.message}\n${String(error.stack)}\n${JSON.stringify(error)}`;
  assert.ok(!serialized.includes('BRUTO'));
  assert.ok(!serialized.includes('VAZAR'));
  assert.ok(!serialized.includes('herdado-nao-usar'));
  assert.ok(!Object.prototype.hasOwnProperty.call(error, 'stdout'));
  assert.ok(!Object.prototype.hasOwnProperty.call(error, 'stderr'));

  const up = upInvocations(readInvocations(log));
  assert.equal(up.length, 1);
  assert.equal(up[0]?.args[upAvailableProjectIndex(up[0].args)], 'alpha');
});

test('recusa callback, argumento externo e timeout inválido antes de qualquer up', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
  });
  const docker = writeExecutable(dir, 'docker', COMPOSE_BODY);
  const log = join(dir, 'compose.log');
  withEnv(t, { FAKE_COMPOSE_LOG: log });

  const manifest = asManifest(
    stackManifest([{ id: 'alpha', compose: 'stacks/alpha/compose.yaml' }]),
  );
  const { plan } = await renderStackTargetsWithPlan({ manifest, root, compose: docker });
  const preflight = makePreflight(['alpha']);
  const afterRender = readInvocations(log);

  await assert.rejects(
    applyStackTargets({ plan, manifest, preflight, onApplied: () => undefined }),
    isCode('apply-external-not-allowed'),
  );
  await assert.rejects(
    applyStackTargets({ plan, manifest, preflight, argv: ['compose', 'up', '-d'] }),
    isCode('apply-external-not-allowed'),
  );
  await assert.rejects(
    applyStackTargets({ plan, manifest, preflight, timeoutMs: 0 }),
    isCode('apply-input-invalid'),
  );

  assert.deepEqual(readInvocations(log), afterRender);
  assert.deepEqual(upInvocations(readInvocations(log)), []);
});

function stopInvocations(invocations: readonly Invocation[]): Invocation[] {
  return invocations.filter((invocation) => invocation.args.includes('stop'));
}

test('para somente alvos habilitados com argv exato do plano e projeto do render', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
    'stacks/beta/compose.yaml': 'services: {}\n',
    'stacks/gamma/compose.yaml': 'services: {}\n',
  });
  const docker = writeExecutable(dir, 'docker', COMPOSE_BODY);
  const log = join(dir, 'compose.log');
  withEnv(t, { FAKE_COMPOSE_LOG: log });

  const manifest = asManifest(
    stackManifest([
      { id: 'alpha', compose: 'stacks/alpha/compose.yaml', project: 'alpha-dev' },
      { id: 'beta', compose: 'stacks/beta/compose.yaml', enabled: false },
      { id: 'gamma', compose: 'stacks/gamma/compose.yaml' },
    ]),
  );
  const { plan } = await renderStackTargetsWithPlan({ manifest, root, compose: docker });

  const result = await stopStackTargets({
    plan,
    manifest,
    appliedIds: ['gamma', 'alpha'],
  });

  assert.deepEqual(result.stopped, ['alpha', 'gamma']);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.stopped));

  const stops = stopInvocations(readInvocations(log));
  assert.equal(stops.length, 2);
  for (const [index, entry] of plan.stacks
    .filter((candidate) => candidate.id !== 'beta')
    .entries()) {
    const invocation = stops[index];
    assert.ok(invocation);
    assert.equal(invocation.cwd, entry.cwd);
    assert.equal(invocation.profiles, '');
    assert.deepEqual(invocation.args, [...entry.argv, 'stop']);
    assert.ok(!invocation.args.some((argument) =>
      ['down', 'rm', '-v', '--volumes'].includes(argument)));
  }
  assert.deepEqual(
    stops.map((invocation) => invocation.args[upAvailableProjectIndex(invocation.args)]),
    ['alpha-dev', 'gamma'],
  );
  assert.deepEqual(upInvocations(readInvocations(log)), []);
});

test('parada recusa cobertura inválida e argumento externo sem chamar stop', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
    'stacks/beta/compose.yaml': 'services: {}\n',
  });
  const docker = writeExecutable(dir, 'docker', COMPOSE_BODY);
  const log = join(dir, 'compose.log');
  withEnv(t, { FAKE_COMPOSE_LOG: log });

  const manifest = asManifest(
    stackManifest([
      { id: 'alpha', compose: 'stacks/alpha/compose.yaml' },
      { id: 'beta', compose: 'stacks/beta/compose.yaml', enabled: false },
    ]),
  );
  const { plan } = await renderStackTargetsWithPlan({ manifest, root, compose: docker });
  const afterRender = readInvocations(log);

  await assert.rejects(
    stopStackTargets({ plan, manifest, appliedIds: ['alpha', 'beta'] }),
    isCode('stop-coverage-invalid'),
  );
  await assert.rejects(
    stopStackTargets({ plan, manifest, appliedIds: ['alpha', 'alpha'] }),
    isCode('stop-coverage-invalid'),
  );
  await assert.rejects(
    stopStackTargets({ plan, manifest, appliedIds: ['desconhecido'] }),
    isCode('stop-coverage-invalid'),
  );
  await assert.rejects(
    stopStackTargets({ plan, manifest, appliedIds: ['alpha'], argv: ['compose', 'stop'] }),
    isCode('stop-external-not-allowed'),
  );
  await assert.rejects(
    stopStackTargets({ plan, manifest, appliedIds: ['alpha'], timeoutMs: 0 }),
    isCode('stop-input-invalid'),
  );

  assert.deepEqual(readInvocations(log), afterRender);
  assert.deepEqual(stopInvocations(readInvocations(log)), []);
});

test('falha da parada é propagada sem vazar stdout, stderr ou ambiente', async (t) => {
  const { dir, root } = makeBundle(t, {
    'stacks/alpha/compose.yaml': 'services: {}\n',
    'stacks/beta/compose.yaml': 'services: {}\n',
  });
  const docker = writeExecutable(dir, 'docker', COMPOSE_BODY);
  const log = join(dir, 'compose.log');
  withEnv(t, { FAKE_COMPOSE_LOG: log, FAKE_COMPOSE_FAIL_STOP_PROJECT: 'alpha' });

  const manifest = asManifest(
    stackManifest([
      { id: 'alpha', compose: 'stacks/alpha/compose.yaml' },
      { id: 'beta', compose: 'stacks/beta/compose.yaml' },
    ]),
  );
  const { plan } = await renderStackTargetsWithPlan({ manifest, root, compose: docker });

  const error = await rejectionOf(
    stopStackTargets({ plan, manifest, appliedIds: ['alpha', 'beta'] }),
  );

  assert.equal(error.code, 'stop-failed');
  assert.equal(error.id, 'alpha');
  assert.equal(error.exitCode, 9);
  assert.deepEqual(error.applied, []);

  const serialized = `${error.message}\n${String(error.stack)}\n${JSON.stringify(error)}`;
  assert.ok(!serialized.includes('BRUTO'));
  assert.ok(!serialized.includes('VAZAR'));
  assert.ok(!Object.prototype.hasOwnProperty.call(error, 'stdout'));
  assert.ok(!Object.prototype.hasOwnProperty.call(error, 'stderr'));

  const stops = stopInvocations(readInvocations(log));
  assert.equal(stops.length, 1);
  assert.equal(stops[0]?.args[upAvailableProjectIndex(stops[0].args)], 'alpha');
});
