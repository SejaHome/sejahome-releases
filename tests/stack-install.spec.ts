import assert from 'node:assert/strict';
import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parse as parseYaml } from 'yaml';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEMP_ROOT = '/tmp/opencode';
const BASH = '/bin/bash';
const NODE_DIR = dirname(process.execPath);
const CHILD_PATH = [NODE_DIR, process.env.PATH ?? '/usr/bin:/bin'].join(':');

type ReleaseFixture = {
  readonly version: string;
  readonly artifacts: readonly { readonly digest: string }[];
};

const RELEASE_YAML = readFileSync(
  join(REPO_ROOT, 'fixtures', 'release.example.yaml'),
  'utf8',
);
const releaseFixture = parseYaml(RELEASE_YAML) as ReleaseFixture;
const [releaseArtifact] = releaseFixture.artifacts;
assert.ok(releaseArtifact, 'fixture release.example.yaml sem artefato');
const RELEASE_VERSION = releaseFixture.version;
const RELEASE_DIGEST = releaseArtifact.digest;

type InstallBlocker = {
  readonly code: string;
  readonly message: string;
  readonly hostPort?: number;
  readonly protocol?: string;
  readonly requestedBy?: readonly { readonly stack: string; readonly service: string }[];
  readonly occupants?: readonly { readonly owner: string; readonly state?: string }[];
};

type InstallResult = {
  readonly status: string;
  readonly ok: boolean;
  readonly mode: string;
  readonly version: string;
  readonly digest: string | null;
  readonly stacks: readonly string[];
  readonly enabled: readonly string[];
  readonly publications: number;
  readonly catalog: string;
  readonly applied?: readonly string[];
  readonly receipt?: string;
  readonly files?: number;
  readonly verification?: string;
  readonly catalogWrite?: string;
  readonly reason?: string;
  readonly blockers?: readonly InstallBlocker[];
};

type StandardLock = {
  readonly root: string;
  readonly destination: string;
  readonly owner: string;
  readonly receipt: string;
};

type FixtureOptions = {
  readonly localEnv?: boolean;
  /** Versão publicada no manifesto simulado; o padrão é a versão do fixture. */
  readonly releaseVersion?: string;
  /** Identidade pública declarada no manifesto de produto. */
  readonly publicIdentity?: string;
  readonly files?: readonly { readonly source: string; readonly target: string }[];
  /**
   * Origens declaradas no manifesto que não são criadas no artefato: provam a
   * recusa antes do up mesmo com a entrada presente no contrato.
   */
  readonly missingSources?: readonly string[];
  /**
   * Origens declaradas que entram no artefato como symlink para um arquivo
   * externo, em vez de arquivo regular.
   */
  readonly symlinkSources?: readonly string[];
  /** Declara o stack como `enabled: false` no manifesto de produto. */
  readonly disabled?: boolean;
  readonly applyState?: 'running' | 'exited';
  readonly compose: unknown;
  readonly destination: readonly unknown[];
};

type Fixture = {
  readonly dir: string;
  readonly bundle: string;
  readonly digest: string;
  readonly version: string;
  readonly installer: string;
  readonly lock: string;
  readonly result: string;
  readonly composeBin: string;
  readonly collectorBin: string;
  readonly composeLog: string;
  readonly collectorLog: string;
  readonly composeOutput: string;
  readonly destinationOutput: string;
};

/**
 * Compila `dist` num root temporário isolado e copia os scripts. Assim a suíte
 * não depende de um `dist` pré-existente nem altera o repositório.
 */
function buildIsolatedRoot(): string {
  const root = mkdtempSync(join(TEMP_ROOT, 'stack-install-root-'));
  const tsc = join(REPO_ROOT, 'node_modules', '.bin', 'tsc');
  const build = spawnSync(
    tsc,
    ['-p', 'tsconfig.build.json', '--outDir', join(root, 'dist')],
    { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, PATH: CHILD_PATH } },
  );
  if (build.error !== undefined || build.status !== 0) {
    throw new Error(
      `build isolado do dist falhou: ${build.error?.message ?? ''}\n${build.stdout ?? ''}\n${build.stderr ?? ''}`,
    );
  }

  cpSync(join(REPO_ROOT, 'schemas'), join(root, 'dist', 'schemas'), { recursive: true });
  cpSync(join(REPO_ROOT, 'scripts'), join(root, 'scripts'), { recursive: true });
  // Dependências de runtime (`yaml`, `ajv`) resolvidas pelo `node_modules` real.
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(root, 'node_modules'), 'dir');
  return root;
}

const ISOLATED_ROOT = buildIsolatedRoot();

