#!/usr/bin/env node
/**
 * Preflight local de stacks Compose.
 *
 * Lê arquivos e responde; não executa Docker, SSH, deploy, host nem rede.
 *
 * O recorte liga três contratos já existentes:
 *
 * - `release/stacks.yaml`, validado por `src/stack-product.ts`;
 * - `release.yaml`, validado por `src/manifest.ts`, com um único digest igual
 *   ao esperado;
 * - o inventário normalizado do destino e o JSON renderizado por stack,
 *   conferidos pela regra estrita de `src/stack-ports.ts`.
 *
 * A cobertura é exata: cada stack declarado precisa de exatamente um Compose
 * renderizado. Ausente, extra ou duplicado bloqueia. A conferência de portas é
 * feita no lote único de todos os stacks, então a duplicidade entre stacks é
 * detectada do mesmo modo que a duplicidade interna.
 *
 * A função `preflightStacks` é pura e recebe os dados já lidos. O instalador
 * futuro pode chamá-la dentro do `scripts/stack-target-lock.sh`, mantendo a
 * conferência final e a aplicação no mesmo escopo de exclusão.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { parse as parseYaml } from 'yaml';

import { loadManifestFile, type ReleaseManifest } from '../src/manifest.js';
import {
  checkStackPorts,
  type DestinationPort,
  type PortProtocol,
  type StackPortBlocker,
  type StackPortBlockerCode,
  type StackPortPublication,
} from '../src/stack-ports.js';
import {
  loadStackProductFile,
  type StackProductManifest,
} from '../src/stack-product.js';

export type RenderedCompose = {
  /** ID do stack declarado no manifesto de produto. */
  readonly id: string;
  /** Objeto JSON de `docker compose config --format json`. */
  readonly compose: unknown;
};

export type StackPreflightInput = {
  /** Manifesto de produto já validado por `validateStackProduct`. */
  readonly stacks: StackProductManifest;
  /** Manifesto de release já validado por `validateManifest`. */
  readonly release: ReleaseManifest;
  /** Digest `sha256:` esperado para a publicação. */
  readonly expectedDigest: string;
  /** Um Compose renderizado por ID de stack. */
  readonly rendered: readonly RenderedCompose[];
  /** Inventário normalizado de portas publicadas/ocupadas no destino. */
  readonly destination: readonly DestinationPort[];
};

export type StackPreflightPublication = {
  readonly stack: string;
  readonly service: string;
  readonly index: number;
  readonly hostPort: number;
  readonly protocol: PortProtocol;
  readonly hostIp?: string;
  readonly mode?: 'ingress' | 'host';
};

export type StackPreflightBlockerCode =
  | 'expected-digest-invalid'
  | 'release-digest-multiple'
  | 'release-digest-mismatch'
  | 'stacks-duplicate'
  | 'rendered-missing'
  | 'rendered-extra'
  | 'rendered-duplicate'
  | 'compose-invalid'
  | 'services-invalid'
  | StackPortBlockerCode;

export type StackPreflightBlocker = {
  readonly code: StackPreflightBlockerCode;
  readonly message: string;
  /** Stack de origem, quando o bloqueio é atribuível a um só stack. */
  readonly stack?: string;
  /** Stacks envolvidos, em ordem determinística, quando há conflito. */
  readonly stacks?: readonly string[];
  /** Bloqueio original de `src/stack-ports.ts`, quando aplicável. */
  readonly port?: StackPortBlocker;
};

export type StackPreflightResult = {
  readonly ok: boolean;
  /** Digest conferido; `null` quando a conferência de digest falhou. */
  readonly digest: string | null;
  readonly stacks: readonly string[];
  readonly publications: readonly StackPreflightPublication[];
  readonly blockers: readonly StackPreflightBlocker[];
};

export class StackPreflightInputError extends Error {
  override readonly name = 'StackPreflightInputError';
}

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

/**
 * Executa o preflight sem efeitos externos.
 *
 * Recebe os manifestos já validados pelas APIs existentes. O resultado nunca
 * inclui o JSON do Compose nem valores de ambiente; os diagnósticos usam IDs,
 * serviços, portas, protocolos e donos normalizados do destino.
 */
