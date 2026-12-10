/**
 * Contrato declarativo de produto (`distribution.yaml`).
 *
 * A identidade e a categoria vêm do AGENTS.md local. O manifesto declara
 * apenas o que é distribuído, instalado e verificado; nenhum valor de segredo,
 * endereço absoluto ou lógica executável pertence a ele.
 */
import {
  existsSync,
  lstatSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv';
import { parse as parseYaml } from 'yaml';

export const PRODUCT_CATEGORIES = ['service', 'tool', 'package', 'repository'] as const;
export type ProductCategory = (typeof PRODUCT_CATEGORIES)[number];

export const INSTALL_METHODS = ['compose', 'package', 'hostinger'] as const;
export type InstallMethod = (typeof INSTALL_METHODS)[number];

export type ProductInstallTarget = {
  readonly method: InstallMethod;
  readonly targetRef?: string;
};

export type ProductFile = {
  readonly source: string;
  readonly target: string;
  readonly environments?: readonly ('dev' | 'qa' | 'prod')[];
};

export type ProductImage = {
  readonly name: string;
  readonly context?: string;
};

export type ProductUpstream = {
  readonly name: string;
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
};

export type ProductManifest = {
  readonly schema: 1;
  readonly mode?: 'standard' | 'override';
  /**
   * Caminho relativo à raiz `volumes/` onde a publicação DEV projeta a
   * identidade pública mínima. Não é distribuído por `files/` e nunca contém
   * digests. Ausente desabilita a projeção, sem alterar o fluxo existente.
   */
  readonly publicIdentity?: string;
  readonly images?: readonly ProductImage[];
  readonly files?: readonly ProductFile[];
  readonly install?: Readonly<Partial<Record<'dev' | 'qa' | 'prod', ProductInstallTarget>>>;
  readonly requires?: { readonly env?: readonly string[] };
  readonly upstream?: readonly ProductUpstream[];
};

export type ProductIdentity = {
  readonly repository: string;
  readonly category: ProductCategory;
};

export type ProductValidationOptions = {
  readonly repoDir?: string;
  readonly label?: string;
};

export class ProductContractError extends Error {
  override readonly name = 'ProductContractError';

  constructor(readonly label: string, readonly issues: readonly string[]) {
    super(`${label}: ${issues.join('; ')}`);
  }
}

const schemaRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../schemas');
const ajv = new Ajv2020({ allErrors: true, strict: true });
const validateSchema: ValidateFunction = ajv.compile(
  JSON.parse(readFileSync(resolve(schemaRoot, 'product-release.schema.json'), 'utf8')) as object,
);

const LOGICAL = /^[a-z0-9][a-z0-9._-]*$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const SECRET = /^(?:id_(?:rsa|ed25519|ecdsa)|.*\.(?:pem|key|p12|pfx))$/i;
const ENV_EXAMPLE = /^\.env(?:\.[A-Za-z0-9_-]+)?\.(?:example|template)$/;

function formatErrors(errors: readonly ErrorObject[] | null | undefined): string[] {
  return (errors ?? []).map((error) => `${error.instancePath || '/'} ${error.message ?? 'inválido'}`);
}

export function readIdentity(repoDir: string): ProductIdentity {
  const file = resolve(repoDir, 'AGENTS.md');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new ProductContractError('AGENTS.md', ['não encontrado no repositório']);
  }
  const repository = /^\s*-\s*Reposit[óo]rio:\s*(\S+)\s*$/m.exec(text)?.[1];
  const category = /^\s*-\s*Categoria:\s*([a-z]+)\s*$/m.exec(text)?.[1];
  if (!repository) throw new ProductContractError('AGENTS.md', ['declare "Repositório: <nome>"']);
  if (!category) throw new ProductContractError('AGENTS.md', ['declare "Categoria: <service|tool|package|repository>"']);
  if (!PRODUCT_CATEGORIES.includes(category as ProductCategory)) {
    throw new ProductContractError('AGENTS.md', [`categoria inválida: ${category}`]);
  }
  return { repository, category: category as ProductCategory };
}

