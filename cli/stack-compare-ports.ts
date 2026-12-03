/**
 * Comparação pura entre pedidos de porta já normalizados e ocupações do runner.
 *
 * Este recorte não lê Compose, `.env`, ambiente, arquivos nem rede. Ele recebe
 * apenas duas listas normalizadas:
 *
 * - `requests`: pedidos com `stack`, `service`, `hostPort` e `protocol`;
 * - `occupations`: o inventário do destino no formato `DestinationPort` de
 *   `src/stack-ports.ts`.
 *
 * A regra estrita e os diagnósticos de conflito são os de `checkStackPorts`:
 * a identidade é `(hostPort, protocol)`, bind e dono não isentam, duplicidade
 * no lote e conflito com o destino bloqueiam. Este arquivo é só o adaptador
 * entre a lista normalizada de pedidos e a forma `{ services }` que
 * `checkStackPorts` já consome; ele não reimplementa conflito.
 *
 * Entrada malformada nunca é ignorada: cada pedido inválido vira bloqueio
 * explícito, e ocupações inválidas continuam sendo bloqueadas por
 * `checkStackPorts`.
 *
 * Associação de projeto é opt-in e puramente informada pelo chamador:
 * `associations` liga o `stack` do manifesto ao projeto Compose do catálogo
 * operacional, e o chamador já verificou essa equivalência. Sem a lista, a
 * regra estrita permanece intacta. Com ela, uma ocupação só deixa de bloquear
 * quando é publicada pelo Docker (`state: 'published'`), traz
 * `composeProject`/`composeService` identificáveis, coincide com o projeto e o
 * serviço de todos os pedidos daquela porta. Um listener do `ss` na mesma
 * porta (docker-proxy) não invalida a identidade Docker comprovada; entradas
 * sem identidade Compose continuam bloqueando.
 * (listener ainda não atribuído continua bloqueando até haver como distinguir
 * proxy). A dispensa é por ocupante: qualquer outro ocupante diferente segue
 * bloqueando, e a colisão dentro do lote nunca é dispensada.
 */

import {
  checkStackPorts,
  type DestinationPort,
  type PortProtocol,
  type StackPortBlocker,
  type StackPortBlockerCode,
} from '../src/stack-ports.js';

/** Pedido de porta de host já normalizado, com a origem visível. */
export type RequestedStackPort = {
  readonly stack: string;
  readonly service: string;
  readonly hostPort: number;
  readonly protocol: PortProtocol;
};

/**
 * Equivalência já verificada pelo chamador entre o `stack` do manifesto
 * entrante e o projeto Compose do catálogo operacional.
 */
export type StackProjectAssociation = {
  readonly stack: string;
  readonly project: string;
};

export type StackComparePortsInput = {
  /** Pedidos normalizados; a origem precisa ser explícita em cada item. */
  readonly requests: readonly RequestedStackPort[];
  /** Ocupações normalizadas do destino, no formato `DestinationPort`. */
  readonly occupations: readonly DestinationPort[];
  /**
   * Opt-in: associação `stack` → projeto Compose já verificada pelo chamador.
   * Ausente ou inválida mantém a regra estrita.
   */
  readonly associations?: readonly StackProjectAssociation[];
};

export type StackComparePortBlockerCode =
  | StackPortBlockerCode
  | 'requests-invalid'
  | 'request-invalid';

export type StackComparePortRequestOrigin = {
  readonly stack: string;
  readonly service: string;
};

export type StackComparePortOccupant = {
  readonly owner: string;
  readonly state?: 'published' | 'occupied';
};

export type StackComparePortBlocker = {
  readonly code: StackComparePortBlockerCode;
  readonly message: string;
  readonly hostPort?: number;
  readonly protocol?: PortProtocol;
  readonly requestedBy?: readonly StackComparePortRequestOrigin[];
  readonly occupants?: readonly StackComparePortOccupant[];
};

export type StackComparePortsResult = {
  readonly ok: boolean;
  /** Pedidos válidos, ordenados por porta, protocolo, stack e serviço. */
  readonly requests: readonly RequestedStackPort[];
  readonly blockers: readonly StackComparePortBlocker[];
};

const REQUEST_KEYS = new Set(['stack', 'service', 'hostPort', 'protocol']);

type RequestCollection = {
  readonly requests: RequestedStackPort[];
  readonly origins: Map<string, StackComparePortRequestOrigin>;
  readonly services: Record<string, { ports: Array<{ published: number; protocol: PortProtocol }> }>;
};

/**
 * Compara pedidos normalizados contra ocupações normalizadas, sem efeitos
 * externos. Todos os conflitos e a validação do destino vêm de
 * `checkStackPorts`; só a leitura dos pedidos é própria deste adaptador.
 */
