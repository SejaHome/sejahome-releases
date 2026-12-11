#!/usr/bin/env bash
# receive-official-reference.sh — aplica uma referência oficial recebida no DEV.
#
# Uso:
#   receive-official-reference.sh --product <produto> --config <dir-abs> \
#     --public-identity <rel>/version.json < payload.json
#
# O payload oficial é repassado intacto de stdin ao CLI; este script nunca o lê
# nem o registra. Adquire o lock persistente do destino
# (`<config>/.publish.lock`, o mesmo do publish-dev/sync-dev-reference) e chama
# `cli/receive-official-reference.ts` já sob exclusão mútua. Não abre serviço,
# não usa credencial/MinIO, não lê checkout Git e não altera a identidade DEV.
#
# Layout exigido: `<config>` real (sem symlink em nenhum componente), com
# `version.json` regular e o diretório `volumes/` irmão (raiz da projeção
# pública). Ausência de layout ou argumento não normalizado falha como uso (2)
# sem tocar o destino. Lock ocupado falha como indisponibilidade (1).
#
# Propaga exatamente o código do CLI: 0 aplicado/inalterado; 1 recusa de
# política ou falha do helper; 2 uso/payload inválido.
set -uo pipefail

platform_dir=$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cli=$platform_dir/cli/receive-official-reference.ts

log() { printf 'receive-official-reference: %s\n' "$*" >&2; }
die() { printf 'receive-official-reference: erro: %s\n' "$*" >&2; exit 2; }

usage() {
  cat <<'TXT'
uso: receive-official-reference.sh --product <produto> --config <dir-abs> \
       --public-identity <rel>/version.json < payload.json

  --product           Produto esperado; precisa coincidir com o payload.
  --config            Diretório config absoluto e normalizado do destino.
  --public-identity   Identidade relativa terminando em /version.json.
  --help              Mostra esta ajuda.

O payload (JSON único, limitado pelo CLI) vem de stdin e é repassado intacto.
O lock do destino (<config>/.publish.lock) é mantido por este wrapper.
TXT
}

product=''
config=''
public_identity=''
while (( $# )); do
  case $1 in
    --product) (( $# >= 2 )) || die '--product exige valor'; product=$2; shift 2 ;;
    --config) (( $# >= 2 )) || die '--config exige valor'; config=$2; shift 2 ;;
    --public-identity) (( $# >= 2 )) || die '--public-identity exige valor'; public_identity=$2; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "argumento desconhecido: $1" ;;
  esac
done

# --- Argumentos: mesmas regras do CLI (uso = 2) ------------------------------
[[ $product =~ ^[a-z0-9][a-z0-9._-]{0,79}$ ]] \
  || die "produto inválido: ${product:-vazio}"

[[ -n $config ]] || die '--config é obrigatório'
[[ $config == /* ]] || die "--config precisa ser caminho absoluto: $config"
command -v realpath >/dev/null || die 'realpath ausente no PATH'
[[ $(realpath -m -- "$config") == "$config" ]] \
  || die "--config precisa estar normalizado: $config"

[[ -n $public_identity ]] || die '--public-identity é obrigatório'
[[ $public_identity =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*/version\.json$ ]] \
  || die "--public-identity inválida: $public_identity"
IFS=/ read -ra identity_segments <<< "$public_identity"
for segment in "${identity_segments[@]}"; do
  [[ $segment != '.' && $segment != '..' ]] \
    || die "--public-identity com segmento relativo: $public_identity"
done
unset identity_segments segment

# --- Layout: recusa execução sem destino válido (uso = 2) --------------------
[[ -f $cli ]] || die "CLI ausente: $cli"
command -v flock >/dev/null || die 'flock ausente no PATH'
command -v pnpm >/dev/null || die 'pnpm ausente no PATH'

[[ -d $config ]] || die "layout ausente: config não é diretório: $config"
[[ ! -L $config ]] || die "symlink não permitido: $config"
config_real=$(realpath -- "$config" 2>/dev/null) \
  || die "config inacessível: $config"
[[ $config_real == "$config" ]] \
  || die "symlink no caminho do config: $config"

version_file=$config/version.json
[[ -f $version_file && ! -L $version_file ]] \
  || die "layout ausente: version.json regular: $version_file"

volumes_dir=$(dirname -- "$config")/volumes
[[ -d $volumes_dir ]] || die "layout ausente: diretório volumes: $volumes_dir"
[[ ! -L $volumes_dir ]] || die "symlink não permitido: $volumes_dir"
volumes_real=$(realpath -- "$volumes_dir" 2>/dev/null) \
  || die "volumes inacessível: $volumes_dir"
[[ $volumes_real == "$volumes_dir" ]] \
  || die "symlink no caminho de volumes: $volumes_dir"

lock_file=$config/.publish.lock
[[ ! -L $lock_file ]] || die "symlink não permitido: $lock_file"

# --- Lock do destino: mesmo flock do publish-dev -----------------------------
# A conexão fica aberta até o fim do script; o payload em stdin não é tocado.
exec 9>>"$lock_file" || die "não foi possível abrir o lock: $lock_file"
if ! flock -n 9; then
  log 'lock do destino ocupado; referência oficial não aplicada'
  exit 1
fi

# --- CLI sob o lock; stdin repassado intacto; código propagado ---------------
pnpm --dir "$platform_dir" exec tsx "$cli" \
  --product "$product" \
  --config "$config" \
  --public-identity "$public_identity"
status=$?
exit "$status"
