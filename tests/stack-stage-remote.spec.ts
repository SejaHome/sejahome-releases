import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HELPER = fileURLToPath(
  new URL('../scripts/stack-stage-remote.sh', import.meta.url),
);
const TEMP_ROOT = '/tmp/opencode';
const BUNDLE_BYTES = 'conteudo-do-bundle\n';
const MANIFEST_BYTES = 'version: 0.1.0\nstacks: []\n';

const MOCK_SSH = `#!/usr/bin/env bash
set -euo pipefail
joined=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '--' ]; then shift; break; fi
  joined="$joined $1"
  shift
done
printf '%s\\n' "\${joined# }" >> "$MOCK_OPTIONS_LOG"
printf '%s\\n' "\${1:-}" >> "$MOCK_TARGET_LOG"
cmd="\${2:-}"
if [ "\${1:-}" != "$MOCK_EXPECT_TARGET" ]; then
  echo 'mock-ssh: alvo inesperado' >&2
  exit 90
fi
if [ "\${MOCK_FAIL:-}" = '1' ]; then
  cat >/dev/null
  exit 70
fi
if [ "\${MOCK_CORRUPT:-}" = '1' ]; then
  cat >/dev/null
  printf 'payload-corrompido' | sh -c "$cmd"
  exit $?
fi
if [ "\${MOCK_WRONG_RUNTIME_DIGEST:-}" = 1 ]; then
  cmd=$(printf '%s' "$cmd" | sed -E "s/[0-9a-f]{64}'$/$(printf '%064d' 0)'/")
fi
exec sh -c "$cmd"
`;

interface Fixture {
  readonly root: string;
  readonly bin: string;
  readonly knownHosts: string;
  readonly identity: string;
  readonly bundle: string;
  readonly manifest: string;
  readonly optionsLog: string;
  readonly targetLog: string;
  env(overrides?: Record<string, string>): NodeJS.ProcessEnv;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(TEMP_ROOT, 'stack-stage-remote-'));
  const bin = join(root, 'bin');
  const knownHosts = join(root, 'known_hosts');
  const identity = join(root, 'identity');
  const bundle = join(root, 'release.bundle.tar');
  const manifest = join(root, 'release.yaml');
  const optionsLog = join(root, 'ssh-options.log');
  const targetLog = join(root, 'ssh-target.log');

  mkdirSync(bin);
  const sshPath = join(bin, 'ssh');
  writeFileSync(sshPath, MOCK_SSH, 'utf8');
  chmodSync(sshPath, 0o755);
  writeFileSync(
    join(bin, 'hostname'),
    '#!/usr/bin/env bash\nprintf \'%s\\n\' "${MOCK_HOSTNAME:?}"\n',
    'utf8',
  );
  chmodSync(join(bin, 'hostname'), 0o755);
  writeFileSync(knownHosts, '10.0.0.5 ssh-ed25519 AAAAC3Nza\n', 'utf8');
  writeFileSync(identity, 'chave-de-teste\n', 'utf8');
  chmodSync(identity, 0o600);
  writeFileSync(bundle, BUNDLE_BYTES, 'utf8');
  writeFileSync(manifest, MANIFEST_BYTES, 'utf8');

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    TMPDIR: root,
    RELEASE_BUNDLE: bundle,
    RELEASE_MANIFEST: manifest,
    TARGET_SSH_HOST: '10.0.0.5',
    TARGET_SSH_PORT: '2222',
    TARGET_SSH_USER: 'deploy',
    TARGET_SSH_KNOWN_HOSTS: knownHosts,
    TARGET_SSH_IDENTITY: identity,
    TARGET_SSH_EXPECTED_HOSTNAME: 'destino-01',
    MOCK_EXPECT_TARGET: 'deploy@10.0.0.5',
    MOCK_HOSTNAME: 'destino-01',
    MOCK_OPTIONS_LOG: optionsLog,
    MOCK_TARGET_LOG: targetLog,
  };

  return {
    root,
    bin,
    knownHosts,
    identity,
    bundle,
    manifest,
    optionsLog,
    targetLog,
    env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
      return { ...baseEnv, ...overrides };
    },
  };
}

function runHelper(
  fixture: Fixture,
  overrides: Record<string, string> = {},
  args: readonly string[] = [],
): SpawnSyncReturns<string> {
  return spawnSync(HELPER, args, {
    encoding: 'utf8',
    env: fixture.env(overrides),
  });
}

function stagingDirs(root: string): string[] {
  return readdirSync(root).filter((name) => /^stack-stage\.[A-Za-z0-9]+$/.test(name));
}

