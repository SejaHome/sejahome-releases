/**
 * Encadeia o preparo do bundle local com o registro do candidate.
 *
 * Liga duas peças já existentes sem reimplementá-las nem criar caminho
 * paralelo: `prepareStackProduct` renderiza o Compose, empacota o bundle e
 * devolve o digest, e `recordPreparedStackCandidate` confere as provas e
 * delega o registro ao handler oficial. As duas operações externas que este
 * módulo não executa são entregues pelo chamador como callbacks explícitos:
 *
 * - `resolveImage` devolve a referência imutável já existente
 *   (`registry/repo@sha256:<64 hex>`); nada é construído nem publicado aqui;
 * - `storeBundle` recebe o tar preparado e devolve a `uri` do objeto
 *   publicado; o transporte é responsabilidade de quem chama.
 *
 * Depois disso o módulo compõe a identidade do candidate com a versão e o
 * commit de origem informados e só então registra. A ordem é a da própria
 * sequência de `await`: imagem, bundle, armazenamento e registro. O callback
 * opcional `beforeRecord` roda depois das verificações publicadas e antes do
 * registro, para o chamador persistir o manifesto sem antecipar aprovação.
 * Nenhuma aprovação, deploy, workflow, S3 ou commit é criado neste arquivo.
 */
import { basename, join, resolve } from 'node:path';

import {
  recordPreparedStackCandidate,
  type OfficialStackCandidateOptions,
} from './official-stack-candidate.js';
import {
  prepareStackProduct,
  type PrepareStackProductResult,
} from './prepare-stack-product.js';
import type { PublishedArtifactVerifier } from '../src/flow-callers.js';
import type { FlowAdapters } from './release-platform.js';
import type { StackCandidateInput } from '../src/stack-candidate-plan.js';
import {
  STACK_PRODUCT_RECIPE_ENVIRONMENTS,
  type StackProductRecipeEnvironment,
} from '../src/stack-product-recipe.js';
import { formatVersion, parseVersion } from '../src/version.js';

const IMMUTABLE_IMAGE = /^[^@\s]+@sha256:[0-9a-f]{64}$/;
const SOURCE_COMMIT = /^[0-9a-f]{40}$/;
const DEFAULT_BUNDLE_KIND = 'package';
const IMAGE_KIND = 'oci';

/** Identidade já resolvida antes de qualquer efeito externo. */
export type StackCandidateIdentity = {
  /** Produto do `distribution.yaml`; também é o dono do histórico. */
  readonly product: string;
  /** Versão candidate estrita, no formato `YYYY.MM.DD-rcNN`. */
  readonly version: string;
  /** Commit completo de origem da versão informada. */
  readonly sourceCommit: string;
  /** Ambiente de destino do artefato: `qa` ou `prod`. */
  readonly environment: StackProductRecipeEnvironment;
  /** Stack id no catálogo, igual ao do bundle. */
  readonly stackId: string;
  /** Nome Compose explícito. */
  readonly project: string;
};

/** Bundle local já empacotado, entregue ao callback de armazenamento. */
export type PreparedStackBundle = {
  /** Caminho absoluto do tar preparado. */
  readonly path: string;
  /** Nome do arquivo dentro do diretório de prova local. */
  readonly file: string;
  /** Digest do tar, calculado pelo próprio empacotador. */
  readonly digest: string;
  /** Tamanho do tar em bytes. */
  readonly size: number;
  /** Identidade do candidate que o bundle pertence. */
  readonly identity: StackCandidateIdentity;
};

/** Resultado do armazenamento: só a `uri` é obrigatória. */
export type StoredStackBundle = {
  /** URI do objeto publicado; sem ela o candidate não é registrado. */
  readonly uri: string;
  /** Nome do artefato no plano; padrão: nome do arquivo preparado. */
  readonly name?: string;
  /** Tipo do artefato no plano; padrão: `package`. */
  readonly kind?: string;
};

/**
 * Efeitos externos entregues pelo chamador autorizado. Nenhum dos dois é
 * implementado aqui: não há build de imagem nem transporte de bundle.
 */
export type StackCandidateCallbacks = {
  /** Devolve a referência imutável já existente; não constrói imagem. */
  readonly resolveImage: (
    identity: StackCandidateIdentity,
  ) => string | Promise<string>;
  /** Armazena o tar preparado e devolve onde o objeto ficou publicado. */
  readonly storeBundle: (
    bundle: PreparedStackBundle,
  ) => StoredStackBundle | Promise<StoredStackBundle>;
};

