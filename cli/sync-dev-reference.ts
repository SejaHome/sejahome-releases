#!/usr/bin/env node
/**
 * Sincroniza a referência DEV (`devReference`) com a última publicação oficial.
 *
 * Modo somente metadado: lê o histórico oficial pelo transporte condicional,
 * projeta a última `candidate-published`/`final-published` e grava apenas
 * `devReference` em `<config>/version.json`. A identidade instalada — versão
 * local CalVer `YYYY.MM.DD+dev`, commit, artefatos e instalação — permanece
 * intacta. Não faz build, restart, deploy nem altera o commit/versão instalada.
 *
 * O lock do destino NÃO é adquirido aqui: `scripts/sync-dev-reference.sh`
 * mantém `flock` em `<config>/.publish.lock` (o mesmo lock do publish-dev)
 * durante toda a execução. O adaptador de lock entregue ao reconciliador é,
 * portanto, um no-op documentado: a exclusão mútua já vale para o processo,
 * inclusive a releitura do histórico que acontece "sob o lock".
 *
 * Entradas não secretas vêm de argv: `--repo` (checkout para identidade) e
 * `--config` (default `/usr/share/sejahome/data/<produto>/config`). A
 * credencial MinIO é JSON e nunca é argumento nem log: vem de
 * `--credential-stdin` (pipe) ou da variável de ambiente do job
 * `SEJAHOME_RELEASES_CREDENTIAL`, exclusivamente. Informar as duas fontes
 * falha fechado.
 *
 * Saída: uma linha JSON curta, sem segredo, com o produto, o status
 * (`updated`, `unchanged`, `skipped` ou `pending`), o motivo quando pendente e
 * a versão/commit oficiais usados. Códigos: 0 aplicado/inalterado/sem oficial;
 * 1 pendência (histórico ou metadado indisponível); 2 uso inválido.
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { credentialJson, parseCredential } from './run-stack-candidate.js';
import {
  createHistoryDevSource,
  fileDevMetadata,
  synchronizeDevReferences,
  type DestinationLock,
  type DevSyncStatus,
} from '../src/dev-reference-sync.js';
import {
  HistoryStore,
  type ConditionalStore,
} from '../src/history.js';
import { readIdentity } from '../src/product.js';
import type { S3ConditionalConfig } from '../src/s3-store.js';
import { S3ConditionalStore } from '../src/s3-store.js';

/** Mesma raiz usada por `scripts/publish-dev.sh`. */
const DATA_ROOT = '/usr/share/sejahome/data';
const CREDENTIAL_ENV = 'SEJAHOME_RELEASES_CREDENTIAL';

const HELP = `sync-dev-reference — sincroniza a referência DEV com a publicação oficial

Uso:
  sync-dev-reference --repo <checkout> [--config <dir>] [--credential-stdin]

Credencial JSON nunca é argumento nem log: use --credential-stdin (pipe) ou a
variável de ambiente do job ${CREDENTIAL_ENV}. Informar as duas falha fechado.
O JSON aceita endpoint, bucket, accessKey, secretKey e region opcional.

Opções:
  --repo <checkout>       Checkout do produto; a identidade vem de AGENTS.md.
  --config <dir>          Diretório config do destino.
                          Padrão: ${DATA_ROOT}/<produto>/config.
  --credential-stdin      Lê a credencial JSON de stdin (fd 0).
  --help                  Mostra esta ajuda.

O lock do destino é responsabilidade do wrapper scripts/sync-dev-reference.sh.
Somente o metadado devReference é gravado; nada é construído, reiniciado ou
publicado. Saída: uma linha JSON curta, sem segredo.
`;

