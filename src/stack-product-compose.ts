/**
 * Preparação pura do Compose oficial de um stack de produto.
 *
 * O Compose de origem é operacional e pode conter imagem por tag, portas com
 * interpolação de ambiente e mounts relativos a `../volumes`. Esta função
 * devolve o mesmo Compose com os campos que o bundle precisa fixar:
 *
 * - `name` recebe o projeto Compose explícito;
 * - o serviço indicado recebe a imagem imutável, já fixada por digest;
 * - as portas publicadas ficam materiais, com bind e porta de host explícitos
 *   ou resolvidos pelo ambiente operacional informado;
 * - todo mount relativo a `../volumes` passa a apontar para a raiz `volumes/`
 *   do destino, recusando travessia e qualquer outro mount relativo.
 *
 * As demais chaves, a ordem e os comentários do documento são preservados. A
 * função não lê nem escreve arquivos, não gera bundle, não executa Docker e não
 * toca em workflow, aprovação, publicação ou produção.
 */

import { posix } from 'node:path';

import { isMap, isScalar, isSeq, parseDocument, Scalar } from 'yaml';
import type { Pair, YAMLMap } from 'yaml';

export type StackProductComposeInput = {
  /** Conteúdo YAML do Compose operacional de origem. */
  readonly compose: string;
  /** Serviço cuja imagem e portas serão fixadas. */
  readonly service: string;
  /** Referência imutável no formato `registry/repo@sha256:<64 hex>`. */
  readonly image: string;
  /** Nome Compose efetivo gravado em `name`. */
  readonly project: string;
  /** Endereço de bind no host; sobrescreve o valor do Compose. */
  readonly bind?: string;
  /** Porta de host; sobrescreve o valor do Compose. */
  readonly port?: number;
  /** Ambiente operacional usado em `${VAR}` e `${VAR:-padrão}`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Raiz `volumes/` do destino, absoluta e normalizada. */
  readonly volumesRoot: string;
};

export type StackProductComposeMount = {
  /** Serviço dono do mount. */
  readonly service: string;
  /** Origem relativa declarada no Compose de origem. */
  readonly origin: string;
  /** Origem absoluta já resolvida para o destino. */
  readonly source: string;
  /** Destino dentro do container. */
  readonly target: string;
};

export type StackProductComposeResult = {
  /** Compose preparado, terminado por uma quebra de linha. */
  readonly compose: string;
  readonly service: string;
  readonly image: string;
  readonly project: string;
  /** Publicações materiais do serviço, no formato Compose. */
  readonly ports: readonly string[];
  /** Somente mounts relativos convertidos de `../volumes`. */
  readonly mounts: readonly StackProductComposeMount[];
};

export class StackProductComposeError extends Error {
  override readonly name = 'StackProductComposeError';
}

const VOLUMES_PREFIX = '../volumes';
const IMAGE_PATTERN = /^[^\s@]+@sha256:[0-9a-f]{64}$/;
const PROJECT_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const SERVICE_PATTERN = /^[A-Za-z0-9._-]+$/;
const CONTROL_PATTERN = /[\u0000-\u001F\u007F]/;
const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

type ParsedPort = {
  bind?: string;
  host: number;
  container: number;
  protocol?: 'tcp' | 'udp';
};

/**
 * Prepara o Compose oficial a partir do texto operacional. Erros de contrato
 * são sempre `StackProductComposeError`, com o caminho do campo afetado.
 */
export function prepareStackProductCompose(
  input: StackProductComposeInput,
): StackProductComposeResult {
  const image = validateImage(input.image);
  const project = validateProject(input.project);
  const serviceName = validateService(input.service);
  const volumesRoot = validateVolumesRoot(input.volumesRoot);
  const env = input.env ?? {};

  const document = parseDocument(input.compose, { strict: true });
  if (document.errors.length > 0) {
    throw new StackProductComposeError(
      `Compose inválido: ${document.errors.map((error) => error.message).join('; ')}`,
    );
  }
  const root = asMap(document.contents);
  if (root === undefined) {
    throw new StackProductComposeError('Compose deve ser um mapa YAML');
  }

  const services = asMap(root.get('services'));
  if (services === undefined) {
    throw new StackProductComposeError('Compose deve conter um mapa services');
  }

  const service = asMap(services.get(serviceName));
  if (service === undefined) {
    throw new StackProductComposeError(`serviço não encontrado no Compose: ${serviceName}`);
  }

  root.set('name', new Scalar(project));
  service.set('image', new Scalar(image));

  const ports = preparePorts(service, serviceName, input, env);
  const mounts = prepareVolumes(services, volumesRoot);

  const text = document.toString();
  return {
    compose: text.endsWith('\n') ? text : `${text}\n`,
    service: serviceName,
    image,
    project,
    ports,
    mounts,
  };
}

