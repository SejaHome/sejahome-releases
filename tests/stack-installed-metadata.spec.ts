import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  publicInstalledVersion,
  readInstalledVersion,
  validateInstalledVersion,
  writeInstalledVersion,
  type InstalledVersion,
} from '../src/installed-version.js';
import { formatVersion, parseVersion, type ReleaseVersion, type VersionFormat } from '../src/version.js';

const MODULE_URL = new URL('../scripts/stack-installed-metadata.mjs', import.meta.url).href;
const TEMP_ROOT = '/tmp/opencode';
const COMMIT = 'a'.repeat(40);
const DIGEST = `sha256:${'b'.repeat(64)}`;
const ARTIFACTS = [{ name: 'bundle', digest: DIGEST }];

type MetadataApi = {
  readonly formatVersion: (version: ReleaseVersion, format?: VersionFormat) => string;
  readonly parseVersion: (text: string) => ReleaseVersion;
  readonly validateInstalledVersion: (
    raw: unknown,
    options?: { readonly label?: string },
  ) => InstalledVersion;
  readonly readInstalledVersion: (file: string) => InstalledVersion;
  readonly writeInstalledVersion: (file: string, value: InstalledVersion) => InstalledVersion;
  readonly publicInstalledVersion: (value: InstalledVersion) => PublicProjection;
};

type PublicProjection = {
  readonly schema: 1;
  readonly environment: string;
  readonly version: string | null;
  readonly commit: string;
  readonly devReference?: string;
};

type PublicPlan = {
  readonly volumesRoot: string;
  readonly publicIdentity: string;
  readonly target: string;
  readonly bytes: Buffer;
};

type BuildInput = {
  readonly environment: string;
  readonly version: string;
  readonly commit: string;
  readonly artifacts: readonly { readonly name: string; readonly digest: string }[];
};

type MetadataErrorShape = Error & { readonly code: string };

type MetadataModule = {
  readonly buildInstalledMetadata: (api: MetadataApi, input: BuildInput) => InstalledVersion | null;
  readonly installedMetadataTarget: (
    api: MetadataApi,
    input: { readonly configRoot: string | undefined; readonly environment: string },
  ) => string;
  readonly writeInstalledMetadata: (
    api: MetadataApi,
    target: string,
    metadata: InstalledVersion,
  ) => InstalledVersion;
  readonly preparePublicInstalledMetadata: (
    api: MetadataApi,
    input: {
      readonly volumesRoot: string;
      readonly publicIdentity: string;
      readonly metadata: InstalledVersion;
    },
  ) => PublicPlan;
  readonly writePublicInstalledMetadata: (plan: PublicPlan) => void;
  readonly verifyPublicInstalledMetadata: (plan: PublicPlan) => void;
  readonly MetadataError: new (code: string, message: string) => MetadataErrorShape;
};

const metadataModule = (await import(MODULE_URL)) as MetadataModule;
const {
  buildInstalledMetadata,
  installedMetadataTarget,
  writeInstalledMetadata,
  preparePublicInstalledMetadata,
  writePublicInstalledMetadata,
  verifyPublicInstalledMetadata,
} = metadataModule;

const api: MetadataApi = {
  formatVersion,
  parseVersion,
  validateInstalledVersion,
  readInstalledVersion,
  writeInstalledVersion,
  publicInstalledVersion,
};

const cleanups: string[] = [];
test.after(() => {
  for (const dir of cleanups) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
  const dir = mkdtempSync(join(TEMP_ROOT, 'stack-installed-metadata-'));
  cleanups.push(dir);
  return dir;
}

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof metadataModule.MetadataError, 'erro precisa ser MetadataError');
    return error.code;
  }
  assert.fail('era esperado um MetadataError');
}

