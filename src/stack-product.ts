/**
 * Manifesto de produto para stacks Compose.
 *
 * O arquivo de produto fica em `release/stacks.yaml`, separado do manifesto de
 * release `release.yaml`. Os campos de cada stack seguem o catálogo do stackctl
 * dev 25c8590 (`id`, `compose`, `env`, `project`, `enabled`), mas aqui os
 * caminhos são relativos ao artefato e não há digest, imagem ou segredo.
 *
 * Esta validação não lê o Compose, não lê o arquivo de ambiente, não executa
 * Docker e não gera o catálogo absoluto usado pelo stackctl.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv';
import { parse as parseYaml } from 'yaml';

export const STACK_PRODUCT_SCHEMA_VERSION = 1;

export type StackProductEntry = {
  readonly id: string;
  /** Caminho relativo do Compose dentro do artefato, sem `..`. */
  readonly compose: string;
  /** Caminho relativo opcional do arquivo de ambiente dentro do artefato. */
  readonly env?: string;
  /** Nome Compose efetivo; quando ausente, o `id` é usado. */
  readonly project?: string;
  /** Participa do lote `--enabled`; quando ausente, o padrão é `true`. */
  readonly enabled?: boolean;
};

export type StackProductFile = {
  /**
   * Caminho relativo do arquivo ou árvore dentro do artefato. Árvore é
   * declarada como diretório e copiada preservando os arquivos locais não
   * gerenciados.
   */
  readonly source: string;
  /** Destino relativo à raiz `volumes/` do produto, sem `..`. */
  readonly target: string;
};

export type StackProductManifest = {
  readonly schema: typeof STACK_PRODUCT_SCHEMA_VERSION;
  /**
   * Conteúdo validado e publicado em `volumes/` antes do `up`, depois do
   * backup e antes do recibo/verificação.
   */
  readonly files?: readonly StackProductFile[];
  /**
   * Caminho relativo à raiz `volumes/` onde o instalador projeta o marcador de
   * identidade pública (`version.json`) dentro da árvore declarada em
   * `files[].target`. O conteúdo do marcador não pertence ao bundle.
   */
  readonly publicIdentity?: string;
  readonly stacks: readonly StackProductEntry[];
};

export type StackProductValidationOptions = {
  /** Rótulo usado nas mensagens de erro (nome do arquivo, por exemplo). */
  readonly label?: string;
};

export class StackProductValidationError extends Error {
  override readonly name = 'StackProductValidationError';
  readonly issues: readonly string[];

  constructor(label: string, issues: readonly string[]) {
    super(`${label}: manifesto de stacks inválido\n- ${issues.join('\n- ')}`);
    this.issues = issues;
  }
}

const schemaRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../schemas');
const ajv = new Ajv2020({ allErrors: true, strict: true });
const validateStackProductSchema: ValidateFunction = ajv.compile(
  loadSchema('stack-product.schema.json'),
);

/**
 * Caminho canônico e sem travessia: segmentos não vazios, sem `.` ou `..`,
 * apenas letras, dígitos, ponto, sublinhado e hífen, separados por `/`.
 */
const ARTIFACT_PATH_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F]/;

const SECRET_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  {
    label: 'credencial',
    pattern:
      /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|shpat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/,
  },
  {
    label: 'chave privada',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  },
  {
    label: 'credencial em URL',
    pattern: /[a-z][a-z0-9+.-]*:\/\/[^\s/]+@/i,
  },
  {
    label: 'atribuição de segredo',
    pattern: /\b(?:secret|segredo|senha|password|passwd|token|api[_-]?key|private[_-]?key)\s*[:=]/i,
  },
];

