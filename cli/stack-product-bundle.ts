#!/usr/bin/env node
/**
 * Gerador local e central do bundle de stacks.
 *
 * Lê o `distribution.yaml` já validado, projeta `release/stacks.yaml` com a
 * receita de `src/stack-product-recipe.ts` e escreve um tar ustar sem
 * compressão, ordenado e com metadados fixos. O Compose recebido já deve estar
 * renderizado operacionalmente; este comando não renderiza, não consulta rede,
 * não usa Docker e não cria `release.yaml`, aprovação, build/push ou workflow.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { stringify as stringifyYaml } from 'yaml';

import { loadProductManifest, type ProductManifest } from '../src/product.js';
import {
  buildStackProductRecipe,
  STACK_PRODUCT_RECIPE_ENVIRONMENTS,
  type StackProductRecipeEnvironment,
} from '../src/stack-product-recipe.js';
import type { StackProductEntry, StackProductManifest } from '../src/stack-product.js';

export type StackProductBundleInput = {
  /** Raiz do repositório do produto, com `distribution.yaml` e `AGENTS.md`. */
  readonly repo: string;
  /** Ambiente de destino já suportado pela receita: `qa` ou `prod`. */
  readonly environment: StackProductRecipeEnvironment;
  /** Arquivo Compose já renderizado operacionalmente; é copiado como dado. */
  readonly compose: string;
  /** ID do stack, igual ao usado pelo catálogo. */
  readonly id: string;
  /** Nome Compose explícito; quando ausente, o instalador usa o `id`. */
  readonly project?: string;
  /** Referência de ambiente relativa ao artefato, quando aplicável. */
  readonly env?: string;
  /** Caminho do tar de saída. */
  readonly output: string;
  /** Caminho opcional do sidecar; recebe exatamente o digest e uma quebra de linha. */
  readonly sidecar?: string;
};

export type StackProductBundleResult = {
  readonly output: string;
  readonly digest: string;
  readonly size: number;
  readonly sidecar?: string;
  readonly stack: StackProductEntry;
  readonly compose: string;
  readonly files: number;
  readonly publicIdentity?: string;
};

export class StackProductBundleError extends Error {
  override readonly name = 'StackProductBundleError';
}

type BundleFile = {
  readonly path: string;
  readonly mode: number;
  readonly data: Buffer;
};

type TarEntry = BundleFile & {
  readonly directory: boolean;
};

const BLOCK_SIZE = 512;
const DEFAULT_FILE_MODE = 0o644;
const DEFAULT_DIRECTORY_MODE = 0o755;

const OPTIONS = {
  repo: { type: 'string' },
  environment: { type: 'string' },
  compose: { type: 'string' },
  id: { type: 'string' },
  project: { type: 'string' },
  env: { type: 'string' },
  output: { type: 'string' },
  sidecar: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

const HELP = `stack-product-bundle — bundle local e determinístico de stacks

Uso:
  stack-product-bundle --repo <dir> --environment <qa|prod> \\
    --compose <arquivo> --id <id> --output <arquivo> [opções]

Opções:
  --repo <dir>          Raiz do produto com distribution.yaml e AGENTS.md.
  --environment <env>   Ambiente de destino: qa ou prod.
  --compose <arquivo>   Compose já renderizado operacionalmente.
  --id <id>             ID do stack declarado em release/stacks.yaml.
  --project <nome>      Nome Compose explícito; padrão: o id.
  --env <ref>           Referência de ambiente relativa ao artefato.
  --output <arquivo>    Tar de saída (ustar, sem compressão).
  --sidecar <arquivo>   Escreve o digest em arquivo separado, se necessário.
  --help                Mostra esta ajuda.

O Compose é copiado para stacks/<id>/compose.yaml. Somente os files[]
aplicáveis ao ambiente são copiados para files/<source>; symlinks e o
arquivo reservado no caminho efetivo de publicIdentity são recusados.
version.json fora desse caminho reservado segue o que o schema permitir.
O mesmo conteúdo de entrada gera o mesmo digest.
`;

function environment(value: string | undefined): StackProductRecipeEnvironment {
  if (value === undefined) {
    throw new StackProductBundleError('--environment é obrigatório (qa ou prod)');
  }
  if (!STACK_PRODUCT_RECIPE_ENVIRONMENTS.includes(value as StackProductRecipeEnvironment)) {
    throw new StackProductBundleError(
      `--environment inválido: ${value}; use ${STACK_PRODUCT_RECIPE_ENVIRONMENTS.join(' ou ')}`,
    );
  }
  return value as StackProductRecipeEnvironment;
}

function required(value: string | undefined, name: string): string {
  if (value === undefined || value === '') {
    throw new StackProductBundleError(`${name} é obrigatório`);
  }
  return value;
}

function comparePath(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function selectProductFiles(
  manifest: ProductManifest,
  target: StackProductRecipeEnvironment,
): readonly NonNullable<ProductManifest['files']>[number][] {
  return (manifest.files ?? []).filter(
    (file) => file.environments === undefined || file.environments.includes(target),
  );
}

function assertNoSymlink(repoRoot: string, relative: string, label: string): void {
  let current = repoRoot;
  for (const segment of relative.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new StackProductBundleError(`${label} tem segmento inválido: ${relative}`);
    }
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      throw new StackProductBundleError(`${label} não encontrado: ${relative}`);
    }
    if (stat.isSymbolicLink()) {
      throw new StackProductBundleError(`${label} é symlink: ${relative}`);
    }
  }
}

