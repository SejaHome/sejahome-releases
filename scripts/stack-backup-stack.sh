#!/usr/bin/env bash
# stack-backup-stack.sh — backup local antes de parar/alterar stacks Compose.
#
# Executa NO DESTINO, como o usuário que possui o staging e o diretório de
# backup. Não é chamado pelo instalador nem pelo workflow; o chamador injeta
# todos os caminhos e o executável do Compose.
#
# Contrato:
#   stack-backup-stack.sh \
#     --staging-root <diretório-absoluto> \
#     --catalog <arquivo-absoluto> \
#     --backup-dir <diretório-absoluto> \
#     [--compose <executável>] \
#     --stack <projeto-compose> <diretório-volumes-absoluto> \
#     [--stack ...]
#
#   --staging-root  Raiz de staging privada já validada pelo chamador: caminho
#                   absoluto, existente, diretório, não symlink, do usuário
#                   atual e sem acesso de grupo/outros. É o diretório de
#                   trabalho da parada Compose e define a árvore do bundle:
#                   catálogo, volumes e diretório de backup não podem
#                   sobrepor essa raiz.
#   --catalog       Caminho absoluto do catálogo local. Pode não existir: nesse
#                   caso o backup registra a ausência e não inventa conteúdo.
#                   Se existir, precisa ser arquivo regular legível, não
#                   symlink.
#   --backup-dir    Diretório absoluto, existente, privado e gravável, sob
#                   /usr/share/sejahome/tmp/ia. O chamador informa a subpasta
#                   DATA/SESSAO; o script não deriva nem embute data, sessão ou
#                   outro ID. Arquivos de backup existentes nunca são
#                   sobrescritos.
#   --compose       Executável do Compose, nome no PATH ou caminho absoluto.
#                   Padrão: docker. A parada é sempre `-p <projeto> stop`, com
#                   cwd no staging e sem ler arquivo Compose do manifesto.
#   --stack         Par explícito projeto/diretório. O projeto segue
#                   ^[a-z0-9][a-z0-9_-]*$ e é único. O diretório é absoluto e
#                   representa o config/volumes declarado daquele stack; se
#                   não existir, o backup registra a ausência. Se existir,
#                   precisa ser diretório legível e pesquisável, não symlink.
#
# Ordem por alvo, na ordem dos pares:
#   1. executa `<compose> -p <projeto> stop` no staging;
#   2. se a parada falhar, encerra imediatamente (código 71), sem criar tar
#      para esse alvo e sem seguir para os próximos;
#   3. cria um tar por alvo com os caminhos existentes: catálogo e
#      config/volumes do stack. Caminhos ausentes ficam fora do tar e são
#      registrados como `present: false` no manifesto;
#   4. grava `<projeto>.tar`, `<projeto>.tar.sha256` e
#      `<projeto>.backup.json` de forma atômica por rename.
#
# O tar usa caminhos relativos à raiz (`tar --directory /`), formato POSIX e
# dono numérico, preservando conteúdo, dono e permissões (inclusive links
# simbólicos internos como links, sem segui-los). Restauração documentada:
#   tar --extract --file <projeto>.tar --directory / \
#       --same-owner --numeric-owner --preserve-permissions
#
# Garantias:
#   - stdout e stderr nunca recebem conteúdo de arquivo, saída do Compose ou
#     segredo. A saída do Compose é descartada; o tar não é verbose.
#   - Falha de parada, tar, hash, manifesto ou rename encerra sem follow-up:
#     não há rollback, segundo comando Compose nem continuação para o alvo
#     seguinte. Temporários e arquivos parciais do alvo atual são removidos.
#   - Não sobrescreve backup anterior. Um arquivo final só aparece depois de
#     tar e sha256 concluídos; se nada existir, não cria tar vazio.
#   - O sha256 fica em sidecar no formato `sha256sum -c` e também no
#     manifesto, sempre sobre os bytes do arquivo final.
#
# Códigos de saída próprios:
#   0   todos os alvos pararam e tiveram manifesto/tar concluídos
#   64  uso inválido: argumento, caminho relativo, projeto, sobreposição ou
#       diretório não privado
#   66  entrada obrigatória ausente/ilegível (staging, backup, base)
#   69  dependência ausente (tar, sha256sum, realpath, stat, id, mktemp,
#       chmod ou Compose)
#   70  falha interna de normalização/hash
#   71  parada Compose falhou; nada foi criado para o alvo que falhou
#   72  backup recusado: destino já existe, tar/sha256/manifesto/rename falhou
#   73  fonte inválida: symlink, tipo inesperado ou sem leitura
#
# Não usa rede, Docker de produto, SSH, host remoto, `source` ou `eval`.

