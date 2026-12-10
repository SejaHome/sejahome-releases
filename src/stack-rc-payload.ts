/**
 * Payload do manifesto RC a partir do candidato já preparado.
 *
 * Recebe a identidade do candidato, o `basedOn` e o instante UTC de forma
 * explícita: nada é inferido do relógio, do ambiente ou de rede. Os artefatos
 * mantêm nome e digest efetivos do candidato; como o contrato do manifesto
 * aceita apenas `name`, `image`, `digest` e `file`, a URI publicada é
 * preservada no campo `image` quando existe, sem criar campo paralelo.
 *
 * O resultado é validado pelo contrato existente (`validateManifest`) antes de
 * ser devolvido. A aprovação nasce pendente; este módulo não aprova, não grava
 * e não antecipa a decisão humana.
 */
import {
  validateManifest,
  type ManifestArtifact,
  type ReleaseManifest,
} from './manifest.js';
import type { StackCandidateInput } from './stack-candidate-plan.js';

export type StackRcPayloadOptions = {
  /** Versão final já homologada que esta RC complementa. */
  readonly basedOn: string;
  /** Instante UTC único para `publishedAt` e `builtAt`; nunca lido do relógio. */
  readonly timestamp: string;
};

export function buildStackRcPayload(
  input: StackCandidateInput,
  options: StackRcPayloadOptions,
): ReleaseManifest {
  const artifacts: ManifestArtifact[] = [
    {
      name: input.bundle.name,
      image: input.bundle.uri ?? input.bundle.name,
      digest: input.bundle.digest,
      file: input.bundle.file,
    },
    {
      name: input.image.name,
      image: input.image.uri ?? input.image.name,
      digest: input.image.digest,
    },
  ];

  return validateManifest(
    {
      schema: 1,
      product: input.product,
      version: input.version,
      state: 'rc',
      basedOn: options.basedOn,
      publishedAt: options.timestamp,
      builtAt: options.timestamp,
      commit: input.sourceCommit,
      artifacts,
      compatibility: { database: 'additive' },
      migrations: { required: false, summary: 'Sem migration.' },
      rollback: {
        mode: 'image-compatible',
        summary: 'Reaplicar o digest anterior.',
      },
      knownIssues: [],
      audiences: ['customer', 'partner'],
      actionRequired: false,
      publicLinks: [],
      approval: { status: 'pending', approvedBy: '', approvedAt: '' },
    },
    { label: `manifesto de RC ${input.product} ${input.version}` },
  );
}
