/**
 * Manifesto de RC no armazenamento condicional (publicação QA).
 *
 * A chave é `manifests/<produto>/<versão>/release.yaml`, com a versão estrita
 * de publicação QA (`YYYY.MM.DD-rcNN`). A escrita usa apenas
 * `ConditionalStore.putIfAbsent`: o primeiro objeto vence e nunca é
 * sobrescrito. Reentrada com a mesma entrada só é aceita depois de reler o
 * objeto e comparar os bytes; qualquer divergência falha, mesmo que o YAML
 * seja semanticamente equivalente.
 *
 * O contrato existente (`validateManifest`) é a única autoridade de validação.
 * Este módulo não cria, completa nem reescreve `approval`: a RC pode chegar
 * pendente, mas quem chama fornece o conteúdo; nada é aprovado aqui. As chaves
 * de estados finais (`candidate`/`stable`) continuam exigindo aprovação no
 * próprio contrato e não são publicadas por este módulo.
 */
import { stringify } from 'yaml';

import type { ConditionalStore } from './history.js';
import { validateManifest, type ReleaseManifest } from './manifest.js';
import { formatVersion, parseVersion } from './version.js';

const PRODUCT = /^[a-z0-9][a-z0-9._-]{0,79}$/;

export class RcManifestError extends Error {
  override readonly name: string = 'RcManifestError';
}

export class RcManifestConflictError extends RcManifestError {
  override readonly name = 'RcManifestConflictError';
}

export type RcManifestWrite = {
  readonly key: string;
  readonly data: Buffer;
  readonly created: boolean;
};

/** Chave da RC publicável: versão estrita `YYYY.MM.DD-rcNN`, sem sufixo legado. */
export function rcManifestKey(product: string, version: string): string {
  if (!PRODUCT.test(product)) {
    throw new RcManifestError(`produto inválido: ${product}`);
  }
  let parsed: ReturnType<typeof parseVersion>;
  try {
    parsed = parseVersion(version);
  } catch {
    throw new RcManifestError(`versão inválida: ${version}`);
  }
  if (parsed.rc === null || formatVersion(parsed, 'strict') !== version) {
    throw new RcManifestError(
      `manifesto de RC exige versão estrita YYYY.MM.DD-rcNN: ${version}`,
    );
  }
  return `manifests/${product}/${version}/release.yaml`;
}

/**
 * Serialização determinística do manifesto já validado: chaves de mapa
 * ordenadas e sem quebra de linha automática. A mesma entrada produz os mesmos
 * bytes, que é o critério de reentrada.
 */
export function serializeRcManifest(manifest: ReleaseManifest): Buffer {
  return Buffer.from(
    stringify(manifest, { indent: 2, lineWidth: 0, sortMapEntries: true }),
    'utf8',
  );
}

export class RcManifestStore {
  constructor(private readonly transport: ConditionalStore) {}

  async store(raw: unknown, label = 'manifesto de RC'): Promise<RcManifestWrite> {
    const manifest = validateManifest(raw, { label });
    if (manifest.state !== 'rc') {
      throw new RcManifestError(
        `${label}: state deve ser rc; recebido ${manifest.state}`,
      );
    }
    const key = rcManifestKey(manifest.product, manifest.version);
    const data = serializeRcManifest(manifest);
    const written = await this.transport.putIfAbsent(key, data);
    if (written !== 'exists') {
      return { key, data, created: true };
    }
    const existing = await this.transport.get(key);
    if (existing === null) {
      throw new RcManifestError(`manifesto ausente após conflito: ${key}`);
    }
    if (!existing.data.equals(data)) {
      throw new RcManifestConflictError(
        `bytes divergentes na chave ${key}; a reentrada só aceita conteúdo idêntico`,
      );
    }
    return { key, data: existing.data, created: false };
  }
}
