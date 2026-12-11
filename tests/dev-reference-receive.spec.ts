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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  OfficialReferenceReceiveError,
  filePublicProjection,
  receiveOfficialReference,
  type PublicProjectionAdapter,
  type PublicProjectionDeclaration,
  type ReceiveOfficialReferenceInput,
} from '../src/dev-reference-receive.js';
import type { OfficialReferencePayload } from '../src/dev-reference-receiver.js';
import type { DestinationLockHandle } from '../src/dev-reference-sync.js';
import {
  readInstalledVersion,
  writeInstalledVersion,
  type InstalledVersion,
} from '../src/installed-version.js';

const PRODUCT = 'app';
const DEV_VERSION = '2026.12.11+dev';
const OFFICIAL_VERSION = '2026.12.10-rc01';
const NEXT_VERSION = '2026.12.10-rc03';
const LOCAL_COMMIT = 'a'.repeat(40);
const OFFICIAL_COMMIT = 'b'.repeat(40);
const DIGEST = `sha256:${'1'.repeat(64)}`;
const RECORD_1 = `sha256:${'2'.repeat(64)}`;
const RECORD_2 = `sha256:${'3'.repeat(64)}`;
const RECORD_3 = `sha256:${'4'.repeat(64)}`;
const INSTALLED_AT = '2026-12-10T10:00:00Z';

