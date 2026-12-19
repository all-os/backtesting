#!/usr/bin/env bash
set -Eeuo pipefail

INTERVAL="${1:-1}"
if [[ ! "$INTERVAL" =~ ^([0-9]+([.][0-9]*)?|[.][0-9]+)$ ]] \
  || ! awk -v interval="$INTERVAL" 'BEGIN { exit !(interval > 0) }'; then
  printf 'Uso: %s [intervalo_en_segundos]\n' "${0##*/}" >&2
  exit 2
fi

if [[ ! -r /proc/uptime ]]; then
  printf 'Error: este monitor requiere Linux y acceso a /proc.\n' >&2
  exit 1
fi

AGENT_BINARY="backtesting-agent"
CLOCK_TICKS="$(getconf CLK_TCK)"
MEM_TOTAL_KB="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo)"
declare -A previous_cpu=()
declare -A previous_start=()

find_agent_pids() {
  local executable pid

  for executable in /proc/[0-9]*/exe; do
    [[ -e "$executable" ]] || continue
    pid="${executable#/proc/}"
    pid="${pid%/exe}"
    executable="$(readlink "$executable" 2>/dev/null)" || continue
    [[ "${executable##*/}" == "$AGENT_BINARY" ]] && printf '%s\n' "$pid"
  done
}

trap 'printf "\nMonitor detenido.\n"; exit 0' INT TERM

while true; do
  read -r now _ < /proc/uptime
  pids=()
  mapfile -t pids < <(find_agent_pids)
  current_pids=()
  total_cpu=0
  total_rss=0
  cpu_samples=0

  if [[ -t 1 ]]; then
    printf '\033[H\033[2J'
  fi
  printf 'Uso de recursos de /agent — %s (actualización cada %ss)\n' \
    "$(date '+%Y-%m-%d %H:%M:%S')" "$INTERVAL"
  printf '%-9s %9s %11s %9s %11s %8s\n' \
    'PID' 'CPU %' 'RAM MiB' 'MEM %' 'VIRT MiB' 'HILOS'
  printf '%-9s %9s %11s %9s %11s %8s\n' \
    '---------' '---------' '-----------' '---------' '-----------' '--------'

  if ((${#pids[@]} == 0)); then
    printf 'No se encontró el proceso backtesting-agent; buscando...\n'
  else
    for pid in "${pids[@]}"; do
      stat_file="/proc/$pid/stat"
      status_file="/proc/$pid/status"
      [[ -r "$stat_file" && -r "$status_file" ]] || continue

      IFS= read -r stat_line < "$stat_file" || continue
      stat_fields=()
      stat_rest="${stat_line##*) }"
      read -r -a stat_fields <<< "$stat_rest"
      ((${#stat_fields[@]} > 19)) || continue

      # /proc/PID/stat starts its remaining fields at field 3 (state).
      start_ticks="${stat_fields[19]}"
      cpu_ticks=$((stat_fields[11] + stat_fields[12]))
      read -r rss_kb virtual_kb threads < <(
        awk '
          $1 == "VmRSS:"   { rss = $2 }
          $1 == "VmSize:"  { virtual = $2 }
          $1 == "Threads:" { threads = $2 }
          END { print rss + 0, virtual + 0, threads + 0 }
        ' "$status_file"
      )
      current_pids["$pid"]=1

      cpu_display='      --'
      if [[ "${previous_start[$pid]:-}" == "$start_ticks" \
        && -n "${previous_cpu[$pid]:-}" ]]; then
        elapsed="$(awk -v now="$now" -v before="${previous_time:-$now}" \
          'BEGIN { print now - before }')"
        cpu_display="$(awk -v current="$cpu_ticks" \
          -v previous="${previous_cpu[$pid]}" -v ticks="$CLOCK_TICKS" \
          -v elapsed="$elapsed" \
          'BEGIN {
            if (elapsed > 0) printf "%8.1f", 100 * (current - previous) / ticks / elapsed
            else printf "%8s", "--"
          }')"
        if [[ "$cpu_display" != *--* ]]; then
          total_cpu="$(awk -v total="$total_cpu" -v cpu="$cpu_display" \
            'BEGIN { print total + cpu }')"
          ((cpu_samples += 1))
        fi
      fi

      printf '%-9s %9s %11.1f %8.2f%% %11.1f %8s\n' \
        "$pid" "$cpu_display" \
        "$(awk -v value="$rss_kb" 'BEGIN { print value / 1024 }')" \
        "$(awk -v value="$rss_kb" -v total="$MEM_TOTAL_KB" \
          'BEGIN { if (total > 0) print 100 * value / total; else print 0 }')" \
        "$(awk -v value="$virtual_kb" 'BEGIN { print value / 1024 }')" \
        "$threads"

      total_rss=$((total_rss + rss_kb))
      previous_cpu["$pid"]="$cpu_ticks"
      previous_start["$pid"]="$start_ticks"
    done

    if ((${#current_pids[@]} > 1)); then
      if ((cpu_samples == 0)); then
        total_cpu_display='      --'
      else
        total_cpu_display="$(printf '%8.1f' "$total_cpu")"
      fi
      printf '%-9s %9s %11.1f %8.2f%%\n' \
        'TOTAL' "$total_cpu_display" \
        "$(awk -v value="$total_rss" 'BEGIN { print value / 1024 }')" \
        "$(awk -v value="$total_rss" -v total="$MEM_TOTAL_KB" \
          'BEGIN { if (total > 0) print 100 * value / total; else print 0 }')"
    fi
  fi

  for pid in "${!previous_cpu[@]}"; do
    if [[ -z "${current_pids[$pid]:-}" ]]; then
      unset 'previous_cpu[$pid]' 'previous_start[$pid]'
    fi
  done
  previous_time="$now"
  sleep "$INTERVAL"
done
