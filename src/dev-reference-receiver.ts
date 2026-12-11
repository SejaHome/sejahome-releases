/**
 * Receptor local da referência oficial de release para o DEV.
 *
 * O runner lê o histórico oficial e envia um payload autenticado; a 8020 não
 * lê MinIO, não recebe a credencial e não conhece endpoint. Este módulo é a
 * decisão central e pura do receptor: não faz I/O, não abre conexão, não cria
 * serviço nem credencial e não adquire lock. O lock do destino é injetado pelo
 * wrapper futuro, que também é responsável pela escrita atômica.
 *
 * Política de monotonicidade, sempre sob o mesmo lock do destino:
 * - revisão maior é aceita, independentemente de o conteúdo parecer mais novo
 *   ou mais antigo pela versão;
 * - revisão igual só é aceita como `unchanged` quando o registro e o conteúdo
 *   projetado são idênticos; qualquer divergência é recusada;
 * - revisão menor é recusada, mesmo que o conteúdo seja idêntico.
 *
 * `record` é o digest do registro no histórico e identifica o evento; a
 * comparação também confere a projeção (versão, commit e artefatos) para não
 * aceitar um payload que declare o mesmo registro com conteúdo diferente.
 *
 * Armazenamento mínimo: a referência oficial já vive em `devReference` do
 * `version.json`. A revisão e o registro persistidos pertencem ao mesmo
 * objeto, sem arquivo, journal ou serviço paralelo. Metadados DEV anteriores,
 * sem esses campos, entram como ausência de referência persistida. A próxima
 * rodada adiciona os campos ao schema existente e mantém a identidade
 * instalada intacta.
 *
 * Retomada idempotente: `unchanged` significa que a referência já foi
 * persistida; o wrapper ainda deve conferir/reparar a projeção pública, pois
 * uma tentativa anterior pode ter gravado a referência e falhado antes da
 * projeção. `accept` exige nova gravação da referência e da projeção.
 */
import type { DevHistoryReference } from './dev-reference-sync.js';
import type { DevReference, InstalledArtifact } from './installed-version.js';

/** Payload recebido do runner; não contém credencial, endpoint ou identidade DEV. */
export type OfficialReferencePayload = DevHistoryReference;

/**
 * Estado mínimo persistido junto de `devReference`: a revisão do histórico já
 * aplicada e o digest do registro correspondente.
 */
export type PersistedOfficialReference = DevReference & {
  readonly revision: number;
  readonly record: string;
};

export type OfficialReferenceDecision =
  | {
      readonly action: 'accept';
      readonly reason: 'initial' | 'newer';
      readonly revision: number;
      readonly record: string;
    }
  | {
      readonly action: 'unchanged';
      readonly reason: 'identical';
      readonly revision: number;
      readonly record: string;
    }
  | {
      readonly action: 'reject';
      readonly reason: 'stale';
      readonly persistedRevision: number;
      readonly incomingRevision: number;
    }
  | {
      readonly action: 'reject';
      readonly reason: 'divergent';
      readonly revision: number;
      readonly persistedRecord: string;
      readonly incomingRecord: string;
    };

export type OfficialReferenceDecisionInput = {
  /** `null` quando o DEV ainda não tem referência oficial persistida. */
  readonly persisted: PersistedOfficialReference | null;
  readonly incoming: OfficialReferencePayload;
};

export class OfficialReferenceDecisionError extends Error {
  override readonly name = 'OfficialReferenceDecisionError';
}

const RECORD = /^sha256:[0-9a-f]{64}$/;

/**
 * Decide somente a monotonicidade. O chamador deve manter o lock exclusivo do
 * destino entre a leitura de `persisted` e a escrita decorrente da decisão, e
 * validar que o produto do payload corresponde ao destino.
 */
export function decideOfficialReferenceUpdate(
  input: OfficialReferenceDecisionInput,
): OfficialReferenceDecision {
  const { persisted, incoming } = input;

  assertRevision(incoming.revision, 'incoming.revision');
  assertRecord(incoming.record, 'incoming.record');
  if (persisted !== null) {
    assertRevision(persisted.revision, 'persisted.revision');
    assertRecord(persisted.record, 'persisted.record');
  }

  if (persisted === null) {
    return accepted('initial', incoming);
  }

  if (incoming.revision < persisted.revision) {
    return {
      action: 'reject',
      reason: 'stale',
      persistedRevision: persisted.revision,
      incomingRevision: incoming.revision,
    };
  }

  if (incoming.revision > persisted.revision) {
    return accepted('newer', incoming);
  }

  if (incoming.record !== persisted.record || !sameContent(persisted, incoming)) {
    return {
      action: 'reject',
      reason: 'divergent',
      revision: incoming.revision,
      persistedRecord: persisted.record,
      incomingRecord: incoming.record,
    };
  }

  return {
    action: 'unchanged',
    reason: 'identical',
    revision: incoming.revision,
    record: incoming.record,
  };
}

function accepted(
  reason: 'initial' | 'newer',
  incoming: OfficialReferencePayload,
): OfficialReferenceDecision {
  return {
    action: 'accept',
    reason,
    revision: incoming.revision,
    record: incoming.record,
  };
}

function sameContent(
  persisted: PersistedOfficialReference,
  incoming: OfficialReferencePayload,
): boolean {
  return persisted.version === incoming.version
    && persisted.commit === incoming.commit
    && canonicalArtifacts(persisted.artifacts) === canonicalArtifacts(incoming.artifacts);
}

/** Compara o conjunto de artefatos sem depender da ordem do payload. */
function canonicalArtifacts(artifacts: readonly InstalledArtifact[]): string {
  return artifacts
    .map((artifact) => `${artifact.name}\u0000${artifact.digest}`)
    .sort()
    .join('\u0001');
}

function assertRevision(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new OfficialReferenceDecisionError(`${label} deve ser inteiro maior ou igual a 1`);
  }
}

function assertRecord(value: string, label: string): void {
  if (!RECORD.test(value)) {
    throw new OfficialReferenceDecisionError(
      `${label} deve ser um digest sha256 de 64 hexadecimais minúsculos`,
    );
  }
}
