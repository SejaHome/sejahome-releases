#!/usr/bin/env bash
# publish-dev.sh — publicação local do conteúdo em staging de um produto.
#
# Uso: publish-dev.sh <checkout-absoluto>
#
# Adapta o procedimento de deploy do Docs Public sem reescrever o motor:
# valida o conteúdo em staging privado, detecta divergência local nos arquivos
# gerenciados, publica no layout operacional de volumes do destino, constrói a
# imagem local sem fonte embutida, aplica o Compose operacional via stackctl e
# comprova healthcheck, HTTP, imagem e mounts.
#
# As entradas do produto vêm do helper `cli/dev-publication-input.ts`:
# `plan` descreve repositório, serviço e arquivos; `identity` compõe o metadado
# instalado; `public` projeta a identidade pública mínima e `install` grava o
# metadado definitivo depois de health e mounts.
#
# Depois de aplicar e comprovar a publicação, a referência DEV (`devReference`)
# é reconciliada com a última publicação oficial por
# `scripts/sync-dev-reference.sh`, sob o mesmo lock do destino e logo após
# liberá-lo. A etapa é somente metadado e não bloqueante: sem credencial, com
# lock ocupado ou rede indisponível, a publicação continua válida e a
# referência pode ser sincronizada depois pelo mesmo script.
set -euo pipefail

platform_dir=$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
helper=$platform_dir/cli/dev-publication-input.ts
data_root=${SEJAHOME_DATA_ROOT:-/usr/share/sejahome/data}
session_id=${OPENCODE_SESSION_ID:?informe o ID da sessão para guardar staging e backup}
[[ $session_id =~ ^[A-Za-z0-9_-]+$ ]] || exit 2
work_dir=/usr/share/sejahome/tmp/ia/$(date +%F)/$session_id

log() { printf 'publish-dev: %s\n' "$*" >&2; }
die() { printf 'publish-dev: erro: %s\n' "$*" >&2; exit 1; }