function resolveInsideRepo(repoRoot: string, relative: string, label: string): string {
  const target = resolve(repoRoot, relative);
  if (target !== repoRoot && !target.startsWith(`${repoRoot}${sep}`)) {
    throw new StackProductBundleError(`${label} sai do repositório: ${relative}`);
  }
  assertNoSymlink(repoRoot, relative, label);
  return target;
}

function addEntry(entries: Map<string, BundleFile>, path: string, data: Buffer, mode: number): void {
  if (entries.has(path)) {
    throw new StackProductBundleError(`caminho duplicado no bundle: ${path}`);
  }
  entries.set(path, { path, mode, data });
}

function publicIdentityArtifactPath(recipe: StackProductManifest): string | undefined {
  const identity = recipe.publicIdentity;
  if (identity === undefined) return undefined;
  for (const file of recipe.files ?? []) {
    if (identity === file.target || !identity.startsWith(`${file.target}/`)) continue;
    return `${file.source}/${identity.slice(file.target.length + 1)}`;
  }
  return undefined;
}

function collectProductPath(
  repoRoot: string,
  relative: string,
  artifactPath: string,
  reservedPublicIdentity: string | undefined,
  entries: Map<string, BundleFile>,
): void {
  const full = resolveInsideRepo(repoRoot, relative, 'files[].source');
  let stat;
  try {
    stat = lstatSync(full);
  } catch {
    throw new StackProductBundleError(`origem não encontrada: ${relative}`);
  }
  if (artifactPath === reservedPublicIdentity) {
    throw new StackProductBundleError(
      `publicIdentity reservado não pode ser embutido no bundle: ${artifactPath}`,
    );
  }
  if (stat.isSymbolicLink()) {
    throw new StackProductBundleError(`origem symlink recusada: ${relative}`);
  }

  if (stat.isDirectory()) {
    const children = readdirSync(full, { withFileTypes: true }).sort((left, right) =>
      comparePath(left.name, right.name),
    );
    for (const child of children) {
      collectProductPath(
        repoRoot,
        `${relative}/${child.name}`,
        `${artifactPath}/${child.name}`,
        reservedPublicIdentity,
        entries,
      );
    }
    return;
  }

  if (!stat.isFile()) {
    throw new StackProductBundleError(`origem não é arquivo regular: ${relative}`);
  }
  addEntry(entries, artifactPath, readFileSync(full), DEFAULT_FILE_MODE);
}

function readRegularFile(path: string, label: string): Buffer {
  const target = resolve(path);
  let stat;
  try {
    stat = lstatSync(target);
  } catch {
    throw new StackProductBundleError(`${label} não encontrado: ${path}`);
  }
  if (stat.isSymbolicLink()) {
    throw new StackProductBundleError(`${label} é symlink: ${path}`);
  }
  if (!stat.isFile()) {
    throw new StackProductBundleError(`${label} não é arquivo regular: ${path}`);
  }
  return readFileSync(target);
}

