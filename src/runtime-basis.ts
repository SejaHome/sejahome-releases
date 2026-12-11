/**
 * Base de runtime do próximo candidate: imagem fixada e `basedOn`.
 *
 * Recebe apenas o histórico já verificado (`HistoryRecord[]`) e a versão e o
 * commit já resolvidos. Nada aqui abre conexão, lê ambiente, grava, publica
 * ou promove.
 *
 * - Replay da QA: a imagem vem do `candidate-published` exato (por digest) e
 *   o `basedOn` do manifesto RC fornecido, conferido contra produto, versão,
 *   commit e o conjunto de artefatos (nome+digest) do candidate.
 * - Candidate novo: o `basedOn` vem do último `final-published` cuja versão
 *   final é inequívoca; a imagem anterior só é reutilizada com prova explícita
 *   de equivalência de runtime (`overrides.equivalentRuntime`). Sem essa
 *   prova, imagem e `basedOn` precisam de exceção explícita
 *   (`overrides.image`/`overrides.basedOn`).
 * - Candidate novo também aceita derivações já provadas pelo chamador
 *   (`derivedBasedOn`/`derivedImage`), usadas somente quando não há override
 *   algum e não há replay. A precedência de overrides e do replay não muda.
 */
import {
  HISTORY_KINDS,
  HISTORY_SCHEMA,
  digestOf,
  type HistoryArtifact,
  type HistoryEvent,
  type HistoryRecord,
} from './history.js';
import { validateManifest, type ReleaseManifest } from './manifest.js';
import { compareVersions, formatVersion, parseVersion } from './version.js';

/** Tipo do artefato de imagem gravado no histórico do candidate. */
const IMAGE_KIND = 'oci';

const PRODUCT = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const IMAGE = /^([^@\s]+)@(sha256:[0-9a-f]{64})$/;
const URI = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;

const INPUT_KEYS = [
  'product',
  'version',
  'sourceCommit',
  'records',
  'candidateDigest',
  'rcManifest',
  'overrides',
  'derivedBasedOn',
  'derivedImage',
] as const;
const OVERRIDE_KEYS = ['image', 'basedOn', 'equivalentRuntime'] as const;

export type RuntimeBasisException = 'image' | 'basedOn';

export type RuntimeBasisOverrides = {
  /** Exceção: referência imutável `registry/repo@sha256:<64 hex>`. */
  readonly image?: string;
  /** Exceção: versão final `YYYY.MM.DD` que o candidate complementa. */
  readonly basedOn?: string;
  /**
   * Prova explícita de que o checkout tem o mesmo runtime do final em
   * `basedOn`; habilita reutilizar a imagem daquele final. O helper não
   * verifica o checkout, apenas exige a declaração.
   */
  readonly equivalentRuntime?: boolean;
};

export type RuntimeBasisInput = {
  readonly product: string;
  /** Versão candidate estrita `YYYY.MM.DD-rcNN`. */
  readonly version: string;
  /** Commit completo de origem, 40 hex minúsculos. */
  readonly sourceCommit: string;
  /** Histórico verificado, no shape exposto por `HistoryStore.verify()`. */
  readonly records: readonly HistoryRecord[];
  /** Digest do candidate exato no replay; ausente, a versão+commit decide. */
  readonly candidateDigest?: string;
  /** Manifesto RC fornecido no replay da QA; objeto já parseado. */
  readonly rcManifest?: unknown;
  readonly overrides?: RuntimeBasisOverrides;
  /**
   * `basedOn` já derivado de um manifesto RC da mesma linhagem. Válido apenas
   * para candidate novo sem override algum; validado como versão final.
   */
  readonly derivedBasedOn?: string;
  /**
   * Imagem já provada equivalente ao commit de origem do candidate novo.
   * Válida apenas sem override algum; exige referência imutável.
   */
  readonly derivedImage?: string;
};

export type RuntimeBasisImageSource =
  | 'candidate'
  | 'final'
  | 'override'
  | 'runtime-equivalence';
export type RuntimeBasisBasedOnSource =
  | 'rc-manifest'
  | 'history'
  | 'override'
  | 'lineage';