(( $# == 1 )) || die 'uso: publish-dev.sh <checkout-absoluto>'
[[ $1 == /* ]] || die "checkout precisa ser caminho absoluto: $1"
[[ -d $1 ]] || die "checkout ausente: $1"
repo_dir=$(cd -P -- "$1" && pwd)

[[ -f $helper ]] || die "helper ausente: $helper"
[[ -f $repo_dir/Dockerfile ]] || die "Dockerfile ausente: $repo_dir/Dockerfile"
[[ -f $repo_dir/AGENTS.md ]] || die "AGENTS.md ausente: $repo_dir/AGENTS.md"
for cmd in docker stackctl curl flock python3 pnpm sha256sum realpath tar; do
  command -v "$cmd" >/dev/null || die "$cmd ausente no PATH"
done
python3 -c 'import yaml' || die 'PyYAML ausente'

mkdir -p -- "$work_dir"
chmod 750 -- "$work_dir" 2>/dev/null || true

cleanup=()
trap 'for p in "${cleanup[@]}"; do rm -rf -- "$p"; done' EXIT

helper_run() { pnpm --dir "$platform_dir" exec tsx "$helper" "$@"; }

run_dir=$(mktemp -d -- "$work_dir/publish.XXXXXX")
cleanup+=("$run_dir")
plan_json=$run_dir/plan.json
helper_run plan "$repo_dir" > "$plan_json" || die 'falha ao calcular o plano de publicação'

# O plano é validado antes de tocar qualquer destino. O separador NUL preserva
# caminhos com espaço; os campos são lidos na ordem emitida pelo helper.
plan_fields_file=$run_dir/plan.fields
python3 - "$plan_json" > "$plan_fields_file" <<'PY' || die 'plano inválido'
import json, re, sys

path = sys.argv[1]
try:
    with open(path, encoding='utf-8') as source:
        plan = json.load(source)
except (OSError, ValueError) as error:
    sys.exit(f'plano ilegível: {error}')

def fail(message):
    sys.exit(message)

if not isinstance(plan, dict):
    fail('plano não é objeto')
repository = plan.get('repository')
service = plan.get('service')
files = plan.get('files')
public_identity = plan.get('publicIdentity')

if not isinstance(repository, str) or not re.fullmatch(r'[a-z0-9][a-z0-9-]*', repository):
    fail('repository inválido')
if not isinstance(service, str) or not re.fullmatch(r'[a-z0-9][a-z0-9_-]*', service):
    fail('service inválido')
if not isinstance(files, list) or not files:
    fail('files vazio')
if public_identity is not None:
    if not isinstance(public_identity, str) or not re.fullmatch(
        r'[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*/version\.json', public_identity
    ):
        fail('publicIdentity inválido')
    segments = public_identity.split('/')
    if 'volumes' in segments:
        fail('publicIdentity não declara o segmento volumes')
    if any(segment in ('.', '..') for segment in segments):
        fail('publicIdentity com segmento relativo')

target_re = re.compile(r'[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*')
pairs = []
for entry in files:
    if not isinstance(entry, dict):
        fail('entrada de files inválida')
    source = entry.get('source')
    target = entry.get('target')
    if not isinstance(source, str) or not source or source.startswith('/') or '\\' in source:
        fail(f'source inválido: {source!r}')
    if source.startswith('.') or '/../' in f'/{source}/' or source.endswith('/..'):
        fail(f'source fora do repositório: {source}')
    if not isinstance(target, str) or not target_re.fullmatch(target):
        fail(f'target inválido: {target!r}')
    if any(segment in ('.', '..') for segment in target.split('/')):
        fail(f'target com segmento relativo: {target}')
    pairs.append((source, target))

fields = [repository, service, public_identity or '', str(len(pairs))]
for source, target in pairs:
    fields.extend((source, target))
sys.stdout.write('\0'.join(fields))
PY

mapfile -d '' -t plan < "$plan_fields_file"
(( ${#plan[@]} >= 4 )) || die 'plano com campos inesperados'
repository=${plan[0]}
service=${plan[1]}
public_identity=${plan[2]}
file_count=${plan[3]}
(( ${#plan[@]} == 4 + file_count * 2 )) || die 'plano com arquivos inconsistentes'

sources=()
targets=()
for (( i = 0; i < file_count; i++ )); do
  sources+=("${plan[4 + i * 2]}")
  targets+=("${plan[5 + i * 2]}")
done

data_dir=$data_root/$repository
config_dir=$data_dir/config
volumes_dir=$data_dir/volumes
state_file=$config_dir/published-files.sha256
compose_file=$config_dir/compose.yaml
compose_source=$repo_dir/config/compose.yaml

[[ -f $compose_source && ! -L $compose_source ]] || die 'Compose fonte ausente ou inválido'
for path in "$data_root" "$data_dir" "$config_dir" "$volumes_dir" "$config_dir/.publish.lock" \
  "$config_dir/.env" "$state_file" "$compose_file"; do
  [[ ! -L $path ]] || die "symlink não permitido: $path"
done
mkdir -p -- "$config_dir" "$volumes_dir"

# Publicação local é exclusiva por destino; a instalação oficial usa o lock
# persistente do Releases. Conexão fica aberta até o fim do script.
exec 9>"$config_dir/.publish.lock"
flock -n 9 || die 'outra publicação em andamento para este destino'

volumes_real=$(realpath -m -- "$volumes_dir")
data_real=$(realpath -m -- "$data_dir")
[[ $volumes_real == "$data_real"/* ]] || die "volumes fora do destino: $volumes_real"

# Nenhum symlink é aceito no caminho de origem nem no caminho de destino: o
# conteúdo publicado precisa ser a árvore declarada, não um desvio local.
check_no_symlink_path() {
  local path=$1 base=$2 current=$2 rest=${1#"$2"} segment
  rest=${rest#/}
  [[ -n $rest ]] || return 0
  IFS=/ read -ra segments <<< "$rest"
  for segment in "${segments[@]}"; do
    [[ -z $segment ]] && continue
    current=$current/$segment
    [[ -L $current ]] && die "symlink não permitido: $current"
  done
  return 0
}

for (( i = 0; i < file_count; i++ )); do
  source=$repo_dir/${sources[i]}
  [[ -e $source ]] || die "origem ausente: ${sources[i]}"
  check_no_symlink_path "$source" "$repo_dir"
  if [[ -d $source ]] && [[ -n $(find "$source" -type l -print -quit) ]]; then
    die "árvore com symlink: ${sources[i]}"
  fi
done

[[ -f $compose_file && -f $config_dir/.env ]] || die 'exige Compose e .env já instalados em DEV'

# A imagem local é a mesma referência que o Compose instalado interpola; o
# slug nunca é codificado neste script. Default explícito do Compose é a
# entrada gerenciada; referência sem default precisa ser resolvida no ambiente.
resolve_image() {
  python3 - "$compose_source" "$service" <<'PY'
import re, sys
import yaml

path, service = sys.argv[1:3]
try:
    with open(path, encoding='utf-8') as source:
        data = yaml.safe_load(source)
except (OSError, ValueError) as error:
    sys.exit(f'Compose ilegível: {error}')

services = (data or {}).get('services') or {}
entry = services.get(service)
if not isinstance(entry, dict):
    sys.exit(f'serviço ausente no Compose: {service}')
image = entry.get('image')
if not isinstance(image, str) or not image.strip():
    sys.exit(f'serviço sem image: {service}')
match = re.fullmatch(r'\$\{[A-Za-z_][A-Za-z0-9_]*:-([^}]+)\}', image.strip())
if match:
    print(match.group(1))
elif image.startswith('${'):
    sys.exit(f'image sem default interpolado: {image}')
else:
    print(image.strip())
PY
}

image=$(resolve_image) || die "não foi possível resolver a imagem local do serviço $service"
[[ -n $image ]] || die 'imagem local vazia'

log "validando Compose instalado"
(cd "$config_dir" && docker compose -f compose.yaml config -q) || die 'Compose instalado inválido'
resolved_current=$(cd "$config_dir" && docker compose -f compose.yaml config --format json)
resolved_source=$(cd "$config_dir" && docker compose --project-directory "$config_dir" --env-file .env -f "$compose_source" config --format json)
python3 - "$service" "$image" "$resolved_current" "$resolved_source" <<'PY'
import json, sys
service, image, current, source = sys.argv[1:]
current, source = json.loads(current), json.loads(source)
if current != source or source["services"][service]["image"] != image:
    sys.exit("publicação local recusada: identidade ou configuração Compose efetiva mudou")
PY

log "construindo imagem $image"
docker build --pull=false --provenance=false -t "$image" -f "$repo_dir/Dockerfile" "$repo_dir" >&2

# Staging privado na raiz volumes/: a árvore publicada é montada e validada
# antes de qualquer alteração no conteúdo operacional.
stage=$(mktemp -d -- "$work_dir/stage.XXXXXX")
cleanup+=("$stage")
for (( i = 0; i < file_count; i++ )); do
  source=$repo_dir/${sources[i]}
  target=$stage/${targets[i]}
  if [[ -d $source ]]; then
    mkdir -p -- "$target"
    cp -a -- "$source/." "$target/"
    chmod -R u+rwX,go+rX,go-w -- "$target"
  else
    install -D -m 0644 -- "$source" "$target"
  fi
done

image_id=$(docker image inspect -f '{{.Id}}' "$image")
content_digest="sha256:$(
  cd "$stage"
  find . -type f -printf '%P\n' | LC_ALL=C sort | while IFS= read -r rel; do
    printf '%s  %s\n' "$(sha256sum -- "$rel" | cut -d' ' -f1)" "$rel"
  done | sha256sum | cut -d' ' -f1
)"
compose_digest="sha256:$(sha256sum -- "$compose_source" | cut -d' ' -f1)"
staged_version=$run_dir/version.json
helper_run identity "$repo_dir" "$config_dir/version.json" "$image_id" "$content_digest" "$compose_digest" > "$staged_version"
if [[ -n $public_identity ]]; then
  [[ ! -e $stage/$public_identity ]] || die 'marcador público não pode vir da fonte do produto'
  mkdir -p -- "$(dirname -- "$stage/$public_identity")"
  helper_run public "$staged_version" > "$stage/$public_identity"
fi

mapfile -t staged_files < <(find "$stage" -type f -printf '%P\n' | LC_ALL=C sort)
(( ${#staged_files[@]} )) || die 'staging sem arquivos para publicar'

# Validação MkDocs quando o produto distribui um mkdocs.yml; o build estrito
# roda na imagem já construída e no diretório que contém a configuração.
mkdocs_file=''
mkdocs_dir=''
for rel in "${staged_files[@]}"; do
  if [[ ${rel##*/} == mkdocs.yml ]]; then
    mkdocs_file=$stage/$rel
    mkdocs_dir=${rel%/*}
    [[ $mkdocs_dir == "$rel" ]] && mkdocs_dir='.'
    break
  fi
done
if [[ -n $mkdocs_file ]]; then
  log 'build estrito do conteúdo em staging privado'
  docker run --rm --user "$(id -u):$(id -g)" -v "$stage:/stage:ro" -w "/stage/$mkdocs_dir" \
    --entrypoint mkdocs "$image" build --strict --site-dir /tmp/site >&2 \
    || die 'build MkDocs estrito falhou'
fi

# Estado da última publicação: distingue atualização esperada de alteração
# local. Sem estado, a adoção só ocorre se a cópia existente for idêntica.
declare -A previous=()
if [[ -f $state_file ]]; then
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    [[ -z ${line//[[:space:]]/} ]] && continue
    read -r hash path <<< "$line" || continue
    [[ -n ${path:-} ]] || continue
    previous[$path]=$hash
  done < "$state_file"
fi

# Compatibilidade com o estado antigo: as chaves `volumes/<relativo dentro do
# produto>` descrevem os mesmos arquivos do layout `volumes/<target>`. O prefixo
# comum dos targets (ou, na falta dele, o primeiro mount sob volumes/) converte
# a chave antiga; a adoção continua exigindo hash idêntico ao registrado.
legacy_prefix=''
first_root=${targets[0]%%/*}
if [[ $first_root != "${targets[0]}" ]]; then
  legacy_prefix=$first_root
  for target in "${targets[@]}"; do
    if [[ ${target%%/*} != "$legacy_prefix" ]]; then
      legacy_prefix=''
      break
    fi
  done
fi
if [[ -z $legacy_prefix ]]; then
  existing_container=$(cd "$config_dir" && docker compose -f compose.yaml ps -q "$service" 2>/dev/null | head -n1 || true)
  if [[ -n $existing_container ]]; then
    mount_root=$(docker inspect -f '{{range .Mounts}}{{.Source}}{{"\n"}}{{end}}' "$existing_container" 2>/dev/null \
      | while IFS= read -r source; do
          case $source in
            "$volumes_real"/*) printf '%s\n' "${source#"$volumes_real"/}"; break ;;
          esac
        done || true)
    mount_root=${mount_root%%/*}
    [[ -n $mount_root && $mount_root != */* ]] && legacy_prefix=$mount_root
  fi
fi

hash_of() { sha256sum -- "$1" | cut -d' ' -f1; }

divergences=()
changes=()

check_target() {
  local rel=$1 source=$2 target=$3 expected=${previous[$1]:-}
  check_no_symlink_path "$target" "$data_dir"
  [[ ! -e $target || -f $target ]] || die "destino não é arquivo regular: $rel"
  if [[ -z $expected && -n $legacy_prefix && $rel == "volumes/$legacy_prefix/"* ]]; then
    expected=${previous["volumes/${rel#"volumes/$legacy_prefix/"}"]:-}
  fi
  if [[ ! -f $target ]]; then
    changes+=("$rel")
    return 0
  fi
  if cmp -s -- "$source" "$target"; then
    return 0
  fi
  if [[ -n $expected && $(hash_of "$target") == "$expected" ]]; then
    changes+=("$rel")
  else
    divergences+=("$rel")
  fi
}

for rel in "${staged_files[@]}"; do
  check_target "volumes/$rel" "$stage/$rel" "$volumes_dir/$rel"
done
check_target 'config/compose.yaml' "$compose_source" "$compose_file"

if (( ${#divergences[@]} )); then
  printf 'publish-dev: erro: divergência local em arquivo gerenciado; nada foi alterado:\n' >&2
  printf '  %s\n' "${divergences[@]}" >&2
  die 'resolva a divergência manualmente (preserve a cópia local ou alinhe a fonte)'
fi

# Backup pontual somente do que será efetivamente sobrescrito.
backup_files=()
for rel in "${changes[@]}"; do
  [[ -f $data_dir/$rel ]] && backup_files+=("$rel")
done
if (( ${#backup_files[@]} )); then
  backup=$(mktemp --suffix=.tar.gz -- "$work_dir/pre-publish.XXXXXX")
  tar -czf "$backup" -C "$data_dir" "${backup_files[@]}"
  log "backup: $backup"
else
  log 'nenhum arquivo gerenciado existente será sobrescrito'
fi

# Publica somente arquivos cujo conteúdo difere; extras locais e diretórios
# não declarados são preservados.
for rel in "${changes[@]}"; do
  if [[ $rel == config/compose.yaml ]]; then
    install -m 0644 -- "$compose_source" "$compose_file"
  else
    install -D -m 0644 -- "$stage/${rel#volumes/}" "$data_dir/$rel"
  fi
  log "atualizado: $rel"
done

# Registra o estado publicado depois de aplicar o conteúdo validado. Chaves que
# não pertencem a volumes/ são preservadas integralmente.
tmp_state=$(mktemp -- "$config_dir/.published-files.XXXXXX")
cleanup+=("$tmp_state")
{
  for rel in "${staged_files[@]}"; do
    printf '%s  %s\n' "$(hash_of "$volumes_dir/$rel")" "volumes/$rel"
  done
  while IFS= read -r key; do
    [[ -n $key ]] || continue
    case $key in
      volumes/*|config/compose.yaml) ;;
      *) printf '%s  %s\n' "${previous[$key]}" "$key" ;;
    esac
  done < <(printf '%s\n' "${!previous[@]}" | LC_ALL=C sort)
  printf '%s  config/compose.yaml\n' "$(hash_of "$compose_file")"
} > "$tmp_state"
chmod 0644 -- "$tmp_state"
mv -- "$tmp_state" "$state_file"
log "estado publicado: $state_file"

log 'aplicando Compose operacional via stackctl'
(
  cd "$config_dir"
  before=$(docker compose -f compose.yaml ps -q "$service")
  stackctl -f compose.yaml up "$service"
  # Conteúdo novo é lido no início do container; restart reconstrói o site.
  after=$(docker compose -f compose.yaml ps -q "$service")
  if (( ${#changes[@]} )) && [[ $before == "$after" ]]; then
    stackctl -f compose.yaml restart "$service"
  fi
)

container=$(cd "$config_dir" && docker compose -f compose.yaml ps -q "$service")
[[ -n $container ]] || die 'container do serviço não encontrado'
[[ $(docker inspect -f '{{.Image}}' "$container") == "$image_id" ]] || die 'imagem executada difere da imagem preparada'

status=''
for _ in $(seq 1 90); do
  status=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container")
  [[ $status == healthy ]] && break
  sleep 1
done
if [[ $status != healthy ]]; then
  docker logs --tail=40 "$container" >&2 || true
  die "healthcheck terminou em '$status'"
fi

# O mount de conteúdo precisa vir de volumes/ e ser somente leitura; nenhum
# caminho de repositório pode aparecer no container.
mount_from_volumes=false
while IFS=' ' read -r mount_source mount_rw; do
  [[ -n ${mount_source:-} ]] || continue
  case $mount_source in
    */repos/*) die "container possui mount a partir de repos/: $mount_source" ;;
  esac
  case $mount_source in
    "$volumes_real"|"$volumes_real"/*)
      [[ $mount_rw == false ]] || die "mount de volumes deveria ser somente leitura: $mount_source"
      mount_from_volumes=true
      ;;
  esac
done < <(docker inspect -f '{{range .Mounts}}{{.Source}} {{.RW}}{{"\n"}}{{end}}' "$container")
$mount_from_volumes || die 'container sem mount somente leitura a partir de volumes/'

# HTTP pelo endereço publicado, sem porta fixa: a primeira porta publicada do
# container define o destino. O título esperado, quando houver mkdocs.yml, vem
# do próprio conteúdo publicado.
read -r http_host http_port < <(docker inspect -f \
  '{{range $p, $b := .NetworkSettings.Ports}}{{range $b}}{{.HostIp}} {{.HostPort}}{{"\n"}}{{end}}{{end}}' \
  "$container" | head -n1) || true
if [[ -n ${http_port:-} ]]; then
  case ${http_host:-} in
    ''|0.0.0.0|::|'[::]') http_host=127.0.0.1 ;;
  esac
  url="http://$http_host:$http_port/"
  body=$(curl -fsS --max-time 15 "$url") || die "HTTP falhou em $url"
  [[ -n $body ]] || die "resposta HTTP vazia em $url"
  if [[ -n $mkdocs_file ]]; then
    site_name=$(python3 - "$mkdocs_file" <<'PY'
import sys
import yaml

try:
    with open(sys.argv[1], encoding='utf-8') as source:
        name = (yaml.safe_load(source) or {}).get('site_name')
except (OSError, ValueError, AttributeError):
    name = None
print(name if isinstance(name, str) else '')
PY
)
    if [[ -n $site_name ]]; then
      grep -qF -- "$site_name" <<< "$body" || die "título esperado ausente em $url"
    fi
  fi
  log "HTTP ok: $url"
  if [[ -n $public_identity ]]; then
    curl -fsS --max-time 15 "${url}version.json" > "$run_dir/served.json"
    cmp -s -- "$stage/$public_identity" "$run_dir/served.json" || die 'marcador servido diverge da identidade preparada'
  fi
else
  [[ -z $public_identity ]] || die 'sem porta para validar marcador público'
  log 'serviço sem porta publicada; HTTP verificado apenas pelo healthcheck'
fi

helper_run install "$staged_version" "$config_dir/version.json" || die 'falha ao gravar version.json'
log "metadado DEV: $config_dir/version.json"

log "ok: $repository/$service (healthcheck=$status, imagem=$image)"

# A publicação está aplicada e comprovada. O lock do destino é liberado para
# que o sync adquira o MESMO lock por uma abertura nova: flock não é reentrante
# entre descritores, então o wrapper veria o lock ocupado pelo próprio processo.
# A sincronização é somente metadado e nunca falha a publicação; uma pendência
# (credencial, rede ou lock) é recuperável reexecutando o script.
exec 9>&-
"$platform_dir/scripts/sync-dev-reference.sh" --repo "$repo_dir" --config "$config_dir" \
  || log 'aviso: referência DEV pendente; reexecute scripts/sync-dev-reference.sh depois'
