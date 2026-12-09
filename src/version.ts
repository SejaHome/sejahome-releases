/**
 * Contrato de versão da SejaHome.
 *
 * Formatos de leitura:
 * - legado:        `2026.11.01~rc1`
 * - tag OCI legada: `2026.11.01-rc1` (quando inequívoca)
 * - moderno:       `2026.11.01-rc.1`
 * - estrito:       `2026.11.01-rc01` (candidate publicável)
 * - final:         `2026.11.01`
 *
 * `NN` é a sequência dentro do mês, nunca o dia. RC publicável vai de `01` a
 * `99` e o estrito sempre usa dois dígitos. O final ordena depois de todas as
 * RCs da mesma linha. Formas legadas são lidas sem renomear a chave publicada.
 */

export type VersionFormat = 'legacy' | 'legacy-oci' | 'modern' | 'strict' | 'final';

export type ReleaseVersion = {
  readonly year: number;
  readonly month: number;
  readonly sequence: number;
  readonly rc: number | null;
  readonly format: VersionFormat;
};

const VERSION_PATTERN =
  /^(\d{4})\.(\d{2})\.(\d{2})(?:(?:~rc([1-9]\d*))|(?:-rc\.([1-9]\d*))|(?:-rc(\d{2}))|(?:-rc([1-9]\d*)))?$/;

const SAO_PAULO_TIME_ZONE = 'America/Sao_Paulo';

export class VersionError extends Error {
  override readonly name = 'VersionError';
}

export function parseVersion(value: string): ReleaseVersion {
  const match = VERSION_PATTERN.exec(value);
  if (!match) {
    throw new VersionError(`Versão inválida: ${value}`);
  }
  const [, yearRaw, monthRaw, sequenceRaw, legacyRc, modernRc, strictRc, ociRc] = match;
  if (yearRaw === undefined || monthRaw === undefined || sequenceRaw === undefined) {
    throw new VersionError(`Versão inválida: ${value}`);
  }
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const sequence = Number(sequenceRaw);
  if (month < 1 || month > 12) {
    throw new VersionError(`Versão inválida: ${value} (mês fora de 01..12)`);
  }
  if (sequence < 1) {
    throw new VersionError(`Versão inválida: ${value} (sequência começa em 01)`);
  }
  const rcRaw = legacyRc ?? modernRc ?? strictRc ?? ociRc;
  const rc = rcRaw === undefined ? null : Number(rcRaw);
  if (rc !== null && rc < 1) {
    throw new VersionError(`Versão inválida: ${value} (RC começa em 01)`);
  }
  const format: VersionFormat =
    rc === null
      ? 'final'
      : legacyRc !== undefined
        ? 'legacy'
        : modernRc !== undefined
          ? 'modern'
          : strictRc !== undefined
            ? 'strict'
            : 'legacy-oci';
  return { year, month, sequence, rc, format };
}

export function isReleaseVersion(value: string): boolean {
  try {
    parseVersion(value);
    return true;
  } catch {
    return false;
  }
}

export function formatVersion(version: ReleaseVersion, format: VersionFormat = 'legacy'): string {
  const base = `${version.year}.${pad2(version.month)}.${pad2(version.sequence)}`;
  if (version.rc === null) {
    return base;
  }
  if (format === 'final') {
    throw new VersionError(`Versão com RC não tem formato final: ${base}~rc${version.rc}`);
  }
  if (format === 'strict') {
    if (version.rc < 1 || version.rc > 99) {
      throw new VersionError(
        `RC fora de 01..99 não é identificador publicável: ${base}-rc${version.rc}`,
      );
    }
    return `${base}-rc${pad2(version.rc)}`;
  }
  if (format === 'legacy') {
    return `${base}~rc${version.rc}`;
  }
  if (format === 'legacy-oci') {
    return `${base}-rc${version.rc}`;
  }
  return `${base}-rc.${version.rc}`;
}

export function formatLegacy(version: ReleaseVersion): string {
  return formatVersion(version, 'legacy');
}

/**
 * Ordena versões. Retorna negativo se `a` vem antes de `b`.
 * Final da linha vem depois de todas as RCs da mesma linha.
 */
export function compareVersions(a: string | ReleaseVersion, b: string | ReleaseVersion): number {
  const left = typeof a === 'string' ? parseVersion(a) : a;
  const right = typeof b === 'string' ? parseVersion(b) : b;
  if (left.year !== right.year) return left.year - right.year;
  if (left.month !== right.month) return left.month - right.month;
  if (left.sequence !== right.sequence) return left.sequence - right.sequence;
  if (left.rc === right.rc) return 0;
  if (left.rc === null) return 1;
  if (right.rc === null) return -1;
  return left.rc - right.rc;
}