set -euo pipefail
umask 077

BACKUP_BASE='/usr/share/sejahome/tmp/ia'

usage_error() {
  printf '%s\n' "stack-backup-stack: $1" >&2
  printf '%s\n' \
    "uso: $0 --staging-root <dir> --catalog <arquivo> --backup-dir <dir> [--compose <cmd>] --stack <projeto> <volumes> [--stack ...]" >&2
  exit 64
}

input_error() {
  printf '%s\n' "stack-backup-stack: $1" >&2
  exit 66
}

dependency_error() {
  printf '%s\n' "stack-backup-stack: $1" >&2
  exit 69
}

internal_error() {
  printf '%s\n' "stack-backup-stack: $1" >&2
  exit 70
}

stop_error() {
  printf '%s\n' "stack-backup-stack: $1" >&2
  exit 71
}

backup_error() {
  printf '%s\n' "stack-backup-stack: $1" >&2
  exit 72
}

source_error() {
  printf '%s\n' "stack-backup-stack: $1" >&2
  exit 73
}

show_help() {
  sed -n '2,/^[^#]/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
}

absolute_path() {
  case "$1" in
    /*) return 0 ;;
    *) return 1 ;;
  esac
}

safe_path_chars() {
  case "$1" in
    *[[:cntrl:]]*|*'"'*|*\\*) return 1 ;;
    *) return 0 ;;
  esac
}

path_within() {
  local child=$1
  local parent=$2
  if [ "$child" = "$parent" ]; then
    return 0
  fi
  if [ "$parent" = '/' ]; then
    case "$child" in
      /*) return 0 ;;
      *) return 1 ;;
    esac
  fi
  case "$child" in
    "$parent"/*) return 0 ;;
    *) return 1 ;;
  esac
}

paths_overlap() {
  path_within "$1" "$2" || path_within "$2" "$1"
}

canonical_path() {
  realpath -m -- "$1" 2>/dev/null \
    || internal_error "não foi possível normalizar o caminho: $1"
}

require_private_dir() {
  local label=$1
  local path=$2
  [ -n "$path" ] || usage_error "$label é obrigatório"
  absolute_path "$path" || usage_error "$label precisa ser absoluto"
  safe_path_chars "$path" || usage_error "$label contém caractere não suportado"
  [ ! -L "$path" ] || usage_error "$label não pode ser symlink"
  [ -d "$path" ] || input_error "$label não é um diretório: $path"
  [ -r "$path" ] && [ -x "$path" ] \
    || input_error "$label não é legível/pesquisável: $path"

  local info perm owner
  info=$(stat -c '%a %u' -- "$path" 2>/dev/null) \
    || input_error "$label não pôde ser inspecionado: $path"
  perm=${info%% *}
  owner=${info##* }
  [ "$owner" = "$(id -u)" ] \
    || usage_error "$label precisa pertencer ao usuário atual"
  [ $(( 8#$perm & 8#077 )) -eq 0 ] \
    || usage_error "$label precisa ser privado (sem acesso de grupo/outros)"
}

write_manifest() {
  local project=$1
  local archive_json=$2
  local sha_json=$3
  local catalog_present=$4
  local catalog_path=$5
  local catalog_member=$6
  local volumes_present=$7
  local volumes_path=$8
  local volumes_member=$9

  local catalog_flag volumes_flag catalog_entry volumes_entry
  if [ "$catalog_present" -eq 1 ]; then
    catalog_flag=true
    catalog_entry="\"$catalog_member\""
  else
    catalog_flag=false
    catalog_entry=null
  fi
  if [ "$volumes_present" -eq 1 ]; then
    volumes_flag=true
    volumes_entry="\"$volumes_member\""
  else
    volumes_flag=false
    volumes_entry=null
  fi

  printf '{
  "schema": 1,
  "project": "%s",
  "archive": %s,
  "sha256": %s,
  "sources": {
    "catalog": {"path": "%s", "present": %s, "archivePath": %s},
    "volumes": {"path": "%s", "present": %s, "archivePath": %s}
  }
}
' \
    "$project" "$archive_json" "$sha_json" \
    "$catalog_path" "$catalog_flag" "$catalog_entry" \
    "$volumes_path" "$volumes_flag" "$volumes_entry"
}

staging_root=
catalog=
backup_dir=
compose_bin=docker
projects=()
volumes_args=()
seen_projects=' '

while [ "$#" -gt 0 ]; do
  case "$1" in
    --staging-root)
      [ "$#" -ge 2 ] || usage_error 'valor ausente para --staging-root'
      staging_root=$2
      shift 2
      ;;
    --catalog)
      [ "$#" -ge 2 ] || usage_error 'valor ausente para --catalog'
      catalog=$2
      shift 2
      ;;
    --backup-dir)
      [ "$#" -ge 2 ] || usage_error 'valor ausente para --backup-dir'
      backup_dir=$2
      shift 2
      ;;
    --compose)
      [ "$#" -ge 2 ] || usage_error 'valor ausente para --compose'
      compose_bin=$2
      shift 2
      ;;
    --stack)
      [ "$#" -ge 3 ] || usage_error '--stack exige <projeto> <diretório-volumes>'
      project=$2
      volumes=$3
      case "$project" in
        ''|*[!a-z0-9_-]*|[!a-z0-9]*)
          usage_error "projeto Compose inválido: $project"
          ;;
      esac
      [ "${#project}" -le 128 ] \
        || usage_error "projeto Compose excede 128 caracteres: $project"
      case "$seen_projects" in
        *" $project "*) usage_error "projeto Compose repetido: $project" ;;
      esac
      seen_projects="$seen_projects$project "
      projects+=("$project")
      volumes_args+=("$volumes")
      shift 3
      ;;
    --help|-h)
      show_help
      exit 0
      ;;
    *)
      usage_error "argumento desconhecido: $1"
      ;;
  esac
done

[ -n "$staging_root" ] || usage_error '--staging-root é obrigatório'
[ -n "$catalog" ] || usage_error '--catalog é obrigatório'
[ -n "$backup_dir" ] || usage_error '--backup-dir é obrigatório'
[ -n "$compose_bin" ] || usage_error '--compose precisa ser o executável do Compose'
[ "${#projects[@]}" -gt 0 ] \
  || usage_error 'ao menos um --stack <projeto> <diretório-volumes> é obrigatório'

for dependency in tar sha256sum realpath stat id mktemp chmod; do
  command -v "$dependency" >/dev/null 2>&1 \
    || dependency_error "$dependency não encontrado no PATH"
done

compose_abs=$(command -v -- "$compose_bin" 2>/dev/null || true)
[ -n "$compose_abs" ] \
  || dependency_error "Compose não encontrado: $compose_bin"
case "$compose_abs" in
  /*)
    [ -f "$compose_abs" ] && [ -x "$compose_abs" ] \
      || dependency_error "Compose não é executável regular: $compose_abs"
    ;;
esac

# `docker` é o binário do Docker com o subcomando Compose; os demais
# executáveis (docker-compose ou wrapper) recebem as opções diretamente.
compose_argv=("$compose_abs")
case "${compose_abs##*/}" in
  docker) compose_argv+=(compose) ;;
