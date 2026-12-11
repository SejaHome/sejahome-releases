/**
 * Resolução pura do fluxo standard para QA e MAIN.
 *
 * A entrada é o histórico já verificado — a cadeia completa no formato de
 * `HistoryStore.verify()`, com o digest de cada evento, exatamente como as
 * APIs existentes o expõem —, a ref (`qa`/`main`), o commit, a data em UTC e
 * overrides opcionais. Nada aqui abre conexão, lê ambiente, publica, promove
 * ou aciona workflow: a saída apenas descreve a versão e o candidate que um
 * chamador autorizado pode usar.
 *
 * Regras determinísticas:
 * - QA reutiliza o candidate do mesmo commit (replay), devolvendo a mesma
 *   versão mesmo que a data tenha avançado; sem replay, deriva a próxima RC
 *   da maior versão do histórico e da data UTC.
 * - MAIN só devolve um candidate inequívoco para o commit; se houver mais de
 *   um, exige `overrides.candidateDigest`. O head do histórico nunca é usado
 *   implicitamente.
 * - A promoção exige autorização externa e não é executada nesta etapa; o
 *   resultado de MAIN apenas declara que a autorização é necessária.
 */
import {
  HISTORY_KINDS,
  HISTORY_SCHEMA,
  digestOf,
  type HistoryEvent,
  type HistoryRecord,
} from './history.js';
import {
  compareVersions,
  formatVersion,
  nextVersion,
  parseVersion,
  type ReleaseVersion,
} from './version.js';

export type StandardRef = 'qa' | 'main';

/** Overrides explícitos; não substituem a verificação do histórico. */
export type StandardResolutionOverrides = {
  /** Versão estrita `YYYY.MM.DD-rcNN` na QA; versão do candidate na MAIN. */
  readonly version?: string;
  /** Só na MAIN: desempata candidates do mesmo commit. */
  readonly candidateDigest?: string;
};

export type StandardResolutionInput = {
  readonly product: string;
  readonly ref: StandardRef;
  readonly commit: string;
  /** `YYYY-MM-DD` é lido como calendário UTC; `Date` usa o calendário UTC. */
  readonly date: string | Date;
  /** Histórico completo e verificado, com o digest de cada evento. */
  readonly records: readonly HistoryRecord[];
  readonly overrides?: StandardResolutionOverrides;
};

export type QaResolution = {
  readonly ref: 'qa';
  readonly product: string;
  /** Versão estrita do candidate. */
  readonly version: string;
  readonly sourceCommit: string;
  readonly date: string;
  /** `true` quando o candidate do commit já está registrado. */
  readonly replay: boolean;
  /** Digest do candidate reutilizado; `null` quando ainda precisa publicar. */
  readonly candidateDigest: string | null;
};

export type MainResolution = {
  readonly ref: 'main';
  readonly product: string;
  /** Versão estrita do candidate escolhido. */
  readonly version: string;
  readonly sourceCommit: string;
  readonly date: string;
  readonly candidateDigest: string;
  /** A resolução nunca autoriza nem executa a promoção. */
  readonly authorizationRequired: true;
  readonly promotionExecuted: false;
};

export type StandardResolution = QaResolution | MainResolution;

