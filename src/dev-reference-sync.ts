/**
 * Reconciliação da referência DEV após candidate/final e na reentrada de worker.
 *
 * A referência DEV é a última publicação oficial conhecida (candidate
 * publicado ou final publicado), gravada em `devReference` do `version.json`
 * local. Ela não é a identidade instalada: ambiente, versão, commit e
 * artefatos do worker permanecem intactos; somente `devReference` muda.
 *
 * Este módulo não faz rede, build, restart, deploy nem polling. Ele:
 * - lê o histórico por um adaptador injetado (`DevHistorySource`), reutilizando
 *   a cadeia verificada de `HistoryStore`;
 * - percorre os workers sequencialmente, cada um com seu adaptador de lock
 *   exclusivo do destino e seu adaptador de metadado local;
 * - adquire no máximo um lock por destino, sempre liberando o próprio lock;
 * - relê o histórico já dentro do lock, imediatamente antes de comparar/gravar:
 *   uma chamada que esperou o lock nunca aplica uma referência anterior à que o
 *   dono anterior do lock acabou de gravar (sem corrida de sobrescrita antiga);
 * - trata lock ocupado, releitura do histórico ou worker indisponível como
 *   pendência reportada, sem
 *   lançar erro e sem invalidar a publicação já registrada. A próxima chamada
 *   (novo evento ou reentrada do worker) reconcilia pelo histórico e recupera.
 *
 * Pontos de ligação (fora deste módulo, sem alterar checkouts nem fluxo):
 * 1. Após `ReleaseFlow.candidate` confirmar `candidate-published`, o chamador
 *    autorizado executa `synchronizeDevReferences` com o mesmo `HistoryStore`;
 * 2. Após `ReleaseFlow.promote` confirmar `final-published`, idem;
 * 3. Na reentrada/registro de um worker, executar a mesma função: ela relê o
 *    histórico e o metadado local e grava a referência somente se divergir.
 *
 * O lock real deve ser o lock único do destino já usado pela instalação (o
 * mesmo dos demais chamadores), injetado aqui; este módulo não cria lock
 * paralelo nem arquivo de lock.
 *
 * A leitura inicial do histórico serve apenas para validar o produto e evitar
 * lock quando não há publicação oficial; a referência efetivamente gravada é
 * sempre a relida sob o lock de cada destino.
 */
import { existsSync } from 'node:fs';

import {
  digestOf,
  type HistoryArtifact,
  type HistoryEvent,
  type HistoryStore,
} from './history.js';
import {
  readInstalledVersion,
  updateDevReference,
  type DevReference,
  type InstalledArtifact,
  type InstalledVersion,
} from './installed-version.js';

/** Eventos de publicação que atualizam a referência DEV (RC e final). */
export const DEV_REFERENCE_EVENT_KINDS = ['candidate-published', 'final-published'] as const;

export type DevReferenceEventKind = (typeof DEV_REFERENCE_EVENT_KINDS)[number];

/** Última publicação oficial derivada do histórico. */
export type DevHistoryReference = {
  readonly product: string;
  readonly kind: DevReferenceEventKind;
  readonly revision: number;
  /** Digest do registro no histórico; identifica o evento reconciliado. */
  readonly record: string;
  readonly version: string;
  readonly commit: string;
  readonly artifacts: readonly InstalledArtifact[];
};

/** Leitura do histórico oficial; testes injetam uma implementação em memória. */
export interface DevHistorySource {
  readonly product: string;
  latestReference(): Promise<DevHistoryReference | null>;
}

/**
 * Adaptador do histórico existente: percorre a cadeia verificada e devolve o
 * último `candidate-published`/`final-published`. Eventos posteriores, como
 * `failed`, não apagam a última publicação válida.
 */
export function createHistoryDevSource(history: HistoryStore): DevHistorySource {
  const eventKinds = new Set<string>(DEV_REFERENCE_EVENT_KINDS);
  return {
    product: history.product,
    async latestReference(): Promise<DevHistoryReference | null> {
      const events = await history.verify();
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (event !== undefined && eventKinds.has(event.kind)) return historyReference(event);
      }
      return null;
    },
  };
}

/** Leitura/escrita do metadado local; a escrita preserva a identidade instalada. */
export interface DevMetadataAccess {
  /** `null` quando o worker ainda não tem `version.json`. */
  read(): InstalledVersion | null;
  /** Grava somente `devReference`; nunca cria identidade nem instalação. */
  write(reference: DevReference): void;
}

/**
 * Adaptador padrão sobre `installed-version.ts`. A leitura é dinâmica e a
 * escrita usa `updateDevReference` (atômica, exige `environment: dev`).
 */
export function fileDevMetadata(file: string): DevMetadataAccess {
  return {
    read: () => (existsSync(file) ? readInstalledVersion(file) : null),
    write: (reference) => {
      updateDevReference(file, reference);
    },
  };
}

