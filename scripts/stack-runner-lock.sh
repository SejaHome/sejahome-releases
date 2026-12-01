#!/usr/bin/env bash
# stack-runner-lock.sh — lock persistente e atômico por destino entre steps.
#
# Contrato:
#   stack-runner-lock.sh acquire <root-absoluto> <destino> <dono> <comprovante-absoluto>
#   stack-runner-lock.sh release <root-absoluto> <destino> <dono> <comprovante-absoluto>
#
#   <root-absoluto>       Pasta compartilhada já provisionada no runner (por
#                         exemplo, no host 6090). Define o domínio dos locks;
#                         o script não cria a pasta e não tem caminho embutido.
#   <destino>             ID canônico do destino: minúsculas, dígitos, ponto,
#                         hífen e sublinhado, começando por letra ou dígito,
#                         até 128 caracteres e sem `..`. Repositório, run e
#                         tentativa não entram na chave.
#   <dono>                Identidade de quem adquire: repositório, run_id e
#                         tentativa. Não é a chave; só o dono registrado pode
#                         liberar.
#   <comprovante-absoluto> Arquivo da execução onde o token aleatório é gravado
#                         com modo 0600. O token nunca vai para stdout, stderr,
#                         log ou summary. O arquivo não pode existir antes da
#                         aquisição.
#
# Garantias:
#   - A aquisição é atômica (`mkdir` do diretório do lock). Se a chave já tiver
#     dono, a chamada falha imediatamente (código 75) e nada é preparado.
#   - O lock vive na pasta compartilhada, não no processo do step, e persiste
#     entre steps até a liberação explícita.
#   - Só o dono registrado, com o comprovante correspondente, libera. Dono ou
#     comprovante diferente é recusado (código 73) e o lock permanece.
#   - Não há TTL, expiração, `steal` nem remoção automática de órfão. Um lock
#     sem liberação continua bloqueando; o operador decide e limpa.
#   - O comprovante é removido somente depois de uma liberação bem-sucedida.
#
# Códigos de saída próprios:
#   64  uso inválido: argumentos, root, destino, dono ou comprovante inválidos
#   69  ferramenta necessária ausente (`od`, `sha256sum`/`shasum`/`openssl`)
#   73  liberação recusada: lock ausente/incompleto, dono ou comprovante errado
#   74  falha ao remover o lock depois de validar o dono e o comprovante
#   75  lock ocupado ou não foi possível adquirir
#
# O script não executa Docker, SSH, deploy nem ação de host: só manipula
# arquivos sob a root informada e o comprovante informado.

set -u
umask 077

usage_error() {
  printf '%s\n' "stack-runner-lock: $1" >&2
  printf '%s\n' \
    "uso: $0 acquire|release <root-absoluto> <destino> <dono> <comprovante-absoluto>" >&2
  exit 64
}

hash_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 | cut -d' ' -f1
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 | awk '{print $NF}'
  else
    printf '%s\n' "stack-runner-lock: sha256sum, shasum ou openssl é necessário" >&2
    exit 69
  fi
}

random_hex() {
  if ! command -v od >/dev/null 2>&1; then
    printf '%s\n' "stack-runner-lock: od é necessário" >&2
    exit 69
  fi
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
}

validate_destination() {
  case "$1" in
    ''|*[!a-z0-9._-]*|[!a-z0-9]*|*..*)
      usage_error "destino inválido: use ID canônico sem traversal"
      ;;
  esac
  if [ "${#1}" -gt 128 ]; then
    usage_error "destino inválido: excede 128 caracteres"
  fi
}

validate_owner() {
  case "$1" in
    ''|*[!A-Za-z0-9._:/@+-]*)
      usage_error "dono inválido: use repositório, run_id e tentativa"
      ;;
  esac
  if [ "${#1}" -gt 256 ]; then
    usage_error "dono inválido: excede 256 caracteres"
  fi
}