test('QA canônico: formato strict do manifesto e validação do metadado', () => {
  const metadata = buildInstalledMetadata(api, {
    environment: 'qa',
    version: '2026.12.03-rc1',
    commit: COMMIT,
    artifacts: ARTIFACTS,
  });

  assert.ok(metadata !== null);
  assert.equal(metadata.environment, 'qa');
  assert.equal(metadata.version, '2026.12.03-rc01');
  assert.equal(metadata.commit, COMMIT);
  assert.deepEqual(metadata.artifacts, ARTIFACTS);

  assert.equal(
    errorCode(() => buildInstalledMetadata(api, {
      environment: 'qa',
      version: 'invalida',
      commit: COMMIT,
      artifacts: ARTIFACTS,
    })),
    'metadata-version-invalid',
  );
  assert.equal(
    errorCode(() => buildInstalledMetadata(api, {
      environment: 'qa',
      version: '2026.12.03',
      commit: COMMIT,
      artifacts: ARTIFACTS,
    })),
    'metadata-invalid',
  );
  assert.equal(
    errorCode(() => buildInstalledMetadata(api, {
      environment: 'qa',
      version: '2026.12.03-rc01',
      commit: 'curto',
      artifacts: ARTIFACTS,
    })),
    'metadata-invalid',
  );

  assert.equal(buildInstalledMetadata(api, {
    environment: '',
    version: '2026.12.03-rc1',
    commit: COMMIT,
    artifacts: ARTIFACTS,
  }), null);
});

test('PROD rejeita RC e aceita apenas versão final', () => {
  assert.equal(
    errorCode(() => buildInstalledMetadata(api, {
      environment: 'prod',
      version: '2026.12.03-rc01',
      commit: COMMIT,
      artifacts: ARTIFACTS,
    })),
    'metadata-version-invalid',
  );

  const metadata = buildInstalledMetadata(api, {
    environment: 'prod',
    version: '2026.12.03',
    commit: COMMIT,
    artifacts: ARTIFACTS,
  });
  assert.ok(metadata !== null);
  assert.equal(metadata.environment, 'prod');
  assert.equal(metadata.version, '2026.12.03');
});

test('config-root inexistente, relativo ou version.json symlink é recusado', () => {
  const root = tempRoot();

  assert.equal(
    errorCode(() => installedMetadataTarget(api, {
      configRoot: join(root, 'inexistente'),
      environment: 'qa',
    })),
    'metadata-root-invalid',
  );
  assert.equal(
    errorCode(() => installedMetadataTarget(api, {
      configRoot: 'relativo/config',
      environment: 'qa',
    })),
    'metadata-root-invalid',
  );
  assert.equal(
    errorCode(() => installedMetadataTarget(api, { configRoot: undefined, environment: 'qa' })),
    'metadata-root-invalid',
  );

  const elsewhere = join(root, 'externo.json');
  writeInstalledVersion(elsewhere, {
    schema: 1,
    environment: 'qa',
    version: '2026.12.03-rc01',
    commit: COMMIT,
    artifacts: ARTIFACTS,
  });
  symlinkSync(elsewhere, join(root, 'version.json'));
  assert.equal(
    errorCode(() => installedMetadataTarget(api, { configRoot: root, environment: 'qa' })),
    'metadata-target-invalid',
  );

  unlinkSync(join(root, 'version.json'));
  writeInstalledVersion(join(root, 'version.json'), {
    schema: 1,
    environment: 'qa',
    version: '2026.12.03-rc01',
    commit: COMMIT,
    artifacts: ARTIFACTS,
  });
  assert.equal(
    errorCode(() => installedMetadataTarget(api, { configRoot: root, environment: 'prod' })),
    'metadata-target-mismatch',
  );
});

test('escrita atômica preserva ambiente e não deixa temporários', () => {
  const root = tempRoot();
  const target = installedMetadataTarget(api, { configRoot: root, environment: 'qa' });
  assert.equal(target, join(root, 'version.json'));

  const metadata = buildInstalledMetadata(api, {
    environment: 'qa',
    version: '2026.12.03-rc1',
    commit: COMMIT,
    artifacts: ARTIFACTS,
  });
  assert.ok(metadata !== null);

  const written = writeInstalledMetadata(api, target, metadata);
  assert.equal(written.environment, 'qa');

  const reread = readInstalledVersion(target);
  assert.equal(reread.environment, 'qa');
  assert.equal(reread.version, '2026.12.03-rc01');
  assert.deepEqual(reread.artifacts, ARTIFACTS);
  assert.deepEqual(readdirSync(root), ['version.json']);
  assert.match(readFileSync(target, 'utf8'), /\n$/);

  const before = readFileSync(target, 'utf8');
  assert.throws(() => writeInstalledMetadata(api, target, { ...metadata, commit: 'curto' }));
  assert.equal(readFileSync(target, 'utf8'), before);
  assert.deepEqual(readdirSync(root), ['version.json']);
  assert.equal(readInstalledVersion(target).environment, 'qa');
});

