#!/usr/bin/env bash
# stack-install-lock.sh — lock persistente de instalação, único por destino.
#
# Contrato:
#   stack-install-lock.sh acquire <root-absoluto> <destino> <dono> <comprovante-absoluto>
#   stack-install-lock.sh release <root-absoluto> <destino> <dono> <comprovante-absoluto>
#   stack-install-lock.sh run    <root-absoluto> <destino> <dono> <comprovante-absoluto> \
#                                -- <comando> [argumentos...]
#
#   <root-absoluto>       Raiz compartilhada já provisionada no runner (a mesma
#                         entrada `runner-lock-root` do fluxo de stacks). É o
#                         domínio único dos locks de instalação: chamadores
#                         standard não inventam outro caminho de lock.
#   <destino>             ID canônico do destino de instalação. É a chave; não
#                         entram repositório, run, tentativa, workspace nem
#                         label do runner.
#   <dono>                Identidade do chamador (repositório, run_id e
#                         tentativa). Só o dono registrado libera.
#   <comprovante-absoluto> Arquivo exclusivo da execução, criado na aquisição
#                         com modo 0600 e exigido na liberação.
#   <comando> ...         Processo executado sob o lock em `run`, sem `eval`,
#                         em grupo de processos próprio.
#
# Garantias:
#   - O lock é o mesmo `stack-runner-lock.sh`: reaproveita `mkdir` atômico,
#     arquivo de dono e comprovante. Não existe lock paralelo ou independente.
#   - A chave é o destino. Dois chamadores standard no mesmo destino disputam o
#     mesmo lock, ainda que usem repositórios, runs ou retentativas diferentes.
#   - Se o lock estiver ocupado, a aquisição falha imediatamente (código 75),
#     antes do comando e, portanto, antes do preflight.
#   - `run` executa o comando em grupo de processos próprio. Ao terminar com
#     sucesso, com falha controlada ou ao receber INT/TERM/HUP, ele encerra o
#     grupo inteiro e espera a quiescência antes de liberar o próprio lock.
#     Subprocessos do comando não continuam mutando depois da liberação.
#   - Se o grupo não ficar quiescente dentro do limite (TERM e depois KILL), o
#     lock é mantido para intervenção manual; não há liberação otimista.
#   - Sinal antes da aquisição, durante a aquisição ou na janela de início do
#     comando sem PID registrado falha fechado: o lock não é liberado.
#   - Interrupção abrupta (por exemplo, SIGKILL) não executa a liberação: o lock
#     permanece e continua bloqueando. Não há TTL, expiração, `steal`, watchdog
#     nem remoção automática de órfão; a limpeza é decisão manual do operador.
#   - `acquire`/`release` existem para integração separada em steps nativos,
#     quando o comprovante precisa atravessar a fronteira do processo.
#
# Códigos de saída próprios:
#   64  uso inválido (ação, argumentos, separador ou comando ausente)
#   69  `stack-runner-lock.sh`/`sleep` ausente ou job control indisponível
#   75  usado também quando o grupo do comando não fica quiescente e o lock é
#       deliberadamente mantido
#   Os demais códigos vêm de `stack-runner-lock.sh` (64, 69, 73, 74, 75) ou do
#   comando em `run`. Em `run`, falha de liberação depois de comando concluído
#   é reportada e prevalece sobre o status do comando, porque o lock pode ter
#   permanecido.
#
# Este script não executa Docker, SSH, deploy nem ação de host: só orquestra o
# lock compartilhado e, em `run`, o comando explícito recebido.

set -u

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)
runner_lock="$script_dir/stack-runner-lock.sh"

usage_error() {
  printf '%s\n' "stack-install-lock: $1" >&2
  printf '%s\n' \
    "uso: $0 acquire|release <root-absoluto> <destino> <dono> <comprovante-absoluto>" >&2
  printf '%s\n' \
    "     $0 run <root-absoluto> <destino> <dono> <comprovante-absoluto> -- <comando> [argumentos...]" >&2
  exit 64
}

dependency_error() {
  printf '%s\n' "stack-install-lock: $1" >&2
  exit 69
}

require_runner_lock() {
  if [ ! -f "$runner_lock" ] || [ ! -r "$runner_lock" ]; then
    dependency_error "lock compartilhado ausente ou ilegível: $runner_lock"
  fi
}

if [ "$#" -lt 1 ]; then
  usage_error "ação é obrigatória"
fi

action=$1
shift

