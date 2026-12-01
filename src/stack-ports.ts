/**
 * Conferência pura de portas de host publicadas por stacks Compose.
 *
 * Entrada:
 *
 * - `compose`: o JSON já renderizado por
 *   `docker compose ... config --format json`. A seleção de profiles é a do
 *   render: esta função não lê arquivos, não avalia `profiles` e não remove nem
 *   acrescenta serviços. Todo serviço presente no JSON é tratado como ativo,
 *   exatamente como o Compose o renderizou.
 * - `destination`: inventário normalizado das portas publicadas/ocupadas no
 *   destino. Cada item segue `DestinationPort`:
 *   - `hostPort`: inteiro de 1 a 65535.
 *   - `protocol`: `tcp` ou `udp`.
 *   - `owner`, `state` e `hostIp`: informativos. Eles não mudam a identidade da
 *     porta e não isentam conflito.
 *
 * Regra estrita: a identidade é `(hostPort, protocol)`. Endereço de bind
 * (`host_ip`, IPv4/IPv6), `mode` (`ingress`/`host`) e dono são irrelevantes: a
 * mesma porta de host no mesmo protocolo colide mesmo entre bindings diferentes
 * ou com o mesmo dono. `expose` é porta interna e não participa. Publicações
 * ausentes, ambíguas, inválidas ou não suportadas geram bloqueio explícito em
 * `blockers`; nada é ignorado silenciosamente. Duplicidades dentro do próprio
 * lote também geram bloqueio.
 *
 * O resultado é determinístico e não executa Docker, SSH, host nem deploy.
 */

export type PortProtocol = 'tcp' | 'udp';

/** Estado informativo da porta no destino; ambos contam como conflito. */
export type DestinationPortState = 'published' | 'occupied';

export type DestinationPort = {
  /** Porta de host, inteiro de 1 a 65535. */
  readonly hostPort: number;
  /** Protocolo de transporte publicado/ocupado. */
  readonly protocol: PortProtocol;
  /** Dono informativo; não isenta conflito. */
  readonly owner?: string;
  /** Estado informativo; `published` e `occupied` contam igualmente. */
  readonly state?: DestinationPortState;
  /** Bind informativo; IPv4 e IPv6 são tratados sem exceção. */
  readonly hostIp?: string;
};

export type StackPortsCheckInput = {
  /** Saída JSON de `docker compose config`, com profiles já aplicados. */
  readonly compose: unknown;
  /** Inventário normalizado do destino. */
  readonly destination: readonly DestinationPort[];
};

export type StackPortPublication = {
  readonly service: string;
  readonly index: number;
  readonly hostPort: number;
  readonly protocol: PortProtocol;
  /** Bind apenas informativo; nunca entra na chave de conflito. */
  readonly hostIp?: string;
  /** Modo apenas informativo; ingress e host publicam no host. */
  readonly mode?: 'ingress' | 'host';
};

export type StackPortBlockerCode =
  | 'compose-invalid'
  | 'services-invalid'
  | 'service-invalid'
  | 'ports-invalid'
  | 'port-invalid'
  | 'published-missing'
  | 'published-invalid'
  | 'published-unsupported'
  | 'protocol-missing'
  | 'protocol-invalid'
  | 'protocol-unsupported'
  | 'host-ip-invalid'
  | 'mode-unsupported'
  | 'target-invalid'
  | 'destination-invalid'
  | 'duplicate-publication'
  | 'destination-conflict';

export type StackPortBlocker = {
  readonly code: StackPortBlockerCode;
  readonly message: string;
  readonly service?: string;
  readonly portIndex?: number;
  readonly hostPort?: number;
  readonly protocol?: PortProtocol;
  readonly requestedBy?: readonly string[];
  readonly destinationOwners?: readonly string[];
};

export type StackPortsCheckResult = {
  readonly ok: boolean;
  readonly publications: readonly StackPortPublication[];
  readonly blockers: readonly StackPortBlocker[];
};

