/**
 * Receita pura de `release/stacks.yaml` para os ambientes `qa` e `prod`.
 *
 * O manifesto de produto (`distribution.yaml`) já validado descreve a
 * distribuição; esta receita apenas projeta os campos aplicáveis ao ambiente
 * escolhido e os parâmetros explícitos do artefato. Ela não lê nem escreve
 * arquivos, não monta bundle ou tar, não cria sidecar, aprovação ou workflow.
 *
 * As origens de `files[]` viram membros `files/<source>` do artefato, conforme
 * o layout consumido pelo instalador, e o resultado é validado pelo contrato de
 * `src/stack-product.ts` antes de ser devolvido.
 */

import type { ProductManifest } from './product.js';
import {
  StackProductValidationError,
  validateStackProduct,
  type StackProductEntry,
  type StackProductFile,
  type StackProductManifest,
} from './stack-product.js';

export const STACK_PRODUCT_RECIPE_ENVIRONMENTS = ['qa', 'prod'] as const;
export type StackProductRecipeEnvironment = (typeof STACK_PRODUCT_RECIPE_ENVIRONMENTS)[number];

export type StackProductRecipeInput = {
  /** Ambiente de destino; `dev` e valores fora do contrato são recusados. */
  readonly environment: StackProductRecipeEnvironment;
  /** ID do stack já resolvido pelo chamador, igual ao do catálogo. */
  readonly stackId: string;
  /** Nome Compose explícito; quando ausente, o instalador usa o `id`. */
  readonly project?: string;
  /** Compose relativo à raiz do artefato, por exemplo `stacks/<id>/compose.yaml`. */
  readonly compose: string;
  /** Referência de ambiente relativa ao artefato, quando aplicável. */
  readonly env?: string;
};

function buildRecipe(
  manifest: ProductManifest,
  input: StackProductRecipeInput,
): StackProductManifest {
  const files: StackProductFile[] = [];
  for (const file of manifest.files ?? []) {
    if (
      file.environments !== undefined &&
      !file.environments.includes(input.environment)
    ) {
      continue;
    }
    files.push({ source: `files/${file.source}`, target: file.target });
  }

  const entry: StackProductEntry = {
    id: input.stackId,
    compose: input.compose,
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.project === undefined ? {} : { project: input.project }),
  };

  return {
    schema: 1,
    files,
    ...(manifest.publicIdentity === undefined
      ? {}
      : { publicIdentity: manifest.publicIdentity }),
    stacks: [entry],
  };
}

/**
 * Projeta `release/stacks.yaml` a partir de um manifesto de produto já validado
 * e dos parâmetros explícitos do ambiente. Devolve o manifesto validado pelo
 * contrato de stacks; caminhos de travessia, ambiente fora de `qa`/`prod`,
 * `mode: override` e demais violações são recusados.
 */
export function buildStackProductRecipe(
  manifest: ProductManifest,
  input: StackProductRecipeInput,
): StackProductManifest {
  const label = `receita de stacks (${input.environment})`;
  const issues: string[] = [];

  if (!STACK_PRODUCT_RECIPE_ENVIRONMENTS.includes(input.environment)) {
    issues.push(
      `environment deve ser ${STACK_PRODUCT_RECIPE_ENVIRONMENTS.join(' ou ')}`,
    );
  }
  if (manifest.mode === 'override') {
    issues.push('modalidade override é reservada; use o fluxo standard');
  }

  if (issues.length > 0) throw new StackProductValidationError(label, issues);
  return validateStackProduct(buildRecipe(manifest, input), { label });
}
