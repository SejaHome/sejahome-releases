/**
 * Metadados da versão instalada (`data/<repo>/config/version.json`).
 *
 * A identidade instalada é composta por ambiente, versão, commit completo e
 * digests completos. O ambiente não é inferido da versão.
 *
 * - DEV: a versão é CalVer local `YYYY.MM.DD+dev`, inicializada pela data UTC
 *   na primeira publicação local (`initializeDevVersion`) e preservada nas
 *   publicações seguintes (`resolveDevVersion`). `null` remanesce aceito apenas
 *   em metadados DEV anteriores a essa inicialização.
 * - QA/PROD: a versão é oficial (candidate/final), no formato vigente e sem
 *   `+dev`.
 *
 * `devReference` existe só em DEV e guarda a última publicação oficial
 * conhecida (versão oficial, commit e artefatos); publicações oficiais a
 * atualizam sem alterar a identidade DEV. O rótulo visual (`+dev`, `-DEV`,
 * `-QA`) é derivado na leitura e nunca duplica o sufixo já gravado.
 *
 * A leitura é dinâmica: nenhum cache ou inode é mantido entre chamadas. A
 * escrita grava um temporário no mesmo diretório e substitui por `rename`
 * atômico. O chamador deve compor a escrita sob o lock do destino; este módulo
 * não adquire lock nem implementa concorrência própria.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv';

export const INSTALL_ENVIRONMENTS = ['dev', 'qa', 'prod'] as const;
export type InstallEnvironment = (typeof INSTALL_ENVIRONMENTS)[number];

export type InstalledArtifact = {
  readonly name: string;
  readonly digest: string;
};

/**
 * Última release oficial conhecida pelo DEV. `version` é a base oficial, sem
 * `+dev`; `null` significa que ainda não há oficial.
 *
 * `revision` e `record` são opcionais e sempre aparecem juntos: identificam a
 * revisão do histórico oficial e o digest do registro correspondente. Um
 * `devReference` legado, anterior a esses campos, continua aceito sem eles.
 */
export type DevReference = {
  readonly version: string | null;
  readonly commit: string;
  readonly artifacts: readonly InstalledArtifact[];
  /** Revisão do histórico oficial; presente somente junto de `record`. */
  readonly revision?: number;
  /** Digest sha256 do registro do histórico; presente somente junto de `revision`. */
  readonly record?: string;
};

export type InstalledVersion = {
  readonly schema: 1;
  readonly environment: InstallEnvironment;
  /**
   * Versão da identidade instalada. Em DEV é CalVer local `YYYY.MM.DD+dev`
   * (ou `null` em metadado anterior à inicialização); em QA/PROD é a versão
   * oficial instalada.
   */
  readonly version: string | null;
  readonly commit: string;
  readonly artifacts: readonly InstalledArtifact[];
  readonly installedAt?: string;
  readonly devReference?: DevReference | null;
};

export type InstalledVersionOptions = {
  readonly label?: string;
};

export class InstalledVersionError extends Error {
  override readonly name = 'InstalledVersionError';

  constructor(readonly label: string, readonly issues: readonly string[]) {
    super(`${label}: ${issues.join('; ')}`);
  }
}

const schemaRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../schemas');
const ajv = new Ajv2020({ allErrors: true, strict: true });
const validateSchema: ValidateFunction = ajv.compile(
  JSON.parse(readFileSync(resolve(schemaRoot, 'installed-version.schema.json'), 'utf8')) as object,
);

/** CalVer local da identidade DEV: `YYYY.MM.DD+dev`. */
const DEV_VERSION_PATTERN = /^[0-9]{4}\.(0[1-9]|1[0-2])\.(0[1-9]|[1-9][0-9])\+dev$/;

/** Digest completo sha256 usado por artefatos e pelo registro do histórico. */
const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** Indica se `version` é uma versão local DEV no formato `YYYY.MM.DD+dev`. */
export function isDevVersion(version: string): boolean {
  return DEV_VERSION_PATTERN.test(version);
}

/**
 * Inicializa a versão DEV a partir da data UTC. É a primeira publicação local
 * que chama esta função; não há valor fixo nem consulta a GitHub.
 */
export function initializeDevVersion(date: Date): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new InstalledVersionError('installed-version', [
      'data inválida para inicializar a versão DEV',
    ]);
  }
  return `${date.toISOString().slice(0, 10).replaceAll('-', '.')}+dev`;
}

/**
 * Resolve a versão DEV de uma nova publicação local: preserva a versão
 * `+dev` já existente e inicializa pela data UTC apenas quando ainda não há
 * versão (primeira publicação ou metadado legado com `version` nula).
 */
export function resolveDevVersion(previous: string | null, date: Date): string {
  return previous !== null && isDevVersion(previous)
    ? previous
    : initializeDevVersion(date);
}

export function validateInstalledVersion(
  raw: unknown,
  options: InstalledVersionOptions = {},
): InstalledVersion {
  const label = options.label ?? 'version.json';
  if (!validateSchema(raw)) {
    throw new InstalledVersionError(label, formatErrors(validateSchema.errors));
  }

  const value = raw as InstalledVersion;
  const issues: string[] = [];
  if (value.environment === 'dev') {
    if (value.version !== null && !isDevVersion(value.version)) {
      issues.push(
        'environment dev exige versão local YYYY.MM.DD+dev (ou null apenas antes da inicialização)',
      );
    }
    if (value.devReference != null) {
      validateDevReference(value.devReference, issues);
    }
  } else {
    if (value.version === null) {
      issues.push(`environment ${value.environment} exige versão oficial instalada`);
    } else if (isDevVersion(value.version)) {
      issues.push('sufixo +dev pertence apenas à identidade DEV; ambientes oficiais usam versão oficial');
    }
    if (value.devReference != null) {
      issues.push('devReference só existe em environment dev');
    }
  }
  if (issues.length > 0) {
    throw new InstalledVersionError(label, issues);
  }
  return value;
}

