#!/usr/bin/env node
/**
 * stack-target-env.mjs — resolve a referência `env` do manifesto sob o root
 * local de configuração, sem ler nem copiar conteúdo.
 *
 * O manifesto declara `env` como caminho relativo ao artefato de release. No
 * host, porém, o arquivo de ambiente efetivo pertence à configuração local, não
 * ao bundle verificado. Este helper recebe o valor declarado e um root local
 * injetado explicitamente, nunca o root do bundle, e devolve o caminho
 * absoluto canônico pronto para virar `--env-file`.
 *
 * Regras deste recorte:
 *   - `root` é obrigatório somente quando `env` é declarado; o helper não tem
 *     root padrão, não consulta o ambiente do processo e não deriva caminho do
 *     bundle;
 *   - `env` precisa casar com o caminho relativo canônico do manifesto: sem
 *     barra inicial, letra de unidade, `\`, segmento vazio, `.` ou `..`;
 *     aliases e travessia são recusados antes de tocar o sistema de arquivos;
 *   - o root e o candidato são resolvidos por `realpath`; o arquivo precisa ser
 *     regular, legível e continuar contido no root real, o que recusa link
 *     simbólico ou físico que escape;
 *   - `env` declarado com root ou arquivo ausente falha; `env` não declarado
 *     devolve `envFile: null` sem exigir root;
 *   - conteúdo nunca é lido, impresso, copiado ou devolvido; erros carregam
 *     somente código, id e campo, nunca conteúdo ou caminho de segredo;
 *   - `profiles` explícitos são validados e devolvidos congelados; quando
 *     omitidos, o resultado é `null` e o Compose lê `COMPOSE_PROFILES` do
 *     `--env-file` local. Não há `source`, `eval` nem herança de
 *     `COMPOSE_PROFILES` do processo chamador;
 *   - o resultado é um fragmento de plano (`envFile`, `profiles`) para o render
 *     plano compartilhado futuro consumir sem reler o manifesto.
 *
 * Sem rede, sem Docker, sem escrita.
 */

import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';

/** Mesmo formato de caminho relativo canônico usado pelo manifesto. */
const ARTIFACT_PATH_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

const ALLOWED_OPTIONS = new Set(['env', 'configRoot', 'id', 'profiles']);

/**
 * Erro seguro da resolução de ambiente. `message` nunca inclui conteúdo do
 * arquivo, valores de ambiente ou caminho de segredo.
 */
export class StackTargetEnvError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ id?: string }} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StackTargetEnvError';
    this.code = code;
    if (details.id !== undefined) this.id = details.id;
  }
}

/**
 * Resolve a referência `env` de uma entrada de stack sob o root local.
 *
 * @param {{
 *   env?: string,
 *   configRoot?: string,
 *   id?: string,
 *   profiles?: readonly string[],
 * }} options
 * @returns {Readonly<{
 *   id?: string,
 *   envFile: string | null,
 *   profiles: readonly string[] | null,
 * }>}
 */
export function resolveStackTargetEnv(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new StackTargetEnvError('env-input-invalid', 'opções de ambiente inválidas');
  }

  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTIONS.has(key)) {
      throw new StackTargetEnvError(
        'env-input-invalid',
        `opção desconhecida: ${safeKey(key)}`,
      );
    }
  }

  const { env, configRoot, id, profiles } = options;
  const label = safeId(id);
  const profileList = normalizeProfiles(profiles, label);
  const envFile = env === undefined ? null : resolveEnvFile(env, configRoot, label);

  /** @type {{ id?: string, envFile: string | null, profiles: readonly string[] | null }} */
  const result = { envFile, profiles: profileList };
  if (id !== undefined) result.id = id;
  return Object.freeze(result);
}

/**
 * @param {unknown} env
 * @param {unknown} configRoot
 * @param {string} label
 * @returns {string}
 */
function resolveEnvFile(env, configRoot, label) {
  const relative = normalizeRelativeEnv(env, label);
  const root = normalizeRoot(configRoot, label);

  let absolutePath;
  try {
    absolutePath = realpathSync(resolve(root, relative));
  } catch (error) {
    throw fileError(error, label);
  }

  if (!isInside(root, absolutePath)) {
    throw new StackTargetEnvError(
      'env-path-escape',
      `${label}: env escapa do root de configuração`,
      safeDetails(label),
    );
  }

  let stat;
  try {
    stat = statSync(absolutePath);
  } catch (error) {
    throw fileError(error, label);
  }
  if (!stat.isFile()) {
    throw new StackTargetEnvError('env-file-not-regular', `${label}: env não é arquivo regular`, {
      ...safeDetails(label),
    });
  }

  try {
    accessSync(absolutePath, constants.R_OK);
  } catch (error) {
    throw fileError(error, label);
  }

  return absolutePath;
}

