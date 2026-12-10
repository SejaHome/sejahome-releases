#!/usr/bin/env bash
# stack-install.sh — instalador comum de stacks Compose (check e apply).
#
# `mode=check` renderiza o bundle, coleta portas quando há publicação de host e
# executa o preflight. `mode=apply` refaz o mesmo check e, na mesma invocação e
# sob o mesmo lock, revalida o render efetivo, aplica somente os stacks
# habilitados, verifica o estado final e só então grava o catálogo.
#
# Contrato de entrada (ambiente; sem argumentos):
#   RELEASE_MODE                  `check` (padrão) ou `apply`.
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
#   RELEASE_STACK_CATALOG         vazio em `check`. Em `apply` é obrigatório:
#                                 caminho absoluto, fora do workspace, sem
#                                 symlink e com diretório pai existente.
#   RELEASE_STACK_PARENT          vazio em `check`. Em `apply` é obrigatório:
#                                 diretório pai absoluto, existente, privado
#                                 (sem acesso de grupo/outros, dono atual),
#                                 fora do workspace e que não seja symlink. A
#                                 extração ocorre ali, sem mover a árvore.
#   RELEASE_STACK_ASSIGNED_IDS    vazio em `check`. Em `apply` é obrigatório:
#                                 JSON array com os IDs atribuídos pelo
#                                 provisionamento confiável. A prova nunca é
#                                 inferida do manifesto.
#   RELEASE_STACK_COMPOSE         executável do Compose (padrão: docker).
#   RELEASE_STACK_PREFLIGHT       CLI de preflight em `dist`
#                                 (padrão: dist/cli/stack-preflight.js).
#   RELEASE_STACK_COLLECTOR       coletor de portas
#                                 (padrão: scripts/stack-target-ports.sh).
#   RELEASE_STACK_CONFIG_ROOT     configuração local quando algum stack declara
#                                 `env`; o `.env` do tar nunca é usado como
#                                 ambiente real.
#
# RENDER_JSON e DESTINATION_JSON do chamador são recusados: o render e o
# inventário são produzidos internamente, nunca substituídos por JSON externo.
#
# Modo standard (inativo até a migração do chamador): quando o conjunto
# RELEASE_LOCK_ROOT, RELEASE_LOCK_DESTINATION, RELEASE_LOCK_OWNER,
# RELEASE_LOCK_RECEIPT, RELEASE_AUTHORIZATION e RELEASE_ACCESS_EVIDENCE é
# informado por inteiro, o instalador recusa `RELEASE_LOCK`, confere
# autorização, destino canônico, dono, comprovante e evidência de acesso e
# executa o próprio corpo sob `scripts/stack-install-lock.sh run`: o mesmo lock
# persistente do runner, com domínio na raiz compartilhada e chave no ID
# canônico do destino. O processo sob o lock só prossegue quando comprova que o
# lock do destino está mantido pelo dono e pelo comprovante da execução; não
# existe variável para pular essa prova nem o lock. Nesse modo
# `scripts/stack-target-lock.sh` não é usado: não há segundo lock. Conjunto
# parcial ou misturado com `RELEASE_LOCK` é recusado. O modo legado por
# `RELEASE_LOCK` permanece idêntico para os consumidores não migrados.
#
# Ordem no modo standard: validar entradas do lock, adquirir o lock
# persistente, comprovar sua posse, validar manifesto e digest declarado,
# extrair o tar com
# `scripts/stack-target-bundle.py` — que confere o sha256 declarado antes de
# extrair — para uma árvore privada criada em RELEASE_WORK_DIR, carregar
# `release/stacks.yaml` dessa árvore, renderizar com
# `scripts/stack-target-render.mjs`, coletar `ss`/Docker somente quando o lote
# publica porta de host, rodar o preflight e registrar o resultado.
#
# Em `check`, a árvore é descartável e é removida com o temporário. Em `apply`,
# a árvore é extraída diretamente no pai persistente, usada no render, no
# preflight e na aplicação, e nunca é movida. Antes de qualquer `up`, o merge do
# catálogo é planejado (sem escrever) e o render efetivo é reconferido com o
# mesmo contexto; divergência encerra sem aplicar. Somente IDs habilitados são
# aplicados pelo helper, o estado final é verificado e o catálogo é gravado
# atomicamente apenas depois. Falha antes de um `up` possível remove a árvore
# de staging; a partir do início possível do `up`, a árvore é retida mesmo em
# falha. Não há rollback.
#
# Saída: resumo sem conteúdo de Compose, ambiente ou inventário bruto. O
# resultado JSON contém status, ok, modo, versão, digest, stacks, enabled,
# publicações, catálogo e, em falha, reason/blockers.
#
# Códigos de saída:
#   0   check aprovado ou apply concluído, com resultado escrito
#   1   manifesto, digest, versão, render, coleta, preflight, aplicação,
#       verificação ou catálogo recusado
#   64  uso/configuração inválida (inclui catálogo em check e JSON externo)
#   66  arquivo ou diretório de entrada ausente ou ilegível
#   69  dependência ausente (node, mktemp, flock, sha256, helper, CLI ou
#       scripts)
#   70  falha interna ao preparar/escrever o resultado
#   75  lock ocupado, não adquirido ou posse do lock não comprovada; o
#       instalador não executou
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