function preparePorts(
  service: YAMLMap,
  serviceName: string,
  input: StackProductComposeInput,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const node = service.get('ports');
  if (node === undefined) {
    if (input.bind !== undefined || input.port !== undefined) {
      throw new StackProductComposeError(
        `services.${serviceName}.ports ausente: bind/porta não podem ser aplicados`,
      );
    }
    return [];
  }
  if (!isSeq(node)) {
    throw new StackProductComposeError(`services.${serviceName}.ports deve ser uma lista`);
  }
  if ((input.bind !== undefined || input.port !== undefined) && node.items.length !== 1) {
    throw new StackProductComposeError(
      `services.${serviceName}.ports: bind/porta explícitos exigem uma única publicação`,
    );
  }

  const resolved: string[] = [];
  node.items.forEach((item, index) => {
    const context = `services.${serviceName}.ports[${index}]`;
    const text = scalarText(item);
    if (text === undefined) {
      throw new StackProductComposeError(`${context} deve ser texto no formato Compose`);
    }
    const prepared = preparePort(text, input.bind, input.port, env, context);
    node.items[index] = new Scalar(prepared);
    resolved.push(prepared);
  });
  return resolved;
}

function preparePort(
  text: string,
  explicitBind: string | undefined,
  explicitPort: number | undefined,
  env: Readonly<Record<string, string | undefined>>,
  context: string,
): string {
  const parsed = parsePort(resolveOperationalEnv(text, env, context), context);

  if (explicitBind !== undefined) parsed.bind = normalizeBind(explicitBind, `${context}.bind`);
  if (explicitPort !== undefined) parsed.host = validatePortNumber(explicitPort, `${context}.port`);

  if (parsed.bind === undefined) {
    throw new StackProductComposeError(
      `${context}: bind do host é obrigatório; informe bind explícito ou declare-o no Compose`,
    );
  }
  return `${parsed.bind}:${parsed.host}:${parsed.container}${
    parsed.protocol === undefined ? '' : `/${parsed.protocol}`
  }`;
}

function parsePort(value: string, context: string): ParsedPort {
  if (value === '' || value.trim() !== value || CONTROL_PATTERN.test(value) || /\s/.test(value)) {
    throw new StackProductComposeError(`${context}: publicação inválida: "${value}"`);
  }

  let address = value;
  let protocol: 'tcp' | 'udp' | undefined;
  const slash = value.lastIndexOf('/');
  if (slash !== -1) {
    const suffix = value.slice(slash + 1);
    if (suffix !== 'tcp' && suffix !== 'udp') {
      throw new StackProductComposeError(`${context}: protocolo não suportado: ${suffix}`);
    }
    protocol = suffix;
    address = value.slice(0, slash);
  }

  let bind: string | undefined;
  if (address.startsWith('[')) {
    const close = address.indexOf(']');
    if (close === -1) {
      throw new StackProductComposeError(`${context}: bind IPv6 sem fechamento: "${value}"`);
    }
    bind = address.slice(0, close + 1);
    const remainder = address.slice(close + 1);
    if (!remainder.startsWith(':')) {
      throw new StackProductComposeError(`${context}: publicação inválida: "${value}"`);
    }
    address = remainder.slice(1);
  } else {
    const parts = address.split(':');
    if (parts.length > 3) {
      throw new StackProductComposeError(
        `${context}: publicação inválida (use [ipv6]:host:container): "${value}"`,
      );
    }
    if (parts.length === 3) {
      const [bindText, hostText, containerText] = parts;
      bind = bindText ?? '';
      address = `${hostText ?? ''}:${containerText ?? ''}`;
    }
  }

  const parts = address.split(':');
  if (parts.length !== 2) {
    throw new StackProductComposeError(
      `${context}: publicação "${value}" deve informar porta de host e de container`,
    );
  }
  const host = validatePortNumber(Number(parts[0]), `${context}.host`);
  const container = validatePortNumber(Number(parts[1]), `${context}.container`);

  return {
    ...(bind === undefined ? {} : { bind: normalizeBind(bind, `${context}.bind`) }),
    host,
    container,
    ...(protocol === undefined ? {} : { protocol }),
  };
}

function validatePortNumber(value: number, context: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new StackProductComposeError(`${context} deve ser inteiro entre 1 e 65535`);
  }
  return value;
}