export function preflightStacks(input: StackPreflightInput): StackPreflightResult {
  const blockers: StackPreflightBlocker[] = [];
  const declaredIds = input.stacks.stacks.map((entry) => entry.id);

  const declaredCounts = countIds(declaredIds);
  for (const [id, count] of declaredCounts) {
    if (count > 1) {
      blockers.push({
        code: 'stacks-duplicate',
        stack: id,
        message: `stack ${id}: declarado ${count} vezes no manifesto de stacks; o ID deve ser único.`,
      });
    }
  }

  const expectedDigest = validateExpectedDigest(input.expectedDigest, blockers);
  const releaseDigest = validateReleaseDigest(input.release, expectedDigest, blockers);
  const renderedById = validateCoverage(declaredIds, declaredCounts, input.rendered, blockers);
  const services = mergeServices(renderedById, blockers);

  // Porta já publicada pelo próprio stack em atualização não é conflito; a
  // ocupação por outro projeto continua bloqueando.
  const declaredProjects = new Set(
    input.stacks.stacks.flatMap((entry) => [entry.id, entry.project ?? entry.id]),
  );
  const destination = input.destination.filter((entry) => {
    const owners = typeof entry.owner === 'string' && entry.owner !== ''
      ? entry.owner.split(',')
      : [];
    return !owners.some((owner) => declaredProjects.has(owner));
  });

  const ports = checkStackPorts({
    compose: { services: services.compose },
    destination,
  });

  const publications = ports.publications.map((publication) =>
    mapPublication(publication, services.index),
  );
  for (const blocker of ports.blockers) {
    blockers.push(mapPortBlocker(blocker, services.index));
  }

  return {
    ok: blockers.length === 0,
    digest: releaseDigest,
    stacks: declaredIds,
    publications,
    blockers,
  };
}

function validateExpectedDigest(
  expectedDigest: string,
  blockers: StackPreflightBlocker[],
): string | null {
  if (!DIGEST_PATTERN.test(expectedDigest)) {
    blockers.push({
      code: 'expected-digest-invalid',
      message: 'expected-digest inválido: use sha256: com 64 hex minúsculos.',
    });
    return null;
  }
  return expectedDigest;
}

function validateReleaseDigest(
  release: ReleaseManifest,
  expectedDigest: string | null,
  blockers: StackPreflightBlocker[],
): string | null {
  const digests = [...new Set(release.artifacts.map((artifact) => artifact.digest))];
  if (digests.length !== 1) {
    blockers.push({
      code: 'release-digest-multiple',
      message: `release.yaml deve declarar um único digest em artifacts[].digest; encontrados ${digests.length}.`,
    });
    return null;
  }

  const digest = digests[0];
  if (digest === undefined) {
    blockers.push({
      code: 'release-digest-multiple',
      message: 'release.yaml deve declarar um único digest em artifacts[].digest; encontrados 0.',
    });
    return null;
  }

  if (expectedDigest === null) return null;
  if (digest !== expectedDigest) {
    blockers.push({
      code: 'release-digest-mismatch',
      message: `digest divergente: release=${digest} esperado=${expectedDigest}.`,
    });
    return null;
  }
  return digest;
}

function validateCoverage(
  declaredIds: readonly string[],
  declaredCounts: ReadonlyMap<string, number>,
  rendered: readonly RenderedCompose[],
  blockers: StackPreflightBlocker[],
): Map<string, RenderedCompose> {
  const declared = new Set(declaredIds);
  const counts = countIds(rendered.map((entry) => entry.id));
  const firstById = new Map<string, RenderedCompose>();

  for (const entry of rendered) {
    if (!firstById.has(entry.id)) firstById.set(entry.id, entry);
  }

  const extraIds = [...counts.keys()].filter((id) => !declared.has(id)).sort();
  for (const id of extraIds) {
    const count = counts.get(id) ?? 0;
    blockers.push({
      code: 'rendered-extra',
      stack: id,
      message: `stack ${id}: Compose renderizado não foi declarado no manifesto de stacks${
        count > 1 ? ` (${count} entradas)` : ''
      }.`,
    });
  }

  const unambiguous = new Map<string, RenderedCompose>();
  for (const id of declaredIds) {
    const count = counts.get(id) ?? 0;
    if (count === 0) {
      blockers.push({
        code: 'rendered-missing',
        stack: id,
        message: `stack ${id}: Compose renderizado ausente; exatamente um é obrigatório.`,
      });
      continue;
    }
    if (count > 1) {
      blockers.push({
        code: 'rendered-duplicate',
        stack: id,
        message: `stack ${id}: ${count} Compose(s) renderizados; exatamente um é obrigatório.`,
      });
      continue;
    }
    if ((declaredCounts.get(id) ?? 0) > 1) continue;

    const entry = firstById.get(id);
    if (entry !== undefined) unambiguous.set(id, entry);
  }

  return unambiguous;
}