type DestinationEntry = {
  readonly owners: string[];
};

/**
 * Confere, sem efeitos externos, as portas de host publicadas pelo Compose
 * renderizado contra o inventário normalizado do destino.
 */
export function checkStackPorts(input: StackPortsCheckInput): StackPortsCheckResult {
  const blockers: StackPortBlocker[] = [];
  const publications = collectPublications(input.compose, blockers);
  const destination = collectDestination(input.destination, blockers);

  collectConflicts(publications, destination, blockers);

  return {
    ok: blockers.length === 0,
    publications: [...publications].sort(comparePublications),
    blockers,
  };
}

function collectPublications(
  compose: unknown,
  blockers: StackPortBlocker[],
): StackPortPublication[] {
  if (!isRecord(compose)) {
    blockers.push({
      code: 'compose-invalid',
      message: 'Compose renderizado deve ser um objeto JSON.',
    });
    return [];
  }

  const services = compose.services;
  if (!isRecord(services)) {
    blockers.push({
      code: 'services-invalid',
      message: 'Compose renderizado deve conter um objeto "services".',
    });
    return [];
  }

  const publications: StackPortPublication[] = [];
  for (const [service, rawService] of Object.entries(services)) {
    if (!isRecord(rawService)) {
      blockers.push({
        code: 'service-invalid',
        service,
        message: `services.${service} deve ser um objeto JSON.`,
      });
      continue;
    }

    const ports = rawService.ports;
    if (ports === undefined) continue;
    if (!Array.isArray(ports)) {
      blockers.push({
        code: 'ports-invalid',
        service,
        message: `services.${service}.ports deve ser uma lista.`,
      });
      continue;
    }

    ports.forEach((rawPort, index) => {
      const publication = parsePublication(service, index, rawPort, blockers);
      if (publication !== null) publications.push(publication);
    });
  }

  return publications;
}

function parsePublication(
  service: string,
  index: number,
  raw: unknown,
  blockers: StackPortBlocker[],
): StackPortPublication | null {
  const context = `services.${service}.ports[${index}]`;
  if (!isRecord(raw)) {
    blockers.push({
      code: 'port-invalid',
      service,
      portIndex: index,
      message: `${context} deve ser um objeto JSON.`,
    });
    return null;
  }

  const hostPort = parsePublished(raw.published, service, index, context, blockers);
  const protocol = parseProtocol(raw.protocol, service, index, context, blockers);
  const hostIp = parseHostIp(raw.host_ip, service, index, context, blockers);
  const mode = parseMode(raw.mode, service, index, context, blockers);
  parseTarget(raw.target, service, index, context, blockers);

  if (hostPort === null || protocol === null) return null;

  return {
    service,
    index,
    hostPort,
    protocol,
    ...(hostIp === undefined ? {} : { hostIp }),
    ...(mode === undefined ? {} : { mode }),
  };
}

function parsePublished(
  value: unknown,
  service: string,
  index: number,
  context: string,
  blockers: StackPortBlocker[],
): number | null {
  if (value === undefined || value === null || value === '') {
    blockers.push({
      code: 'published-missing',
      service,
      portIndex: index,
      message: `${context}.published ausente: a porta de host não pode ser conferida (Docker escolheria uma porta aleatória).`,
    });
    return null;
  }

  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      blockers.push({
        code: 'published-invalid',
        service,
        portIndex: index,
        message: `${context}.published deve ser inteiro entre 1 e 65535.`,
      });
      return null;
    }
    return value;
  }

  if (typeof value !== 'string') {
    blockers.push({
      code: 'published-invalid',
      service,
      portIndex: index,
      message: `${context}.published deve ser número ou texto numérico.`,
    });
    return null;
  }

  const normalized = value.trim();
  if (normalized === '') {
    blockers.push({
      code: 'published-missing',
      service,
      portIndex: index,
      message: `${context}.published vazio: a porta de host não pode ser conferida.`,
    });
    return null;
  }

  if (!/^[0-9]+$/.test(normalized)) {
    blockers.push({
      code: 'published-unsupported',
      service,
      portIndex: index,
      message: `${context}.published "${value}" não é suportado; use uma única porta de host numérica (faixas e expressões exigem bloqueio).`,
    });
    return null;
  }

  const hostPort = Number(normalized);
  if (!Number.isSafeInteger(hostPort) || hostPort < 1 || hostPort > 65535) {
    blockers.push({
      code: 'published-invalid',
      service,
      portIndex: index,
      message: `${context}.published deve ser inteiro entre 1 e 65535.`,
    });
    return null;
  }
  return hostPort;
}

