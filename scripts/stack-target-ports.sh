#!/usr/bin/env bash
# stack-target-ports.sh — coleta o inventário normalizado de portas do destino.
#
# Uso:
#   scripts/stack-target-ports.sh > inventario.json
#
# Saída padrão: lista JSON no contrato `DestinationPort` de
# `src/stack-ports.ts`:
#
#   [{ "hostPort": 8080, "protocol": "tcp", "owner": "container",
#      "composeProject": "stack", "composeService": "web",
#      "state": "published|occupied", "hostIp": "0.0.0.0",
#      "ssListener": true }]
#
# O inventário é a união de duas fontes, deduplicada por (hostPort, protocol):
#
#   - listeners locais: `ss -H -lntu`, sem `-p` e sem `sudo`;
#   - publicações Docker ativas: `docker ps --quiet --no-trunc` seguido de
#     `docker inspect`. O estado vem do Docker, não do `ss`; assim uma
#     publicação continua visível mesmo quando o Docker não usa `docker-proxy`
#     ou quando o listener não aparece como socket nativo.
#
# A proveniência não é apagada pela dedup: `ssListener: true` registra que havia
# listener nativo do `ss` na mesma porta/protocolo. A identidade Docker é
# evidenciada pelos labels oficiais `com.docker.compose.project` e
# `com.docker.compose.service` (nunca pelo nome do container), expostos como
# `composeProject`/`composeService`. Container sem esses labels permanece
# publicado, mas sem identidade Compose.
#
# `owner` é o nome do container quando identificável; em listeners nativos,
# sem `-p`, o dono não é coletado. `state` e `hostIp` são informativos e não
# isentam conflito: a identidade é somente (hostPort, protocol). IPv4, IPv6,
# wildcard, TCP e UDP são normalizados; porta ou formato não suportado falha
# fechado em vez de produzir lista vazia.
#
# O script não usa rede externa, SSH, host remoto, deploy nem Compose. Ele lê
# os comandos locais `ss` e `docker`; em teste, ambos são simulados no PATH.
# A saída bruta das fontes fica em diretório temporário privado, é usada apenas
# para normalização e é removida ao final. Nenhum conteúdo bruto, valor de
# ambiente ou erro de comando é reproduzido em stdout/stderr.
#
# Não há argumentos de porta solicitada: ausência de uma porta no inventário é
# decisão do chamador (preflight), não desta coleta.
#
# Dependências explícitas: bash, ss, docker, node (>=22) e mktemp.
#
# Códigos de saída:
#   0   inventário coletado e impresso em stdout
#   1   falha ao executar ss, docker ps ou docker inspect
#   64  uso inválido (argumento inesperado)
#   65  saída de ss/docker não interpretável ou inventário inválido
#   69  dependência obrigatória ausente
#
# O script é do futuro instalador/workflow e roda no destino; não é um
# subcomando da CLI e não aplica nada.

set -u
umask 077

usage_error() {
  printf '%s\n' "stack-target-ports: $1" >&2
  printf '%s\n' "uso: $0 > inventario.json" >&2
  exit 64
}

missing_dependency() {
  printf '%s\n' "stack-target-ports: dependência ausente: $1" >&2
  exit 69
}

collection_error() {
  printf '%s\n' "stack-target-ports: $1" >&2
  exit 1
}

if [ "$#" -gt 0 ]; then
  if [ "$#" -eq 1 ] && { [ "$1" = "--help" ] || [ "$1" = "-h" ]; }; then
    sed -n '2,56p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
  fi
  usage_error "não aceita argumentos; redirecione a saída padrão"
fi

ss_bin=$(command -v ss 2>/dev/null || true)
[ -n "$ss_bin" ] || missing_dependency ss

docker_bin=$(command -v docker 2>/dev/null || true)
[ -n "$docker_bin" ] || missing_dependency docker

node_bin=$(command -v node 2>/dev/null || true)
[ -n "$node_bin" ] || missing_dependency node

