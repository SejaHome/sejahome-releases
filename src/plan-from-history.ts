/**
 * Planejamento standard a partir do histórico vivo.
 *
 * Recebe o `HistoryStore` já aberto pelo chamador autorizado e a entrada de
 * `resolveStandard` sem `records`. Lê a cadeia verificada (`verify`) e a
 * converte para o formato `{ digest, event }` exigido pela resolução, sem
 * reler transporte, gravar, publicar ou promover. A validação de produto,
 * commit, data e overrides continua inteiramente em `resolveStandard`.
 */
import { digestOf, type HistoryRecord, type HistoryStore } from './history.js';
import {
  StandardResolutionError,
  resolveStandard,
  type StandardResolution,
  type StandardResolutionInput,
} from './standard-resolution.js';

/** Entrada da resolução sem os registros: o histórico vem do `store`. */
export type PlanFromHistoryInput = Omit<StandardResolutionInput, 'records'>;

/**
 * Verifica o histórico do produto e resolve a versão/candidate standard.
 * Função somente leitura: não grava, não publica e não promove.
 */
export async function planFromHistory(
  store: HistoryStore,
  input: PlanFromHistoryInput,
): Promise<StandardResolution> {
  if (typeof store?.verify !== 'function') {
    throw new StandardResolutionError('store deve ser um HistoryStore com verify()');
  }
  if (store.product !== input.product) {
    throw new StandardResolutionError(
      `produto do histórico (${store.product}) diverge do produto informado (${input.product})`,
    );
  }
  const events = await store.verify();
  const records: HistoryRecord[] = events.map((event) => ({
    digest: digestOf(event),
    event,
  }));
  return resolveStandard({ ...input, records });
}