test('staging feliz usa uma chamada SSH, nomes fixos e devolve só o caminho', () => {
  const fixture = makeFixture();
  try {
    const result = runHelper(fixture);
    assert.equal(result.status, 0, String(result.stderr));
    assert.equal(result.stdout, result.stdout.trimEnd() + '\n');

    const remoteDir = result.stdout.trim();
    assert.match(remoteDir, new RegExp(`^${fixture.root}/stack-stage\\.[A-Za-z0-9]{8}$`));
    assert.equal(result.stdout.split('\n').filter(Boolean).length, 1);

    const stats = statSync(remoteDir);
    assert.ok(stats.isDirectory());
    assert.equal(stats.mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(remoteDir).sort(), ['bundle', 'release.yaml']);
    assert.equal(readFileSync(join(remoteDir, 'bundle'), 'utf8'), BUNDLE_BYTES);
    assert.equal(
      readFileSync(join(remoteDir, 'release.yaml'), 'utf8'),
      MANIFEST_BYTES,
    );

    const options = readFileSync(fixture.optionsLog, 'utf8').trimEnd().split('\n');
    assert.equal(options.length, 1);
    for (const option of [
      '-F /dev/null',
      '-o BatchMode=yes',
      '-o StrictHostKeyChecking=yes',
      `-o UserKnownHostsFile=${fixture.knownHosts}`,
      '-o GlobalKnownHostsFile=/dev/null',
      '-o IdentitiesOnly=yes',
      '-o IdentityAgent=none',
      '-o PreferredAuthentications=publickey',
      '-o PasswordAuthentication=no',
      '-o KbdInteractiveAuthentication=no',
      '-o HostbasedAuthentication=no',
      '-o ProxyCommand=none',
      '-o ProxyJump=none',
      '-o UpdateHostKeys=no',
      '-o ConnectTimeout=10',
      `-i ${fixture.identity}`,
      '-p 2222',
    ]) {
      assert.ok(options[0]?.includes(option), `opção ausente: ${option}`);
    }
    assert.equal(readFileSync(fixture.targetLog, 'utf8').trim(), 'deploy@10.0.0.5');
    rmSync(remoteDir, { recursive: true, force: true });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('envio opcional inclui apenas o runtime com nome fixo', () => {
  const fixture = makeFixture();
  try {
    const runtime = join(fixture.root, 'plataforma.tar');
    writeFileSync(runtime, 'runtime de teste\n');
    const result = runHelper(fixture, { RELEASE_STAGE_RUNTIME: runtime });
    assert.equal(result.status, 0, result.stderr);
    const remote = result.stdout.trim();
    assert.deepEqual(readdirSync(remote).sort(), ['bundle', 'release.yaml', 'runtime.tar']);
    assert.deepEqual(readFileSync(join(remote, 'runtime.tar')), readFileSync(runtime));
    const refused = runHelper(fixture, {
      RELEASE_STAGE_RUNTIME: runtime, MOCK_WRONG_RUNTIME_DIGEST: '1',
    });
    assert.equal(refused.status, 65, refused.stderr);
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, /sha256.*diverge/i);
    assert.equal(readdirSync(fixture.root).filter((name) => name.startsWith('stack-stage.')).length, 1);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('falha remota devolve 65 sem caminho e sem resíduo local', () => {
  const fixture = makeFixture();
  try {
    const result = runHelper(fixture, { MOCK_FAIL: '1' });
    assert.equal(result.status, 65);
    assert.equal(result.stdout, '');
    assert.match(String(result.stderr), /staging remoto falhou/);
    assert.deepEqual(stagingDirs(fixture.root), []);
    assert.equal(readdirSync(fixture.root).some((n) => n.startsWith('stack-stage-local.')), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('tar corrompido remove o diretório remoto e não devolve caminho', () => {
  const fixture = makeFixture();
  try {
    const result = runHelper(fixture, { MOCK_CORRUPT: '1' });
    assert.equal(result.status, 65);
    assert.equal(result.stdout, '');
    assert.deepEqual(stagingDirs(fixture.root), []);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('hostname divergente falha antes de criar staging', () => {
  const fixture = makeFixture();
  try {
    const result = runHelper(fixture, { MOCK_HOSTNAME: 'outro-host' });
    assert.equal(result.status, 65);
    assert.equal(result.stdout, '');
    assert.deepEqual(stagingDirs(fixture.root), []);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('bundle symlink é recusado antes de qualquer SSH', () => {
  const fixture = makeFixture();
  try {
    const link = join(fixture.root, 'release-link.tar');
    symlinkSync(fixture.bundle, link);
    const result = runHelper(fixture, { RELEASE_BUNDLE: link });
    assert.equal(result.status, 66);
    assert.equal(result.stdout, '');
    assert.equal(existsSync(fixture.optionsLog), false);
    assert.equal(existsSync(fixture.targetLog), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('porta inválida e argumento extra são recusados antes de SSH', () => {
  const fixture = makeFixture();
  try {
    const badPort = runHelper(fixture, { TARGET_SSH_PORT: '22 -o ProxyCommand=x' });
    assert.equal(badPort.status, 64);
    assert.equal(badPort.stdout, '');

    const extraArg = runHelper(fixture, {}, ['--force']);
    assert.equal(extraArg.status, 64);
    assert.equal(extraArg.stdout, '');

    assert.equal(existsSync(fixture.optionsLog), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