function octal(value: number, length: number): string {
  const text = value.toString(8);
  if (text.length > length - 1) {
    throw new StackProductBundleError(`campo tar excede ${length} bytes: ${value}`);
  }
  return `${text.padStart(length - 1, '0')} `;
}

function putString(buffer: Buffer, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > length) {
    throw new StackProductBundleError(`campo tar excede ${length} bytes: ${value}`);
  }
  bytes.copy(buffer, offset);
}

function splitUstarPath(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path, 'utf8') <= 100) {
    return { name: path, prefix: '' };
  }
  const segments = path.split('/');
  for (let index = segments.length - 1; index > 0; index -= 1) {
    const name = segments.slice(index).join('/');
    const prefix = segments.slice(0, index).join('/');
    if (
      Buffer.byteLength(name, 'utf8') <= 100 &&
      Buffer.byteLength(prefix, 'utf8') <= 155
    ) {
      return { name, prefix };
    }
  }
  throw new StackProductBundleError(`caminho longo demais para ustar: ${path}`);
}

function tarHeader(path: string, mode: number, size: number, type: '0' | '5'): Buffer {
  const { name, prefix } = splitUstarPath(path);
  const header = Buffer.alloc(BLOCK_SIZE, 0);

  putString(header, 0, 100, name);
  putString(header, 100, 8, octal(mode, 8));
  putString(header, 108, 8, octal(0, 8));
  putString(header, 116, 8, octal(0, 8));
  putString(header, 124, 12, octal(size, 12));
  putString(header, 136, 12, octal(0, 12));
  header.fill(0x20, 148, 156);
  header.write(type, 156, 1, 'ascii');
  putString(header, 257, 6, 'ustar\0');
  putString(header, 263, 2, '00');
  putString(header, 329, 8, octal(0, 8));
  putString(header, 337, 8, octal(0, 8));
  putString(header, 345, 155, prefix);

  let checksum = 0;
  for (const byte of header) checksum += byte;
  putString(header, 148, 8, `${checksum.toString(8).padStart(6, '0')}\0 `);
  return header;
}

function buildTar(files: Iterable<BundleFile>): Buffer {
  const fileEntries = [...files].sort((left, right) => comparePath(left.path, right.path));
  const directories = new Set<string>();

  for (const file of fileEntries) {
    const segments = file.path.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      directories.add(segments.slice(0, index).join('/'));
    }
  }

  const entries: TarEntry[] = [
    ...[...directories].map((path) => ({
      path: `${path}/`,
      mode: DEFAULT_DIRECTORY_MODE,
      data: Buffer.alloc(0),
      directory: true,
    })),
    ...fileEntries.map((file) => ({ ...file, directory: false })),
  ].sort((left, right) => comparePath(left.path, right.path));

  const chunks: Buffer[] = [];
  for (const entry of entries) {
    chunks.push(tarHeader(entry.path, entry.mode, entry.data.length, entry.directory ? '5' : '0'));
    chunks.push(entry.data);
    const remainder = entry.data.length % BLOCK_SIZE;
    if (remainder !== 0) chunks.push(Buffer.alloc(BLOCK_SIZE - remainder));
  }
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2));
  return Buffer.concat(chunks);
}

