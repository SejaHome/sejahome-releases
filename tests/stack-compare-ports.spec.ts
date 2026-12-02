import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  compareStackPorts,
  type RequestedStackPort,
  type StackComparePortsInput,
  type StackProjectAssociation,
} from '../cli/stack-compare-ports.js';
import type { DestinationPort } from '../src/stack-ports.js';

function input(
  requests: readonly unknown[],
  occupations: readonly unknown[] = [],
  associations?: readonly unknown[],
): StackComparePortsInput {
  return {
    requests: requests as readonly RequestedStackPort[],
    occupations: occupations as readonly DestinationPort[],
    ...(associations === undefined
      ? {}
      : { associations: associations as readonly StackProjectAssociation[] }),
  };
}

function published(hostPort: number, composeProject: string, composeService: string) {
  return {
    hostPort,
    protocol: 'tcp' as const,
    owner: `${composeProject}-${composeService}-1`,
    state: 'published' as const,
    composeProject,
    composeService,
  };
}

function request(
  stack: string,
  service: string,
  hostPort: number,
  protocol: 'tcp' | 'udp',
): RequestedStackPort {
  return { stack, service, hostPort, protocol };
}

test('conflito múltiplo: duplicidade no lote e ocupação, com origem e ocupantes visíveis', () => {
  const result = compareStackPorts(
    input(
      [
        request('alpha', 'web', 8080, 'tcp'),
        request('beta', 'api', 8080, 'tcp'),
        request('alpha', 'web', 8080, 'udp'),
        request('gamma', 'job', 9090, 'tcp'),
        request('delta', 'worker', 9090, 'tcp'),
      ],
      [
        { hostPort: 8080, protocol: 'tcp', owner: 'legacy', state: 'occupied' },
        { hostPort: 8080, protocol: 'tcp', owner: 'cache', state: 'published' },
        { hostPort: 8080, protocol: 'tcp', owner: 'legacy', state: 'occupied' },
      ],
    ),
  );

  assert.equal(result.ok, false);
  assert.equal(result.requests.length, 5);
  assert.deepEqual(
    result.blockers.map((blocker) => blocker.code),
    ['duplicate-publication', 'destination-conflict', 'duplicate-publication'],
  );

  const duplicateTcp = result.blockers.find(
    (blocker) => blocker.code === 'duplicate-publication' && blocker.hostPort === 8080,
  );
  assert.deepEqual(duplicateTcp?.requestedBy, [
    { stack: 'alpha', service: 'web' },
    { stack: 'beta', service: 'api' },
  ]);

  const occupiedTcp = result.blockers.find(
    (blocker) => blocker.code === 'destination-conflict' && blocker.hostPort === 8080,
  );
  assert.equal(occupiedTcp?.protocol, 'tcp');
  assert.deepEqual(occupiedTcp?.requestedBy, [
    { stack: 'alpha', service: 'web' },
    { stack: 'beta', service: 'api' },
  ]);
  assert.deepEqual(occupiedTcp?.occupants, [
    { owner: 'legacy', state: 'occupied' },
    { owner: 'cache', state: 'published' },
  ]);

  const duplicateSecond = result.blockers.find(
    (blocker) => blocker.code === 'duplicate-publication' && blocker.hostPort === 9090,
  );
  assert.deepEqual(duplicateSecond?.requestedBy, [
    { stack: 'delta', service: 'worker' },
    { stack: 'gamma', service: 'job' },
  ]);

  // 8080/udp não colide com 8080/tcp: a identidade estrita é (porta, protocolo).
  assert.equal(
    result.blockers.some((blocker) => blocker.protocol === 'udp'),
    false,
  );
});

test('entrada malformada de pedidos bloqueia item a item, sem conflito presumido', () => {
  const notList = compareStackPorts({
    requests: 'não é lista' as unknown as readonly RequestedStackPort[],
    occupations: [],
  });
  assert.equal(notList.ok, false);
  assert.equal(notList.requests.length, 0);
  assert.deepEqual(notList.blockers.map((blocker) => blocker.code), ['requests-invalid']);

  const malformed = compareStackPorts(
    input([
      null,
      { stack: 'alpha', service: 'web', hostPort: '8080', protocol: 'tcp' },
      { stack: 'alpha', service: 'web', hostPort: 8080, protocol: 'sctp' },
      { stack: 'alpha/web', service: 'api', hostPort: 8080, protocol: 'tcp' },
      { stack: 'alpha', service: 'web', hostPort: 8080, protocol: 'tcp', target: 80 },
      { stack: 'alpha', service: 'web', hostPort: 70000, protocol: 'tcp' },
    ]),
  );

  assert.equal(malformed.ok, false);
  assert.equal(malformed.requests.length, 0);
  assert.equal(malformed.blockers.length, 6);
  for (const blocker of malformed.blockers) {
    assert.equal(blocker.code, 'request-invalid');
    assert.match(blocker.message, /^requests\[\d\]/);
  }
  assert.equal(
    malformed.blockers.some((blocker) => blocker.hostPort !== undefined),
    false,
  );
});

