/**
 * Monta o plano candidate a partir do resultado já calculado.
 *
 * Recebe apenas identidade explícita (produto, versão candidate e commit de
 * origem) e os artefatos produzidos: o bundle local, com `file` para a
 * verificação por hash, e a imagem já publicada, identificada por digest e
 * locator. Não gera versão, não baixa, não publica e não registra nada.
 *
 * O plano declara, não autoriza: a saída passa por `parseCandidatePlan`, então
 * nenhum campo de autorização entra na estrutura e a decisão continua
 * inteiramente externa ao plano.
 */
import { parseCandidatePlan, type CandidatePlan } from './flow-callers.js';

/** Bundle produzido localmente; `file` é relativo ao diretório do bundle. */
export type StackCandidateBundle = {
  readonly kind: string;
  readonly name: string;
  readonly file: string;
  readonly digest: string;
  readonly uri?: string;
};

/** Imagem já publicada; sem `file`, a prova é o objeto publicado. */
export type StackCandidateImage = {
  readonly kind: string;
  readonly name: string;
  readonly digest: string;
  readonly uri?: string;
};

export type StackCandidateInput = {
  readonly product: string;
  readonly version: string;
  readonly sourceCommit: string;
  readonly bundle: StackCandidateBundle;
  readonly image: StackCandidateImage;
};

export function buildStackCandidatePlan(input: StackCandidateInput): CandidatePlan {
  const { bundle, image } = input;
  return parseCandidatePlan({
    schema: 1,
    product: input.product,
    version: input.version,
    sourceCommit: input.sourceCommit,
    artifacts: [
      {
        kind: bundle.kind,
        name: bundle.name,
        digest: bundle.digest,
        file: bundle.file,
        ...(bundle.uri === undefined ? {} : { uri: bundle.uri }),
      },
      {
        kind: image.kind,
        name: image.name,
        digest: image.digest,
        ...(image.uri === undefined ? {} : { uri: image.uri }),
      },
    ],
  });
}
