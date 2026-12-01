#!/usr/bin/env bash
# stack-pack-runtime.sh — monta um tar temporário e relocável da plataforma
# versionada já preparada no runner.
#
# Uso:
#   bash scripts/stack-pack-runtime.sh
#   bash scripts/stack-pack-runtime.sh --help
#
# Contrato (ambiente; sem argumentos):
#   RELEASE_PACK_SOURCE  raiz absoluta da plataforma já clonada/buildada.
#                        Padrão: a raiz deste repositório (../ do script).
#   RELEASE_PACK_NODE    executável do Node. Padrão: `node` do PATH.
#   RELEASE_PACK_PNPM    executável do pnpm; um arquivo .cjs/.js é executado
#                        pelo Node indicado. Padrão: `pnpm` do PATH.
#   TMPDIR               base dos temporários; relativo usa /tmp.
#
# O tar contém somente a superfície de runtime:
#   - dist/ gerado (incluindo dist/schemas, onde o runtime resolve os
#     JSON Schemas);
#   - scripts/ da plataforma;
#   - package.json e pnpm-lock.yaml;
#   - node_modules/ com dependências de produção instaladas por
#     `pnpm install --prod --frozen-lockfile --ignore-scripts`.
#
# Não embute o runtime Node, credenciais, arquivos de produto, fixtures,
# testes, fontes TypeScript, Git nem caminhos do checkout. node_modules/.bin,
# .modules.yaml e metadados de store são removidos depois da instalação para
# o tar não carregar caminhos absolutos e continuar relocável.
#
# Saída:
#   stdout  caminho absoluto do tar temporário (uma linha);
#   stderr  resumo com bytes, entradas e sha256.
# O chamador é dono do tar e deve removê-lo ao terminar.
#
# Códigos de saída:
#   0   tar criado e verificado
#   64  uso/configuração inválida
#   66  fonte ausente, ilegível ou com tipo/link recusado
#   69  dependência ausente (node, pnpm, tar, mktemp, cp, find, sha256sum)
#   70  falha interna, instalação ou verificação do tar
#
# Não usa SSH, Docker, Compose, host remoto, `source` ou `eval`; a única rede
# possível é a do gerenciador de pacotes para obter as dependências.

set -euo pipefail
umask 077

SCRIPT_NAME=stack-pack-runtime

usage_error() {
  printf '%s\n' "$SCRIPT_NAME: $1" >&2
  printf '%s\n' "uso: bash $0 (configure RELEASE_PACK_* no ambiente; sem argumentos)" >&2
  exit 64
}

input_error() {
  printf '%s\n' "$SCRIPT_NAME: $1" >&2
  exit 66
}

dependency_error() {
  printf '%s\n' "$SCRIPT_NAME: $1" >&2
  exit 69
}

fail() {
  local code=$1
  shift
  printf '%s\n' "$SCRIPT_NAME: $*" >&2
  exit "$code"
}

show_help() {
  sed -n '2,/^[^#]/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
}

has_control() {
  case "$1" in
    *$'\n'*|*$'\r'*|*$'\t'*) return 0 ;;
  esac
  return 1
}

require_regular() {
  local label=$1 path=$2
  [ ! -L "$path" ] || input_error "$label não pode ser symlink"
  [ -f "$path" ] || input_error "$label precisa ser arquivo regular"
  [ -r "$path" ] || input_error "$label precisa ser legível"
}

require_directory() {
  local label=$1 path=$2
  [ ! -L "$path" ] || input_error "$label não pode ser symlink"
  [ -d "$path" ] || input_error "$label precisa ser diretório"
  [ -r "$path" ] || input_error "$label precisa ser legível"
}

if [ "$#" -gt 0 ]; then
  if [ "$#" -eq 1 ] && { [ "$1" = '--help' ] || [ "$1" = '-h' ]; }; then
    show_help
    exit 0
  fi
  usage_error 'não aceita argumentos'
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)
repo_root=$(cd -- "$script_dir/.." >/dev/null 2>&1 && pwd)

