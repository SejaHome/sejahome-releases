import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

test('catálogo preserva vizinhos, exige atribuição e não reescreve sem mudança', async () => {
  const moduleUrl = new URL('../scripts/stack-target-catalog.mjs', import.meta.url);
  const { updateStackCatalog } = await import(moduleUrl.href);
  const temp = mkdtempSync('/tmp/opencode/stack-catalog-');
  try {
    const filePath = join(temp, 'stacks.yaml');
    const neighbor = '  - id: beta\n    compose: /fixture/beta.yml\n    enabled: false\n';
    writeFileSync(filePath, 'stacks:\n' + neighbor);
    const entries = [{ id: 'alpha', compose: '/fixture/alpha.yml' }];
    const before = readFileSync(filePath, 'utf8');
    assert.throws(() => updateStackCatalog({ filePath, entries, assignedIds: [] }),
      { code: 'unassigned-id' });
    assert.equal(readFileSync(filePath, 'utf8'), before);
    const options = { filePath, entries, assignedIds: ['alpha'] };
    updateStackCatalog(options);
    const after = readFileSync(filePath, 'utf8');
    assert.ok(after.includes(neighbor));
    assert.match(after, /id: alpha/);
    const first = statSync(filePath);
    updateStackCatalog(options);
    const second = statSync(filePath);
    assert.equal(second.ino, first.ino);
    assert.equal(second.mtimeMs, first.mtimeMs);
    assert.throws(() => updateStackCatalog({
      ...options, entries: [{ ...entries[0], project: 'beta' }],
    }), { code: 'project-collision' });
    assert.equal(readFileSync(filePath, 'utf8'), after);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
