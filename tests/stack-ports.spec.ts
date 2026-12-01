import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  checkStackPorts,
  type DestinationPort,
  type StackPortBlocker,
  type StackPortPublication,
} from '../src/stack-ports.js';

type RawObject = Record<string, unknown>;

function port(overrides: RawObject = {}): RawObject {
  return { target: 80, published: '8080', protocol: 'tcp', ...overrides };
}

function service(ports: readonly unknown[], overrides: RawObject = {}): RawObject {
  return { ports, ...overrides };
}

function compose(services: Record<string, unknown>): unknown {
  return { services };
}

function destination(entries: readonly unknown[]): readonly DestinationPort[] {
  return entries as unknown as readonly DestinationPort[];
}

function codes(blockers: readonly StackPortBlocker[]): string[] {
  return blockers.map((blocker) => blocker.code);
}

function published(result: {
  readonly publications: readonly StackPortPublication[];
}): string[] {
  return result.publications.map(
    (publication) => `${publication.service}:${publication.hostPort}/${publication.protocol}`,
  );
}

test('TCP e UDP na mesma porta de host são identidades distintas', () => {
  const tcpAndUdp = checkStackPorts({
    compose: compose({
      app: service([
        port({ target: 80, published: '8080', protocol: 'tcp' }),
        port({ target: 53, published: '8080', protocol: 'udp' }),
      ]),
    }),
    destination: destination([]),
  });
  assert.equal(tcpAndUdp.ok, true);
  assert.deepEqual(published(tcpAndUdp), ['app:8080/tcp', 'app:8080/udp']);

  const udpAgainstTcpDestination = checkStackPorts({
    compose: compose({
      dns: service([port({ target: 53, published: '8080', protocol: 'udp' })]),
    }),
    destination: destination([{ hostPort: 8080, protocol: 'tcp', owner: 'web' }]),
  });
  assert.equal(udpAgainstTcpDestination.ok, true);
  assert.deepEqual(udpAgainstTcpDestination.blockers, []);
});

test('conflito no destino independe do dono: self e cross owner bloqueiam', () => {
  const result = checkStackPorts({
    compose: compose({
      alpha: service([
        port({ target: 80, published: '8080', protocol: 'tcp' }),
        port({ target: 81, published: '8081', protocol: 'tcp' }),
      ]),
    }),
    destination: destination([
      { hostPort: 8080, protocol: 'tcp', owner: 'alpha', state: 'published' },
      { hostPort: 8081, protocol: 'tcp', owner: 'beta', state: 'occupied' },
    ]),
  });

  assert.equal(result.ok, false);
  assert.deepEqual(codes(result.blockers), ['destination-conflict', 'destination-conflict']);
  assert.deepEqual(result.blockers[0]?.destinationOwners, ['alpha']);
  assert.deepEqual(result.blockers[1]?.destinationOwners, ['beta']);
  assert.match(result.blockers[0]?.message ?? '', /independe do bind e do dono/);
});

test('IPv4, IPv6, ingress e host não isentam a mesma porta/protocolo', () => {
  const duplicate = checkStackPorts({
    compose: compose({
      ipv4: service([
        port({ published: '8080', protocol: 'tcp', host_ip: '127.0.0.1', mode: 'host' }),
      ]),
      ipv6: service([port({ published: '8080', protocol: 'tcp', host_ip: '::1', mode: 'ingress' })]),
    }),
    destination: destination([]),
  });

  assert.equal(duplicate.ok, false);
  assert.deepEqual(codes(duplicate.blockers), ['duplicate-publication']);
  assert.deepEqual(duplicate.blockers[0]?.requestedBy, ['ipv4', 'ipv6']);

  const againstDestination = checkStackPorts({
    compose: compose({
      app: service([port({ published: '8080', protocol: 'tcp', host_ip: '::' })]),
    }),
    destination: destination([
      { hostPort: 8080, protocol: 'tcp', hostIp: '127.0.0.1', owner: 'outro' },
    ]),
  });

  assert.equal(againstDestination.ok, false);
  assert.deepEqual(codes(againstDestination.blockers), ['destination-conflict']);
});

