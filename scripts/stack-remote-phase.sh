#!/usr/bin/env bash
# stack-remote-phase.sh — passos remotos posteriores ao staging, via uma única
# conexão SSH estrita: `prepare` extrai o runtime confirmado e `cleanup` remove
# somente o staging comprovado desta execução.
#
# Uso: bash scripts/stack-remote-phase.sh prepare|cleanup
#
# Contrato (somente ambiente; nada além do step como argumento):
#   STAGE_REMOTE_DIR               caminho absoluto e canônico do staging criado
#                                  por stack-stage-remote.sh; basename
#                                  `stack-stage.` + 8 caracteres alfanuméricos.
#   STAGE_EXEC_TOKEN               token de posse desta execução, 32..64
#                                  hexadecimais minúsculos, gerado pelo
#                                  workflow. O `prepare` grava o marcador
#                                  `.stage.exec` (0600) no staging; o `cleanup`
#                                  só age quando o marcador confere.
#   RELEASE_RUNTIME_SHA256         (somente prepare) sha256 esperado do
#                                  `runtime.tar` do staging, 64 hexadecimais
#                                  minúsculos, informado explicitamente pelo
#                                  workflow. Nenhum digest interno ao tar é
#                                  consultado.
#   TARGET_SSH_HOST                IP/nome do destino.
#   TARGET_SSH_PORT                1..65535.
#   TARGET_SSH_USER                usuário do destino.
#   TARGET_SSH_KNOWN_HOSTS         known_hosts absoluto, regular, não symlink.
#   TARGET_SSH_IDENTITY            chave privada absoluta, regular, não symlink.
#   TARGET_SSH_EXPECTED_HOSTNAME   hostname exato conferido no destino.
#   RELEASE_STACK_ENVIRONMENT      (opcional) vazio ou `qa`/`prod`; quando
#                                  preenchido, exige RELEASE_STACK_COMPOSE_DIR
#                                  absoluto. A fase `verify` recebe o valor fixo
#                                  para conferir o ambiente aplicado.
#
# Protocolo:
#   - o staging é validado no destino antes de qualquer ação: caminho absoluto
#     e canônico, basename `stack-stage.XXXXXXXX`, não symlink, diretório do
#     usuário atual e modo 0700;
#   - `prepare` copia nada e recebe nada por stdin: confere o sha256 do
#     `runtime.tar` já recebido pelo staging contra RELEASE_RUNTIME_SHA256,
#     recusa membros absolutos ou com `..` e extrai o tar (digest confiável,
#     produzido localmente) num subdiretório novo `runtime.XXXXXXXX` 0700 sob o
#     staging, preservando links relativos internos; links simbólicos absolutos
#     são recusados. Não executa apply, check, bundle do produto nem conteúdo
#     do runtime; em falha, remove apenas o subdiretório que criou;
#   - `cleanup` exige o marcador `.stage.exec` regular, não symlink, 0600, do
#     usuário atual e com o token desta execução; só então remove o staging
#     validado. Não aceita caminho nem comando arbitrário do chamador;
#   - o comando remoto é literal e fixo por step; os únicos valores
#     interpolados são hostname esperado, staging validado e digest ou token
#     validados. Sem argv livre, `eval`, `source` ou configuração SSH local
#     (`-F /dev/null`);
#   - em sucesso, `prepare` imprime somente o caminho absoluto do diretório de
#     runtime (uma linha, validado localmente); `cleanup` não imprime nada.
#     Diagnóstico vai para stderr.
#
# Códigos de saída:
#   0   step remoto concluído
#   64  uso/configuração inválida
#   65  step remoto ou validação do protocolo falhou
#   66  entrada ausente, ilegível ou de tipo recusado
#   69  dependência ausente (ssh)
#
# Não usa rede além da única conexão SSH autorizada e não executa Docker,
# Compose, produto, apply ou check.

set -euo pipefail
umask 077

SCRIPT_NAME=stack-remote-phase

