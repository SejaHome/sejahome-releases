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
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const RENDER_URL = new URL('../scripts/stack-target-render.mjs', import.meta.url).href;
const VERIFY_URL = new URL('../scripts/stack-target-verify.mjs', import.meta.url).href;
const TEMP_ROOT = '/tmp/opencode';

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

type RenderedCompose = {
  readonly name?: string;
  readonly services: Record<string, { readonly profiles?: readonly string[] }>;
};

type RenderModule = {
  readonly renderStackTargetsWithPlan: (options: Record<string, unknown>) => Promise<{
    readonly plan: RenderPlan;
    readonly renders: Record<string, RenderedCompose>;
  }>;
};

type VerifyErrorShape = Error & {
  readonly code: string;
  readonly id?: string;
  readonly service?: string;
};

type VerifyModule = {
  readonly verifyStackTargets: (options: Record<string, unknown>) => Promise<{
    readonly ok: true;
    readonly stacks: readonly { readonly id: string; readonly services: readonly string[] }[];
  }>;
  readonly StackTargetVerifyError: new (...args: never[]) => VerifyErrorShape;
};

type Invocation = {
  readonly args: readonly string[];
  readonly cwd: string;
};

const renderModule = (await import(RENDER_URL)) as RenderModule;
const verifyModule = (await import(VERIFY_URL)) as VerifyModule;
const { renderStackTargetsWithPlan } = renderModule;
const { verifyStackTargets } = verifyModule;

const ALPHA_RENDER = JSON.stringify({
  name: 'alpha',
  services: {
    api: { restart: 'unless-stopped' },
    worker: { restart: 'unless-stopped' },
    tools: { profiles: ['tools'], restart: 'no' },
    disabled: { deploy: { replicas: 0 } },
  },
});

const BETA_RENDER = JSON.stringify({
  name: 'beta',
  services: { 'beta-api': {} },
});

const DOCKER_BODY = [
  'log="${FAKE_COMPOSE_LOG:?}"',
  '{',
  '  printf "cwd\\t%s\\n" "$PWD"',
  '  for arg in "$@"; do printf "arg\\t%s\\n" "$arg"; done',
  '} >> "$log"',
  'command=',
  'compose_file=',
  'previous=',
  'for arg in "$@"; do',
  '  if [ "$previous" = "-f" ]; then compose_file=$arg; fi',
  '  case "$arg" in config|ps) command=$arg ;; esac',
  '  previous=$arg',
  'done',
  'stack=$(basename "$(dirname "$compose_file")")',
  'if [ "$command" = "config" ]; then',
  `  if [ "$stack" = "alpha" ]; then printf '%s\\n' '${ALPHA_RENDER}';`,
  `  elif [ "$stack" = "beta" ]; then printf '%s\\n' '${BETA_RENDER}';`,
  '  else printf \'{"name":"%s","services":{}}\\n\' "$stack"; fi',
  'else',
  '  cat "${FAKE_PS_FILE:?}"',
  'fi',
].join('\n');

function writeExecutable(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function makeBundle(t: TestContext): { dir: string; root: string } {
  mkdirSync(TEMP_ROOT, { recursive: true });
  const dir = mkdtempSync(join(TEMP_ROOT, 'stack-verify-'));
  const root = join(dir, 'bundle');
  mkdirSync(join(root, 'stacks/alpha'), { recursive: true });
  mkdirSync(join(root, 'stacks/beta'), { recursive: true });
  writeFileSync(join(root, 'stacks/alpha/compose.yaml'), 'services: {}\n');
  writeFileSync(join(root, 'stacks/beta/compose.yaml'), 'services: {}\n');
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, root };
}

function withEnv(
  t: TestContext,
  values: Readonly<Record<string, string | undefined>>,
): void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function readInvocations(logPath: string): Invocation[] {
  let raw: string;
  try {
    raw = readFileSync(logPath, 'utf8');
  } catch {
    return [];
  }
  const records: Invocation[] = [];
  let current: { args: string[]; cwd: string } | undefined;
  for (const line of raw.split('\n')) {
    if (line === '') continue;
    const separator = line.indexOf('\t');
    const kind = separator === -1 ? line : line.slice(0, separator);
    const value = separator === -1 ? '' : line.slice(separator + 1);
    if (kind === 'cwd') {
      current = { args: [], cwd: value };
      records.push(current);
    } else if (kind === 'arg') {
      assert.ok(current, 'arg sem cabeçalho de invocação');
      current.args.push(value);
    }
  }
  return records;
}

async function rejectionOf(promise: Promise<unknown>): Promise<VerifyErrorShape> {
  try {
    await promise;
  } catch (error) {
    return error as VerifyErrorShape;
  }
  assert.fail('esperava rejeição');
}

async function setup(t: TestContext): Promise<{
  dir: string;
  plan: RenderPlan;
  renders: Record<string, RenderedCompose>;
  psFile: string;
  log: string;
}> {
  const { dir, root } = makeBundle(t);
  const docker = writeExecutable(dir, 'docker', DOCKER_BODY);
  const log = join(dir, 'compose.log');
  const psFile = join(dir, 'ps.json');
  writeFileSync(psFile, '[]\n');
  withEnv(t, {
    FAKE_COMPOSE_LOG: log,
    FAKE_PS_FILE: psFile,
    COMPOSE_PROFILES: undefined,
  });

  const { plan, renders } = await renderStackTargetsWithPlan({
    manifest: {
      schema: 1,
      stacks: [
        { id: 'alpha', compose: 'stacks/alpha/compose.yaml' },
        { id: 'beta', compose: 'stacks/beta/compose.yaml' },
      ],
    },
    root,
    compose: docker,
  });
  return { dir, plan, renders, psFile, log };
}

