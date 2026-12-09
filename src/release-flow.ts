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

  /** MAIN: valida a autorização contra o candidate e registra a versão final com os mesmos digests. */
  async promote(input: PromotionInput): Promise<CommitResult> {
    const chain = await this.history.verify();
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
    const head = await this.history.readHead();
    if (!head) throw new ReleaseFlowError('histórico sem head');
    return this.history.commit({
      expectedRevision: head.head.revision,
      operationId: `final:${digestOf({ reference: input.authorization.reference }).slice(7, 23)}`,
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