absolute_path() {
  case "$1" in
    /*) return 0 ;;
    *) return 1 ;;
  esac
}

if [ "$#" -ne 5 ]; then
  usage_error "ação, root, destino, dono e comprovante são obrigatórios"
fi

action=$1
root=$2
destination=$3
owner=$4
receipt=$5

case "$action" in
  acquire|release) ;;
  *) usage_error "ação inválida: use acquire ou release" ;;
esac

if ! absolute_path "$root"; then
  usage_error "root precisa ser absoluta"
fi
if [ ! -d "$root" ]; then
  usage_error "root precisa existir e ser um diretório"
fi
if ! absolute_path "$receipt"; then
  usage_error "comprovante precisa ser absoluto"
fi

validate_destination "$destination"
validate_owner "$owner"

lock_dir="$root/$destination.lock"

if [ "$action" = "acquire" ]; then
  receipt_dir=$(dirname -- "$receipt")
  if [ ! -d "$receipt_dir" ]; then
    usage_error "diretório do comprovante precisa existir"
  fi
  if [ -e "$receipt" ] || [ -L "$receipt" ]; then
    usage_error "comprovante já existe: $receipt"
  fi

  if ! command -v od >/dev/null 2>&1; then
    printf '%s\n' "stack-runner-lock: od é necessário" >&2
    exit 69
  fi
  hash_probe=$(printf '' | hash_stdin)
  if [ "${#hash_probe}" -ne 64 ]; then
    printf '%s\n' "stack-runner-lock: hash sha256 indisponível" >&2
    exit 69
  fi

  if ! mkdir -- "$lock_dir" 2>/dev/null; then
    printf '%s\n' "stack-runner-lock: lock indisponível para o destino: $destination" >&2
    exit 75
  fi

  lock_owned=0
  completed=0
  cleanup_acquire() {
    if [ "$lock_owned" -eq 1 ] && [ "$completed" -eq 0 ]; then
      rm -f -- "$lock_dir/ready" "$lock_dir/owner" "$lock_dir/receipt.sha256"
      rmdir -- "$lock_dir" 2>/dev/null || true
    fi
  }
  trap 'cleanup_acquire; exit 75' INT TERM HUP
  lock_owned=1

  token=$(random_hex)
  if [ "${#token}" -ne 64 ]; then
    cleanup_acquire
    printf '%s\n' "stack-runner-lock: falha ao gerar comprovante" >&2
    exit 75
  fi

  # `set -C` recusa sobrescrever o comprovante; o modo 0600 vem do umask 077.
  if ! ( set -C; printf '%s\n' "$token" > "$receipt" ) 2>/dev/null; then
    cleanup_acquire
    printf '%s\n' "stack-runner-lock: não foi possível gravar o comprovante" >&2
    exit 75
  fi
  if ! chmod 600 -- "$receipt" 2>/dev/null; then
    rm -f -- "$receipt"
    cleanup_acquire
    printf '%s\n' "stack-runner-lock: não foi possível proteger o comprovante" >&2
    exit 75
  fi

  digest=$(printf '%s\n' "$token" | hash_stdin)
  if [ "${#digest}" -ne 64 ]; then
    rm -f -- "$receipt"
    cleanup_acquire
    printf '%s\n' "stack-runner-lock: falha ao calcular o comprovante" >&2
    exit 69
  fi

  if ! printf '%s\n' "$owner" > "$lock_dir/owner" 2>/dev/null ||
     ! printf '%s\n' "$digest" > "$lock_dir/receipt.sha256" 2>/dev/null ||
     ! : > "$lock_dir/ready" 2>/dev/null; then
    rm -f -- "$receipt"
    cleanup_acquire
    printf '%s\n' "stack-runner-lock: falha ao registrar o lock" >&2
    exit 75
  fi

  completed=1
  exit 0
fi

# release
if [ ! -d "$lock_dir" ] || [ -L "$lock_dir" ]; then
  printf '%s\n' "stack-runner-lock: lock ausente para o destino: $destination" >&2
  exit 73
fi
if [ ! -f "$lock_dir/ready" ] || [ ! -f "$lock_dir/owner" ] ||
   [ ! -f "$lock_dir/receipt.sha256" ]; then
  printf '%s\n' "stack-runner-lock: lock incompleto; não é liberado automaticamente" >&2
  exit 73
fi

stored_owner=$(cat -- "$lock_dir/owner" 2>/dev/null) || {
  printf '%s\n' "stack-runner-lock: não foi possível ler o dono do lock" >&2
  exit 73
}
if [ "$stored_owner" != "$owner" ]; then
  printf '%s\n' "stack-runner-lock: liberação recusada: dono diferente" >&2
  exit 73
fi

if [ -L "$receipt" ] || [ ! -f "$receipt" ]; then
  printf '%s\n' "stack-runner-lock: comprovante ausente ou inválido" >&2
  exit 73
fi
token=$(cat -- "$receipt" 2>/dev/null) || {
  printf '%s\n' "stack-runner-lock: não foi possível ler o comprovante" >&2
  exit 73
}
case "$token" in
  ''|*[!0-9a-f]*)
    printf '%s\n' "stack-runner-lock: comprovante inválido" >&2
    exit 73
    ;;
esac
if [ "${#token}" -ne 64 ]; then
  printf '%s\n' "stack-runner-lock: comprovante inválido" >&2
  exit 73
fi

digest=$(printf '%s\n' "$token" | hash_stdin)
stored_digest=$(cat -- "$lock_dir/receipt.sha256" 2>/dev/null) || {
  printf '%s\n' "stack-runner-lock: não foi possível ler o comprovante do lock" >&2
  exit 73
}
if [ "$digest" != "$stored_digest" ]; then
  printf '%s\n' "stack-runner-lock: liberação recusada: comprovante diferente" >&2
  exit 73
fi

if ! rm -f -- "$lock_dir/ready" "$lock_dir/owner" "$lock_dir/receipt.sha256" 2>/dev/null ||
   ! rmdir -- "$lock_dir" 2>/dev/null; then
  printf '%s\n' "stack-runner-lock: falha ao remover o lock do destino: $destination" >&2
  exit 74
fi

rm -f -- "$receipt" 2>/dev/null || true
exit 0