after(() => {
  rmSync(ISOLATED_ROOT, { recursive: true, force: true });
});

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`, 'utf8');
  chmodSync(path, 0o755);
}

function makeFixture(t: TestContext, options: FixtureOptions): Fixture {
  const dir = mkdtempSync(join(TEMP_ROOT, 'stack-install-'));
  const version = options.releaseVersion ?? RELEASE_VERSION;
  const bundle = join(dir, 'bundle');
  const bin = join(dir, 'bin');
  mkdirSync(join(bundle, 'release'), { recursive: true });
  mkdirSync(join(bundle, 'stacks', 'alpha'), { recursive: true });
  mkdirSync(bin, { recursive: true });

  const fileEntries = options.files ?? [];
  const missingSources = new Set(options.missingSources ?? []);
  const symlinkSources = new Set(options.symlinkSources ?? []);
  writeFileSync(
    join(bundle, 'release', 'stacks.yaml'),
    [
      'schema: 1',
      ...(fileEntries.length === 0
        ? []
        : ['files:', ...fileEntries.flatMap((file) => [
            `  - source: ${file.source}`,
            `    target: ${file.target}`,
          ])]),
      ...(options.publicIdentity === undefined ? [] : [`publicIdentity: ${options.publicIdentity}`]),
      'stacks:',
      '  - id: alpha',
      '    compose: stacks/alpha/compose.yaml',
      '    project: alpha-dev',
      ...(options.localEnv ? ['    env: app.env'] : []),
      ...(options.disabled ? ['    enabled: false'] : []),
      '',
    ].join('\n'),
    'utf8',
  );
  for (const file of fileEntries) {
    if (missingSources.has(file.source)) continue;
    const source = join(bundle, file.source);
    if (symlinkSources.has(file.source)) {
      mkdirSync(dirname(source), { recursive: true });
      const external = join(dir, `external-${basename(file.source)}`);
      writeFileSync(external, `externo ${file.source}\n`, 'utf8');
      symlinkSync(external, source, 'file');
      continue;
    }
    if (basename(file.source).includes('.')) {
      mkdirSync(dirname(source), { recursive: true });
      writeFileSync(source, `conteúdo ${file.source}\n`, 'utf8');
    } else {
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, 'index.md'), '# conteúdo\n', 'utf8');
    }
  }
  // Uma fixture só com origens ausentes ainda precisa empacotar `files/`.
  if (fileEntries.length > 0) mkdirSync(join(bundle, 'files'), { recursive: true });
  writeFileSync(join(bundle, 'stacks', 'alpha', 'compose.yaml'), 'services:\n  web: {}\n', 'utf8');
  const archive = join(dir, 'bundle.tar');
  const packed = spawnSync(
    'tar',
    ['-cf', archive, '-C', bundle, 'release', 'stacks', ...(fileEntries.length === 0 ? [] : ['files'])],
    { encoding: 'utf8' },
  );
  assert.equal(packed.status, 0, packed.stderr);
  const digest = `sha256:${createHash('sha256').update(readFileSync(archive)).digest('hex')}`;
  writeFileSync(
    join(dir, 'release.yaml'),
    RELEASE_YAML
      .replaceAll(RELEASE_DIGEST, digest)
      .replace(`version: ${RELEASE_VERSION}`, `version: ${version}`),
    'utf8',
  );

  const composeOutput = join(dir, 'compose.json');
  const destinationOutput = join(dir, 'destination.json');
  const composeLog = join(dir, 'compose.log');
  const collectorLog = join(dir, 'collector.log');
  writeFileSync(composeOutput, `${JSON.stringify(options.compose)}\n`, 'utf8');
  writeFileSync(destinationOutput, `${JSON.stringify(options.destination)}\n`, 'utf8');

  const composeBin = join(bin, 'compose');
  writeExecutable(
    composeBin,
    [
      'printf "compose\\n" >> "$MOCK_COMPOSE_LOG"',
      ...(options.localEnv ? [
        'printf "%s\\n" "$@" | grep -Fx -- "$RELEASE_STACK_CONFIG_ROOT/app.env" >/dev/null || exit 42',
        '[ "$COMPOSE_DISABLE_ENV_FILE" = 1 ] || exit 43',
      ] : []),
      ...(options.applyState ? [
        'case " $* " in',
        '  *" up -d "*) if [ -n "${MOCK_REQUIRED_FILE:-}" ] && [ ! -f "$MOCK_REQUIRED_FILE" ]; then printf "up-missing\\n" >> "$MOCK_COMPOSE_LOG"; exit 44; fi; if [ -n "${MOCK_CAPTURE_FILE:-}" ] && [ -n "${MOCK_REQUIRED_FILE:-}" ] && [ -f "$MOCK_REQUIRED_FILE" ]; then cp -- "$MOCK_REQUIRED_FILE" "$MOCK_CAPTURE_FILE"; fi; printf "up\\n" >> "$MOCK_COMPOSE_LOG"; exit 0 ;;',
        `  *" ps --format json "*) printf "ps\\n" >> "$MOCK_COMPOSE_LOG"; printf '%s\\n' '[{"Service":"web","State":"${options.applyState}"}]'; exit 0 ;;`,
        'esac',
      ] : []),
      'cat "$MOCK_COMPOSE_OUTPUT"',
    ].join('\n'),
  );

  const collectorBin = join(bin, 'collector');
  writeExecutable(
    collectorBin,
    [
      'printf "collector\\n" >> "$MOCK_COLLECTOR_LOG"',
      'cat "$MOCK_COLLECTOR_OUTPUT"',
    ].join('\n'),
  );

  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    dir,
    bundle: archive,
    digest,
    version,
    installer: join(ISOLATED_ROOT, 'scripts', 'stack-install.sh'),
    lock: join(dir, 'host.lock'),
    result: join(dir, 'result.json'),
    composeBin,
    collectorBin,
    composeLog,
    collectorLog,
    composeOutput,
    destinationOutput,
  };
}

function installerEnv(
  fixture: Fixture,
  extra: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: CHILD_PATH,
    TMPDIR: fixture.dir,
    RELEASE_MODE: 'check',
    RELEASE_LOCK: fixture.lock,
    RELEASE_MANIFEST: join(fixture.dir, 'release.yaml'),
    RELEASE_STACKS: '',
    RELEASE_VERSION: fixture.version,
    RELEASE_DIGEST: fixture.digest,
    RELEASE_BUNDLE: fixture.bundle,
    RELEASE_RESULT: fixture.result,
    RELEASE_STACK_CATALOG: '',
    RELEASE_STACK_RECEIPT_DIR: '',
    RELEASE_STACK_COMPOSE: fixture.composeBin,
    RELEASE_STACK_COLLECTOR: fixture.collectorBin,
    RENDER_JSON: '',
    DESTINATION_JSON: '',
    _STACK_INSTALL_LOCK_HELD: '',
    MOCK_COMPOSE_LOG: fixture.composeLog,
    MOCK_COMPOSE_OUTPUT: fixture.composeOutput,
    MOCK_COLLECTOR_LOG: fixture.collectorLog,
    MOCK_COLLECTOR_OUTPUT: fixture.destinationOutput,
    ...extra,
  };
}

function runInstaller(fixture: Fixture): SpawnSyncReturns<string> {
  return spawnSync(BASH, [fixture.installer], {
    encoding: 'utf8',
    env: installerEnv(fixture),
  });
}

function makeStandardLock(fixture: Fixture): StandardLock {
  const root = join(fixture.dir, 'lock-root');
  const receiptDir = join(fixture.dir, 'receipts');
  mkdirSync(root);
  mkdirSync(receiptDir, { mode: 0o700 });
  return {
    root,
    destination: 'alpha-dev',
    owner: 'SejaHome/sejahome-releases:run-1:1',
    receipt: join(receiptDir, 'token'),
  };
}

function standardEnv(
  fixture: Fixture,
  lock: StandardLock,
  extra: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  return installerEnv(fixture, {
    RELEASE_LOCK: '',
    RELEASE_LOCK_ROOT: lock.root,
    RELEASE_LOCK_DESTINATION: lock.destination,
    RELEASE_LOCK_OWNER: lock.owner,
    RELEASE_LOCK_RECEIPT: lock.receipt,
    RELEASE_AUTHORIZATION: 'autorizacao-de-teste',
    RELEASE_ACCESS_EVIDENCE: 'evidencia-de-teste',
    ...extra,
  });
}

function runStandard(
  fixture: Fixture,
  lock: StandardLock,
  extra: Readonly<Record<string, string>> = {},
): SpawnSyncReturns<string> {
  return spawnSync(BASH, [fixture.installer], {
    encoding: 'utf8',
    env: standardEnv(fixture, lock, extra),
  });
}

function runLockAction(
  action: 'acquire' | 'release',
  lock: StandardLock,
  owner = lock.owner,
  receipt = lock.receipt,
): SpawnSyncReturns<string> {
  return spawnSync(
    join(ISOLATED_ROOT, 'scripts', 'stack-install-lock.sh'),
    [action, lock.root, lock.destination, owner, receipt],
    { encoding: 'utf8' },
  );
}

function readResult(path: string): InstallResult {
  return JSON.parse(readFileSync(path, 'utf8')) as InstallResult;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(path: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`arquivo não apareceu: ${path}`);
    await delay(20);
  }
}

test('dois conflitos de destino distintos no mesmo resultado e exit 1', (t) => {
  const fixture = makeFixture(t, {
    compose: {
      name: 'alpha',
      services: {
        web: { ports: [{ mode: 'ingress', target: 80, published: '8081', protocol: 'tcp' }] },
        api: { ports: [{ mode: 'ingress', target: 80, published: '8082', protocol: 'tcp' }] },
      },
    },
    destination: [
      { hostPort: 8081, protocol: 'tcp', owner: 'legado-web', state: 'published', hostIp: '0.0.0.0' },
      { hostPort: 8082, protocol: 'tcp', owner: 'legado-api', state: 'occupied', hostIp: '::' },
    ],
  });

  const execution = runInstaller(fixture);

  assert.equal(execution.status, 1, execution.stderr);
  assert.equal(execution.stdout, '', 'falha não deve imprimir resumo de sucesso');

  const payload = readResult(fixture.result);
  assert.equal(payload.status, 'refused');
  assert.equal(payload.ok, false);
  assert.equal(payload.mode, 'check');
  assert.equal(payload.version, RELEASE_VERSION);
  assert.equal(payload.publications, 2);
  assert.equal(payload.catalog, '');
  assert.equal(payload.reason, 'preflight-refused');

  const blockers = payload.blockers ?? [];
  assert.equal(blockers.length, 2, 'ambos os conflitos devem ir no mesmo resultado');
  assert.deepEqual(blockers.map((blocker) => blocker.code), [
    'destination-conflict',
    'destination-conflict',
  ]);
  assert.deepEqual(blockers.map((blocker) => blocker.hostPort), [8081, 8082]);
  assert.deepEqual(blockers.map((blocker) => blocker.protocol), ['tcp', 'tcp']);

  assert.deepEqual(blockers[0]?.requestedBy, [
    { stack: 'alpha', service: 'web' },
  ]);
  assert.deepEqual(blockers[1]?.requestedBy, [
    { stack: 'alpha', service: 'api' },
  ]);
  assert.deepEqual(blockers[0]?.occupants, [{ owner: 'legado-web', state: 'published' }]);
  assert.deepEqual(blockers[1]?.occupants, [{ owner: 'legado-api', state: 'occupied' }]);

  assert.equal(
    execution.stderr.match(/\[destination-conflict\]/g)?.length,
    2,
    'todos os conflitos devem ser propagados em stderr',
  );
  assert.match(execution.stderr, /8081\/tcp/);
  assert.match(execution.stderr, /8082\/tcp/);

  assert.equal(readFileSync(fixture.composeLog, 'utf8'), 'compose\n');
  assert.equal(readFileSync(fixture.collectorLog, 'utf8'), 'collector\n');
});

test('coleta remota devolve apenas listas e deixa a decisão de conflito para o runner', (t) => {
  const fixture = makeFixture(t, {
    compose: { services: { web: { ports: [{ target: 80, published: 8080, protocol: 'tcp' }] } } },
    destination: [{ hostPort: 8080, protocol: 'tcp', owner: 'vizinho',
      composeProject: 'vizinho-projeto', composeService: 'web', ssListener: true }],
  });
  const execution = spawnSync(BASH, [fixture.installer], {
    env: installerEnv(fixture, { RELEASE_STACK_COLLECT: '1' }), encoding: 'utf8',
  });
  assert.equal(execution.status, 0, execution.stderr);
  assert.deepEqual(JSON.parse(readFileSync(fixture.result, 'utf8')), {
    requests: [{ stack: 'alpha', service: 'web', hostPort: 8080, protocol: 'tcp' }],
    occupations: [{ hostPort: 8080, protocol: 'tcp', owner: 'vizinho',
      composeProject: 'vizinho-projeto', composeService: 'web', ssListener: true }],
  });
});

test('sem porta de host o coletor não é executado e o check passa', (t) => {
  const fixture = makeFixture(t, {
    compose: {
      name: 'alpha',
      services: {
        web: { expose: ['80'] },
      },
    },
    destination: [],
  });

  const execution = runInstaller(fixture);

  assert.equal(execution.status, 0, execution.stderr);
  assert.match(execution.stdout, /check ok/);

  const payload = readResult(fixture.result);
  assert.equal(payload.status, 'ok');
  assert.equal(payload.ok, true);
  assert.equal(payload.mode, 'check');
  assert.equal(payload.digest, fixture.digest);
  assert.equal(payload.publications, 0);
  assert.equal(payload.catalog, '');
  assert.equal(Object.hasOwn(payload, 'blockers'), false);

  assert.equal(existsSync(fixture.collectorLog), false, 'coletor não deve ser chamado');
  assert.equal(readFileSync(fixture.composeLog, 'utf8'), 'compose\n');
});

test('env declarado exige configuração local e é passado ao Compose fora do bundle', (t) => {
  const fixture = makeFixture(t, { localEnv: true, compose: { services: { web: {} } }, destination: [] });
  const configRoot = join(fixture.dir, 'config');
  mkdirSync(configRoot);
  writeFileSync(join(configRoot, 'app.env'), 'COMPOSE_PROFILES=extra\n');
  const missing = spawnSync(BASH, [fixture.installer], {
    env: installerEnv(fixture, { RELEASE_STACK_CONFIG_ROOT: '' }), encoding: 'utf8',
  });
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /env-root-missing/);
  assert.equal(existsSync(fixture.composeLog), false);
  const configured = spawnSync(BASH, [fixture.installer], {
    env: installerEnv(fixture, { RELEASE_STACK_CONFIG_ROOT: configRoot }), encoding: 'utf8',
  });
  assert.equal(configured.status, 0, configured.stderr);
  assert.equal(readResult(fixture.result).ok, true);
});

test('bundle alterado após a declaração do digest bloqueia antes do render', (t) => {
  const fixture = makeFixture(t, { compose: { services: { web: {} } }, destination: [] });
  writeFileSync(fixture.bundle, Buffer.concat([readFileSync(fixture.bundle), Buffer.from('alterado')]));
  const execution = runInstaller(fixture);
  assert.equal(execution.status, 1, execution.stderr);
  assert.match(execution.stderr, /bundle-verification-failed/);
  assert.equal(existsSync(fixture.composeLog), false);
  assert.equal(existsSync(fixture.collectorLog), false);
  assert.equal(readResult(fixture.result).ok, false);
});

test('apply verifica antes do catálogo e retém a árvore após início do up', (t) => {
  for (const state of ['running', 'exited'] as const) {
    const fixture = makeFixture(t, {
      localEnv: true, applyState: state, compose: { services: { web: {} } }, destination: [],
    });
    const parent = join(fixture.dir, 'installed');
    const configRoot = join(fixture.dir, 'config');
    const catalog = join(fixture.dir, 'stacks.yaml');
    const neighbor = 'stacks:\n  - id: beta\n    compose: /fixture/beta.yaml\n    enabled: false\n';
    mkdirSync(parent, { mode: 0o700 });
    mkdirSync(configRoot);
    writeFileSync(join(configRoot, 'app.env'), 'COMPOSE_PROFILES=extra\n');
    writeFileSync(catalog, neighbor);
    const result = spawnSync(BASH, [fixture.installer], {
      env: installerEnv(fixture, {
        RELEASE_MODE: 'apply', RELEASE_STACK_PARENT: parent,
        RELEASE_STACK_CATALOG: catalog, RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
        RELEASE_STACK_CONFIG_ROOT: configRoot,
      }), encoding: 'utf8',
    });
    assert.equal(result.status, state === 'running' ? 0 : 1, result.stderr);
    assert.match(readFileSync(fixture.composeLog, 'utf8'), /up\n[\s\S]*ps\n/);
    const catalogText = readFileSync(catalog, 'utf8');
    if (state === 'running') {
      assert.ok(catalogText.startsWith(neighbor));
      assert.ok(catalogText.includes(`env: ${join(configRoot, 'app.env')}`));
      const compose = catalogText.match(/^    compose: (.*stack-target-.*)$/m)?.[1];
      assert.ok(compose && existsSync(compose));
    } else {
      assert.equal(catalogText, neighbor);
      assert.ok(readdirSync(parent).some((entry) =>
        existsSync(join(parent, entry, 'stacks', 'alpha', 'compose.yaml'))));
      assert.equal(readResult(fixture.result).ok, false);
      assert.match(result.stderr, /verify/);
    }
  }
});

test('apply com recibo grava applied e deixa verificação e catálogo pendentes', (t) => {
  const fixture = makeFixture(t, {
    localEnv: true, applyState: 'running', compose: { services: { web: {} } }, destination: [],
  });
  const parent = join(fixture.dir, 'installed');
  const configRoot = join(fixture.dir, 'config');
  const catalog = join(fixture.dir, 'stacks.yaml');
  const receiptDir = join(fixture.dir, 'receipt');
  const neighbor = 'stacks:\n  - id: beta\n    compose: /fixture/beta.yaml\n    enabled: false\n';
  mkdirSync(parent, { mode: 0o700 });
  mkdirSync(configRoot);
  mkdirSync(receiptDir, { mode: 0o700 });
  writeFileSync(join(configRoot, 'app.env'), 'COMPOSE_PROFILES=extra\n');
  writeFileSync(catalog, neighbor);

  const result = spawnSync(BASH, [fixture.installer], {
    env: installerEnv(fixture, {
      RELEASE_MODE: 'apply', RELEASE_STACK_PARENT: parent,
      RELEASE_STACK_CATALOG: catalog, RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
      RELEASE_STACK_CONFIG_ROOT: configRoot,
      RELEASE_STACK_RECEIPT_DIR: receiptDir,
    }), encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  const log = readFileSync(fixture.composeLog, 'utf8');
  assert.match(log, /(?:^|\n)up\n/);
  assert.doesNotMatch(log, /(?:^|\n)ps\n/);
  assert.equal(readFileSync(catalog, 'utf8'), neighbor);

  const receipt = JSON.parse(readFileSync(join(receiptDir, 'receipt.json'), 'utf8')) as {
    readonly stage: string;
    readonly digest: string;
    readonly tree: string;
    readonly applied: readonly string[];
  };
  assert.equal(receipt.stage, 'applied');
  assert.equal(receipt.digest, fixture.digest);
  assert.deepEqual(receipt.applied, ['alpha']);
  assert.ok(existsSync(join(receipt.tree, 'stacks', 'alpha', 'compose.yaml')));

  const payload = readResult(fixture.result);
  assert.equal(payload.ok, true);
  assert.equal(payload.receipt, 'applied');
  assert.equal(payload.verification, 'pending');
  assert.equal(payload.catalogWrite, 'pending');
});

test('check recusa RELEASE_STACK_RECEIPT_DIR sem renderizar', (t) => {
  const fixture = makeFixture(t, { compose: { services: { web: {} } }, destination: [] });
  const receiptDir = join(fixture.dir, 'receipt');
  mkdirSync(receiptDir, { mode: 0o700 });

  const result = spawnSync(BASH, [fixture.installer], {
    env: installerEnv(fixture, { RELEASE_STACK_RECEIPT_DIR: receiptDir }), encoding: 'utf8',
  });

  assert.equal(result.status, 64, result.stderr);
  assert.equal(existsSync(fixture.composeLog), false);
  assert.equal(existsSync(fixture.result), false);
});

test('standard recusa concorrência e marcador sem posse antes do preflight', (t) => {
  const fixture = makeFixture(t, { compose: { services: { web: {} } }, destination: [] });
  const lock = makeStandardLock(fixture);
  const otherReceipt = `${lock.receipt}.other`;
  const otherOwner = `${lock.owner}-other`;
  const acquired = runLockAction('acquire', lock, otherOwner, otherReceipt);
  assert.equal(acquired.status, 0, acquired.stderr);
  try {
    const occupied = runStandard(fixture, lock);
    assert.equal(occupied.status, 75, occupied.stderr);
  } finally {
    const released = runLockAction('release', lock, otherOwner, otherReceipt);
    assert.equal(released.status, 0, released.stderr);
  }
  const result = runStandard(fixture, lock, { _STACK_INSTALL_STANDARD: '1' });
  assert.equal(result.status, 75, result.stderr);
  assert.match(result.stderr, /posse do lock não comprovada/);
  assert.equal(existsSync(fixture.composeLog), false);
  assert.equal(existsSync(fixture.collectorLog), false);
});

test('standard mantém o lock persistente do runner durante o check e libera ao final', (t) => {
  const fixture = makeFixture(t, {
    compose: {
      name: 'alpha',
      services: {
        web: { ports: [{ mode: 'ingress', target: 80, published: '8081', protocol: 'tcp' }] },
      },
    },
    destination: [],
  });
  const lock = makeStandardLock(fixture);
  const evidence = join(fixture.dir, 'lock-evidence');
  writeExecutable(
    fixture.collectorBin,
    [
      'printf "collector\\n" >> "$MOCK_COLLECTOR_LOG"',
      'lock_dir="$RELEASE_LOCK_ROOT/$RELEASE_LOCK_DESTINATION.lock"',
      'if [ ! -e "$MOCK_LEGACY_LOCK" ]; then legacy=absent; else legacy=present; fi',
      'if [ -d "$lock_dir" ] && [ ! -L "$lock_dir" ]; then lockdir=private-dir; else lockdir=invalid; fi',
      'if [ -f "$lock_dir/ready" ] && [ ! -L "$lock_dir/ready" ]; then ready=present; else ready=absent; fi',
      'owner=$(cat -- "$lock_dir/owner" 2>/dev/null || true)',
      'token=$(cat -- "$RELEASE_LOCK_RECEIPT" 2>/dev/null || true)',
      'digest=$(printf "%s\\n" "$token" | sha256sum | cut -d" " -f1)',
      'stored=$(cat -- "$lock_dir/receipt.sha256" 2>/dev/null || true)',
      'if [ -n "$token" ] && [ "$digest" = "$stored" ]; then receipt=match; else receipt=mismatch; fi',
      'printf "legacy=%s\\nlock-dir=%s\\nready=%s\\nowner=%s\\nreceipt=%s\\nmarker=%s\\n" \\',
      '  "$legacy" "$lockdir" "$ready" "$owner" "$receipt" "${_STACK_INSTALL_STANDARD:-}" > "$MOCK_LOCK_EVIDENCE"',
      'cat "$MOCK_COLLECTOR_OUTPUT"',
    ].join('\n'),
  );

  assert.equal(existsSync(lock.receipt), false, 'comprovante não pode existir antes da execução');
  assert.equal(existsSync(fixture.lock), false, 'lock legado não pode existir antes da execução');

  const execution = runStandard(fixture, lock, {
    MOCK_LOCK_EVIDENCE: evidence,
    MOCK_LEGACY_LOCK: fixture.lock,
  });

  assert.equal(execution.status, 0, execution.stderr);
  assert.match(execution.stdout, /check ok/);

  assert.equal(
    readFileSync(evidence, 'utf8'),
    [
      'legacy=absent',
      'lock-dir=private-dir',
      'ready=present',
      `owner=${lock.owner}`,
      'receipt=match',
      'marker=1',
      '',
    ].join('\n'),
    'o check roda sob o lock do runner, sem o flock legado',
  );

  const payload = readResult(fixture.result);
  assert.equal(payload.ok, true);
  assert.equal(payload.status, 'ok');
  assert.equal(payload.mode, 'check');
  assert.equal(payload.publications, 1);
  assert.equal(readFileSync(fixture.composeLog, 'utf8'), 'compose\n');
  assert.equal(readFileSync(fixture.collectorLog, 'utf8'), 'collector\n');

  assert.equal(
    existsSync(join(lock.root, `${lock.destination}.lock`)),
    false,
    'o lock persistente deve ser liberado ao final',
  );
  assert.equal(existsSync(lock.receipt), false, 'o comprovante deve ser removido ao final');
  assert.equal(existsSync(fixture.lock), false, 'o flock legado nunca deve ser usado');
});

for (const applyState of ['running', 'exited'] as const) {
  test(`standard apply QA só grava metadado após verify (${applyState})`, (t) => {
    const fixture = makeFixture(t, {
      localEnv: true, applyState, compose: { services: { web: {} } }, destination: [],
    });
    const parent = join(fixture.dir, 'installed');
    const configRoot = join(fixture.dir, 'config');
    const catalog = join(fixture.dir, 'stacks.yaml');
    const neighbor = 'stacks:\n  - id: beta\n    compose: /fixture/beta.yaml\n    enabled: false\n';
    mkdirSync(parent, { mode: 0o700 });
    mkdirSync(configRoot);
    writeFileSync(join(configRoot, 'app.env'), 'COMPOSE_PROFILES=extra\n');
    writeFileSync(catalog, neighbor);
    const result = runStandard(fixture, makeStandardLock(fixture), {
      RELEASE_MODE: 'apply', RELEASE_STACK_PARENT: parent,
      RELEASE_STACK_CATALOG: catalog, RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
      RELEASE_STACK_CONFIG_ROOT: configRoot, RELEASE_STACK_ENVIRONMENT: 'qa',
    });
    const metadata = join(configRoot, 'version.json');
    assert.equal(result.status, applyState === 'running' ? 0 : 1, result.stderr);
    assert.match(readFileSync(fixture.composeLog, 'utf8'), /\bup\n[\s\S]*\bps\n/);
    if (applyState === 'running') {
      const installed = JSON.parse(readFileSync(metadata, 'utf8'));
      assert.equal(installed.environment, 'qa');
      assert.equal(installed.version, '2026.11.04-rc01');
      assert.match(installed.commit, /^[a-f0-9]{40}$/);
      assert.ok(installed.artifacts.some((item: { digest: string }) => item.digest === fixture.digest));
    } else {
      assert.equal(readResult(fixture.result).ok, false);
      assert.equal(existsSync(metadata), false);
      assert.equal(readFileSync(catalog, 'utf8'), neighbor);
    }
  });
}

test('apply publica arquivos declarados e preserva conteúdo local', (t) => {
  const fixture = makeFixture(t, {
    applyState: 'running',
    compose: { services: { web: {} } },
    destination: [],
    files: [
      { source: 'files/docs', target: 'alpha-dev/docs' },
      { source: 'files/mkdocs.yml', target: 'alpha-dev/mkdocs.yml' },
    ],
  });
  const data = join(fixture.dir, 'data');
  const configDir = join(data, 'config');
  const volumes = join(data, 'volumes', 'alpha-dev');
  const parent = join(fixture.dir, 'installed');
  const catalog = join(fixture.dir, 'stacks.yaml');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(volumes, { recursive: true });
  mkdirSync(parent, { mode: 0o700 });
  writeFileSync(join(volumes, 'local.txt'), 'local\n', 'utf8');
  writeFileSync(catalog, 'stacks: []\n', 'utf8');

  const result = runStandard(fixture, makeStandardLock(fixture), {
    RELEASE_MODE: 'apply',
    RELEASE_STACK_PARENT: parent,
    RELEASE_STACK_CATALOG: catalog,
    RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
    RELEASE_STACK_COMPOSE_DIR: configDir,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(volumes, 'docs', 'index.md'), 'utf8'), '# conteúdo\n');
  assert.match(readFileSync(join(volumes, 'mkdocs.yml'), 'utf8'), /files\/mkdocs.yml/);
  assert.equal(readFileSync(join(volumes, 'local.txt'), 'utf8'), 'local\n');
  assert.equal(readResult(fixture.result).files, 2);
  assert.match(readFileSync(catalog, 'utf8'), /id: alpha/);
});

test('apply recusa publicar sobre conteúdo existente sem backup', (t) => {
  const fixture = makeFixture(t, {
    applyState: 'running',
    compose: { services: { web: {} } },
    destination: [],
    files: [{ source: 'files/docs', target: 'alpha-dev/docs' }],
  });
  const data = join(fixture.dir, 'data');
  const configDir = join(data, 'config');
  const parent = join(fixture.dir, 'installed');
  const catalog = join(fixture.dir, 'stacks.yaml');
  mkdirSync(join(data, 'volumes', 'alpha-dev', 'docs'), { recursive: true });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(parent, { mode: 0o700 });
  writeFileSync(join(data, 'volumes', 'alpha-dev', 'docs', 'index.md'), 'antigo\n', 'utf8');
  writeFileSync(catalog, 'stacks: []\n', 'utf8');

  const result = runStandard(fixture, makeStandardLock(fixture), {
    RELEASE_MODE: 'apply',
    RELEASE_STACK_PARENT: parent,
    RELEASE_STACK_CATALOG: catalog,
    RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
    RELEASE_STACK_COMPOSE_DIR: configDir,
  });

  assert.equal(result.status, 1, result.stderr);
  assert.equal(readFileSync(join(data, 'volumes', 'alpha-dev', 'docs', 'index.md'), 'utf8'), 'antigo\n');
  assert.doesNotMatch(readFileSync(fixture.composeLog, 'utf8'), /(?:^|\n)up\n/, 'nada deve ser aplicado');
  const payload = readResult(fixture.result);
  assert.equal(payload.ok, false);
  assert.ok(payload.blockers?.some((item) => item.code === 'backup-dir-required'));
});

test('lock ocupado retorna 75 sem renderizar nem gravar resultado', async (t) => {
  const fixture = makeFixture(t, {
    compose: {
      name: 'alpha',
      services: {
        web: { ports: [{ target: 80, published: '8081', protocol: 'tcp' }] },
      },
    },
    destination: [],
  });

  const ready = join(fixture.dir, 'lock-ready');
  const holderScript = `: > ${JSON.stringify(ready)}; sleep 30`;
  const holder = spawn(
    join(ISOLATED_ROOT, 'scripts', 'stack-target-lock.sh'),
    [fixture.lock, BASH, '-c', holderScript],
    { stdio: 'ignore' },
  );
  const holderExit = new Promise<number | null>((resolve) => {
    holder.once('exit', (code) => resolve(code));
  });

  t.after(async () => {
    holder.kill('SIGKILL');
    await holderExit;
  });

  await waitForFile(ready);

  const execution = runInstaller(fixture);

  assert.equal(execution.status, 75, execution.stderr);
  assert.equal(execution.stdout, '');
  assert.match(execution.stderr, /lock ocupado/);

  assert.equal(existsSync(fixture.result), false, 'não deve gravar resultado');
  assert.equal(existsSync(fixture.composeLog), false, 'não deve renderizar');
  assert.equal(existsSync(fixture.collectorLog), false, 'não deve coletar portas');
});

test('apply publica arquivo declarado e sobe após o alvo existir', (t) => {
  const fixture = makeFixture(t, {
    applyState: 'running',
    compose: { services: { web: {} } },
    destination: [],
    files: [{ source: 'files/mkdocs.yml', target: 'alpha-dev/mkdocs.yml' }],
  });
  const data = join(fixture.dir, 'data');
  const configDir = join(data, 'config');
  const volumes = join(data, 'volumes', 'alpha-dev');
  const parent = join(fixture.dir, 'installed');
  const catalog = join(fixture.dir, 'stacks.yaml');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(volumes, { recursive: true });
  mkdirSync(parent, { mode: 0o700 });
  writeFileSync(catalog, 'stacks: []\n', 'utf8');
  const target = join(volumes, 'mkdocs.yml');

  const result = runStandard(fixture, makeStandardLock(fixture), {
    RELEASE_MODE: 'apply',
    RELEASE_STACK_PARENT: parent,
    RELEASE_STACK_CATALOG: catalog,
    RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
    RELEASE_STACK_COMPOSE_DIR: configDir,
    MOCK_REQUIRED_FILE: target,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readResult(fixture.result).files, 1);
  assert.match(readFileSync(fixture.composeLog, 'utf8'), /(?:^|\n)up\n/);
  assert.ok(existsSync(target), 'o alvo deve ser publicado antes do up');
  assert.match(readFileSync(target, 'utf8'), /files\/mkdocs\.yml/);
});

test('apply PROD publica marcador publicIdentity antes do up igual ao version.json', (t) => {
  const fixture = makeFixture(t, {
    releaseVersion: '2026.11.04',
    publicIdentity: 'alpha-dev/docs/version.json',
    applyState: 'running',
    compose: { services: { web: {} } },
    destination: [],
    files: [{ source: 'files/docs', target: 'alpha-dev/docs' }],
  });
  const data = join(fixture.dir, 'data');
  const configDir = join(data, 'config');
  const volumes = join(data, 'volumes', 'alpha-dev');
  const parent = join(fixture.dir, 'installed');
  const catalog = join(fixture.dir, 'stacks.yaml');
  const captured = join(fixture.dir, 'marker-at-up.json');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(volumes, { recursive: true });
  mkdirSync(parent, { mode: 0o700 });
  writeFileSync(catalog, 'stacks: []\n', 'utf8');
  const marker = join(volumes, 'docs', 'version.json');

  const result = runStandard(fixture, makeStandardLock(fixture), {
    RELEASE_MODE: 'apply',
    RELEASE_STACK_PARENT: parent,
    RELEASE_STACK_CATALOG: catalog,
    RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
    RELEASE_STACK_COMPOSE_DIR: configDir,
    RELEASE_STACK_CONFIG_ROOT: configDir,
    RELEASE_STACK_ENVIRONMENT: 'prod',
    MOCK_REQUIRED_FILE: marker,
    MOCK_CAPTURE_FILE: captured,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(fixture.composeLog, 'utf8'), /(?:^|\n)up\n/);
  assert.ok(existsSync(captured), 'o up deve ocorrer depois de o marcador existir');

  const persisted = JSON.parse(readFileSync(join(configDir, 'version.json'), 'utf8'));
  const atUp = JSON.parse(readFileSync(captured, 'utf8'));
  assert.equal(persisted.environment, 'prod');
  assert.equal(persisted.version, '2026.11.04');
  assert.equal(persisted.commit, '0123456789abcdef0123456789abcdef01234567');
  assert.deepEqual(atUp, {
    schema: 1,
    environment: persisted.environment,
    version: persisted.version,
    commit: persisted.commit,
  });
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), atUp);
  assert.equal(readResult(fixture.result).ok, true);
});

test('apply recusa origem ausente antes do up e não cria o alvo', (t) => {
  const fixture = makeFixture(t, {
    applyState: 'running',
    compose: { services: { web: {} } },
    destination: [],
    files: [{ source: 'files/missing.txt', target: 'alpha-dev/missing.txt' }],
    missingSources: ['files/missing.txt'],
  });
  const data = join(fixture.dir, 'data');
  const configDir = join(data, 'config');
  const volumes = join(data, 'volumes', 'alpha-dev');
  const parent = join(fixture.dir, 'installed');
  const catalog = join(fixture.dir, 'stacks.yaml');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(volumes, { recursive: true });
  mkdirSync(parent, { mode: 0o700 });
  writeFileSync(catalog, 'stacks: []\n', 'utf8');
  const target = join(volumes, 'missing.txt');

  const result = runStandard(fixture, makeStandardLock(fixture), {
    RELEASE_MODE: 'apply',
    RELEASE_STACK_PARENT: parent,
    RELEASE_STACK_CATALOG: catalog,
    RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
    RELEASE_STACK_COMPOSE_DIR: configDir,
    MOCK_REQUIRED_FILE: target,
  });

  assert.equal(result.status, 1, result.stderr);
  const payload = readResult(fixture.result);
  assert.equal(payload.reason, 'apply-refused');
  assert.ok(payload.blockers?.some((item) => item.code === 'files-source-missing'));
  const log = existsSync(fixture.composeLog) ? readFileSync(fixture.composeLog, 'utf8') : '';
  assert.doesNotMatch(log, /(?:^|\n)up(?:-missing)?\n/, 'nada deve subir');
  assert.equal(existsSync(target), false, 'o alvo não deve ser criado');
});

test('apply recusa alvo symlink e mantém o diretório externo intocado', (t) => {
  const fixture = makeFixture(t, {
    applyState: 'running',
    compose: { services: { web: {} } },
    destination: [],
    files: [{ source: 'files/mkdocs.yml', target: 'alpha-dev/mkdocs.yml' }],
  });
  const data = join(fixture.dir, 'data');
  const configDir = join(data, 'config');
  const volumesRoot = join(data, 'volumes');
  const external = join(fixture.dir, 'external');
  const parent = join(fixture.dir, 'installed');
  const catalog = join(fixture.dir, 'stacks.yaml');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(volumesRoot, { recursive: true });
  mkdirSync(external);
  symlinkSync(external, join(volumesRoot, 'alpha-dev'), 'dir');
  mkdirSync(parent, { mode: 0o700 });
  writeFileSync(catalog, 'stacks: []\n', 'utf8');
  const target = join(volumesRoot, 'alpha-dev', 'mkdocs.yml');

  const result = runStandard(fixture, makeStandardLock(fixture), {
    RELEASE_MODE: 'apply',
    RELEASE_STACK_PARENT: parent,
    RELEASE_STACK_CATALOG: catalog,
    RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
    RELEASE_STACK_COMPOSE_DIR: configDir,
    MOCK_REQUIRED_FILE: target,
  });

  assert.equal(result.status, 1, result.stderr);
  const payload = readResult(fixture.result);
  assert.equal(payload.reason, 'apply-refused');
  assert.ok(payload.blockers?.some((item) => item.code === 'files-target-symlink'));
  assert.deepEqual(readdirSync(external), [], 'o externo deve permanecer vazio');
  const log = existsSync(fixture.composeLog) ? readFileSync(fixture.composeLog, 'utf8') : '';
  assert.doesNotMatch(log, /(?:^|\n)up(?:-missing)?\n/, 'nada deve subir');
});

test('apply recusa RELEASE_STACK_COMPOSE_DIR relativo antes do up', (t) => {
  const fixture = makeFixture(t, {
    applyState: 'running',
    compose: { services: { web: {} } },
    destination: [],
  });
  const data = join(fixture.dir, 'data');
  const configDir = join(data, 'config');
  const volumes = join(data, 'volumes', 'alpha-dev');
  const parent = join(fixture.dir, 'installed');
  const catalog = join(fixture.dir, 'stacks.yaml');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(volumes, { recursive: true });
  mkdirSync(parent, { mode: 0o700 });
  writeFileSync(catalog, 'stacks: []\n', 'utf8');

  const result = runStandard(fixture, makeStandardLock(fixture), {
    RELEASE_MODE: 'apply',
    RELEASE_STACK_PARENT: parent,
    RELEASE_STACK_CATALOG: catalog,
    RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
    RELEASE_STACK_COMPOSE_DIR: 'data/config',
  });

  assert.equal(result.status, 1, result.stderr);
  const payload = readResult(fixture.result);
  assert.equal(payload.reason, 'apply-refused');
  assert.ok(payload.blockers?.some((item) => item.code === 'compose-dir-invalid'));
  const log = existsSync(fixture.composeLog) ? readFileSync(fixture.composeLog, 'utf8') : '';
  assert.doesNotMatch(log, /(?:^|\n)up(?:-missing)?\n/, 'nada deve subir');
});

test('apply repetido com backup preserva conteúdo local e registra o tar', (t) => {
  const fixture = makeFixture(t, {
    applyState: 'running',
    compose: { services: { web: {} } },
    destination: [],
    files: [{ source: 'files/mkdocs.yml', target: 'alpha-dev/mkdocs.yml' }],
  });
  const data = join(fixture.dir, 'data');
  const configDir = join(data, 'config');
  const volumes = join(data, 'volumes', 'alpha-dev');
  const parent = join(fixture.dir, 'installed');
  const catalog = join(fixture.dir, 'stacks.yaml');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(volumes, { recursive: true });
  mkdirSync(parent, { mode: 0o700 });
  writeFileSync(catalog, 'stacks: []\n', 'utf8');
  const target = join(volumes, 'mkdocs.yml');
  const lock = makeStandardLock(fixture);

  const first = runStandard(fixture, lock, {
    RELEASE_MODE: 'apply',
    RELEASE_STACK_PARENT: parent,
    RELEASE_STACK_CATALOG: catalog,
    RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
    RELEASE_STACK_COMPOSE_DIR: configDir,
    MOCK_REQUIRED_FILE: target,
  });
  assert.equal(first.status, 0, first.stderr);
  assert.ok(existsSync(target), 'o alvo deve existir após a primeira aplicação');

  writeFileSync(join(volumes, 'extra.txt'), 'extra\n', 'utf8');

  const today = new Date();
  const day = [
    today.getFullYear(),
    String(today.getMonth() + 1).padStart(2, '0'),
    String(today.getDate()).padStart(2, '0'),
  ].join('-');
  const dayRoot = join('/usr/share/sejahome/tmp/ia', day);
  mkdirSync(dayRoot, { recursive: true });
  const backupDir = mkdtempSync(join(dayRoot, 'stack-install-backup-'));
  chmodSync(backupDir, 0o700);
  t.after(() => {
    rmSync(backupDir, { recursive: true, force: true });
  });

  const second = runStandard(fixture, lock, {
    RELEASE_MODE: 'apply',
    RELEASE_STACK_PARENT: parent,
    RELEASE_STACK_CATALOG: catalog,
    RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
    RELEASE_STACK_COMPOSE_DIR: configDir,
    RELEASE_STACK_BACKUP_DIR: backupDir,
    MOCK_REQUIRED_FILE: target,
  });

  assert.equal(second.status, 0, second.stderr);
  const archive = join(backupDir, 'alpha-dev.tar');
  assert.ok(existsSync(archive), 'o tar do backup deve existir');
  assert.ok(existsSync(`${archive}.sha256`), 'o hash do backup deve existir');
  assert.ok(existsSync(join(backupDir, 'alpha-dev.backup.json')), 'o metadado do backup deve existir');
  assert.equal(statSync(backupDir).mode & 0o777, 0o700, 'o backupDir deve permanecer 0700');
  const listed = spawnSync('tar', ['-tf', archive], { encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /extra\.txt/);
  assert.equal(readFileSync(join(volumes, 'extra.txt'), 'utf8'), 'extra\n');
  assert.equal(readResult(fixture.result).ok, true);
});

test('apply recusa stack disabled com conteúdo existente sem alvo de backup', (t) => {
  const fixture = makeFixture(t, {
    disabled: true,
    applyState: 'running',
    compose: { services: { web: {} } },
    destination: [],
    files: [{ source: 'files/docs', target: 'alpha-dev/docs' }],
  });
  const data = join(fixture.dir, 'data');
  const configDir = join(data, 'config');
  const volumes = join(data, 'volumes', 'alpha-dev');
  const parent = join(fixture.dir, 'installed');
  const catalog = join(fixture.dir, 'stacks.yaml');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(volumes, 'docs'), { recursive: true });
  mkdirSync(parent, { mode: 0o700 });
  writeFileSync(join(volumes, 'docs', 'index.md'), '# existente\n', 'utf8');
  writeFileSync(catalog, 'stacks: []\n', 'utf8');

  const today = new Date();
  const day = [
    today.getFullYear(),
    String(today.getMonth() + 1).padStart(2, '0'),
    String(today.getDate()).padStart(2, '0'),
  ].join('-');
  const dayRoot = join('/usr/share/sejahome/tmp/ia', day);
  mkdirSync(dayRoot, { recursive: true });
  const backupDir = mkdtempSync(join(dayRoot, 'stack-install-backup-'));
  chmodSync(backupDir, 0o700);
  t.after(() => {
    rmSync(backupDir, { recursive: true, force: true });
  });

  const result = runStandard(fixture, makeStandardLock(fixture), {
    RELEASE_MODE: 'apply',
    RELEASE_STACK_PARENT: parent,
    RELEASE_STACK_CATALOG: catalog,
    RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
    RELEASE_STACK_COMPOSE_DIR: configDir,
    RELEASE_STACK_BACKUP_DIR: backupDir,
    MOCK_REQUIRED_FILE: join(volumes, 'docs', 'index.md'),
  });

  assert.equal(result.status, 1, result.stderr);
  const payload = readResult(fixture.result);
  assert.equal(payload.reason, 'apply-refused');
  assert.ok(payload.blockers?.some((item) => item.code === 'backup-target-required'));
  const log = existsSync(fixture.composeLog) ? readFileSync(fixture.composeLog, 'utf8') : '';
  assert.doesNotMatch(log, /(?:^|\n)up(?:-missing)?\n/, 'nada deve subir');
  assert.deepEqual(
    readdirSync(backupDir).filter((entry) => entry.endsWith('.tar')),
    [],
    'nenhum tar deve ser criado',
  );
});

test('apply cria composeDir ausente em data/config', (t) => {
  const fixture = makeFixture(t, {
    applyState: 'running',
    compose: { services: { web: {} } },
    destination: [],
  });
  const data = join(fixture.dir, 'data');
  const composeDir = join(data, 'config-ausente');
  const parent = join(fixture.dir, 'installed');
  const catalog = join(fixture.dir, 'stacks.yaml');
  mkdirSync(parent, { mode: 0o700 });
  writeFileSync(catalog, 'stacks: []\n', 'utf8');
  assert.equal(existsSync(composeDir), false, 'o composeDir não pode existir antes da aplicação');

  const result = runStandard(fixture, makeStandardLock(fixture), {
    RELEASE_MODE: 'apply',
    RELEASE_STACK_PARENT: parent,
    RELEASE_STACK_CATALOG: catalog,
    RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
    RELEASE_STACK_COMPOSE_DIR: composeDir,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(statSync(composeDir).isDirectory(), true, 'o composeDir deve virar diretório real');
  assert.equal(readResult(fixture.result).ok, true);
});

test('apply recusa composeDir com ancestral symlink', (t) => {
  const fixture = makeFixture(t, {
    applyState: 'running',
    compose: { services: { web: {} } },
    destination: [],
  });
  const data = join(fixture.dir, 'data');
  const external = join(fixture.dir, 'external-compose');
  const link = join(data, 'link');
  const composeDir = join(link, 'config');
  const parent = join(fixture.dir, 'installed');
  const catalog = join(fixture.dir, 'stacks.yaml');
  mkdirSync(data, { recursive: true });
  mkdirSync(external);
  symlinkSync(external, link, 'dir');
  mkdirSync(parent, { mode: 0o700 });
  writeFileSync(catalog, 'stacks: []\n', 'utf8');

  const result = runStandard(fixture, makeStandardLock(fixture), {
    RELEASE_MODE: 'apply',
    RELEASE_STACK_PARENT: parent,
    RELEASE_STACK_CATALOG: catalog,
    RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
    RELEASE_STACK_COMPOSE_DIR: composeDir,
  });

  assert.equal(result.status, 1, result.stderr);
  const payload = readResult(fixture.result);
  assert.equal(payload.reason, 'apply-refused');
  assert.ok(payload.blockers?.some((item) => item.code === 'compose-dir-invalid'));
  const log = existsSync(fixture.composeLog) ? readFileSync(fixture.composeLog, 'utf8') : '';
  assert.doesNotMatch(log, /(?:^|\n)up(?:-missing)?\n/, 'nada deve subir');
  assert.deepEqual(readdirSync(external), [], 'o externo deve permanecer intocado');
});

test('apply recusa origem symlink antes do up e não copia nada', (t) => {
  const fixture = makeFixture(t, {
    applyState: 'running',
    compose: { services: { web: {} } },
    destination: [],
    files: [{ source: 'files/link.txt', target: 'alpha-dev/link.txt' }],
    symlinkSources: ['files/link.txt'],
  });
  const data = join(fixture.dir, 'data');
  const configDir = join(data, 'config');
  const volumes = join(data, 'volumes', 'alpha-dev');
  const parent = join(fixture.dir, 'installed');
  const catalog = join(fixture.dir, 'stacks.yaml');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(volumes, { recursive: true });
  mkdirSync(parent, { mode: 0o700 });
  writeFileSync(catalog, 'stacks: []\n', 'utf8');
  const target = join(volumes, 'link.txt');

  const result = runStandard(fixture, makeStandardLock(fixture), {
    RELEASE_MODE: 'apply',
    RELEASE_STACK_PARENT: parent,
    RELEASE_STACK_CATALOG: catalog,
    RELEASE_STACK_ASSIGNED_IDS: '["alpha"]',
    RELEASE_STACK_COMPOSE_DIR: configDir,
  });

  assert.equal(result.status, 1, result.stderr);
  const payload = readResult(fixture.result);
  assert.equal(payload.reason, 'bundle-refused');
  assert.ok(
    payload.blockers?.some((item) => item.code === 'bundle-verification-failed'),
    JSON.stringify(payload.blockers),
  );
  const log = existsSync(fixture.composeLog) ? readFileSync(fixture.composeLog, 'utf8') : '';
  assert.doesNotMatch(log, /(?:^|\n)up(?:-missing)?\n/, 'nada deve subir');
  assert.equal(existsSync(target), false, 'o alvo não deve ser copiado');
  assert.deepEqual(readdirSync(volumes), [], 'o volume deve permanecer vazio');
});