case "$action" in
  acquire|release)
    if [ "$#" -ne 4 ]; then
      usage_error "root, destino, dono e comprovante são obrigatórios"
    fi
    require_runner_lock
    # Mesma implementação e mesmos códigos do lock persistente do runner.
    exec "$runner_lock" "$action" "$1" "$2" "$3" "$4"
    ;;
  run)
    if [ "$#" -lt 5 ]; then
      usage_error "root, destino, dono, comprovante, -- e comando são obrigatórios"
    fi
    root=$1
    destination=$2
    owner=$3
    receipt=$4
    shift 4

    if [ "$1" != '--' ]; then
      usage_error "use -- antes do comando de run"
    fi
    shift
    if [ "$#" -eq 0 ]; then
      usage_error "comando de run é obrigatório"
    fi

    require_runner_lock
    sleep_bin=$(command -v sleep 2>/dev/null || true)
    if [ -z "$sleep_bin" ]; then
      dependency_error "sleep é necessário para confirmar a quiescência do grupo"
    fi

    released=0
    acquired=0
    spawn_pending=0
    child_pid=
    probe_pid=
    group_alive() {
      [ -n "$child_pid" ] || return 1
      kill -0 -- "-$child_pid" 2>/dev/null
    }
    wait_group_gone() {
      local attempts=$1
      local attempt=0
      while group_alive; do
        if [ "$attempt" -ge "$attempts" ]; then
          return 1
        fi
        "$sleep_bin" 0.1 2>/dev/null || return 1
        attempt=$((attempt + 1))
      done
      return 0
    }
    quiesce_group() {
      [ -n "$child_pid" ] || return 0
      if ! group_alive; then
        return 0
      fi
      kill -TERM -- "-$child_pid" 2>/dev/null || true
      if wait_group_gone 20; then
        return 0
      fi
      kill -KILL -- "-$child_pid" 2>/dev/null || true
      if wait_group_gone 20; then
        return 0
      fi
      return 1
    }
    release_own() {
      if [ "$released" -eq 1 ]; then
        return 0
      fi
      released=1
      "$runner_lock" release "$root" "$destination" "$owner" "$receipt"
    }

    on_signal() {
      local code=$1
      trap - INT TERM HUP
      if [ -n "$probe_pid" ]; then
        kill -TERM -- "-$probe_pid" 2>/dev/null || true
        wait "$probe_pid" 2>/dev/null || true
        probe_pid=
      fi
      if [ -z "$child_pid" ] && [ "$spawn_pending" -eq 1 ]; then
        printf '%s\n' \
          "stack-install-lock: lock mantido: sinal durante o início do comando no destino: $destination" >&2
        exit "$code"
      fi
      if [ -n "$child_pid" ]; then
        kill -TERM -- "-$child_pid" 2>/dev/null || true
        "$sleep_bin" 0.2 2>/dev/null || true
        kill -KILL -- "-$child_pid" 2>/dev/null || true
        wait "$child_pid" 2>/dev/null || true
      fi
      if ! quiesce_group; then
        printf '%s\n' \
          "stack-install-lock: lock mantido: grupo do comando não ficou quiescente no destino: $destination" >&2
        exit "$code"
      fi
      if [ "$acquired" -eq 1 ]; then
        if ! release_own >/dev/null 2>&1; then
          printf '%s\n' \
            "stack-install-lock: falha ao liberar o lock durante cancelamento do destino: $destination" >&2
        fi
      else
        printf '%s\n' \
          "stack-install-lock: sinal antes da aquisição confirmada; nenhum lock foi liberado no destino: $destination" >&2
        exit "$code"
      fi
      exit "$code"
    }

    trap 'on_signal 130' INT
    trap 'on_signal 143' TERM
    trap 'on_signal 129' HUP

    # Prova, antes de adquirir o lock, que o job control do bash isola o job
    # em um grupo próprio; sem isso não há como garantir a quiescência.
    set -m
    "$sleep_bin" 5 &
    probe_pid=$!
    set +m
    if [ -z "$probe_pid" ] || ! kill -0 -- "-$probe_pid" 2>/dev/null; then
      if [ -n "$probe_pid" ]; then
        kill -TERM "$probe_pid" 2>/dev/null || true
        wait "$probe_pid" 2>/dev/null || true
      fi
      dependency_error "job control do bash não isola o grupo do comando"
    fi
    kill -TERM -- "-$probe_pid" 2>/dev/null || true
    wait "$probe_pid" 2>/dev/null || true
    probe_pid=

    "$runner_lock" acquire "$root" "$destination" "$owner" "$receipt"
    acquire_status=$?
    if [ "$acquire_status" -ne 0 ]; then
      trap - INT TERM HUP
      exit "$acquire_status"
    fi
    acquired=1

    # O comando herda o mesmo isolamento para que o cancelamento alcance
    # também os subprocessos que ele criar.
    set -m
    spawn_pending=1
    "$@" &
    child_pid=$!
    spawn_pending=0
    set +m

    wait "$child_pid"
    command_status=$?

    if ! quiesce_group; then
      trap - INT TERM HUP
      printf '%s\n' \
        "stack-install-lock: comando terminou, mas o grupo não ficou quiescente; lock mantido no destino: $destination" >&2
      exit 75
    fi
    trap - INT TERM HUP

    release_own
    release_status=$?
    if [ "$release_status" -ne 0 ]; then
      printf '%s\n' \
        "stack-install-lock: comando terminou, mas o lock do destino não foi liberado: $destination" >&2
      exit "$release_status"
    fi

    exit "$command_status"
    ;;
  *)
    usage_error "ação inválida: use acquire, release ou run"
    ;;
esac