esac

[ -d "$BACKUP_BASE" ] \
  || dependency_error "base de backup ausente: $BACKUP_BASE"
base_real=$(realpath -e -- "$BACKUP_BASE" 2>/dev/null) \
  || dependency_error "base de backup não pôde ser resolvida: $BACKUP_BASE"

require_private_dir 'root de staging' "$staging_root"
require_private_dir 'diretório de backup' "$backup_dir"
[ -w "$backup_dir" ] \
  || input_error "diretório de backup não é gravável: $backup_dir"

staging_real=$(canonical_path "$staging_root")
backup_real=$(canonical_path "$backup_dir")

path_within "$backup_real" "$base_real" \
  || usage_error "diretório de backup precisa ficar sob $BACKUP_BASE"
[ "$backup_real" != "$base_real" ] \
  || usage_error "diretório de backup precisa ser uma subpasta de $BACKUP_BASE"
paths_overlap "$staging_real" "$backup_real" \
  && usage_error 'staging e diretório de backup não podem se sobrepor'

absolute_path "$catalog" \
  || usage_error '--catalog precisa ser absoluto'
safe_path_chars "$catalog" \
  || usage_error '--catalog contém caractere não suportado'

catalog_present=0
if [ -L "$catalog" ]; then
  source_error "catálogo não pode ser symlink: $catalog"
