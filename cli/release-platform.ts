#!/usr/bin/env node
/**
 * CLI estreita do contrato de release.
 *
 * Lê arquivos e responde. Não executa deploy, Docker, SSH, host, banco ou rede.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { parse as parseYaml } from 'yaml';

import {
  createHistoryDevSource,
  synchronizeDevReferences,
  type DevSyncReport,
  type DevSyncWorker,
} from '../src/dev-reference-sync.js';
import {
  parseCandidatePlan,
  parsePromotionPlan,
  recordCandidate,
  recordPromotion,
  type CandidatePlan,
  type PublishedArtifactVerifier,
  type PromotionPlan,
} from '../src/flow-callers.js';
import { HistoryStore, type ConditionalStore } from '../src/history.js';
import type { PromotionAuthorization } from '../src/promotion.js';
import { loadProductManifest, readIdentity } from '../src/product.js';
import { ReleaseFlow } from '../src/release-flow.js';
import {
  loadFragments,
  buildReleaseNotes,
  writeReleaseNotes,
} from '../src/release-notes.js';
import { loadManifestFile, verifyArtifacts } from '../src/manifest.js';
import { S3ConditionalStore, type S3ConditionalConfig } from '../src/s3-store.js';
import {
  parseStateRecord,
  validateTransition,
} from '../src/state-machine.js';
import { nextVersion } from '../src/version.js';

const GLOBAL_HELP = `release-platform — contrato de release da SejaHome

Uso:
  release-platform <comando> <subcomando> [opções]

Comandos:
  version next            Calcula a próxima RC.
  manifest validate       Valida um manifesto de release.
  product validate        Valida distribution.yaml e a identidade do repositório.
  notes build             Gera notas, changelog, checklist e índice público.
  state validate-transition  Valida transição entre registros de estado.
  artifact verify         Confere o manifesto e digests de um bundle local.
  flow candidate          Verifica o bundle e registra o candidate (QA).
  flow promote            Registra a promoção a partir de autorização externa (MAIN).

Cada subcomando aceita --help. A CLI não executa efeito externo.
`;

const VERSION_HELP = `Uso: release-platform version next [opções]

Calcula a próxima RC no formato legado usado hoje.

Opções:
  --latest <versão>   Última versão conhecida (legado, novo ou final).
  --date <YYYY-MM-DD> Data de referência. Obrigatória.
  --help              Mostra esta ajuda.

Exemplo:
  release-platform version next --latest 2026.11.03 --date 2026-11-25
`;

const MANIFEST_HELP = `Uso: release-platform manifest validate <arquivo> [opções]

Valida estrutura, estado, timestamps UTC, commit, digests e aprovação.

Opções:
  --based-on <arquivo> Manifesto da RC aprovada; obrigatório para state=candidate.
  --help               Mostra esta ajuda.

Exemplo:
  release-platform manifest validate fixtures/release.example.yaml
`;

const PRODUCT_HELP = `Uso: release-platform product validate <distribution.yaml> [--repo <dir>]

Valida o contrato declarativo e a categoria do AGENTS.md local.

Opções:
  --repo <dir>   Raiz do repositório. Padrão: diretório atual.
  --help         Mostra esta ajuda.

Exemplo:
  release-platform product validate distribution.yaml --repo .
`;

const NOTES_HELP = `Uso: release-platform notes build --fragments <dir> --out <dir> [opções]

Gera pt-BR.md, en-US.md, CHANGELOG.internal.md, CHECKLIST.md e index.public.json.

Opções:
  --fragments <dir>   Diretório com fragmentos .yaml. Obrigatório.
  --out <dir>         Diretório de saída. Obrigatório.
  --product <nome>    Produto nas notas. Padrão: sejahome.
  --version <versão>  Versão nas notas. Padrão: unreleased.
  --date <YYYY-MM-DD> Data de geração em UTC. Padrão: agora.
  --help              Mostra esta ajuda.

Exemplo:
  release-platform notes build --fragments fixtures/fragments --out /tmp/release-notes
`;

const STATE_HELP = `Uso: release-platform state validate-transition --from <arquivo> --to <arquivo>

Valida a transição e rejeita salto, regressão e mudança de identidade
(produto, versão, commit ou digest).

Cada arquivo é um registro versionado:
  state: DRAFT
  product: exemplo
  version: 2026.11.04~rc1
  commit: <sha completo de 40 hex>
  artifacts:
    - name: app
      digest: sha256:<64 hex>

Opções:
  --from <arquivo>  Registro de origem. Obrigatório.
  --to <arquivo>    Registro de destino. Obrigatório.
  --help            Mostra esta ajuda.

Exemplo:
  release-platform state validate-transition --from state-a.yaml --to state-b.yaml
`;

const ARTIFACT_HELP = `Uso: release-platform artifact verify --manifest <arquivo> [opções]

Confere o manifesto e, se receber um bundle local, o sha256 dos arquivos
declarados em artifacts[].file. Nunca consulta Registry, Docker ou rede.

Opções:
  --manifest <arquivo>  Manifesto de release. Obrigatório.
  --bundle <dir>        Diretório local com os arquivos dos artefatos.
  --help                Mostra esta ajuda.

Exemplo:
  release-platform artifact verify --manifest fixtures/release.example.yaml --bundle ./bundle
`;

const FLOW_CANDIDATE_HELP = `Uso: release-platform flow candidate --plan <arquivo> [opções]

Lê o plano candidate, confere o produto contra distribution.yaml e AGENTS.md,
verifica os artefatos e registra o candidate no histórico autorizado.

Artefato com file é conferido pelo bundle local. Artefato já publicado sem
verificador autorizado é recusado. A CLI não lê ambiente, credenciais, rede,
workflow nem aprovação do checkout; o transporte precisa ser injetado pelo
chamador autorizado, caso contrário falha fechada.

Depois do commit, se o chamador injetar os destinos DEV, a referência DEV é
reconciliada pelo histórico. Falha nessa etapa é reportada como pendência e
não invalida o candidate já registrado.

Opções:
  --plan <arquivo>   Plano candidate YAML/JSON. Obrigatório.
  --repo <dir>       Checkout do produto. Padrão: diretório atual.
  --bundle <dir>     Bundle local com os arquivos declarados em artifacts[].file.
  --help             Mostra esta ajuda.

Exemplo:
  release-platform flow candidate --plan candidate.yaml --repo . --bundle ./out
`;

const FLOW_PROMOTE_HELP = `Uso: release-platform flow promote --plan <arquivo> [opções]

Lê o plano final e promove o candidate já registrado, conservando os mesmos
artefatos, sem rebuild. A autorização não pertence ao plano nem ao checkout:
precisa vir de fonte externa já verificada, injetada pelo chamador autorizado.
Sem essa fonte, falha fechada.

Depois do commit, se o chamador injetar os destinos DEV, a referência DEV é
reconciliada pelo histórico. Falha nessa etapa é reportada como pendência e
não invalida a promoção já registrada.

Opções:
  --plan <arquivo>   Plano de promoção YAML/JSON. Obrigatório.
  --repo <dir>       Checkout do produto. Padrão: diretório atual.
  --help             Mostra esta ajuda.

Exemplo:
  release-platform flow promote --plan final.yaml --repo .
`;

const OPTIONS = {
  latest: { type: 'string' },
  date: { type: 'string' },
  'based-on': { type: 'string' },
  fragments: { type: 'string' },
  out: { type: 'string' },
  product: { type: 'string' },
  version: { type: 'string' },
  from: { type: 'string' },
  to: { type: 'string' },
  manifest: { type: 'string' },
  repo: { type: 'string' },
  bundle: { type: 'string' },
  plan: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

class UsageError extends Error {
  override readonly name = 'UsageError';
}

function main(argv: readonly string[], adapters: FlowAdapters = REAL_FLOW_ADAPTERS): number | Promise<number> {
  if (argv.length === 0) {
    process.stdout.write(GLOBAL_HELP);
    return 0;
  }
  const first = argv[0];
  if (first === undefined) {
    process.stdout.write(GLOBAL_HELP);
    return 0;
  }
  if (first === '--help' || first === '-h' || first === 'help') {
    process.stdout.write(GLOBAL_HELP);
    return 0;
  }
  const command = first;
  const subcommand = argv[1];
  const rest = argv.slice(2);

  if (command === 'version') {
    if (subcommand !== 'next') return unknownSubcommand(command, subcommand, 'version next');
    if (hasHelp(rest)) {
      process.stdout.write(VERSION_HELP);
      return 0;
    }
    return versionNext(rest);
  }
  if (command === 'manifest') {
    if (subcommand !== 'validate') return unknownSubcommand(command, subcommand, 'manifest validate');
    if (hasHelp(rest)) {
      process.stdout.write(MANIFEST_HELP);
      return 0;
    }
    return manifestValidate(rest);
  }
  if (command === 'product') {
    if (subcommand !== 'validate') return unknownSubcommand(command, subcommand, 'product validate');
    if (hasHelp(rest)) {
      process.stdout.write(PRODUCT_HELP);
      return 0;
    }
    return productValidate(rest);
  }
  if (command === 'notes') {
    if (subcommand !== 'build') return unknownSubcommand(command, subcommand, 'notes build');
    if (hasHelp(rest)) {
      process.stdout.write(NOTES_HELP);
      return 0;
    }
    return notesBuild(rest);
  }
  if (command === 'state') {
    if (subcommand !== 'validate-transition') {
      return unknownSubcommand(command, subcommand, 'state validate-transition');
    }
    if (hasHelp(rest)) {
      process.stdout.write(STATE_HELP);
      return 0;
    }
    return stateValidateTransition(rest);
  }
  if (command === 'artifact') {
    if (subcommand !== 'verify') return unknownSubcommand(command, subcommand, 'artifact verify');
    if (hasHelp(rest)) {
      process.stdout.write(ARTIFACT_HELP);
      return 0;
    }
    return artifactVerify(rest);
  }
  if (command === 'flow') {
    if (subcommand === 'candidate') {
      if (hasHelp(rest)) {
        process.stdout.write(FLOW_CANDIDATE_HELP);
        return 0;
      }
      return runFlowCandidate(rest, adapters).then(() => 0);
    }
    if (subcommand === 'promote') {
      if (hasHelp(rest)) {
        process.stdout.write(FLOW_PROMOTE_HELP);
        return 0;
      }
      return runFlowPromotion(rest, adapters).then(() => 0);
    }
    return unknownSubcommand(command, subcommand, 'flow candidate|flow promote');
  }
  throw new UsageError(`Comando desconhecido: ${command}`);
}

function hasHelp(args: readonly string[]): boolean {
  return args.includes('--help') || args.includes('-h');
}

function unknownSubcommand(command: string, subcommand: string | undefined, expected: string): never {
  const received = subcommand === undefined ? '' : ` ${subcommand}`;
  throw new UsageError(`Comando desconhecido: ${command}${received}; use: ${expected}`);
}

function parse(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    options: OPTIONS,
    allowPositionals: true,
    strict: true,
  });
}

function versionNext(args: readonly string[]): number {
  const { values } = parse(args);
  const date = values.date;
  if (date === undefined) {
    throw new UsageError('version next exige --date <YYYY-MM-DD>');
  }
  const next = nextVersion({ latest: values.latest, date });
  process.stdout.write(`${next}\n`);
  return 0;
}

function manifestValidate(args: readonly string[]): number {
  const { values, positionals } = parse(args);
  const file = positionals[0];
  if (file === undefined) {
    throw new UsageError('manifest validate exige o caminho do manifesto');
  }
  if (positionals.length > 1) {
    throw new UsageError('manifest validate aceita apenas um manifesto');
  }
  const basedOnPath = values['based-on'];
  const approvedRc =
    basedOnPath === undefined ? undefined : (parseYaml(readFileSync(basedOnPath, 'utf8')) as unknown);
  const manifest = loadManifestFile(file, { approvedRc });
  process.stdout.write(
    `manifesto válido: ${manifest.product} ${manifest.version} (${manifest.state})\n`,
  );
  return 0;
}

function productValidate(args: readonly string[]): number {
  const { values, positionals } = parse(args);
  const file = positionals[0];
  if (file === undefined) throw new UsageError('product validate exige o caminho do distribution.yaml');
  if (positionals.length > 1) throw new UsageError('product validate aceita apenas um arquivo');
  const repoDir = values.repo ?? process.cwd();
  const manifest = loadProductManifest(file, { repoDir });
  const identity = readIdentity(repoDir);
  const files = manifest.files?.length ?? 0;
  const images = manifest.images?.length ?? 0;
  process.stdout.write(`produto válido: ${identity.repository} (${identity.category}); files=${files} images=${images}\n`);
  return 0;
}

function notesBuild(args: readonly string[]): number {
  const { values } = parse(args);
  if (values.fragments === undefined) {
    throw new UsageError('notes build exige --fragments <dir>');
  }
  if (values.out === undefined) {
    throw new UsageError('notes build exige --out <dir>');
  }
  const generatedAt =
    values.date === undefined ? undefined : `${values.date}T00:00:00Z`;
  const notes = buildReleaseNotes(loadFragments(values.fragments), {
    product: values.product,
    version: values.version,
    generatedAt,
  });
  const written = writeReleaseNotes(notes, values.out);
  process.stdout.write(`${written.join('\n')}\n`);
  return 0;
}

function stateValidateTransition(args: readonly string[]): number {
  const { values } = parse(args);
  if (values.from === undefined || values.to === undefined) {
    throw new UsageError('state validate-transition exige --from <arquivo> e --to <arquivo>');
  }
  const from = parseStateRecord(
    parseYaml(readFileSync(values.from, 'utf8')) as unknown,
    values.from,
  );
  const to = parseStateRecord(
    parseYaml(readFileSync(values.to, 'utf8')) as unknown,
    values.to,
  );
  validateTransition({ from, to });
  process.stdout.write(`transição válida: ${from.state} -> ${to.state}\n`);
  return 0;
}

function artifactVerify(args: readonly string[]): number {
  const { values } = parse(args);
  if (values.manifest === undefined) {
    throw new UsageError('artifact verify exige --manifest <arquivo>');
  }
  const manifest = loadManifestFile(values.manifest);
  const result = verifyArtifacts(manifest, values.bundle);
  if (values.bundle === undefined) {
    process.stdout.write(
      `manifesto válido; ${manifest.artifacts.length} artefato(s) com digest declarado; bundle não informado\n`,
    );
    return 0;
  }
  for (const item of result.checked) {
    process.stdout.write(`ok ${item.name}: ${item.file} ${item.digest}\n`);
  }
  for (const name of result.skipped) {
    process.stdout.write(`sem file para conferir: ${name}\n`);
  }
  return 0;
}

/** Transporte e fatos externos entregues por um chamador autorizado. */
export type FlowAdapters = {
  /** Abre o transporte condicional do histórico para o produto já validado. */
  openStore(context: FlowContext): ConditionalStore;
  /**
   * Autorização de promoção já verificada pela fonte externa. Ausente ou nula
   * mantém a promoção fechada; a CLI nunca deriva aprovação do plano/checkout.
   */
  authorization?(context: FlowContext): PromotionAuthorization | null;
  /** Verificador autorizado de artefato já publicado; ausente recusa o candidate. */
  verifyPublished?(context: FlowContext): PublishedArtifactVerifier | undefined;
  /**
   * Destinos DEV a reconciliar depois que o candidate/final já foi registrado.
   * O lock e o metadado são os reais do destino, entregues pelo chamador
   * autorizado; a CLI não os cria nem lê ambiente. Ausente não reconcilia.
   * Pendência aqui é reportada e nunca invalida a publicação.
   */
  devReference?(context: FlowContext): readonly DevSyncWorker[] | null;
  now?(): Date;
  write?(text: string): void;
};

