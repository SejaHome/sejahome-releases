#!/usr/bin/env node
/**
 * Recebe uma referência oficial de release e aplica no DEV local.
 *
 * Este CLI é o consumidor de `receiveOfficialReference`
 * (`src/dev-reference-receive.ts`). Ele NÃO adquire lock: o wrapper bash
 * (`scripts/receive-official-reference.sh`, etapa seguinte) mantém `flock` em
 * `<config>/.publish.lock` — o mesmo lock do publish-dev/sync-dev-reference —
 * durante toda a execução e chama este processo já sob exclusão mútua. O
 * adaptador de lock entregue ao helper é, portanto, um no-op documentado, como
 * em `cli/sync-dev-reference.ts`.
 *
 * Entradas:
 * - `payload` oficial vem exclusivamente de stdin como um único JSON limitado
 *   em bytes (`STDIN_LIMIT_BYTES`); não é argumento, não é logado e não contém
 *   credencial, endpoint nem identidade DEV;
 * - identidade e destino vêm de argv explícitos e não secretos: `--product`
 *   (produto esperado, precisa coincidir com o payload), `--config`
 *   (diretório `config` absoluto e normalizado; metadado em
 *   `<config>/version.json`) e `--public-identity` (identidade relativa da
 *   projeção pública, terminando em `/version.json`).
 *
 * A raiz da projeção pública é derivada do layout de publicação do destino:
 * `<data>/<produto>/config` → `<data>/<produto>/volumes`. Assim a única raiz em
 * que o marcador público pode ser gravado é o `volumes/` irmão do `config`
 * declarado, sem novo argumento e sem depender de checkout Git ou do MinIO.
 *
 * Argumentos não normalizados (caminho relativo, com `..`, `.`, barra
 * duplicada, barra final ou produto fora do padrão) falham fechado como erro de
 * uso (código 2), sem tocar o destino. Recusa de política do helper (`stale` ou
 * `divergent`) sai como código 1 e não altera nada.
 *
 * Saída: uma linha JSON curta, sem segredo, com produto, decisão monotônica,
 * se o `devReference` foi gravado e o efeito na projeção pública.
 * Códigos: 0 aplicado/inalterado; 1 recusa de política ou falha do helper;
 * 2 uso/payload inválido.
 */
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import {
  OfficialReferenceReceiveError,
  receiveOfficialReference,
  type ReceiveOfficialReferenceOutcome,
} from '../src/dev-reference-receive.js';
import type { OfficialReferencePayload } from '../src/dev-reference-receiver.js';
import type { DestinationLockHandle } from '../src/dev-reference-sync.js';

/** Mesmo padrão de produto aceito pelo helper. */
const PRODUCT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/;

/** Mesma forma da identidade pública aceita pela projeção padrão. */
const PUBLIC_IDENTITY_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/version\.json$/;

/** Limite do payload lido de stdin; acima disso nada é interpretado. */
export const STDIN_LIMIT_BYTES = 64 * 1024;

const HELP = `receive-official-reference — aplica uma referência oficial no DEV local

Uso:
  receive-official-reference --product <produto> --config <dir-abs> \\
    --public-identity <rel>/version.json < payload.json

O payload oficial é um único JSON lido de stdin (limite ${STDIN_LIMIT_BYTES} bytes).
Não contém credencial, endpoint nem identidade DEV.

Opções:
  --product <produto>     Produto esperado; precisa coincidir com o payload.
  --config <dir-abs>      Diretório config absoluto e normalizado do destino;
                          metadado em <dir-abs>/version.json.
  --public-identity <id>  Identidade relativa terminando em /version.json,
                          projetada sob o volumes/ irmão do config.
  --help                  Mostra esta ajuda.

O lock do destino (<config>/.publish.lock) é mantido pelo wrapper bash, nunca
por este CLI. Saída: uma linha JSON curta, sem segredo.
`;