export type PrepareAndRecordStackCandidateInput = {
  /** Raiz do repositório do produto, com `config/compose.yaml` e `distribution.yaml`. */
  readonly repo: string;
  /** Produto declarado no `distribution.yaml` e dono do histórico. */
  readonly product: string;
  /** Versão candidate estrita: `YYYY.MM.DD-rcNN`. */
  readonly version: string;
  /** Commit completo de origem: 40 hex minúsculos. */
  readonly sourceCommit: string;
  /** Ambiente de destino já suportado pela receita: `qa` ou `prod`. */
  readonly environment: StackProductRecipeEnvironment;
  /** Nome Compose explícito, gravado em `name` no bundle. */
  readonly project: string;
  /** ID do stack no catálogo; quando ausente, usa o `project`. */
  readonly id?: string;
  /** Raiz `volumes/` do destino, absoluta e normalizada. */
  readonly volumesRoot: string;
  /** Bind de host explícito para a publicação do serviço. */
  readonly bind?: string;
  /** Porta de host explícita para a publicação do serviço. */
  readonly port?: number;
  /** Referência de ambiente relativa ao artefato, quando aplicável. */
  readonly env?: string;
  /** Diretório do tar preparado; também é a raiz da prova local do registro. */
  readonly outputDir: string;
  /** Nome do tar; padrão: `<stackId>.tar`. Precisa ser um nome simples. */
  readonly bundleName?: string;
};

export type PrepareAndRecordStackCandidateOptions = {
  readonly callbacks: StackCandidateCallbacks;
  /**
   * Checkout cujo `distribution.yaml` e `AGENTS.md` prevalecem; padrão: o
   * `repo` da entrada. Não altera o bundle preparado.
   */
  readonly repoDir?: string;
  /** Transporte e fatos externos já entregues pelo chamador autorizado. */
  readonly adapters: FlowAdapters;
  /** Verificador autorizado dos dois objetos publicados; obrigatório. */
  readonly verifyPublished: PublishedArtifactVerifier;
  /**
   * Etapa opcional depois da verificação dos dois objetos publicados e antes
   * do registro oficial (pré-registro). Falha aqui impede o registro.
   */
  readonly beforeRecord?: (input: StackCandidateInput) => void | Promise<void>;
};

export type PrepareAndRecordStackCandidateResult = {
  /** Referência imutável devolvida pelo callback. */
  readonly image: string;
  /** Bundle preparado e armazenado, já com a `uri` publicada. */
  readonly bundle: PreparedStackBundle & {
    readonly kind: string;
    readonly name: string;
    readonly uri: string;
  };
  /** Entrada exata entregue ao registro, com versão e commit. */
  readonly input: StackCandidateInput;
};

export class StackCandidatePreparationError extends Error {
  override readonly name = 'StackCandidatePreparationError';
}

function required(value: string | undefined, name: string): string {
  if (value === undefined || value === '') {
    throw new StackCandidatePreparationError(`${name} é obrigatório`);
  }
  return value;
}

function candidateVersion(value: string): string {
  let parsed;
  try {
    parsed = parseVersion(value);
  } catch (error) {
    throw new StackCandidatePreparationError(
      `version inválida: ${value}; use YYYY.MM.DD-rcNN (${
        error instanceof Error ? error.message : 'formato estrito'
      })`,
    );
  }
  if (parsed.rc === null || formatVersion(parsed, 'strict') !== value) {
    throw new StackCandidatePreparationError(
      `version deve ser candidate no formato estrito YYYY.MM.DD-rcNN: ${value}`,
    );
  }
  return value;
}

function environment(value: string): StackProductRecipeEnvironment {
  if (!STACK_PRODUCT_RECIPE_ENVIRONMENTS.includes(value as StackProductRecipeEnvironment)) {
    throw new StackCandidatePreparationError(
      `environment inválido: ${value}; use ${STACK_PRODUCT_RECIPE_ENVIRONMENTS.join(' ou ')}`,
    );
  }
  return value as StackProductRecipeEnvironment;
}