function mergeServices(
  renderedById: ReadonlyMap<string, RenderedCompose>,
  blockers: StackPreflightBlocker[],
): {
  readonly compose: Record<string, unknown>;
  readonly index: ReadonlyMap<string, { readonly stack: string; readonly service: string }>;
} {
  const compose: Record<string, unknown> = {};
  const index = new Map<string, { stack: string; service: string }>();

  for (const [id, entry] of renderedById) {
    if (!isRecord(entry.compose)) {
      blockers.push({
        code: 'compose-invalid',
        stack: id,
        message: `stack ${id}: Compose renderizado deve ser um objeto JSON.`,
      });
      continue;
    }

    const services = entry.compose.services;
    if (!isRecord(services)) {
      blockers.push({
        code: 'services-invalid',
        stack: id,
        message: `stack ${id}: Compose renderizado deve conter um objeto "services".`,
      });
      continue;
    }

    for (const [service, rawService] of Object.entries(services)) {
      const key = `${id}/${service}`;
      compose[key] = rawService;
      index.set(key, { stack: id, service });
    }
  }

  return { compose, index };
}

function mapPublication(
  publication: StackPortPublication,
  index: ReadonlyMap<string, { readonly stack: string; readonly service: string }>,
): StackPreflightPublication {
  const origin = index.get(publication.service);
  return {
    stack: origin?.stack ?? publication.service,
    service: origin?.service ?? publication.service,
    index: publication.index,
    hostPort: publication.hostPort,
    protocol: publication.protocol,
    ...(publication.hostIp === undefined ? {} : { hostIp: publication.hostIp }),
    ...(publication.mode === undefined ? {} : { mode: publication.mode }),
  };
}

function mapPortBlocker(
  blocker: StackPortBlocker,
  index: ReadonlyMap<string, { readonly stack: string; readonly service: string }>,
): StackPreflightBlocker {
  const stacks = new Set<string>();
  if (blocker.service !== undefined) {
    const origin = index.get(blocker.service);
    if (origin !== undefined) stacks.add(origin.stack);
  }
  for (const service of blocker.requestedBy ?? []) {
    const origin = index.get(service);
    if (origin !== undefined) stacks.add(origin.stack);
  }

  const sortedStacks = [...stacks].sort();
  const serviceStack =
    blocker.service === undefined ? undefined : index.get(blocker.service)?.stack;

  return {
    code: blocker.code,
    message: blocker.message,
    ...(serviceStack === undefined ? {} : { stack: serviceStack }),
    ...(sortedStacks.length === 0 ? {} : { stacks: sortedStacks }),
    port: blocker,
  };
}