mktemp_bin=$(command -v mktemp 2>/dev/null || true)
[ -n "$mktemp_bin" ] || missing_dependency mktemp

tmpdir=$("$mktemp_bin" -d "${TMPDIR:-/tmp}/stack-target-ports.XXXXXX" 2>/dev/null) \
  || collection_error "não foi possível criar diretório temporário"
trap 'rm -rf -- "$tmpdir"' EXIT HUP INT TERM

if ! "$ss_bin" -H -lntu >"$tmpdir/ss.txt" 2>"$tmpdir/ss.err"; then
  collection_error "falha ao executar ss"
fi

if ! "$docker_bin" ps --quiet --no-trunc >"$tmpdir/ps.txt" 2>"$tmpdir/ps.err"; then
  collection_error "falha ao executar docker ps"
fi

docker_ids=()
while IFS= read -r line || [ -n "$line" ]; do
  line=${line%$'\r'}
  [ -z "$line" ] && continue
  docker_ids+=("$line")
done <"$tmpdir/ps.txt"

if [ "${#docker_ids[@]}" -gt 0 ]; then
  if ! "$docker_bin" inspect "${docker_ids[@]}" \
    >"$tmpdir/inspect.json" 2>"$tmpdir/inspect.err"; then
    collection_error "falha ao executar docker inspect"
  fi
else
  # Ambiente sem containers Docker: nenhuma publicação Docker, sem inventar
  # fonte nem presumir portas livres.
  printf '[]\n' >"$tmpdir/inspect.json"
fi

export STACK_TARGET_PORTS_SS_FILE="$tmpdir/ss.txt"
export STACK_TARGET_PORTS_PS_FILE="$tmpdir/ps.txt"
export STACK_TARGET_PORTS_INSPECT_FILE="$tmpdir/inspect.json"

"$node_bin" --input-type=commonjs <<'NODE'
'use strict';

const fs = require('node:fs');

function fail(message) {
  process.stderr.write(`stack-target-ports: ${message}\n`);
  process.exit(65);
}

function readInput(envName, label) {
  const path = process.env[envName];
  if (typeof path !== 'string' || path === '') {
    fail(`arquivo de ${label} ausente na coleta`);
  }
  try {
    return fs.readFileSync(path, 'utf8');
  } catch {
    fail(`não foi possível ler ${label}`);
  }
}

const entries = new Map();

function entryFor(hostPort, protocol) {
  const key = `${hostPort}/${protocol}`;
  let entry = entries.get(key);
  if (entry === undefined) {
    entry = {
      hostPort,
      protocol,
      owners: new Set(),
      composeProjects: new Set(),
      composeServices: new Set(),
      hostIps: new Set(),
      published: false,
      occupied: false,
      ssListener: false,
    };
    entries.set(key, entry);
  }
  return entry;
}

function addEntry(hostPort, protocol, details) {
  const entry = entryFor(hostPort, protocol);
  if (typeof details.owner === 'string' && details.owner !== '') {
    entry.owners.add(details.owner);
  }
  if (
    typeof details.composeProject === 'string' &&
    details.composeProject !== ''
  ) {
    entry.composeProjects.add(details.composeProject);
  }
  if (
    typeof details.composeService === 'string' &&
    details.composeService !== ''
  ) {
    entry.composeServices.add(details.composeService);
  }
  if (typeof details.hostIp === 'string' && details.hostIp !== '') {
    entry.hostIps.add(details.hostIp);
  }
  if (details.state === 'published') entry.published = true;
  if (details.state === 'occupied') entry.occupied = true;
  if (details.source === 'ss') entry.ssListener = true;
}

function parsePortText(value) {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) return null;
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

function normalizeHost(host) {
  if (host === '') return null;
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  return host === '' ? null : host;
}

