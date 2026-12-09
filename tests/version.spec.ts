import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  VersionError,
  compareVersions,
  formatVersion,
  isCandidateExpired,
  nextVersion,
  ociTag,
  parseVersion,
} from '../src/version.js';

test('aceita formatos de leitura legado, OCI legado, moderno, estrito e final', () => {
  assert.deepEqual(parseVersion('2026.11.01~rc1'), {
    year: 2026,
    month: 11,
    sequence: 1,
    rc: 1,
    format: 'legacy',
  });
  assert.deepEqual(parseVersion('2026.11.01-rc1'), {
    year: 2026,
    month: 11,
    sequence: 1,
    rc: 1,
    format: 'legacy-oci',
  });
  assert.deepEqual(parseVersion('2026.11.01-rc.1'), {
    year: 2026,
    month: 11,
    sequence: 1,
    rc: 1,
    format: 'modern',
  });
  assert.deepEqual(parseVersion('2026.11.01-rc01'), {
    year: 2026,
    month: 11,
    sequence: 1,
    rc: 1,
    format: 'strict',
  });
  assert.deepEqual(parseVersion('2026.11.01'), {
    year: 2026,
    month: 11,
    sequence: 1,
    rc: null,
    format: 'final',
  });
});

test('lê RC legado grande sem normalizar a chave publicada', () => {
  assert.equal(parseVersion('2026.11.01~rc123').rc, 123);
  assert.equal(parseVersion('2026.11.01~rc123').format, 'legacy');
  assert.equal(parseVersion('2026.11.01-rc123').rc, 123);
  assert.equal(parseVersion('2026.11.01-rc123').format, 'legacy-oci');
  assert.equal(parseVersion('2026.11.01-rc10').format, 'strict');
  assert.equal(parseVersion('2026.11.01-rc10').rc, 10);
});

test('formatos equivalentes comparam pelo valor numérico', () => {
  assert.equal(compareVersions('2026.11.01~rc1', '2026.11.01-rc.1'), 0);
  assert.equal(compareVersions('2026.11.01-rc.2', '2026.11.01~rc2'), 0);
  assert.equal(compareVersions('2026.11.01~rc1', '2026.11.01-rc01'), 0);
  assert.equal(compareVersions('2026.11.01-rc1', '2026.11.01-rc01'), 0);
});

test('ordena RC, final e linhas diferentes numericamente', () => {
  assert.ok(compareVersions('2026.11.01~rc1', '2026.11.01~rc2') < 0);
  assert.ok(compareVersions('2026.11.01-rc09', '2026.11.01-rc10') < 0);
  assert.ok(compareVersions('2026.11.01-rc02', '2026.11.01-rc10') < 0);
  assert.ok(compareVersions('2026.11.01~rc2', '2026.11.01') < 0);
  assert.ok(compareVersions('2026.11.01', '2026.11.02~rc1') < 0);
  assert.ok(compareVersions('2026.11.30~rc9', '2026.12.01~rc1') < 0);
  assert.ok(compareVersions('2026.12.01~rc1', '2027.01.01~rc1') < 0);
  assert.ok(compareVersions('2026.11.01-rc99', '2026.11.01-rc100') < 0);
});

test('rejeita versão inválida sem aproximação nem conversão', () => {
  const invalid = [
    '2026.13.01',
    '2026.00.01',
    '2026.11.00',
    '2026.11.01~rc0',
    '2026.11.01~rc01',
    '2026.11.01-rc.0',
    '2026.11.01-rc.01',
    '2026.11.01-rc0',
    '2026.11.01-rc00',
    '2026.11.01-rc001',
    '2026.1.01',
    '2026.11.1',
    '2026.11.01~RC1',
    'v2026.11.01',
    '2026.11',
    '',
    '2026.11.4',
    '2026.11.01.build',
    '2026.11.04.1',
  ];
  for (const value of invalid) {
    assert.throws(() => parseVersion(value), VersionError, value);
  }
});

test('formata cada leitura preservando a chave e emite estrito com dois dígitos', () => {
  const legacy = parseVersion('2026.11.01~rc1');
  assert.equal(formatVersion(legacy, 'legacy'), '2026.11.01~rc1');
  assert.equal(formatVersion(legacy, 'legacy-oci'), '2026.11.01-rc1');
  assert.equal(formatVersion(legacy, 'modern'), '2026.11.01-rc.1');
  assert.equal(formatVersion(legacy, 'strict'), '2026.11.01-rc01');
  assert.throws(() => formatVersion(legacy, 'final'), VersionError);

  assert.equal(
    formatVersion(parseVersion('2026.11.01-rc1'), 'legacy-oci'),
    '2026.11.01-rc1',
  );
  assert.equal(
    formatVersion(parseVersion('2026.11.01-rc.1'), 'modern'),
    '2026.11.01-rc.1',
  );
  assert.throws(
    () => formatVersion(parseVersion('2026.11.01~rc100'), 'strict'),
    VersionError,
  );

  assert.equal(ociTag('2026.11.01~rc1'), '2026.11.01-rc1');
  assert.equal(ociTag('2026.11.01-rc.1'), '2026.11.01-rc.1');
  assert.equal(ociTag('2026.11.01-rc01'), '2026.11.01-rc01');
  assert.equal(ociTag('2026.11.01-rc1'), '2026.11.01-rc1');
  assert.equal(ociTag('2026.11.01'), '2026.11.01');
  assert.throws(() => ociTag('2026.11.01~rc0'), VersionError);
});