/**
 * Lê e valida o metadata a cada chamada. Não há cache: uma substituição
 * atômica feita por outro processo é observada na próxima leitura.
 */
export function readInstalledVersion(file: string): InstalledVersion {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new InstalledVersionError(file, [`não foi possível ler: ${messageOf(error)}`]);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new InstalledVersionError(file, ['JSON inválido']);
  }
  return validateInstalledVersion(parsed, { label: file });
}

/**
 * Grava o metadata de forma atômica: temporário exclusivo no mesmo diretório,
 * `fsync` e `rename` sobre o destino. O arquivo temporário é removido em
 * qualquer falha e o metadata anterior permanece (ou segue ausente).
 *
 * Não adquire lock. A composição de leitura + escrita deve ocorrer sob o lock
 * exclusivo do destino, como nas demais operações de instalação.
 */
export function writeInstalledVersion(file: string, value: InstalledVersion): InstalledVersion {
  const normalized = validateInstalledVersion(value, { label: file });
  const target = resolve(file);
  const directory = dirname(target);
  const temporary = join(
    directory,
    `.${basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  const payload = `${JSON.stringify(normalized, null, 2)}\n`;

  let descriptor: number | undefined;
  try {
    mkdirSync(directory, { recursive: true });
    descriptor = openSync(temporary, 'wx', 0o644);
    writeSync(descriptor, payload);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, target);
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // O descritor já pode ter sido fechado; a limpeza do temporário segue.
      }
    }
    try {
      unlinkSync(temporary);
    } catch {
      // O temporário pode não ter sido criado ou já pode ter sido renomeado.
    }
    throw new InstalledVersionError(file, [
      `falha ao gravar metadata atômica: ${messageOf(error)}; metadata anterior preservado ou ausente`,
    ]);
  }
  return normalized;
}

/**
 * Atualiza somente a referência DEV, preservando a identidade instalada
 * (ambiente, versão, commit, artefatos e instalação). Exige `environment` dev.
 * Deve ser chamada sob o lock do destino.
 */
export function updateDevReference(
  file: string,
  reference: DevReference | null,
): InstalledVersion {
  const current = readInstalledVersion(file);
  if (current.environment !== 'dev') {
    throw new InstalledVersionError(file, ['referência DEV exige environment dev']);
  }
  return writeInstalledVersion(file, { ...current, devReference: reference });
}

/**
 * Projeção pública da identidade instalada: somente os campos estáveis entre
 * publicações idênticas. Sem caminhos, digests, instalação ou timestamps; em
 * DEV a referência oficial aparece apenas como `devReference` (a versão).
 */
export type PublicInstalledVersion = {
  readonly schema: 1;
  readonly environment: InstallEnvironment;
  readonly version: string | null;
  readonly commit: string;
  readonly devReference?: string;
};

export function publicInstalledVersion(value: InstalledVersion): PublicInstalledVersion {
  const reference = value.devReference?.version;
  return {
    schema: value.schema,
    environment: value.environment,
    version: value.version,
    commit: value.commit,
    ...(reference ? { devReference: reference } : {}),
  };
}

/**
 * Rótulo visual. Exemplos:
 * - DEV inicializado: `AYHA-DEV 2026.12.11+dev`
 * - DEV legado, só com oficial: `AYHA-DEV 2026.12.03-rc08+dev`
 * - DEV sem versão nem oficial: `AYHA-DEV`
 * - QA: `AYHA-QA 2026.12.03-rc08`
 * - PROD: `AYHA 2026.12.03`
 *
 * O sufixo `+dev` já pertence à versão DEV gravada; o rótulo não o duplica.
 */
export function formatInstalledLabel(value: InstalledVersion, product: string): string {
  const name = product.trim();
  if (name.length === 0) {
    throw new InstalledVersionError('version.json', ['produto obrigatório para exibição']);
  }
  if (value.environment === 'dev') {
    if (value.version !== null) {
      return `${name}-DEV ${value.version}`;
    }
    const base = value.devReference?.version ?? null;
    return base === null ? `${name}-DEV` : `${name}-DEV ${base}+dev`;
  }
  if (value.version === null) {
    throw new InstalledVersionError('version.json', [
      `environment ${value.environment} exige versão instalada`,
    ]);
  }
  return value.environment === 'qa' ? `${name}-QA ${value.version}` : `${name} ${value.version}`;
}

/**
 * Valida a vinculação opcional de `revision` e `record` na referência DEV.
 * Legado sem ambos continua válido; presença parcial é inválida; quando
 * presentes, a revisão é inteira positiva e o registro é digest sha256.
 */
function validateDevReference(reference: DevReference, issues: string[]): void {
  const hasRevision = reference.revision !== undefined;
  const hasRecord = reference.record !== undefined;
  if (hasRevision !== hasRecord) {
    issues.push('devReference exige revision e record juntos ou ambos ausentes');
    return;
  }
  if (!hasRevision) return;
  if (
    typeof reference.revision !== 'number'
    || !Number.isInteger(reference.revision)
    || reference.revision < 1
  ) {
    issues.push('devReference.revision exige inteiro maior ou igual a 1');
  }
  if (typeof reference.record !== 'string' || !SHA256_DIGEST_PATTERN.test(reference.record)) {
    issues.push('devReference.record exige digest sha256 de 64 hexadecimais minúsculos');
  }
}

function formatErrors(errors: readonly ErrorObject[] | null | undefined): string[] {
  return (errors ?? []).map((error) => `${error.instancePath || '/'} ${error.message ?? 'inválido'}`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