function parseSsAddress(value) {
  let host;
  let portText;

  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close < 0) return null;
    host = value.slice(1, close);
    const rest = value.slice(close + 1);
    if (!rest.startsWith(':')) return null;
    portText = rest.slice(1);
  } else {
    const colon = value.lastIndexOf(':');
    if (colon <= 0) return null;
    host = value.slice(0, colon);
    portText = value.slice(colon + 1);
  }

  const normalizedHost = normalizeHost(host);
  const port = parsePortText(portText);
  if (normalizedHost === null || port === null) return null;
  return { hostIp: normalizedHost, hostPort: port };
}

const ssLines = readInput('STACK_TARGET_PORTS_SS_FILE', 'ss').split('\n');
if (ssLines.length > 0 && ssLines[ssLines.length - 1] === '') ssLines.pop();

ssLines.forEach((rawLine, index) => {
  const lineNumber = index + 1;
  if (rawLine.trim() === '') fail(`linha ${lineNumber} de ss vazia`);

  const fields = rawLine.trim().split(/\s+/);
  if (fields.length < 6) {
    fail(`linha ${lineNumber} de ss não interpretável`);
  }

  const netid = fields[0];
  let protocol;
  if (netid === 'tcp' || netid === 'tcp6') {
    protocol = 'tcp';
  } else if (netid === 'udp' || netid === 'udp6') {
    protocol = 'udp';
  } else {
    fail(`linha ${lineNumber} de ss com protocolo não suportado`);
  }

  const state = fields[1];
  if (state !== 'LISTEN' && state !== 'UNCONN') {
    fail(`linha ${lineNumber} de ss com estado não suportado`);
  }

  if (!/^[0-9]+$/.test(fields[2]) || !/^[0-9]+$/.test(fields[3])) {
    fail(`linha ${lineNumber} de ss não interpretável`);
  }

  const address = parseSsAddress(fields[4]);
  if (address === null) {
    fail(`linha ${lineNumber} de ss com endereço não suportado`);
  }

  addEntry(address.hostPort, protocol, {
    state: 'occupied',
    hostIp: address.hostIp,
    source: 'ss',
  });
});

const psText = readInput('STACK_TARGET_PORTS_PS_FILE', 'docker ps');
const expectedIds = psText
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line !== '');

for (const id of expectedIds) {
  if (!/^[0-9a-f]{12,64}$/i.test(id)) {
    fail('docker ps retornou identificador de container não suportado');
  }
}

let inspect;
try {
  inspect = JSON.parse(readInput('STACK_TARGET_PORTS_INSPECT_FILE', 'docker inspect'));
} catch {
  fail('JSON de docker inspect inválido');
}

if (!Array.isArray(inspect)) {
  fail('docker inspect deve retornar uma lista');
}

if (inspect.length !== expectedIds.length) {
  fail('docker inspect não corresponde aos containers ativos');
}

const expected = new Set(expectedIds);
const seen = new Set();

function readComposeIdentity(item) {
  const config = item.Config;
  if (config === undefined || config === null) return {};
  if (typeof config !== 'object' || Array.isArray(config)) {
    fail('Config inválido em docker inspect');
  }

  const labels = config.Labels;
  if (labels === undefined || labels === null) return {};
  if (typeof labels !== 'object' || Array.isArray(labels)) {
    fail('Config.Labels inválido em docker inspect');
  }

  const identity = {};
  const fields = [
    ['com.docker.compose.project', 'composeProject'],
    ['com.docker.compose.service', 'composeService'],
  ];
  for (const [key, field] of fields) {
    const value = labels[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.trim() === '') {
      fail(`label ${key} inválida em docker inspect`);
    }
    identity[field] = value;
  }
  return identity;
}

