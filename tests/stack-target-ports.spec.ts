import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkStackPorts, type DestinationPort } from '../src/stack-ports.js';

const SCRIPT = fileURLToPath(
  new URL('../scripts/stack-target-ports.sh', import.meta.url),
);
const TEMP_ROOT = '/tmp/opencode';
const NODE_DIR = dirname(process.execPath);
const CONTAINER_ID = 'a'.repeat(64);
const CONTAINER_ID_B = 'b'.repeat(64);

type Fixture = {
  readonly dir: string;
  readonly bin: string;
  readonly ssFile: string;
  readonly psFile: string;
  readonly inspectFile: string;
};

type FixtureOptions = {
  readonly ss?: string;
  readonly ps?: string;
  readonly inspect?: string;
  readonly ssExit?: number;
  readonly psExit?: number;
  readonly inspectExit?: number;
  readonly ssStderr?: string;
  readonly psStderr?: string;
  readonly inspectStderr?: string;
};

type Execution = {
  readonly result: SpawnSyncReturns<string>;
  readonly inventory: readonly DestinationPort[] | null;
};

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body, 'utf8');
  chmodSync(path, 0o755);
}

function makeFixture(options: FixtureOptions = {}): Fixture {
  const dir = mkdtempSync(join(TEMP_ROOT, 'stack-target-ports-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);

  const ssFile = join(dir, 'ss.txt');
  const psFile = join(dir, 'ps.txt');
  const inspectFile = join(dir, 'inspect.json');
  writeFileSync(ssFile, options.ss ?? '', 'utf8');
  writeFileSync(psFile, options.ps ?? '', 'utf8');
  writeFileSync(inspectFile, options.inspect ?? '[]', 'utf8');

  writeExecutable(
    join(bin, 'ss'),
    `#!/usr/bin/env bash
set -u
printf '%s' "\${MOCK_SS_STDERR:-}" >&2
cat "$MOCK_SS_FILE"
exit "\${MOCK_SS_EXIT:-0}"
`,
  );

  writeExecutable(
    join(bin, 'docker'),
    `#!/usr/bin/env bash
set -u
case "\${1:-}" in
  ps)
    printf '%s' "\${MOCK_DOCKER_PS_STDERR:-}" >&2
    cat "$MOCK_DOCKER_PS_FILE"
    exit "\${MOCK_DOCKER_PS_EXIT:-0}"
    ;;
  inspect)
    printf '%s' "\${MOCK_DOCKER_INSPECT_STDERR:-}" >&2
    cat "$MOCK_DOCKER_INSPECT_FILE"
    exit "\${MOCK_DOCKER_INSPECT_EXIT:-0}"
    ;;
  *)
    printf 'mock docker: comando inesperado\\n' >&2
    exit 99
    ;;
esac
`,
  );

  return { dir, bin, ssFile, psFile, inspectFile };
}

function execute(
  fixture: Fixture,
  options: FixtureOptions,
  args: readonly string[] = [],
): Execution {
  const result = spawnSync(SCRIPT, [...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: [NODE_DIR, fixture.bin, process.env.PATH ?? ''].join(':'),
      TMPDIR: fixture.dir,
      MOCK_SS_FILE: fixture.ssFile,
      MOCK_DOCKER_PS_FILE: fixture.psFile,
      MOCK_DOCKER_INSPECT_FILE: fixture.inspectFile,
      MOCK_SS_EXIT: String(options.ssExit ?? 0),
      MOCK_DOCKER_PS_EXIT: String(options.psExit ?? 0),
      MOCK_DOCKER_INSPECT_EXIT: String(options.inspectExit ?? 0),
      MOCK_SS_STDERR: options.ssStderr ?? '',
      MOCK_DOCKER_PS_STDERR: options.psStderr ?? '',
      MOCK_DOCKER_INSPECT_STDERR: options.inspectStderr ?? '',
    },
  });

  let inventory: readonly DestinationPort[] | null = null;
  if (result.status === 0 && args.length === 0) {
    inventory = JSON.parse(result.stdout) as readonly DestinationPort[];
  }
  return { result, inventory };
}

function runFixture(
  options: FixtureOptions,
  args: readonly string[] = [],
): Execution {
  const fixture = makeFixture(options);
  try {
    return execute(fixture, options, args);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
}

function expectedIds(): string {
  return `${CONTAINER_ID}\n`;
}

type InspectContainer = {
  readonly id?: string;
  readonly name?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly ports: Record<string, unknown>;
};

function inspectContainers(containers: readonly InspectContainer[]): string {
  return JSON.stringify(
    containers.map((container) => ({
      Id: container.id ?? CONTAINER_ID,
      Name: container.name ?? '/alpha',
      State: { Running: true },
      Config: { Labels: container.labels ?? {} },
      NetworkSettings: { Ports: container.ports },
    })),
  );
}

function inspectOne(ports: Record<string, unknown>, name = '/alpha'): string {
  return inspectContainers([{ ports, name }]);
}

test('labels distinguem projetos e ss preserva listener sem identidade', () => {
  const { result, inventory } = runFixture({
    ss: 'tcp LISTEN 0 128 0.0.0.0:8082 0.0.0.0:*\n',
    ps: `${CONTAINER_ID}\n${CONTAINER_ID_B}\n`,
    inspect: inspectContainers([
      { name: '/nome-arbitrario', labels: { 'com.docker.compose.project': 'alpha', 'com.docker.compose.service': 'web' },
        ports: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '8080' }] } },
      { id: CONTAINER_ID_B, name: '/outro-nome', labels: { 'com.docker.compose.project': 'beta', 'com.docker.compose.service': 'web' },
        ports: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '8081' }] } },
    ]),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(inventory, [
    { hostPort: 8080, protocol: 'tcp', owner: 'nome-arbitrario', state: 'published', hostIp: '0.0.0.0', composeProject: 'alpha', composeService: 'web' },
    { hostPort: 8081, protocol: 'tcp', owner: 'outro-nome', state: 'published', hostIp: '0.0.0.0', composeProject: 'beta', composeService: 'web' },
    { hostPort: 8082, protocol: 'tcp', state: 'occupied', hostIp: '0.0.0.0', ssListener: true },
  ]);
});

