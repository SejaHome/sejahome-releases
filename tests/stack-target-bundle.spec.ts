import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const HELPER = fileURLToPath(new URL('../scripts/stack-target-bundle.py', import.meta.url));
const TEMP_ROOT = '/tmp/opencode';

type TarEntryType = 'file' | 'dir' | 'symlink' | 'hardlink' | 'fifo';

type TarEntry = {
  readonly name: string;
  readonly data?: Buffer | string;
  readonly type?: TarEntryType;
  readonly linkname?: string;
};

type ExtractionResult = {
  readonly ok: true;
  readonly sha256: string;
  readonly tree: string;
  readonly entries: number;
  readonly files: number;
  readonly directories: number;
};

const TAR_BLOCK = 512;
const TYPE_FLAGS: Record<TarEntryType, string> = {
  file: '0',
  dir: '5',
  symlink: '2',
  hardlink: '1',
  fifo: '6',
};

function writeText(target: Buffer, offset: number, width: number, value: string): void {
  const encoded = Buffer.from(value, 'utf8');
  assert.ok(encoded.length <= width, `campo tar excede ${width} bytes: ${value}`);
  encoded.copy(target, offset);
}

function writeOctal(target: Buffer, offset: number, width: number, value: number): void {
  writeText(target, offset, width, `${value.toString(8).padStart(width - 1, '0')}\0`);
}

function tarHeader(entry: TarEntry, dataLength: number): Buffer {
  const type = entry.type ?? 'file';
  const header = Buffer.alloc(TAR_BLOCK);
  const name = type === 'dir' && !entry.name.endsWith('/') ? `${entry.name}/` : entry.name;
  writeText(header, 0, 100, name);
  writeOctal(header, 100, 8, type === 'dir' ? 0o755 : 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, dataLength);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  writeText(header, 156, 1, TYPE_FLAGS[type]);
  if (entry.linkname !== undefined) writeText(header, 157, 100, entry.linkname);
  writeText(header, 257, 6, 'ustar\0');
  writeText(header, 263, 2, '00');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  writeText(header, 148, 8, `${checksum.toString(8).padStart(6, '0')}\0 `);
  return header;
}

function buildTar(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const type = entry.type ?? 'file';
    const data =
      type === 'file'
        ? typeof entry.data === 'string'
          ? Buffer.from(entry.data)
          : entry.data ?? Buffer.alloc(0)
        : Buffer.alloc(0);
    parts.push(tarHeader(entry, data.length));
    if (data.length > 0) {
      parts.push(data);
      const remainder = data.length % TAR_BLOCK;
      if (remainder !== 0) parts.push(Buffer.alloc(TAR_BLOCK - remainder));
    }
  }
  parts.push(Buffer.alloc(TAR_BLOCK * 2));
  return Buffer.concat(parts);
}

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function runHelper(bundle: string, digest: string, parent: string): SpawnSyncReturns<string> {
  return spawnSync(
    'python3',
    [HELPER, '--bundle', bundle, '--sha256', digest, '--parent', parent],
    { encoding: 'utf8', timeout: 30_000 },
  );
}

function makeTemp(): string {
  return mkdtempSync(join(TEMP_ROOT, 'stack-target-bundle-spec-'));
}

function prepareBundle(temp: string, entries: readonly TarEntry[]): {
  readonly bundle: string;
  readonly digest: string;
} {
  const bundle = join(temp, 'bundle.tar');
  const content = buildTar(entries);
  writeFileSync(bundle, content);
  return { bundle, digest: sha256(content) };
}

function prepareParent(temp: string): string {
  const parent = join(temp, 'parent');
  mkdirSync(parent, { mode: 0o700 });
  return parent;
}