/** Lock único do destino, fornecido pelo chamador autorizado (nunca criado aqui). */
export type DestinationLockHandle = {
  release(): Promise<void> | void;
};

export interface DestinationLock {
  /** `null` quando o lock está ocupado; erro quando o destino está indisponível. */
  acquire(): Promise<DestinationLockHandle | null>;
}

export type DevSyncWorker = {
  readonly id: string;
  readonly lock: DestinationLock;
  readonly metadata: DevMetadataAccess;
};

export type DevSyncReason =
  | 'no-official'
  | 'lock-busy'
  | 'worker-unavailable'
  | 'metadata-absent'
  | 'not-dev'
  | 'write-failed'
  | 'release-failed';

export type DevSyncStatus = 'updated' | 'unchanged' | 'pending' | 'skipped';

export type DevSyncOutcome = {
  readonly worker: string;
  readonly status: DevSyncStatus;
  readonly reason?: DevSyncReason;
  readonly detail?: string;
};

export type DevSyncReport = {
  readonly product: string;
  /** Última publicação oficial usada na reconciliação; `null` sem histórico publicável. */
  readonly target: DevHistoryReference | null;
  readonly outcomes: readonly DevSyncOutcome[];
  /** Workers que ficaram pendentes; a publicação não é afetada por eles. */
  readonly pending: readonly string[];
};

export type DevSyncOptions = {
  readonly product: string;
  readonly history: DevHistorySource;
  readonly workers: readonly DevSyncWorker[];
};

export class DevReferenceSyncError extends Error {
  override readonly name = 'DevReferenceSyncError';
}

/**
 * Reconcilia todos os workers configurados. Retorna um relatório; lock ocupado
 * ou worker indisponível vira `pending`, nunca rejeição. Deve ser chamada após
 * candidate/final e na reentrada de worker — cada chamada faz uma única
 * tentativa por destino, sem polling.
 *
 * O histórico é lido uma vez para validar o produto e decidir se há publicação
 * oficial; cada worker relê o histórico sob o próprio lock, de modo que a
 * referência gravada nunca é anterior à última publicada.
 */
export async function synchronizeDevReferences(options: DevSyncOptions): Promise<DevSyncReport> {
  validateOptions(options);
  const initial = await options.history.latestReference();
  if (initial !== null && initial.product !== options.product) {
    throw new DevReferenceSyncError(
      `histórico (${initial.product}) diverge do produto (${options.product})`,
    );
  }
  // Valida a projeção (artefatos, digests) antes de adquirir qualquer lock.
  if (initial !== null) toDevReference(initial);
  let target = initial;
  const outcomes: DevSyncOutcome[] = [];
  for (const worker of options.workers) {
    const result = await synchronizeWorker(worker, options, initial);
    outcomes.push(result.outcome);
    if (result.reference !== null) target = fresher(target, result.reference);
  }
  return {
    product: options.product,
    target,
    outcomes,
    pending: outcomes.filter((outcome) => outcome.status === 'pending').map((outcome) => outcome.worker),
  };
}

type WorkerSyncResult = {
  readonly outcome: DevSyncOutcome;
  /** Publicação efetivamente usada sob o lock; `null` quando não houve leitura. */
  readonly reference: DevHistoryReference | null;
};

async function synchronizeWorker(
  worker: DevSyncWorker,
  options: DevSyncOptions,
  initial: DevHistoryReference | null,
): Promise<WorkerSyncResult> {
  if (initial === null) {
    return {
      outcome: { worker: worker.id, status: 'skipped', reason: 'no-official' },
      reference: null,
    };
  }

  let handle: DestinationLockHandle | null;
  try {
    handle = await worker.lock.acquire();
  } catch (error) {
    return { outcome: pending(worker.id, 'worker-unavailable', messageOf(error)), reference: null };
  }
  if (handle === null) {
    return {
      outcome: pending(worker.id, 'lock-busy', 'lock do destino ocupado'),
      reference: null,
    };
  }

  let outcome: DevSyncOutcome = pending(
    worker.id,
    'worker-unavailable',
    'reconciliação interrompida antes de concluir',
  );
  let reference: DevHistoryReference | null = null;
  try {
    const result = await reconcileWithinLock(worker, options);
    outcome = result.outcome;
    reference = result.reference;
  } catch (error) {
    outcome = pending(worker.id, 'worker-unavailable', messageOf(error));
  } finally {
    try {
      await handle.release();
    } catch (error) {
      outcome = pending(worker.id, 'release-failed', messageOf(error));
    }
  }
  return { outcome, reference };
}

/**
 * Executa somente sob o lock do destino; não adquire outro lock. Relê o
 * histórico aqui — e não antes do lock — para não sobrescrever uma referência
 * mais nova gravada por quem detinha o lock anteriormente.
 */
