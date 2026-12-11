#!/usr/bin/env bash
# sync-dev-reference.sh — sincroniza a referência DEV com a última publicação oficial.
#
# Uso:
#   sync-dev-reference.sh --repo <checkout-absoluto> [--config <dir>] [--strict]
#
# Adquire o lock persistente do destino (`<config>/.publish.lock`, o mesmo do
# publish-dev), executa `cli/sync-dev-reference.ts` em modo somente metadado e
# devolve o lock ao sair. A referência DEV (`devReference` do version.json) é a
# última publicação oficial do histórico central; versão local CalVer `+dev`,
# commit e artefatos instalados não mudam. Nada é construído, reiniciado ou
# publicado.
#
# Não bloqueante por padrão: lock ocupado, credencial ausente, falha de rede ou
# qualquer erro do CLI viram aviso e saída 0 — a publicação já registrada nunca
# é invalidada. `--strict` propaga a falha. Serve também como recuperação
# posterior: reexecutar quando a rede/lock estiver disponível.
#
# O lock é aberto aqui, portanto o chamador (publish-dev) precisa liberar o
# próprio descritor antes de chamar este script: `flock` não é reentrante entre
# aberturas distintas do mesmo arquivo, ainda que no mesmo processo.
#
# Credencial: SEJAHOME_RELEASES_CREDENTIAL (JSON MinIO), herdada do ambiente;
# nunca é argumento nem log.
set -uo pipefail

platform_dir=$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cli=$platform_dir/cli/sync-dev-reference.ts
data_root=${SEJAHOME_DATA_ROOT:-/usr/share/sejahome/data}

log() { printf 'sync-dev-reference: %s\n' "$*" >&2; }
warn() { printf 'sync-dev-reference: aviso: %s\n' "$*" >&2; }
die() { printf 'sync-dev-reference: erro: %s\n' "$*" >&2; exit 2; }

usage() {
  cat <<'TXT'
uso: sync-dev-reference.sh --repo <checkout-absoluto> [--config <dir>] [--strict]

  --repo    Checkout do produto; a identidade vem de AGENTS.md.
  --config  Diretório config do destino; padrão: <data-root>/<produto>/config.
  --strict  Propaga falha; sem ele, indisponibilidade é aviso e saída 0.
  --help    Mostra esta ajuda.
TXT
}

repo=''
config=''
strict=0
while (( $# )); do
  case $1 in
    --repo) (( $# >= 2 )) || die '--repo exige valor'; repo=$2; shift 2 ;;
    --config) (( $# >= 2 )) || die '--config exige valor'; config=$2; shift 2 ;;
    --strict) strict=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "argumento desconhecido: $1" ;;
  esac
done

[[ -n $repo ]] || die '--repo é obrigatório'
[[ $repo == /* ]] || die "--repo precisa ser caminho absoluto: $repo"
[[ -d $repo ]] || die "checkout ausente: $repo"
repo=$(cd -P -- "$repo" && pwd)
[[ -f $repo/AGENTS.md ]] || die "AGENTS.md ausente: $repo/AGENTS.md"
[[ -f $cli ]] || die "CLI ausente: $cli"

if [[ -z $config ]]; then
  product=$(awk -F: '
    /^[[:space:]]*-[[:space:]]*Reposit/ {
      value = $2
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", value)
      print value
      exit
    }' "$repo/AGENTS.md")
  [[ $product =~ ^[a-z0-9][a-z0-9._-]{0,79}$ ]] \
    || die "produto inválido em AGENTS.md: ${product:-vazio}"
  config=$data_root/$product/config
fi
[[ $config == /* ]] || config=$PWD/$config
config=$(realpath -m -- "$config") || die "config inválido: $config"
[[ ! -L $config ]] || die "symlink não permitido: $config"
[[ ! -L $config/.publish.lock ]] || die "symlink não permitido: $config/.publish.lock"

# Indisponibilidade não invalida a publicação: avisa e retorna 0, salvo --strict.
unavailable() {
  warn "$1; referência DEV pendente"
  (( strict == 1 )) && exit 1
  exit 0
}

[[ -d $config ]] || unavailable "config ausente: $config"
command -v flock >/dev/null || unavailable 'flock ausente no PATH'
command -v pnpm >/dev/null || unavailable 'pnpm ausente no PATH'

# Mesmo lock do publish-dev: exclusão mútua do destino. A conexão fica aberta
# até o fim do script, cobrindo a releitura do histórico dentro do CLI.
exec 9>>"$config/.publish.lock" || unavailable "não foi possível abrir o lock: $config/.publish.lock"
if ! flock -n 9; then
  unavailable 'lock do destino ocupado'
fi

# Limite de tempo evita segurar a publicação esperando rede. `timeout` é
# opcional: sem ele, o CLI roda direto (o transporte já falha por conta própria).
runner=()
command -v timeout >/dev/null && runner=(timeout 60)

status=0
"${runner[@]}" pnpm --dir "$platform_dir" exec tsx "$cli" --repo "$repo" --config "$config" \
  || status=$?

if (( status != 0 )); then
  warn "sincronização não concluída (código $status); referência DEV pendente"
  (( strict == 1 )) && exit "$status"
  exit 0
fi

log "referência DEV sincronizada: $config/version.json"
exit 0
