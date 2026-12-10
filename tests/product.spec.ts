import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { stringify } from 'yaml';

import {
  ProductContractError,
  loadProductManifest,
  readIdentity,
  validateProductManifest,
} from '../src/product.js';

const cleanups: string[] = [];
test.after(() => { for (const dir of cleanups) rmSync(dir, { recursive: true, force: true }); });

function repo(category: string, manifest: unknown, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'product-fixture-'));
  cleanups.push(dir);
  writeFileSync(join(dir, 'AGENTS.md'), `# Identidade\n\n- Repositório: fixture\n- Categoria: ${category}\n`);
  writeFileSync(join(dir, 'distribution.yaml'), stringify(manifest));
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

test('aceita as quatro categorias oficiais com contratos proporcionais', () => {
  const service = repo('service', {
    schema: 1,
    mode: 'standard',
    images: [{ name: 'app' }],
    files: [
      { source: 'config/compose.yaml', target: 'config/compose.yaml' },
      { source: 'config/.env.example', target: 'config/.env.example' },
    ],
    install: {
      dev: { method: 'compose', targetRef: 'worker-local' },
      qa: { method: 'compose', targetRef: 'qa-local' },
      prod: { method: 'compose', targetRef: 'prod-local' },
    },
    requires: { env: ['APP_TOKEN'] },
  }, {
    Dockerfile: 'FROM scratch\n',
    'config/compose.yaml': 'services: {}\n',
    'config/.env.example': 'APP_TOKEN=\n',
  });
  assert.equal(readIdentity(service).category, 'service');
  assert.equal(loadProductManifest(join(service, 'distribution.yaml'), { repoDir: service }).schema, 1);

  for (const category of ['tool', 'package', 'repository']) {
    const dir = repo(category, { schema: 1 });
    assert.equal(readIdentity(dir).category, category);
    assert.equal(validateProductManifest({ schema: 1 }, { repoDir: dir }).schema, 1);
  }
});

test('exemplos .env são permitidos; configuração real e segredos não', () => {
  const ok = repo('package', {
    schema: 1,
    files: [
      { source: '.env.example', target: '.env.example' },
      { source: '.env.dev.example', target: '.env.dev.example' },
    ],
  }, { '.env.example': 'X=\n', '.env.dev.example': 'X=\n' });
  validateProductManifest({ schema: 1, files: [
    { source: '.env.example', target: '.env.example' },
    { source: '.env.dev.example', target: '.env.dev.example' },
  ] }, { repoDir: ok });

  for (const name of ['.env', '.env.production', 'server.pem', 'id_rsa']) {
    assert.throws(() => validateProductManifest({
      schema: 1, files: [{ source: name, target: name }],
    }, { repoDir: repo('tool', { schema: 1 }, { [name]: 'x' }) }), ProductContractError);
  }
});

test('rejeita caminho absoluto, escape, glob, volumes, config inteira e version.json', () => {
  for (const target of ['/etc/passwd', '../fora', 'docs/*.md', 'volumes/data', 'config', 'version.json']) {
    assert.throws(() => validateProductManifest({
      schema: 1, files: [{ source: 'docs', target }],
    }, { repoDir: repo('repository', { schema: 1 }, { 'docs/a.md': 'a' }) }), ProductContractError, target);
  }
});

test('rejeita symlink na origem e destino sobreposto', () => {
  const dir = repo('service', { schema: 1 }, { 'docs/real.md': 'a' });
  symlinkSync(join(dir, 'docs/real.md'), join(dir, 'docs/link.md'));
  assert.throws(() => validateProductManifest({
    schema: 1, files: [{ source: 'docs/link.md', target: 'docs/link.md' }],
  }, { repoDir: dir }), /symlink/);
  assert.throws(() => validateProductManifest({
    schema: 1, files: [
      { source: 'docs/real.md', target: 'config' },
      { source: 'docs/real.md', target: 'config/sub' },
    ],
  }, { repoDir: dir }), ProductContractError);
});

test('instalação exige dev, QA com PROD e referência lógica', () => {
  const dir = repo('service', { schema: 1 });
  assert.throws(() => validateProductManifest({
    schema: 1, install: { qa: { method: 'compose', targetRef: 'qa' } },
  }, { repoDir: dir }), /exige dev/);
  assert.throws(() => validateProductManifest({
    schema: 1, install: { dev: { method: 'compose', targetRef: 'dev' }, qa: { method: 'compose', targetRef: 'qa' } },
  }, { repoDir: dir }), /exige install.prod/);
  assert.throws(() => validateProductManifest({
    schema: 1, install: { dev: { method: 'compose', targetRef: '10.1.60.20' } },
  }, { repoDir: dir }), /identificador lógico/);
  assert.throws(() => validateProductManifest({
    schema: 1, install: { dev: { method: 'ftp' } },
  }, { repoDir: dir, label: 'x' }), ProductContractError);
});

