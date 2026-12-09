/**
 * Histórico oficial por produto sobre armazenamento condicional.
 *
 * O transporte só precisa oferecer leitura e escrita condicional. A
 * imutabilidade lógica é responsabilidade deste contrato: registros são
 * criados apenas por chave endereçada pelo próprio digest e o cursor avança
 * somente por CAS. Nada aqui abre conexão ou lê configuração de ambiente.
 */
import { createHash } from 'node:crypto';

export const HISTORY_SCHEMA = 1;

export const HISTORY_KINDS = [
  'reserve',
  'artifacts-verified',
  'candidate-published',
  'homologated',
  'final-authorized',
  'final-published',
  'failed',
] as const;

export type HistoryKind = (typeof HISTORY_KINDS)[number];

export type HistoryArtifact = {
  readonly kind: string;
  readonly name: string;
  readonly uri?: string;
  readonly digest: string;
};

export type HistoryAuthorization = {
  readonly reference: string;
  readonly candidateDigest: string;
};

export type HistoryEvent = {
  readonly schema: typeof HISTORY_SCHEMA;
  readonly product: string;
  readonly revision: number;
  readonly previous: string | null;
  readonly operationId: string;
  readonly kind: HistoryKind;
  readonly version: string;
  readonly sourceCommit: string;
  readonly artifacts: readonly HistoryArtifact[];
  readonly at: string;
  readonly authorization?: HistoryAuthorization;
};

export type HistoryHead = {
  readonly schema: typeof HISTORY_SCHEMA;
  readonly product: string;
  readonly revision: number;
  readonly record: string;
  readonly updatedAt: string;
};

export type HistoryRecord = {
  readonly digest: string;
  readonly event: HistoryEvent;
};

export type StoredObject = {
  readonly data: Buffer;
  readonly etag: string;
};

/** Leitura e escrita condicional; implementações reais usam S3, testes usam memória. */
export interface ConditionalStore {
  get(key: string): Promise<StoredObject | null>;
  putIfAbsent(key: string, data: Buffer): Promise<StoredObject | 'exists'>;
  putIfMatch(key: string, data: Buffer, etag: string): Promise<StoredObject | 'conflict'>;
}

export class HistoryError extends Error {
  override readonly name: string = 'HistoryError';
}

export class HistoryConflictError extends HistoryError {
  override readonly name = 'HistoryConflictError';

  constructor(message: string, readonly current: HistoryHead | null) {
    super(message);
  }
}

export class HistoryIntegrityError extends HistoryError {
  override readonly name = 'HistoryIntegrityError';
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const PRODUCT = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const OPERATION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (value === undefined) throw new HistoryIntegrityError('valor indefinido no registro');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
}

export function digestOf(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
}

export function headKey(product: string): string {
  return `releases-v1/${checkedProduct(product)}/head.json`;
}

export function recordKey(product: string, digest: string): string {
  if (!DIGEST.test(digest)) throw new HistoryIntegrityError(`digest inválido: ${digest}`);
  return `releases-v1/${checkedProduct(product)}/records/${digest}.json`;
}

function checkedProduct(product: string): string {
  if (!PRODUCT.test(product)) throw new HistoryError(`produto inválido: ${product}`);
  return product;
}

