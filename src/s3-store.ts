/**
 * Transporte S3 mínimo para o histórico: leitura e escrita condicional.
 *
 * Sem SDK ou dependência nova. A configuração vem do chamador; este módulo
 * nunca lê ambiente nem imprime credenciais. O endpoint deve ser um MinIO/S3
 * compatível com path-style e SigV4.
 */
import { createHash, createHmac } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

import type { ConditionalStore, StoredObject } from './history.js';

export type S3ConditionalConfig = {
  readonly endpoint: string;
  readonly bucket: string;
  readonly accessKey: string;
  readonly secretKey: string;
  readonly region?: string;
};

export class S3ConditionalError extends Error {
  override readonly name = 'S3ConditionalError';

  constructor(message: string, readonly status: number | null = null) {
    super(message);
  }
}

type Response = {
  readonly status: number;
  readonly etag: string | null;
  readonly body: Buffer;
};

const SAFE_BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

export class S3ConditionalStore implements ConditionalStore {
  private readonly endpoint: URL;
  private readonly bucket: string;
  private readonly region: string;

  constructor(private readonly config: S3ConditionalConfig,
    private readonly clock: () => Date = () => new Date()) {
    const url = new URL(config.endpoint);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new S3ConditionalError('endpoint deve usar http ou https');
    }
    if (url.username || url.password || url.search || url.hash) {
      throw new S3ConditionalError('endpoint não pode conter credencial, query ou fragmento');
    }
    if (!SAFE_BUCKET.test(config.bucket) || config.bucket.includes('..')) {
      throw new S3ConditionalError('nome de bucket inválido');
    }
    if (!config.accessKey || !config.secretKey) {
      throw new S3ConditionalError('credenciais ausentes');
    }
    this.endpoint = url;
    this.bucket = config.bucket;
    this.region = config.region ?? 'us-east-1';
  }

  async get(key: string): Promise<StoredObject | null> {
    const response = await this.request('GET', key, Buffer.alloc(0), {});
    if (response.status === 404) return null;
    this.expect(response, 200);
    return { data: response.body, etag: this.requiredEtag(response) };
  }

  async putIfAbsent(key: string, data: Buffer): Promise<StoredObject | 'exists'> {
    const response = await this.request('PUT', key, data, { 'if-none-match': '*' });
    if (response.status === 412) return 'exists';
    this.expect(response, 200);
    return { data: Buffer.alloc(0), etag: this.requiredEtag(response) };
  }

  async putIfMatch(key: string, data: Buffer, etag: string): Promise<StoredObject | 'conflict'> {
    const response = await this.request('PUT', key, data, { 'if-match': quoteEtag(etag) });
    if (response.status === 412) return 'conflict';
    this.expect(response, 200);
    return { data: Buffer.alloc(0), etag: this.requiredEtag(response) };
  }

  private requiredEtag(response: Response): string {
    if (!response.etag) throw new S3ConditionalError('resposta sem ETag', response.status);
    return response.etag;
  }

  private expect(response: Response, status: number): void {
    if (response.status !== status) {
      const detail = response.body.toString('utf8', 0, Math.min(response.body.length, 160)).trim();
      throw new S3ConditionalError(`status inesperado ${response.status}${detail ? `: ${detail}` : ''}`,
        response.status);
    }
  }

  private async request(method: string, key: string, body: Buffer,
    extra: Readonly<Record<string, string>>): Promise<Response> {
    const path = this.pathFor(key);
    const now = this.clock();
    if (Number.isNaN(now.getTime())) throw new S3ConditionalError('data inválida');
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const day = amzDate.slice(0, 8);
    const payloadHash = sha256(body);
    const headers: Record<string, string> = {
      host: this.endpoint.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...extra,
    };
    const signed = Object.keys(headers).sort();
    const canonicalHeaders = signed.map((name) => `${name}:${headers[name]?.trim()}\n`).join('');
    const canonicalRequest = [method, path, '', canonicalHeaders, signed.join(';'), payloadHash].join('\n');
    const scope = `${day}/${this.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
    const dateKey = hmac(`AWS4${this.config.secretKey}`, day);
    const regionKey = hmac(dateKey, this.region);
    const serviceKey = hmac(regionKey, 's3');
    const signingKey = hmac(serviceKey, 'aws4_request');
    const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.config.accessKey}/${scope}, `
      + `SignedHeaders=${signed.join(';')}, Signature=${signature}`;
    return this.send(method, path, body, headers);
  }

  private pathFor(key: string): string {
    if (!key || key.startsWith('/') || key.includes('\0')) {
      throw new S3ConditionalError('chave inválida');
    }
    const base = this.endpoint.pathname.replace(/\/+$/, '');
    const encoded = key.split('/').map((part) => encodeURIComponent(part)).join('/');
    return `${base}/${this.bucket}/${encoded}`;
  }

  private send(method: string, path: string, body: Buffer,
    headers: Record<string, string>): Promise<Response> {
    const secure = this.endpoint.protocol === 'https:';
    const request = secure ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = request({
        method,
        hostname: this.endpoint.hostname,
        port: this.endpoint.port || (secure ? 443 : 80),
        path,
        headers: { ...headers, 'content-length': String(body.length) },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          etag: res.headers.etag ? String(res.headers.etag).replace(/^"|"$/g, '') : null,
          body: Buffer.concat(chunks),
        }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function quoteEtag(etag: string): string {
  return `"${etag.replace(/^"|"$/g, '')}"`;
}
