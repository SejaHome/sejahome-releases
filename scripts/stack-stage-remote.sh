#!/usr/bin/env bash
# stack-stage-remote.sh — envia bundle e manifesto do release para um
# diretório privado e temporário no destino, via SSH, em uma única chamada.
#
# Uso futuro: step visível, já sob o lock persistente do runner (6090). Este
# helper NÃO integra o workflow, NÃO executa produto, NÃO aplica nada, NÃO lê
# conteúdo do release e NÃO copia env, dados ou credenciais. O diretório
# devolvido é a entrada do próximo passo, que confere o digest, extrai e
# aplica conforme o contrato do instalador comum.
#
# Contrato (somente ambiente; nenhum argumento):
#   RELEASE_BUNDLE                arquivo tar absoluto, regular, legível,
#                                 não symlink.
#   RELEASE_MANIFEST              release.yaml absoluto, regular, legível,
#                                 não symlink.
#   RELEASE_STAGE_RUNTIME         opcional; tar de runtime já produzido pela
#                                 plataforma, absoluto, regular, legível, não
#                                 symlink. Quando presente, entra no payload
#                                 como `runtime.tar` e só o sha256 é conferido
#                                 no destino; nada é extraído nesta etapa.
#   TARGET_SSH_HOST               IP/nome do destino.
#   TARGET_SSH_PORT               1..65535.
#   TARGET_SSH_USER               usuário do destino.
#   TARGET_SSH_KNOWN_HOSTS        known_hosts absoluto, regular, não symlink.
#   TARGET_SSH_IDENTITY           chave privada absoluta, regular, não symlink.
#   TARGET_SSH_EXPECTED_HOSTNAME  hostname exato conferido no destino.
#   TMPDIR                        base opcional dos temporários; quando não é
#                                 absoluto, usa /tmp. O helper e a recepção
#                                 usam a mesma regra.
#
# Protocolo:
#   - o helper monta um tar local com nomes fixos `bundle`, `release.yaml` e,
#     quando RELEASE_STAGE_RUNTIME é informado, `runtime.tar`; nada mais é
#     incluído e o tar é validado por listagem antes de sair;
#   - o payload é o stdin da única chamada SSH. O comando remoto é literal e
#     fixo; os únicos valores interpolados são o hostname esperado e, no modo
#     com runtime, o sha256 local do runtime, ambos já validados. Não há argv,
#     comando livre, `eval`, `source` nem configuração SSH local
#     (`-F /dev/null`);
#   - a recepção cria `stack-stage.XXXXXXXX` sob a base, com modo 0700, extrai
#     sem dono/permissão do arquivo e exige exatamente dois arquivos regulares
#     (ou três no modo com runtime), não symlink e não vazios. No modo com
#     runtime, o sha256 de `runtime.tar` no destino precisa coincidir com o do
#     arquivo de origem antes do sucesso; o runtime não é extraído. Qualquer
#     desvio remove o diretório e falha; nada do conteúdo é executado;
#   - em sucesso, stdout traz somente o caminho absoluto do diretório remoto,
#     uma linha, validado localmente. Diagnóstico vai para stderr.
#
# Códigos de saída:
#   0   staging remoto pronto
#   64  uso/configuração inválida
#   65  staging remoto ou validação do protocolo falhou
#   66  entrada ausente, ilegível ou de tipo recusado
#   69  dependência ausente (ssh, tar, mktemp, cp)
#   70  falha interna ao montar o payload
#
# Não usa rede além da única conexão SSH autorizada e não executa Docker,
# Compose, produto ou ação de aplicação.

set -euo pipefail
umask 077

SCRIPT_NAME=stack-stage-remote

usage_error() {
  printf '%s\n' "$SCRIPT_NAME: $1" >&2
  printf '%s\n' \
    "uso: bash $0 (configure RELEASE_* e TARGET_SSH_* no ambiente; sem argumentos)" >&2
  exit 64
}

fail() {
  local code=$1
  shift
  printf '%s\n' "$SCRIPT_NAME: $*" >&2
  exit "$code"
}

require_value() {
  local name=$1
  [ -n "${!name:-}" ] || usage_error "$name ausente"
}

has_control() {
  case "$1" in
    *$'\n'*|*$'\r'*|*$'\t'*) return 0 ;;
  esac
  return 1
}

