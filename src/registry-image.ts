/**
 * Verificação de imagem OCI já publicada, por digest, na Registry API v2.
 *
 * Somente leitura: faz `GET /v2/<repo>/manifests/<digest>` com os `Accept`
 * de manifesto OCI/Docker, calcula o SHA-256 dos bytes devolvidos e exige que
 * coincidam com o digest informado. Não usa Docker, não constrói, não publica
 * e não lê ambiente nem credenciais.
 *
 * Rede restrita: o endpoint autorizado vem do chamador e qualquer referência
 * que declare outro Registry é recusada antes da requisição. Redirecionamentos
 * nunca são seguidos — uma resposta 3xx encerra com erro.
 *
 * A referência aceita é independente de versão/CalVer:
 * `[registry/]repo[:tag]@sha256:<64 hex>`. A tag é opcional e não é validada
 * como versão; o digest é a única prova exigida.
 */
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REPOSITORY =
  /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/;
const REPOSITORY_MAX = 255;

export const OCI_MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const MANIFEST_TYPES = new Set(OCI_MANIFEST_ACCEPT.split(', '));

export type RegistryImageConfig = {
  /** Endpoint autorizado, por exemplo `https://registry.interno:5000`. */
  readonly endpoint: string;
};

export type RegistryImageReference = {
  /** Registry declarado na referência, ou o host do endpoint quando omitido. */
  readonly registry: string;
  readonly repository: string;
  readonly tag?: string;
  readonly digest: string;
};

export type VerifiedRegistryImage = {
  /** Referência original fornecida pelo chamador. */
  readonly reference: string;
  readonly repository: string;
  readonly digest: string;
  readonly size: number;
  readonly mediaType: string;
};

export class RegistryImageError extends Error {
  override readonly name: string = 'RegistryImageError';

  constructor(message: string, readonly status: number | null = null) {
    super(message);
  }
}

export class RegistryImageIntegrityError extends RegistryImageError {
  override readonly name: string = 'RegistryImageIntegrityError';
}

/**
 * Lê o manifesto pelo digest e confere o hash dos bytes recebidos.
 * A requisição vai apenas para o endpoint configurado; não há segunda tentativa
 * nem acompanhamento de `Location`.
 */
export async function verifyRegistryImage(
  config: RegistryImageConfig,
  reference: string,
): Promise<VerifiedRegistryImage> {
  const endpoint = checkedEndpoint(config.endpoint);
  const parsed = parseRegistryImageReference(reference, endpoint.host);
  const response = await getManifest(endpoint, parsed);
  if (response.status !== 200) {
    const detail = response.body.toString('utf8', 0, Math.min(response.body.length, 160)).trim();
    if (response.status >= 300 && response.status < 400) {
      throw new RegistryImageError('Registry respondeu redirecionamento; não é seguido', response.status);
    }
    throw new RegistryImageError(
      `status inesperado ${response.status}${detail ? `: ${detail}` : ''}`,
      response.status,
    );
  }
  const actual = `sha256:${createHash('sha256').update(response.body).digest('hex')}`;
  if (actual !== parsed.digest) {
    throw new RegistryImageIntegrityError(
      `manifesto não corresponde ao digest: ${actual} != ${parsed.digest}`,
      200,
    );
  }
  if (response.digestHeader !== null && response.digestHeader !== parsed.digest) {
    throw new RegistryImageIntegrityError(
      `Docker-Content-Digest diverge: ${response.digestHeader} != ${parsed.digest}`,
      200,
    );
  }
  if (response.mediaType === null || !MANIFEST_TYPES.has(response.mediaType)) {
    throw new RegistryImageError(
      `Content-Type de manifesto não reconhecido: ${response.contentType ?? 'ausente'}`,
      200,
    );
  }
  return {
    reference,
    repository: parsed.repository,
    digest: parsed.digest,
    size: response.body.length,
    mediaType: response.mediaType,
  };
}

/**
 * Interpreta `[registry/]repo[:tag]@sha256:<hex>`.
 *
 * `configuredRegistry` é o host autorizado (com porta, se houver). Uma
 * referência sem prefixo de Registry usa esse host. Prefixo diferente é
 * recusado, mesmo que a referência venha de um manifesto já aceito.
 */
