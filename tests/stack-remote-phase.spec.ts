import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HELPER = fileURLToPath(
  new URL('../scripts/stack-remote-phase.sh', import.meta.url),
);
const TEMP_ROOT = '/tmp/opencode';
const TOKEN = '0123456789abcdef0123456789abcdef';
const STAGE_NAME = 'stack-stage.AbCd1234';

const MOCK_SSH = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$MOCK_CALL_LOG"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    -F|-o|-i|-p) shift; shift || true ;;
    -*) shift ;;
    *) break ;;
  esac
done
target=\${1:-}
cmd=\${2:-}
if [ "$target" != "$MOCK_EXPECT_TARGET" ]; then
  echo 'mock-ssh: alvo inesperado' >&2
  exit 90
fi
exec sh -c "$cmd"
`;

interface Fixture {
  readonly root: string;
  readonly stage: string;
  readonly runtimeTar: string;
  readonly digest: string;
  readonly callLog: string;
  env(overrides?: Record<string, string>): NodeJS.ProcessEnv;
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function buildRuntimeTar(root: string): { path: string; digest: string } {
  const payload = join(root, 'payload');
  mkdirSync(join(payload, 'dist'), { recursive: true });
  mkdirSync(join(payload, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(payload, 'dist', 'app.js'), 'console.log(1)\n', 'utf8');
  writeFileSync(join(payload, 'node_modules', 'dep', 'index.js'), 'module\n', 'utf8');
  symlinkSync('index.js', join(payload, 'node_modules', 'dep', 'current.js'));
  const tarPath = join(root, 'runtime-source.tar');
  const built = spawnSync(
    'tar',
    ['-C', payload, '-cf', tarPath, 'dist', 'node_modules'],
    { encoding: 'utf8' },
  );
  assert.equal(built.status, 0, built.stderr);
  return { path: tarPath, digest: sha256(tarPath) };
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(TEMP_ROOT, 'stack-remote-phase-'));
  const bin = join(root, 'bin');
  const knownHosts = join(root, 'known_hosts');
  const identity = join(root, 'identity');
  const stage = join(root, STAGE_NAME);
  const callLog = join(root, 'ssh-calls.log');
  const runtime = buildRuntimeTar(root);

  mkdirSync(bin);
  for (const [name, body] of [
    ['ssh', MOCK_SSH],
    ['hostname', '#!/usr/bin/env bash\nprintf \'%s\\n\' "${MOCK_HOSTNAME:?}"\n'],
  ] as const) {
    writeFileSync(join(bin, name), body, 'utf8');
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(knownHosts, '10.0.0.5 ssh-ed25519 AAAAC3Nza\n', 'utf8');
  writeFileSync(identity, 'chave-de-teste\n', 'utf8');
  chmodSync(identity, 0o600);
  mkdirSync(stage, { mode: 0o700 });
  chmodSync(stage, 0o700);
  writeFileSync(join(stage, 'bundle'), 'bundle\n', 'utf8');
  writeFileSync(join(stage, 'release.yaml'), 'version: 0.1.0\n', 'utf8');
  writeFileSync(join(stage, 'runtime.tar'), readFileSync(runtime.path));
  chmodSync(join(stage, 'runtime.tar'), 0o600);

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    STAGE_REMOTE_DIR: stage,
    STAGE_EXEC_TOKEN: TOKEN,
    RELEASE_RUNTIME_SHA256: runtime.digest,
    TARGET_SSH_HOST: '10.0.0.5',
    TARGET_SSH_PORT: '2222',
    TARGET_SSH_USER: 'deploy',
    TARGET_SSH_KNOWN_HOSTS: knownHosts,
    TARGET_SSH_IDENTITY: identity,
    TARGET_SSH_EXPECTED_HOSTNAME: 'destino-01',
    MOCK_EXPECT_TARGET: 'deploy@10.0.0.5',
    MOCK_HOSTNAME: 'destino-01',
    MOCK_CALL_LOG: callLog,
  };

  return {
    root,
    stage,
    runtimeTar: join(stage, 'runtime.tar'),
    digest: runtime.digest,
    callLog,
    env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
      return { ...baseEnv, ...overrides };
    },
  };
}

function run(
  fixture: Fixture,
  step: string,
  overrides: Record<string, string> = {},
): SpawnSyncReturns<string> {
  return spawnSync(HELPER, [step], {
    encoding: 'utf8',
    env: fixture.env(overrides),
  });
}

function runtimeDirs(stage: string): string[] {
  return readdirSync(stage).filter((name) =>
    /^runtime\.[A-Za-z0-9]{8}$/.test(name),
  );
}

test('prepare extrai o runtime confirmado em subdiretório privado', () => {
  const fixture = makeFixture();
  const result = run(fixture, 'prepare');
  assert.equal(result.status, 0, result.stderr);

  const runtimeDir = result.stdout.trim();
  assert.match(runtimeDir, /^\/.*\/stack-stage\.AbCd1234\/runtime\.[A-Za-z0-9]{8}$/);
  assert.equal(result.stdout.trim().split('\n').length, 1);
  assert.equal(statSync(runtimeDir).mode & 0o777, 0o700);
  assert.equal(
    readFileSync(join(runtimeDir, 'dist', 'app.js'), 'utf8'),
    'console.log(1)\n',
  );
  assert.equal(
    readlinkSync(join(runtimeDir, 'node_modules', 'dep', 'current.js')),
    'index.js',
  );
  assert.equal(
    lstatSync(join(runtimeDir, 'node_modules', 'dep', 'current.js')).isSymbolicLink(),
    true,
  );

  const marker = join(fixture.stage, '.stage.exec');
  assert.equal(readFileSync(marker, 'utf8'), `${TOKEN}\n`);
  assert.equal(statSync(marker).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(fixture.stage, 'bundle'), 'utf8'), 'bundle\n');
  const calls = readFileSync(fixture.callLog, 'utf8');
  assert.equal(calls.split('-o BatchMode=yes').length - 1, 1);
  assert.match(calls, /-o StrictHostKeyChecking=yes/);
  assert.match(calls, /-o UserKnownHostsFile=/);
});

test('prepare recusa digest divergente e não deixa runtime para trás', () => {
  const fixture = makeFixture();
  const result = run(fixture, 'prepare', {
    RELEASE_RUNTIME_SHA256: 'f'.repeat(64),
  });
  assert.equal(result.status, 65);
  assert.match(result.stderr, /sha256 do runtime diverge/);
  assert.deepEqual(runtimeDirs(fixture.stage), []);
});

test('prepare recusa membro com travessia no tar', () => {
  const fixture = makeFixture();
  const payload = join(fixture.root, 'payload-travessia');
  mkdirSync(join(payload, 'dist'), { recursive: true });
  writeFileSync(join(payload, 'dist', 'app.js'), 'x\n', 'utf8');
  const evil = join(fixture.root, 'runtime-evil.tar');
  const built = spawnSync(
    'tar',
    ['-C', payload, '--transform', 's|^|../|', '-cf', evil, 'dist'],
    { encoding: 'utf8' },
  );
  assert.equal(built.status, 0, built.stderr);
  writeFileSync(fixture.runtimeTar, readFileSync(evil));

  const result = run(fixture, 'prepare', {
    RELEASE_RUNTIME_SHA256: sha256(evil),
  });
  assert.equal(result.status, 65);
  assert.match(result.stderr, /membros fora do padrão/);
  assert.deepEqual(runtimeDirs(fixture.stage), []);
});

test('prepare recusa staging fora do padrão e symlink', () => {
  const fixture = makeFixture();
  const badName = run(fixture, 'prepare', {
    STAGE_REMOTE_DIR: join(fixture.root, 'outro'),
  });
  assert.equal(badName.status, 64);
  assert.equal(existsSync(fixture.callLog), false);

  const realStage = join(fixture.root, 'stack-stage.Real1234');
  mkdirSync(realStage, { mode: 0o700 });
  const linkStage = join(fixture.root, 'stack-stage.Link1234');
  symlinkSync(realStage, linkStage);
  const linked = run(fixture, 'prepare', { STAGE_REMOTE_DIR: linkStage });
  assert.equal(linked.status, 65);
  assert.deepEqual(runtimeDirs(realStage), []);
});

test('cleanup remove apenas o staging com posse comprovada', () => {
  const fixture = makeFixture();
  assert.equal(run(fixture, 'prepare').status, 0);
  const cleaned = run(fixture, 'cleanup');
  assert.equal(cleaned.status, 0, cleaned.stderr);
  assert.equal(existsSync(fixture.stage), false);

  const wrong = makeFixture();
  assert.equal(run(wrong, 'prepare').status, 0);
  const refused = run(wrong, 'cleanup', {
    STAGE_EXEC_TOKEN: 'b'.repeat(32),
  });
  assert.equal(refused.status, 65);
  assert.match(refused.stderr, /marcador de posse não confere/);
  assert.equal(existsSync(wrong.stage), true);
  assert.equal(existsSync(join(wrong.stage, '.stage.exec')), true);

  const absent = makeFixture();
  const missing = run(absent, 'cleanup');
  assert.equal(missing.status, 65);
  assert.match(missing.stderr, /marcador de posse ausente/);
  assert.equal(existsSync(absent.stage), true);
});

test('check executa somente o instalador em modo check e devolve recusa estruturada', () => {
  const fixture = makeFixture();
  try {
    const prepared = run(fixture, 'prepare');
    assert.equal(prepared.status, 0, prepared.stderr);
    const runtime = prepared.stdout.trim();
    mkdirSync(join(runtime, 'scripts'), { recursive: true });
    writeFileSync(join(runtime, 'scripts', 'stack-install.sh'), [
      'test "$RELEASE_MODE" = check || exit 99',
      'printf \'%s\\n\' \'{"ok":false,"blockers":[{"hostPort":8080},{"hostPort":9090}]}\' > "$RELEASE_RESULT"',
      'exit 1',
    ].join('\n'));
    const check = run(fixture, 'check', {
      RELEASE_REMOTE_RUNTIME: runtime, RELEASE_VERSION: '2026.11.04~rc1',
      RELEASE_DIGEST: `sha256:${'a'.repeat(64)}`,
    });
    assert.equal(check.status, 1, check.stderr);
    assert.deepEqual(JSON.parse(check.stdout).blockers.map((b: { hostPort: number }) => b.hostPort), [8080, 9090]);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('helper recusa steps e argumentos fora do contrato', () => {
  const fixture = makeFixture();
  for (const args of [['apply'], ['prepare', 'extra'], []]) {
    const result = spawnSync(HELPER, args, {
      encoding: 'utf8',
      env: fixture.env(),
    });
    assert.equal(result.status, 64, `${args.join(' ')}: ${result.stderr}`);
  }
  assert.equal(existsSync(fixture.callLog), false);
  rmSync(fixture.stage, { recursive: true, force: true });
});

test('apply remoto usa entradas fixas e o staging da própria execução como recibo', () => {
  const fixture = makeFixture();
  try {
    const prepared = run(fixture, 'prepare');
    assert.equal(prepared.status, 0, prepared.stderr);
    const runtime = prepared.stdout.trim();
    mkdirSync(join(runtime, 'scripts'), { recursive: true });
    writeFileSync(join(runtime, 'scripts', 'stack-install.sh'), [
      'test "$RELEASE_MODE" = apply && test "$RELEASE_STACK_ASSIGNED_IDS" = \'["alpha"]\' || exit 99',
      'test "$RELEASE_BUNDLE" = "$RELEASE_STACK_RECEIPT_DIR/bundle" || exit 98',
      'test "$RELEASE_RESULT" = "$RELEASE_STACK_RECEIPT_DIR/apply-result.json" || exit 97',
      'case "$RELEASE_STACK_COMPOSE_DIR" in /*) ;; *) exit 96 ;; esac',
      'test "$RELEASE_STACK_COMPOSE_DIR" = "$MOCK_EXPECTED_COMPOSE_DIR" || exit 95',
      'printf \'%s\\n\' \'{"ok":true,"receipt":"applied"}\' > "$RELEASE_RESULT"',
    ].join('\n'));
    const composeDir = join(fixture.root, 'installed', 'alpha', 'compose');
    const applied = run(fixture, 'apply', {
      RELEASE_REMOTE_RUNTIME: runtime, RELEASE_VERSION: '2026.11.04~rc1',
      RELEASE_DIGEST: `sha256:${'a'.repeat(64)}`, RELEASE_STACK_PARENT: join(fixture.root, 'installed'),
      RELEASE_STACK_CATALOG: join(fixture.root, 'stacks.yaml'), RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
      RELEASE_STACK_COMPOSE_DIR: composeDir, MOCK_EXPECTED_COMPOSE_DIR: composeDir,
    });
    assert.equal(applied.status, 0, applied.stderr);
    assert.deepEqual(JSON.parse(applied.stdout), { ok: true, receipt: 'applied' });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }

  const relative = makeFixture();
  try {
    const refused = run(relative, 'apply', {
      RELEASE_REMOTE_RUNTIME: join(relative.root, 'runtime'), RELEASE_VERSION: '2026.11.04~rc1',
      RELEASE_DIGEST: `sha256:${'a'.repeat(64)}`, RELEASE_STACK_PARENT: join(relative.root, 'installed'),
      RELEASE_STACK_CATALOG: join(relative.root, 'stacks.yaml'), RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
      RELEASE_STACK_COMPOSE_DIR: 'installed/alpha/compose',
    });
    assert.equal(refused.status, 64);
    assert.match(refused.stderr, /compose-dir absoluto/);
    assert.equal(existsSync(relative.callLog), false);
  } finally {
    rmSync(relative.root, { recursive: true, force: true });
  }
});