usage_error() {
  printf '%s\n' "$SCRIPT_NAME: $1" >&2
  printf '%s\n' \
    "uso: bash $0 prepare|cleanup (configure STAGE_* e TARGET_SSH_* no ambiente)" >&2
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

# Caminho remoto: absoluto, canônico e no padrão de staging.
check_stage_dir() {
  local path=$1
  case "$path" in
    /*) ;;
    *) usage_error 'STAGE_REMOTE_DIR precisa ser absoluto' ;;
  esac
  has_control "$path" && usage_error 'STAGE_REMOTE_DIR contém caractere de controle'
  [ "${#path}" -le 4096 ] || usage_error 'STAGE_REMOTE_DIR excede 4096 caracteres'
  [[ "$path" =~ ^/[A-Za-z0-9._/-]+$ ]] || usage_error 'STAGE_REMOTE_DIR inválido'
  case "$path" in
    *//*|*/|*/.|*/..|*/./*|*/../*) usage_error 'STAGE_REMOTE_DIR não é canônico' ;;
  esac
  [[ "${path##*/}" =~ ^stack-stage\.[A-Za-z0-9]{8}$ ]] \
    || usage_error 'STAGE_REMOTE_DIR fora do padrão stack-stage.XXXXXXXX'
}

step=${1:-}
case "$step" in
  prepare|check|apply|verify|catalog|cleanup) ;;
  *) usage_error 'step remoto inválido' ;;
esac
[ "$#" -eq 1 ] || usage_error "este helper aceita somente o step"

command -v ssh >/dev/null 2>&1 || fail 69 'dependência ausente: ssh'

require_value STAGE_REMOTE_DIR
require_value STAGE_EXEC_TOKEN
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

check_stage_dir "$STAGE_REMOTE_DIR"
[[ "$STAGE_EXEC_TOKEN" =~ ^[0-9a-f]{32,64}$ ]] \
  || usage_error 'STAGE_EXEC_TOKEN inválido: use 32..64 hexadecimais minúsculos'

check_input_file TARGET_SSH_KNOWN_HOSTS "$TARGET_SSH_KNOWN_HOSTS"
check_input_file TARGET_SSH_IDENTITY "$TARGET_SSH_IDENTITY"

payload_arg=$STAGE_EXEC_TOKEN
if [ "$step" = prepare ]; then
  require_value RELEASE_RUNTIME_SHA256
  [[ "$RELEASE_RUNTIME_SHA256" =~ ^[0-9a-f]{64}$ ]] \
    || usage_error 'RELEASE_RUNTIME_SHA256 inválido: use 64 hexadecimais minúsculos'
  payload_arg=$RELEASE_RUNTIME_SHA256
fi

# Validação comum do staging no destino, literal em cada script remoto.
read -r -d '' REMOTE_STAGE_CHECK <<'REMOTE' || true
validate_stage() {
  st=$1
  case "$st" in
    /*) ;;
    *) echo 'stack-remote-phase: staging precisa ser absoluto' >&2; exit 65 ;;
  esac
  case "$st" in
    *//*|*/|*/.|*/..|*/./*|*/../*)
      echo 'stack-remote-phase: staging não é canônico' >&2; exit 65 ;;
  esac
  case "$st" in
    *[!A-Za-z0-9._/-]*)
      echo 'stack-remote-phase: staging com caracteres inválidos' >&2; exit 65 ;;
  esac
  base=${st##*/}
  case "$base" in
    stack-stage.[A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9]) ;;
    *) echo 'stack-remote-phase: staging fora do padrão stack-stage.XXXXXXXX' >&2; exit 65 ;;
  esac
  if [ -L "$st" ] || [ ! -d "$st" ]; then
    echo 'stack-remote-phase: staging ausente, não diretório ou symlink' >&2
    exit 65
  fi
  uid=$(id -u) || {
    echo 'stack-remote-phase: id indisponível no destino' >&2
    exit 65
  }
  owner=$(stat -c '%u' "$st") || {
    echo 'stack-remote-phase: falha ao conferir dono do staging' >&2
    exit 65
  }
  if [ "$owner" != "$uid" ]; then
    echo 'stack-remote-phase: staging não pertence ao usuário atual' >&2
    exit 65
  fi
  mode=$(stat -c '%a' "$st") || {
    echo 'stack-remote-phase: falha ao conferir permissões do staging' >&2
    exit 65
  }
  if [ "$mode" != '700' ]; then
    echo 'stack-remote-phase: staging não está privado (0700)' >&2
    exit 65
  fi
}
REMOTE