function normalizeBind(value: string, context: string): string {
  if (
    value === '' ||
    CONTROL_PATTERN.test(value) ||
    /[\s/\\$]/.test(value)
  ) {
    throw new StackProductComposeError(`${context}: bind inválido: "${value}"`);
  }
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) {
      throw new StackProductComposeError(`${context}: bind IPv6 sem fechamento: "${value}"`);
    }
    const inner = value.slice(1, -1);
    if (!/^[0-9A-Fa-f:.]+$/.test(inner)) {
      throw new StackProductComposeError(`${context}: bind inválido: "${value}"`);
    }
    return `[${inner.toLowerCase()}]`;
  }
  if (value.includes(':')) {
    if (!/^[0-9A-Fa-f:.]+$/.test(value)) {
      throw new StackProductComposeError(`${context}: bind inválido: "${value}"`);
    }
    return `[${value.toLowerCase()}]`;
  }
  if (!/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new StackProductComposeError(`${context}: bind inválido: "${value}"`);
  }
  return value;
}

function prepareVolumes(
  services: YAMLMap,
  volumesRoot: string,
): readonly StackProductComposeMount[] {
  const mounts: StackProductComposeMount[] = [];

  for (const pair of services.items as readonly Pair<unknown, unknown>[]) {
    const serviceName = scalarText(pair.key);
    const service = asMap(pair.value);
    if (serviceName === undefined || service === undefined) continue;

    const volumes = service.get('volumes');
    if (volumes === undefined) continue;
    if (!isSeq(volumes)) {
      throw new StackProductComposeError(`services.${serviceName}.volumes deve ser uma lista`);
    }

    volumes.items.forEach((item, index) => {
      const context = `services.${serviceName}.volumes[${index}]`;
      prepareVolume(item, serviceName, volumesRoot, context, mounts);
    });
  }

  return mounts;
}

function prepareVolume(
  node: unknown,
  service: string,
  volumesRoot: string,
  context: string,
  mounts: StackProductComposeMount[],
): void {
  if (isScalar(node)) {
    const text = scalarText(node);
    if (text === undefined) {
      throw new StackProductComposeError(`${context} deve ser texto no formato Compose`);
    }
    const parsed = parseShortVolume(text, context);
    validateContainerPath(parsed.target, `${context}.target`);
    const source = prepareVolumeSource(parsed.source, volumesRoot, `${context}.source`);
    if (source !== parsed.source) {
      mounts.push({ service, origin: parsed.source, source, target: parsed.target });
    }
    node.value = `${source}:${parsed.target}${
      parsed.mode === undefined ? '' : `:${parsed.mode}`
    }`;
    return;
  }

  const map = asMap(node);
  if (map === undefined) {
    throw new StackProductComposeError(`${context} deve ser texto ou mapa Compose`);
  }

  const type = scalarText(map.get('type'));
  const sourceNode = map.get('source');
  if (sourceNode === undefined) {
    if (type === 'bind') {
      throw new StackProductComposeError(`${context}.source é obrigatório em mount bind`);
    }
    return;
  }
  const sourceText = scalarText(sourceNode);
  if (sourceText === undefined) {
    throw new StackProductComposeError(`${context}.source deve ser texto`);
  }

  if (type === 'volume') {
    if (sourceText === VOLUMES_PREFIX || sourceText.startsWith(`${VOLUMES_PREFIX}/`)) {
      throw new StackProductComposeError(
        `${context}.source relativo não é aceito em volume nomeado: ${sourceText}`,
      );
    }
    return;
  }
  if (type !== undefined && type !== 'bind') return;

  const targetText = scalarText(map.get('target'));
  if (targetText === undefined) {
    throw new StackProductComposeError(`${context}.target é obrigatório em mount bind`);
  }
  validateContainerPath(targetText, `${context}.target`);

  const source = prepareVolumeSource(sourceText, volumesRoot, `${context}.source`);
  if (source !== sourceText) {
    map.set('source', new Scalar(source));
    mounts.push({ service, origin: sourceText, source, target: targetText });
  }
}

function parseShortVolume(
  value: string,
  context: string,
): { source: string; target: string; mode?: string } {
  const parts = value.split(':');
  if (parts.length < 2 || parts.length > 3) {
    throw new StackProductComposeError(`${context}: mount inválido: "${value}"`);
  }
  const [source, target, mode] = parts;
  if (source === undefined || source === '' || target === undefined || target === '') {
    throw new StackProductComposeError(`${context}: mount inválido: "${value}"`);
  }
  if (mode !== undefined && !/^[A-Za-z]+(?:,[A-Za-z]+)*$/.test(mode)) {
    throw new StackProductComposeError(`${context}: modo de mount inválido: "${mode}"`);
  }
  return { source, target, ...(mode === undefined ? {} : { mode }) };
}