export type FlowContext = {
  readonly product: string;
  readonly repoDir: string;
  readonly plan: CandidatePlan | PromotionPlan;
};

export class FlowCliError extends Error {
  override readonly name = 'FlowCliError';
}

const ADAPTER_MISSING =
  'adaptador autorizado ausente: a CLI não lê ambiente, credenciais, rede nem aprovação do checkout';

/** Falha fechada: nenhum adaptador real é presumido nesta revisão. */
export const REAL_FLOW_ADAPTERS: FlowAdapters = {
  openStore: () => {
    throw new FlowCliError(`${ADAPTER_MISSING}; injete o transporte do histórico`);
  },
  authorization: () => null,
};

/**
 * Fonte S3 explícita para o chamador autorizado. A configuração é entregue
 * como argumento; nada é lido de ambiente e nenhuma conexão ocorre aqui.
 */
export function s3ConditionalStore(
  config: S3ConditionalConfig,
  now: () => Date = () => new Date(),
): ConditionalStore {
  return new S3ConditionalStore(config, now);
}

/**
 * Valida o produto declarado no plano contra a receita do checkout. O plano
 * não é autoridade de identidade: distribution.yaml e AGENTS.md prevalecem.
 */
export function validateFlowProduct(repoDir: string, product: string): string {
  const root = resolve(repoDir);
  let identity: ReturnType<typeof readIdentity>;
  try {
    const manifest = loadProductManifest(resolve(root, 'distribution.yaml'), { repoDir: root });
    if ((manifest.mode ?? 'standard') !== 'standard') {
      throw new FlowCliError('modalidade override reservada; use standard');
    }
    identity = readIdentity(root);
  } catch (error) {
    if (error instanceof FlowCliError) throw error;
    throw new FlowCliError(
      `receita inválida em ${root}: ${error instanceof Error ? error.message : 'não foi possível validar'}`,
    );
  }
  if (identity.repository !== product) {
    throw new FlowCliError(
      `plano declara produto ${product}, mas a receita identifica ${identity.repository}`,
    );
  }
  return product;
}