for (const item of inspect) {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) {
    fail('entrada de docker inspect inválida');
  }

  const id = item.Id;
  if (typeof id !== 'string' || !expected.has(id) || seen.has(id)) {
    fail('container inesperado ou repetido em docker inspect');
  }
  seen.add(id);

  const state = item.State;
  if (
    typeof state !== 'object' ||
    state === null ||
    Array.isArray(state) ||
    typeof state.Running !== 'boolean'
  ) {
    fail('estado de container inválido em docker inspect');
  }

  // `docker ps` lista containers ativos. Se um deles parar entre as duas
  // chamadas, não há publicação ativa para inventariar. O `ss` continua sendo
  // a fonte para qualquer socket que ainda esteja ocupado.
  if (state.Running !== true) continue;

  const name = item.Name;
  if (typeof name !== 'string' || name.trim() === '') {
    fail('nome de container inválido em docker inspect');
  }
  const owner = name.replace(/^\//, '');
  if (owner === '') fail('nome de container inválido em docker inspect');

  const composeIdentity = readComposeIdentity(item);

  const network = item.NetworkSettings;
  if (
    typeof network !== 'object' ||
    network === null ||
    Array.isArray(network)
  ) {
    fail('NetworkSettings inválido em docker inspect');
  }

  const ports = network.Ports;
  if (ports === undefined) {
    fail('NetworkSettings.Ports ausente em docker inspect');
  }
  if (ports === null) continue;
  if (typeof ports !== 'object' || Array.isArray(ports)) {
    fail('NetworkSettings.Ports inválido em docker inspect');
  }

  for (const [portKey, bindings] of Object.entries(ports)) {
    const match = /^([0-9]+)\/(tcp|udp)$/.exec(portKey);
    if (match === null) {
      fail(`publicação Docker não suportada: ${portKey}`);
    }

    const internalPort = parsePortText(match[1]);
    if (internalPort === null) {
      fail(`porta interna Docker não suportada: ${portKey}`);
    }

    if (bindings === null) continue;
    if (!Array.isArray(bindings)) {
      fail(`bindings inválidos em docker inspect para ${portKey}`);
    }

    for (const binding of bindings) {
      if (
        typeof binding !== 'object' ||
        binding === null ||
        Array.isArray(binding)
      ) {
        fail(`binding inválido em docker inspect para ${portKey}`);
      }

      const hostPort = parsePortText(binding.HostPort);
      if (hostPort === null) {
        fail(`HostPort inválido em docker inspect para ${portKey}`);
      }

      const rawHostIp = binding.HostIp;
      if (
        rawHostIp !== undefined &&
        rawHostIp !== null &&
        typeof rawHostIp !== 'string'
      ) {
        fail(`HostIp inválido em docker inspect para ${portKey}`);
      }
      const hostIp =
        typeof rawHostIp === 'string' && rawHostIp.trim() !== ''
          ? rawHostIp
          : undefined;

      addEntry(hostPort, match[2], {
        state: 'published',
        owner,
        hostIp,
        ...composeIdentity,
      });
    }
  }
}

const inventory = [...entries.values()]
  .map((entry) => {
    const owners = [...entry.owners].sort();
    const composeProjects = [...entry.composeProjects].sort();
    const composeServices = [...entry.composeServices].sort();
    const hostIps = [...entry.hostIps].sort();
    return {
      hostPort: entry.hostPort,
      protocol: entry.protocol,
      ...(owners.length === 0 ? {} : { owner: owners.join(',') }),
      ...(composeProjects.length === 0
        ? {}
        : { composeProject: composeProjects.join(',') }),
      ...(composeServices.length === 0
        ? {}
        : { composeService: composeServices.join(',') }),
      state: entry.published ? 'published' : 'occupied',
      ...(hostIps.length === 0 ? {} : { hostIp: hostIps[0] }),
      ...(entry.ssListener ? { ssListener: true } : {}),
    };
  })
  .sort((a, b) => {
    if (a.hostPort !== b.hostPort) return a.hostPort - b.hostPort;
    return a.protocol.localeCompare(b.protocol);
  });

process.stdout.write(`${JSON.stringify(inventory, null, 2)}\n`);
NODE

exit "$?"