test('imagens exigem nome único, contexto válido e Dockerfile na raiz', () => {
  const dir = repo('service', { schema: 1 });
  assert.throws(() => validateProductManifest({ schema: 1, images: [{ name: 'app' }] }, { repoDir: dir }),
    /Dockerfile/);
  mkdirSync(join(dir, 'web'));
  writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n');
  validateProductManifest({ schema: 1, images: [{ name: 'app', context: 'web' }] }, { repoDir: dir });
  assert.throws(() => validateProductManifest({
    schema: 1, images: [{ name: 'app' }, { name: 'app' }],
  }, { repoDir: dir }), /duplicado/);
  assert.throws(() => validateProductManifest({
    schema: 1, images: [{ name: 'app', context: '../fora' }],
  }, { repoDir: dir }), ProductContractError);
});

test('upstream exige HTTPS, sha256 e nome único', () => {
  const dir = repo('package', { schema: 1 });
  const item = { name: 'opencode', version: '1', url: 'https://example.com/a', sha256: 'a'.repeat(64) };
  validateProductManifest({ schema: 1, upstream: [item] }, { repoDir: dir });
  assert.throws(() => validateProductManifest({ schema: 1, upstream: [{ ...item, url: 'http://example.com' }] },
    { repoDir: dir }), /https/);
  assert.throws(() => validateProductManifest({ schema: 1, upstream: [item, item] },
    { repoDir: dir }), /duplicado/);
});

test('standard é o padrão e override é recusado sem execução silenciosa', () => {
  const dir = repo('tool', { schema: 1 });
  validateProductManifest({ schema: 1, mode: 'standard' }, { repoDir: dir });
  validateProductManifest({ schema: 1 }, { repoDir: dir });
  assert.throws(() => validateProductManifest({ schema: 1, mode: 'override' }, { repoDir: dir }),
    /override reservada/);
  assert.throws(() => validateProductManifest({ schema: 1, mode: 'outro' }, { repoDir: dir }),
    ProductContractError);
});

test('publicIdentity exige projeção version.json em árvore DEV declarada', () => {
  const dir = repo('service', {
    schema: 1,
    files: [
      { source: 'docs', target: 'docs-public/docs', environments: ['dev'] },
      { source: 'mkdocs.yml', target: 'docs-public/mkdocs.yml' },
    ],
    install: { dev: { method: 'compose', targetRef: 'docs-public' } },
    publicIdentity: 'docs-public/docs/version.json',
  }, { 'docs/index.md': '# x\n', 'mkdocs.yml': 'site_name: x\n' });
  assert.equal(
    loadProductManifest(join(dir, 'distribution.yaml'), { repoDir: dir }).publicIdentity,
    'docs-public/docs/version.json',
  );

  const base = {
    schema: 1,
    files: [{ source: 'docs', target: 'docs-public/docs' }],
    install: { dev: { method: 'compose', targetRef: 'docs-public' } },
  };

  for (const identity of ['version.json', '/docs-public/version.json', 'docs-public/docs/identity.json']) {
    assert.throws(() => validateProductManifest({ ...base, publicIdentity: identity }, { repoDir: dir }),
      ProductContractError, identity);
  }
  assert.throws(() => validateProductManifest({
    ...base, publicIdentity: 'docs-public/docs/../version.json',
  }, { repoDir: dir }), /segmento/);
  assert.throws(() => validateProductManifest({
    ...base, install: undefined, publicIdentity: 'docs-public/docs/version.json',
  }, { repoDir: dir }), /exige install\.dev/);
  assert.throws(() => validateProductManifest({
    ...base, publicIdentity: 'docs-public/version.json',
  }, { repoDir: dir }), /aplicável a DEV/);
  assert.throws(() => validateProductManifest({
    ...base,
    files: [{ source: 'docs', target: 'docs-public/docs', environments: ['qa'] }],
    publicIdentity: 'docs-public/docs/version.json',
  }, { repoDir: dir }), /aplicável a DEV/);
  assert.throws(() => validateProductManifest({
    ...base,
    files: [{ source: 'mkdocs.yml', target: 'docs-public/docs' }],
    publicIdentity: 'docs-public/docs/version.json',
  }, { repoDir: dir }), /árvore/);
  assert.throws(() => validateProductManifest({
    schema: 1,
    files: [
      { source: 'docs', target: 'docs-public/docs' },
      { source: 'docs', target: 'docs-public/docs/version.json/assets' },
    ],
    install: base.install,
    publicIdentity: 'docs-public/docs/version.json',
  }, { repoDir: dir }), /ancestral/);
});

test('identidade e schema estritos', () => {
  assert.throws(() => validateProductManifest({ schema: 1, extra: true }), ProductContractError);
  assert.throws(() => validateProductManifest({ schema: 2 }), ProductContractError);
  const noCategory = repo('tool', { schema: 1 });
  writeFileSync(join(noCategory, 'AGENTS.md'), '- Repositório: fixture\n');
  assert.throws(() => validateProductManifest({ schema: 1 }, { repoDir: noCategory }), /Categoria/);
  assert.throws(() => validateProductManifest({ schema: 1 }, { repoDir: noCategory }), ProductContractError);
});
