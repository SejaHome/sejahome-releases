#!/usr/bin/env node
/**
 * Prepara o bundle e registra o candidate QA de um stack.
 *
 * Liga peças já existentes sem reimplementá-las: `prepareAndRecordStackCandidate`
 * renderiza o Compose, empacota o bundle, entrega o tar ao armazenamento,
 * verifica bundle e imagem publicados e registra o candidate no histórico.
 * Este arquivo apenas compõe a entrada a partir dos argumentos, constrói o
 * transporte condicional, a `CandidateBundleStore`, o verificador OCI por
 * digest e os adaptadores oficiais do fluxo.
 *
 * Entradas não secretas chegam por argv: destino (somente `qa`), versão e
 * commit (derivado do `git HEAD` do checkout quando omitido). A credencial
 * nunca é argumento nem log: vem de `--credential-stdin` (pipe) ou da variável
 * de ambiente do job `SEJAHOME_RELEASES_CREDENTIAL`, exclusivamente. O
 * transporte em si não abre conexão antes da primeira operação.
 *
 * A referência de imagem já existe e é fixada por digest; nada é construído,
 * promovido, aplicado ou publicado em outro ambiente. Workflow, aprovação e
 * manifesto de versão ficam fora desta fatia.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { createOfficialFlowAdapters } from './official-flow-adapters.js';
import {
  prepareAndRecordStackCandidate,
  type PrepareAndRecordStackCandidateResult,
} from './prepare-and-record-stack-candidate.js';
import {
  s3ConditionalStore,
  validateFlowProduct,
  type FlowAdapters,
} from './release-platform.js';
import {
  CandidateBundleStore,
  bundleKey,
  type BundleReference,
} from '../src/bundle-store.js';
import type { PlanArtifact } from '../src/flow-callers.js';
import type { ConditionalStore } from '../src/history.js';
import { readIdentity } from '../src/product.js';
import { RcManifestStore } from '../src/rc-manifest.js';
import {
  parseRegistryImageReference,
  verifyRegistryImage,
  type VerifiedRegistryImage,
} from '../src/registry-image.js';
import type { S3ConditionalConfig } from '../src/s3-store.js';
import type { StackCandidateInput } from '../src/stack-candidate-plan.js';
import { buildStackRcPayload } from '../src/stack-rc-payload.js';
import type { StackProductRecipeEnvironment } from '../src/stack-product-recipe.js';
import { formatVersion, parseVersion } from '../src/version.js';

/** Ambiente aceito nesta fatia: o destino QA é o único registrado aqui. */
const QA: StackProductRecipeEnvironment = 'qa';
const CREDENTIAL_ENV = 'SEJAHOME_RELEASES_CREDENTIAL';
const COMMIT = /^[0-9a-f]{40}$/;
const IMAGE_KIND = 'oci';
const BUNDLE_KIND = 'package';

const HELP = `run-stack-candidate — prepara o bundle e registra o candidate de stack (QA)

Uso:
  run-stack-candidate --repo <dir> --environment qa --version <YYYY.MM.DD-rcNN> \\
    --based-on <versão> --project <nome> --volumes-root <dir> --output-dir <dir> \\
    --image <ref@sha256:...> --registry <url> [opções]

Entradas não secretas vêm apenas de argumentos. O commit de origem é --commit;
quando omitido, é derivado do git HEAD do checkout. O instante do manifesto RC
vem da data do commit efetivamente usado, normalizada para UTC em segundos. A
imagem já publicada é referenciada por digest e não é construída aqui.

Credencial JSON nunca é argumento nem log: use --credential-stdin (pipe) ou a
variável de ambiente do job ${CREDENTIAL_ENV}. Informar as duas fontes falha
fechado. O JSON aceita endpoint, bucket, accessKey, secretKey e region
opcional; nenhum valor é impresso.

Opções:
  --repo <dir>            Checkout do produto (distribution.yaml, AGENTS.md, config/compose.yaml).
  --environment qa        Destino; esta fatia aceita apenas qa.
  --version <versão>      Versão candidate estrita YYYY.MM.DD-rcNN.
  --based-on <versão>     Versão final homologada que esta RC complementa.
  --commit <sha40>        Commit de origem; padrão: git HEAD do checkout.
  --project <nome>        Nome Compose explícito.
  --id <id>               Stack id no catálogo; padrão: o project.
  --volumes-root <dir>    Raiz volumes/ do destino, absoluta e normalizada.
  --bind <endereço>       Bind de host explícito da publicação.
  --port <porta>          Porta de host explícita da publicação.
  --env <ref>             Referência de ambiente relativa ao artefato.
  --output-dir <dir>      Diretório do tar preparado e da prova local.
  --bundle-name <nome>    Nome do tar; padrão: <stack id>.tar.
  --image <ref>           Imagem já publicada, fixada por sha256:<64 hex>.
  --registry <url>        Endpoint autorizado para verificar o digest da imagem.
  --credential-stdin      Lê a credencial JSON de stdin (fd 0).
  --help                  Mostra esta ajuda.

Não promove, não aplica, não constrói imagem e não lê workflow, aprovação ou
ambiente do checkout. Falha fechada antes de qualquer registro.
`;