const OPTIONS = {
  product: { type: 'string' },
  config: { type: 'string' },
  'public-identity': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

export class ReceiveOfficialReferenceUsageError extends Error {
  override readonly name = 'ReceiveOfficialReferenceUsageError';
}

/** Lock já mantido pelo wrapper por fora desta execução; o CLI não o libera. */
function externallyHeldLock(): DestinationLockHandle {
  return { release: () => undefined };
}

/** Dependências substituíveis no teste focal. */
export type MainDeps = {
  /** Fonte do payload (stdin em produção, iterável em teste). */
  readonly stdin?: AsyncIterable<Buffer | string>;
  readonly write?: (text: string) => void;
  readonly error?: (text: string) => void;
};

function requiredPath(value: string | undefined, name: string): string {
  if (value === undefined || value === '') {
    throw new ReceiveOfficialReferenceUsageError(`${name} é obrigatório`);
  }
  if (!isAbsolute(value)) {
    throw new ReceiveOfficialReferenceUsageError(`${name} precisa ser caminho absoluto: ${value}`);
  }
  if (resolve(value) !== value) {
    throw new ReceiveOfficialReferenceUsageError(`${name} precisa estar normalizado: ${value}`);
  }
  return value;
}

function requiredProduct(value: string | undefined): string {
  if (value === undefined || !PRODUCT_PATTERN.test(value)) {
    throw new ReceiveOfficialReferenceUsageError(`--product inválido: ${String(value)}`);
  }
  return value;
}

function requiredPublicIdentity(value: string | undefined): string {
  if (value === undefined || value === '') {
    throw new ReceiveOfficialReferenceUsageError('--public-identity é obrigatório');
  }
  const segments = value.split('/');
  if (
    !PUBLIC_IDENTITY_PATTERN.test(value)
    || segments.some((segment) => segment === '.' || segment === '..')
  ) {
    throw new ReceiveOfficialReferenceUsageError(`--public-identity inválida: ${value}`);
  }
  return value;
}

/** Lê stdin até o limite, recusando qualquer excesso sem interpretar o JSON. */
async function readBoundedPayload(
  stdin: AsyncIterable<Buffer | string>,
): Promise<OfficialReferencePayload> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    size += buffer.length;
    if (size > STDIN_LIMIT_BYTES) {
      throw new ReceiveOfficialReferenceUsageError(
        `payload excede ${STDIN_LIMIT_BYTES} bytes`,
      );
    }
    chunks.push(buffer);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ReceiveOfficialReferenceUsageError('payload de stdin não é JSON válido');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ReceiveOfficialReferenceUsageError('payload de stdin precisa ser um objeto JSON');
  }
  return parsed as OfficialReferencePayload;
}

function short(
  product: string,
  outcome: ReceiveOfficialReferenceOutcome,
): string {
  return JSON.stringify({
    product,
    decision: outcome.decision,
    metadataWritten: outcome.metadataWritten,
    projection: outcome.projection,
  });
}

async function run(argv: readonly string[], deps: MainDeps): Promise<number> {
  const write = deps.write ?? ((text: string) => { process.stdout.write(text); });
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    write(HELP);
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
    throw new ReceiveOfficialReferenceUsageError(
      error instanceof Error ? error.message : 'argumentos inválidos',
    );
  }

  const product = requiredProduct(values.product);
  const config = requiredPath(values.config, '--config');
  const publicIdentity = requiredPublicIdentity(values['public-identity']);
  // Layout de publicação do destino: o marcador público só pode viver no
  // volumes/ irmão do config declarado.
  const volumesRoot = join(dirname(config), 'volumes');

  const payload = await readBoundedPayload(deps.stdin ?? process.stdin);

  const outcome = receiveOfficialReference({
    versionFile: join(config, 'version.json'),
    projection: { volumesRoot, publicIdentity },
    expectedProduct: product,
    payload,
    lock: externallyHeldLock(),
  });

  write(`${short(product, outcome)}\n`);
  return outcome.decision.action === 'reject' ? 1 : 0;
}

/**
 * Executa o CLI e devolve o código de saída. Erros de uso/payload viram 2;
 * erro do helper é reportado sem payload e vira 1.
 */
export async function main(argv: readonly string[], deps: MainDeps = {}): Promise<number> {
  const error = deps.error ?? ((text: string) => { process.stderr.write(text); });
  try {
    return await run(argv, deps);
  } catch (cause) {
    if (cause instanceof ReceiveOfficialReferenceUsageError) {
      error(`erro de uso: ${cause.message}\n`);
      return 2;
    }
    if (cause instanceof OfficialReferenceReceiveError) {
      error(`erro: ${cause.message}\n`);
      return 1;
    }
    error(`erro: ${cause instanceof Error ? cause.message : String(cause)}\n`);
    return 1;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isMainModule()) {
  process.exitCode = await main(process.argv.slice(2));
}