function assertEvent(event: HistoryEvent, label: string): void {
  if (event.schema !== HISTORY_SCHEMA) throw new HistoryIntegrityError(`${label}: schema inválido`);
  checkedProduct(event.product);
  if (!Number.isInteger(event.revision) || event.revision < 1) {
    throw new HistoryIntegrityError(`${label}: revisão inválida`);
  }
  if (event.previous !== null && !DIGEST.test(event.previous)) {
    throw new HistoryIntegrityError(`${label}: previous inválido`);
  }
  if (!OPERATION.test(event.operationId)) throw new HistoryIntegrityError(`${label}: operationId inválido`);
  if (!HISTORY_KINDS.includes(event.kind)) throw new HistoryIntegrityError(`${label}: kind inválido`);
  if (!event.version || event.version.length > 80) throw new HistoryIntegrityError(`${label}: version inválida`);
  if (!COMMIT.test(event.sourceCommit)) throw new HistoryIntegrityError(`${label}: sourceCommit inválido`);
  if (!TIMESTAMP.test(event.at)) throw new HistoryIntegrityError(`${label}: at inválido`);
  if (!Array.isArray(event.artifacts)) throw new HistoryIntegrityError(`${label}: artifacts inválido`);
  if (event.authorization !== undefined) {
    if (!event.authorization.reference.trim() || !DIGEST.test(event.authorization.candidateDigest)) {
      throw new HistoryIntegrityError(`${label}: authorization inválida`);
    }
  }
  const names = new Set<string>();
  for (const artifact of event.artifacts) {
    if (!artifact.kind || !artifact.name || !DIGEST.test(artifact.digest)) {
      throw new HistoryIntegrityError(`${label}: artefato inválido`);
    }
    if (artifact.uri !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/.test(artifact.uri)) {
      throw new HistoryIntegrityError(`${label}: uri inválida`);
    }
    const key = `${artifact.kind}:${artifact.name}`;
    if (names.has(key)) throw new HistoryIntegrityError(`${label}: artefato duplicado ${key}`);
    names.add(key);
  }
}