elif [ -e "$catalog" ]; then
  [ -f "$catalog" ] \
    || source_error "catálogo não é arquivo regular: $catalog"
  [ -r "$catalog" ] \
    || source_error "catálogo não é legível: $catalog"
  catalog_present=1
fi
catalog_real=$(canonical_path "$catalog")
paths_overlap "$staging_real" "$catalog_real" \
  && usage_error 'catálogo não pode ficar dentro do staging'
paths_overlap "$backup_real" "$catalog_real" \
  && usage_error 'catálogo e diretório de backup não podem se sobrepor'

volumes_real=()
volumes_present=()
for index in "${!projects[@]}"; do
  volumes=${volumes_args[$index]}
  [ -n "$volumes" ] \
    || usage_error "diretório de volumes ausente para o projeto '${projects[$index]}'"
  absolute_path "$volumes" \
    || usage_error "diretório de volumes precisa ser absoluto: $volumes"
  safe_path_chars "$volumes" \
    || usage_error "diretório de volumes contém caractere não suportado: $volumes"

  present=0
  if [ -L "$volumes" ]; then
    source_error "diretório de volumes não pode ser symlink: $volumes"
  elif [ -e "$volumes" ]; then
    [ -d "$volumes" ] \
      || source_error "diretório de volumes não é diretório: $volumes"
    [ -r "$volumes" ] && [ -x "$volumes" ] \
      || source_error "diretório de volumes não é legível/pesquisável: $volumes"
    present=1
  fi

  volumes_real_path=$(canonical_path "$volumes")
  [ "$volumes_real_path" != '/' ] \
    || usage_error 'diretório de volumes não pode ser a raiz do sistema'
  paths_overlap "$staging_real" "$volumes_real_path" \
    && usage_error "diretório de volumes não pode sobrepor o staging: $volumes"
  paths_overlap "$backup_real" "$volumes_real_path" \
    && usage_error "diretório de volumes e backup não podem se sobrepor: $volumes"

  volumes_real+=("$volumes_real_path")
  volumes_present+=("$present")
done

for project in "${projects[@]}"; do
  for final_path in \
    "$backup_real/$project.tar" \
    "$backup_real/$project.tar.sha256" \
    "$backup_real/$project.backup.json"; do
    if [ -e "$final_path" ] || [ -L "$final_path" ]; then
      backup_error "backup já existe para o projeto '$project': $final_path"
    fi
  done
done

archive_tmp=
sidecar_tmp=
manifest_tmp=
archive_path=
sidecar_path=
manifest_path=
published=0

cleanup() {
  if [ -n "$archive_tmp" ]; then
    rm -f -- "$archive_tmp" 2>/dev/null || true
  fi
  if [ -n "$sidecar_tmp" ]; then
    rm -f -- "$sidecar_tmp" 2>/dev/null || true
  fi
  if [ -n "$manifest_tmp" ]; then
    rm -f -- "$manifest_tmp" 2>/dev/null || true
  fi
  if [ "$published" -ne 1 ]; then
    if [ -n "$archive_path" ]; then
      rm -f -- "$archive_path" 2>/dev/null || true
    fi
    if [ -n "$sidecar_path" ]; then
      rm -f -- "$sidecar_path" 2>/dev/null || true
    fi
    if [ -n "$manifest_path" ]; then
      rm -f -- "$manifest_path" 2>/dev/null || true
    fi
  fi
}
trap cleanup EXIT HUP INT TERM

