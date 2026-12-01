#!/usr/bin/env bash
# stack-install.sh — instalador comum de stacks Compose (recorte de check).
#
# Este recorte implementa somente `mode=check`. Ele adquire o lock de host,
# renderiza os stacks do bundle, coleta portas apenas quando há publicação de
# host e executa a CLI de preflight. `mode=apply` continua recusado: nada é
# aplicado, nenhum catálogo é escrito e nenhum Compose/container é alterado.
#
# Contrato de entrada (ambiente; sem argumentos):
#   RELEASE_MODE                  `check` (padrão) ou `apply`.
#                                 `apply` é sempre recusado neste recorte.
#   RELEASE_LOCK                  lock absoluto do host. Obrigatório.
#   RELEASE_MANIFEST              release.yaml do chamador. Obrigatório.
#   RELEASE_STACKS                precisa ficar vazio: `release/stacks.yaml`
#                                 vem do bundle tar, não de caminho externo.
#   RELEASE_VERSION               versão esperada; igual à do manifesto.
#   RELEASE_DIGEST                digest `sha256:` esperado do arquivo tar.
#   RELEASE_BUNDLE                arquivo tar regular (não symlink) absoluto
#                                 do bundle; os caminhos do manifesto de
#                                 stacks extraído são relativos à árvore
#                                 privada da extração.
#   RELEASE_RESULT                caminho absoluto do resultado JSON.
#   RELEASE_STACK_CATALOG         precisa ficar vazio em `check`.
#   RELEASE_STACK_COMPOSE         executável do Compose (padrão: docker).
#   RELEASE_STACK_PREFLIGHT       CLI de preflight em `dist`
#                                 (padrão: dist/cli/stack-preflight.js).
#   RELEASE_STACK_COLLECTOR       coletor de portas
#                                 (padrão: scripts/stack-target-ports.sh).
#
# RENDER_JSON e DESTINATION_JSON do chamador são recusados: o render e o
# inventário são produzidos internamente, nunca substituídos por JSON externo.
#
# Ordem: validar entradas, adquirir `scripts/stack-target-lock.sh`, validar
# manifesto e digest declarado, extrair o tar com
# `scripts/stack-target-bundle.py` — que confere o sha256 declarado antes de
# extrair — para uma árvore privada dentro de RELEASE_WORK_DIR, carregar
# `release/stacks.yaml` dessa árvore, renderizar com
# `scripts/stack-target-render.mjs`, coletar `ss`/Docker somente quando o lote
# publica porta de host, rodar a CLI de preflight e registrar o resultado. A
# árvore de extração é descartada junto com o temporário do instalador.
# RELEASE_STACK_CONFIG_ROOT aponta para a configuração local quando algum
# stack declara `env`; o `.env` do tar nunca é usado como ambiente real.
# Entrada de `ports` inválida nunca é tratada como ausência de publicação: o
# preflight bloqueia o lote. Todos os conflitos são propagados em stderr e no
# resultado.
#
# Saída: resumo sem conteúdo de Compose, ambiente ou inventário bruto. O
# resultado JSON contém status, ok, modo, versão, digest, stacks, enabled,
# publicações, catálogo (sempre vazio em check) e, em falha, reason/blockers.
#
# Códigos de saída:
#   0   check aprovado e resultado escrito
#   1   manifesto, digest, versão, render, coleta ou preflight recusado
#   64  uso/configuração inválida (inclui catálogo em check e JSON externo)
#   66  arquivo ou diretório de entrada ausente ou ilegível
#   69  dependência ausente (node, mktemp, flock, helper, CLI ou scripts)
#   70  falha interna ao preparar/escrever o resultado
#   75  lock ocupado ou não adquirido; o check não executou
#   78  apply recusado (não implementado neste recorte)
#
# Não usa rede, Docker de produto, SSH, host remoto, `source` ou `eval`.

set -euo pipefail
umask 077

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)
repo_root=$(cd -- "$script_dir/.." >/dev/null 2>&1 && pwd)
installer="$script_dir/${0##*/}"

usage_error() {
  printf '%s\n' "stack-install: $1" >&2
  printf '%s\n' "uso: bash $0 (configure RELEASE_* no ambiente; sem argumentos)" >&2
  exit 64
}

input_error() {
  printf '%s\n' "stack-install: $1" >&2
  exit 66
}

