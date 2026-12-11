import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  InstalledVersionError,
  formatInstalledLabel,
  initializeDevVersion,
  publicInstalledVersion,
  readInstalledVersion,
  resolveDevVersion,
  updateDevReference,
  validateInstalledVersion,
  writeInstalledVersion,
  type DevReference,
  type InstalledVersion,
} from '../src/installed-version.js';

const COMMIT = 'a'.repeat(40);
const REFERENCE_COMMIT = 'b'.repeat(40);
const DIGEST = `sha256:${'c'.repeat(64)}`;
const REFERENCE_DIGEST = `sha256:${'d'.repeat(64)}`;
const REFERENCE_RECORD = `sha256:${'7'.repeat(64)}`;
const REFERENCE_REVISION = 3;
const INSTALLED_AT = '2026-12-09T12:00:00Z';

const cleanups: string[] = [];
test.after(() => {
  for (const dir of cleanups) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'installed-version-'));
  cleanups.push(dir);
  return dir;
}

function qa(overrides: Partial<InstalledVersion> = {}): InstalledVersion {
  return {
    schema: 1,
    environment: 'qa',
    version: '2026.12.03-rc08',
    commit: COMMIT,
    artifacts: [{ name: 'bundle', digest: DIGEST }],
    installedAt: INSTALLED_AT,
    ...overrides,
  };
}

function dev(overrides: Partial<InstalledVersion> = {}): InstalledVersion {
  return {
    schema: 1,
    environment: 'dev',
    version: '2026.12.09+dev',
    commit: COMMIT,
    artifacts: [{ name: 'bundle', digest: DIGEST }],
    installedAt: INSTALLED_AT,
    devReference: {
      version: '2026.12.03-rc08',
      commit: REFERENCE_COMMIT,
      artifacts: [{ name: 'oci', digest: REFERENCE_DIGEST }],
    },
    ...overrides,
  };
}

function fileIn(dir: string): string {
  return join(dir, 'data', 'app', 'config', 'version.json');
}

function assertTempFree(file: string): void {
  const entries = readdirSync(dirname(file));
  assert.deepEqual(entries.filter((entry) => entry.endsWith('.tmp')), []);
}

test('valida a identidade DEV CalVer e deriva o rótulo sem duplicar +dev', () => {
  const devValue = validateInstalledVersion(dev());
  assert.equal(devValue.version, '2026.12.09+dev');
  assert.equal(devValue.devReference?.version, '2026.12.03-rc08');
  assert.equal(formatInstalledLabel(devValue, 'AYHA'), 'AYHA-DEV 2026.12.09+dev');
  assert.ok(JSON.stringify(devValue).includes('"version":"2026.12.09+dev"'));

  const legacy = validateInstalledVersion({ ...dev(), version: null });
  assert.equal(formatInstalledLabel(legacy, 'AYHA'), 'AYHA-DEV 2026.12.03-rc08+dev');

  const withoutVersion = validateInstalledVersion({ ...dev(), version: null, devReference: null });
  assert.equal(formatInstalledLabel(withoutVersion, 'AYHA'), 'AYHA-DEV');

  const qaValue = validateInstalledVersion(qa());
  assert.equal(formatInstalledLabel(qaValue, 'AYHA'), 'AYHA-QA 2026.12.03-rc08');

  const prodValue = validateInstalledVersion({
    ...qa(),
    environment: 'prod',
    version: '2026.12.03',
  });
  assert.equal(formatInstalledLabel(prodValue, 'AYHA'), 'AYHA 2026.12.03');
});

test('devReference legado sem revision e record continua aceito', () => {
  const legacy = validateInstalledVersion(dev());
  assert.equal(legacy.devReference?.revision, undefined);
  assert.equal(legacy.devReference?.record, undefined);
  assert.equal(formatInstalledLabel(legacy, 'AYHA'), 'AYHA-DEV 2026.12.09+dev');
});