function parseProtocol(
  value: unknown,
  service: string,
  index: number,
  context: string,
  blockers: StackPortBlocker[],
): PortProtocol | null {
  if (value === undefined || value === null || value === '') {
    blockers.push({
      code: 'protocol-missing',
      service,
      portIndex: index,
      message: `${context}.protocol ausente: o protocolo não pode ser presumido.`,
    });
    return null;
  }

  if (typeof value !== 'string') {
    blockers.push({
      code: 'protocol-invalid',
      service,
      portIndex: index,
      message: `${context}.protocol deve ser texto "tcp" ou "udp".`,
    });
    return null;
  }

  const protocol = value.trim().toLowerCase();
  if (protocol !== 'tcp' && protocol !== 'udp') {
    blockers.push({
      code: 'protocol-unsupported',
      service,
      portIndex: index,
      message: `${context}.protocol "${value}" não é suportado; use "tcp" ou "udp".`,
    });
    return null;
  }
  return protocol;
}

function parseHostIp(
  value: unknown,
  service: string,
  index: number,
  context: string,
  blockers: StackPortBlocker[],
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    blockers.push({
      code: 'host-ip-invalid',
      service,
      portIndex: index,
      message: `${context}.host_ip deve ser texto não vazio quando presente.`,
    });
    return undefined;
  }
  return value;
}

function parseMode(
  value: unknown,
  service: string,
  index: number,
  context: string,
  blockers: StackPortBlocker[],
): 'ingress' | 'host' | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const mode = value.trim().toLowerCase();
    if (mode === 'ingress' || mode === 'host') return mode;
  }
  blockers.push({
    code: 'mode-unsupported',
    service,
    portIndex: index,
    message: `${context}.mode deve ser "ingress" ou "host" quando presente.`,
  });
  return undefined;
}

function parseTarget(
  value: unknown,
  service: string,
  index: number,
  context: string,
  blockers: StackPortBlocker[],
): void {
  if (value === undefined) return;
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value > 0) return;
  } else if (typeof value === 'string' && /^[0-9]+$/.test(value.trim()) && Number(value) > 0) {
    return;
  }
  blockers.push({
    code: 'target-invalid',
    service,
    portIndex: index,
    message: `${context}.target inválido; a porta interna deve ser um inteiro positivo quando presente.`,
  });
}