dependency_error() {
  printf '%s\n' "stack-install: $1" >&2
  exit 69
}

internal_error() {
  printf '%s\n' "stack-install: $1" >&2
  exit 70
}

lock_error() {
  printf '%s\n' "stack-install: $1" >&2
  exit 75
}

apply_refused() {
  printf '%s\n' "stack-install: $1" >&2
  exit 78
}

show_help() {
  sed -n '2,/^[^#]/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
}

outside_workspace() {
  local label=$1
  local path=$2
  [ -n "${GITHUB_WORKSPACE:-}" ] || return 0
  local workspace=${GITHUB_WORKSPACE%/}
  case "$path" in
    "$workspace"|"$workspace"/*) usage_error "$label precisa ficar fora do workspace" ;;
  esac
}

if [ "$#" -gt 0 ]; then
  if [ "$#" -eq 1 ] && { [ "$1" = '--help' ] || [ "$1" = '-h' ]; }; then
    show_help
    exit 0
  fi
  usage_error 'não aceita argumentos'
fi

mode=${RELEASE_MODE:-check}
case "$mode" in
  check) ;;
  apply) apply_refused 'mode=apply não implementado neste recorte; nada foi aplicado' ;;
  *) usage_error 'RELEASE_MODE inválido: use check; apply é recusado neste recorte' ;;
esac

catalog=${RELEASE_STACK_CATALOG:-}
if [ -n "$catalog" ]; then
  usage_error 'RELEASE_STACK_CATALOG precisa ficar vazio em mode=check'
fi

stacks=${RELEASE_STACKS:-}
if [ -n "$stacks" ]; then
  usage_error 'RELEASE_STACKS precisa ficar vazio: o manifesto de stacks vem do bundle tar'
fi

if [ -n "${RENDER_JSON:-}" ] || [ -n "${DESTINATION_JSON:-}" ]; then
  usage_error 'render e inventário são produzidos pelo instalador; JSON externo é recusado'
fi

lock=${RELEASE_LOCK:-}
manifest=${RELEASE_MANIFEST:-}
version=${RELEASE_VERSION:-}
digest=${RELEASE_DIGEST:-}
bundle=${RELEASE_BUNDLE:-}
result=${RELEASE_RESULT:-}
compose_bin=${RELEASE_STACK_COMPOSE:-docker}
preflight=${RELEASE_STACK_PREFLIGHT:-"$repo_root/dist/cli/stack-preflight.js"}
collector=${RELEASE_STACK_COLLECTOR:-"$script_dir/stack-target-ports.sh"}
helper="$script_dir/stack-install-check.mjs"
bundle_helper="$script_dir/stack-target-bundle.py"

[ -n "$lock" ] || usage_error 'RELEASE_LOCK é obrigatório'
[ -n "$manifest" ] || usage_error 'RELEASE_MANIFEST é obrigatório'
[ -n "$version" ] || usage_error 'RELEASE_VERSION é obrigatório'
[ -n "$digest" ] || usage_error 'RELEASE_DIGEST é obrigatório'
[ -n "$bundle" ] || usage_error 'RELEASE_BUNDLE é obrigatório'
[ -n "$result" ] || usage_error 'RELEASE_RESULT é obrigatório'
[ -n "$compose_bin" ] || usage_error 'RELEASE_STACK_COMPOSE precisa ser o executável do Compose'

case "$lock" in
  /*) ;;
  *) usage_error 'RELEASE_LOCK precisa ser absoluto' ;;
esac
case "$bundle" in
  /*) ;;
  *) usage_error 'RELEASE_BUNDLE precisa ser absoluto' ;;
esac
case "$result" in
  /*) ;;
  *) usage_error 'RELEASE_RESULT precisa ser absoluto' ;;
esac

outside_workspace 'RELEASE_LOCK' "$lock"
outside_workspace 'RELEASE_BUNDLE' "$bundle"
outside_workspace 'RELEASE_RESULT' "$result"

lock_dir=${lock%/*}
[ -n "$lock_dir" ] || lock_dir=/
if [ ! -d "$lock_dir" ]; then
  usage_error "diretório do lock não existe: $lock_dir"
fi

result_dir=${result%/*}
[ -n "$result_dir" ] || result_dir=/
if [ ! -d "$result_dir" ]; then
  usage_error "diretório do resultado não existe: $result_dir"
fi

if [ -L "$bundle" ]; then
  input_error "bundle não pode ser symlink: $bundle"
fi
if [ ! -e "$bundle" ]; then
  input_error "bundle ausente: $bundle"
fi
if [ -d "$bundle" ]; then
  input_error "bundle precisa ser arquivo tar regular, não diretório: $bundle"
fi
if [ ! -f "$bundle" ]; then
  input_error "bundle precisa ser arquivo tar regular: $bundle"
fi
if [ ! -r "$bundle" ]; then
  input_error "bundle ilegível: $bundle"
fi

if [ ! -f "$manifest" ] || [ ! -r "$manifest" ]; then
  input_error "manifesto de entrada ausente ou ilegível: $manifest"
fi

node_bin=$(command -v node 2>/dev/null || true)
[ -n "$node_bin" ] || dependency_error 'node não encontrado no PATH'
mktemp_bin=$(command -v mktemp 2>/dev/null || true)
[ -n "$mktemp_bin" ] || dependency_error 'mktemp não encontrado no PATH'
flock_bin=$(command -v flock 2>/dev/null || true)
[ -n "$flock_bin" ] || dependency_error 'flock não encontrado no PATH'
python_bin=$(command -v python3 2>/dev/null || true)
[ -n "$python_bin" ] || dependency_error 'python3 não encontrado no PATH'

lock_wrapper="$script_dir/stack-target-lock.sh"
[ -f "$lock_wrapper" ] && [ -r "$lock_wrapper" ] \
  || dependency_error "wrapper de lock ausente ou ilegível: $lock_wrapper"
[ -f "$helper" ] && [ -r "$helper" ] \
  || dependency_error "helper de check ausente ou ilegível: $helper"
[ -f "$bundle_helper" ] && [ -r "$bundle_helper" ] \
  || dependency_error "helper de bundle ausente ou ilegível: $bundle_helper"
[ -f "$collector" ] && [ -r "$collector" ] \
  || dependency_error "coletor de portas ausente ou ilegível: $collector"
[ -f "$preflight" ] && [ -r "$preflight" ] \
  || dependency_error "CLI de preflight ausente ou ilegível: $preflight"

if [ "${_STACK_INSTALL_LOCK_HELD:-}" != '1' ]; then
  _STACK_INSTALL_LOCK_HELD=1
  export _STACK_INSTALL_LOCK_HELD
  exec "$lock_wrapper" "$lock" -- bash "$installer"
fi

# Modo interno: o marcador acima só é válido se o lock estiver realmente
# ocupado. Uma nova descrição de arquivo tenta adquirir o mesmo lock; se
# conseguir, ninguém o mantém e o check é recusado em vez de seguir sem lock.
if ! { exec {probe_fd}>>"$lock"; } 2>/dev/null; then
  lock_error "não foi possível abrir o arquivo de lock: $lock"
fi
if "$flock_bin" -n "$probe_fd"; then
  exec {probe_fd}>&-
  lock_error 'lock não adquirido; nada foi executado'
fi
exec {probe_fd}>&-

tmpdir=$("$mktemp_bin" -d "${TMPDIR:-/tmp}/stack-install.XXXXXX") \
  || internal_error 'não foi possível criar diretório temporário'
trap 'rm -rf -- "$tmpdir"' EXIT HUP INT TERM

export RELEASE_MODE="$mode"
export RELEASE_MANIFEST="$manifest"
unset RELEASE_STACKS
export RELEASE_VERSION="$version"
export RELEASE_DIGEST="$digest"
export RELEASE_BUNDLE="$bundle"
export RELEASE_RESULT="$result"
export RELEASE_STACK_CATALOG="$catalog"
export RELEASE_STACK_COMPOSE="$compose_bin"
export RELEASE_STACK_PREFLIGHT="$preflight"
export RELEASE_STACK_COLLECTOR="$collector"
export RELEASE_WORK_DIR="$tmpdir"

set +e
"$node_bin" "$helper"
status=$?
set -e

case "$status" in
  0)
    printf '%s\n' \
      "stack-install: check ok: mode=check version=$version digest=$digest resultado=$result"
    exit 0
    ;;
  64) exit 64 ;;
  69) exit 69 ;;
  70) exit 70 ;;
  *)
    printf '%s\n' 'stack-install: check recusado; nada foi aplicado' >&2
    exit 1
    ;;
esac