for index in "${!projects[@]}"; do
  project=${projects[$index]}
  volumes_real_path=${volumes_real[$index]}
  volumes_flag=${volumes_present[$index]}

  archive_tmp=
  sidecar_tmp=
  manifest_tmp=
  archive_path="$backup_real/$project.tar"
  sidecar_path="$backup_real/$project.tar.sha256"
  manifest_path="$backup_real/$project.backup.json"
  published=0

  if ( cd -- "$staging_real" && exec "${compose_argv[@]}" -p "$project" stop ) \
      >/dev/null 2>&1; then
    :
  else
    status=$?
    stop_error "parada Compose falhou para o projeto '$project' (código $status); nenhum backup foi criado para este alvo"
  fi

  catalog_member=
  volumes_member=
  if [ "$catalog_present" -eq 1 ]; then
    catalog_member=${catalog_real#/}
    [ -n "$catalog_member" ] \
      || internal_error "caminho de catálogo inválido para o tar"
  fi
  if [ "$volumes_flag" -eq 1 ]; then
    volumes_member=${volumes_real_path#/}
    [ -n "$volumes_member" ] \
      || internal_error "caminho de volumes inválido para o tar"
  fi

  have_archive=0
  [ "$catalog_present" -eq 1 ] && have_archive=1
  [ "$volumes_flag" -eq 1 ] && have_archive=1

  archive_json=null
  sha_json=null
  archive_out=-
  hash_out=-

  if [ "$have_archive" -eq 1 ]; then
    archive_tmp=$(mktemp "$backup_real/.$project.tar.XXXXXX") \
      || backup_error "não foi possível criar temporário do tar para '$project'"

    tar_args=(
      --create
      --file "$archive_tmp"
      --format=posix
      --numeric-owner
      --sparse
      --directory /
    )
    if [ "$volumes_flag" -eq 1 ]; then
      tar_args+=("$volumes_member")
    fi
    if [ "$catalog_present" -eq 1 ]; then
      if ! { [ "$volumes_flag" -eq 1 ] \
          && path_within "$catalog_real" "$volumes_real_path"; }; then
        tar_args+=("$catalog_member")
      fi
    fi

    if ! tar "${tar_args[@]}" >/dev/null 2>&1; then
      backup_error "falha ao criar o tar do projeto '$project'"
    fi

    chmod 600 -- "$archive_tmp" \
      || backup_error "não foi possível proteger o tar do projeto '$project'"

    hash_line=$(sha256sum -- "$archive_tmp" 2>/dev/null) \
      || internal_error "não foi possível calcular o sha256 do projeto '$project'"
    hash=${hash_line%% *}
    case "$hash" in
      ''|*[!0-9a-f]*) internal_error "sha256 inválido para o projeto '$project'" ;;
    esac
    [ "${#hash}" -eq 64 ] \
      || internal_error "sha256 incompleto para o projeto '$project'"

    sidecar_tmp=$(mktemp "$backup_real/.$project.tar.sha256.XXXXXX") \
      || backup_error "não foi possível criar temporário do sha256 para '$project'"
    if ! printf '%s  %s\n' "$hash" "$project.tar" > "$sidecar_tmp"; then
      backup_error "não foi possível gravar o sha256 do projeto '$project'"
    fi

    archive_json="\"$project.tar\""
    sha_json="\"$hash\""
    archive_out="$project.tar"
    hash_out=$hash
  fi

  manifest_tmp=$(mktemp "$backup_real/.$project.backup.XXXXXX") \
    || backup_error "não foi possível criar temporário do manifesto para '$project'"
  if ! write_manifest \
      "$project" "$archive_json" "$sha_json" \
      "$catalog_present" "$catalog_real" "$catalog_member" \
      "$volumes_flag" "$volumes_real_path" "$volumes_member" \
      > "$manifest_tmp"; then
    backup_error "não foi possível gravar o manifesto do projeto '$project'"
  fi
  chmod 600 -- "$manifest_tmp" \
    || backup_error "não foi possível proteger o manifesto do projeto '$project'"

  if [ "$have_archive" -eq 1 ]; then
    mv -- "$archive_tmp" "$archive_path" \
      || backup_error "não foi possível publicar o tar do projeto '$project'"
    archive_tmp=
    mv -- "$sidecar_tmp" "$sidecar_path" \
      || backup_error "não foi possível publicar o sha256 do projeto '$project'"
    sidecar_tmp=
  fi
  mv -- "$manifest_tmp" "$manifest_path" \
    || backup_error "não foi possível publicar o manifesto do projeto '$project'"
  manifest_tmp=
  published=1

  if [ "$catalog_present" -eq 1 ]; then
    catalog_word=presente
  else
    catalog_word=ausente
  fi
  if [ "$volumes_flag" -eq 1 ]; then
    volumes_word=presente
  else
    volumes_word=ausente
  fi
  printf '%s\n' \
    "stack-backup-stack: projeto=$project catalogo=$catalog_word volumes=$volumes_word archive=$archive_out sha256=$hash_out"
done

exit 0
