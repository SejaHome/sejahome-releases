/**
 * Ligação entre o candidato registrado e a promoção final.
 *
 * A autorização é um fato externo já verificado pelo chamador (GitHub). Aqui
 * só se confere que ela se refere ao candidate, ao commit e ao conjunto exato
 * de artefatos, e que a versão final pode ser promovida na data informada.
 */
import {
  sameArtifacts,
  type HistoryArtifact,
  type HistoryEvent,
  type HistoryRecord,
} from './history.js';
import {
  validateStablePromotion,
  type StateRecord,
} from './state-machine.js';

export type PromotionAuthorization = {
  /** Digest do registro candidate que o chamador verificou. */
  readonly candidateDigest: string;
  /** Commit integral associado ao candidate e à autorização. */
  readonly sourceCommit: string;
  /** Referência opaca da evidência de autorização (PR, review ou evento). */
  readonly reference: string;
  readonly artifacts: readonly HistoryArtifact[];
};

export type PromotionRequest = {
  readonly candidate: HistoryRecord;
  readonly authorization: PromotionAuthorization;
  /** Registro final já montado pelo chamador; só a identidade é validada aqui. */
  readonly stable: StateRecord;
  readonly now: Date;
};

export type PromotionPlan = {
  readonly version: string;
  readonly candidateDigest: string;
  readonly artifacts: readonly HistoryArtifact[];
};

export class PromotionError extends Error {
  override readonly name = 'PromotionError';
}

function identityList(artifacts: readonly { name: string; digest: string }[]): string {
  return JSON.stringify([...artifacts].map((item) => `${item.name}:${item.digest}`).sort());
}

function candidateState(event: HistoryEvent): StateRecord {
  return {
    state: 'CANDIDATE',
    product: event.product,
    version: event.version,
    commit: event.sourceCommit,
    artifacts: event.artifacts.map((artifact) => ({ name: artifact.name, digest: artifact.digest })),
  };
}

export function validatePromotion(request: PromotionRequest): PromotionPlan {
  const { candidate, authorization, stable, now } = request;
  if (candidate.digest !== authorization.candidateDigest) {
    throw new PromotionError('autorização não aponta para este candidate');
  }
  if (candidate.event.kind !== 'candidate-published') {
    throw new PromotionError('registro não é um candidate publicado');
  }
  if (authorization.reference.trim() === '') {
    throw new PromotionError('referência da autorização ausente');
  }
  if (candidate.event.sourceCommit !== authorization.sourceCommit
    || stable.commit !== authorization.sourceCommit) {
    throw new PromotionError('commit diverge entre candidate, autorização e versão final');
  }
  if (!sameArtifacts(candidate.event.artifacts, authorization.artifacts)) {
    throw new PromotionError('conjunto de artefatos autorizado diverge do candidate');
  }
  if (identityList(candidate.event.artifacts) !== identityList(stable.artifacts)) {
    throw new PromotionError('versão final não conserva os artefatos do candidate');
  }
  try {
    validateStablePromotion(candidateState(candidate.event), stable, now);
  } catch (error) {
    throw new PromotionError(error instanceof Error ? error.message : 'promoção inválida');
  }
  return {
    version: stable.version,
    candidateDigest: candidate.digest,
    artifacts: candidate.event.artifacts,
  };
}