function immutableImage(value: string): string {
  if (!IMMUTABLE_IMAGE.test(value)) {
    throw new StackCandidatePreparationError(
      `imagem deve ser referência imutável registry/repo@sha256:<64 hex>: ${value}`,
    );
  }
  return value;
}

function simpleName(value: string, label: string): string {
  if (value === '' || basename(value) !== value || value === '.' || value === '..') {
    throw new StackCandidatePreparationError(`${label} precisa ser um nome simples: ${value}`);
  }
  return value;
}

function splitImage(image: string): { name: string; digest: string } {
  const at = image.indexOf('@');
  return { name: image.slice(0, at), digest: image.slice(at + 1) };
}

/**
 * Prepara o bundle oficial, entrega o tar ao callback de armazenamento e
 * registra o candidate com a versão e o commit informados. Devolve a entrada
 * exata usada no registro para que o chamador possa auditar sem refazer nada.
 */
export async function prepareAndRecordStackCandidate(
  input: PrepareAndRecordStackCandidateInput,
  options: PrepareAndRecordStackCandidateOptions,
): Promise<PrepareAndRecordStackCandidateResult> {
  const repo = required(input.repo, 'repo');
  const product = required(input.product, 'product');
  const version = candidateVersion(required(input.version, 'version'));
  const sourceCommit = required(input.sourceCommit, 'sourceCommit');
  if (!SOURCE_COMMIT.test(sourceCommit)) {
    throw new StackCandidatePreparationError(
      `sourceCommit deve ser SHA completo de 40 hex minúsculos: ${sourceCommit}`,
    );
  }
  const target = environment(input.environment);
  const project = required(input.project, 'project');
  const stackId = input.id ?? project;
  const volumesRoot = required(input.volumesRoot, 'volumesRoot');
  const outputDir = resolve(required(input.outputDir, 'outputDir'));
  const bundleName = simpleName(input.bundleName ?? `${stackId}.tar`, 'bundleName');

  const { callbacks, adapters, verifyPublished } = options;
  if (typeof callbacks?.resolveImage !== 'function') {
    throw new StackCandidatePreparationError('callback resolveImage é obrigatório');
  }
  if (typeof callbacks.storeBundle !== 'function') {
    throw new StackCandidatePreparationError('callback storeBundle é obrigatório');
  }
  if (typeof verifyPublished !== 'function') {
    throw new StackCandidatePreparationError(
      'verifyPublished é obrigatório: bundle e imagem são conferidos antes do registro',
    );
  }

  const identity: StackCandidateIdentity = {
    product,
    version,
    sourceCommit,
    environment: target,
    stackId,
    project,
  };

  const image = immutableImage(await callbacks.resolveImage(identity));

  const prepared: PrepareStackProductResult = prepareStackProduct({
    repo,
    environment: target,
    image,
    project,
    id: stackId,
    volumesRoot,
    ...(input.bind === undefined ? {} : { bind: input.bind }),
    ...(input.port === undefined ? {} : { port: input.port }),
    ...(input.env === undefined ? {} : { env: input.env }),
    output: join(outputDir, bundleName),
  });

  const bundle: PreparedStackBundle = {
    path: prepared.output,
    file: basename(prepared.output),
    digest: prepared.digest,
    size: prepared.size,
    identity,
  };

  const stored = await callbacks.storeBundle(bundle);
  const uri = required(stored?.uri, 'uri devolvida por storeBundle');
  const kind = simpleName(stored?.kind ?? DEFAULT_BUNDLE_KIND, 'kind do bundle');
  const name = simpleName(stored?.name ?? bundle.file, 'name do bundle');

  const { name: imageName, digest: imageDigest } = splitImage(image);
  const candidate: StackCandidateInput = {
    product,
    version,
    sourceCommit,
    bundle: { kind, name, file: bundle.file, digest: bundle.digest, uri },
    image: { kind: IMAGE_KIND, name: imageName, digest: imageDigest, uri: imageName },
  };

  const recordOptions: OfficialStackCandidateOptions = {
    repoDir: options.repoDir ?? repo,
    bundleDir: outputDir,
    adapters,
    verifyPublished,
    ...(options.beforeRecord === undefined ? {} : { beforeRecord: options.beforeRecord }),
  };
  await recordPreparedStackCandidate(candidate, recordOptions);

  return {
    image,
    bundle: { ...bundle, kind, name, uri },
    input: candidate,
  };
}