export class StandardResolutionError extends Error {
  override readonly name: string = 'StandardResolutionError';
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const PRODUCT = /^[a-z0-9][a-z0-9._-]{0,79}$/;

const INPUT_KEYS = ['product', 'ref', 'commit', 'date', 'records', 'overrides'] as const;
const OVERRIDE_KEYS = ['version', 'candidateDigest'] as const;

type Context = {
  readonly product: string;
  readonly commit: string;
  readonly date: { readonly label: string };
  readonly records: readonly HistoryRecord[];
  readonly overrides: StandardResolutionOverrides;
};

function fail(message: string): never {
  throw new StandardResolutionError(message);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label}: deve ser um objeto`);
  }
  return value as Record<string, unknown>;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length > 0) fail(`${label}: campo não suportado: ${extra.join(', ')}`);
}

function text(value: unknown, label: string, maxLength = 200): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    fail(`${label}: texto obrigatório de até ${maxLength} caracteres`);
  }
  return value;
}

function product(value: unknown): string {
  const result = text(value, 'entrada.product', 80);
  if (!PRODUCT.test(result)) fail(`entrada.product inválido: ${result}`);
  return result;
}

function commit(value: unknown): string {
  const result = text(value, 'entrada.commit', 40);
  if (!COMMIT.test(result)) fail('entrada.commit deve ter 40 hex minúsculos');
  return result;
}

function standardRef(value: unknown): StandardRef {
  if (value !== 'qa' && value !== 'main') {
    fail('entrada.ref deve ser qa ou main');
  }
  return value;
}

/** Data de referência exclusivamente UTC; não usa o calendário de São Paulo. */
function utcDate(value: unknown): { label: string } {
  if (typeof value === 'string') {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) fail(`entrada.date inválida: ${value} (use YYYY-MM-DD)`);
    const [, yearRaw, monthRaw, dayRaw] = match;
    if (yearRaw === undefined || monthRaw === undefined || dayRaw === undefined) {
      fail(`entrada.date inválida: ${value}`);
    }
    const year = Number(yearRaw);
    const month = Number(monthRaw);
    const day = Number(dayRaw);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() + 1 !== month
      || parsed.getUTCDate() !== day) {
      fail(`entrada.date inválida: ${value}`);
    }
    return { label: value };
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) fail('entrada.date inválida');
    const year = value.getUTCFullYear();
    const month = value.getUTCMonth() + 1;
    const day = value.getUTCDate();
    return {
      label: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    };
  }
  return fail('entrada.date deve ser YYYY-MM-DD ou Date');
}

function parseOverrides(value: unknown): StandardResolutionOverrides {
  if (value === undefined) return {};
  const raw = object(value, 'overrides');
  onlyKeys(raw, OVERRIDE_KEYS, 'overrides');
  const overrides: { version?: string; candidateDigest?: string } = {};
  if (raw.version !== undefined) {
    overrides.version = text(raw.version, 'overrides.version', 80);
  }
  if (raw.candidateDigest !== undefined) {
    const digest = text(raw.candidateDigest, 'overrides.candidateDigest', 71);
    if (!DIGEST.test(digest)) fail('overrides.candidateDigest deve ser sha256: com 64 hex');
    overrides.candidateDigest = digest;
  }
  return overrides;
}

/**
 * Confere o par evento+digest e a cadeia contínua desde a revisão 1. Não relê
 * o transporte: apenas garante que o input declarado como verificado é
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
    const digest = text(item.digest, `${label}.digest`, 71);
    if (!DIGEST.test(digest)) fail(`${label}.digest deve ser sha256: com 64 hex`);
    const event = object(item.event, `${label}.event`) as unknown as HistoryEvent;
    if (event.schema !== HISTORY_SCHEMA) fail(`${label}.event: schema inválido`);
    if (event.product !== expectedProduct) fail(`${label}.event: produto divergente`);
    if (event.revision !== index + 1) fail(`${label}.event: revisão fora de ordem`);
    if (event.previous !== previous) fail(`${label}.event: previous não aponta para o elo anterior`);
    if (!(HISTORY_KINDS as readonly string[]).includes(event.kind)) {
      fail(`${label}.event: kind inválido`);
    }
    if (!COMMIT.test(event.sourceCommit)) fail(`${label}.event: sourceCommit inválido`);
    if (typeof event.version !== 'string' || event.version.trim() === '') {
      fail(`${label}.event: version inválida`);
    }
    if (digestOf(event) !== digest) fail(`${label}: digest não corresponde ao evento`);
    records.push({ digest, event });
    previous = digest;
  });
  return records;
}

function parseStrictCandidate(value: string, label: string): ReleaseVersion {
  let parsed: ReleaseVersion;
  try {
    parsed = parseVersion(value);
  } catch {
    return fail(`${label}: versão inválida: ${value}`);
  }
  if (parsed.rc === null || formatVersion(parsed, 'strict') !== value) {
    fail(`${label}: exige versão estrita YYYY.MM.DD-rcNN: ${value}`);
  }
  return parsed;
}

function latestVersion(records: readonly HistoryRecord[]): string | undefined {
  let latest: ReleaseVersion | undefined;
  let raw: string | undefined;
  for (const record of records) {
    let parsed: ReleaseVersion;
    try {
      parsed = parseVersion(record.event.version);
    } catch {
      fail(`versão inválida no histórico: ${record.event.version}`);
    }
    if (latest === undefined || compareVersions(parsed, latest) > 0) {
      latest = parsed;
      raw = record.event.version;
    }
  }
  return raw;
}

function candidatesFor(records: readonly HistoryRecord[], commit: string): readonly HistoryRecord[] {
  return records.filter((record) => record.event.kind === 'candidate-published'
    && record.event.sourceCommit === commit);
}

function resolveQa(context: Context): QaResolution {
  const { product: expectedProduct, commit: sourceCommit, date, records, overrides } = context;
  if (overrides.candidateDigest !== undefined) {
    fail('overrides.candidateDigest só se aplica à ref main');
  }
  if (overrides.version !== undefined) {
    parseStrictCandidate(overrides.version, 'overrides.version');
  }

  const candidates = candidatesFor(records, sourceCommit);
  if (candidates.length > 0) {
    let selected = candidates;
    if (overrides.version !== undefined) {
      selected = candidates.filter((record) => record.event.version === overrides.version);
      if (selected.length !== 1) {
        fail(selected.length === 0
          ? `commit ${sourceCommit} já tem candidate em outra versão; o replay não pode trocar a versão`
          : `mais de um candidate do commit ${sourceCommit} usa a versão ${overrides.version}`);
      }
    } else if (candidates.length > 1) {
      fail(`commit ${sourceCommit} tem ${candidates.length} candidates; informe overrides.version`);
    }
    const candidate = selected[0];
    if (candidate === undefined) fail(`candidate ausente para o commit ${sourceCommit}`);
    parseStrictCandidate(candidate.event.version, `candidate ${candidate.digest}`);
    return {
      ref: 'qa',
      product: expectedProduct,
      version: candidate.event.version,
      sourceCommit,
      date: date.label,
      replay: true,
      candidateDigest: candidate.digest,
    };
  }

  let version: string;
  if (overrides.version !== undefined) {
    const collision = records.find((record) => record.event.version === overrides.version);
    if (collision !== undefined) {
      fail(`versão ${overrides.version} já registrada na revisão ${collision.event.revision}`);
    }
    version = overrides.version;
  } else {
    try {
      version = nextVersion({ latest: latestVersion(records), date: date.label });
    } catch (error) {
      return fail(error instanceof Error ? error.message : 'não foi possível resolver a versão');
    }
  }
  parseStrictCandidate(version, 'versão resolvida');
  return {
    ref: 'qa',
    product: expectedProduct,
    version,
    sourceCommit,
    date: date.label,
    replay: false,
    candidateDigest: null,
  };
}

function mainResult(context: Context, candidate: HistoryRecord): MainResolution {
  parseStrictCandidate(candidate.event.version, `candidate ${candidate.digest}`);
  return {
    ref: 'main',
    product: context.product,
    version: candidate.event.version,
    sourceCommit: context.commit,
    date: context.date.label,
    candidateDigest: candidate.digest,
    authorizationRequired: true,
    promotionExecuted: false,
  };
}

function resolveMain(context: Context): MainResolution {
  const { commit: sourceCommit, records, overrides } = context;
  if (overrides.version !== undefined) {
    parseStrictCandidate(overrides.version, 'overrides.version');
  }

  // Seleção explícita por commit/versão/digest. O head nunca é consultado:
  // sua posição não indica qual candidate deve ser promovido.
  const candidates = candidatesFor(records, sourceCommit);

  if (overrides.candidateDigest !== undefined) {
    const selected = records.find((record) => record.digest === overrides.candidateDigest);
    if (selected === undefined) fail('overrides.candidateDigest não pertence ao histórico verificado');
    if (selected.event.kind !== 'candidate-published') {
      fail('overrides.candidateDigest não aponta para um candidate publicado');
    }
    if (selected.event.sourceCommit !== sourceCommit) {
      fail('overrides.candidateDigest pertence a outro commit');
    }
    if (overrides.version !== undefined && selected.event.version !== overrides.version) {
      fail('overrides.candidateDigest não corresponde à versão informada');
    }
    return mainResult(context, selected);
  }

  if (candidates.length === 0) {
    fail(`nenhum candidate publicado para o commit ${sourceCommit}`);
  }
  if (candidates.length > 1) {
    fail(`commit ${sourceCommit} tem ${candidates.length} candidates; informe overrides.candidateDigest`);
  }
  const candidate = candidates[0];
  if (candidate === undefined) fail(`candidate ausente para o commit ${sourceCommit}`);
  if (overrides.version !== undefined && candidate.event.version !== overrides.version) {
    fail(`candidate do commit ${sourceCommit} não usa a versão ${overrides.version}`);
  }
  return mainResult(context, candidate);
}

/**
 * Resolve a versão/candidate standard a partir do histórico verificado.
 * Função pura: não grava, não publica e não promove.
 */
export function resolveStandard(input: unknown): StandardResolution {
  const raw = object(input, 'entrada');
  onlyKeys(raw, INPUT_KEYS, 'entrada');
  const expectedProduct = product(raw.product);
  const ref = standardRef(raw.ref);
  const sourceCommit = commit(raw.commit);
  const date = utcDate(raw.date);
  const records = verifiedChain(raw.records, expectedProduct);
  const overrides = parseOverrides(raw.overrides);
  const context: Context = {
    product: expectedProduct,
    commit: sourceCommit,
    date,
    records,
    overrides,
  };
  return ref === 'qa' ? resolveQa(context) : resolveMain(context);
}