const OPTIONS = {
  repo: { type: 'string' },
  environment: { type: 'string' },
  version: { type: 'string' },
  'based-on': { type: 'string' },
  commit: { type: 'string' },
  project: { type: 'string' },
  id: { type: 'string' },
  'volumes-root': { type: 'string' },
  bind: { type: 'string' },
  port: { type: 'string' },
  env: { type: 'string' },
  'output-dir': { type: 'string' },
  'bundle-name': { type: 'string' },
  image: { type: 'string' },
  registry: { type: 'string' },
  'credential-stdin': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

export class RunStackCandidateError extends Error {
  override readonly name = 'RunStackCandidateError';
}

class UsageError extends Error {
  override readonly name = 'UsageError';
}

function required(value: string | undefined, name: string): string {
  if (value === undefined || value === '') {
    throw new RunStackCandidateError(`${name} é obrigatório`);
  }
  return value;
}

function environment(value: string): StackProductRecipeEnvironment {
  if (value !== QA) {
    throw new RunStackCandidateError(
      `--environment inválido: ${value}; esta CLI registra candidate apenas em ${QA}`,
    );
  }
  return QA;
}

function candidateVersion(value: string): string {
  try {
    const parsed = parseVersion(value);
    if (parsed.rc === null || formatVersion(parsed, 'strict') !== value) {
      throw new RunStackCandidateError(
        `--version deve ser candidate no formato estrito YYYY.MM.DD-rcNN: ${value}`,
      );
    }
  } catch (error) {
    if (error instanceof RunStackCandidateError) throw error;
    throw new RunStackCandidateError(
      `--version inválida: ${value}; use YYYY.MM.DD-rcNN (${
        error instanceof Error ? error.message : 'formato estrito'
      })`,
    );
  }
  return value;
}

function checkedCommit(value: string): string {
  if (!COMMIT.test(value)) {
    throw new RunStackCandidateError(
      `commit deve ser SHA completo de 40 hex minúsculos: ${value}`,
    );
  }
  return value;
}

/**
 * Deriva o commit de origem do `git HEAD` do checkout. A saída do git nunca
 * é repassada como credencial; só o SHA validado continua.
 */
export function gitHead(repo: string): string {
  let output: string;
  try {
    output = execFileSync('git', ['-C', repo, 'rev-parse', '--verify', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    throw new RunStackCandidateError(
      `não foi possível derivar o git HEAD de ${repo}; informe --commit`,
    );
  }
  return checkedCommit(output);
}

/**
 * Instante do commit efetivamente usado, em UTC e com precisão de segundos.
 * Lê a data do committer pelo SHA validado; o relógio da máquina não entra.
 */
export function gitCommitTimestamp(repo: string, commit: string): string {
  const sha = checkedCommit(commit);
  let output: string;
  try {
    output = execFileSync('git', ['-C', repo, 'show', '-s', '--format=%ct', sha], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    throw new RunStackCandidateError(
      `não foi possível ler o instante do commit ${sha} em ${repo}`,
    );
  }
  if (!/^\d+$/.test(output)) {
    throw new RunStackCandidateError(`instante do commit ${sha} não é epoch: ${output}`);
  }
  const milliseconds = Number(output) * 1000;
  if (!Number.isSafeInteger(milliseconds)) {
    throw new RunStackCandidateError(`instante do commit ${sha} fora do intervalo: ${output}`);
  }
  return new Date(milliseconds).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function registryHost(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new RunStackCandidateError(`--registry inválido: ${endpoint}`);
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.host) {
    throw new RunStackCandidateError(
      `--registry deve ser URL http(s) com host: ${endpoint}`,
    );
  }
  return url.host;
}

function checkedImage(image: string, registry: string): string {
  try {
    parseRegistryImageReference(image, registry);
  } catch (error) {
    throw new RunStackCandidateError(
      `--image deve ser referência imutável registry/repo@sha256:<64 hex>: ${
        error instanceof Error ? error.message : image
      }`,
    );
  }
  return image;
}

function port(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new RunStackCandidateError(`--port deve ser inteiro entre 1 e 65535: ${value}`);
  }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CREDENTIAL_KEYS = ['endpoint', 'bucket', 'accessKey', 'secretKey', 'region'] as const;

function textField(raw: Record<string, unknown>, name: string): string | undefined {
  const value = raw[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value === '') {
    throw new RunStackCandidateError(`credencial JSON: ${name} deve ser texto não vazio`);
  }
  return value;
}

/**
 * Interpreta a credencial JSON do transporte condicional. Campos desconhecidos
 * são recusados e nenhum valor aparece em mensagem de erro.
 */
export function parseCredential(text: string): S3ConditionalConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new RunStackCandidateError('credencial JSON inválida');
  }
  if (!isRecord(raw)) {
    throw new RunStackCandidateError('credencial JSON deve ser um objeto');
  }
  const unknown = Object.keys(raw).filter(
    (key) => !(CREDENTIAL_KEYS as readonly string[]).includes(key),
  );
  if (unknown.length > 0) {
    throw new RunStackCandidateError(
      `credencial JSON com campo não reconhecido: ${unknown.join(', ')}`,
    );
  }
  const endpoint = textField(raw, 'endpoint');
  const bucket = textField(raw, 'bucket');
  const accessKey = textField(raw, 'accessKey');
  const secretKey = textField(raw, 'secretKey');
  if (endpoint === undefined || bucket === undefined
    || accessKey === undefined || secretKey === undefined) {
    throw new RunStackCandidateError(
      'credencial JSON exige endpoint, bucket, accessKey e secretKey',
    );
  }
  const region = textField(raw, 'region');
  return {
    endpoint,
    bucket,
    accessKey,
    secretKey,
    ...(region === undefined ? {} : { region }),
  };
}

/**
 * Escolhe a única fonte da credencial. `stdin` exige o pipe; a variável é a
 * do job. As duas ao mesmo tempo são ambíguas e falham fechado.
 */
export function credentialJson(
  input: {
    readonly stdin: boolean;
    readonly environment: Readonly<Record<string, string | undefined>>;
  },
  readStdin: () => string = () => readFileSync(0, 'utf8'),
): string {
  const fromEnv = input.environment[CREDENTIAL_ENV];
  const hasEnv = fromEnv !== undefined && fromEnv !== '';
  if (input.stdin && hasEnv) {
    throw new RunStackCandidateError(
      `fonte de credencial ambígua: use --credential-stdin ou ${CREDENTIAL_ENV}, não ambos`,
    );
  }
  if (!input.stdin && !hasEnv) {
    throw new RunStackCandidateError(
      `credencial ausente: use --credential-stdin ou ${CREDENTIAL_ENV}`,
    );
  }
  const text = input.stdin ? readStdin() : (fromEnv as string);
  if (text.trim() === '') {
    throw new RunStackCandidateError('credencial JSON vazia');
  }
  return text;
}

/** Entrada já validada e pronta para o encadeamento de preparo e registro. */
export type RunStackCandidateInput = {
  readonly repo: string;
  /** Produto do `distribution.yaml`; também é o dono do histórico. */
  readonly product: string;
  /** Destino; somente `qa` nesta fatia. */
  readonly environment: string;
  /** Versão candidate estrita `YYYY.MM.DD-rcNN`. */
  readonly version: string;
  /** Versão final homologada que esta RC complementa. */
  readonly basedOn: string;
  /** Commit completo de origem. */
  readonly commit: string;
  /** Instante UTC do commit usado, normalizado em segundos (`...Z`). */
  readonly timestamp: string;
  readonly project: string;
  readonly id?: string;
  readonly volumesRoot: string;
  readonly bind?: string;
  readonly port?: number;
  readonly env?: string;
  readonly outputDir: string;
  readonly bundleName?: string;
  /** Referência imutável já publicada, `registry/repo@sha256:<64 hex>`. */
  readonly image: string;
  /** Endpoint autorizado da Registry usada só para verificar o digest. */
  readonly registry: string;
};

/** Transportes e fatos externos injetados pelo chamador autorizado. */
export type RunStackCandidateDeps = {
  /** Transporte do bundle; no CLI é o S3 condicional da credencial do job. */
  readonly store: ConditionalStore;
  /** Transporte e fatos externos do histórico, já entregues pelo chamador. */
  readonly adapters: FlowAdapters;
  /** Verificador OCI por digest; padrão: Registry do `registry`. */
  readonly verifyImage?: (reference: string) => Promise<VerifiedRegistryImage>;
  /** URI pública do objeto armazenado; no CLI: `minio://<bucket>/<chave>`. */
  readonly bundleUri: (reference: BundleReference) => string;
  write?(text: string): void;
};

export type RunStackCandidateResult = {
  readonly product: string;
  readonly version: string;
  readonly commit: string;
  readonly image: string;
  readonly bundle: {
    readonly uri: string;
    readonly key: string;
    readonly digest: string;
    readonly size: number;
    readonly name: string;
    readonly kind: string;
  };
  /** Entrada exata entregue ao registro, sem credencial. */
  readonly candidate: StackCandidateInput;
};

/**
 * Confere a entrada, prepara e armazena o bundle e registra o candidate.
 * A verificação publicada mapeia `oci` para o verificador da Registry e
 * `package` para a releitura do bundle no transporte; qualquer outro tipo
 * falha fechado.
 */
export async function runStackCandidate(
  input: RunStackCandidateInput,
  deps: RunStackCandidateDeps,
): Promise<RunStackCandidateResult> {
  const target = environment(input.environment);
  const version = candidateVersion(required(input.version, 'version'));
  const basedOn = required(input.basedOn, 'basedOn');
  const commit = checkedCommit(required(input.commit, 'commit'));
  const timestamp = required(input.timestamp, 'timestamp');
  const repo = resolve(required(input.repo, 'repo'));
  const product = required(input.product, 'product');
  const project = required(input.project, 'project');
  const volumesRoot = resolve(required(input.volumesRoot, 'volumesRoot'));
  const outputDir = resolve(required(input.outputDir, 'outputDir'));
  const image = checkedImage(required(input.image, 'image'), registryHost(required(input.registry, 'registry')));
  const registry = input.registry;

  validateFlowProduct(repo, product);

  const write = deps.write ?? ((text: string) => { process.stdout.write(text); });
  const verifyImage = deps.verifyImage
    ?? ((reference: string) => verifyRegistryImage({ endpoint: registry }, reference));
  const bundles = new CandidateBundleStore(deps.store, product);
  const rcManifests = new RcManifestStore(deps.store);

  mkdirSync(outputDir, { recursive: true, mode: 0o700 });

  const verifyPublished = async (artifact: PlanArtifact): Promise<void> => {
    if (artifact.kind === IMAGE_KIND) {
      const verified = await verifyImage(`${artifact.name}@${artifact.digest}`);
      if (verified.digest !== artifact.digest) {
        throw new RunStackCandidateError(
          `imagem verificada com digest divergente: ${verified.digest} != ${artifact.digest}`,
        );
      }
      return;
    }
    if (artifact.kind === BUNDLE_KIND) {
      await bundles.verify(artifact.digest);
      return;
    }
    throw new RunStackCandidateError(
      `artefato ${artifact.name} tem tipo não verificável nesta fatia: ${artifact.kind}`,
    );
  };

  const result: PrepareAndRecordStackCandidateResult = await prepareAndRecordStackCandidate(
    {
      repo,
      product,
      version,
      sourceCommit: commit,
      environment: target,
      project,
      ...(input.id === undefined ? {} : { id: input.id }),
      volumesRoot,
      ...(input.bind === undefined ? {} : { bind: input.bind }),
      ...(input.port === undefined ? {} : { port: input.port }),
      ...(input.env === undefined ? {} : { env: input.env }),
      outputDir,
      ...(input.bundleName === undefined ? {} : { bundleName: input.bundleName }),
    },
    {
      repoDir: repo,
      adapters: deps.adapters,
      verifyPublished,
      beforeRecord: async (candidate) => {
        await rcManifests.store(
          buildStackRcPayload(candidate, { basedOn, timestamp }),
        );
      },
      callbacks: {
        resolveImage: () => image,
        storeBundle: async (bundle) => {
          const data = readFileSync(bundle.path);
          const stored = await bundles.store(data, bundle.digest);
          return {
            uri: deps.bundleUri(stored.reference),
            name: bundle.file,
            kind: BUNDLE_KIND,
          };
        },
      },
    },
  );

  write(
    `candidate registrado: ${result.input.product} ${result.input.version} `
      + `commit ${result.input.sourceCommit}\n`,
  );
  write(`imagem: ${result.image} ${result.input.image.digest}\n`);
  write(`bundle: ${result.bundle.uri} ${result.bundle.digest} ${result.bundle.size}\n`);

  return {
    product: result.input.product,
    version: result.input.version,
    commit: result.input.sourceCommit,
    image: result.image,
    bundle: {
      uri: result.bundle.uri,
      key: bundleKey(result.input.product, result.bundle.digest),
      digest: result.bundle.digest,
      size: result.bundle.size,
      name: result.bundle.name,
      kind: result.bundle.kind,
    },
    candidate: result.input,
  };
}

export async function main(argv: readonly string[]): Promise<number> {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: OPTIONS,
      allowPositionals: false,
      strict: true,
    }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : 'argumentos inválidos');
  }

  const repo = resolve(required(values.repo, '--repo'));
  const target = environment(required(values.environment, '--environment'));
  const version = candidateVersion(required(values.version, '--version'));
  const basedOn = required(values['based-on'], '--based-on');
  const commit = values.commit === undefined ? gitHead(repo) : checkedCommit(values.commit);
  const timestamp = gitCommitTimestamp(repo, commit);
  const project = required(values.project, '--project');
  const volumesRoot = required(values['volumes-root'], '--volumes-root');
  const outputDir = resolve(required(values['output-dir'], '--output-dir'));
  const image = required(values.image, '--image');
  const registry = required(values.registry, '--registry');
  const host = registryHost(registry);
  checkedImage(image, host);

  const product = readIdentity(repo).repository;

  const credential = parseCredential(
    credentialJson({
      stdin: values['credential-stdin'] === true,
      environment: process.env,
    }),
  );

  const now = () => new Date();
  const adapters = createOfficialFlowAdapters({ store: credential, now });
  await runStackCandidate(
    {
      repo,
      product,
      environment: target,
      version,
      basedOn,
      commit,
      timestamp,
      project,
      ...(values.id === undefined ? {} : { id: values.id }),
      volumesRoot,
      ...(values.bind === undefined ? {} : { bind: values.bind }),
      ...(values.port === undefined ? {} : { port: port(values.port) }),
      ...(values.env === undefined ? {} : { env: values.env }),
      outputDir,
      ...(values['bundle-name'] === undefined ? {} : { bundleName: values['bundle-name'] }),
      image,
      registry,
    },
    {
      store: s3ConditionalStore(credential, now),
      adapters,
      bundleUri: (reference) => `minio://${credential.bucket}/${reference.key}`,
    },
  );
  return 0;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isMainModule()) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`erro de uso: ${error.message}\n`);
      process.exitCode = 2;
    } else if (error instanceof Error) {
      process.stderr.write(`erro: ${error.message}\n`);
      process.exitCode = 1;
    } else {
      process.stderr.write(`erro: ${String(error)}\n`);
      process.exitCode = 1;
    }
  }
}
