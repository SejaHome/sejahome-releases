import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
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
  readonly MetadataError: new (code: string, message: string) => MetadataErrorShape;
};

const metadataModule = (await import(MODULE_URL)) as MetadataModule;
const { buildInstalledMetadata, installedMetadataTarget, writeInstalledMetadata } = metadataModule;

const api: MetadataApi = {
  formatVersion,
  parseVersion,
  validateInstalledVersion,
  readInstalledVersion,
  writeInstalledVersion,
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
