import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const SCRIPT = new URL('../scripts/stack-pack-runtime.sh', import.meta.url).pathname;
const TEMP_ROOT = '/tmp/opencode';

const MOCK_PNPM = `#!/usr/bin/env bash
set -euo pipefail
printf 'cwd\\t%s\\n' "$PWD" > "$MOCK_PNPM_LOG"
for arg in "$@"; do
  printf 'arg\\t%s\\n' "$arg" >> "$MOCK_PNPM_LOG"
done
[ -f package.json ] || exit 91
[ -f pnpm-lock.yaml ] || exit 92
mkdir -p node_modules/ajv node_modules/yaml
printf '{"name":"ajv"}\\n' > node_modules/ajv/package.json
printf '{"name":"yaml"}\\n' > node_modules/yaml/package.json
mkdir -p node_modules/.pnpm/ajv@8.0.0/node_modules/ajv
printf '{"name":"ajv"}\\n' > node_modules/.pnpm/ajv@8.0.0/node_modules/ajv/package.json
printf 'lock\\n' > node_modules/.pnpm/lock.yaml
ln -s .pnpm/ajv@8.0.0/node_modules/ajv node_modules/ajv-link
mkdir -p node_modules/.bin
printf '#!/bin/sh\\nprintf "%%s\\\\n" "%s"\\n' "$PWD" > node_modules/.bin/dev
chmod 755 node_modules/.bin/dev
printf 'storeDir: %s/.store\\n' "$PWD" > node_modules/.modules.yaml
`;

type Fixture = {
  readonly root: string;
  readonly source: string;
  readonly tmp: string;
  readonly log: string;
  readonly pnpm: string;
};

function writeFile(path: string, body: string, mode = 0o644): void {
  writeFileSync(path, body, { mode });
}

function makeSource(root: string): string {
  const source = join(root, 'source');
  mkdirSync(join(source, 'dist', 'cli'), { recursive: true });
  mkdirSync(join(source, 'dist', 'schemas'), { recursive: true });
  mkdirSync(join(source, 'scripts'), { recursive: true });
  writeFile(
    join(source, 'package.json'),
    JSON.stringify(
      {
        name: '@sejahome/releases',
        version: '0.1.0',
        private: true,
        type: 'module',
        bin: { 'release-platform': './dist/cli/release-platform.js' },
        dependencies: { ajv: '^8.17.1', yaml: '^2.8.1' },
        devDependencies: { tsx: '^4.20.0', typescript: '^5.9.0' },
      },
      null,
      2,
    ) + '\n',
  );
  writeFile(join(source, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  for (const relative of [
    'dist/cli/release-platform.js',
    'dist/cli/stack-preflight.js',
    'dist/schemas/release.schema.json',
    'dist/schemas/fragment.schema.json',
    'dist/schemas/stack-product.schema.json',
    'scripts/stack-install.sh',
    'scripts/stack-install-check.mjs',
    'scripts/stack-runner-lock.sh',
    'scripts/stack-target-bundle.py',
    'scripts/stack-target-render.mjs',
    'scripts/stack-target-ports.sh',
  ]) {
    writeFile(join(source, relative), `// ${relative}\n`);
  }
  // Conteúdo que não pertence ao pacote de runtime.
  mkdirSync(join(source, '.git'), { recursive: true });
  mkdirSync(join(source, 'tests'), { recursive: true });
  mkdirSync(join(source, 'src'), { recursive: true });
  mkdirSync(join(source, 'fixtures'), { recursive: true });
  mkdirSync(join(source, 'docs'), { recursive: true });
  mkdirSync(join(source, 'node_modules', 'tsx'), { recursive: true });
  writeFile(join(source, '.git', 'config'), 'nao-empacotar\n');
  writeFile(join(source, 'tests', 'x.spec.ts'), 'nao-empacotar\n');
  writeFile(join(source, 'src', 'x.ts'), 'nao-empacotar\n');
  writeFile(join(source, 'fixtures', 'x.json'), '{}\n');
  writeFile(join(source, 'docs', 'x.md'), '# nao empacotar\n');
  writeFile(join(source, '.env'), 'SEGREDO=nao-empacotar\n');
  writeFile(join(source, 'node_modules', 'tsx', 'package.json'), '{}\n');
  return source;
}

function makeFixture(t: TestContext): Fixture {
  const root = mkdtempSync(join(TEMP_ROOT, 'stack-pack-runtime-'));
  const tmp = join(root, 'tmp');
  mkdirSync(tmp);
  const source = makeSource(root);
  const pnpm = join(root, 'mock-pnpm');
  const log = join(root, 'pnpm.log');
  writeFile(pnpm, MOCK_PNPM, 0o755);
  chmodSync(pnpm, 0o755);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, source, tmp, log, pnpm };
}

function runPack(fixture: Fixture, env: Record<string, string> = {}) {
  return spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      TMPDIR: fixture.tmp,
      RELEASE_PACK_SOURCE: fixture.source,
      RELEASE_PACK_NODE: process.execPath,
      RELEASE_PACK_PNPM: fixture.pnpm,
      MOCK_PNPM_LOG: fixture.log,
      ...env,
    },
  });
}

