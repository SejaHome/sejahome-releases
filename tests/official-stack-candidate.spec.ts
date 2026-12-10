import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  recordPreparedStackCandidate,
  type OfficialStackCandidateOptions,
} from '../cli/official-stack-candidate.js';
import type { FlowAdapters } from '../cli/release-platform.js';
import {
  HistoryStore,
  type ConditionalStore,
  type StoredObject,
} from '../src/history.js';
import type { StackCandidateInput } from '../src/stack-candidate-plan.js';

const TMP_ROOT = process.env.OFFICIAL_STACK_CANDIDATE_TEST_TMP ?? '/tmp/opencode';
const COMMIT = 'b'.repeat(40);
const NOW = new Date('2026-12-15T12:00:00.000Z');
const BUNDLE_CONTENT = 'conteudo-preparado';
const BUNDLE_DIGEST = `sha256:${createHash('sha256').update(BUNDLE_CONTENT).digest('hex')}`;
const IMAGE_DIGEST = `sha256:${'c'.repeat(64)}`;

class MemoryStore implements ConditionalStore {
  readonly map = new Map<string, StoredObject>();
  private counter = 0;

  async get(key: string): Promise<StoredObject | null> {
    return this.map.get(key) ?? null;
  }

  async putIfAbsent(key: string, data: Buffer): Promise<StoredObject | 'exists'> {
    if (this.map.has(key)) return 'exists';
    return this.put(key, data);
  }

  async putIfMatch(key: string, data: Buffer, etag: string): Promise<StoredObject | 'conflict'> {
    const current = this.map.get(key);
    if (!current || current.etag !== etag) return 'conflict';
    return this.put(key, data);
  }

  private put(key: string, data: Buffer): StoredObject {
    const value = { data: Buffer.from(data), etag: `"${++this.counter}"` };
    this.map.set(key, value);
    return value;
  }
}

type Fixture = {
  readonly dir: string;
  readonly repo: string;
  readonly bundleDir: string;
};

function fixture(): Fixture {
  mkdirSync(TMP_ROOT, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(TMP_ROOT, 'official-stack-candidate-test-'));
  const repo = join(dir, 'repo');
  const bundleDir = join(dir, 'bundle');
  mkdirSync(repo, { recursive: true });
  mkdirSync(bundleDir, { recursive: true });
  writeFileSync(
    join(repo, 'AGENTS.md'),
    '# Identidade\n\n- Repositório: docs-public\n- Categoria: service\n',
  );
  writeFileSync(join(repo, 'distribution.yaml'), 'schema: 1\nmode: standard\n');
  writeFileSync(join(bundleDir, 'docs-public.tar'), BUNDLE_CONTENT);
  return { dir, repo, bundleDir };
}

function input(overrides: Partial<StackCandidateInput> = {}): StackCandidateInput {
  return {
    product: 'docs-public',
    version: '2026.12.15-rc01',
    sourceCommit: COMMIT,
    bundle: {
      kind: 'package',
      name: 'docs-public.tar',
      file: 'docs-public.tar',
      digest: BUNDLE_DIGEST,
      uri: 'minio://releases/qa/docs-public.tar',
    },
    image: {
      kind: 'oci',
      name: 'docs-public',
      digest: IMAGE_DIGEST,
      uri: 'registry.sejahome.example/docs-public',
    },
    ...overrides,
  };
}

function adapters(store: ConditionalStore, out: { text: string }): FlowAdapters {
  return {
    openStore: () => store,
    now: () => NOW,
    write: (text) => { out.text += text; },
  };
}

test('candidate preparado prova o local e os dois objetos publicados antes do registro', async (t) => {
  const fx = fixture();
  const store = new MemoryStore();
  const out = { text: '' };
  const verified: string[] = [];
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));

  await recordPreparedStackCandidate(input(), {
    repoDir: fx.repo,
    bundleDir: fx.bundleDir,
    adapters: adapters(store, out),
    verifyPublished: (artifact) => { verified.push(artifact.name); },
  });

  assert.deepEqual(verified, ['docs-public.tar', 'docs-public']);
  const events = await new HistoryStore(store, 'docs-public').verify();
  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, 'candidate-published');
  assert.deepEqual(events[0]?.artifacts.map((artifact) => artifact.name).sort(), [
    'docs-public',
    'docs-public.tar',
  ]);
  assert.equal(events[0]?.artifacts.some((artifact) => 'file' in artifact), false);
  assert.match(out.text, /candidate registrado: docs-public 2026\.12\.15-rc01/);
});

test('ausência do verificador autorizado recusa o candidate sem gravar', async (t) => {
  const fx = fixture();
  const store = new MemoryStore();
  const out = { text: '' };
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));

  const options: OfficialStackCandidateOptions = {
    repoDir: fx.repo,
    bundleDir: fx.bundleDir,
    adapters: adapters(store, out),
  };
  await assert.rejects(
    recordPreparedStackCandidate(input(), options),
    /verificação autorizada ausente/,
  );
  assert.equal(store.map.size, 0);
});

test('falha de verificação de um objeto publicado recusa o candidate sem gravar', async (t) => {
  const fx = fixture();
  const store = new MemoryStore();
  const out = { text: '' };
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));

  await assert.rejects(
    recordPreparedStackCandidate(input(), {
      repoDir: fx.repo,
      bundleDir: fx.bundleDir,
      adapters: adapters(store, out),
      verifyPublished: (artifact) => {
        if (artifact.name === 'docs-public') throw new Error('registry indisponível');
      },
    }),
    /verificação autorizada de docs-public falhou: registry indisponível/,
  );
  assert.equal(store.map.size, 0);
});

test('prova local divergente recusa o candidate sem verificar objeto publicado', async (t) => {
  const fx = fixture();
  const store = new MemoryStore();
  const out = { text: '' };
  const verified: string[] = [];
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  writeFileSync(join(fx.bundleDir, 'docs-public.tar'), 'adulterado');

  await assert.rejects(
    recordPreparedStackCandidate(input(), {
      repoDir: fx.repo,
      bundleDir: fx.bundleDir,
      adapters: adapters(store, out),
      verifyPublished: (artifact) => { verified.push(artifact.name); },
    }),
    /digest do artefato docs-public\.tar diverge/,
  );
  assert.deepEqual(verified, []);
  assert.equal(store.map.size, 0);
});

test('bundle remoto sem uri é recusado antes do registro', async (t) => {
  const fx = fixture();
  const store = new MemoryStore();
  const out = { text: '' };
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));

  await assert.rejects(
    recordPreparedStackCandidate(input({
      bundle: {
        kind: 'package',
        name: 'docs-public.tar',
        file: 'docs-public.tar',
        digest: BUNDLE_DIGEST,
      },
    }), {
      repoDir: fx.repo,
      bundleDir: fx.bundleDir,
      adapters: adapters(store, out),
      verifyPublished: () => {},
    }),
    /bundle remoto exige uri/,
  );
  assert.equal(store.map.size, 0);
});