test('devReference aceita revision e record opcionais juntos e os preserva', () => {
  const linked = validateInstalledVersion({
    ...dev(),
    devReference: {
      version: '2026.12.03-rc08',
      commit: REFERENCE_COMMIT,
      artifacts: [{ name: 'oci', digest: REFERENCE_DIGEST }],
      revision: REFERENCE_REVISION,
      record: REFERENCE_RECORD,
    },
  });
  assert.equal(linked.devReference?.revision, REFERENCE_REVISION);
  assert.equal(linked.devReference?.record, REFERENCE_RECORD);
  assert.deepEqual(
    publicInstalledVersion(linked),
    publicInstalledVersion(validateInstalledVersion(dev())),
    'projeção pública permanece sem revision e record',
  );

  const dir = tempDir();
  const file = fileIn(dir);
  writeInstalledVersion(file, linked);
  const reread = readInstalledVersion(file);
  assert.equal(reread.devReference?.revision, REFERENCE_REVISION);
  assert.equal(reread.devReference?.record, REFERENCE_RECORD);
  assertTempFree(file);
});

test('devReference recusa presença parcial e valores inválidos de revision e record', () => {
  const reference: DevReference = {
    version: '2026.12.03-rc08',
    commit: REFERENCE_COMMIT,
    artifacts: [{ name: 'oci', digest: REFERENCE_DIGEST }],
  };
  const invalid: unknown[] = [
    { ...dev(), devReference: { ...reference, revision: REFERENCE_REVISION } },
    { ...dev(), devReference: { ...reference, record: REFERENCE_RECORD } },
    { ...dev(), devReference: { ...reference, revision: 0, record: REFERENCE_RECORD } },
    { ...dev(), devReference: { ...reference, revision: -1, record: REFERENCE_RECORD } },
    { ...dev(), devReference: { ...reference, revision: 1.5, record: REFERENCE_RECORD } },
    { ...dev(), devReference: { ...reference, revision: 1, record: 'sha256:abc' } },
    { ...dev(), devReference: { ...reference, revision: 1, record: `sha256:${'A'.repeat(64)}` } },
  ];

  for (const value of invalid) {
    assert.throws(
      () => validateInstalledVersion(value),
      (error: unknown) => error instanceof InstalledVersionError,
      JSON.stringify(value),
    );
  }
});

test('projeção pública é estável e não expõe digests, caminhos ou instalação', () => {
  const devValue = validateInstalledVersion(dev());
  assert.deepEqual(publicInstalledVersion(devValue), {
    schema: 1,
    environment: 'dev',
    version: '2026.12.09+dev',
    commit: COMMIT,
    devReference: '2026.12.03-rc08',
  });

  const withoutOfficial = validateInstalledVersion({ ...dev(), devReference: null });
  assert.deepEqual(publicInstalledVersion(withoutOfficial), {
    schema: 1,
    environment: 'dev',
    version: '2026.12.09+dev',
    commit: COMMIT,
  });

  const prodValue = validateInstalledVersion({
    ...qa(),
    environment: 'prod',
    version: '2026.12.03',
  });
  const projectedProd = publicInstalledVersion(prodValue);
  assert.deepEqual(projectedProd, {
    schema: 1,
    environment: 'prod',
    version: '2026.12.03',
    commit: COMMIT,
  });
  assert.ok(!('devReference' in projectedProd));

  const changedDigests = validateInstalledVersion({
    ...dev(),
    artifacts: [{ name: 'bundle', digest: `sha256:${'e'.repeat(64)}` }],
    installedAt: '2026-12-10T00:00:00Z',
  });
  assert.deepEqual(publicInstalledVersion(changedDigests), publicInstalledVersion(devValue));

  const serialized = JSON.stringify(publicInstalledVersion(devValue));
  assert.ok(!serialized.includes('sha256:'));
  assert.ok(!serialized.includes('artifacts'));
  assert.ok(!serialized.includes('installedAt'));
});