function volumesFixture(): { root: string; volumes: string } {
  const root = tempRoot();
  const volumes = join(root, 'volumes');
  mkdirSync(volumes);
  return { root, volumes };
}

function qaMetadata(): InstalledVersion {
  const metadata = buildInstalledMetadata(api, {
    environment: 'qa',
    version: '2026.12.03-rc1',
    commit: COMMIT,
    artifacts: ARTIFACTS,
  });
  assert.ok(metadata !== null);
  return metadata;
}

test('prepara, escreve e verifica por bytes a projeção oficial QA', () => {
  const { volumes } = volumesFixture();
  mkdirSync(join(volumes, 'app'));

  const plan = preparePublicInstalledMetadata(api, {
    volumesRoot: volumes,
    publicIdentity: 'app/version.json',
    metadata: qaMetadata(),
  });

  assert.equal(plan.target, join(volumes, 'app', 'version.json'));
  assert.equal(plan.publicIdentity, 'app/version.json');
  assert.deepEqual(plan.bytes, Buffer.from(`${JSON.stringify({
    schema: 1,
    environment: 'qa',
    version: '2026.12.03-rc01',
    commit: COMMIT,
  }, null, 2)}\n`, 'utf8'));
  assert.deepEqual(JSON.parse(plan.bytes.toString('utf8')), {
    schema: 1,
    environment: 'qa',
    version: '2026.12.03-rc01',
    commit: COMMIT,
  });
  assert.equal(plan.bytes.toString('utf8').includes(DIGEST), false);

  // A preparação não cria nada.
  assert.deepEqual(readdirSync(join(volumes, 'app')), []);

  const previousUmask = process.umask(0o077);
  try {
    writePublicInstalledMetadata(plan);
  } finally {
    process.umask(previousUmask);
  }
  verifyPublicInstalledMetadata(plan);

  const target = join(volumes, 'app', 'version.json');
  assert.equal(statSync(target).mode & 0o777, 0o644);
  assert.deepEqual(readFileSync(target), plan.bytes);
  assert.deepEqual(readdirSync(join(volumes, 'app')), ['version.json']);
});

test('projeção oficial DEV expõe devReference sem digests nem caminhos', () => {
  const { volumes } = volumesFixture();
  mkdirSync(join(volumes, 'dev'));

  const metadata = validateInstalledVersion({
    schema: 1,
    environment: 'dev',
    version: '2026.12.10+dev',
    commit: COMMIT,
    artifacts: ARTIFACTS,
    installedAt: '2026-12-10T00:00:00Z',
    devReference: { version: '2026.12.03-rc02', commit: COMMIT, artifacts: ARTIFACTS },
  });

  const plan = preparePublicInstalledMetadata(api, {
    volumesRoot: volumes,
    publicIdentity: 'dev/version.json',
    metadata,
  });
  assert.deepEqual(JSON.parse(plan.bytes.toString('utf8')), {
    schema: 1,
    environment: 'dev',
    version: '2026.12.10+dev',
    commit: COMMIT,
    devReference: '2026.12.03-rc02',
  });

  writePublicInstalledMetadata(plan);
  verifyPublicInstalledMetadata(plan);
});

test('preparação recusa symlink em qualquer componente e destino não regular', () => {
  const { root, volumes } = volumesFixture();
  const metadata = qaMetadata();

  const realRoot = join(root, 'real');
  mkdirSync(realRoot);
  const rootLink = join(root, 'volumes-link');
  symlinkSync(realRoot, rootLink);
  assert.equal(
    errorCode(() => preparePublicInstalledMetadata(api, {
      volumesRoot: rootLink,
      publicIdentity: 'app/version.json',
      metadata,
    })),
    'metadata-public-symlink',
  );

  const outside = join(root, 'fora');
  mkdirSync(outside);
  symlinkSync(outside, join(volumes, 'app'));
  assert.equal(
    errorCode(() => preparePublicInstalledMetadata(api, {
      volumesRoot: volumes,
      publicIdentity: 'app/version.json',
      metadata,
    })),
    'metadata-public-symlink',
  );

  mkdirSync(join(volumes, 'beta'));
  const externalFile = join(root, 'externo.json');
  writeFileSync(externalFile, '{}\n');
  symlinkSync(externalFile, join(volumes, 'beta', 'version.json'));
  assert.equal(
    errorCode(() => preparePublicInstalledMetadata(api, {
      volumesRoot: volumes,
      publicIdentity: 'beta/version.json',
      metadata,
    })),
    'metadata-public-symlink',
  );

  mkdirSync(join(volumes, 'gama', 'version.json'), { recursive: true });
  assert.equal(
    errorCode(() => preparePublicInstalledMetadata(api, {
      volumesRoot: volumes,
      publicIdentity: 'gama/version.json',
      metadata,
    })),
    'metadata-public-target-invalid',
  );

  assert.equal(
    errorCode(() => preparePublicInstalledMetadata(api, {
      volumesRoot: volumes,
      publicIdentity: 'ausente/version.json',
      metadata,
    })),
    'metadata-public-target-invalid',
  );
});