function collectDestination(
  destination: readonly DestinationPort[],
  blockers: StackPortBlocker[],
): Map<string, DestinationEntry> {
  const entries: readonly unknown[] = destination;
  const result = new Map<string, DestinationEntry>();

  if (!Array.isArray(entries)) {
    blockers.push({
      code: 'destination-invalid',
      message: 'Inventário do destino deve ser uma lista de portas normalizadas.',
    });
    return result;
  }

  entries.forEach((raw, index) => {
    const context = `destination[${index}]`;
    if (!isRecord(raw)) {
      blockers.push({
        code: 'destination-invalid',
        message: `${context} deve ser um objeto JSON.`,
      });
      return;
    }

    let valid = true;
    const hostPort = raw.hostPort;
    if (
      typeof hostPort !== 'number' ||
      !Number.isInteger(hostPort) ||
      hostPort < 1 ||
      hostPort > 65535
    ) {
      blockers.push({
        code: 'destination-invalid',
        message: `${context}.hostPort deve ser inteiro entre 1 e 65535.`,
      });
      valid = false;
    }

    const protocol = raw.protocol;
    if (protocol !== 'tcp' && protocol !== 'udp') {
      blockers.push({
        code: 'destination-invalid',
        message: `${context}.protocol deve ser "tcp" ou "udp".`,
      });
      valid = false;
    }

    const owner = raw.owner;
    if (owner !== undefined && typeof owner !== 'string') {
      blockers.push({
        code: 'destination-invalid',
        message: `${context}.owner deve ser texto quando presente.`,
      });
      valid = false;
    }

    const state = raw.state;
    if (state !== undefined && state !== 'published' && state !== 'occupied') {
      blockers.push({
        code: 'destination-invalid',
        message: `${context}.state deve ser "published" ou "occupied" quando presente.`,
      });
      valid = false;
    }

    const hostIp = raw.hostIp;
    if (hostIp !== undefined && (typeof hostIp !== 'string' || hostIp.trim() === '')) {
      blockers.push({
        code: 'destination-invalid',
        message: `${context}.hostIp deve ser texto não vazio quando presente.`,
      });
      valid = false;
    }

    if (!valid) return;

    const key = portKey(hostPort as number, protocol as PortProtocol);
    const existing = result.get(key);
    const normalizedOwner = typeof owner === 'string' ? owner : undefined;
    if (existing === undefined) {
      result.set(key, { owners: normalizedOwner === undefined ? [] : [normalizedOwner] });
    } else if (normalizedOwner !== undefined && !existing.owners.includes(normalizedOwner)) {
      existing.owners.push(normalizedOwner);
    }
  });

  return result;
}

function collectConflicts(
  publications: readonly StackPortPublication[],
  destination: ReadonlyMap<string, DestinationEntry>,
  blockers: StackPortBlocker[],
): void {
  const ordered = [...publications].sort(comparePublications);
  const groups = new Map<string, StackPortPublication[]>();

  for (const publication of ordered) {
    const key = portKey(publication.hostPort, publication.protocol);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [publication]);
    } else {
      group.push(publication);
    }
  }

  for (const [key, group] of groups) {
    const first = group[0];
    if (first === undefined) continue;

    const requestedBy = group.map((publication) => publication.service);
    const owners = destination.get(key)?.owners ?? [];

    if (group.length > 1) {
      blockers.push({
        code: 'duplicate-publication',
        hostPort: first.hostPort,
        protocol: first.protocol,
        requestedBy,
        message: `porta ${first.hostPort}/${first.protocol} solicitada ${group.length} vezes no mesmo lote por ${requestedBy.join(', ')}.`,
      });
    }

    if (destination.has(key)) {
      const sortedOwners = [...owners].sort();
      const ownerText =
        sortedOwners.length === 0 ? 'dono não informado' : sortedOwners.join(', ');
      blockers.push({
        code: 'destination-conflict',
        hostPort: first.hostPort,
        protocol: first.protocol,
        requestedBy: uniqueStrings(requestedBy),
        destinationOwners: sortedOwners,
        message: `porta ${first.hostPort}/${first.protocol} já publicada ou ocupada no destino (${ownerText}); o conflito independe do bind e do dono.`,
      });
    }
  }
}

function comparePublications(a: StackPortPublication, b: StackPortPublication): number {
  if (a.hostPort !== b.hostPort) return a.hostPort - b.hostPort;
  if (a.protocol !== b.protocol) return a.protocol.localeCompare(b.protocol);
  if (a.service !== b.service) return a.service.localeCompare(b.service);
  return a.index - b.index;
}

function portKey(hostPort: number, protocol: PortProtocol): string {
  return `${hostPort}/${protocol}`;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
