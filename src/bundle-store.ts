/**
 * Bundle candidato no MinIO: chave aprovada e verificação por hash.
 *
 * O transporte é o mesmo contrato condicional do histórico (`ConditionalStore`),
 * então o `S3ConditionalStore` existente é reutilizado sem novo cliente S3.
 * A chave é endereçada pelo SHA-256 do conteúdo, e a escrita usa somente
 * `If-None-Match: *`: repetir o mesmo bundle nunca sobrescreve. A reentrada só
 * é aceita depois de reler o objeto e conferir o hash. Não há exclusão,
 * listagem nem leitura de ambiente neste módulo.
 *
 * A referência devolvida é independente de versão, release ou histórico; ela
 * descreve apenas o objeto imutável que outros registros podem apontar.
 */
import { createHash } from 'node:crypto';

import type { ConditionalStore, StoredObject } from './history.js';

const PRODUCT = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const DIGEST = /^sha256:([0-9a-f]{64})$/;

export class BundleStoreError extends Error {
  override readonly name: string = 'BundleStoreError';
}

export class BundleIntegrityError extends BundleStoreError {
  override readonly name: string = 'BundleIntegrityError';
}

/** Referência ao objeto publicado, independente de versão/release. */
export type BundleReference = {
  readonly product: string;
  readonly key: string;
  readonly digest: string;
  readonly size: number;
};

export type StoredBundle = {
  readonly reference: BundleReference;
  readonly created: boolean;
};

export function bundleDigest(data: Buffer): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

/** Chave aprovada: `artifacts/<produto>/bundles/sha256/<hex>.tar`. */
export function bundleKey(product: string, digest: string): string {
  const name = checkedProduct(product);
  const hex = checkedDigest(digest);
  return `artifacts/${name}/bundles/sha256/${hex}.tar`;
}

export function bundleReference(product: string, digest: string, size: number): BundleReference {
  const key = bundleKey(product, digest);
  if (!Number.isInteger(size) || size < 0) throw new BundleStoreError('tamanho de bundle inválido');
  return { product, key, digest, size };
}

export class CandidateBundleStore {
  constructor(
    private readonly transport: ConditionalStore,
    private readonly product: string,
  ) {
    checkedProduct(product);
  }

  /**
   * Grava o bundle com PUT condicional. Se o objeto já existir, relê e confere
   * o hash antes de devolver `created: false`; conteúdo divergente falha.
   */
  async store(data: Buffer, expectedDigest?: string): Promise<StoredBundle> {
    if (data.length === 0) throw new BundleStoreError('bundle vazio');
    const digest = bundleDigest(data);
    if (expectedDigest !== undefined) {
      checkedDigest(expectedDigest);
      if (expectedDigest !== digest) {
        throw new BundleIntegrityError('conteúdo não corresponde ao digest informado');
      }
    }
    const key = bundleKey(this.product, digest);
    const written = await this.transport.putIfAbsent(key, data);
    if (written !== 'exists') {
      return { reference: bundleReference(this.product, digest, data.length), created: true };
    }
    const existing = await this.readVerified(key, digest);
    return { reference: bundleReference(this.product, digest, existing.data.length), created: false };
  }

  /** Relê o objeto publicado e exige que o SHA-256 do conteúdo corresponda à chave. */
  async verify(digest: string): Promise<BundleReference> {
    const key = bundleKey(this.product, digest);
    const stored = await this.readVerified(key, digest);
    return bundleReference(this.product, digest, stored.data.length);
  }

  private async readVerified(key: string, digest: string): Promise<StoredObject> {
    const stored = await this.transport.get(key);
    if (!stored) throw new BundleIntegrityError(`bundle ausente: ${key}`);
    if (bundleDigest(stored.data) !== digest) {
      throw new BundleIntegrityError(`conteúdo do bundle diverge do digest: ${key}`);
    }
    return stored;
  }
}

function checkedProduct(product: string): string {
  if (!PRODUCT.test(product)) throw new BundleStoreError(`produto inválido: ${product}`);
  return product;
}

function checkedDigest(digest: string): string {
  const match = DIGEST.exec(digest);
  if (!match?.[1]) throw new BundleStoreError(`digest inválido: ${digest}`);
  return match[1];
}