function countIds(ids: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const id of ids) {
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Lê o JSON com um Compose renderizado por ID de stack.
 *
 * O arquivo deve ser um objeto JSON `{ "<id>": <compose> }`. Chaves repetidas
 * são recusadas: o `JSON.parse` as perderia, então o texto também é conferido
 * pelo parser YAML, que rejeita chaves duplicadas. A mensagem não reproduz o
 * conteúdo do Compose.
 */
export function loadRenderedComposeFile(path: string): readonly RenderedCompose[] {
  const raw = readJsonFile(path);
  if (!isRecord(raw)) {
    throw new StackPreflightInputError(
      `${path}: JSON Compose deve ser um objeto com IDs de stack.`,
    );
  }
  return Object.entries(raw).map(([id, compose]) => ({ id, compose }));
}

/**
 * Lê o inventário normalizado do destino. A validação de cada porta continua em
 * `checkStackPorts`, que bloqueia itens inválidos em vez de ignorá-los.
 */
export function loadDestinationFile(path: string): readonly DestinationPort[] {
  const raw = readJsonFile(path);
  if (!Array.isArray(raw)) {
    throw new StackPreflightInputError(
      `${path}: inventário do destino deve ser uma lista JSON de portas normalizadas.`,
    );
  }
  return raw as readonly DestinationPort[];
}

function readJsonFile(path: string): unknown {
  const text = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new StackPreflightInputError(`${path}: JSON inválido.`);
  }

  try {
    parseYaml(text, { uniqueKeys: true });
  } catch {
    throw new StackPreflightInputError(
      `${path}: JSON inválido ou com chave duplicada; chaves repetidas não são permitidas.`,
    );
  }
  return parsed;
}

const HELP = `stack-preflight — preflight local de stacks Compose

Uso:
  stack-preflight --stacks <arquivo> --release <arquivo> --digest <sha256:...>
                  --compose <arquivo> --destination <arquivo>

Entradas:
  --stacks       release/stacks.yaml (manifesto de produto de stacks).
  --release      release.yaml (manifesto de release; um único digest).
  --digest       Digest sha256: esperado; precisa ser igual ao do release.yaml.
  --compose      JSON objeto { "<stack-id>": <docker compose config --format json> }.
  --destination  JSON lista de portas normalizadas:
                 [{ "hostPort": 8080, "protocol": "tcp", "owner": "...",
                    "state": "published|occupied", "hostIp": "..." }]

Cobertura:
  Cada stack declarado exige exatamente um Compose renderizado. Ausente, extra
  ou duplicado falha; a regra estrita de portas vale entre todos os stacks.

Opções:
  --help, -h     Mostra esta ajuda.

A CLI não executa Docker, SSH, deploy, host ou rede; apenas lê arquivos e
responde. A saída não reproduz o JSON do Compose nem valores de ambiente.
`;

const OPTIONS = {
  stacks: { type: 'string' },
  release: { type: 'string' },
  digest: { type: 'string' },
  compose: { type: 'string' },
  destination: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

class UsageError extends Error {
  override readonly name = 'UsageError';
}

function main(argv: readonly string[]): number {
  if (argv.length === 0 || hasHelp(argv)) {
    process.stdout.write(HELP);
    return 0;
  }

  const { values } = parseArgs({
    args: [...argv],
    options: OPTIONS,
    allowPositionals: false,
    strict: true,
  });

  const stacksPath = requireOption(values.stacks, '--stacks');
  const releasePath = requireOption(values.release, '--release');
  const expectedDigest = requireOption(values.digest, '--digest');
  const composePath = requireOption(values.compose, '--compose');
  const destinationPath = requireOption(values.destination, '--destination');

  const result = preflightStacks({
    stacks: loadStackProductFile(stacksPath),
    release: loadManifestFile(releasePath),
    expectedDigest,
    rendered: loadRenderedComposeFile(composePath),
    destination: loadDestinationFile(destinationPath),
  });

  if (!result.ok) {
    process.stderr.write(`preflight falhou: ${result.blockers.length} bloqueio(s)\n`);
    for (const blocker of result.blockers) {
      process.stderr.write(`- [${blocker.code}] ${blocker.message}\n`);
    }
    return 1;
  }

  process.stdout.write(
    `preflight ok: ${result.stacks.join(', ')}; ${result.publications.length} porta(s); digest ${result.digest ?? 'não conferido'}\n`,
  );
  return 0;
}

function requireOption(value: string | undefined, name: string): string {
  if (value === undefined || value === '') {
    throw new UsageError(`${name} é obrigatório`);
  }
  return value;
}

function hasHelp(args: readonly string[]): boolean {
  return args.includes('--help') || args.includes('-h');
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isMainModule()) {
  try {
    process.exitCode = main(process.argv.slice(2));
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