export function parseRegistryImageReference(
  reference: string,
  configuredRegistry: string,
): RegistryImageReference {
  if (!reference || /\s/.test(reference) || reference.includes('://')) {
    throw new RegistryImageError(`referência de imagem inválida: ${reference}`);
  }
  const at = reference.indexOf('@');
  if (at < 1 || reference.indexOf('@', at + 1) !== -1) {
    throw new RegistryImageError(`referência exige um único @sha256:<64 hex>: ${reference}`);
  }
  const name = reference.slice(0, at);
  const digest = reference.slice(at + 1);
  if (!DIGEST.test(digest)) {
    throw new RegistryImageError(`digest inválido; use sha256: com 64 hex: ${digest}`);
  }

  const { registry, repository, tag } = splitName(name);
  const configured = configuredRegistry.toLowerCase();
  if (registry !== undefined && registry.toLowerCase() !== configured) {
    throw new RegistryImageError(
      `referência aponta para Registry não autorizado: ${registry}; esperado ${configuredRegistry}`,
    );
  }
  if (!REPOSITORY.test(repository) || repository.length > REPOSITORY_MAX) {
    throw new RegistryImageError(`repositório inválido: ${repository}`);
  }
  const parsed: RegistryImageReference = {
    registry: registry ?? configured,
    repository,
    digest,
  };
  return tag === undefined ? parsed : { ...parsed, tag };
}

function splitName(name: string): { registry?: string; repository: string; tag?: string } {
  const parts = name.split('/');
  let registry: string | undefined;
  const first = parts[0];
  if (parts.length > 1 && first !== undefined
    && (first.includes('.') || first.includes(':') || first === 'localhost')) {
    registry = first;
    parts.shift();
  }
  const last = parts.pop();
  if (last === undefined) throw new RegistryImageError(`referência sem repositório: ${name}`);
  let tag: string | undefined;
  const colon = last.lastIndexOf(':');
  let leaf = last;
  if (colon !== -1) {
    tag = last.slice(colon + 1);
    leaf = last.slice(0, colon);
    if (tag === '' || tag.length > 128 || /[^A-Za-z0-9_.-]/.test(tag)) {
      throw new RegistryImageError(`tag inválida: ${tag}`);
    }
  }
  parts.push(leaf);
  const repository = parts.join('/');
  if (repository === '' || parts.some((part) => part === '')) {
    throw new RegistryImageError(`referência sem repositório: ${name}`);
  }
  return tag === undefined ? { registry, repository } : { registry, repository, tag };
}

function checkedEndpoint(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RegistryImageError(`endpoint de Registry inválido: ${value}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RegistryImageError('endpoint de Registry deve usar http ou https');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new RegistryImageError('endpoint de Registry não pode conter credencial, query ou fragmento');
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new RegistryImageError('endpoint de Registry deve apontar para a raiz, sem caminho');
  }
  if (!url.host) throw new RegistryImageError('endpoint de Registry sem host');
  return url;
}

type ManifestResponse = {
  readonly status: number;
  readonly body: Buffer;
  readonly contentType: string | null;
  readonly mediaType: string | null;
  readonly digestHeader: string | null;
};

function getManifest(endpoint: URL, parsed: RegistryImageReference): Promise<ManifestResponse> {
  const path = `/v2/${parsed.repository.split('/').map(encodeURIComponent).join('/')}`
    + `/manifests/${parsed.digest}`;
  const secure = endpoint.protocol === 'https:';
  const request = secure ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request({
      method: 'GET',
      hostname: endpoint.hostname,
      port: endpoint.port || (secure ? 443 : 80),
      path,
      headers: {
        accept: OCI_MANIFEST_ACCEPT,
        host: endpoint.host,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const rawType = res.headers['content-type'];
        const contentType = typeof rawType === 'string' ? rawType : null;
        const mediaType = contentType === null
          ? null
          : contentType.split(';', 1)[0]?.trim().toLowerCase() || null;
        const rawDigest = res.headers['docker-content-digest'];
        const digestHeader = typeof rawDigest === 'string' ? rawDigest.trim() : null;
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks),
          contentType,
          mediaType,
          digestHeader,
        });
      });
    });
    req.on('error', (error) => reject(new RegistryImageError(
      `falha ao consultar Registry: ${error.message}`,
    )));
    req.end();
  });
}
