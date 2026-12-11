// Validated inputs and installed identity for scripts/publish-dev.sh.
import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  publicInstalledVersion,
  readInstalledVersion,
  resolveDevVersion,
  validateInstalledVersion,
  writeInstalledVersion,
} from '../src/installed-version.js';
import { loadProductManifest, readIdentity } from '../src/product.js';

function emit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

try {
  const [mode, first, second, image, content, compose] = process.argv.slice(2);
  if (mode === 'plan' && first) {
    const repo = resolve(first);
    const { repository, category } = readIdentity(repo);
    const manifest = loadProductManifest(resolve(repo, 'distribution.yaml'), { repoDir: repo });
    const install = manifest.install?.dev;
    const files = manifest.files?.filter(({ environments }) => !environments || environments.includes('dev'));
    if (!/^[a-z0-9][a-z0-9-]*$/.test(repository) || category !== 'service' ||
        install?.method !== 'compose' || !install.targetRef || manifest.images?.length !== 1 ||
        manifest.images[0]?.context && manifest.images[0].context !== '.' || !files?.length) {
      throw new Error('publicação local requer serviço Compose, uma imagem na raiz e arquivos DEV declarados');
    }
    emit({ repository, service: install.targetRef, files, publicIdentity: manifest.publicIdentity, requires: manifest.requires?.env ?? [] });
  } else if (mode === 'identity' && first && second && image && content && compose) {
    const commit = execFileSync('git', ['-C', first, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const previous = lstatSync(second, { throwIfNoEntry: false });
    if (previous && !previous.isFile()) throw new Error('metadado anterior não é arquivo regular');
    const old = previous ? readInstalledVersion(second) : undefined;
    if (old && old.environment !== 'dev') throw new Error('metadado anterior não é DEV');
    const now = new Date();
    // Primeira publicação local inicializa a versão pela data UTC; as seguintes
    // preservam o `+dev` existente. Commit e artefatos mudam a cada publicação.
    emit(validateInstalledVersion({
      schema: 1, environment: 'dev', version: resolveDevVersion(old?.version ?? null, now), commit,
      artifacts: [{ name: 'image', digest: image }, { name: 'content', digest: content }, { name: 'compose', digest: compose }],
      installedAt: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      ...(old?.devReference === undefined ? {} : { devReference: old.devReference }),
    }));
  } else if (mode === 'public' && first) {
    // Stable between identical publications; no paths, digests, or timestamps.
    emit(publicInstalledVersion(readInstalledVersion(first)));
  } else if (mode === 'install' && first && second) {
    writeInstalledVersion(second, readInstalledVersion(first));
  } else {
    throw new Error('modo inválido: plan, identity, public ou install');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