test('preparação recusa raiz inválida e identidade relativa fora do layout', () => {
  const { root, volumes } = volumesFixture();
  const metadata = qaMetadata();

  assert.equal(
    errorCode(() => preparePublicInstalledMetadata(api, {
      volumesRoot: 'volumes',
      publicIdentity: 'app/version.json',
      metadata,
    })),
    'metadata-public-root-invalid',
  );
  assert.equal(
    errorCode(() => preparePublicInstalledMetadata(api, {
      volumesRoot: join(root, 'inexistente'),
      publicIdentity: 'app/version.json',
      metadata,
    })),
    'metadata-public-root-invalid',
  );
  const fileRoot = join(root, 'arquivo');
  writeFileSync(fileRoot, '');
  assert.equal(
    errorCode(() => preparePublicInstalledMetadata(api, {
      volumesRoot: fileRoot,
      publicIdentity: 'app/version.json',
      metadata,
    })),
    'metadata-public-root-invalid',
  );

  for (const publicIdentity of [
    '',
    '/app/version.json',
    '../app/version.json',
    'app/../version.json',
    'app//version.json',
    'volumes/app/version.json',
    'app/other.json',
    'app\\version.json',
  ]) {
    assert.equal(
      errorCode(() => preparePublicInstalledMetadata(api, {
        volumesRoot: volumes,
        publicIdentity,
        metadata,
      })),
      'metadata-public-identity-invalid',
      `identidade ${publicIdentity} deveria ser recusada`,
    );
  }
});

test('escrita recusa symlink introduzido após a preparação', () => {
  const { root, volumes } = volumesFixture();
  mkdirSync(join(volumes, 'troca'));
  const plan = preparePublicInstalledMetadata(api, {
    volumesRoot: volumes,
    publicIdentity: 'troca/version.json',
    metadata: qaMetadata(),
  });

  const outside = join(root, 'fora');
  mkdirSync(outside);
  rmSync(join(volumes, 'troca'), { recursive: true });
  symlinkSync(outside, join(volumes, 'troca'));

  assert.equal(errorCode(() => writePublicInstalledMetadata(plan)), 'metadata-public-symlink');
  assert.equal(existsSync(join(outside, 'version.json')), false);
});

test('verificação por bytes recusa divergência sem expor dados e restaura', () => {
  const { volumes } = volumesFixture();
  mkdirSync(join(volumes, 'app'));
  const plan = preparePublicInstalledMetadata(api, {
    volumesRoot: volumes,
    publicIdentity: 'app/version.json',
    metadata: qaMetadata(),
  });
  writePublicInstalledMetadata(plan);
  verifyPublicInstalledMetadata(plan);

  const target = join(volumes, 'app', 'version.json');
  const otherCommit = 'c'.repeat(40);
  writeFileSync(target, `${JSON.stringify({
    schema: 1,
    environment: 'qa',
    version: '2026.12.03-rc01',
    commit: otherCommit,
  }, null, 2)}\n`);
  try {
    verifyPublicInstalledMetadata(plan);
    assert.fail('era esperado metadata-public-mismatch');
  } catch (error) {
    assert.ok(error instanceof metadataModule.MetadataError);
    assert.equal(error.code, 'metadata-public-mismatch');
    assert.equal(error.message.includes(COMMIT), false);
    assert.equal(error.message.includes(otherCommit), false);
    assert.equal(error.message.includes('2026.12.03-rc01'), false);
  }

  unlinkSync(target);
  assert.equal(errorCode(() => verifyPublicInstalledMetadata(plan)), 'metadata-public-mismatch');

  writePublicInstalledMetadata(plan);
  verifyPublicInstalledMetadata(plan);
  assert.equal(statSync(target).mode & 0o777, 0o644);
  assert.deepEqual(readFileSync(target), plan.bytes);
});