remote_script=$(cat <<'REMOTE'
set -eu
umask 077
expected=$1
stage=$2
expected_sha=$3
actual=$(hostname) || {
  echo 'stack-remote-phase: hostname indisponível no destino' >&2
  exit 65
}
if [ "$actual" != "$expected" ]; then
  echo 'stack-remote-phase: hostname do destino diverge do esperado' >&2
  exit 65
fi
REMOTE
)
remote_script+=$'\n'"$REMOTE_STAGE_CHECK"$'\n'
remote_script+=$(cat <<'REMOTE'
validate_stage "$stage"
archive="$stage/runtime.tar"
if [ -L "$archive" ] || [ ! -f "$archive" ] || [ ! -s "$archive" ]; then
  echo 'stack-remote-phase: runtime.tar ausente ou inválido no staging' >&2
  exit 65
fi
if ! command -v sha256sum >/dev/null 2>&1; then
  echo 'stack-remote-phase: sha256sum indisponível no destino' >&2
  exit 65
fi
actual_sha_output=$(sha256sum -- "$archive") || {
  echo 'stack-remote-phase: falha ao calcular o sha256 do runtime' >&2
  exit 65
}
actual_sha=${actual_sha_output%% *}
if [ "$actual_sha" != "$expected_sha" ]; then
  echo 'stack-remote-phase: sha256 do runtime diverge do esperado' >&2
  exit 65
fi
members=$(tar -tf "$archive") || {
  echo 'stack-remote-phase: falha ao listar o runtime.tar' >&2
  exit 65
}
if printf '%s\n' "$members" | awk '
  { n = $0
    if (n == "" || substr(n, 1, 1) == "/") bad = 1
    k = split(n, part, "/")
    for (i = 1; i <= k; i++) if (part[i] == ".." || part[i] == ".") bad = 1 }
  END { exit bad ? 0 : 1 }
'; then
  echo 'stack-remote-phase: runtime.tar com membros fora do padrão' >&2
  exit 65
fi
rt=$(mktemp -d "$stage/runtime.XXXXXXXX") || {
  echo 'stack-remote-phase: não foi possível criar diretório do runtime' >&2
  exit 65
}
rt_keep=0
cleanup_rt() {
  if [ "$rt_keep" != 1 ]; then
    rm -rf -- "$rt" 2>/dev/null || true
  fi
}
trap cleanup_rt EXIT
trap 'exit 1' HUP INT TERM
if ! tar -x -f "$archive" -C "$rt" --no-same-owner --no-same-permissions; then
  echo 'stack-remote-phase: falha ao extrair o runtime' >&2
  exit 65
fi
if ! find "$rt" -type l -exec sh -c '
  for l do
    t=$(readlink -- "$l") || exit 65
    case "$t" in /*) exit 1 ;; esac
  done
' sh {} +; then
  echo 'stack-remote-phase: runtime com link absoluto recusado' >&2
  exit 65
fi
uid=$(id -u) || {
  echo 'stack-remote-phase: id indisponível no destino' >&2
  exit 65
}
rt_owner=$(stat -c '%u' "$rt") || {
  echo 'stack-remote-phase: falha ao conferir dono do runtime' >&2
  exit 65
}
rt_mode=$(stat -c '%a' "$rt") || {
  echo 'stack-remote-phase: falha ao conferir permissões do runtime' >&2
  exit 65
}
if [ "$rt_owner" != "$uid" ] || [ "$rt_mode" != '700' ]; then
  echo 'stack-remote-phase: diretório do runtime não é privado do usuário' >&2
  exit 65
fi
marker_tmp=$(mktemp "$stage/.stage.exec.XXXXXXXX") || {
  echo 'stack-remote-phase: não foi possível criar o marcador' >&2
  exit 65
}
printf '%s\n' "$4" > "$marker_tmp" || {
  echo 'stack-remote-phase: falha ao gravar o marcador' >&2
  exit 65
}
chmod 600 "$marker_tmp" || {
  echo 'stack-remote-phase: falha ao proteger o marcador' >&2
  exit 65
}
mv -f -- "$marker_tmp" "$stage/.stage.exec" || {
  echo 'stack-remote-phase: falha ao publicar o marcador' >&2
  exit 65
}
rt_keep=1
printf '%s\n' "$rt"
REMOTE
)

cleanup_script=$(cat <<'REMOTE'
set -eu
umask 077
expected=$1
stage=$2
expected_token=$3
actual=$(hostname) || {
  echo 'stack-remote-phase: hostname indisponível no destino' >&2
  exit 65
}
if [ "$actual" != "$expected" ]; then
  echo 'stack-remote-phase: hostname do destino diverge do esperado' >&2
  exit 65
fi
REMOTE
)
cleanup_script+=$'\n'"$REMOTE_STAGE_CHECK"$'\n'
cleanup_script+=$(cat <<'REMOTE'
validate_stage "$stage"
marker="$stage/.stage.exec"
if [ -L "$marker" ] || [ ! -f "$marker" ] || [ ! -s "$marker" ]; then
  echo 'stack-remote-phase: marcador de posse ausente no staging' >&2
  exit 65
fi
uid=$(id -u) || {
  echo 'stack-remote-phase: id indisponível no destino' >&2
  exit 65
}
marker_owner=$(stat -c '%u' "$marker") || {
  echo 'stack-remote-phase: falha ao conferir dono do marcador' >&2
  exit 65
}
marker_mode=$(stat -c '%a' "$marker") || {
  echo 'stack-remote-phase: falha ao conferir permissões do marcador' >&2
  exit 65
}
if [ "$marker_owner" != "$uid" ] || [ "$marker_mode" != '600' ]; then
  echo 'stack-remote-phase: marcador não é privado do usuário' >&2
  exit 65
fi
got_token=$(cat "$marker") || {
  echo 'stack-remote-phase: falha ao ler o marcador' >&2
  exit 65
}
if [ "$got_token" != "$expected_token" ]; then
  echo 'stack-remote-phase: marcador de posse não confere' >&2
  exit 65
fi
REMOTE
)
check_script="$cleanup_script"$'\n'
check_script+=$(cat <<'REMOTE'
if [ "$#" -ne 14 ]; then
  echo 'stack-remote-phase: protocolo remoto incompleto' >&2
  exit 65
fi
runtime=$4
case "$runtime" in "$stage"/runtime.*) ;; *) exit 65 ;; esac
[ "${runtime%/*}" = "$stage" ] && [ ! -L "$runtime" ] && [ -d "$runtime" ] || exit 65
case "${runtime##*/}" in runtime.[A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9]) ;; *) exit 65 ;; esac
[ "$(stat -c '%u:%a' "$runtime")" = "$(id -u):700" ] || exit 65
phase=${8:-check}
case "$phase" in
  verify)
    cd -- "$runtime"
    verify_targets() {
      verify_digest=$6
      verify_config_root=${7:-}
      verify_compose_dir=${12:-}
      verify_environment=${14:-}
      set -- --dir "$stage" --digest "$verify_digest"
      if [ -n "$verify_config_root" ]; then
        set -- "$@" --config-root "$verify_config_root"
      fi
      if [ -n "$verify_environment" ]; then
        set -- "$@" --manifest "$stage/release.yaml" \
          --compose-dir "$verify_compose_dir" --environment "$verify_environment"
      fi
      node --input-type=module -e '
        import { verifyReceiptTargets } from "./scripts/stack-verify-receipt.mjs";
        const args = process.argv.slice(1);
        const options = {};
        const assign = (flag, value) => {
          if (value === "") return;
          if (flag === "--config-root") options.configRoot = value;
          else if (flag === "--compose-dir") options.composeDir = value;
          else if (flag === "--environment") options.environment = value;
        };
        try {
          if (args.length % 2 !== 0) throw new Error("argv");
          for (let index = 0; index < args.length; index += 2) {
            const flag = args[index];
            const value = args[index + 1];
            if (flag === "--dir") options.dir = value;
            else if (flag === "--digest") options.digest = value;
            else if (flag === "--manifest") options.manifest = value;
            else if (flag === "--config-root" || flag === "--compose-dir" || flag === "--environment") assign(flag, value);
            else throw new Error("flag");
          }
          await verifyReceiptTargets(options);
        } catch (error) {
          const code = error.code ?? "verify-failed";
          console.error(/^verify-[a-z-]+$/.test(code) ? `${code}: ${error.message}` : code);
          process.exitCode = 1;
        }
      ' -- "$@"
    }
    verify_targets && exit 0
    # Container recém-criado pode ainda estar iniciando: tenta por até ~60 s.
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      sleep 3
      verify_targets && exit 0
    done
    exit 65
    ;;
  catalog)
    compose_dir=${12:-}
    set -- "$stage" "$6" "${10}" "${11}" "${7:-}"
    dir=$1 digest=$2 catalog=$3 assigned=$4 config_root=$5
    set -- --dir "$dir" --digest "$digest" --catalog "$catalog" --assigned-ids "$assigned"
    if [ -n "$config_root" ]; then set -- "$@" --config-root "$config_root"; fi
    if [ -n "$compose_dir" ]; then
      case "$compose_dir" in
        /*) ;;
        *) echo 'stack-remote-phase: compose-dir do catálogo precisa ser absoluto' >&2; exit 65 ;;
      esac
      set -- "$@" --compose-dir "$compose_dir"
    fi
    node "$runtime/scripts/stack-catalog-receipt.mjs" "$@"
    exit
    ;;
  check|apply) ;;
  *) exit 65 ;;
esac
result="$stage/$phase-result.json"
[ ! -e "$result" ] && [ ! -L "$result" ] || exit 65
status=0
if [ "$phase" = apply ]; then
  export RELEASE_STACK_RECEIPT_DIR="$stage" RELEASE_STACK_PARENT="$9" \
    RELEASE_STACK_CATALOG="${10}" RELEASE_STACK_ASSIGNED_IDS="${11}" \
    RELEASE_STACK_COMPOSE_DIR="${12}" RELEASE_STACK_BACKUP_DIR="${13}"
  unset RELEASE_STACK_COLLECT
  if [ -n "${13:-}" ]; then
    case "${13}" in
      /usr/share/sejahome/tmp/ia/*) ;;
      *) echo 'stack-remote-phase: backup-dir fora de tmp/ia' >&2; exit 64 ;;
    esac
    if ! mkdir -p -- "${13}" || ! chmod 700 -- "${13}"; then
      echo 'stack-remote-phase: não foi possível preparar o backup-dir' >&2
      exit 64
    fi
  fi
else
  export RELEASE_STACK_COLLECT=1
  export RELEASE_STACK_ASSOCIATION_CATALOG="${10}" RELEASE_STACK_ASSOCIATION_IDS="${11}"
fi
RELEASE_MODE="$phase" RELEASE_MANIFEST="$stage/release.yaml" RELEASE_BUNDLE="$stage/bundle" \
  RELEASE_VERSION="$5" RELEASE_DIGEST="$6" RELEASE_LOCK="$stage/check.lock" RELEASE_RESULT="$result" \
  RELEASE_STACK_CONFIG_ROOT="${7:-}" bash "$runtime/scripts/stack-install.sh" >&2 || status=$?
[ -f "$result" ] && [ ! -L "$result" ] || exit 65
case "$status" in 0|1) cat "$result"; exit "$status" ;; *) exit 65 ;; esac
REMOTE
)
cleanup_script+=$'\n'
cleanup_script+=$(cat <<'REMOTE'
rm -rf -- "$stage" || {
  echo 'stack-remote-phase: falha ao remover o staging' >&2
  exit 65
}
REMOTE
)

quote_single() {
  local value=$1
  value=${value//\'/\'\\\'\'}
  printf "'%s'" "$value"
}

if [ "$step" = prepare ]; then
  remote_command="sh -c $(quote_single "$remote_script") stack-remote-phase $(quote_single "$TARGET_SSH_EXPECTED_HOSTNAME") $(quote_single "$STAGE_REMOTE_DIR") $(quote_single "$payload_arg") $(quote_single "$STAGE_EXEC_TOKEN")"
elif [[ "$step" =~ ^(check|apply|verify|catalog)$ ]]; then
  [[ ${RELEASE_VERSION:-} =~ ^[0-9.~a-zA-Z+-]+$ && ${RELEASE_DIGEST:-} =~ ^sha256:[0-9a-f]{64}$ ]] || usage_error 'versão ou digest do check inválido'
  [ -n "${RELEASE_REMOTE_RUNTIME:-}" ] || usage_error 'runtime remoto obrigatório'
  if [[ "$step" =~ ^(apply|catalog)$ ]]; then
    [[ ${RELEASE_STACK_CATALOG:-} == /* ]] && [ -n "${RELEASE_STACK_ASSIGNED_IDS:-}" ] \
      || usage_error 'fase exige catálogo absoluto e IDs atribuídos'
  fi
  if [ "$step" = apply ]; then
    [[ ${RELEASE_STACK_PARENT:-} == /* ]] || usage_error 'apply exige pai persistente absoluto'
    [[ ${RELEASE_STACK_COMPOSE_DIR:-} == /* ]] || usage_error 'apply exige compose-dir absoluto'
  fi
  environment=${RELEASE_STACK_ENVIRONMENT:-}
  case "$environment" in
    ''|qa|prod) ;;
    *) usage_error 'RELEASE_STACK_ENVIRONMENT inválido: use qa ou prod' ;;
  esac
  if [ -n "$environment" ]; then
    [[ ${RELEASE_STACK_COMPOSE_DIR:-} == /* ]] \
      || usage_error 'RELEASE_STACK_ENVIRONMENT exige compose-dir absoluto'
  fi
  remote_command="sh -c $(quote_single "$check_script") stack-remote-phase $(quote_single "$TARGET_SSH_EXPECTED_HOSTNAME") $(quote_single "$STAGE_REMOTE_DIR") $(quote_single "$STAGE_EXEC_TOKEN") $(quote_single "$RELEASE_REMOTE_RUNTIME") $(quote_single "$RELEASE_VERSION") $(quote_single "$RELEASE_DIGEST") $(quote_single "${RELEASE_STACK_CONFIG_ROOT:-}") $(quote_single "$step") $(quote_single "${RELEASE_STACK_PARENT:-}") $(quote_single "${RELEASE_STACK_CATALOG:-}") $(quote_single "${RELEASE_STACK_ASSIGNED_IDS:-}") $(quote_single "${RELEASE_STACK_COMPOSE_DIR:-}") $(quote_single "${RELEASE_STACK_BACKUP_DIR:-}") $(quote_single "$environment")"
else
  remote_command="sh -c $(quote_single "$cleanup_script") stack-remote-phase $(quote_single "$TARGET_SSH_EXPECTED_HOSTNAME") $(quote_single "$STAGE_REMOTE_DIR") $(quote_single "$payload_arg")"
fi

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

if [[ "$step" =~ ^(check|apply|verify|catalog)$ ]]; then
  exec ssh "${ssh_options[@]}" -- "$TARGET_SSH_USER@$TARGET_SSH_HOST" "$remote_command" </dev/null
fi

if [ "$step" = cleanup ]; then
  LC_ALL=C ssh "${ssh_options[@]}" -- \
    "$TARGET_SSH_USER@$TARGET_SSH_HOST" "$remote_command" </dev/null \
    || fail 65 'cleanup remoto falhou; nada além do staging comprovado foi tocado'
  exit 0
fi

if ! runtime_dir=$(LC_ALL=C ssh "${ssh_options[@]}" -- \
    "$TARGET_SSH_USER@$TARGET_SSH_HOST" "$remote_command" </dev/null); then
  fail 65 'prepare remoto falhou; runtime não foi extraído'
fi

case "$runtime_dir" in
  /*) ;;
  *) fail 65 'protocolo remoto devolveu caminho não absoluto' ;;
esac
has_control "$runtime_dir" && fail 65 'protocolo remoto devolveu caminho inválido'
[[ "$runtime_dir" =~ ^/[A-Za-z0-9._/-]+$ ]] \
  || fail 65 'protocolo remoto devolveu caminho inválido'
case "$runtime_dir" in
  *//*|*/|*/.|*/..|*/./*|*/../*) fail 65 'protocolo remoto devolveu caminho não canônico' ;;
esac
[ "${runtime_dir%/*}" = "$STAGE_REMOTE_DIR" ] \
  || fail 65 'protocolo remoto devolveu diretório fora do staging'
[[ "${runtime_dir##*/}" =~ ^runtime\.[A-Za-z0-9]{8}$ ]] \
  || fail 65 'protocolo remoto devolveu caminho fora do padrão de runtime'

printf '%s\n' "$runtime_dir"