function loadSchema(name: string): object {
  const path = resolve(schemaRoot, name);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`Schema não encontrado: ${path}`);
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Schema inválido: ${path}`);
  }
  return parsed;
}

/**
 * Nome Compose efetivo, com a mesma regra do stackctl: `project` explícito ou,
 * na ausência, o próprio `id`.
 */
export function effectiveProjectName(entry: Pick<StackProductEntry, 'id' | 'project'>): string {
  return entry.project ?? entry.id;
}

export function validateStackProduct(
  raw: unknown,
  options: StackProductValidationOptions = {},
): StackProductManifest {
  const label = options.label ?? 'manifesto de stacks';
  if (!validateStackProductSchema(raw)) {
    throw new StackProductValidationError(
      label,
      formatAjvErrors(validateStackProductSchema.errors ?? []),
    );
  }

  const manifest = raw as StackProductManifest;
  const issues: string[] = [];
  const ids = new Set<string>();
  const projects = new Map<string, string>();
  const targets = new Set<string>();

  for (const [index, file] of (manifest.files ?? []).entries()) {
    const context = `files[${index}]`;
    validateArtifactPath(file.source, `${context}.source`, issues);
    validateArtifactPath(file.target, `${context}.target`, issues);
    for (const field of ['source', 'target'] as const) {
      const secret = findSecret(file[field]);
      if (secret !== null) {
        issues.push(`${context}.${field} não pode conter segredo (${secret})`);
      }
    }
    for (const other of targets) {
      if (
        file.target === other ||
        file.target.startsWith(`${other}/`) ||
        other.startsWith(`${file.target}/`)
      ) {
        issues.push(`${context}.target sobrepõe ${other}`);
      }
    }
    targets.add(file.target);
  }

  validatePublicIdentity(manifest.publicIdentity, targets, issues);

  for (const [index, entry] of manifest.stacks.entries()) {
    const context = `stacks[${index}]`;

    if (ids.has(entry.id)) {
      issues.push(`${context}.id duplicado: ${entry.id}`);
    }
    ids.add(entry.id);

    for (const field of ['id', 'compose', 'env', 'project'] as const) {
      const value = entry[field];
      if (value === undefined) continue;
      const secret = findSecret(value);
      if (secret !== null) {
        issues.push(`${context}.${field} não pode conter segredo (${secret})`);
      }
    }

    validateArtifactPath(entry.compose, `${context}.compose`, issues);
    if (entry.env !== undefined) {
      validateArtifactPath(entry.env, `${context}.env`, issues);
    }

    const project = effectiveProjectName(entry);
    const previous = projects.get(project);
    if (previous !== undefined) {
      issues.push(
        `${context} usa o projeto Compose efetivo "${project}" já usado por ${previous}`,
      );
    } else {
      projects.set(project, entry.id);
    }
  }

  if (issues.length > 0) {
    throw new StackProductValidationError(label, issues);
  }
  return manifest;
}

export function loadStackProductFile(
  path: string,
  options: StackProductValidationOptions = {},
): StackProductManifest {
  const raw: unknown = parseYaml(readFileSync(path, 'utf8'));
  return validateStackProduct(raw, { ...options, label: options.label ?? path });
}

/**
 * Marcador de identidade pública: caminho relativo à raiz `volumes/`, dentro de
 * uma árvore declarada em `files[].target`, sem colisão explícita e terminando
 * em `/version.json`. A forma da origem (árvore) e a ausência de symlink são
 * verificadas pelo instalador durante a publicação.
 */
function validatePublicIdentity(
  value: string | undefined,
  targets: ReadonlySet<string>,
  issues: string[],
): void {
  if (value === undefined) return;
  const context = 'publicIdentity';

  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    issues.push(`${context} deve ser caminho relativo dentro de volumes/`);
    return;
  }
  if (value.includes('\\') || CONTROL_CHARACTER_PATTERN.test(value)) {
    issues.push(
      `${context} deve usar apenas barras '/' e não pode conter caractere de controle`,
    );
    return;
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    issues.push(`${context} não pode ter segmento vazio, '.' ou '..' (travessia)`);
    return;
  }
  if (!ARTIFACT_PATH_PATTERN.test(value)) {
    issues.push(
      `${context} deve usar apenas letras, dígitos, '.', '_' e '-', separados por '/'`,
    );
    return;
  }
  if (segments.includes('volumes')) {
    issues.push(`${context} é relativo à raiz volumes/ e não declara o segmento volumes`);
    return;
  }
  if (segments.length < 2 || segments[segments.length - 1] !== 'version.json') {
    issues.push(`${context} deve terminar em /version.json`);
    return;
  }

  if (![...targets].some((target) => value.startsWith(`${target}/`))) {
    issues.push(`${context} deve ficar dentro de um files[].target de árvore declarada`);
  }
  for (const target of targets) {
    if (target === value || target.startsWith(`${value}/`)) {
      issues.push(`${context} colide com files[].target ${target}`);
    }
  }
}

function validateArtifactPath(value: string, context: string, issues: string[]): void {
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    issues.push(`${context} deve ser caminho relativo dentro do artefato`);
    return;
  }
  if (value.includes('\\')) {
    issues.push(`${context} deve usar apenas barras '/' como separador`);
    return;
  }
  if (CONTROL_CHARACTER_PATTERN.test(value)) {
    issues.push(`${context} não pode conter caractere de controle`);
    return;
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    issues.push(`${context} não pode ter segmento vazio, '.' ou '..' (travessia)`);
    return;
  }
  if (!ARTIFACT_PATH_PATTERN.test(value)) {
    issues.push(
      `${context} deve usar apenas letras, dígitos, '.', '_' e '-', separados por '/'`,
    );
  }
}

function findSecret(value: string): string | null {
  for (const { label, pattern } of SECRET_PATTERNS) {
    if (pattern.test(value)) return label;
  }
  return null;
}

function formatAjvErrors(errors: readonly ErrorObject[]): string[] {
  if (errors.length === 0) return ['estrutura inválida'];
  return errors.map((error) => `${error.instancePath || '/'} ${error.message ?? 'inválido'}`);
}