hash_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 | cut -d' ' -f1
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 | awk '{print $NF}'
  else
    return 69
  fi
}

require_hash() {
  if command -v sha256sum >/dev/null 2>&1 ||
     command -v shasum >/dev/null 2>&1 ||
     command -v openssl >/dev/null 2>&1; then
    return 0
  fi
  dependency_error 'sha256sum, shasum ou openssl é necessário ao modo standard'
}

validate_lock_destination() {
  case "$1" in
    ''|*[!a-z0-9._-]*|[!a-z0-9]*|*..*)
      usage_error 'RELEASE_LOCK_DESTINATION inválido: use ID canônico sem traversal'
      ;;
  esac
  if [ "${#1}" -gt 128 ]; then
    usage_error 'RELEASE_LOCK_DESTINATION inválido: excede 128 caracteres'
  fi
}

validate_lock_owner() {
  case "$1" in
    ''|*[!A-Za-z0-9._:/@+-]*)
      usage_error 'RELEASE_LOCK_OWNER inválido: use repositório, run_id e tentativa'
      ;;
  esac
  if [ "${#1}" -gt 256 ]; then
    usage_error 'RELEASE_LOCK_OWNER inválido: excede 256 caracteres'
  fi
}

# Confere a posse real do lock do destino, do mesmo modo que
# `stack-runner-lock.sh` reconhece a liberação: diretório do lock sem symlink,
# registros completos, dono registrado e digest do comprovante da execução. O
# marcador de processo interno não substitui esta prova.
verify_install_lock() {
  local root=$1 destination=$2 owner=$3 receipt=$4
  local lock_dir="$root/$destination.lock"
  local register stored_owner token digest stored_digest

  if [ ! -d "$lock_dir" ] || [ -L "$lock_dir" ]; then
    lock_error "posse do lock não comprovada: lock do destino ausente: $destination"
  fi
  for register in ready owner receipt.sha256; do
    if [ ! -f "$lock_dir/$register" ] || [ -L "$lock_dir/$register" ]; then
      lock_error "posse do lock não comprovada: registro $register ausente"
    fi
  done

  stored_owner=$(cat -- "$lock_dir/owner" 2>/dev/null) \
    || lock_error 'posse do lock não comprovada: dono ilegível'
  if [ "$stored_owner" != "$owner" ]; then
    lock_error 'posse do lock não comprovada: dono do lock difere'
  fi

  if [ -L "$receipt" ] || [ ! -f "$receipt" ]; then
    lock_error 'posse do lock não comprovada: comprovante ausente ou inválido'
  fi
  token=$(cat -- "$receipt" 2>/dev/null) \
    || lock_error 'posse do lock não comprovada: comprovante ilegível'
  case "$token" in
    ''|*[!0-9a-f]*)
      lock_error 'posse do lock não comprovada: comprovante inválido'
      ;;
  esac
  if [ "${#token}" -ne 64 ]; then
    lock_error 'posse do lock não comprovada: comprovante inválido'
  fi

  digest=$(printf '%s\n' "$token" | hash_stdin) \
    || dependency_error 'hash sha256 indisponível'
  stored_digest=$(cat -- "$lock_dir/receipt.sha256" 2>/dev/null) \
    || lock_error 'posse do lock não comprovada: comprovante do lock ilegível'
  if [ "$digest" != "$stored_digest" ]; then
    lock_error 'posse do lock não comprovada: comprovante do lock difere'
  fi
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