async function reconcileWithinLock(
  worker: DevSyncWorker,
  options: DevSyncOptions,
): Promise<WorkerSyncResult> {
  let target: DevHistoryReference | null;
  try {
    target = await options.history.latestReference();
  } catch (error) {
    return {
      outcome: pending(worker.id, 'worker-unavailable', `releitura do histórico: ${messageOf(error)}`),
      reference: null,
    };
  }
  if (target === null) {
    return {
      outcome: { worker: worker.id, status: 'skipped', reason: 'no-official' },
      reference: null,
    };
  }
  if (target.product !== options.product) {
    throw new DevReferenceSyncError(
      `histórico (${target.product}) diverge do produto (${options.product}) na releitura`,
    );
  }
  const desired = toDevReference(target);

  let current: InstalledVersion | null;
  try {
    current = worker.metadata.read();
  } catch (error) {
    return {
      outcome: pending(worker.id, 'worker-unavailable', messageOf(error)),
      reference: target,
    };
  }
  if (current === null) {
    return {
      outcome: pending(worker.id, 'metadata-absent', 'version.json ausente; instalação não é criada aqui'),
      reference: target,
    };
  }
  if (current.environment !== 'dev') {
    return {
      outcome: pending(worker.id, 'not-dev', `ambiente ${current.environment} não aceita referência DEV`),
      reference: target,
    };
  }
  if (sameReference(current.devReference, desired)) {
    return { outcome: { worker: worker.id, status: 'unchanged' }, reference: target };
  }
  try {
    worker.metadata.write(desired);
  } catch (error) {
    return {
      outcome: pending(worker.id, 'write-failed', messageOf(error)),
      reference: target,
    };
  }
  return { outcome: { worker: worker.id, status: 'updated' }, reference: target };
}

function validateOptions(options: DevSyncOptions): void {
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(options.product)) {
    throw new DevReferenceSyncError(`produto inválido: ${options.product}`);
  }
  if (options.history.product !== options.product) {
    throw new DevReferenceSyncError(
      `histórico (${options.history.product}) diverge do produto (${options.product})`,
    );
  }
  const ids = new Set<string>();
  for (const worker of options.workers) {
    if (worker.id.trim() === '') throw new DevReferenceSyncError('worker exige id não vazio');
    if (ids.has(worker.id)) throw new DevReferenceSyncError(`worker duplicado: ${worker.id}`);
    ids.add(worker.id);
  }
}

function historyReference(event: HistoryEvent): DevHistoryReference {
  return {
    product: event.product,
    kind: event.kind as DevReferenceEventKind,
    revision: event.revision,
    record: digestOf(event),
    version: event.version,
    commit: event.sourceCommit,
    artifacts: installedArtifacts(event.artifacts),
  };
}

/**
 * Projeta os artefatos do histórico no formato local. O metadado local não
 * guarda `kind`; portanto nomes repetidos só são aceitos com o mesmo digest.
 */
function installedArtifacts(artifacts: readonly HistoryArtifact[]): InstalledArtifact[] {
  const seen = new Map<string, string>();
  const result: InstalledArtifact[] = [];
  for (const artifact of artifacts) {
    const previous = seen.get(artifact.name);
    if (previous !== undefined) {
      if (previous === artifact.digest) continue;
      throw new DevReferenceSyncError(
        `artefato ${artifact.name} aparece com digests divergentes no histórico`,
      );
    }
    seen.set(artifact.name, artifact.digest);
    result.push({ name: artifact.name, digest: artifact.digest });
  }
  return result;
}

function toDevReference(target: DevHistoryReference): DevReference {
  return {
    version: target.version,
    commit: target.commit,
    artifacts: target.artifacts.map((artifact) => ({ ...artifact })),
  };
}

/**
 * Escolhe a publicação mais recente entre duas leituras. O `revision` é
 * monotônico no histórico; empate mantém a referência corrente.
 */
function fresher(
  current: DevHistoryReference | null,
  candidate: DevHistoryReference,
): DevHistoryReference {
  if (current === null) return candidate;
  return candidate.revision > current.revision ? candidate : current;
}

function sameReference(
  current: DevReference | null | undefined,
  desired: DevReference,
): boolean {
  if (current === null || current === undefined) return false;
  return current.version === desired.version
    && current.commit === desired.commit
    && canonicalArtifacts(current.artifacts) === canonicalArtifacts(desired.artifacts);
}

function canonicalArtifacts(artifacts: readonly InstalledArtifact[]): string {
  return artifacts
    .map((artifact) => `${artifact.name}\u0000${artifact.digest}`)
    .sort()
    .join('\u0001');
}

function pending(worker: string, reason: DevSyncReason, detail: string): DevSyncOutcome {
  return { worker, status: 'pending', reason, detail };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