source_root=${RELEASE_PACK_SOURCE:-$repo_root}
case "$source_root" in
  /*) ;;
  *) usage_error 'RELEASE_PACK_SOURCE precisa ser absoluto' ;;
esac
has_control "$source_root" && usage_error 'RELEASE_PACK_SOURCE contém caractere de controle'
require_directory 'RELEASE_PACK_SOURCE' "$source_root"
source_root=$(cd -- "$source_root" >/dev/null 2>&1 && pwd -P) \
  || input_error 'RELEASE_PACK_SOURCE não pôde ser resolvido'

local_base=${TMPDIR:-/tmp}
case "$local_base" in
  /*) ;;
  *) local_base=/tmp ;;
esac
has_control "$local_base" && usage_error 'TMPDIR contém caractere de controle'
[ -d "$local_base" ] || input_error 'TMPDIR precisa ser diretório existente'
[ -w "$local_base" ] || input_error 'TMPDIR precisa ser gravável'

node_bin=${RELEASE_PACK_NODE:-}
if [ -z "$node_bin" ]; then
  node_bin=$(command -v node 2>/dev/null || true)
fi
[ -n "$node_bin" ] || dependency_error 'node não encontrado; defina RELEASE_PACK_NODE'
[ -x "$node_bin" ] || dependency_error "node não é executável: $node_bin"

pnpm_bin=${RELEASE_PACK_PNPM:-}
if [ -z "$pnpm_bin" ]; then
  pnpm_bin=$(command -v pnpm 2>/dev/null || true)
fi
[ -n "$pnpm_bin" ] || dependency_error 'pnpm não encontrado; defina RELEASE_PACK_PNPM'

pnpm_cmd=()
case "$pnpm_bin" in
  *.cjs|*.js)
    [ -f "$pnpm_bin" ] && [ -r "$pnpm_bin" ] \
      || dependency_error "pnpm não é legível: $pnpm_bin"
    pnpm_cmd=("$node_bin" "$pnpm_bin")
    ;;
  *)
    [ -x "$pnpm_bin" ] || dependency_error "pnpm não é executável: $pnpm_bin"
    pnpm_cmd=("$pnpm_bin")
    ;;
esac

for dependency in tar mktemp cp find sha256sum grep sort wc; do
  command -v "$dependency" >/dev/null 2>&1 \
    || dependency_error "dependência ausente: $dependency"
done

# Fonte: somente o que o runtime consome. Symlinks nesses diretórios poderiam
# arrastar conteúdo externo para o tar e são recusados antes da cópia.
require_regular 'package.json' "$source_root/package.json"
require_regular 'pnpm-lock.yaml' "$source_root/pnpm-lock.yaml"
require_directory 'dist' "$source_root/dist"
require_directory 'scripts' "$source_root/scripts"

required_paths=(
  'dist/cli/release-platform.js'
  'dist/cli/stack-preflight.js'
  'dist/schemas/release.schema.json'
  'dist/schemas/fragment.schema.json'
  'dist/schemas/stack-product.schema.json'
  'scripts/stack-install.sh'
  'scripts/stack-install-check.mjs'
  'scripts/stack-runner-lock.sh'
  'scripts/stack-target-bundle.py'
  'scripts/stack-target-render.mjs'
  'scripts/stack-target-ports.sh'
)
for relative in "${required_paths[@]}"; do
  require_regular "$relative" "$source_root/$relative"
done

if [ -n "$(find "$source_root/dist" "$source_root/scripts" -type l -print -quit)" ]; then
  input_error 'dist/scripts contêm symlink; a superfície precisa ser regular'
fi

work_dir=$(mktemp -d "$local_base/stack-pack-runtime.XXXXXXXX") \
  || fail 70 'não foi possível criar diretório temporário'
work_dir=$(cd -- "$work_dir" >/dev/null 2>&1 && pwd -P) \
  || fail 70 'não foi possível resolver o diretório temporário'
stage="$work_dir/stage"
entries="$work_dir/entries.txt"
install_log="$work_dir/pnpm-install.log"
tar_path=
keep=0
cleanup() {
  [ "$keep" = 1 ] || { [ -z "$tar_path" ] || rm -f -- "$tar_path" 2>/dev/null || true; }
  rm -rf -- "$work_dir" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

mkdir -m 700 -- "$stage" || fail 70 'não foi possível criar staging privado'
cp -- "$source_root/package.json" "$stage/package.json" \
  || fail 66 'não foi possível copiar package.json'
cp -- "$source_root/pnpm-lock.yaml" "$stage/pnpm-lock.yaml" \
  || fail 66 'não foi possível copiar pnpm-lock.yaml'
cp -R -- "$source_root/dist" "$stage/dist" \
  || fail 66 'não foi possível copiar dist'
cp -R -- "$source_root/scripts" "$stage/scripts" \
  || fail 66 'não foi possível copiar scripts'
chmod -R u+rwX,go-rwx -- "$stage" 2>/dev/null || true

# Instalação exclusivamente de produção, lock congelado e sem scripts de
# package. O staging é privado; nada é instalado no checkout.
pnpm_status=0
(
  cd -- "$stage" || exit 70
  "${pnpm_cmd[@]}" install \
    --prod \
    --frozen-lockfile \
    --ignore-scripts \
    --reporter=append-only
) >"$install_log" 2>&1 || pnpm_status=$?
if [ "$pnpm_status" -ne 0 ]; then
  printf '%s\n' "$SCRIPT_NAME: pnpm install falhou (status=$pnpm_status)" >&2
  if [ -s "$install_log" ]; then
    tail -n 20 -- "$install_log" >&2 || true
  fi
  fail 70 'instalação das dependências de produção falhou'
fi

require_directory 'node_modules' "$stage/node_modules"
[ -n "$(find "$stage/node_modules" -mindepth 1 -maxdepth 1 -print -quit)" ] \
  || fail 70 'node_modules ficou vazio após a instalação'

# Remove metadados e shims que carregam caminhos absolutos do staging/store e
# não são necessários para executar `node dist/...`.
rm -rf -- \
  "$stage/node_modules/.bin" \
  "$stage/node_modules/.modules.yaml" \
  "$stage/node_modules/.pnpm-workspace-state-v1.json" \
  "$stage/.pnpm-store" 2>/dev/null || true

# Confere dependências diretas de produção e ausência das diretas de dev.
prod_list=$("$node_bin" -e '
  const fs = require("node:fs");
  const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  for (const name of Object.keys(pkg.dependencies || {})) console.log(name);
' "$stage/package.json") || fail 70 'não foi possível ler dependências de produção'
dev_list=$("$node_bin" -e '
  const fs = require("node:fs");
  const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  for (const name of Object.keys(pkg.devDependencies || {})) console.log(name);
' "$stage/package.json") || fail 70 'não foi possível ler dependências de dev'

while IFS= read -r name; do
  [ -n "$name" ] || continue
  [ -f "$stage/node_modules/$name/package.json" ] \
    || fail 70 "dependência de produção ausente no staging: $name"
done <<< "$prod_list"

while IFS= read -r name; do
  [ -n "$name" ] || continue
  [ ! -e "$stage/node_modules/$name" ] \
    || fail 70 "dependência de dev presente no staging: $name"
done <<< "$dev_list"

# Symlinks do layout isolado do pnpm precisam ser relativos e resolver dentro
# do staging; qualquer escape invalida o pacote.
while IFS= read -r -d '' link; do
  target=$(readlink -- "$link" 2>/dev/null) || fail 70 "symlink ilegível: $link"
  case "$target" in
    /*) fail 70 "symlink absoluto no staging: ${link#"$stage"/}" ;;
  esac
  resolved=$(readlink -f -- "$link" 2>/dev/null || true)
  case "$resolved" in
    "$stage"/*) ;;
    *) fail 70 "symlink escapa do staging: ${link#"$stage"/}" ;;
  esac
done < <(find "$stage" -type l -print0)

# Nenhum caminho do checkout/staging pode aparecer em arquivo de texto.
for needle in "$source_root" "$stage"; do
  if grep -rIlF -- "$needle" "$stage" >/dev/null 2>&1; then
    fail 70 'caminho local encontrado no conteúdo do staging'
  fi
done

tar_path=$(mktemp "$local_base/stack-pack-runtime.XXXXXXXX.tar") \
  || fail 70 'não foi possível criar arquivo tar temporário'
chmod 600 -- "$tar_path" 2>/dev/null || true

if ! LC_ALL=C tar \
    --sort=name \
    --mtime='@0' \
    --owner=0 \
    --group=0 \
    --numeric-owner \
    --hard-dereference \
    -C "$stage" \
    -cf "$tar_path" \
    dist node_modules package.json pnpm-lock.yaml scripts; then
  fail 70 'falha ao montar o tar'
fi

if ! LC_ALL=C tar -tf "$tar_path" > "$entries"; then
  fail 70 'falha ao listar o tar'
fi
[ -s "$entries" ] || fail 70 'tar sem entradas'

if grep -Eq '^/|(^|/)\.\.(/|$)' "$entries"; then
  fail 70 'tar contém caminho absoluto ou fora da raiz'
fi

top_level=$(sed 's#/.*##' "$entries" | sort -u)
expected_top_level=$(printf '%s\n' dist node_modules package.json pnpm-lock.yaml scripts)
[ "$top_level" = "$expected_top_level" ] \
  || fail 70 'tar contém topo inesperado ou fora do contrato'

if grep -Eq '(^|/)\.git(/|$)|(^|/)\.env($|\.)|(^|/)\.npmrc$|(^|/)node_modules/\.bin(/|$)|(^|/)node_modules/\.modules\.yaml$|(^|/)\.pnpm-store(/|$)|(^|/)(node|nodejs)$' "$entries"; then
  fail 70 'tar contém entrada proibida (git, credencial, runtime ou metadado)'
fi

for relative in "${required_paths[@]}"; do
  grep -Fxq -- "$relative" "$entries" \
    || fail 70 "arquivo obrigatório ausente no tar: $relative"
done

entry_count=$(wc -l < "$entries")
bytes=$(wc -c < "$tar_path")
sha256=$(sha256sum -- "$tar_path" | awk '{print $1}')
[ "${#sha256}" -eq 64 ] || fail 70 'sha256 do tar inválido'

keep=1
printf '%s\n' "$tar_path"
printf '%s\n' \
  "$SCRIPT_NAME: ok: bytes=$bytes entradas=$entry_count sha256=$sha256" >&2