export function compareStackPorts(input: StackComparePortsInput): StackComparePortsResult {
  const blockers: StackComparePortBlocker[] = [];
  const collection = collectRequests(input.requests, blockers);
  const stackProjects = collectStackProjects(input.associations);
  const occupations = filterOccupations(input.occupations, collection.requests, stackProjects);

  const ports = checkStackPorts({
    compose: { services: collection.services },
    destination: occupations,
  });

  for (const blocker of ports.blockers) {
    blockers.push(mapPortBlocker(blocker, collection.origins, occupations));
  }

  return {
    ok: blockers.length === 0,
    requests: [...collection.requests].sort(compareRequests),
    blockers,
  };
}

function collectRequests(rawRequests: unknown, blockers: StackComparePortBlocker[]): RequestCollection {
  const collection: RequestCollection = {
    requests: [],
    origins: new Map(),
    services: {},
  };

  if (!Array.isArray(rawRequests)) {
    blockers.push({
      code: 'requests-invalid',
      message: 'Pedidos devem ser uma lista de portas normalizadas com stack, service, hostPort e protocol.',
    });
    return collection;
  }

  rawRequests.forEach((raw, index) => {
    const context = `requests[${index}]`;
    if (!isRecord(raw)) {
      blockers.push({
        code: 'request-invalid',
        message: `${context} deve ser um objeto JSON com stack, service, hostPort e protocol.`,
      });
      return;
    }

    let valid = true;

    for (const key of Object.keys(raw)) {
      if (!REQUEST_KEYS.has(key)) {
        blockers.push({
          code: 'request-invalid',
          message: `${context}.${key} não pertence ao pedido normalizado; envie apenas stack, service, hostPort e protocol.`,
        });
        valid = false;
      }
    }

    const stack = raw.stack;
    if (
      typeof stack !== 'string' ||
      stack === '' ||
      stack.trim() !== stack ||
      stack.includes('/')
    ) {
      blockers.push({
        code: 'request-invalid',
        message: `${context}.stack deve ser texto não vazio, sem espaços nas bordas e sem "/".`,
      });
      valid = false;
    }

    const service = raw.service;
    if (
      typeof service !== 'string' ||
      service === '' ||
      service.trim() !== service ||
      service.includes('/')
    ) {
      blockers.push({
        code: 'request-invalid',
        message: `${context}.service deve ser texto não vazio, sem espaços nas bordas e sem "/".`,
      });
      valid = false;
    }

    const hostPort = raw.hostPort;
    if (
      typeof hostPort !== 'number' ||
      !Number.isInteger(hostPort) ||
      hostPort < 1 ||
      hostPort > 65535
    ) {
      blockers.push({
        code: 'request-invalid',
        message: `${context}.hostPort deve ser inteiro entre 1 e 65535.`,
      });
      valid = false;
    }

    const protocol = parseProtocol(raw.protocol);
    if (protocol === null) {
      blockers.push({
        code: 'request-invalid',
        message: `${context}.protocol deve ser "tcp" ou "udp".`,
      });
      valid = false;
    }

    if (!valid) return;

    const request: RequestedStackPort = {
      stack: stack as string,
      service: service as string,
      hostPort: hostPort as number,
      protocol: protocol as PortProtocol,
    };
    collection.requests.push(request);

    const key = requestKey(request);
    collection.origins.set(key, { stack: request.stack, service: request.service });
    const entry = collection.services[key];
    const port = { published: request.hostPort, protocol: request.protocol };
    if (entry === undefined) {
      collection.services[key] = { ports: [port] };
    } else {
      entry.ports.push(port);
    }
  });

  return collection;
}

/**
 * Lê a associação opt-in sem confiar na tipagem: qualquer entrada malformada,
 * ou `stack` associado a dois projetos diferentes, desliga a dispensa para o
 * que não for inequívoco. Nunca relaxa conflito para uma associação duvidosa.
 */
function collectStackProjects(raw: unknown): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  if (raw === undefined) return result;
  if (!Array.isArray(raw)) return result;

  const ambiguous = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) return new Map();
    const stack = item.stack;
    const project = item.project;
    if (
      typeof stack !== 'string' ||
      stack === '' ||
      stack.trim() !== stack ||
      typeof project !== 'string' ||
      project === '' ||
      project.trim() !== project
    ) {
      return new Map();
    }

    const existing = result.get(stack);
    if (existing !== undefined && existing !== project) {
      ambiguous.add(stack);
      continue;
    }
    result.set(stack, project);
  }

  for (const stack of ambiguous) result.delete(stack);
  return result;
}

/**
 * Remove do destino somente ocupações dispensáveis. Entradas desconhecidas ou
 * malformadas passam adiante intactas para que `checkStackPorts` continue
 * bloqueando-as. Sem associação, devolve a lista original (regra estrita).
 */
