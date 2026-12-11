#!/usr/bin/env node
/**
 * Planeja o release standard a partir do histórico verificado.
 *
 * Liga apenas helpers de leitura já existentes: `planFromHistory` resolve a
 * versão/candidate para `qa` ou `main` sobre a cadeia verificada, e
 * `resolveRuntimeBasis` deriva `basedOn`/imagem do candidate existente e do
 * manifesto RC (replay) ou de exceções explícitas (`--based-on`/`--image`).
 * Nada aqui grava, publica, promove, constrói imagem ou aplica destino.
 *
 * A credencial do transporte condicional nunca é argumento nem log: vem de
 * `--credential-stdin` (pipe) ou da variável de ambiente do job
 * `SEJAHOME_RELEASES_CREDENTIAL`, exclusivamente, e é interpretada pelo
 * `parseCredential` já usado pelo candidato QA.
 *
 * A saída é um JSON sem segredo com a decisão (`resolution` e `runtimeBasis`),
 * preservando o commit auditado e o `sourceCommit` efetivamente resolvido. Em
 * MAIN automática, um merge cujo SHA difere do `sourceCommit` do candidate é
 * resolvido por ancestralidade e igualdade de árvore no Git local; o head nunca
 * é selecionado e a ausência de prova falha fechada.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { parse as parseYaml } from 'yaml';

import {
  credentialJson,
  gitHead,
  parseCredential,
} from './run-stack-candidate.js';
import { s3ConditionalStore, validateFlowProduct } from './release-platform.js';
import {
  HistoryStore,
  digestOf,
  type ConditionalStore,
  type HistoryRecord,
} from '../src/history.js';
import {
  MainSourceSelectionError,
  selectMainSourceCommit,
} from '../src/main-source-selection.js';
import { readIdentity } from '../src/product.js';
import { rcManifestKey } from '../src/rc-manifest.js';
import {
  resolveRuntimeBasis,
  type RuntimeBasis,
} from '../src/runtime-basis.js';
import {
  StandardResolutionError,
  resolveStandard,
  type StandardRef,
  type StandardResolution,
} from '../src/standard-resolution.js';

const CREDENTIAL_ENV = 'SEJAHOME_RELEASES_CREDENTIAL';

const HELP = `plan-standard-release — planeja versão/candidate e base de runtime (QA/MAIN)

Uso:
  plan-standard-release --repo <dir> --ref <qa|main> [opções]

Entradas não secretas vêm apenas de argumentos. O commit de origem é --commit;
quando omitido, é derivado do git HEAD do checkout. A data é --date em UTC
(YYYY-MM-DD); quando omitida, usa o dia UTC atual.

Credencial JSON nunca é argumento nem log: use --credential-stdin (pipe) ou a
variável de ambiente do job ${CREDENTIAL_ENV}. Informar as duas fontes falha
fechado. O JSON aceita endpoint, bucket, accessKey, secretKey e region
opcional; nenhum valor é impresso.

Opções:
  --repo <dir>             Checkout do produto (distribution.yaml e AGENTS.md).
  --ref <qa|main>          Fase standard a planejar.
  --commit <sha40>         Commit de origem; padrão: git HEAD do checkout.
  --date <YYYY-MM-DD>      Data UTC de referência; padrão: hoje em UTC.
  --version <versão>       Override estrito de versão (QA) / do candidate (MAIN).
  --candidate-digest <d>   Só em MAIN: desempata candidates do mesmo commit.
  --based-on <versão>      Exceção explícita da base (candidate novo em QA).
  --image <ref@sha256:...> Exceção explícita da imagem (candidate novo em QA).
  --credential-stdin       Lê a credencial JSON de stdin (fd 0).
  --help                   Mostra esta ajuda.

Não grava, não publica, não promove e não aplica. Em replay de candidate
existente, base e imagem vêm do histórico e do manifesto RC lido pela chave
\`manifests/<produto>/<versão>/release.yaml\`; --based-on/--image são recusados.
Em MAIN automática (sem --candidate-digest), commit diferente do sourceCommit
do candidate exige ancestralidade e igualdade de árvore no Git local; o head do
histórico nunca é escolhido implicitamente.
`;

const OPTIONS = {
  repo: { type: 'string' },
  ref: { type: 'string' },
  commit: { type: 'string' },
  date: { type: 'string' },
  version: { type: 'string' },
  'candidate-digest': { type: 'string' },
  'based-on': { type: 'string' },
  image: { type: 'string' },
  'credential-stdin': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

export class PlanStandardReleaseError extends Error {
  override readonly name = 'PlanStandardReleaseError';
}

class UsageError extends Error {
  override readonly name = 'UsageError';
}

export type PlanStandardReleaseInput = {
  /** Produto do `distribution.yaml`; também é o dono do histórico. */
  readonly product: string;
  readonly ref: StandardRef;
  /** Checkout local; na MAIN automática prova ancestralidade e árvore. */
  readonly repo: string;
  /** Commit completo de origem, 40 hex minúsculos. */
  readonly commit: string;
  /** `YYYY-MM-DD` UTC ou `Date` normalizada em UTC. */
  readonly date: string | Date;
  /** Override estrito: versão na QA; versão do candidate na MAIN. */
  readonly version?: string;
  /** Só na MAIN: desempata candidates do mesmo commit. */
  readonly candidateDigest?: string;
  /** Exceção explícita de `basedOn` para candidate novo. */
  readonly basedOn?: string;
  /** Exceção explícita de imagem imutável para candidate novo. */
  readonly image?: string;
};

