#!/usr/bin/env bash
# stack-target-lock.sh — wrapper genérico de exclusão no destino.
#
# Contrato:
#   stack-target-lock.sh <lock-absoluto> [--] <comando> [argumentos...]
#
#   <lock-absoluto>  Caminho absoluto do arquivo de lock. O mesmo caminho
#                    define o escopo: chamadas com o mesmo lock não se
#                    sobrepõem. O arquivo é criado se necessário; o diretório
#                    pai precisa existir.
#   [--]             Separador opcional; não faz parte do comando.
#   <comando> ...    Callback explícito executado sob o lock, com os
#                    argumentos originais preservados. Não há eval.
#
# Garantias:
#   - O lock é exclusivo e não bloqueante. Se já estiver ocupado, a chamada
#     falha sem executar o callback (fail closed).
#   - O lock permanece durante todo o callback. O futuro instalador deve
#     encadear check final e aplicação numa única chamada deste wrapper para
#     mantê-los no mesmo escopo de exclusão.
#   - Se flock não estiver disponível ou o arquivo de lock não puder ser
#     aberto/adquirido, o callback não é executado (fail closed).
#   - O status de saída do callback é propagado. O lock é liberado quando o
#     wrapper termina, por saída normal ou sinal.
#
# Códigos de saída próprios:
#   64  uso inválido (lock relativo/ausente ou comando ausente)
#   69  flock não encontrado
#   75  lock indisponível (não abriu ou já estava ocupado)
#   Os demais códigos vêm do callback.
#
# O wrapper não executa Docker, SSH, deploy nem ação de host por conta própria:
# apenas o comando explícito recebido.

set -u

usage_error() {
  printf '%s\n' "stack-target-lock: $1" >&2
  printf '%s\n' \
    "uso: $0 <lock-absoluto> [--] <comando> [argumentos...]" >&2
  exit 64
}

lock_unavailable() {
  printf '%s\n' "stack-target-lock: $1" >&2
  exit 75
}

if [ "$#" -lt 2 ]; then
  usage_error "lock absoluto e comando são obrigatórios"
fi

lock_path=$1
shift

case "$lock_path" in
  /*) ;;
  *) usage_error "o caminho do lock precisa ser absoluto" ;;
esac

if [ "$#" -gt 0 ] && [ "$1" = "--" ]; then
  shift
fi

if [ "$#" -eq 0 ]; then
  usage_error "comando é obrigatório"
fi

flock_bin=$(command -v flock 2>/dev/null || true)
if [ -z "$flock_bin" ]; then
  printf '%s\n' "stack-target-lock: flock não encontrado" >&2
  exit 69
fi

# Abre o arquivo de lock antes de adquirir. Falha aqui também é fail closed.
if ! { exec {lock_fd}>>"$lock_path"; } 2>/dev/null; then
  lock_unavailable "não foi possível abrir o arquivo de lock: $lock_path"
fi

if ! "$flock_bin" -n "$lock_fd"; then
  lock_unavailable "lock ocupado: $lock_path"
fi

"$@"
status=$?
exit "$status"