function checkRelative(value: string, field: string, issues: string[]): string {
  if (isAbsolute(value) || value.includes('\\') || value.includes('\0')) {
    issues.push(`${field} deve ser caminho relativo sem barra invertida`);
  }
  const normalized = normalize(value);
  if (normalized === '.' || normalized === '..' || normalized.startsWith(`..${sep}`)
    || normalized.split(sep).includes('..')) {
    issues.push(`${field} não pode sair do repositório`);
  }
  if (/[*?[\]{}]/.test(value)) issues.push(`${field} não aceita glob`);
  if (normalized === 'config') issues.push(`${field} não pode declarar config/ inteiro`);
  if (normalized.split(sep).includes('volumes')) issues.push(`${field} não pode incluir volumes`);
  const name = basename(value);
  if (name === 'version.json') issues.push(`${field} não pode distribuir version.json`);
  if (name === '.env' || (name.startsWith('.env.') && !ENV_EXAMPLE.test(name))) {
    issues.push(`${field} não pode distribuir configuração .env real`);
  }
  if (SECRET.test(name)) issues.push(`${field} não pode distribuir segredo ou chave`);
  return normalized;
}

function checkPublicIdentity(
  manifest: ProductManifest,
  repoDir: string | undefined,
  issues: string[],
): void {
  const value = manifest.publicIdentity;
  if (value === undefined) return;
  const field = 'publicIdentity';

  if (isAbsolute(value) || value.includes('\\') || value.includes('\0')) {
    issues.push(`${field} deve ser caminho relativo com separador /`);
    return;
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    issues.push(`${field} não pode ter segmento vazio, '.' ou '..'`);
  }
  if (/[*?[\]{}]/.test(value)) issues.push(`${field} não aceita glob`);
  if (segments.length < 2 || segments[segments.length - 1] !== 'version.json') {
    issues.push(`${field} deve terminar em /version.json`);
  }
  if (segments.includes('volumes')) {
    issues.push(`${field} é relativo à raiz volumes/ e não declara o segmento volumes`);
  }
  if (manifest.install?.dev === undefined) {
    issues.push(`${field} exige install.dev`);
  }

  let parent: ProductFile | null = null;
  for (const file of manifest.files ?? []) {
    if (file.environments !== undefined && !file.environments.includes('dev')) continue;
    const targetSegments = normalize(file.target).split(sep);
    if (targetSegments.length >= segments.length) continue;
    if (!targetSegments.every((segment, index) => segments[index] === segment)) continue;
    parent = file;
    break;
  }
  if (parent === null) {
    issues.push(`${field} deve ficar dentro de um files[].target aplicável a DEV`);
    return;
  }

  for (const file of manifest.files ?? []) {
    const targetSegments = normalize(file.target).split(sep);
    if (targetSegments.length <= segments.length) continue;
    if (segments.every((segment, index) => targetSegments[index] === segment)) {
      issues.push(`${field} não pode ser ancestral de files[].target ${file.target}`);
    }
  }

  if (repoDir !== undefined) {
    try {
      if (!statSync(resolve(repoDir, parent.source)).isDirectory()) {
        issues.push(`${field} exige que a origem correspondente em files[] seja árvore (diretório)`);
      }
    } catch {
      // checkRepoPath já reportou origem ausente ou ilegível.
    }
  }
}

function checkTargetRef(value: string | undefined, field: string, issues: string[]): void {
  if (value === undefined) return;
  if (!LOGICAL.test(value) || IPV4.test(value) || value.includes('/') || value.includes('@')) {
    issues.push(`${field}.targetRef deve ser identificador lógico, não endereço ou caminho`);
  }
}

function checkRepoPath(repoDir: string, relative: string, field: string, issues: string[]): void {
  const full = resolve(repoDir, relative);
  if (!full.startsWith(`${resolve(repoDir)}${sep}`) && full !== resolve(repoDir)) {
    issues.push(`${field} resolve fora do repositório`);
    return;
  }
  if (!existsSync(full)) {
    issues.push(`${field} não existe no repositório: ${relative}`);
    return;
  }
  if (lstatSync(full).isSymbolicLink()) issues.push(`${field} é symlink: ${relative}`);
}

