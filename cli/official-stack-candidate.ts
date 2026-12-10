/**
 * Composição do candidate de stack a partir de artefatos já preparados.
 *
 * Recebe identidade e artefatos produzidos por outra etapa (bundle local já
 * empacotado e imagem já publicada), monta o plano com
 * `buildStackCandidatePlan` e entrega ao handler oficial `runFlowCandidate`.
 * Não constrói imagem, não empacota, não envia, não promove e não lê
 * aprovação de plano, ambiente ou checkout.
 *
 * Falha fechada antes de qualquer registro:
 * - os dois objetos publicados (bundle remoto e imagem) precisam de `uri`;
 * - a prova local do bundle é conferida por hash no diretório informado;
 * - cada objeto publicado precisa passar pelo verificador autorizado
 *   injetado; ausência ou falha recusa o candidate;
 * - o produto é conferido contra a receita local antes de qualquer
 *   verificação externa;
 * - `beforeRecord`, quando informado, roda depois de todas as verificações e
 *   antes do handler oficial; falha nele impede o registro.
 *
 * A CLI e o workflow continuam fora deste módulo: o chamador autorizado
 * entrega o transporte (`FlowAdapters`) e o verificador explicitamente.
 * Este arquivo não altera `runFlowCandidate` nem cria caminho paralelo.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  verifyPlanArtifacts,
  type PlanArtifact,
  type PublishedArtifactVerifier,
} from '../src/flow-callers.js';
import {
  buildStackCandidatePlan,
  type StackCandidateInput,
} from '../src/stack-candidate-plan.js';
import {
  runFlowCandidate,
  validateFlowProduct,
  type FlowAdapters,
} from './release-platform.js';

export type OfficialStackCandidateOptions = {
  /** Checkout do produto; `distribution.yaml` e `AGENTS.md` prevalecem. */
  readonly repoDir: string;
  /** Diretório que contém o arquivo local declarado em `bundle.file`. */
  readonly bundleDir: string;
  /** Transporte e fatos externos já entregues pelo chamador autorizado. */
  readonly adapters: FlowAdapters;
  /**
   * Verificador autorizado dos dois objetos publicados. É chamado para o
   * bundle remoto e para a imagem antes do registro. Ausente ou com falha,
   * o candidate é recusado e nada é gravado.
   */
  readonly verifyPublished?: PublishedArtifactVerifier;
  /**
   * Etapa opcional executada depois da prova local e das verificações
   * publicadas, imediatamente antes do registro oficial. Serve para persistir
   * o manifesto da RC. Falha aqui recusa o candidate e impede o registro;
   * nenhum campo de autorização nasce deste callback.
   */
  readonly beforeRecord?: (input: StackCandidateInput) => void | Promise<void>;
};

export class OfficialStackCandidateError extends Error {
  override readonly name = 'OfficialStackCandidateError';
}

/** Identidade estável usada para garantir que o objeto foi verificado. */
function artifactKey(artifact: PlanArtifact): string {
  return `${artifact.kind}:${artifact.name}:${artifact.digest}`;
}

function requirePublishedUri(input: StackCandidateInput): void {
  if (input.bundle.uri === undefined) {
    throw new OfficialStackCandidateError(
      'bundle remoto exige uri do objeto publicado; a prova local sozinha não registra o candidate',
    );
  }
  if (input.image.uri === undefined) {
    throw new OfficialStackCandidateError(
      'imagem publicada exige uri do objeto publicado; o digest declarado não é prova',
    );
  }
}

async function verifyPublishedArtifacts(
  artifacts: readonly PlanArtifact[],
  verify: PublishedArtifactVerifier,
): Promise<void> {
  for (const artifact of artifacts) {
    try {
      await verify(artifact);
    } catch (error) {
      throw new OfficialStackCandidateError(
        `verificação autorizada de ${artifact.name} falhou: ${
          error instanceof Error ? error.message : 'recusada'
        }`,
      );
    }
  }
}

/**
 * Monta o plano preparado, prova o bundle local e os dois objetos publicados
 * e delega o registro ao handler oficial. O plano é estagiado em diretório
 * temporário próprio apenas porque `runFlowCandidate` recebe arquivo; o
 * arquivo é descartado ao final e nunca vira fonte de aprovação.
 */
export async function recordPreparedStackCandidate(
  input: StackCandidateInput,
  options: OfficialStackCandidateOptions,
): Promise<void> {
  const plan = buildStackCandidatePlan(input);
  requirePublishedUri(input);
  validateFlowProduct(options.repoDir, plan.product);

  const verify = options.verifyPublished;
  if (verify === undefined) {
    throw new OfficialStackCandidateError(
      'verificação autorizada ausente: bundle remoto e imagem precisam ser conferidos antes do registro',
    );
  }

  const local = plan.artifacts.filter((artifact) => artifact.file !== undefined);
  await verifyPlanArtifacts(local, { bundle: options.bundleDir });
  await verifyPublishedArtifacts(plan.artifacts, verify);

  if (options.beforeRecord !== undefined) {
    await options.beforeRecord(input);
  }

  const verified = new Set(plan.artifacts.map(artifactKey));
  const adapters: FlowAdapters = {
    ...options.adapters,
    verifyPublished: () => (artifact) => {
      if (!verified.has(artifactKey(artifact))) {
        throw new OfficialStackCandidateError(
          `artefato ${artifact.name} não foi verificado autorizadamente`,
        );
      }
    },
  };

  const stagingRoot =
    process.env.OFFICIAL_STACK_CANDIDATE_TMP ?? join(tmpdir(), 'official-stack-candidate');
  mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(stagingRoot, 'candidate-'));
  try {
    const planFile = join(staging, 'candidate.json');
    writeFileSync(planFile, `${JSON.stringify(plan)}\n`, { mode: 0o600 });
    await runFlowCandidate(
      ['--plan', planFile, '--repo', options.repoDir, '--bundle', options.bundleDir],
      adapters,
    );
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