test('recusa versão fora do formato do ambiente, identidade curta e cruzamentos', () => {
  const invalid: unknown[] = [
    { ...dev(), version: '2026.12.03-rc08' },
    { ...dev(), version: '2026.12.03' },
    { ...dev(), version: '2026.12.03-rc08+dev' },
    { ...dev(), version: '2026.12.9+dev' },
    { ...dev(), version: '2026.13.01+dev' },
    { ...qa(), version: '2026.12.03-rc08+dev' },
    { ...qa(), version: '2026.12.11+dev' },
    { ...qa(), version: '2026.12.03' },
    { ...qa(), environment: 'prod', version: '2026.12.03-rc08' },
    { ...qa(), environment: 'qa', version: null },
    { ...qa(), environment: 'prod', version: '2026.12.03', devReference: null },
    { ...qa(), commit: 'abc123' },
    { ...qa(), artifacts: [{ name: 'bundle', digest: 'sha256:abc' }] },
    { ...qa(), artifacts: [
      { name: 'bundle', digest: DIGEST },
      { name: 'bundle', digest: DIGEST },
    ] },
  ];

  for (const value of invalid) {
    assert.throws(
      () => validateInstalledVersion(value),
      (error: unknown) => error instanceof InstalledVersionError,
      JSON.stringify(value),
    );
  }
});

test('leitura é dinâmica e observa substituição atômica externa', () => {
  const dir = tempDir();
  const file = fileIn(dir);

  writeInstalledVersion(file, qa());
  assert.equal(readInstalledVersion(file).version, '2026.12.03-rc08');

  writeInstalledVersion(file, { ...qa(), version: '2026.12.04-rc01' });
  assert.equal(readInstalledVersion(file).version, '2026.12.04-rc01');

  const external = join(dir, 'external.json');
  writeFileSync(external, JSON.stringify({ ...qa(), version: '2026.12.05-rc02' }));
  renameSync(external, file);
  assert.equal(readInstalledVersion(file).version, '2026.12.05-rc02');
});

test('escrita atômica cria diretório, persiste JSON e não deixa temporário', () => {
  const dir = tempDir();
  const file = fileIn(dir);

  writeInstalledVersion(file, qa());

  assert.deepEqual(readdirSync(dirname(file)), ['version.json']);
  assertTempFree(file);
  const text = readFileSync(file, 'utf8');
  assert.match(text, /\n$/);
  assert.equal(JSON.parse(text).commit, COMMIT);
});

test('referência DEV preserva a identidade instalada e não vira identidade', () => {
  const dir = tempDir();
  const file = fileIn(dir);
  const initial = dev();
  writeInstalledVersion(file, initial);

  const reference: DevReference = {
    version: '2026.12.03',
    commit: REFERENCE_COMMIT,
    artifacts: [{ name: 'oci', digest: REFERENCE_DIGEST }],
  };
  const updated = updateDevReference(file, reference);
  const reread = readInstalledVersion(file);

  assert.equal(updated.version, '2026.12.09+dev');
  assert.equal(reread.version, initial.version);
  assert.equal(reread.commit, initial.commit);
  assert.deepEqual(reread.artifacts, initial.artifacts);
  assert.equal(reread.installedAt, initial.installedAt);
  assert.deepEqual(reread.devReference, reference);
  assert.equal(formatInstalledLabel(reread, 'AYHA'), 'AYHA-DEV 2026.12.09+dev');
  assertTempFree(file);

  const cleared = updateDevReference(file, null);
  assert.equal(cleared.version, initial.version);
  assert.equal(cleared.commit, initial.commit);
  assert.equal(formatInstalledLabel(cleared, 'AYHA'), 'AYHA-DEV 2026.12.09+dev');
});