/**
 * @param {unknown} env
 * @param {string} label
 * @returns {string}
 */
function normalizeRelativeEnv(env, label) {
  if (typeof env !== 'string' || env.length === 0) {
    throw new StackTargetEnvError('env-ref-invalid', `${label}: env com caminho inválido`);
  }
  if (
    !ARTIFACT_PATH_PATTERN.test(env) ||
    env.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    throw new StackTargetEnvError('env-ref-invalid', `${label}: env com caminho inválido`);
  }
  return env;
}

/**
 * @param {unknown} configRoot
 * @param {string} label
 * @returns {string}
 */
function normalizeRoot(configRoot, label) {
  if (typeof configRoot !== 'string' || configRoot.length === 0 || !isAbsolute(configRoot)) {
    throw new StackTargetEnvError(
      'env-root-missing',
      `${label}: env declarado sem root local de configuração válido`,
    );
  }

  let root;
  try {
    root = realpathSync(configRoot);
  } catch {
    throw new StackTargetEnvError(
      'env-root-missing',
      `${label}: root local de configuração ausente`,
    );
  }

  let stat;
  try {
    stat = statSync(root);
  } catch {
    throw new StackTargetEnvError(
      'env-root-missing',
      `${label}: root local de configuração ausente`,
    );
  }
  if (!stat.isDirectory()) {
    throw new StackTargetEnvError(
      'env-root-missing',
      `${label}: root local de configuração não é diretório`,
    );
  }

  return root;
}

/**
 * @param {readonly string[] | undefined} profiles
 * @param {string} label
 * @returns {readonly string[] | null}
 */
function normalizeProfiles(profiles, label) {
  if (profiles === undefined) return null;
  if (!Array.isArray(profiles)) {
    throw new StackTargetEnvError('env-profiles-invalid', `${label}: profiles inválidos`);
  }

  const seen = new Set();
  const normalized = [];
  for (const profile of profiles) {
    if (typeof profile !== 'string' || !PROFILE_PATTERN.test(profile) || seen.has(profile)) {
      throw new StackTargetEnvError('env-profiles-invalid', `${label}: profiles inválidos`);
    }
    seen.add(profile);
    normalized.push(profile);
  }
  return Object.freeze(normalized);
}

/**
 * @param {unknown} error
 * @param {string} label
 * @returns {StackTargetEnvError}
 */
function fileError(error, label) {
  const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : '';
  if (code === 'EACCES' || code === 'EPERM') {
    return new StackTargetEnvError('env-file-unreadable', `${label}: env ilegível`, {
      ...safeDetails(label),
    });
  }
  if (code === 'ELOOP') {
    return new StackTargetEnvError('env-path-escape', `${label}: env com link ambíguo`, {
      ...safeDetails(label),
    });
  }
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new StackTargetEnvError('env-file-missing', `${label}: env ausente no root`, {
      ...safeDetails(label),
    });
  }
  return new StackTargetEnvError('env-file-missing', `${label}: env indisponível`, {
    ...safeDetails(label),
  });
}

/**
 * @param {string} root
 * @param {string} candidate
 * @returns {boolean}
 */
function isInside(root, candidate) {
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

/**
 * Detalhes seguros do erro: só inclui id quando ele é um id válido de stack.
 *
 * @param {string} label
 * @returns {{ id?: string }}
 */
function safeDetails(label) {
  return label === 'stack' ? {} : { id: label };
}

/**
 * Rótulo seguro para mensagens: usa o id somente no formato do manifesto e
 * nunca ecoa valor arbitrário recebido do chamador.
 *
 * @param {unknown} id
 * @returns {string}
 */
function safeId(id) {
  return typeof id === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(id) ? id : 'stack';
}

/**
 * @param {string} key
 * @returns {string}
 */
function safeKey(key) {
  return typeof key === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(key) ? key : '<inválida>';
}