test('expose interno não conta como porta publicada', () => {
  const result = checkStackPorts({
    compose: compose({
      worker: { expose: ['8080', '9000/udp'] },
      cache: service([], { expose: [5432] }),
    }),
    destination: destination([
      { hostPort: 8080, protocol: 'tcp', owner: 'web' },
      { hostPort: 9000, protocol: 'udp', owner: 'dns' },
      { hostPort: 5432, protocol: 'tcp', owner: 'db' },
    ]),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.publications, []);
});

test('published ausente ou vazio bloqueia em vez de presumir porta aleatória', () => {
  for (const raw of [{ target: 80, protocol: 'tcp' }, port({ published: '', protocol: 'tcp' })]) {
    const result = checkStackPorts({
      compose: compose({ app: service([raw]) }),
      destination: destination([]),
    });

    assert.equal(result.ok, false);
    assert.deepEqual(codes(result.blockers), ['published-missing']);
    assert.deepEqual(result.publications, []);
  }
});

test('published não numérico ou fora de faixa bloqueia explicitamente', () => {
  const range = checkStackPorts({
    compose: compose({ app: service([port({ published: '8080-8082' })]) }),
    destination: destination([]),
  });
  assert.equal(range.ok, false);
  assert.deepEqual(codes(range.blockers), ['published-unsupported']);

  for (const invalid of [0, 65536, -1, 'abc', true]) {
    const result = checkStackPorts({
      compose: compose({ app: service([port({ published: invalid })]) }),
      destination: destination([]),
    });
    assert.equal(result.ok, false, String(invalid));
    assert.deepEqual(
      codes(result.blockers),
      [typeof invalid === 'string' ? 'published-unsupported' : 'published-invalid'],
      String(invalid),
    );
  }
});

test('protocolo ausente ou não suportado bloqueia em vez de presumir tcp', () => {
  const missing = checkStackPorts({
    compose: compose({ app: service([{ target: 80, published: '8080' }]) }),
    destination: destination([]),
  });
  assert.equal(missing.ok, false);
  assert.deepEqual(codes(missing.blockers), ['protocol-missing']);

  for (const protocol of ['sctp', 'icmp', 'tcp/udp']) {
    const result = checkStackPorts({
      compose: compose({ app: service([port({ protocol })]) }),
      destination: destination([]),
    });
    assert.equal(result.ok, false, protocol);
    assert.deepEqual(codes(result.blockers), ['protocol-unsupported']);
  }
});

test('compose sem estrutura esperada bloqueia em vez de ignorar serviços', () => {
  for (const [raw, code] of [
    [null, 'compose-invalid'],
    ['texto', 'compose-invalid'],
    [{}, 'services-invalid'],
    [{ services: [] }, 'services-invalid'],
    [{ services: { app: null } }, 'service-invalid'],
    [{ services: { app: { ports: {} } } }, 'ports-invalid'],
    [{ services: { app: { ports: ['8080:80'] } } }, 'port-invalid'],
  ] as const) {
    const result = checkStackPorts({ compose: raw, destination: destination([]) });
    assert.equal(result.ok, false, code);
    assert.deepEqual(codes(result.blockers), [code]);
  }
});

test('host_ip, mode e target inválidos bloqueiam a publicação', () => {
  const result = checkStackPorts({
    compose: compose({
      app: service([port({ host_ip: 42, mode: 'bridge', target: 'x' })]),
    }),
    destination: destination([]),
  });

  assert.equal(result.ok, false);
  assert.deepEqual(codes(result.blockers), [
    'host-ip-invalid',
    'mode-unsupported',
    'target-invalid',
  ]);
  assert.equal(result.publications.length, 1);
});

test('duplicidade no mesmo lote bloqueia, inclusive self e cross service', () => {
  const self = checkStackPorts({
    compose: compose({
      app: service([
        port({ target: 80, published: '8080', protocol: 'tcp' }),
        port({ target: 81, published: '8080', protocol: 'tcp' }),
      ]),
    }),
    destination: destination([]),
  });
  assert.equal(self.ok, false);
  assert.deepEqual(codes(self.blockers), ['duplicate-publication']);
  assert.deepEqual(self.blockers[0]?.requestedBy, ['app', 'app']);

  const cross = checkStackPorts({
    compose: compose({
      alpha: service([port({ target: 80, published: '8080', protocol: 'tcp' })]),
      beta: service([port({ target: 81, published: '8080', protocol: 'tcp' })]),
    }),
    destination: destination([]),
  });
  assert.equal(cross.ok, false);
  assert.deepEqual(codes(cross.blockers), ['duplicate-publication']);
  assert.deepEqual(cross.blockers[0]?.requestedBy, ['alpha', 'beta']);
});

test('mesma porta em lotes diferentes não é duplicidade do lote atual', () => {
  const first = checkStackPorts({
    compose: compose({ alpha: service([port({ published: '8080' })]) }),
    destination: destination([]),
  });
  const second = checkStackPorts({
    compose: compose({ beta: service([port({ published: '8080' })]) }),
    destination: destination([]),
  });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
});

test('profiles seguem o render: serviços presentes são conferidos sem inventar seleção', () => {
  const result = checkStackPorts({
    compose: compose({
      api: service([port({ target: 80, published: '8080' })], { profiles: ['prod'] }),
      debug: service([port({ target: 81, published: '8081' })], { profiles: ['debug'] }),
    }),
    destination: destination([]),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(published(result), ['api:8080/tcp', 'debug:8081/tcp']);

  const duplicate = checkStackPorts({
    compose: compose({
      api: service([port({ target: 80, published: '8080' })], { profiles: ['prod'] }),
      debug: service([port({ target: 81, published: '8080' })], { profiles: ['debug'] }),
    }),
    destination: destination([]),
  });
  assert.equal(duplicate.ok, false);
  assert.deepEqual(codes(duplicate.blockers), ['duplicate-publication']);
  assert.deepEqual(duplicate.blockers[0]?.requestedBy, ['api', 'debug']);
});

test('inventário inválido bloqueia e não é ignorado silenciosamente', () => {
  const result = checkStackPorts({
    compose: compose({}),
    destination: destination([
      { hostPort: 0, protocol: 'tcp' },
      { hostPort: 8080, protocol: 'sctp' },
      { hostPort: 8081, protocol: 'tcp', state: 'unknown' },
      { hostPort: 8082, protocol: 'tcp', hostIp: '' },
      null,
    ]),
  });

  assert.equal(result.ok, false);
  assert.deepEqual(codes(result.blockers), [
    'destination-invalid',
    'destination-invalid',
    'destination-invalid',
    'destination-invalid',
    'destination-invalid',
  ]);
});

test('published aceita número e texto numérico nos limites válidos', () => {
  const result = checkStackPorts({
    compose: compose({
      app: service([
        port({ target: 80, published: 1, protocol: 'tcp' }),
        port({ target: 81, published: '65535', protocol: 'udp' }),
      ]),
    }),
    destination: destination([]),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(published(result), ['app:1/tcp', 'app:65535/udp']);
});
