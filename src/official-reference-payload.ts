/**
 * Payload da última referência oficial pronta para transmissão via stdin.
 *
 * O consumidor é `cli/receive-official-reference.ts`, que lê exclusivamente um
 * único objeto JSON de stdin no formato `OfficialReferencePayload`
 * (`dev-reference-receiver.ts`), isto é, a própria `DevHistoryReference`.
 *
 * Este módulo não abre conexão, não lê configuração, não acessa disco por conta
 * própria e não conhece credencial, endpoint nem identidade DEV. Ele apenas
 * reutiliza a cadeia verificada de `HistoryStore` por meio de
 * `createHistoryDevSource(...).latestReference()` e serializa a publicação
 * resultante.
 *
 * A serialização projeta somente produto, kind, revisão, registro, versão,
 * commit e artefatos (`name`/`digest`). Nada além do contrato do receptor é
 * emitido, e campos internos do evento do histórico — como `previous`,
 * `operationId`, `authorization`, `uri` ou `at` — não vazam no payload.
 *
 * Histórico vazio (nenhuma publicação oficial) devolve `null`. Falhas da
 * cadeia verificada (registro divergente, armazenamento indisponível etc.) são
 * propagadas sem conversão, para que o chamador não transmita um payload que
 * não conseguiu provar.
 */
import {
  createHistoryDevSource,
  type DevHistoryReference,
} from './dev-reference-sync.js';
import type { HistoryStore } from './history.js';

/**
 * Serializa uma referência oficial no formato aceito pelo receptor. O retorno
 * é uma única linha JSON, sem segredo e sem quebra de linha final.
 */
export function serializeOfficialReference(reference: DevHistoryReference): string {
  return JSON.stringify({
    product: reference.product,
    kind: reference.kind,
    revision: reference.revision,
    record: reference.record,
    version: reference.version,
    commit: reference.commit,
    artifacts: reference.artifacts.map(({ name, digest }) => ({ name, digest })),
  });
}

/**
 * Gera o payload da última publicação oficial a partir da cadeia verificada do
 * `HistoryStore`. Retorna `null` quando ainda não há publicação oficial e
 * propaga qualquer erro da verificação do histórico.
 */
export async function latestOfficialReferencePayload(
  history: HistoryStore,
): Promise<string | null> {
  const reference = await createHistoryDevSource(history).latestReference();
  if (reference === null) return null;
  return serializeOfficialReference(reference);
}