test('bundle válido: hash antes do tar, árvore privada e bytes verificados', () => {
  const temp = makeTemp();
  try {
    const blob = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x7f]);
    const { bundle, digest } = prepareBundle(temp, [
      { name: 'release', type: 'dir' },
      { name: 'release/stacks.yaml', data: 'schema: 1\n' },
      { name: 'stacks/alpha', type: 'dir' },
      { name: 'stacks/alpha/compose.yaml', data: 'services: {}\n' },
      { name: 'blob.bin', data: blob },
    ]);
    const parent = prepareParent(temp);

    const result = runHelper(bundle, `sha256:${digest}`, parent);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const parsed = JSON.parse(result.stdout) as ExtractionResult;
    assert.equal(parsed.ok, true);
    assert.equal(parsed.sha256, digest);
    assert.ok(parsed.tree.startsWith(parent + sep), parsed.tree);
    assert.equal(parsed.files, 3);
    assert.equal(parsed.directories, 2);
    assert.equal(parsed.entries, 5);

    assert.equal(readFileSync(join(parsed.tree, 'release/stacks.yaml'), 'utf8'), 'schema: 1\n');
    assert.deepEqual(readFileSync(join(parsed.tree, 'blob.bin')), blob);
    assert.equal(statSync(parsed.tree).mode & 0o777, 0o700);
    assert.equal(statSync(join(parsed.tree, 'release/stacks.yaml')).mode & 0o777, 0o600);
    assert.equal(statSync(join(parsed.tree, 'release')).mode & 0o777, 0o700);

    assert.deepEqual(readdirSync(parent), [basename(parsed.tree)]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('digest divergente encerra antes da árvore e remove o snapshot', () => {
  const temp = makeTemp();
  try {
    const { bundle } = prepareBundle(temp, [
      { name: 'release/stacks.yaml', data: 'schema: 1\n' },
    ]);
    const parent = prepareParent(temp);
    writeFileSync(join(parent, 'sentinel.txt'), 'preservar\n');

    const result = runHelper(bundle, '0'.repeat(64), parent);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /digest-mismatch/);
    assert.deepEqual(readdirSync(parent), ['sentinel.txt']);
    assert.equal(readFileSync(join(parent, 'sentinel.txt'), 'utf8'), 'preservar\n');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('travessia, absoluto, links, duplicata, ambiguidade e tipo especial são recusados', () => {
  const cases: readonly { readonly label: string; readonly entries: readonly TarEntry[] }[] = [
    { label: 'travessia', entries: [{ name: '../escape.txt', data: 'x' }] },
    { label: 'absoluto', entries: [{ name: '/absolute.txt', data: 'x' }] },
    {
      label: 'symlink',
      entries: [{ name: 'link', type: 'symlink', linkname: '/etc/passwd' }],
    },
    {
      label: 'hardlink',
      entries: [
        { name: 'target.txt', data: 'x' },
        { name: 'hard', type: 'hardlink', linkname: 'target.txt' },
      ],
    },
    {
      label: 'duplicata',
      entries: [
        { name: 'dup.txt', data: 'a' },
        { name: 'dup.txt', data: 'b' },
      ],
    },
    {
      label: 'ambíguo',
      entries: [
        { name: 'A.txt', data: 'a' },
        { name: 'a.txt', data: 'b' },
      ],
    },
    { label: 'fifo', entries: [{ name: 'pipe', type: 'fifo' }] },
  ];

  for (const item of cases) {
    const temp = makeTemp();
    try {
      const { bundle, digest } = prepareBundle(temp, item.entries);
      const parent = prepareParent(temp);
      const result = runHelper(bundle, digest, parent);
      assert.notEqual(result.status, 0, item.label);
      assert.equal(result.stdout, '', item.label);
      assert.deepEqual(readdirSync(parent), [], item.label);
      assert.equal(existsSync(join(temp, 'escape.txt')), false, item.label);
      assert.equal(existsSync(join(parent, 'escape.txt')), false, item.label);
      assert.equal(existsSync(join(parent, 'absolute.txt')), false, item.label);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
});