private_parent() {
  local path=$1
  [ -L "$path" ] && usage_error 'RELEASE_STACK_PARENT não pode ser symlink'
  [ -d "$path" ] || usage_error "RELEASE_STACK_PARENT não é um diretório: $path"
  [ -w "$path" ] || usage_error 'RELEASE_STACK_PARENT precisa ser gravável'
  local info perm owner
  info=$(stat -c '%a %u' -- "$path" 2>/dev/null) \
    || usage_error 'RELEASE_STACK_PARENT não pôde ser inspecionado'
  perm=${info%% *}
  owner=${info##* }
  [ "$owner" = "$(id -u)" ] \
    || usage_error 'RELEASE_STACK_PARENT precisa pertencer ao usuário atual'
  [ $(( 8#$perm & 8#077 )) -eq 0 ] \
    || usage_error 'RELEASE_STACK_PARENT precisa ser privado (sem grupo/outros)'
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
  check|apply) ;;
  *) usage_error 'RELEASE_MODE inválido: use check ou apply' ;;
esac

# Entrada standard: as seis declarações andam juntas. Conjunto parcial, mistura
# com o lock legado ou valores fora do contrato são recusados antes de qualquer
# aquisição. Autorização e evidência são apenas textos declarados pelo
# adaptador autorizado; não são autenticadas por este instalador.
standard=0
standard_root=${RELEASE_LOCK_ROOT:-}
standard_destination=${RELEASE_LOCK_DESTINATION:-}
standard_owner=${RELEASE_LOCK_OWNER:-}
standard_receipt=${RELEASE_LOCK_RECEIPT:-}
standard_authorization=${RELEASE_AUTHORIZATION:-}
standard_evidence=${RELEASE_ACCESS_EVIDENCE:-}
standard_count=0
if [ -n "$standard_root" ]; then standard_count=$((standard_count + 1)); fi
if [ -n "$standard_destination" ]; then standard_count=$((standard_count + 1)); fi
if [ -n "$standard_owner" ]; then standard_count=$((standard_count + 1)); fi
if [ -n "$standard_receipt" ]; then standard_count=$((standard_count + 1)); fi
if [ -n "$standard_authorization" ]; then standard_count=$((standard_count + 1)); fi
if [ -n "$standard_evidence" ]; then standard_count=$((standard_count + 1)); fi

if [ "$standard_count" -gt 0 ]; then
  if [ "$standard_count" -ne 6 ]; then
    usage_error 'modo standard exige o conjunto completo de seis variáveis de lock, autorização e evidência'
  fi
  if [ -n "${RELEASE_LOCK:-}" ]; then
    usage_error 'RELEASE_LOCK não pode ser combinado com o modo standard'
  fi
  standard=1

  case "$standard_root" in
    /*) ;;
    *) usage_error 'RELEASE_LOCK_ROOT precisa ser absoluto' ;;
  esac
  if [ ! -d "$standard_root" ]; then
    usage_error "RELEASE_LOCK_ROOT precisa existir e ser um diretório: $standard_root"
  fi
  validate_lock_destination "$standard_destination"
  validate_lock_owner "$standard_owner"
  case "$standard_receipt" in
    /*) ;;
    *) usage_error 'RELEASE_LOCK_RECEIPT precisa ser absoluto' ;;
  esac
  standard_receipt_dir=${standard_receipt%/*}
  [ -n "$standard_receipt_dir" ] || standard_receipt_dir=/
  if [ ! -d "$standard_receipt_dir" ]; then
    usage_error "diretório do comprovante não existe: $standard_receipt_dir"
  fi

  if [ "${_STACK_INSTALL_STANDARD:-}" != '1' ]; then
    if [ -e "$standard_receipt" ] || [ -L "$standard_receipt" ]; then
      usage_error "RELEASE_LOCK_RECEIPT já existe: $standard_receipt"
    fi
    require_hash
    install_lock="$script_dir/stack-install-lock.sh"
    [ -f "$install_lock" ] && [ -r "$install_lock" ] \
      || dependency_error "lock de instalação ausente ou ilegível: $install_lock"
    _STACK_INSTALL_STANDARD=1
    export _STACK_INSTALL_STANDARD
    exec "$install_lock" run \
      "$standard_root" "$standard_destination" "$standard_owner" "$standard_receipt" \
      -- bash "$installer"
  fi

  # Processo interno: a aquisição já ocorreu; o marcador não basta.
  require_hash
  verify_install_lock \
    "$standard_root" "$standard_destination" "$standard_owner" "$standard_receipt"
fi

catalog=${RELEASE_STACK_CATALOG:-}
parent=${RELEASE_STACK_PARENT:-}
assigned_ids=${RELEASE_STACK_ASSIGNED_IDS:-}

if [ "$mode" = 'check' ]; then
  [ -z "$catalog" ] || usage_error 'RELEASE_STACK_CATALOG precisa ficar vazio em mode=check'
  [ -z "$parent" ] || usage_error 'RELEASE_STACK_PARENT só é aceito em mode=apply'
  [ -z "$assigned_ids" ] || usage_error 'RELEASE_STACK_ASSIGNED_IDS só é aceito em mode=apply'
else
  [ -n "$catalog" ] || usage_error 'RELEASE_STACK_CATALOG é obrigatório em mode=apply'
  [ -n "$parent" ] || usage_error 'RELEASE_STACK_PARENT é obrigatório em mode=apply'
  [ -n "$assigned_ids" ] || usage_error 'RELEASE_STACK_ASSIGNED_IDS é obrigatório em mode=apply'
  case "$catalog" in
    /*) ;;
    *) usage_error 'RELEASE_STACK_CATALOG precisa ser absoluto' ;;
  esac
  case "$parent" in
    /*) ;;
    *) usage_error 'RELEASE_STACK_PARENT precisa ser absoluto' ;;
  esac
  outside_workspace 'RELEASE_STACK_CATALOG' "$catalog"
  outside_workspace 'RELEASE_STACK_PARENT' "$parent"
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

if [ "$standard" -eq 0 ]; then
  [ -n "$lock" ] || usage_error 'RELEASE_LOCK é obrigatório'
fi
[ -n "$manifest" ] || usage_error 'RELEASE_MANIFEST é obrigatório'
[ -n "$version" ] || usage_error 'RELEASE_VERSION é obrigatório'
[ -n "$digest" ] || usage_error 'RELEASE_DIGEST é obrigatório'
[ -n "$bundle" ] || usage_error 'RELEASE_BUNDLE é obrigatório'
[ -n "$result" ] || usage_error 'RELEASE_RESULT é obrigatório'
[ -n "$compose_bin" ] || usage_error 'RELEASE_STACK_COMPOSE precisa ser o executável do Compose'

if [ "$standard" -eq 0 ]; then
  case "$lock" in
    /*) ;;
    *) usage_error 'RELEASE_LOCK precisa ser absoluto' ;;
  esac
fi
case "$bundle" in
  /*) ;;
  *) usage_error 'RELEASE_BUNDLE precisa ser absoluto' ;;
esac
case "$result" in
  /*) ;;
  *) usage_error 'RELEASE_RESULT precisa ser absoluto' ;;
esac

if [ "$standard" -eq 0 ]; then
  outside_workspace 'RELEASE_LOCK' "$lock"
  lock_dir=${lock%/*}
  [ -n "$lock_dir" ] || lock_dir=/
  if [ ! -d "$lock_dir" ]; then
    usage_error "diretório do lock não existe: $lock_dir"
  fi
fi

outside_workspace 'RELEASE_BUNDLE' "$bundle"
outside_workspace 'RELEASE_RESULT' "$result"

result_dir=${result%/*}
[ -n "$result_dir" ] || result_dir=/
if [ ! -d "$result_dir" ]; then
  usage_error "diretório do resultado não existe: $result_dir"
fi

if [ "$mode" = 'apply' ]; then
  private_parent "$parent"
  [ -L "$catalog" ] && usage_error 'RELEASE_STACK_CATALOG não pode ser symlink'
  if [ -e "$catalog" ] && [ ! -f "$catalog" ]; then
    usage_error 'RELEASE_STACK_CATALOG precisa ser arquivo regular'
  fi
  catalog_dir=${catalog%/*}
  [ -n "$catalog_dir" ] || catalog_dir=/
  if [ ! -d "$catalog_dir" ]; then
    usage_error "diretório do catálogo não existe: $catalog_dir"
  fi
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
if [ "$standard" -eq 0 ]; then
  flock_bin=$(command -v flock 2>/dev/null || true)
  [ -n "$flock_bin" ] || dependency_error 'flock não encontrado no PATH'
  lock_wrapper="$script_dir/stack-target-lock.sh"
  [ -f "$lock_wrapper" ] && [ -r "$lock_wrapper" ] \
    || dependency_error "wrapper de lock ausente ou ilegível: $lock_wrapper"
fi
python_bin=$(command -v python3 2>/dev/null || true)
[ -n "$python_bin" ] || dependency_error 'python3 não encontrado no PATH'
if [ "$mode" = 'check' ]; then
  mktemp_bin=$(command -v mktemp 2>/dev/null || true)
  [ -n "$mktemp_bin" ] || dependency_error 'mktemp não encontrado no PATH'
fi

[ -f "$helper" ] && [ -r "$helper" ] \
  || dependency_error "helper de check ausente ou ilegível: $helper"
[ -f "$bundle_helper" ] && [ -r "$bundle_helper" ] \
  || dependency_error "helper de bundle ausente ou ilegível: $bundle_helper"
[ -f "$collector" ] && [ -r "$collector" ] \
  || dependency_error "coletor de portas ausente ou ilegível: $collector"
[ -f "$preflight" ] && [ -r "$preflight" ] \
  || dependency_error "CLI de preflight ausente ou ilegível: $preflight"

if [ "$standard" -eq 0 ]; then
if [ "${_STACK_INSTALL_LOCK_HELD:-}" != '1' ]; then
  _STACK_INSTALL_LOCK_HELD=1
  export _STACK_INSTALL_LOCK_HELD
  exec "$lock_wrapper" "$lock" -- bash "$installer"
fi

# Modo interno: o marcador acima só é válido se o lock estiver realmente
# ocupado. Uma nova descrição de arquivo tenta adquirir o mesmo lock; se
# conseguir, ninguém o mantém e o instalador é recusado em vez de seguir sem
# lock.
if ! { exec {probe_fd}>>"$lock"; } 2>/dev/null; then
  lock_error "não foi possível abrir o arquivo de lock: $lock"
fi
if "$flock_bin" -n "$probe_fd"; then
  exec {probe_fd}>&-
  lock_error 'lock não adquirido; nada foi executado'
fi
exec {probe_fd}>&-
fi

tmpdir=
if [ "$mode" = 'check' ]; then
  tmpdir=$("$mktemp_bin" -d "${TMPDIR:-/tmp}/stack-install.XXXXXX") \
    || internal_error 'não foi possível criar diretório temporário'
  trap 'rm -rf -- "$tmpdir"' EXIT HUP INT TERM
fi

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
if [ "$mode" = 'apply' ]; then
  export RELEASE_STACK_PARENT="$parent"
  export RELEASE_STACK_ASSIGNED_IDS="$assigned_ids"
  export RELEASE_WORK_DIR="$parent"
else
  unset RELEASE_STACK_PARENT RELEASE_STACK_ASSIGNED_IDS
  export RELEASE_WORK_DIR="$tmpdir"
fi

set +e
"$node_bin" "$helper"
status=$?
set -e

case "$status" in
  0)
    if [ "$mode" = 'apply' ]; then
      printf '%s\n' \
        "stack-install: apply ok: mode=apply version=$version digest=$digest catalogo=$catalog resultado=$result"
    else
      printf '%s\n' \
        "stack-install: check ok: mode=check version=$version digest=$digest resultado=$result"
    fi
    exit 0
    ;;
  64) exit 64 ;;
  69) exit 69 ;;
  70) exit 70 ;;
  *)
    if [ "$mode" = 'apply' ]; then
      printf '%s\n' 'stack-install: apply recusado ou incompleto; catálogo não foi gravado' >&2
    else
      printf '%s\n' 'stack-install: check recusado; nada foi aplicado' >&2
    fi
    exit 1
    ;;
esac
