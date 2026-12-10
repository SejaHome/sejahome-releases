#!/usr/bin/env node
/**
 * Preparo e empacotamento do Compose de um stack de produto.
 *
 * Encadeia as duas peças já existentes sem duplicá-las: lê
 * `config/compose.yaml` e `distribution.yaml` do repositório informado,
 * prepara o Compose com `prepareStackProductCompose` (imagem imutável, portas
 * e volumes do destino) em um diretório temporário do próprio comando,
 * empacota com `buildStackProductBundle` no `output` pedido e devolve o
 * digest. Não constrói imagem, não lê credenciais, não cria `release.yaml`,
 * aprovação, publicação, workflow ou qualquer efeito externo.
 */

import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { parse as parseYaml } from 'yaml';

import {
  buildStackProductBundle,
  type StackProductBundleResult,
} from './stack-product-bundle.js';
import { prepareStackProductCompose } from '../src/stack-product-compose.js';
import {
  STACK_PRODUCT_RECIPE_ENVIRONMENTS,
  type StackProductRecipeEnvironment,
} from '../src/stack-product-recipe.js';

export type PrepareStackProductInput = {
  /** Raiz do repositório do produto, com `config/compose.yaml` e `distribution.yaml`. */
  readonly repo: string;
  /** Ambiente de destino já suportado pela receita: `qa` ou `prod`. */
  readonly environment: StackProductRecipeEnvironment;
  /** Referência imutável da imagem já construída: `registry/repo@sha256:<64 hex>`. */
  readonly image: string;
  /** Nome Compose explícito, gravado em `name` e usado como stack id padrão. */
  readonly project: string;
  /** ID do stack no catálogo; quando ausente, usa o `project`. */
  readonly id?: string;
  /** Raiz `volumes/` do destino, absoluta e normalizada. */
  readonly volumesRoot: string;
  /** Bind de host explícito para a publicação do serviço. */
  readonly bind?: string;
  /** Porta de host explícita para a publicação do serviço. */
  readonly port?: number;
  /** Caminho do tar de saída. */
  readonly output: string;
  /** Referência de ambiente relativa ao artefato, quando aplicável. */
  readonly env?: string;
};

export type PrepareStackProductResult = StackProductBundleResult;

export class PrepareStackProductError extends Error {
  override readonly name = 'PrepareStackProductError';
}
const COMPOSE_PATH = 'config/compose.yaml';
const DEFAULT_FILE_MODE = 0o600;
const OPTIONS = {
  repo: { type: 'string' },
  environment: { type: 'string' },
  image: { type: 'string' },
  project: { type: 'string' },
  id: { type: 'string' },
  'volumes-root': { type: 'string' },
  bind: { type: 'string' },
  port: { type: 'string' },
  output: { type: 'string' },
  env: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

const HELP = `prepare-stack-product — prepara e empacota o Compose de um stack

Uso:
  prepare-stack-product --repo <dir> --environment <qa|prod> --image <ref@sha256:...> \\
    --project <nome> --volumes-root <dir> --output <arquivo> [opções]

Opções:
  --repo <dir>          Repositório do produto com config/compose.yaml e distribution.yaml.
  --environment <env>   Ambiente de destino: qa ou prod.
  --image <ref>         Imagem já construída, fixada por digest.
  --project <nome>      Nome Compose explícito; também é o stack id padrão.
  --id <id>             Stack id no catálogo; padrão: o project.
  --volumes-root <dir>  Raiz volumes/ do destino, absoluta e normalizada.
  --bind <endereço>     Bind de host explícito da publicação.
  --port <porta>        Porta de host explícita da publicação.
  --output <arquivo>    Tar de saída (ustar, sem compressão).
  --env <ref>           Referência de ambiente relativa ao artefato.
  --help                Mostra esta ajuda.

O Compose preparado é gravado apenas no temporário do comando, usado como
entrada do bundle e descartado ao final. O serviço é o único declarado em
config/compose.yaml. O mesmo conteúdo de entrada gera o mesmo digest; nada é
construído, publicado ou enviado.
`;

function required(value: string | undefined, name: string): string {
  if (value === undefined || value === '') {
    throw new PrepareStackProductError(`${name} é obrigatório`);
  }
  return value;
}

function environment(value: string | undefined): StackProductRecipeEnvironment {
  if (value === undefined) {
    throw new PrepareStackProductError('--environment é obrigatório (qa ou prod)');
  }
  if (!STACK_PRODUCT_RECIPE_ENVIRONMENTS.includes(value as StackProductRecipeEnvironment)) {
    throw new PrepareStackProductError(
      `--environment inválido: ${value}; use ${STACK_PRODUCT_RECIPE_ENVIRONMENTS.join(' ou ')}`,
    );
  }
  return value as StackProductRecipeEnvironment;
}

function port(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new PrepareStackProductError(`--port deve ser inteiro: ${value}`);
  }
  return parsed;
}