function writeFileAtomic(target: string, data: Buffer): void {
  const directory = dirname(target);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(
    directory,
    `.${basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );

  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, 'wx', DEFAULT_FILE_MODE);
    writeSync(descriptor, data);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, target);
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // O descritor já pode ter sido fechado; a limpeza do temporário segue.
      }
    }
    try {
      unlinkSync(temporary);
    } catch {
      // O temporário pode não ter sido criado ou já pode ter sido renomeado.
    }
    throw error;
  }
}

/**
 * Gera o tar e devolve o digest. Não executa rede, Docker, build/push nem
 * qualquer etapa de aprovação; apenas lê o repositório e escreve a saída.
 */
export function buildStackProductBundle(
  input: StackProductBundleInput,
): StackProductBundleResult {
  if (!STACK_PRODUCT_RECIPE_ENVIRONMENTS.includes(input.environment)) {
    throw new StackProductBundleError(
      `environment inválido: ${input.environment}; use ${STACK_PRODUCT_RECIPE_ENVIRONMENTS.join(' ou ')}`,
    );
  }

  const repoRoot = resolve(input.repo);
  let repoStat;
  try {
    repoStat = lstatSync(repoRoot);
  } catch {
    throw new StackProductBundleError(`repositório não encontrado: ${input.repo}`);
  }
  if (repoStat.isSymbolicLink() || !repoStat.isDirectory()) {
    throw new StackProductBundleError(`repositório precisa ser diretório regular: ${input.repo}`);
  }

  const manifest = loadProductManifest(join(repoRoot, 'distribution.yaml'), {
    repoDir: repoRoot,
  });
  const compose = `stacks/${input.id}/compose.yaml`;
  const recipe = buildStackProductRecipe(manifest, {
    environment: input.environment,
    stackId: input.id,
    compose,
    ...(input.project === undefined ? {} : { project: input.project }),
    ...(input.env === undefined ? {} : { env: input.env }),
  });
  const stack = recipe.stacks[0];
  if (stack === undefined) {
    throw new StackProductBundleError('receita não produziu entrada de stack');
  }

  const selectedFiles = selectProductFiles(manifest, input.environment);
  const recipeFiles = recipe.files ?? [];
  if (recipeFiles.length !== selectedFiles.length) {
    throw new StackProductBundleError('seleção de files divergiu da receita de stacks');
  }

  const reservedPublicIdentity = publicIdentityArtifactPath(recipe);
  if (recipe.publicIdentity !== undefined && reservedPublicIdentity === undefined) {
    throw new StackProductBundleError(
      `publicIdentity não corresponde a files[] da receita: ${recipe.publicIdentity}`,
    );
  }

  const files = new Map<string, BundleFile>();
  const yaml = stringifyYaml(recipe, { lineWidth: 0 });
  addEntry(
    files,
    'release/stacks.yaml',
    Buffer.from(yaml.endsWith('\n') ? yaml : `${yaml}\n`, 'utf8'),
    DEFAULT_FILE_MODE,
  );
  addEntry(files, stack.compose, readRegularFile(input.compose, 'Compose'), DEFAULT_FILE_MODE);

  for (const file of selectedFiles) {
    collectProductPath(
      repoRoot,
      file.source,
      `files/${file.source}`,
      reservedPublicIdentity,
      files,
    );
  }

  const tar = buildTar(files.values());
  const digest = `sha256:${createHash('sha256').update(tar).digest('hex')}`;
  const output = resolve(input.output);
  const sidecar = input.sidecar === undefined ? undefined : resolve(input.sidecar);
  if (sidecar === output) {
    throw new StackProductBundleError('sidecar não pode sobrescrever o bundle');
  }

  writeFileAtomic(output, tar);
  if (sidecar !== undefined) {
    writeFileAtomic(sidecar, Buffer.from(`${digest}\n`, 'utf8'));
  }

  return {
    output,
    digest,
    size: tar.length,
    ...(sidecar === undefined ? {} : { sidecar }),
    stack,
    compose: stack.compose,
    files: selectedFiles.length,
    ...(recipe.publicIdentity === undefined ? {} : { publicIdentity: recipe.publicIdentity }),
  };
}

export function main(argv: readonly string[]): number {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  const { values } = parseArgs({
    args: [...argv],
    options: OPTIONS,
    allowPositionals: false,
    strict: true,
  });

  const result = buildStackProductBundle({
    repo: required(values.repo, '--repo'),
    environment: environment(values.environment),
    compose: required(values.compose, '--compose'),
    id: required(values.id, '--id'),
    output: required(values.output, '--output'),
    ...(values.project === undefined ? {} : { project: values.project }),
    ...(values.env === undefined ? {} : { env: values.env }),
    ...(values.sidecar === undefined ? {} : { sidecar: values.sidecar }),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isMainModule()) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
