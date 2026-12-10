/**
 * Fluxo de release: PR, candidato em QA e promoção em MAIN.
 *
 * Reutiliza HistoryStore (CAS/idempotência), a validação de promoção e o
 * transporte condicional. Não publica artefatos por conta própria: o chamador
 * entrega o conjunto já verificado e, na promoção, a autorização já conferida.
 */
import {
  HistoryStore,
  digestOf,
  sameArtifacts,
  type CommitResult,
  type HistoryArtifact,
  type HistoryEvent,
  type HistoryRecord,
} from './history.js';
import {
  validatePromotion,
  type PromotionAuthorization,
} from './promotion.js';
import type { StateRecord } from './state-machine.js';

export type CandidateInput = {
  readonly version: string;
  readonly sourceCommit: string;
  readonly operationId: string;
  readonly artifacts: readonly HistoryArtifact[];
  /** Verificação local/do bundle antes do registro; não publica por si só. */
  readonly verify?: () => Promise<void>;
};

export type PromotionInput = {
  readonly candidateDigest: string;
  readonly authorization: PromotionAuthorization;
  readonly stable: StateRecord;
  readonly now?: Date;
};

export class ReleaseFlowError extends Error {
  override readonly name = 'ReleaseFlowError';
}

/** Identidade mínima (nome:digest) usada para reconhecer a mesma versão final. */
function sameIdentity(
  stored: readonly HistoryArtifact[],
  stable: readonly { name: string; digest: string }[],
): boolean {
  const left = stored.map((artifact) => `${artifact.name}:${artifact.digest}`).sort();
  const right = stable.map((artifact) => `${artifact.name}:${artifact.digest}`).sort();
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

/** Confere se a referência de autorização já registrada descreve exatamente este pedido. */
function samePromotion(event: HistoryEvent, input: PromotionInput): boolean {
  return event.kind === 'final-published'
    && event.authorization?.reference === input.authorization.reference
    && event.authorization.candidateDigest === input.candidateDigest
    && event.version === input.stable.version
    && event.sourceCommit === input.stable.commit
    && sameArtifacts(event.artifacts, input.authorization.artifacts)
    && sameIdentity(event.artifacts, input.stable.artifacts);
}

export class ReleaseFlow {
  constructor(private readonly history: HistoryStore,
    private readonly now: () => Date = () => new Date()) {}

  /** Produto do histórico ligado a este fluxo; nunca cruze stores de produtos distintos. */
  get product(): string {
    return this.history.product;
  }

  /**
   * QA: verifica e registra o candidato; não altera versão final nem publica artefato real.
   *
   * Idempotência é por `operationId` (version+commit no chamador): uma repetição
   * exata devolve o registro existente sem re-verificar nem criar revisão nova.
   * Mesma operação com identidade ou conjunto divergente é conflito.
   */
  async candidate(input: CandidateInput): Promise<CommitResult> {
    const replay = await this.history.findOperation(input.operationId);
    if (replay) {
      if (replay.kind !== 'candidate-published'
        || replay.version !== input.version
        || replay.sourceCommit !== input.sourceCommit
        || !sameArtifacts(replay.artifacts, input.artifacts)) {
        throw new ReleaseFlowError('operação já registrada com identidade divergente');
      }
      const current = await this.history.readHead();
      if (!current) throw new ReleaseFlowError('histórico sem head para operação já registrada');
      return {
        record: { digest: digestOf(replay), event: replay },
        head: current.head,
        etag: current.etag,
        created: false,
      };
    }
    if (input.verify) await input.verify();
    const head = await this.history.readHead();
    return this.history.commit({
      expectedRevision: head?.head.revision ?? 0,
      operationId: input.operationId,
      kind: 'candidate-published',
      version: input.version,
      sourceCommit: input.sourceCommit,
      artifacts: input.artifacts,
    });
  }

  /**
   * MAIN: valida a autorização contra o candidate e registra a versão final com os mesmos digests.
   *
   * Idempotência é pela referência da autorização: uma repetição exata devolve
   * o final já registrado sem criar revisão nova. A mesma referência usada para
   * outro candidate, versão, commit ou conjunto de artefatos é conflito.
   */
  async promote(input: PromotionInput): Promise<CommitResult> {
    const operationId = `final:${digestOf({ reference: input.authorization.reference }).slice(7, 23)}`;
    // Cursor lido antes do lookup: o CAS do commit usa o mesmo snapshot que
    // originou a decisão; avanço concorrente falha fechado em vez de duplicar.
    const head = await this.history.readHead();
    const chain = await this.history.verify();
    const replay = chain.find((item) => item.operationId === operationId) ?? null;
    if (replay && !samePromotion(replay, input)) {
      throw new ReleaseFlowError('referência de autorização já usada por pedido divergente');
    }
    const event = chain.find((item) => digestOf(item) === input.candidateDigest);
    if (!event) throw new ReleaseFlowError('candidate não pertence ao histórico confirmado');
    const candidate: HistoryRecord = { digest: input.candidateDigest, event };
    let plan: ReturnType<typeof validatePromotion>;
    try {
      plan = validatePromotion({
        candidate,
        authorization: input.authorization,
        stable: input.stable,
        now: input.now ?? this.now(),
      });
    } catch (error) {
      throw new ReleaseFlowError(error instanceof Error ? error.message : 'promoção inválida');
    }
    if (replay) {
      const current = await this.history.readHead();
      if (!current) throw new ReleaseFlowError('histórico sem head para promoção já registrada');
      return {
        record: { digest: digestOf(replay), event: replay },
        head: current.head,
        etag: current.etag,
        created: false,
      };
    }
    return this.history.commit({
      expectedRevision: head?.head.revision ?? 0,
      operationId,
      kind: 'final-published',
      version: plan.version,
      sourceCommit: input.stable.commit,
      artifacts: plan.artifacts,
      authorization: {
        reference: input.authorization.reference,
        candidateDigest: input.candidateDigest,
      },
    });
  }
}