test('próxima RC segue os exemplos do contrato e emite estrito', () => {
  assert.equal(
    nextVersion({ latest: '2026.11.03', date: '2026-11-25' }),
    '2026.11.04-rc01',
  );
  assert.equal(
    nextVersion({ latest: '2026.11.04~rc1', date: '2026-11-25' }),
    '2026.11.04-rc02',
  );
  assert.equal(
    nextVersion({ latest: '2026.11.04~rc2', date: '2026-12-15' }),
    '2026.12.01-rc01',
  );
  assert.equal(
    nextVersion({ latest: '2026.11.04-rc.2', date: '2026-11-30' }),
    '2026.11.04-rc03',
  );
  assert.equal(
    nextVersion({ latest: '2026.11.04-rc1', date: '2026-11-30' }),
    '2026.11.04-rc02',
  );
  assert.equal(
    nextVersion({ latest: '2026.11.04-rc09', date: '2026-11-30' }),
    '2026.11.04-rc10',
  );
  assert.equal(
    nextVersion({ latest: '2026.11.04', date: '2026-11-30' }),
    '2026.11.05-rc01',
  );
  assert.throws(
    () => nextVersion({ latest: '2026.12.01~rc1', date: '2026-11-30' }),
    VersionError,
  );
});

test('próxima RC começa a linha quando não há última versão', () => {
  assert.equal(nextVersion({ date: '2026-11-25' }), '2026.11.01-rc01');
});

test('próxima RC respeita o limite 99 de sequência e RC', () => {
  assert.equal(
    nextVersion({ latest: '2026.11.01~rc98', date: '2026-11-30' }),
    '2026.11.01-rc99',
  );
  assert.equal(
    nextVersion({ latest: '2026.11.98', date: '2026-11-30' }),
    '2026.11.99-rc01',
  );
  assert.throws(
    () => nextVersion({ latest: '2026.11.01~rc99', date: '2026-11-30' }),
    VersionError,
  );
  assert.throws(
    () => nextVersion({ latest: '2026.11.01-rc99', date: '2026-11-30' }),
    VersionError,
  );
  assert.throws(
    () => nextVersion({ latest: '2026.11.01~rc123', date: '2026-11-30' }),
    VersionError,
  );
  assert.throws(
    () => nextVersion({ latest: '2026.11.99', date: '2026-11-30' }),
    VersionError,
  );
  assert.equal(
    nextVersion({ latest: '2026.11.99~rc2', date: '2026-12-01' }),
    '2026.12.01-rc01',
  );
});

test('Date usa o calendário America/Sao_Paulo na virada do mês', () => {
  assert.equal(
    nextVersion({
      latest: '2026.11.04~rc1',
      date: new Date('2026-12-01T02:59:59Z'),
    }),
    '2026.11.04-rc02',
  );
  assert.equal(
    nextVersion({
      latest: '2026.11.04~rc1',
      date: new Date('2026-12-01T03:00:00Z'),
    }),
    '2026.12.01-rc01',
  );
  assert.throws(
    () =>
      nextVersion({
        latest: '2026.12.01~rc1',
        date: new Date('2026-12-01T02:00:00Z'),
      }),
    VersionError,
  );
});

test('próxima RC rejeita data de referência inválida', () => {
  assert.throws(
    () => nextVersion({ latest: '2026.11.03', date: '2026-02-30' }),
    VersionError,
  );
  assert.throws(
    () => nextVersion({ latest: '2026.11.03', date: '25/11/2026' }),
    VersionError,
  );
  assert.throws(
    () => nextVersion({ latest: '2026.11.03', date: new Date('inválida') }),
    VersionError,
  );
});

test('caducidade expira na virada do mês em São Paulo', () => {
  assert.equal(isCandidateExpired('2026.11.04-rc01', '2026-11-30'), false);
  assert.equal(isCandidateExpired('2026.11.04-rc01', '2026-12-01'), true);
  assert.equal(isCandidateExpired('2026.12.01-rc01', '2026-12-01'), false);
  assert.equal(
    isCandidateExpired('2026.11.04~rc1', new Date('2026-12-01T02:59:59Z')),
    false,
  );
  assert.equal(
    isCandidateExpired('2026.11.04~rc1', new Date('2026-12-01T03:00:00Z')),
    true,
  );
  assert.equal(isCandidateExpired(parseVersion('2026.10.01'), '2026-11-01'), true);
  assert.throws(
    () => isCandidateExpired('2026.11.04', '2026-02-30'),
    VersionError,
  );
});
