/**
 * Metadados da versão instalada (`data/<repo>/config/version.json`).
 *
 * A identidade instalada é composta por ambiente, versão oficial, commit
 * completo e digests completos. O ambiente não é inferido da versão e a
 * referência DEV não se confunde com a identidade: em DEV a versão instalada é
 * `null` e a última release oficial fica em `devReference`, sem `+dev` nos
 * dados. O rótulo visual (`+dev`, `-DEV`, `-QA`) é derivado apenas na leitura.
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
 */
export type DevReference = {
  readonly version: string | null;
  readonly commit: string;
  readonly artifacts: readonly InstalledArtifact[];
};

export type InstalledVersion = {
  readonly schema: 1;
  readonly environment: InstallEnvironment;
  /** Versão oficial instalada. Em DEV é `null`: a oficial é apenas referência. */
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
  if (JSON.stringify(value).includes('+dev')) {
    issues.push('metadata não aceita sufixo +dev; guarde a base oficial e derive o rótulo de exibição');
  }
  if (value.environment === 'dev' && value.version !== null) {
    issues.push('environment dev exige version null; a oficial pertence a devReference, não à identidade');
  }
  if (value.environment !== 'dev' && value.devReference != null) {
    issues.push('devReference só existe em environment dev');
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
 * - DEV com oficial: `AYHA-DEV 2026.12.03-rc08+dev`
 * - DEV sem oficial: `AYHA-DEV`
 * - QA: `AYHA-QA 2026.12.03-rc08`
 * - PROD: `AYHA 2026.12.03`
 */
export function formatInstalledLabel(value: InstalledVersion, product: string): string {
  const name = product.trim();
  if (name.length === 0) {
    throw new InstalledVersionError('version.json', ['produto obrigatório para exibição']);
  }
  if (value.environment === 'dev') {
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

function formatErrors(errors: readonly ErrorObject[] | null | undefined): string[] {
  return (errors ?? []).map((error) => `${error.instancePath || '/'} ${error.message ?? 'inválido'}`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