const OPTIONS = {
  repo: { type: 'string' },
  config: { type: 'string' },
  'credential-stdin': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

export class SyncDevReferenceError extends Error {
  override readonly name = 'SyncDevReferenceError';
}

class UsageError extends Error {
  override readonly name = 'UsageError';
}

/** Lock já mantido pelo wrapper por fora desta execução. */
export function externallyHeldDestination(): DestinationLock {
  return {
    acquire: async () => ({ release: () => undefined }),
  };
}

/** Entrada da sincronização, já sem credencial. */
export type SyncDevReferenceInput = {
  /** Checkout usado somente para a identidade do produto. */
  readonly repo: string;
  /** Diretório config do destino; default derivado do produto. */
  readonly config?: string;
  /** Transporte condicional do histórico (S3 em produção, memória em teste). */
  readonly store: ConditionalStore;
};

/**
 * Resumo curto da sincronização. `version`/`commit` descrevem a publicação
 * oficial usada como alvo, mesmo quando o metadado local ficou pendente.
 */
export type SyncDevReferenceReport = {
  readonly product: string;
  readonly status: DevSyncStatus;
  readonly version: string | null;
  readonly commit: string | null;
  readonly reason?: string;
};

/** Resolve o diretório config e o arquivo de metadado do destino. */
export function resolveConfigDir(product: string, config?: string): string {
  return resolve(config ?? join(DATA_ROOT, product, 'config'));
}

/**
 * Executa uma única tentativa de reconciliação para o destino local. Não
 * adquire lock (o wrapper mantém o `flock` do publish-dev) e não lança por
 * indisponibilidade: erro de leitura do histórico vira `pending` com motivo,
 * sem tocar `version.json`.
 */
export async function syncDevReference(
  input: SyncDevReferenceInput,
): Promise<SyncDevReferenceReport> {
  const repo = resolve(input.repo);
  let product: string;
  try {
    product = readIdentity(repo).repository;
  } catch (error) {
    throw new SyncDevReferenceError(
      `identidade inválida em ${repo}: ${messageOf(error)}`,
    );
  }
  const configDir = resolveConfigDir(product, input.config);
  const versionFile = join(configDir, 'version.json');
  const history = new HistoryStore(input.store, product);

  try {
    const report = await synchronizeDevReferences({
      product,
      history: createHistoryDevSource(history),
      workers: [{
        id: product,
        lock: externallyHeldDestination(),
        metadata: fileDevMetadata(versionFile),
      }],
    });
    const outcome = report.outcomes[0];
    return {
      product,
      status: outcome?.status ?? 'pending',
      version: report.target?.version ?? null,
      commit: report.target?.commit ?? null,
      ...(outcome?.reason === undefined ? {} : { reason: outcome.reason }),
    };
  } catch (error) {
    // Falha de transporte, integridade do histórico ou lock externo: nada foi
    // gravado e a próxima chamada (ou a recuperação posterior) reconcilia.
    return {
      product,
      status: 'pending',
      version: null,
      commit: null,
      reason: error instanceof SyncDevReferenceError ? 'identity' : 'history-unavailable',
    };
  }
}

function required(value: string | undefined, name: string): string {
  if (value === undefined || value === '') {
    throw new SyncDevReferenceError(`${name} é obrigatório`);
  }
  return value;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function short(report: SyncDevReferenceReport): string {
  return JSON.stringify({
    product: report.product,
    status: report.status,
    version: report.version,
    commit: report.commit,
    ...(report.reason === undefined ? {} : { reason: report.reason }),
  });
}

/** Dependências substituíveis em teste; produção constrói o S3 da credencial. */
export type MainDeps = {
  readonly store?: ConditionalStore;
  readonly write?: (text: string) => void;
  readonly environment?: Readonly<Record<string, string | undefined>>;
};

export async function main(argv: readonly string[], deps: MainDeps = {}): Promise<number> {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    (deps.write ?? ((text: string) => { process.stdout.write(text); }))(HELP);
    return 0;
  }
  const write = deps.write ?? ((text: string) => { process.stdout.write(text); });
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
  if (!existsSync(join(repo, 'AGENTS.md'))) {
    throw new UsageError(`AGENTS.md ausente no checkout: ${repo}`);
  }
  if (values.config !== undefined && !values.config.startsWith('/')) {
    throw new UsageError(`--config deve ser caminho absoluto: ${values.config}`);
  }

  let store = deps.store;
  if (store === undefined) {
    let credential: S3ConditionalConfig;
    try {
      credential = parseCredential(
        credentialJson({
          stdin: values['credential-stdin'] === true,
          environment: deps.environment ?? process.env,
        }),
      );
    } catch (error) {
      throw new UsageError(messageOf(error));
    }
    store = new S3ConditionalStore(credential);
  }

  const report = await syncDevReference({
    repo,
    ...(values.config === undefined ? {} : { config: values.config }),
    store,
  });
  write(`${short(report)}\n`);
  return report.status === 'pending' ? 1 : 0;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isMainModule()) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError || error instanceof SyncDevReferenceError) {
      process.stderr.write(`erro de uso: ${messageOf(error)}\n`);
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