export function validateProductManifest(raw: unknown, options: ProductValidationOptions = {}): ProductManifest {
  const label = options.label ?? 'distribution.yaml';
  const issues: string[] = [];
  if (!validateSchema(raw)) {
    throw new ProductContractError(label, formatErrors(validateSchema.errors));
  }
  const manifest = raw as ProductManifest;
  if (manifest.mode === 'override') {
    throw new ProductContractError(label, ['modalidade override reservada e não implementada; use standard']);
  }
  const repoDir = options.repoDir === undefined ? undefined : resolve(options.repoDir);
  if (repoDir !== undefined) readIdentity(repoDir);

  const targets = new Set<string>();
  for (const [index, file] of (manifest.files ?? []).entries()) {
    const source = checkRelative(file.source, `files[${index}].source`, issues);
    const target = checkRelative(file.target, `files[${index}].target`, issues);
    if (targets.has(target)) issues.push(`files[${index}].target duplicado: ${target}`);
    for (const other of targets) {
      if (target.startsWith(`${other}${sep}`) || other.startsWith(`${target}${sep}`)) {
        issues.push(`files[${index}].target sobrepõe ${other}`);
      }
    }
    targets.add(target);
    if (repoDir !== undefined) {
      checkRepoPath(repoDir, source, `files[${index}].source`, issues);
      if (file.environments !== undefined && new Set(file.environments).size !== file.environments.length) {
        issues.push(`files[${index}].environments duplicado`);
      }
    }
  }

  if (manifest.publicIdentity !== undefined) {
    checkPublicIdentity(manifest, repoDir, issues);
  }

  const names = new Set<string>();
  for (const [index, image] of (manifest.images ?? []).entries()) {
    if (names.has(image.name)) issues.push(`images[${index}].name duplicado: ${image.name}`);
    names.add(image.name);
    if (image.context !== undefined && image.context !== '.') {
      checkRelative(image.context, `images[${index}].context`, issues);
    }
    if (repoDir !== undefined) {
      if (image.context !== undefined) checkRepoPath(repoDir, image.context, `images[${index}].context`, issues);
      const dockerfile = resolve(repoDir, 'Dockerfile');
      if (!existsSync(dockerfile) || !statSync(dockerfile).isFile()) {
        issues.push('images exige Dockerfile na raiz do repositório');
      }
    }
  }

  if (manifest.install !== undefined) {
    if (manifest.install.dev === undefined) issues.push('install exige dev');
    if (manifest.install.qa !== undefined && manifest.install.prod === undefined) {
      issues.push('install.qa exige install.prod');
    }
    for (const environment of ['dev', 'qa', 'prod'] as const) {
      const target = manifest.install[environment];
      if (target === undefined) continue;
      checkTargetRef(target.targetRef, `install.${environment}`, issues);
      if ((target.method === 'compose' || target.method === 'hostinger') && target.targetRef === undefined) {
        issues.push(`install.${environment}.targetRef é obrigatório para ${target.method}`);
      }
    }
  }

  const env = manifest.requires?.env ?? [];
  if (new Set(env).size !== env.length) issues.push('requires.env duplicado');

  const upstream = new Set<string>();
  for (const [index, item] of (manifest.upstream ?? []).entries()) {
    if (upstream.has(item.name)) issues.push(`upstream[${index}].name duplicado: ${item.name}`);
    upstream.add(item.name);
    if (!item.url.startsWith('https://')) issues.push(`upstream[${index}].url deve usar https`);
    if (!/^[0-9a-f]{64}$/.test(item.sha256)) issues.push(`upstream[${index}].sha256 inválido`);
  }

  if (issues.length > 0) throw new ProductContractError(label, issues);
  return manifest;
}

export function loadProductManifest(file: string, options: ProductValidationOptions = {}): ProductManifest {
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new ProductContractError(options.label ?? file, [
      error instanceof Error ? error.message : 'não foi possível ler o YAML',
    ]);
  }
  return validateProductManifest(parsed, options);
}