test('aprova só alvos aplicados e verifica serviço com profile presente no render', async (t) => {
  const { plan, renders, psFile, log } = await setup(t);

  // O render já traz o serviço com profile; a verificação não reinterpreta o
  // ambiente do processo, que aqui não declara COMPOSE_PROFILES.
  assert.equal(plan.stacks[0]?.env.COMPOSE_PROFILES, undefined);
  assert.deepEqual(renders.alpha?.services.tools?.profiles, ['tools']);

  writeFileSync(
    psFile,
    JSON.stringify([
      { Service: 'api', State: 'running', Health: 'healthy' },
      { Service: 'worker', State: 'running' },
      { Service: 'tools', State: 'running' },
      { Service: 'migrate', State: 'exited' },
    ]),
  );

  const result = await verifyStackTargets({
    plan,
    renders: { ...renders, beta: {} },
    appliedIds: ['alpha'],
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.stacks, [{ id: 'alpha', services: ['api', 'worker', 'tools'] }]);
  assert.ok(!JSON.stringify(result).includes('migrate'));

  const invocations = readInvocations(log);
  assert.equal(invocations.length, 3);
  const ps = invocations[2];
  assert.ok(ps);
  assert.equal(ps.cwd, realpathSync(plan.root));
  assert.deepEqual(ps.args, [...plan.stacks[0]!.argv, 'ps', '--format', 'json']);
});

test('aceita NDJSON do Compose ps com prova em mock', async (t) => {
  const { plan, renders, psFile } = await setup(t);
  writeFileSync(
    psFile,
    [
      JSON.stringify({ Service: 'api', State: 'running', Health: 'healthy' }),
      JSON.stringify({ Service: 'worker', State: 'running' }),
      JSON.stringify({ Service: 'tools', State: 'running' }),
      '',
    ].join('\n'),
  );

  const result = await verifyStackTargets({ plan, renders, appliedIds: ['alpha'] });

  assert.deepEqual(result.stacks, [{ id: 'alpha', services: ['api', 'worker', 'tools'] }]);
});

test('aceita uma única linha NDJSON de um projeto com um serviço', async (t) => {
  const { plan, psFile } = await setup(t);
  writeFileSync(psFile, JSON.stringify({ Service: 'api', State: 'running', Health: '' }) + '\n');
  const result = await verifyStackTargets({
    plan, renders: { alpha: { services: { api: {} } } }, appliedIds: ['alpha'],
  });
  assert.deepEqual(result.stacks, [{ id: 'alpha', services: ['api'] }]);
});

test('bloqueia saúde iniciando, serviço ausente, resposta malformada, alvo não aplicado e estado externo', async (t) => {
  const { plan, renders, psFile } = await setup(t);

  writeFileSync(psFile, JSON.stringify([{ Service: 'api', State: 'running', Health: 'starting' }]));
  const unhealthy = await rejectionOf(
    verifyStackTargets({ plan, renders, appliedIds: ['alpha'] }),
  );
  assert.equal(unhealthy.code, 'verify-health-blocked');
  assert.equal(unhealthy.id, 'alpha');
  assert.equal(unhealthy.service, 'api');

  writeFileSync(psFile, JSON.stringify([{ Service: 'api', State: 'running', Health: 'healthy' }]));
  const missing = await rejectionOf(verifyStackTargets({ plan, renders, appliedIds: ['alpha'] }));
  assert.equal(missing.code, 'verify-service-missing');
  assert.equal(missing.service, 'worker');

  writeFileSync(psFile, 'RESPOSTA-BRUTA-NAO-VAZAR\n');
  const malformed = await rejectionOf(verifyStackTargets({ plan, renders, appliedIds: ['alpha'] }));
  assert.equal(malformed.code, 'verify-invalid-output');
  const serialized = `${malformed.message}\n${String(malformed.stack)}\n${JSON.stringify(malformed)}`;
  assert.ok(!serialized.includes('BRUTA'));
  assert.ok(!serialized.includes('VAZAR'));

  const betaMissingRender = await rejectionOf(
    verifyStackTargets({ plan, renders: { ...renders, beta: {} }, appliedIds: ['beta'] }),
  );
  assert.equal(betaMissingRender.code, 'verify-render-invalid');

  const unknown = await rejectionOf(
    verifyStackTargets({ plan, renders, appliedIds: ['gamma'] }),
  );
  assert.equal(unknown.code, 'verify-input-invalid');

  const omitted = await rejectionOf(verifyStackTargets({ plan, renders }));
  assert.equal(omitted.code, 'verify-input-invalid');

  const external = await rejectionOf(
    verifyStackTargets({
      plan,
      renders,
      appliedIds: ['alpha'],
      state: [{ Service: 'api', State: 'running' }],
    }),
  );
  assert.equal(external.code, 'verify-external-not-allowed');
});
