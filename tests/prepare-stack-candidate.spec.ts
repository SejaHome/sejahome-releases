import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

import { prepareStackProduct } from '../cli/prepare-stack-product.js';
import { parseCandidatePlan } from '../src/flow-callers.js';
import { buildStackCandidatePlan } from '../src/stack-candidate-plan.js';

const TMP_ROOT = process.env.PREPARE_STACK_CANDIDATE_TMP ?? '/tmp/opencode';
const IMAGE = `registry.sejahome.example/docs-public@sha256:${'b'.repeat(64)}`;
const VOLUMES_ROOT = '/usr/share/sejahome/data/sejahome-docs-public/volumes';
const VERSION = '2026.12.01-rc01';
const SOURCE_COMMIT = 'd'.repeat(40);

const COMPOSE = `# Compose operacional do portal público.
name: sejahome-docs-public-dev

services:
  docs-public:
    container_name: docs-public
    image: \${DOCS_PUBLIC_IMAGE:-sejahome-local-only/docs-public:dev}
    ports:
      - "\${DEV_BIND_ADDRESS:-127.0.0.1}:\${DEV_PORT:-8001}:8000"
    volumes:
      - ../volumes/docs-public:/app:ro
    restart: unless-stopped
`;

type Fixture = {
  readonly dir: string;
  readonly repo: string;
};

function fixture(): Fixture {
  mkdirSync(TMP_ROOT, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(TMP_ROOT, 'prepare-stack-candidate-'));
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'config'), { recursive: true });
  mkdirSync(join(repo, 'docs'), { recursive: true });

  writeFileSync(
    join(repo, 'AGENTS.md'),
    '# Identidade\n\n- Repositório: docs-public\n- Categoria: service\n',
  );
  writeFileSync(
    join(repo, 'distribution.yaml'),
    `schema: 1
mode: standard
publicIdentity: docs-public/docs/version.json
files:
  - source: mkdocs.yml
    target: docs-public/mkdocs.yml
  - source: docs
    target: docs-public/docs
install:
  dev: { method: compose, targetRef: docs-public }
  qa: { method: compose, targetRef: docs-public }
  prod: { method: compose, targetRef: docs-public }
`,
  );
  writeFileSync(join(repo, 'mkdocs.yml'), 'site_name: Docs\n');
  writeFileSync(join(repo, 'docs/index.md'), '# Docs\n');
  writeFileSync(join(repo, 'config/compose.yaml'), COMPOSE);

  return { dir, repo };
}

test('plano candidate referencia o tar preparado e a imagem fixada, sem aprovação', (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const output = join(fx.dir, 'docs-public.tar');

  const prepared = prepareStackProduct({
    repo: fx.repo,
    environment: 'qa',
    image: IMAGE,
    project: 'sejahome-docs-public',
    id: 'docs-public',
    volumesRoot: VOLUMES_ROOT,
    bind: '127.0.0.1',
    port: 8123,
    output,
    env: 'docs-public/env',
  });

  const at = IMAGE.indexOf('@');
  assert.ok(at > 0);
  const imageName = IMAGE.slice(0, at);
  const imageDigest = IMAGE.slice(at + 1);

  const plan = buildStackCandidatePlan({
    product: 'docs-public',
    version: VERSION,
    sourceCommit: SOURCE_COMMIT,
    bundle: {
      kind: 'package',
      name: 'docs-public.tar',
      file: 'docs-public.tar',
      digest: prepared.digest,
    },
    image: {
      kind: 'oci',
      name: 'docs-public',
      digest: imageDigest,
      uri: imageName,
    },
  });

  const tar = readFileSync(output);
  const tarDigest = `sha256:${createHash('sha256').update(tar).digest('hex')}`;

  assert.equal(prepared.output, output);
  assert.equal(prepared.size, statSync(output).size);
  assert.equal(prepared.digest, tarDigest);
  assert.equal(plan.product, 'docs-public');
  assert.equal(plan.version, VERSION);
  assert.equal(plan.sourceCommit, SOURCE_COMMIT);

  const [bundle, image] = plan.artifacts;
  assert.ok(bundle);
  assert.ok(image);
  assert.equal(bundle.kind, 'package');
  assert.equal(bundle.name, 'docs-public.tar');
  assert.equal(bundle.file, 'docs-public.tar');
  assert.equal(bundle.digest, tarDigest);
  assert.equal(resolve(dirname(output), bundle.file), resolve(output));
  assert.equal(resolve(dirname(output), bundle.file), prepared.output);

  assert.equal(image.kind, 'oci');
  assert.equal(image.name, 'docs-public');
  assert.equal(image.uri, imageName);
  assert.equal(image.digest, imageDigest);
  assert.equal(`${image.uri}@${image.digest}`, IMAGE);

  assert.deepEqual(Object.keys(plan).sort(), [
    'artifacts',
    'product',
    'schema',
    'sourceCommit',
    'version',
  ]);
  assert.equal('approval' in plan, false);
  assert.equal('authorization' in plan, false);
  assert.deepEqual(parseCandidatePlan(plan), plan);
});