test('referência DEV é recusada em QA sem alterar o metadata real', () => {
  const dir = tempDir();
  const file = fileIn(dir);
  writeInstalledVersion(file, qa());
  const before = readFileSync(file, 'utf8');

  assert.throws(
    () => updateDevReference(file, {
      version: '2026.12.03',
      commit: REFERENCE_COMMIT,
      artifacts: [{ name: 'oci', digest: REFERENCE_DIGEST }],
    }),
    InstalledVersionError,
  );

  assert.equal(readFileSync(file, 'utf8'), before);
  assertTempFree(file);
});

test('falha de validação não altera metadata nem cria temporário', () => {
  const dir = tempDir();
  const file = fileIn(dir);
  writeInstalledVersion(file, qa());
  const before = readFileSync(file, 'utf8');

  assert.throws(
    () => writeInstalledVersion(file, { ...qa(), commit: 'curto' }),
    InstalledVersionError,
  );

  assert.equal(readFileSync(file, 'utf8'), before);
  assert.deepEqual(readdirSync(dirname(file)), ['version.json']);
  assertTempFree(file);
});

test('falha de rename limpa o temporário e preserva o destino', () => {
  const dir = tempDir();
  const target = join(dir, 'version.json');
  mkdirSync(target);
  writeFileSync(join(target, 'sentinel'), 'preservado');

  assert.throws(
    () => writeInstalledVersion(target, qa()),
    (error: unknown) => {
      assert.ok(error instanceof InstalledVersionError);
      assert.match(error.message, /preservado ou ausente/);
      return true;
    },
  );

  assert.equal(readFileSync(join(target, 'sentinel'), 'utf8'), 'preservado');
  assert.deepEqual(readdirSync(dir), ['version.json']);
  assertTempFree(target);
});

test('inicializa a versão DEV pela data UTC e preserva +dev entre publicações', () => {
  const first = new Date('2026-12-11T23:30:00.000Z');
  const nextDay = new Date('2026-12-12T01:00:00.000Z');

  assert.equal(initializeDevVersion(first), '2026.12.11+dev');
  assert.equal(initializeDevVersion(nextDay), '2026.12.12+dev');
  assert.equal(resolveDevVersion(null, nextDay), '2026.12.12+dev');
  assert.equal(resolveDevVersion('2026.12.11+dev', nextDay), '2026.12.11+dev');
  assert.equal(
    resolveDevVersion('2026.12.09', nextDay),
    '2026.12.12+dev',
    'versão legada sem +dev é reinicializada pela data UTC',
  );
  assert.throws(() => initializeDevVersion(new Date('inválida')), InstalledVersionError);
});

test('primeira publicação local sem version.json anterior inicializa a identidade DEV', () => {
  const dir = tempDir();
  const file = fileIn(dir);
  assert.equal(existsSync(file), false);

  const date = new Date('2026-12-11T09:00:00.000Z');
  const previous = existsSync(file) ? readInstalledVersion(file) : null;
  const initial = writeInstalledVersion(file, {
    ...dev(),
    version: resolveDevVersion(previous?.version ?? null, date),
    devReference: null,
  });

  assert.equal(initial.version, '2026.12.11+dev');
  assert.equal(readInstalledVersion(file).version, '2026.12.11+dev');
  assertTempFree(file);

  const later = new Date('2026-12-12T09:00:00.000Z');
  const republished = writeInstalledVersion(file, {
    ...initial,
    commit: 'f'.repeat(40),
    artifacts: [{ name: 'image', digest: `sha256:${'9'.repeat(64)}` }],
    installedAt: '2026-12-12T09:00:00Z',
    version: resolveDevVersion(initial.version, later),
  });

  assert.equal(republished.version, '2026.12.11+dev', 'preserva a versão da primeira publicação');
  assert.equal(republished.commit, 'f'.repeat(40));
  assert.deepEqual(republished.artifacts, [{ name: 'image', digest: `sha256:${'9'.repeat(64)}` }]);
  assertTempFree(file);
});