export type PlanStandardReleaseDeps = {
  /** Transporte condicional do histórico e dos manifestos RC. */
  readonly transport: ConditionalStore;
};

export type PlanStandardReleaseResult = {
  readonly resolution: StandardResolution;
  readonly runtimeBasis: RuntimeBasis;
  /** SHA auditado recebido na entrada (pode ser o commit de merge). */
  readonly auditedCommit: string;
  /** Commit de origem do candidate efetivamente resolvido. */
  readonly sourceCommit: string;
};

function required(value: string | undefined, name: string): string {
  if (value === undefined || value === '') {
    throw new PlanStandardReleaseError(`${name} é obrigatório`);
  }
  return value;
}

function standardRef(value: string): StandardRef {
  if (value !== 'qa' && value !== 'main') {
    throw new PlanStandardReleaseError(`--ref inválido: ${value}; use qa ou main`);
  }
  return value;
}

/**
 * Lê o manifesto RC já publicado pela chave canônica do produto/versão. O
 * replay não inventa base nem imagem: sem o objeto, a decisão falha fechada.
 */
async function readRcManifest(
  transport: ConditionalStore,
  product: string,
  version: string,
): Promise<unknown> {
  const key = rcManifestKey(product, version);
  let stored;
  try {
    stored = await transport.get(key);
  } catch (error) {
    throw new PlanStandardReleaseError(
      `não foi possível ler o manifesto RC em ${key}: ${
        error instanceof Error ? error.message : 'falha de transporte'
      }`,
    );
  }
  if (stored === null) {
    throw new PlanStandardReleaseError(
      `manifesto RC ausente em ${key}; replay exige o manifesto já publicado`,
    );
  }
  try {
    return parseYaml(stored.data.toString('utf8')) as unknown;
  } catch (error) {
    throw new PlanStandardReleaseError(
      `manifesto RC inválido em ${key}: ${
        error instanceof Error ? error.message : 'YAML inválido'
      }`,
    );
  }
}

/**
 * Resolve a decisão standard e a base de runtime sem efeitos externos.
 * A cadeia é verificada uma única vez e materializada no formato exigido por
 * `resolveStandard`/`resolveRuntimeBasis`; na MAIN automática o helper de
 * seleção usa esses mesmos registros já verificados.
 */
