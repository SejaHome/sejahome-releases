import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parse as parseYaml } from 'yaml';

import {
  prepareStackProductCompose,
  StackProductComposeError,
} from '../src/stack-product-compose.js';

const IMAGE = `registry.sejahome.example/docs-public@sha256:${'a'.repeat(64)}`;
const VOLUMES_ROOT = '/usr/share/sejahome/data/sejahome-docs-public/volumes';

const DOCS_COMPOSE = `# Compose operacional do portal público DEV.
name: sejahome-docs-public-dev

services:
  docs-public:
    container_name: docs-public
    image: \${DOCS_PUBLIC_IMAGE:-sejahome-local-only/docs-public:dev}
    ports:
      - "\${DEV_BIND_ADDRESS:-127.0.0.1}:\${DEV_PORT:-8001}:8000"
    volumes:
      # Resolve para data/sejahome-docs-public/volumes.
      - ../volumes/docs-public:/app:ro
    healthcheck:
      test:
        - CMD
        - "true"
    restart: unless-stopped
`;

test('prepara o Compose do Docs com imagem, porta e volume do destino', () => {
  const result = prepareStackProductCompose({
    compose: DOCS_COMPOSE,
    service: 'docs-public',
    image: IMAGE,
    project: 'sejahome-docs-public',
    env: { DEV_BIND_ADDRESS: '127.0.0.1', DEV_PORT: '8001' },
    volumesRoot: VOLUMES_ROOT,
  });

  assert.equal(result.project, 'sejahome-docs-public');
  assert.equal(result.image, IMAGE);
  assert.deepEqual(result.ports, ['127.0.0.1:8001:8000']);
  assert.deepEqual(result.mounts, [
    {
      service: 'docs-public',
      origin: '../volumes/docs-public',
      source: `${VOLUMES_ROOT}/docs-public`,
      target: '/app',
    },
  ]);

  const compose = parseYaml(result.compose) as {
    name: string;
    services: Record<string, Record<string, unknown>>;
  };
  const service = compose.services['docs-public'];
  assert.ok(service);
  assert.equal(compose.name, 'sejahome-docs-public');
  assert.equal(service.image, IMAGE);
  assert.deepEqual(service.ports, ['127.0.0.1:8001:8000']);
  assert.deepEqual(service.volumes, [`${VOLUMES_ROOT}/docs-public:/app:ro`]);
  assert.equal(service.container_name, 'docs-public');
  assert.equal(service.restart, 'unless-stopped');
  assert.deepEqual(service.healthcheck, {
    test: ['CMD', 'true'],
  });
  assert.match(result.compose, /# Resolve para data\/sejahome-docs-public\/volumes\./);
});

test('recusa mount que escapa da raiz volumes do destino', () => {
  const compose = DOCS_COMPOSE.replace(
    '../volumes/docs-public:/app:ro',
    '../volumes/docs-public/../../etc:/app:ro',
  );

  assert.throws(
    () =>
      prepareStackProductCompose({
        compose,
        service: 'docs-public',
        image: IMAGE,
        project: 'sejahome-docs-public',
        volumesRoot: VOLUMES_ROOT,
      }),
    (error: unknown) =>
      error instanceof StackProductComposeError &&
      /escapa da raiz volumes do destino/.test(error.message),
  );
});
