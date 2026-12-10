/**
 * Fábrica programática dos adaptadores do fluxo oficial de release.
 *
 * Este módulo é o ponto de entrada para um chamador autorizado compor
 * `FlowAdapters` sem passar pela CLI. A configuração do transporte é injetada
 * explicitamente (inclusive credenciais); nada é lido de ambiente, arquivo,
 * plano ou workflow. Autorização de promoção e verificador de artefato
 * publicado também são explícitos: quando o chamador não os entrega, o
 * adaptador correspondente é omitido e o fluxo falha fechado.
 *
 * Construir o store não abre conexão: o `S3ConditionalStore` só faz rede na
 * primeira operação. Ativar CLI, workflow, deploy ou publicação continua fora
 * deste módulo.
 */
import type { DevSyncWorker } from '../src/dev-reference-sync.js';
import type { PublishedArtifactVerifier } from '../src/flow-callers.js';
import type { PromotionAuthorization } from '../src/promotion.js';
import type { S3ConditionalConfig } from '../src/s3-store.js';
import {
  s3ConditionalStore,
  type FlowAdapters,
  type FlowContext,
} from './release-platform.js';

/**
 * Composição explícita dos adaptadores oficiais. `store` carrega a
 * configuração S3 entregue pelo chamador; `authorization` e `verifyPublished`
 * são fontes externas já verificadas, nunca derivadas do plano.
 */
export type OfficialFlowAdapterConfig = {
  readonly store: S3ConditionalConfig;
  /** Autorização externa já verificada; ausente mantém a promoção fechada. */
  readonly authorization?: (context: FlowContext) => PromotionAuthorization | null;
  /** Verificador autorizado de artefato publicado; ausente recusa o candidate. */
  readonly verifyPublished?: (context: FlowContext) => PublishedArtifactVerifier | undefined;
  /** Destinos DEV entregues pelo chamador; ausente não reconcilia. */
  readonly devReference?: (context: FlowContext) => readonly DevSyncWorker[] | null;
  now?: () => Date;
  write?(text: string): void;
};

/**
 * Compõe os adaptadores reutilizando o transporte S3 e o contrato da CLI.
 * O store é construído uma única vez, de forma antecipada, para que
 * configuração inválida (incluindo credencial ausente) falhe antes de
 * qualquer registro e sem rede.
 */
export function createOfficialFlowAdapters(
  config: OfficialFlowAdapterConfig,
): FlowAdapters {
  const now = config.now ?? (() => new Date());
  const store = s3ConditionalStore(config.store, now);
  return {
    openStore: () => store,
    now,
    ...(config.authorization === undefined ? {} : { authorization: config.authorization }),
    ...(config.verifyPublished === undefined ? {} : { verifyPublished: config.verifyPublished }),
    ...(config.devReference === undefined ? {} : { devReference: config.devReference }),
    ...(config.write === undefined ? {} : { write: config.write }),
  };
}
