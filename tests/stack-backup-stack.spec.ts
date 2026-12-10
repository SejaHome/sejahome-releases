import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const SCRIPT = new URL('../scripts/stack-backup-stack.sh', import.meta.url).pathname;
const ROOT = '/usr/share/sejahome/tmp/ia/2026-12-02';

function fixture(): { dir: string; stage: string; backup: string; volumes: string; compose: string } {
  mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  const dir = join(ROOT, `backup-test-${process.pid}-${Date.now()}`);
  const stage = join(dir, 'stage');
  const backup = join(dir, 'backup');
  const volumes = join(dir, 'vol');
  const compose = join(dir, 'compose');
  for (const path of [stage, backup, volumes]) mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'stacks.yaml'), 'x: 1\n');
  writeFileSync(join(volumes, 'state'), 'dado\n');
  return { dir, stage, backup, volumes, compose };
}

function writeCompose(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function run(dir: string, stage: string, backup: string, volumes: string, compose: string) {
  return spawnSync(SCRIPT, [
    '--staging-root', stage, '--catalog', join(dir, 'stacks.yaml'),
    '--backup-dir', backup, '--compose', compose, '--stack', 'alpha', volumes,
  ], { encoding: 'utf8' });
}

test('para o projeto e gera tar verificável antes da atualização', (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const log = join(fx.dir, 'calls');
  writeCompose(fx.compose, `printf '%s\\n' "$*" >> '${log}'`);
  const result = run(fx.dir, fx.stage, fx.backup, fx.volumes, fx.compose);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(log, 'utf8'), '-p alpha stop\n');
  const manifest = JSON.parse(readFileSync(join(fx.backup, 'alpha.backup.json'), 'utf8'));
  assert.equal(manifest.sources.catalog.present, true);
  assert.equal(manifest.sources.volumes.present, true);
  const check = spawnSync('sha256sum', ['-c', 'alpha.tar.sha256'], { cwd: fx.backup, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
});

test('executável docker recebe o subcomando compose na parada', (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const log = join(fx.dir, 'calls');
  const docker = join(fx.dir, 'docker');
  writeCompose(docker, `printf '%s\\n' "$*" >> '${log}'`);
  const result = run(fx.dir, fx.stage, fx.backup, fx.volumes, docker);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(log, 'utf8'), 'compose -p alpha stop\n');
});

test('falha ao parar não deixa backup do alvo', (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  writeCompose(fx.compose, 'printf segredo-na-saida; exit 9');
  const result = run(fx.dir, fx.stage, fx.backup, fx.volumes, fx.compose);
  assert.equal(result.status, 71, result.stderr);
  assert.equal(result.stderr.includes('segredo-na-saida'), false);
  assert.equal(existsSync(join(fx.backup, 'alpha.tar')), false);
  assert.equal(existsSync(join(fx.backup, 'alpha.backup.json')), false);
});