function tarEntries(tar: string): string[] {
  const result = spawnSync('tar', ['-tf', tar], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split('\n').filter((line) => line.length > 0);
}

test('empacota runtime, schemas e apenas dependências de produção', (t) => {
  const fixture = makeFixture(t);
  const result = runPack(fixture);

  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  const tar = lines[0]!;
  t.after(() => rmSync(tar, { force: true }));

  assert.ok(tar.startsWith(`${fixture.tmp}/stack-pack-runtime.`));
  assert.ok(tar.endsWith('.tar'));
  assert.ok(existsSync(tar));
  assert.equal(statSync(tar).mode & 0o777, 0o600);

  const entries = tarEntries(tar);
  const topLevel = [...new Set(entries.map((entry) => entry.split('/')[0]))].sort();
  assert.deepEqual(topLevel, [
    'dist',
    'node_modules',
    'package.json',
    'pnpm-lock.yaml',
    'scripts',
  ]);

  for (const relative of [
    'dist/cli/release-platform.js',
    'dist/cli/stack-preflight.js',
    'dist/schemas/release.schema.json',
    'dist/schemas/fragment.schema.json',
    'dist/schemas/stack-product.schema.json',
    'scripts/stack-install.sh',
    'scripts/stack-target-bundle.py',
    'node_modules/ajv/package.json',
    'node_modules/yaml/package.json',
  ]) {
    assert.ok(entries.includes(relative), `entrada ausente: ${relative}`);
  }

  const joined = entries.join('\n');
  assert.doesNotMatch(joined, /(^|\/)\.git(\/|$)/);
  assert.doesNotMatch(joined, /(^|\/)\.env($|\.)/);
  assert.doesNotMatch(joined, /node_modules\/\.bin(\/|$)/);
  assert.doesNotMatch(joined, /node_modules\/\.modules\.yaml$/);
  assert.doesNotMatch(joined, /node_modules\/(tsx|typescript)(\/|$)/);
  assert.doesNotMatch(joined, /(^|\/)(tests|src|fixtures|docs)\//);
  assert.ok(!joined.includes(fixture.source), 'caminho da fonte vazou no tar');

  const digest = createHash('sha256').update(readFileSync(tar)).digest('hex');
  assert.match(result.stderr, new RegExp(`sha256=${digest}`));

  const log = readFileSync(fixture.log, 'utf8');
  assert.match(log, /^cwd\t/);
  for (const expected of [
    'arg\tinstall',
    'arg\t--prod',
    'arg\t--frozen-lockfile',
    'arg\t--ignore-scripts',
  ]) {
    assert.ok(log.includes(expected), `pnpm não recebeu ${expected}`);
  }
});

test('recusa fonte sem dist gerado', (t) => {
  const fixture = makeFixture(t);
  rmSync(join(fixture.source, 'dist'), { recursive: true, force: true });

  const result = runPack(fixture);
  assert.equal(result.status, 66);
  assert.equal(result.stdout.trim(), '');
  assert.deepEqual(readdirSync(fixture.tmp), []);
});

test('falha de pnpm não deixa tar para trás', (t) => {
  const fixture = makeFixture(t);
  writeFile(join(fixture.root, 'fail-pnpm'), '#!/usr/bin/env bash\nexit 7\n', 0o755);

  const result = runPack(fixture, {
    RELEASE_PACK_PNPM: join(fixture.root, 'fail-pnpm'),
  });
  assert.equal(result.status, 70);
  assert.equal(result.stdout.trim(), '');
  assert.match(result.stderr, /pnpm install falhou/);
  assert.deepEqual(readdirSync(fixture.tmp), []);
});