function flowContext(args: readonly string[]): {
  readonly repoDir: string;
  readonly planFile: string;
} {
  const { values } = parse(args);
  if (values.plan === undefined) throw new UsageError('flow exige --plan <arquivo>');
  return { repoDir: resolve(values.repo ?? process.cwd()), planFile: values.plan };
}

function loadPlanFile<T>(file: string, parsePlan: (raw: unknown, label: string) => T): T {
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new FlowCliError(
      `plano ${file}: ${error instanceof Error ? error.message : 'não foi possível ler'}`,
    );
  }
  return parsePlan(parsed, file);
}

/**
 * Ponto único de reconciliação pós-publicação, reutilizável pela reentrada de
 * worker (T07): relê o histórico do mesmo `HistoryStore` e grava apenas a
 * referência DEV divergente. Não faz rede, polling nem runner; a ligação ao
 * registro do worker fica fora deste módulo.
 */
export function reconcileDevReference(
  history: HistoryStore,
  workers: readonly DevSyncWorker[],
): Promise<DevSyncReport> {
  return synchronizeDevReferences({
    product: history.product,
    history: createHistoryDevSource(history),
    workers,
  });
}

/**
 * Reconcilia depois do commit já confirmado. Qualquer falha vira pendência
 * reportada: o registro publicado permanece válido e a próxima chamada
 * (novo evento ou reentrada de worker) repara pelo histórico.
 */