export type RuntimeBasis = {
  readonly product: string;
  readonly version: string;
  readonly sourceCommit: string;
  readonly basedOn: string;
  /** Referência imutável da imagem: `registry/repo@sha256:<64 hex>`. */
  readonly image: string;
  readonly imageName: string;
  readonly imageDigest: string;
  readonly replay: boolean;
  /** Presente apenas no replay da QA. */
  readonly candidateDigest: string | null;
  readonly imageSource: RuntimeBasisImageSource;
  readonly basedOnSource: RuntimeBasisBasedOnSource;
};

export class RuntimeBasisError extends Error {
  override readonly name: string = 'RuntimeBasisError';
}

export class RuntimeBasisExceptionRequiredError extends RuntimeBasisError {
  override readonly name = 'RuntimeBasisExceptionRequiredError';

  constructor(readonly missing: readonly RuntimeBasisException[], message: string) {
    super(message);
  }
}

type ParsedImage = {
  readonly name: string;
  readonly digest: string;
  readonly image: string;
};

type Overrides = {
  readonly image?: string;
  readonly basedOn?: string;
  readonly equivalentRuntime?: boolean;
};

function fail(message: string): never {
  throw new RuntimeBasisError(message);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label}: deve ser um objeto`);
  }
  return value as Record<string, unknown>;
}

function onlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length > 0) fail(`${label}: campo não suportado: ${extra.join(', ')}`);
}

function text(value: unknown, label: string, maxLength = 200): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    fail(`${label}: texto obrigatório de até ${maxLength} caracteres`);
  }
  return value;
}

function checkedProduct(value: string): string {
  if (!PRODUCT.test(value)) fail(`entrada.product inválido: ${value}`);
  return value;
}

function checkedCommit(value: string): string {
  if (!COMMIT.test(value)) fail('entrada.sourceCommit deve ter 40 hex minúsculos');
  return value;
}

function checkedDigest(value: string, label: string): string {
  if (!DIGEST.test(value)) fail(`${label} deve ser sha256: com 64 hex`);
  return value;
}

/** Versão candidate estrita; o helper não decide versões. */
function candidateVersion(value: string): string {
  let parsed: ReturnType<typeof parseVersion>;
  try {
    parsed = parseVersion(value);
  } catch {
    return fail(`entrada.version inválida: ${value}`);
  }
  if (parsed.rc === null || formatVersion(parsed, 'strict') !== value) {
    fail(`entrada.version exige candidate estrito YYYY.MM.DD-rcNN: ${value}`);
  }
  return value;
}

/** `basedOn` é sempre uma versão final explícita, sem RC. */
function finalVersion(value: string, label: string): string {
  let parsed: ReturnType<typeof parseVersion>;
  try {
    parsed = parseVersion(value);
  } catch {
    return fail(`${label}: versão inválida: ${value}`);
  }
  if (parsed.rc !== null || formatVersion(parsed, 'final') !== value) {
    fail(`${label}: exige versão final YYYY.MM.DD: ${value}`);
  }
  return value;
}

function parseImage(value: string, label: string): ParsedImage {
  const match = IMAGE.exec(value);
  if (!match) {
    fail(`${label}: exige referência imutável registry/repo@sha256:<64 hex>: ${value}`);
  }
  const name = match[1];
  const digest = match[2];
  if (name === undefined || digest === undefined) {
    fail(`${label}: referência de imagem inválida: ${value}`);
  }
  return { name, digest, image: `${name}@${digest}` };
}

function parseOverrides(value: unknown): Overrides {
  if (value === undefined) return {};
  const raw = object(value, 'overrides');
  onlyKeys(raw, OVERRIDE_KEYS, 'overrides');
  const overrides: {
    image?: string;
    basedOn?: string;
    equivalentRuntime?: boolean;
  } = {};
  if (raw.image !== undefined) {
    overrides.image = parseImage(text(raw.image, 'overrides.image', 512), 'overrides.image').image;
  }
  if (raw.basedOn !== undefined) {
    overrides.basedOn = finalVersion(text(raw.basedOn, 'overrides.basedOn', 80), 'overrides.basedOn');
  }
  if (raw.equivalentRuntime !== undefined) {
    if (typeof raw.equivalentRuntime !== 'boolean') {
      fail('overrides.equivalentRuntime deve ser booleano');
    }
    overrides.equivalentRuntime = raw.equivalentRuntime;
  }
  return overrides;
}

/**
 * Confere o par evento+digest e a cadeia contínua desde a revisão 1. Não relê
 * transporte: apenas garante que o input declarado como verificado é
 * internamente consistente antes de decidir.
 */
function verifiedChain(value: unknown, expectedProduct: string): readonly HistoryRecord[] {
  if (!Array.isArray(value)) fail('entrada.records deve ser lista');
  const records: HistoryRecord[] = [];
  let previous: string | null = null;
  value.forEach((entry, index) => {
    const label = `entrada.records[${index}]`;
    const item = object(entry, label);
    onlyKeys(item, ['digest', 'event'], label);
    const digest = checkedDigest(text(item.digest, `${label}.digest`, 71), `${label}.digest`);
    const event = object(item.event, `${label}.event`) as unknown as HistoryEvent;
    if (event.schema !== HISTORY_SCHEMA) fail(`${label}.event: schema inválido`);
    if (event.product !== expectedProduct) fail(`${label}.event: produto divergente`);
    if (event.revision !== index + 1) fail(`${label}.event: revisão fora de ordem`);
    if (event.previous !== previous) {
      fail(`${label}.event: previous não aponta para o elo anterior`);
    }
    if (!(HISTORY_KINDS as readonly string[]).includes(event.kind)) {
      fail(`${label}.event: kind inválido`);
    }
    if (!COMMIT.test(event.sourceCommit)) fail(`${label}.event: sourceCommit inválido`);
    if (typeof event.version !== 'string' || event.version.trim() === '') {
      fail(`${label}.event: version inválida`);
    }
    if (!Array.isArray(event.artifacts)) fail(`${label}.event: artifacts inválido`);
    const names = new Set<string>();
    for (const artifact of event.artifacts) {
      if (!artifact.kind || !artifact.name || !DIGEST.test(artifact.digest)) {
        fail(`${label}.event: artefato inválido`);
      }
      if (artifact.uri !== undefined && !URI.test(artifact.uri)) {
        fail(`${label}.event: uri inválida`);
      }
      const key = `${artifact.kind}:${artifact.name}`;
      if (names.has(key)) fail(`${label}.event: artefato duplicado ${key}`);
      names.add(key);
    }
    if (digestOf(event) !== digest) fail(`${label}: digest não corresponde ao evento`);
    records.push({ digest, event });
    previous = digest;
  });
  return records;
}

/** Único artefato de imagem do registro, como referência imutável. */
function imageOf(artifacts: readonly HistoryArtifact[], label: string): ParsedImage {
  const images = artifacts.filter((artifact) => artifact.kind === IMAGE_KIND);
  if (images.length !== 1) {
    fail(`${label}: exige exatamente um artefato ${IMAGE_KIND}; encontrados ${images.length}`);
  }
  const image = images[0];
  if (image === undefined) fail(`${label}: artefato ${IMAGE_KIND} ausente`);
  if (image.uri !== undefined && image.uri !== image.name) {
    fail(`${label}: uri da imagem diverge do nome ${image.name}`);
  }
  return parseImage(`${image.name}@${image.digest}`, `${label} imagem`);
}

/**
 * O manifesto RC deve descrever exatamente os artefatos do candidate. O
 * digest declarado no manifesto não é prova por si, mas precisa coincidir com
 * o que o histórico já registrou para o candidate exato.
 */
function assertManifestArtifacts(
  manifest: ReleaseManifest,
  candidate: HistoryRecord,
): void {
  const candidateArtifacts = new Map<string, string>();
  for (const artifact of candidate.event.artifacts) {
    candidateArtifacts.set(artifact.name, artifact.digest);
  }
  if (candidateArtifacts.size !== candidate.event.artifacts.length) {
    fail(`candidate ${candidate.digest}: nomes de artefato repetidos`);
  }
  if (manifest.artifacts.length !== candidateArtifacts.size) {
    fail('manifesto RC deve descrever exatamente os artefatos do candidate');
  }
  for (const artifact of manifest.artifacts) {
    const digest = candidateArtifacts.get(artifact.name);
    if (digest === undefined) {
      fail(`manifesto RC contém artefato ausente no candidate: ${artifact.name}`);
    }
    if (digest !== artifact.digest) {
      fail(
        `manifesto RC diverge o digest de ${artifact.name}: ${artifact.digest} != ${digest}`,
      );
    }
  }
}

type BasedOnDecision = {
  readonly version?: string;
  readonly source?: 'history' | 'override' | 'lineage';
};

/**
 * Precedência: override explícito, derivação de linhagem já provada e, por
 * fim, o maior `final-published` do histórico. Dois registros com a mesma
 * versão final tornam a decisão ambígua e exigem `overrides.basedOn`.
 */
function resolveBasedOn(
  records: readonly HistoryRecord[],
  override: string | undefined,
  derived: string | undefined,
): BasedOnDecision {
  if (override !== undefined) return { version: override, source: 'override' };
  if (derived !== undefined) return { version: derived, source: 'lineage' };

  const finals = records.filter((record) => record.event.kind === 'final-published');
  let latest: ReturnType<typeof parseVersion> | undefined;
  let latestVersion: string | undefined;
  for (const record of finals) {
    const version = finalVersion(
      record.event.version,
      `final-published ${record.digest}`,
    );
    const parsed = parseVersion(version);
    if (latest === undefined || compareVersions(parsed, latest) > 0) {
      latest = parsed;
      latestVersion = version;
    }
  }
  if (latestVersion === undefined) return {};
  const matching = finals.filter((record) => record.event.version === latestVersion);
  if (matching.length !== 1) return {};
  return { version: latestVersion, source: 'history' };
}

/**
 * Imagem do `final-published` que corresponde ao `basedOn`. Ausente ou
 * ambíguo devolve `undefined`; artefato malformado é erro de integridade.
 */
function imageFromFinal(
  records: readonly HistoryRecord[],
  basedOn: string,
): ParsedImage | undefined {
  const finals = records.filter(
    (record) => record.event.kind === 'final-published'
      && record.event.version === basedOn,
  );
  if (finals.length !== 1) return undefined;
  const final = finals[0];
  if (final === undefined) return undefined;
  return imageOf(final.event.artifacts, `final-published ${basedOn}`);
}

function exceptionRequired(
  missing: readonly RuntimeBasisException[],
  product: string,
  version: string,
): never {
  const labels = missing.map((item) => (
    item === 'image' ? 'overrides.image' : 'overrides.basedOn'
  ));
  throw new RuntimeBasisExceptionRequiredError(
    missing,
    `candidate ${product} ${version} exige exceção explícita: ${labels.join(', ')}; `
      + 'o histórico verificado não prova imagem/basedOn sem ambiguidade',
  );
}

/**
 * Resolve `image` e `basedOn` a partir do histórico verificado e da identidade
 * já resolvida. Função pura: não grava, não publica e não promove.
 */
export function resolveRuntimeBasis(input: unknown): RuntimeBasis {
  const raw = object(input, 'entrada');
  onlyKeys(raw, INPUT_KEYS, 'entrada');
  const product = checkedProduct(text(raw.product, 'entrada.product', 80));
  const version = candidateVersion(text(raw.version, 'entrada.version', 80));
  const sourceCommit = checkedCommit(text(raw.sourceCommit, 'entrada.sourceCommit', 40));
  const records = verifiedChain(raw.records, product);
  const overrides = parseOverrides(raw.overrides);
  const derivedBasedOn = raw.derivedBasedOn === undefined
    ? undefined
    : finalVersion(
        text(raw.derivedBasedOn, 'entrada.derivedBasedOn', 80),
        'entrada.derivedBasedOn',
      );
  const derivedImage = raw.derivedImage === undefined
    ? undefined
    : parseImage(
        text(raw.derivedImage, 'entrada.derivedImage', 512),
        'entrada.derivedImage',
      ).image;
  const candidateDigest = raw.candidateDigest === undefined
    ? undefined
    : checkedDigest(
        text(raw.candidateDigest, 'entrada.candidateDigest', 71),
        'entrada.candidateDigest',
      );

  const sameVersion = records.filter(
    (record) => record.event.kind === 'candidate-published'
      && record.event.version === version,
  );
  const forCommit = sameVersion.filter(
    (record) => record.event.sourceCommit === sourceCommit,
  );

  let candidate: HistoryRecord | undefined;
  if (candidateDigest !== undefined) {
    candidate = records.find((record) => record.digest === candidateDigest);
    if (candidate === undefined) {
      fail(`candidate ${candidateDigest} não pertence ao histórico verificado`);
    }
    if (candidate.event.kind !== 'candidate-published') {
      fail(`registro ${candidateDigest} não é um candidate publicado`);
    }
    if (candidate.event.version !== version) {
      fail(`candidate ${candidateDigest} não corresponde à versão ${version}`);
    }
    if (candidate.event.sourceCommit !== sourceCommit) {
      fail(`candidate ${candidateDigest} pertence a outro commit`);
    }
  } else if (forCommit.length === 1) {
    candidate = forCommit[0];
  } else if (forCommit.length > 1) {
    fail(
      `commit ${sourceCommit} tem ${forCommit.length} candidates para ${version}; `
        + 'informe entrada.candidateDigest',
    );
  } else if (sameVersion.length > 0) {
    fail(`versão ${version} já registrada para outro commit`);
  }

  if (candidate !== undefined) {
    if (Object.keys(overrides).length > 0) {
      fail('replay da QA não aceita exceções; imagem e basedOn vêm do candidate e do manifesto RC');
    }
    if (raw.rcManifest === undefined) {
      fail('replay da QA exige o manifesto RC fornecido (entrada.rcManifest)');
    }
    const manifest = validateManifest(raw.rcManifest, {
      label: `manifesto RC ${product} ${version}`,
    });
    if (manifest.state !== 'rc') {
      fail(`replay da QA exige manifesto state=rc; recebido ${manifest.state}`);
    }
    if (manifest.product !== product || manifest.version !== version
      || manifest.commit !== sourceCommit) {
      fail('manifesto RC diverge do produto, versão ou commit do candidate');
    }
    const basedOn = finalVersion(manifest.basedOn, 'manifesto RC basedOn');
    assertManifestArtifacts(manifest, candidate);
    const image = imageOf(candidate.event.artifacts, `candidate ${candidate.digest}`);
    return {
      product,
      version,
      sourceCommit,
      basedOn,
      image: image.image,
      imageName: image.name,
      imageDigest: image.digest,
      replay: true,
      candidateDigest: candidate.digest,
      imageSource: 'candidate',
      basedOnSource: 'rc-manifest',
    };
  }

  if (raw.rcManifest !== undefined) {
    fail('manifesto RC só se aplica ao replay de um candidate já publicado');
  }

  const derivedAllowed = Object.keys(overrides).length === 0;
  const basedOnDecision = resolveBasedOn(
    records,
    overrides.basedOn,
    derivedAllowed ? derivedBasedOn : undefined,
  );
  let imageDecision: ParsedImage | undefined;
  let imageSource: RuntimeBasisImageSource = 'final';
  if (overrides.image !== undefined) {
    imageDecision = parseImage(overrides.image, 'overrides.image');
    imageSource = 'override';
  } else if (derivedAllowed && derivedImage !== undefined) {
    imageDecision = parseImage(derivedImage, 'entrada.derivedImage');
    imageSource = 'runtime-equivalence';
  } else if (basedOnDecision.version !== undefined
    && overrides.equivalentRuntime === true) {
    imageDecision = imageFromFinal(records, basedOnDecision.version);
  }

  const basedOn = basedOnDecision.version;
  const image = imageDecision;
  const missing: RuntimeBasisException[] = [
    ...(basedOn === undefined ? (['basedOn'] as const) : []),
    ...(image === undefined ? (['image'] as const) : []),
  ];
  if (missing.length > 0) {
    exceptionRequired(missing, product, version);
  }
  if (basedOn === undefined || image === undefined) {
    throw new RuntimeBasisError('base de runtime inconsistente');
  }
  return {
    product,
    version,
    sourceCommit,
    basedOn,
    image: image.image,
    imageName: image.name,
    imageDigest: image.digest,
    replay: false,
    candidateDigest: null,
    imageSource,
    basedOnSource: basedOnDecision.source === 'override'
      ? 'override'
      : basedOnDecision.source === 'lineage'
        ? 'lineage'
        : 'history',
  };
}