function regularDirectory(path: string, label: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw new PrepareStackProductError(`${label} não encontrado: ${path}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new PrepareStackProductError(`${label} precisa ser diretório regular: ${path}`);
  }
}

function readRepoCompose(repoRoot: string): string {
  regularDirectory(repoRoot, 'repositório');
  const composePath = join(repoRoot, COMPOSE_PATH);
  let stat;
  try {
    stat = lstatSync(composePath);
  } catch {
    throw new PrepareStackProductError(`${COMPOSE_PATH} não encontrado em ${repoRoot}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new PrepareStackProductError(`${COMPOSE_PATH} precisa ser arquivo regular`);
  }
  return readFileSync(composePath, 'utf8');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deriveService(compose: string): string {
  let root: unknown;
  try {
    root = parseYaml(compose);
  } catch (error) {
    throw new PrepareStackProductError(
      `Compose inválido: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const services = isRecord(root) ? root.services : undefined;
  if (!isRecord(services)) {
    throw new PrepareStackProductError(`${COMPOSE_PATH} deve conter um mapa services`);
  }
  const names = Object.keys(services);
  const [name] = names;
  if (name === undefined || names.length !== 1) {
    throw new PrepareStackProductError(
      `${COMPOSE_PATH} deve conter exatamente um serviço; encontrados: ${
        names.length === 0 ? 'nenhum' : names.join(', ')
      }`,
    );
  }
  return name;
}

/**
 * Prepara o Compose do repositório em temporário do comando, empacota o stack
 * e devolve o resultado com o digest do tar.
 */
export function prepareStackProduct(
  input: PrepareStackProductInput,
): PrepareStackProductResult {
  if (!STACK_PRODUCT_RECIPE_ENVIRONMENTS.includes(input.environment)) {
    throw new PrepareStackProductError(
      `environment inválido: ${input.environment}; use ${STACK_PRODUCT_RECIPE_ENVIRONMENTS.join(
        ' ou ',
      )}`,
    );
  }

  const repoRoot = resolve(input.repo);
  const composeText = readRepoCompose(repoRoot);
  const service = deriveService(composeText);
  const prepared = prepareStackProductCompose({
    compose: composeText,
    service,
    image: input.image,
    project: input.project,
    ...(input.bind === undefined ? {} : { bind: input.bind }),
    ...(input.port === undefined ? {} : { port: input.port }),
    volumesRoot: input.volumesRoot,
  });

  const temporary = mkdtempSync(join(tmpdir(), 'prepare-stack-product-'));
  try {
    const composePath = join(temporary, 'compose.yaml');
    writeFileSync(composePath, prepared.compose, { mode: DEFAULT_FILE_MODE });
    return buildStackProductBundle({
      repo: repoRoot,
      environment: input.environment,
      compose: composePath,
      id: input.id ?? input.project,
      project: input.project,
      ...(input.env === undefined ? {} : { env: input.env }),
      output: input.output,
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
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

  const result = prepareStackProduct({
    repo: required(values.repo, '--repo'),
    environment: environment(values.environment),
    image: required(values.image, '--image'),
    project: required(values.project, '--project'),
    ...(values.id === undefined ? {} : { id: values.id }),
    volumesRoot: required(values['volumes-root'], '--volumes-root'),
    ...(values.bind === undefined ? {} : { bind: values.bind }),
    ...(values.port === undefined ? {} : { port: port(values.port) }),
    output: required(values.output, '--output'),
    ...(values.env === undefined ? {} : { env: values.env }),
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