async function reconcileAfterCommit(
  history: HistoryStore,
  context: FlowContext,
  adapters: FlowAdapters,
  write: (text: string) => void,
): Promise<void> {
  const workers = adapters.devReference?.(context);
  if (workers === null || workers === undefined) return;
  try {
    writeDevReferenceReport(await reconcileDevReference(history, workers), write);
  } catch (error) {
    write(`referência DEV pendente: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

function writeDevReferenceReport(report: DevSyncReport, write: (text: string) => void): void {
  if (report.target === null) {
    write('referência DEV: sem publicação oficial\n');
    return;
  }
  const pendingOutcomes = report.outcomes.filter((outcome) => outcome.status === 'pending');
  if (pendingOutcomes.length > 0) {
    const detail = pendingOutcomes
      .map((outcome) => `${outcome.worker}: ${outcome.reason ?? 'pendente'}`
        + `${outcome.detail === undefined ? '' : ` (${outcome.detail})`}`)
      .join('; ');
    write(`referência DEV pendente: ${detail}\n`);
    return;
  }
  const updated = report.outcomes
    .filter((outcome) => outcome.status === 'updated')
    .map((outcome) => outcome.worker);
  const suffix = updated.length === 0 ? 'sem alteração' : `atualizada em ${updated.join(', ')}`;
  write(`referência DEV: ${report.target.version} ${suffix}\n`);
}

/** QA: valida produto/artefatos e registra o candidate no transporte injetado. */
export async function runFlowCandidate(
  args: readonly string[],
  adapters: FlowAdapters = REAL_FLOW_ADAPTERS,
): Promise<void> {
  const { values } = parse(args);
  const { repoDir, planFile } = flowContext(args);
  const plan = loadPlanFile(planFile, parseCandidatePlan);
  const product = validateFlowProduct(repoDir, plan.product);
  const context: FlowContext = { product, repoDir, plan };
  const now = adapters.now ?? (() => new Date());
  const history = new HistoryStore(adapters.openStore(context), product, now);
  const flow = new ReleaseFlow(history, now);
  const verifyPublished = adapters.verifyPublished?.(context);
  const result = await recordCandidate(flow, plan, {
    ...(values.bundle === undefined ? {} : { bundle: resolve(values.bundle) }),
    ...(verifyPublished === undefined ? {} : { verifyPublished }),
  });
  const write = adapters.write ?? ((text: string) => { process.stdout.write(text); });
  write(
    `candidate registrado: ${product} ${plan.version} revisão ${result.head.revision} `
      + `${result.record.digest}\n`,
  );
  await reconcileAfterCommit(history, context, adapters, write);
}

/**
 * MAIN: exige autorização externa já verificada e promove sem rebuild.
 * A autorização não é lida do plano nem de arquivo do checkout.
 */
export async function runFlowPromotion(
  args: readonly string[],
  adapters: FlowAdapters = REAL_FLOW_ADAPTERS,
): Promise<void> {
  const { repoDir, planFile } = flowContext(args);
  const plan = loadPlanFile(planFile, parsePromotionPlan);
  const product = validateFlowProduct(repoDir, plan.product);
  const context: FlowContext = { product, repoDir, plan };
  const authorization = adapters.authorization?.(context) ?? null;
  if (authorization === null) {
    throw new FlowCliError(
      `${ADAPTER_MISSING} para a promoção; a aprovação precisa vir de fonte externa já verificada`,
    );
  }
  const now = adapters.now ?? (() => new Date());
  const history = new HistoryStore(adapters.openStore(context), product, now);
  const flow = new ReleaseFlow(history, now);
  const result = await recordPromotion(history, flow, plan, authorization, now());
  const write = adapters.write ?? ((text: string) => { process.stdout.write(text); });
  write(
    `promoção registrada: ${product} ${plan.version} revisão ${result.head.revision} `
      + `${result.record.digest}\n`,
  );
  await reconcileAfterCommit(history, context, adapters, write);
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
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