function parseEvent(raw: Buffer, label: string): HistoryEvent {
  let value: unknown;
  try {
    value = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HistoryIntegrityError(`${label}: JSON inválido`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HistoryIntegrityError(`${label}: registro deve ser objeto`);
  }
  const event = value as HistoryEvent;
  assertEvent(event, label);
  return event;
}

function parseHead(raw: Buffer, product: string): HistoryHead {
  let value: unknown;
  try {
    value = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HistoryIntegrityError('head: JSON inválido');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HistoryIntegrityError('head: registro deve ser objeto');
  }
  const head = value as HistoryHead;
  if (head.schema !== HISTORY_SCHEMA || head.product !== product
    || !Number.isInteger(head.revision) || head.revision < 1
    || !DIGEST.test(head.record) || !TIMESTAMP.test(head.updatedAt)) {
    throw new HistoryIntegrityError('head: conteúdo inválido');
  }
  return head;
}

export type CommitInput = {
  /** Revisão lida antes da operação; 0 quando o produto ainda não tem head. */
  readonly expectedRevision: number;
  readonly operationId: string;
  readonly kind: HistoryKind;
  readonly version: string;
  readonly sourceCommit: string;
  readonly artifacts: readonly HistoryArtifact[];
  readonly authorization?: HistoryAuthorization;
};

export type CommitResult = {
  readonly record: HistoryRecord;
  readonly head: HistoryHead;
  readonly etag: string;
  /** false quando a mesma operação já havia sido confirmada. */
  readonly created: boolean;
};

export class HistoryStore {
  readonly product: string;

  constructor(
    private readonly store: ConditionalStore,
    product: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    checkedProduct(product);
    this.product = product;
  }


  async readHead(): Promise<{ head: HistoryHead; etag: string } | null> {
    const stored = await this.store.get(headKey(this.product));
    if (!stored) return null;
    return { head: parseHead(stored.data, this.product), etag: stored.etag };
  }

  async readRecord(digest: string): Promise<HistoryEvent> {
    const stored = await this.store.get(recordKey(this.product, digest));
    if (!stored) throw new HistoryIntegrityError(`registro ausente: ${digest}`);
    const event = parseEvent(stored.data, `registro ${digest}`);
    if (digestOf(event) !== digest) throw new HistoryIntegrityError(`digest não corresponde ao registro ${digest}`);
    if (event.product !== this.product) throw new HistoryIntegrityError('produto divergente no registro');
    return event;
  }

  async commit(input: CommitInput): Promise<CommitResult> {
    if (!OPERATION.test(input.operationId)) throw new HistoryError('operationId inválido');
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
      throw new HistoryError('expectedRevision inválida');
    }
    const target = input.expectedRevision + 1;
    const current = await this.readHead();
    const actual = current?.head.revision ?? 0;
    if (actual < input.expectedRevision) {
      throw new HistoryConflictError('head regrediu ou não corresponde à revisão esperada', current?.head ?? null);
    }
    if (actual >= target) {
      return this.recover(input, current, target);
    }
    const previous = current?.head.record ?? null;
    const event: HistoryEvent = {
      schema: HISTORY_SCHEMA,
      product: this.product,
      revision: target,
      previous,
      operationId: input.operationId,
      kind: input.kind,
      version: input.version,
      sourceCommit: input.sourceCommit,
      artifacts: [...input.artifacts].sort(compareArtifacts),
      at: timestamp(this.now()),
      ...(input.authorization ? { authorization: input.authorization } : {}),
    };
    assertEvent(event, 'novo registro');
    const digest = digestOf(event);
    const data = Buffer.from(`${canonical(event)}\n`);
    const record = await this.store.putIfAbsent(recordKey(this.product, digest), data);
    if (record === 'exists') {
      const existing = await this.readRecord(digest);
      if (digestOf(existing) !== digest) throw new HistoryIntegrityError('registro imutável divergiu');
    }
    const head: HistoryHead = {
      schema: HISTORY_SCHEMA,
      product: this.product,
      revision: target,
      record: digest,
      updatedAt: timestamp(this.now()),
    };
    const headData = Buffer.from(`${canonical(head)}\n`);
    const advanced = current
      ? await this.store.putIfMatch(headKey(this.product), headData, current.etag)
      : await this.store.putIfAbsent(headKey(this.product), headData);
    if (advanced === 'conflict' || advanced === 'exists') {
      const latest = await this.readHead();
      if (latest?.head.revision === target && latest.head.record === digest) {
        return { record: { digest, event }, head: latest.head, etag: latest.etag, created: false };
      }
      throw new HistoryConflictError('cursor avançado por outra operação', latest?.head ?? null);
    }
    return { record: { digest, event }, head, etag: advanced.etag, created: true };
  }

  private async recover(input: CommitInput, current: { head: HistoryHead; etag: string } | null,
    target: number): Promise<CommitResult> {
    if (!current || current.head.revision !== target) {
      throw new HistoryConflictError('histórico avançou além da operação', current?.head ?? null);
    }
    const event = await this.readRecord(current.head.record);
    if (event.operationId !== input.operationId || event.kind !== input.kind
      || event.version !== input.version || event.sourceCommit !== input.sourceCommit
      || canonical(event.artifacts) !== canonical([...input.artifacts].sort(compareArtifacts))
      || canonical(event.authorization ?? null) !== canonical(input.authorization ?? null)) {
      throw new HistoryConflictError('revisão já usada por outra operação', current.head);
    }
    return { record: { digest: current.head.record, event }, head: current.head,
      etag: current.etag, created: false };
  }

  /** Caminho do head até a primeira revisão; falha em qualquer elo divergente. */
  async verify(limit = 1000): Promise<HistoryEvent[]> {
    const current = await this.readHead();
    if (!current) return [];
    const events: HistoryEvent[] = [];
    let digest: string | null = current.head.record;
    let revision = current.head.revision;
    while (digest !== null) {
      if (events.length >= limit) throw new HistoryIntegrityError('limite de verificação excedido');
      const event = await this.readRecord(digest);
      if (event.revision !== revision) throw new HistoryIntegrityError('revisão fora de ordem');
      events.push(event);
      if (event.previous === null) {
        if (revision !== 1) throw new HistoryIntegrityError('primeiro registro não é a revisão 1');
        break;
      }
      digest = event.previous;
      revision -= 1;
    }
    return events.reverse();
  }

  async findOperation(operationId: string): Promise<HistoryEvent | null> {
    const events = await this.verify();
    return events.find((event) => event.operationId === operationId) ?? null;
  }
}

export function compareArtifacts(a: HistoryArtifact, b: HistoryArtifact): number {
  const left = `${a.kind}:${a.name}`;
  const right = `${b.kind}:${b.name}`;
  if (left !== right) return left < right ? -1 : 1;
  if (a.digest !== b.digest) return a.digest < b.digest ? -1 : 1;
  return 0;
}

/** Confere se dois conjuntos descrevem exatamente os mesmos artefatos. */
export function sameArtifacts(a: readonly HistoryArtifact[], b: readonly HistoryArtifact[]): boolean {
  return canonical([...a].sort(compareArtifacts)) === canonical([...b].sort(compareArtifacts));
}

function timestamp(date: Date): string {
  if (Number.isNaN(date.getTime())) throw new HistoryError('data inválida');
  return date.toISOString();
}