export async function planStandardRelease(
  input: PlanStandardReleaseInput,
  deps: PlanStandardReleaseDeps,
): Promise<PlanStandardReleaseResult> {
  const store = new HistoryStore(deps.transport, input.product);
  const events = await store.verify();
  const records: HistoryRecord[] = events.map((event) => ({
    digest: digestOf(event),
    event,
  }));

  // MAIN automática: sem digest explícito, o merge pode ter SHA distinto do
  // sourceCommit. A escolha continua sobre a cadeia verificada e nunca usa o
  // head; qualquer dúvida falha fechada antes da resolução.
  let resolutionCommit = input.commit;
  if (input.ref === 'main' && input.candidateDigest === undefined) {
    try {
      const selection = selectMainSourceCommit({
        repo: input.repo,
        commit: input.commit,
        records,
      });
      resolutionCommit = selection.sourceCommit;
    } catch (error) {
      if (error instanceof MainSourceSelectionError) {
        throw new PlanStandardReleaseError(error.message);
      }
      throw error;
    }
  }

  const overrides = {
    ...(input.version === undefined ? {} : { version: input.version }),
    ...(input.candidateDigest === undefined
      ? {}
      : { candidateDigest: input.candidateDigest }),
  };

  let resolution: StandardResolution;
  try {
    resolution = resolveStandard({
      product: input.product,
      ref: input.ref,
      commit: resolutionCommit,
      date: input.date,
      records,
      ...(Object.keys(overrides).length === 0 ? {} : { overrides }),
    });
  } catch (error) {
    if (
      input.ref === 'main'
      && error instanceof StandardResolutionError
      && /nenhum candidate/.test(error.message)
    ) {
      throw new PlanStandardReleaseError(
        `${error.message}; em MAIN o head não é selecionado e commit distinto `
          + 'do sourceCommit do candidate exige ancestralidade e árvore idêntica',
      );
    }
    throw error;
  }

  const hasCandidate = resolution.candidateDigest !== null;
  if (hasCandidate && (input.basedOn !== undefined || input.image !== undefined)) {
    throw new PlanStandardReleaseError(
      'candidate existente: --based-on/--image não se aplicam; '
        + 'a base e a imagem vêm do histórico e do manifesto RC',
    );
  }

  const rcManifest = hasCandidate
    ? await readRcManifest(deps.transport, input.product, resolution.version)
    : undefined;

  const runtimeBasis = resolveRuntimeBasis({
    product: input.product,
    version: resolution.version,
    sourceCommit: resolution.sourceCommit,
    records,
    ...(resolution.candidateDigest === null
      ? {}
      : { candidateDigest: resolution.candidateDigest }),
    ...(rcManifest === undefined ? {} : { rcManifest }),
    ...(hasCandidate || (input.basedOn === undefined && input.image === undefined)
      ? {}
      : {
          overrides: {
            ...(input.basedOn === undefined ? {} : { basedOn: input.basedOn }),
            ...(input.image === undefined ? {} : { image: input.image }),
          },
        }),
  });

  return {
    resolution,
    runtimeBasis,
    auditedCommit: input.commit,
    sourceCommit: resolution.sourceCommit,
  };
}

/** Ambiente do processo, isolado para o teste poder controlar as fontes. */
function environment(): Readonly<Record<string, string | undefined>> {
  return process.env;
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
  const ref = standardRef(required(values.ref, '--ref'));
  const commit = values.commit === undefined ? gitHead(repo) : values.commit;
  const product = readIdentity(repo).repository;
  validateFlowProduct(repo, product);

  const credential = parseCredential(
    credentialJson({
      stdin: values['credential-stdin'] === true,
      environment: environment(),
    }),
  );
  const transport = s3ConditionalStore(credential);

  const result = await planStandardRelease(
    {
      product,
      ref,
      repo,
      commit,
      date: values.date ?? new Date(),
      ...(values.version === undefined ? {} : { version: values.version }),
      ...(values['candidate-digest'] === undefined
        ? {}
        : { candidateDigest: values['candidate-digest'] }),
      ...(values['based-on'] === undefined ? {} : { basedOn: values['based-on'] }),
      ...(values.image === undefined ? {} : { image: values.image }),
    },
    { transport },
  );

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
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