test('ocupações malformadas continuam bloqueando pela regra existente', () => {
  const result = compareStackPorts(
    input(
      [request('alpha', 'web', 8080, 'tcp')],
      [null, { hostPort: '8080', protocol: 'tcp' }],
    ),
  );

  assert.equal(result.ok, false);
  assert.deepEqual(
    result.blockers.map((blocker) => blocker.code),
    ['destination-invalid', 'destination-invalid'],
  );
  assert.equal(
    result.blockers.some((blocker) => blocker.code === 'destination-conflict'),
    false,
  );
});

test('listas vazias aprovam sem inventar conflito', () => {
  const result = compareStackPorts(input([]));
  assert.equal(result.ok, true);
  assert.deepEqual(result.requests, []);
  assert.deepEqual(result.blockers, []);
});

test('dispensa opt-in: publicação do próprio projeto e serviço deixa de bloquear', () => {
  const result = compareStackPorts(
    input(
      [request('alpha', 'web', 8080, 'tcp')],
      [published(8080, 'alpha', 'web')],
      [{ stack: 'alpha', project: 'alpha' }],
    ),
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.blockers, []);
});

test('terceiro e serviço diferente continuam bloqueando mesmo com associação', () => {
  const otherProject = compareStackPorts(
    input(
      [request('alpha', 'web', 8080, 'tcp')],
      [published(8080, 'beta', 'web')],
      [{ stack: 'alpha', project: 'alpha' }],
    ),
  );
  assert.equal(otherProject.ok, false);
  assert.deepEqual(
    otherProject.blockers.map((blocker) => blocker.code),
    ['destination-conflict'],
  );
  assert.deepEqual(otherProject.blockers[0]?.occupants, [
    { owner: 'beta-web-1', state: 'published' },
  ]);

  const otherService = compareStackPorts(
    input(
      [request('alpha', 'web', 8080, 'tcp')],
      [published(8080, 'alpha', 'api')],
      [{ stack: 'alpha', project: 'alpha' }],
    ),
  );
  assert.equal(otherService.ok, false);

  const occupiedSameIdentity = compareStackPorts(
    input(
      [request('alpha', 'web', 8080, 'tcp')],
      [{ ...published(8080, 'alpha', 'web'), state: 'occupied' }],
      [{ stack: 'alpha', project: 'alpha' }],
    ),
  );
  assert.equal(occupiedSameIdentity.ok, false);
});

test('ocupante desconhecido ou com ssListener segue bloqueando', () => {
  const unknown = compareStackPorts(
    input(
      [request('alpha', 'web', 8080, 'tcp')],
      [{ hostPort: 8080, protocol: 'tcp', owner: 'vizinho', state: 'published' }],
      [{ stack: 'alpha', project: 'alpha' }],
    ),
  );
  assert.equal(unknown.ok, false);
  assert.deepEqual(unknown.blockers.map((blocker) => blocker.code), ['destination-conflict']);

  const withListener = compareStackPorts(
    input(
      [request('alpha', 'web', 8080, 'tcp')],
      [{ ...published(8080, 'alpha', 'web'), ssListener: true }],
      [{ stack: 'alpha', project: 'alpha' }],
    ),
  );
  assert.equal(withListener.ok, false);
  assert.deepEqual(withListener.blockers.map((blocker) => blocker.code), ['destination-conflict']);
});

test('sem associação a regra estrita permanece, mesmo com identidade semelhante', () => {
  const result = compareStackPorts(
    input([request('alpha', 'web', 8080, 'tcp')], [published(8080, 'alpha', 'web')]),
  );

  assert.equal(result.ok, false);
  assert.deepEqual(result.blockers.map((blocker) => blocker.code), ['destination-conflict']);
});

test('múltiplos ocupantes: dispensar um não ignora os demais', () => {
  const result = compareStackPorts(
    input(
      [request('alpha', 'web', 8080, 'tcp')],
      [
        published(8080, 'alpha', 'web'),
        { hostPort: 8080, protocol: 'tcp', owner: 'intruso', state: 'occupied' },
      ],
      [{ stack: 'alpha', project: 'alpha' }],
    ),
  );

  assert.equal(result.ok, false);
  assert.deepEqual(result.blockers.map((blocker) => blocker.code), ['destination-conflict']);
  assert.deepEqual(result.blockers[0]?.occupants, [
    { owner: 'intruso', state: 'occupied' },
  ]);
});

test('colisão no lote nunca é dispensada pela associação', () => {
  const result = compareStackPorts(
    input(
      [request('alpha', 'web', 8080, 'tcp'), request('alpha', 'web', 8080, 'tcp')],
      [published(8080, 'alpha', 'web')],
      [{ stack: 'alpha', project: 'alpha' }],
    ),
  );

  assert.equal(result.ok, false);
  assert.deepEqual(
    result.blockers.map((blocker) => blocker.code),
    ['duplicate-publication'],
  );
});