function filterOccupations(
  raw: unknown,
  requests: readonly RequestedStackPort[],
  stackProjects: ReadonlyMap<string, string>,
): readonly DestinationPort[] {
  if (!Array.isArray(raw) || stackProjects.size === 0) {
    return raw as readonly DestinationPort[];
  }

  const requestsByPort = new Map<string, RequestedStackPort[]>();
  for (const request of requests) {
    const key = portIdentity(request.hostPort, request.protocol);
    const list = requestsByPort.get(key);
    if (list === undefined) requestsByPort.set(key, [request]);
    else list.push(request);
  }

  return raw.filter(
    (entry) => !isWaivableOccupation(entry, requestsByPort, stackProjects),
  ) as readonly DestinationPort[];
}

/**
 * Uma ocupação só é dispensável quando é inequivocamente a publicação do mesmo
 * projeto e do mesmo serviço de todos os pedidos naquela `(porta, protocolo)`.
 * `occupied`, ausência de identidade Compose e qualquer
 * ambiguidade mantêm o bloqueio.
 */
function isWaivableOccupation(
  raw: unknown,
  requestsByPort: ReadonlyMap<string, readonly RequestedStackPort[]>,
  stackProjects: ReadonlyMap<string, string>,
): boolean {
  if (!isRecord(raw)) return false;
  if (raw.state !== 'published') return false;

  const hostPort = raw.hostPort;
  const protocol = raw.protocol;
  if (
    typeof hostPort !== 'number' ||
    !Number.isInteger(hostPort) ||
    hostPort < 1 ||
    hostPort > 65535 ||
    (protocol !== 'tcp' && protocol !== 'udp')
  ) {
    return false;
  }

  const project = raw.composeProject;
  const service = raw.composeService;
  if (typeof project !== 'string' || project === '') return false;
  if (typeof service !== 'string' || service === '') return false;

  const requests = requestsByPort.get(portIdentity(hostPort, protocol));
  if (requests === undefined || requests.length === 0) return false;

  return requests.every(
    (request) =>
      request.service === service && stackProjects.get(request.stack) === project,
  );
}

function portIdentity(hostPort: number, protocol: PortProtocol): string {
  return `${hostPort}/${protocol}`;
}

function parseProtocol(value: unknown): PortProtocol | null {
  if (typeof value !== 'string') return null;
  const protocol = value.trim().toLowerCase();
  return protocol === 'tcp' || protocol === 'udp' ? protocol : null;
}

function mapPortBlocker(
  blocker: StackPortBlocker,
  origins: ReadonlyMap<string, StackComparePortRequestOrigin>,
  occupations: unknown,
): StackComparePortBlocker {
  const base = { code: blocker.code, message: blocker.message };

  if (blocker.hostPort === undefined || blocker.protocol === undefined) return base;

  const requestedBy = dedupeOrigins(
    (blocker.requestedBy ?? []).map((key) => originFor(key, origins)),
  );
  const occupants = collectOccupants(occupations, blocker.hostPort, blocker.protocol);

  return {
    ...base,
    hostPort: blocker.hostPort,
    protocol: blocker.protocol,
    requestedBy,
    occupants,
  };
}

function originFor(
  key: string,
  origins: ReadonlyMap<string, StackComparePortRequestOrigin>,
): StackComparePortRequestOrigin {
  const origin = origins.get(key);
  if (origin !== undefined) return origin;

  const slash = key.indexOf('/');
  return slash === -1
    ? { stack: '', service: key }
    : { stack: key.slice(0, slash), service: key.slice(slash + 1) };
}

function dedupeOrigins(
  origins: readonly StackComparePortRequestOrigin[],
): StackComparePortRequestOrigin[] {
  const seen = new Set<string>();
  const result: StackComparePortRequestOrigin[] = [];
  for (const origin of origins) {
    const identity = `${origin.stack}\u0000${origin.service}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    result.push(origin);
  }
  return result;
}

function collectOccupants(
  raw: unknown,
  hostPort: number,
  protocol: PortProtocol,
): StackComparePortOccupant[] {
  if (!Array.isArray(raw)) return [];

  const occupants: StackComparePortOccupant[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    if (entry.hostPort !== hostPort || entry.protocol !== protocol) continue;

    const owner = typeof entry.owner === 'string' ? entry.owner : '';
    const state =
      entry.state === 'published' || entry.state === 'occupied' ? entry.state : undefined;
    const identity = `${owner}\u0000${state ?? ''}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    occupants.push({ owner, ...(state === undefined ? {} : { state }) });
  }
  return occupants;
}

function compareRequests(a: RequestedStackPort, b: RequestedStackPort): number {
  if (a.hostPort !== b.hostPort) return a.hostPort - b.hostPort;
  if (a.protocol !== b.protocol) return a.protocol.localeCompare(b.protocol);
  if (a.stack !== b.stack) return a.stack.localeCompare(b.stack);
  return a.service.localeCompare(b.service);
}

function requestKey(request: RequestedStackPort): string {
  return `${request.stack}/${request.service}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