check_input_file() {
  local name=$1 path=$2
  case "$path" in
    /*) ;;
    *) fail 64 "$name precisa ser absoluto" ;;
  esac
  has_control "$path" && fail 64 "$name contém caractere de controle"
  [ ! -L "$path" ] || fail 66 "$name não pode ser symlink"
  [ -f "$path" ] || fail 66 "$name precisa ser arquivo regular"
  [ -r "$path" ] || fail 66 "$name precisa ser legível"
}

if [ "$#" -ne 0 ]; then
  usage_error "este helper não aceita argumentos"
fi

for dependency in ssh tar mktemp cp; do
  command -v "$dependency" >/dev/null 2>&1 \
    || fail 69 "dependência ausente: $dependency"
done

runtime_mode=0
if [ -n "${RELEASE_STAGE_RUNTIME:-}" ]; then
  runtime_mode=1
  command -v sha256sum >/dev/null 2>&1 \
    || fail 69 'dependência ausente: sha256sum'
fi

require_value RELEASE_BUNDLE
require_value RELEASE_MANIFEST
require_value TARGET_SSH_HOST
require_value TARGET_SSH_PORT
require_value TARGET_SSH_USER
require_value TARGET_SSH_KNOWN_HOSTS
require_value TARGET_SSH_IDENTITY
require_value TARGET_SSH_EXPECTED_HOSTNAME

[[ "$TARGET_SSH_HOST" =~ ^[A-Za-z0-9][A-Za-z0-9._:-]*$ ]] \
  || usage_error 'TARGET_SSH_HOST inválido: use IP ou nome, sem opções nem espaços'
[ "${#TARGET_SSH_HOST}" -le 253 ] || usage_error 'TARGET_SSH_HOST excede 253 caracteres'
[[ "$TARGET_SSH_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || usage_error 'TARGET_SSH_PORT inválido'
[ "$TARGET_SSH_PORT" -le 65535 ] || usage_error 'TARGET_SSH_PORT precisa estar entre 1 e 65535'
[[ "$TARGET_SSH_USER" =~ ^[A-Za-z_][A-Za-z0-9._-]{0,31}$ ]] \
  || usage_error 'TARGET_SSH_USER inválido'
[[ "$TARGET_SSH_EXPECTED_HOSTNAME" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] \
  || usage_error 'TARGET_SSH_EXPECTED_HOSTNAME inválido'
[ "${#TARGET_SSH_EXPECTED_HOSTNAME}" -le 253 ] \
  || usage_error 'TARGET_SSH_EXPECTED_HOSTNAME excede 253 caracteres'

check_input_file RELEASE_BUNDLE "$RELEASE_BUNDLE"
check_input_file RELEASE_MANIFEST "$RELEASE_MANIFEST"
if [ "$runtime_mode" = 1 ]; then
  check_input_file RELEASE_STAGE_RUNTIME "$RELEASE_STAGE_RUNTIME"
fi
check_input_file TARGET_SSH_KNOWN_HOSTS "$TARGET_SSH_KNOWN_HOSTS"
check_input_file TARGET_SSH_IDENTITY "$TARGET_SSH_IDENTITY"

local_base=${TMPDIR:-/tmp}
case "$local_base" in
  /*) ;;
  *) local_base=/tmp ;;
esac
has_control "$local_base" && usage_error 'TMPDIR contém caractere de controle'
[ -d "$local_base" ] || fail 66 'TMPDIR precisa ser diretório existente'

local_stage=$(mktemp -d "$local_base/stack-stage-local.XXXXXXXX") \
  || fail 70 'não foi possível criar diretório temporário local'
local_keep=0
cleanup_local() {
  [ "$local_keep" = 1 ] && return 0
  rm -rf -- "$local_stage" 2>/dev/null || true
}
trap cleanup_local EXIT
trap 'exit 1' HUP INT TERM

cp -- "$RELEASE_BUNDLE" "$local_stage/bundle" \
  || fail 66 'não foi possível copiar o bundle para o payload'
cp -- "$RELEASE_MANIFEST" "$local_stage/release.yaml" \
  || fail 66 'não foi possível copiar o manifesto para o payload'
chmod 600 "$local_stage/bundle" "$local_stage/release.yaml" 2>/dev/null || true

runtime_sha=
payload_members=('bundle' 'release.yaml')
if [ "$runtime_mode" = 1 ]; then
  cp -- "$RELEASE_STAGE_RUNTIME" "$local_stage/runtime.tar" \
    || fail 66 'não foi possível copiar o runtime para o payload'
  chmod 600 "$local_stage/runtime.tar" 2>/dev/null || true
  runtime_sha_output=$(sha256sum -- "$local_stage/runtime.tar") \
    || fail 70 'falha ao calcular o sha256 do runtime'
  runtime_sha=${runtime_sha_output%% *}
  [[ "$runtime_sha" =~ ^[0-9a-f]{64}$ ]] \
    || fail 70 'sha256 do runtime inválido'
  payload_members+=('runtime.tar')
fi

payload="$local_stage/payload.tar"
if ! LC_ALL=C tar -C "$local_stage" -cf "$payload" "${payload_members[@]}"; then
  fail 70 'falha ao montar o tar do payload'
fi
if ! members=$(LC_ALL=C tar -tf "$payload"); then
  fail 70 'falha ao listar o tar do payload'
fi
expected_members=$(printf '%s\n' "${payload_members[@]}")
[ "$members" = "$expected_members" ] \
  || fail 70 'tar do payload fora do protocolo de nomes fixos'

# Script remoto literal: recebido por `sh -c`, sem interpolação local.
remote_script=$(cat <<'REMOTE'
set -eu
umask 077
expected=$1
expected_runtime_sha=${2:-}
actual=$(hostname) || {
  echo 'stack-stage-remote: hostname indisponível no destino' >&2
  exit 65
}
if [ "$actual" != "$expected" ]; then
  echo 'stack-stage-remote: hostname do destino diverge do esperado' >&2
  exit 65
fi
base=${TMPDIR:-/tmp}
case "$base" in
  /*) ;;
  *) base=/tmp ;;
esac
if [ ! -d "$base" ]; then
  echo 'stack-stage-remote: base de temporários ausente no destino' >&2
  exit 65
fi
dir=$(mktemp -d "$base/stack-stage.XXXXXXXX") || {
  echo 'stack-stage-remote: não foi possível criar diretório de staging' >&2
  exit 65
}
keep=0
cleanup() {
  if [ "$keep" != 1 ]; then
    rm -rf -- "$dir" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
if ! tar -x -f - -C "$dir" --no-same-owner --no-same-permissions; then
  echo 'stack-stage-remote: falha ao receber o tar' >&2
  exit 65
fi
count=$(find "$dir" -mindepth 1 -maxdepth 1 | wc -l) || {
  echo 'stack-stage-remote: falha ao inspecionar o staging' >&2
  exit 65
}
names='bundle release.yaml'
if [ -n "$expected_runtime_sha" ]; then
  expected_count=3
  names="$names runtime.tar"
else
  expected_count=2
fi
if [ "$count" -ne "$expected_count" ]; then
  echo 'stack-stage-remote: staging com entradas inesperadas' >&2
  exit 65
fi
for name in $names; do
  if [ ! -f "$dir/$name" ] || [ -L "$dir/$name" ] || [ ! -s "$dir/$name" ]; then
    echo "stack-stage-remote: entrada inválida no staging: $name" >&2
    exit 65
  fi
done
if [ -n "$expected_runtime_sha" ]; then
  if ! command -v sha256sum >/dev/null 2>&1; then
    echo 'stack-stage-remote: sha256sum indisponível no destino' >&2
    exit 65
  fi
  actual_runtime_sha_output=$(sha256sum -- "$dir/runtime.tar") || {
    echo 'stack-stage-remote: falha ao calcular o sha256 do runtime' >&2
    exit 65
  }
  actual_runtime_sha=${actual_runtime_sha_output%% *}
  if [ "$actual_runtime_sha" != "$expected_runtime_sha" ]; then
    echo 'stack-stage-remote: sha256 do runtime diverge do payload' >&2
    exit 65
  fi
fi
mode=$(stat -c '%a' "$dir") || {
  echo 'stack-stage-remote: falha ao conferir permissões do staging' >&2
  exit 65
}
if [ "$mode" != '700' ]; then
  echo 'stack-stage-remote: staging não está privado (0700)' >&2
  exit 65
fi
keep=1
printf '%s\n' "$dir"
REMOTE
)

quote_single() {
  local value=$1
  value=${value//\'/\'\\\'\'}
  printf "'%s'" "$value"
}

remote_command="sh -c $(quote_single "$remote_script") stack-stage-remote $(quote_single "$TARGET_SSH_EXPECTED_HOSTNAME") $(quote_single "$runtime_sha")"

ssh_options=(
  -F /dev/null
  -o BatchMode=yes
  -o StrictHostKeyChecking=yes
  -o "UserKnownHostsFile=$TARGET_SSH_KNOWN_HOSTS"
  -o GlobalKnownHostsFile=/dev/null
  -o IdentitiesOnly=yes
  -o IdentityAgent=none
  -o PreferredAuthentications=publickey
  -o PasswordAuthentication=no
  -o KbdInteractiveAuthentication=no
  -o HostbasedAuthentication=no
  -o ProxyCommand=none
  -o ProxyJump=none
  -o UpdateHostKeys=no
  -o ConnectTimeout=10
  -i "$TARGET_SSH_IDENTITY"
  -p "$TARGET_SSH_PORT"
)

if ! remote_dir=$(LC_ALL=C ssh "${ssh_options[@]}" -- \
    "$TARGET_SSH_USER@$TARGET_SSH_HOST" "$remote_command" < "$payload"); then
  fail 65 'staging remoto falhou; nada foi aplicado'
fi

case "$remote_dir" in
  /*) ;;
  *) fail 65 'protocolo remoto devolveu caminho não absoluto' ;;
esac
has_control "$remote_dir" && fail 65 'protocolo remoto devolveu caminho inválido'
[[ "$remote_dir" =~ ^/[A-Za-z0-9._/-]+$ ]] \
  || fail 65 'protocolo remoto devolveu caminho inválido'
case "$remote_dir" in
  */../*|*/..|*/./*|*/.) fail 65 'protocolo remoto devolveu caminho não canônico' ;;
esac
case "${remote_dir##*/}" in
  stack-stage.*) ;;
  *) fail 65 'protocolo remoto devolveu caminho fora do padrão de staging' ;;
esac

local_keep=1
printf '%s\n' "$remote_dir"