const cleanups: string[] = [];
test.after(() => {
  for (const dir of cleanups) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dev-reference-receive-'));
  cleanups.push(dir);
  return dir;
}

function devMetadata(overrides: Partial<InstalledVersion> = {}): InstalledVersion {
  return {
    schema: 1,
    environment: 'dev',
    version: DEV_VERSION,
    commit: LOCAL_COMMIT,
    artifacts: [{ name: 'bundle', digest: DIGEST }],
    installedAt: INSTALLED_AT,
    devReference: null,
    ...overrides,
  };
}

function payload(overrides: Partial<OfficialReferencePayload> = {}): OfficialReferencePayload {
  return {
    product: PRODUCT,
    kind: 'candidate-published',
    revision: 1,
    record: RECORD_1,
    version: OFFICIAL_VERSION,
    commit: OFFICIAL_COMMIT,
    artifacts: [{ name: 'app.tar', digest: DIGEST }],
    ...overrides,
  };
}

class HeldLock implements DestinationLockHandle {
  releases = 0;

  release(): void {
    this.releases += 1;
  }
}

type Fixture = {
  readonly root: string;
  readonly versionFile: string;
  readonly volumesRoot: string;
  readonly publicIdentity: string;
  readonly projectionFile: string;
  readonly lock: HeldLock;
};

function fixture(): Fixture {
  const root = tempRoot();
  const config = join(root, 'config');
  const volumesRoot = join(root, 'volumes');
  mkdirSync(config);
  mkdirSync(volumesRoot);
  mkdirSync(join(volumesRoot, 'app'));
  const versionFile = join(config, 'version.json');
  writeInstalledVersion(versionFile, devMetadata());
  return {
    root,
    versionFile,
    volumesRoot,
    publicIdentity: 'app/version.json',
    projectionFile: join(volumesRoot, 'app', 'version.json'),
    lock: new HeldLock(),
  };
}

function input(
  target: Fixture,
  incoming: OfficialReferencePayload,
  overrides: Partial<ReceiveOfficialReferenceInput> = {},
): ReceiveOfficialReferenceInput {
  return {
    versionFile: target.versionFile,
    projection: { volumesRoot: target.volumesRoot, publicIdentity: target.publicIdentity },
    expectedProduct: PRODUCT,
    payload: incoming,
    lock: target.lock,
    ...overrides,
  };
}

function publicProjection(target: Fixture): unknown {
  return JSON.parse(readFileSync(target.projectionFile, 'utf8')) as unknown;
}

function assertProjectionRejected(
  target: Fixture,
  incoming: OfficialReferencePayload,
  projection: PublicProjectionDeclaration,
): void {
  assert.throws(
    () => receiveOfficialReference(input(target, incoming, { projection })),
    (error: unknown) => error instanceof OfficialReferenceReceiveError
      && /projeção pública recusada/.test(error.message),
  );
}

test('aceita a primeira referência, grava só devReference e projeta a identidade pública', () => {
  const target = fixture();
  const outcome = receiveOfficialReference(input(target, payload()));

  assert.deepEqual(outcome.decision, {
    action: 'accept',
    reason: 'initial',
    revision: 1,
    record: RECORD_1,
  });
  assert.equal(outcome.metadataWritten, true);
  assert.equal(outcome.projection, 'written');
  assert.equal(target.lock.releases, 0, 'o lock pertence ao chamador');

  assert.deepEqual(readInstalledVersion(target.versionFile), {
    ...devMetadata(),
    devReference: {
      version: OFFICIAL_VERSION,
      commit: OFFICIAL_COMMIT,
      artifacts: [{ name: 'app.tar', digest: DIGEST }],
      revision: 1,
      record: RECORD_1,
    },
  });

  assert.deepEqual(publicProjection(target), {
    schema: 1,
    environment: 'dev',
    version: DEV_VERSION,
    commit: LOCAL_COMMIT,
    devReference: OFFICIAL_VERSION,
  });
  const text = readFileSync(target.projectionFile, 'utf8');
  assert.equal(text.includes(DIGEST), false, 'projeção não expõe digests');
  assert.equal(text.includes(OFFICIAL_COMMIT), false, 'projeção não expõe commit oficial');
  assert.deepEqual(readdirSync(join(target.volumesRoot, 'app')), ['version.json']);
});

test('atraso não regride: revisão maior avança e revisão menor é recusada sem tocar nada', () => {
  const target = fixture();
  receiveOfficialReference(input(target, payload()));

  const advanced = receiveOfficialReference(input(target, payload({
    revision: 3,
    record: RECORD_3,
    version: NEXT_VERSION,
  })));
  assert.deepEqual(advanced.decision, {
    action: 'accept',
    reason: 'newer',
    revision: 3,
    record: RECORD_3,
  });
  assert.equal(advanced.metadataWritten, true);

  const inodeAfterAdvance = statSync(target.versionFile).ino;
  const projectionAfterAdvance = readFileSync(target.projectionFile);

  const late = receiveOfficialReference(input(target, payload({
    revision: 2,
    record: RECORD_2,
    version: '2026.12.10-rc02',
  })));
  assert.deepEqual(late.decision, {
    action: 'reject',
    reason: 'stale',
    persistedRevision: 3,
    incomingRevision: 2,
  });
  assert.equal(late.metadataWritten, false);
  assert.equal(late.projection, 'untouched');
  assert.equal(statSync(target.versionFile).ino, inodeAfterAdvance);
  assert.deepEqual(readFileSync(target.projectionFile), projectionAfterAdvance);
  assert.equal(target.lock.releases, 0);
});

test('repetição igual mantém metadado e repara projeção ausente ou divergente', () => {
  const target = fixture();
  receiveOfficialReference(input(target, payload()));
  const inode = statSync(target.versionFile).ino;
  const expected = readFileSync(target.projectionFile);

  const same = receiveOfficialReference(input(target, payload()));
  assert.equal(same.decision.action, 'unchanged');
  assert.equal(same.metadataWritten, false);
  assert.equal(same.projection, 'unchanged');
  assert.equal(statSync(target.versionFile).ino, inode);
  assert.deepEqual(readFileSync(target.projectionFile), expected);

  unlinkSync(target.projectionFile);
  const repairedMissing = receiveOfficialReference(input(target, payload()));
  assert.equal(repairedMissing.decision.action, 'unchanged');
  assert.equal(repairedMissing.metadataWritten, false);
  assert.equal(repairedMissing.projection, 'repaired');
  assert.equal(statSync(target.versionFile).ino, inode, 'reparo não regrava o metadado');
  assert.deepEqual(readFileSync(target.projectionFile), expected);

  writeFileSync(target.projectionFile, '{"devReference":"antiga"}\n');
  const repairedDivergent = receiveOfficialReference(input(target, payload()));
  assert.equal(repairedDivergent.decision.action, 'unchanged');
  assert.equal(repairedDivergent.projection, 'repaired');
  assert.equal(statSync(target.versionFile).ino, inode);
  assert.deepEqual(readFileSync(target.projectionFile), expected);
});

test('falha parcial: referência gravada e projeção ausente; repetição igual repara sem regravar', () => {
  const target = fixture();
  const failing: PublicProjectionAdapter = {
    prepare: filePublicProjection.prepare,
    verify: filePublicProjection.verify,
    write: () => {
      throw new Error('falha de escrita simulada');
    },
  };

  let caught: unknown;
  try {
    receiveOfficialReference(input(target, payload()), failing);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof OfficialReferenceReceiveError);
  assert.equal(caught.metadataWritten, true);

  assert.equal(readInstalledVersion(target.versionFile).devReference?.revision, 1);
  assert.equal(existsSync(target.projectionFile), false);
  const inode = statSync(target.versionFile).ino;

  const retry = receiveOfficialReference(input(target, payload()));
  assert.equal(retry.decision.action, 'unchanged');
  assert.equal(retry.metadataWritten, false);
  assert.equal(retry.projection, 'repaired');
  assert.equal(statSync(target.versionFile).ino, inode, 'reparo não regrava o metadado');
  assert.deepEqual(publicProjection(target), {
    schema: 1,
    environment: 'dev',
    version: DEV_VERSION,
    commit: LOCAL_COMMIT,
    devReference: OFFICIAL_VERSION,
  });
});

test('revisão igual com registro divergente é recusada e não repara projeção', () => {
  const target = fixture();
  receiveOfficialReference(input(target, payload()));
  const inode = statSync(target.versionFile).ino;
  const expected = readFileSync(target.projectionFile);

  const rejected = receiveOfficialReference(input(target, payload({ record: RECORD_2 })));
  assert.deepEqual(rejected.decision, {
    action: 'reject',
    reason: 'divergent',
    revision: 1,
    persistedRecord: RECORD_1,
    incomingRecord: RECORD_2,
  });
  assert.equal(rejected.metadataWritten, false);
  assert.equal(rejected.projection, 'untouched');
  assert.equal(statSync(target.versionFile).ino, inode);
  assert.deepEqual(readFileSync(target.projectionFile), expected);

  unlinkSync(target.projectionFile);
  const rejectedMissing = receiveOfficialReference(input(target, payload({ record: RECORD_2 })));
  assert.equal(rejectedMissing.projection, 'untouched');
  assert.equal(existsSync(target.projectionFile), false, 'reject não repara projeção');
});

test('recusa payload de outro produto e metadado não DEV sem efeitos', () => {
  const target = fixture();

  assert.throws(
    () => receiveOfficialReference(input(target, payload({ product: 'outro' }))),
    (error: unknown) => error instanceof OfficialReferenceReceiveError
      && /não corresponde/.test(error.message),
  );
  assert.equal(readInstalledVersion(target.versionFile).devReference, null);
  assert.equal(existsSync(target.projectionFile), false);

  writeInstalledVersion(target.versionFile, {
    schema: 1,
    environment: 'qa',
    version: '2026.12.10-rc01',
    commit: LOCAL_COMMIT,
    artifacts: [{ name: 'bundle', digest: DIGEST }],
  });
  const before = readFileSync(target.versionFile, 'utf8');
  assert.throws(
    () => receiveOfficialReference(input(target, payload())),
    (error: unknown) => error instanceof OfficialReferenceReceiveError
      && /ambiente dev/.test(error.message),
  );
  assert.equal(readFileSync(target.versionFile, 'utf8'), before);
  assert.equal(existsSync(target.projectionFile), false);
});

test('devReference legado sem revisão/registro entra como ausência de referência', () => {
  const target = fixture();
  writeInstalledVersion(target.versionFile, devMetadata({
    devReference: {
      version: '2026.12.09-rc01',
      commit: OFFICIAL_COMMIT,
      artifacts: [{ name: 'app.tar', digest: DIGEST }],
    },
  }));

  const outcome = receiveOfficialReference(input(target, payload()));
  assert.deepEqual(outcome.decision, {
    action: 'accept',
    reason: 'initial',
    revision: 1,
    record: RECORD_1,
  });

  const metadata = readInstalledVersion(target.versionFile);
  assert.equal(metadata.devReference?.revision, 1);
  assert.equal(metadata.devReference?.record, RECORD_1);
  assert.equal(metadata.version, DEV_VERSION);
  assert.equal(metadata.commit, LOCAL_COMMIT);
  assert.deepEqual(metadata.artifacts, [{ name: 'bundle', digest: DIGEST }]);
});

test('recusa version.json symlink e caminho com travessia', () => {
  const target = fixture();
  const realFile = join(target.root, 'externo.json');
  writeInstalledVersion(realFile, devMetadata());

  unlinkSync(target.versionFile);
  symlinkSync(realFile, target.versionFile);
  assert.throws(
    () => receiveOfficialReference(input(target, payload())),
    (error: unknown) => error instanceof OfficialReferenceReceiveError
      && /symlink/.test(error.message),
  );

  rmSync(target.versionFile);
  writeInstalledVersion(target.versionFile, devMetadata());
  // Concatenação preserva o `..` bruto; `join` normalizaria antes da recusa.
  const traversal = `${target.root}/config/../config/version.json`;
  assert.throws(
    () => receiveOfficialReference(input(target, payload(), { versionFile: traversal })),
    (error: unknown) => error instanceof OfficialReferenceReceiveError
      && /travessia/.test(error.message),
  );

  assert.equal(readInstalledVersion(target.versionFile).devReference, null);
  assert.equal(existsSync(target.projectionFile), false);
});

test('projeção recusa symlink em qualquer componente e identidade com travessia', () => {
  const target = fixture();

  const realRoot = join(target.root, 'real-volumes');
  mkdirSync(realRoot);
  const linkedRoot = join(target.root, 'volumes-link');
  symlinkSync(realRoot, linkedRoot);
  assertProjectionRejected(target, payload(), {
    volumesRoot: linkedRoot,
    publicIdentity: 'app/version.json',
  });

  const outsideDir = join(target.root, 'fora');
  mkdirSync(outsideDir);
  symlinkSync(outsideDir, join(target.volumesRoot, 'link'));
  assertProjectionRejected(target, payload(), {
    volumesRoot: target.volumesRoot,
    publicIdentity: 'link/version.json',
  });

  mkdirSync(join(target.volumesRoot, 'beta'));
  const outsideFile = join(target.root, 'externo.json');
  writeFileSync(outsideFile, '{}\n');
  symlinkSync(outsideFile, join(target.volumesRoot, 'beta', 'version.json'));
  assertProjectionRejected(target, payload(), {
    volumesRoot: target.volumesRoot,
    publicIdentity: 'beta/version.json',
  });

  for (const publicIdentity of [
    '/app/version.json',
    '../app/version.json',
    'app/../version.json',
    'app//version.json',
    'volumes/app/version.json',
    'app\\version.json',
    'app/other.json',
  ]) {
    assertProjectionRejected(target, payload(), {
      volumesRoot: target.volumesRoot,
      publicIdentity,
    });
  }

  assert.equal(existsSync(join(outsideDir, 'version.json')), false);
  assert.equal(readFileSync(outsideFile, 'utf8'), '{}\n');
  assert.equal(readInstalledVersion(target.versionFile).devReference, null);
  assert.equal(existsSync(target.projectionFile), false);
});