test('união deduplica ss e Docker preservando o ocupante identificável', () => {
  const { result, inventory } = runFixture({
    ss: [
      'tcp LISTEN 0 128 0.0.0.0:8080 0.0.0.0:*',
      'udp UNCONN 0 0 0.0.0.0:9090 0.0.0.0:*',
      '',
    ].join('\n'),
    ps: expectedIds(),
    inspect: inspectOne({
      '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }],
      '8081/tcp': [{ HostIp: '::', HostPort: '8081' }],
    }),
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(inventory, [
    {
      hostPort: 8080,
      protocol: 'tcp',
      owner: 'alpha',
      state: 'published',
      hostIp: '0.0.0.0',
      ssListener: true,
    },
    {
      hostPort: 8081,
      protocol: 'tcp',
      owner: 'alpha',
      state: 'published',
      hostIp: '::',
    },
    {
      hostPort: 9090,
      protocol: 'udp',
      state: 'occupied',
      hostIp: '0.0.0.0',
      ssListener: true,
    },
  ]);

  const contract = checkStackPorts({
    compose: { services: {} },
    destination: inventory ?? [],
  });
  assert.equal(contract.ok, true);
  assert.deepEqual(contract.blockers, []);
});

test('Docker-only sem proxy: publicação vem do inspect, não do ss', () => {
  const { result, inventory } = runFixture({
    ss: '',
    ps: expectedIds(),
    inspect: inspectOne({
      '8080/tcp': [
        { HostIp: '0.0.0.0', HostPort: '8080' },
        { HostIp: '::', HostPort: '8080' },
      ],
      '5353/udp': [{ HostIp: '::1', HostPort: '5353' }],
    }),
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(inventory, [
    {
      hostPort: 5353,
      protocol: 'udp',
      owner: 'alpha',
      state: 'published',
      hostIp: '::1',
    },
    {
      hostPort: 8080,
      protocol: 'tcp',
      owner: 'alpha',
      state: 'published',
      hostIp: '0.0.0.0',
    },
  ]);
});

test('listeners-only com IPv6, wildcard, TCP e UDP', () => {
  const { result, inventory } = runFixture({
    ss: [
      'tcp LISTEN 0 128 [::1]:8080 [::]:*',
      'udp UNCONN 0 0 *:5353 *:*',
      '',
    ].join('\n'),
    ps: '',
    inspect: '[]',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(inventory, [
    {
      hostPort: 5353,
      protocol: 'udp',
      state: 'occupied',
      hostIp: '*',
      ssListener: true,
    },
    {
      hostPort: 8080,
      protocol: 'tcp',
      state: 'occupied',
      hostIp: '::1',
      ssListener: true,
    },
  ]);
});

test('ambiente sem containers Docker e inventário vazio é sucesso', () => {
  const { result, inventory } = runFixture({
    ss: '',
    ps: '',
    inspect: '[]',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(inventory, []);
  assert.equal(result.stdout, '[]\n');
});

test('falha de ss, docker ps ou docker inspect não presume lista vazia', () => {
  const cases = [
    {
      name: 'ss',
      options: {
        ss: '',
        ps: '',
        inspect: '[]',
        ssExit: 1,
        ssStderr: 'SEGREDO-SS',
      },
      message: /falha ao executar ss/,
      marker: 'SEGREDO-SS',
    },
    {
      name: 'docker ps',
      options: {
        ss: '',
        ps: '',
        inspect: '[]',
        psExit: 1,
        psStderr: 'SEGREDO-PS',
      },
      message: /falha ao executar docker ps/,
      marker: 'SEGREDO-PS',
    },
    {
      name: 'docker inspect',
      options: {
        ss: '',
        ps: expectedIds(),
        inspect: '[]',
        inspectExit: 1,
        inspectStderr: 'SEGREDO-INSPECT',
      },
      message: /falha ao executar docker inspect/,
      marker: 'SEGREDO-INSPECT',
    },
  ] as const;

  for (const scenario of cases) {
    const { result, inventory } = runFixture(scenario.options);

    assert.equal(result.status, 1, scenario.name);
    assert.equal(inventory, null, scenario.name);
    assert.equal(result.stdout, '', scenario.name);
    assert.match(result.stderr, scenario.message, scenario.name);
    assert.doesNotMatch(result.stderr, new RegExp(scenario.marker), scenario.name);
  }
});

test('formato de ss ou docker inspect inválido falha fechado', () => {
  const cases = [
    {
      name: 'ss porta',
      options: {
        ss: 'tcp LISTEN 0 128 0.0.0.0:notaport 0.0.0.0:*\n',
        ps: '',
        inspect: '[]',
      },
      message: /endereço não suportado/,
    },
    {
      name: 'ss protocolo',
      options: {
        ss: 'sctp LISTEN 0 128 0.0.0.0:8080 0.0.0.0:*\n',
        ps: '',
        inspect: '[]',
      },
      message: /protocolo não suportado/,
    },
    {
      name: 'ss linha vazia',
      options: { ss: '\n', ps: '', inspect: '[]' },
      message: /linha 1 de ss vazia/,
    },
    {
      name: 'docker JSON',
      options: {
        ss: '',
        ps: expectedIds(),
        inspect: '{"SEGREDO-INSPECT":',
      },
      message: /JSON de docker inspect inválido/,
    },
    {
      name: 'docker protocolo',
      options: {
        ss: '',
        ps: expectedIds(),
        inspect: inspectOne({
          '8080/sctp': [{ HostIp: '0.0.0.0', HostPort: '8080' }],
        }),
      },
      message: /publicação Docker não suportada/,
    },
    {
      name: 'docker HostPort',
      options: {
        ss: '',
        ps: expectedIds(),
        inspect: inspectOne({
          '8080/tcp': [{ HostIp: '0.0.0.0', HostPort: '0' }],
        }),
      },
      message: /HostPort inválido/,
    },
    {
      name: 'docker contagem',
      options: { ss: '', ps: expectedIds(), inspect: '[]' },
      message: /não corresponde aos containers ativos/,
    },
  ] as const;

  for (const scenario of cases) {
    const { result, inventory } = runFixture(scenario.options);

    assert.equal(result.status, 65, scenario.name);
    assert.equal(inventory, null, scenario.name);
    assert.equal(result.stdout, '', scenario.name);
    assert.match(result.stderr, scenario.message, scenario.name);
    if (scenario.name === 'docker JSON') {
      assert.doesNotMatch(result.stderr, /SEGREDO-INSPECT/);
    }
  }
});

test('ajuda descreve o contrato e não imprime o corpo do script', () => {
  const { result } = runFixture({}, ['--help']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /stack-target-ports\.sh/);
  assert.match(result.stdout, /Dependências explícitas/);
  assert.doesNotMatch(result.stdout, /^set -u$/m);
  assert.doesNotMatch(result.stdout, /^umask 077$/m);
});