function prepareVolumeSource(source: string, volumesRoot: string, context: string): string {
  if (
    source === '' ||
    CONTROL_PATTERN.test(source) ||
    /[\s\\$]/.test(source)
  ) {
    throw new StackProductComposeError(`${context}: origem inválida: "${source}"`);
  }
  if (source.startsWith('~')) {
    throw new StackProductComposeError(`${context}: expansão ~ não é suportada: "${source}"`);
  }

  if (source === VOLUMES_PREFIX || source.startsWith(`${VOLUMES_PREFIX}/`)) {
    const relative = source.slice(VOLUMES_PREFIX.length).replace(/^\//, '');
    if (relative === '') return volumesRoot;
    const segments = relative.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      throw new StackProductComposeError(
        `${context}: mount escapa da raiz volumes do destino: "${source}"`,
      );
    }
    const resolved = posix.resolve(volumesRoot, relative);
    if (resolved !== `${volumesRoot}/${relative}`) {
      throw new StackProductComposeError(
        `${context}: mount escapa da raiz volumes do destino: "${source}"`,
      );
    }
    return resolved;
  }

  if (source.startsWith('.')) {
    throw new StackProductComposeError(
      `${context}: mount relativo fora de ${VOLUMES_PREFIX} recusado: "${source}"`,
    );
  }

  if (source.startsWith('/')) {
    const segments = source.split('/').slice(1);
    if (
      source === '/' ||
      segments.some((segment) => segment === '' || segment === '.' || segment === '..')
    ) {
      throw new StackProductComposeError(`${context}: caminho absoluto inválido: "${source}"`);
    }
    return source;
  }

  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(source)) {
    throw new StackProductComposeError(`${context}: volume nomeado inválido: "${source}"`);
  }
  return source;
}

function validateContainerPath(target: string, context: string): void {
  if (
    target === '/' ||
    !target.startsWith('/') ||
    CONTROL_PATTERN.test(target) ||
    /[\s\\$:]/.test(target)
  ) {
    throw new StackProductComposeError(`${context}: caminho de container inválido: "${target}"`);
  }
  const segments = target.split('/').slice(1);
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new StackProductComposeError(`${context}: caminho de container inválido: "${target}"`);
  }
}

function validateImage(value: string): string {
  if (!IMAGE_PATTERN.test(value) || CONTROL_PATTERN.test(value)) {
    throw new StackProductComposeError(
      `imagem deve estar fixada por digest (referencia@sha256:<64 hex>): ${value}`,
    );
  }
  return value;
}

function validateProject(value: string): string {
  if (!PROJECT_PATTERN.test(value)) {
    throw new StackProductComposeError(`projeto Compose inválido: ${value}`);
  }
  return value;
}

function validateService(value: string): string {
  if (!SERVICE_PATTERN.test(value)) {
    throw new StackProductComposeError(`serviço Compose inválido: ${value}`);
  }
  return value;
}

function validateVolumesRoot(value: string): string {
  if (
    !value.startsWith('/') ||
    value === '/' ||
    CONTROL_PATTERN.test(value) ||
    /[\s\\$]/.test(value)
  ) {
    throw new StackProductComposeError(
      `raiz de volumes do destino deve ser caminho absoluto: ${value}`,
    );
  }
  const segments = value.split('/').slice(1);
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new StackProductComposeError(
      `raiz de volumes do destino deve ser normalizada: ${value}`,
    );
  }
  return value;
}

function resolveOperationalEnv(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
  context: string,
): string {
  const resolved = value.replace(
    ENV_PATTERN,
    (_token: string, name: string, fallback: string | undefined) => {
      const provided = env[name];
      if (provided !== undefined && provided !== '') return provided;
      if (fallback !== undefined) return fallback;
      throw new StackProductComposeError(
        `${context}: variável ${name} sem valor no ambiente operacional`,
      );
    },
  );
  if (resolved.includes('$')) {
    throw new StackProductComposeError(`${context}: interpolação não suportada: "${value}"`);
  }
  return resolved;
}

function asMap(node: unknown): YAMLMap | undefined {
  return isMap<unknown, unknown>(node) ? node : undefined;
}

function scalarText(node: unknown): string | undefined {
  if (typeof node === 'string') return node;
  if (isScalar(node) && typeof node.value === 'string') return node.value;
  return undefined;
}