/**
 * Tag OCI: o legado troca somente `~` por `-`; os demais formatos permanecem.
 * Valida a versão antes de converter e não renomeia chaves já publicadas.
 */
export function ociTag(value: string): string {
  parseVersion(value);
  return value.replace('~', '-');
}

export type NextVersionInput = {
  /** Última versão conhecida. Ausente significa começar a linha do mês. */
  latest?: string;
  /**
   * Data de referência (`YYYY-MM-DD`) ou `Date`. Usa ano e mês. Um `Date` é
   * lido no calendário `America/Sao_Paulo`.
   */
  date: string | Date;
};

/**
 * Próxima RC no formato estrito `AAAA.MM.NN-rcXX`, que é o candidate
 * publicável.
 *
 * - última `2026.11.03` + novembro/2026 -> `2026.11.04-rc01`
 * - última `2026.11.04~rc1` + novembro/2026 -> `2026.11.04-rc02`
 * - última `2026.11.04~rc2` + dezembro/2026 -> `2026.12.01-rc01`
 */
export function nextVersion(input: NextVersionInput): string {
  const reference = parseReferenceDate(input.date);
  const latest = input.latest === undefined ? null : parseVersion(input.latest);
  const referenceLine = reference.year * 12 + reference.month;

  if (latest === null) {
    return strictCandidate(reference.year, reference.month, 1, 1);
  }
  const latestLine = latest.year * 12 + latest.month;
  if (referenceLine > latestLine) {
    return strictCandidate(reference.year, reference.month, 1, 1);
  }
  if (referenceLine < latestLine) {
    throw new VersionError(
      `Data de referência ${reference.year}-${pad2(reference.month)} é anterior à última versão ${formatLegacy(latest)}`,
    );
  }
  if (latest.rc !== null) {
    const nextRc = latest.rc + 1;
    if (nextRc > 99) {
      throw new VersionError(
        `RC mensal esgotado para ${latest.year}.${pad2(latest.month)}: ${formatLegacy(latest)}`,
      );
    }
    return strictCandidate(latest.year, latest.month, latest.sequence, nextRc);
  }
  const nextSequence = latest.sequence + 1;
  if (nextSequence > 99) {
    throw new VersionError(
      `Sequência mensal esgotada para ${reference.year}.${pad2(reference.month)}`,
    );
  }
  return strictCandidate(latest.year, latest.month, nextSequence, 1);
}

/**
 * Indica se a linha da versão já caducou para a data de referência.
 *
 * A elegibilidade termina na virada do mês no calendário
 * `America/Sao_Paulo`: o candidate do mês corrente continua elegível até o
 * último instante do mês, e o candidate do mês anterior não é elegível.
 * Função pura: não consulta o relógio.
 */
export function isCandidateExpired(
  version: string | ReleaseVersion,
  reference: string | Date,
): boolean {
  const parsed = typeof version === 'string' ? parseVersion(version) : version;
  const date = parseReferenceDate(reference);
  return parsed.year * 12 + parsed.month < date.year * 12 + date.month;
}

function strictCandidate(year: number, month: number, sequence: number, rc: number): string {
  return formatVersion(
    { year, month, sequence, rc, format: 'strict' },
    'strict',
  );
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function parseReferenceDate(value: string | Date): { year: number; month: number } {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new VersionError('Data de referência inválida');
    return saoPauloYearMonth(value);
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new VersionError(`Data de referência inválida: ${value} (use YYYY-MM-DD)`);
  const [, yearRaw, monthRaw, dayRaw] = match;
  if (yearRaw === undefined || monthRaw === undefined || dayRaw === undefined) {
    throw new VersionError(`Data de referência inválida: ${value}`);
  }
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() + 1 !== month ||
    parsed.getUTCDate() !== day
  ) {
    throw new VersionError(`Data de referência inválida: ${value}`);
  }
  return { year, month };
}

function saoPauloYearMonth(value: Date): { year: number; month: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: SAO_PAULO_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(value);
  let year: number | undefined;
  let month: number | undefined;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    if (part.type === 'month') month = Number(part.value);
  }
  if (year === undefined || month === undefined) {
    throw new VersionError('Data de referência inválida');
  }
  return { year, month };
}
