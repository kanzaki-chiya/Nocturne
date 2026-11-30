#!/bin/bash
set -euo pipefail

app=${1:?expected absolute path to Nocturne.app}
shot=${2:?expected screenshot path}
binary="$app/Contents/MacOS/nocturne-desktop"
node="$app/Contents/Resources/node/node"
[[ -x "$binary" && -x "$node" ]]
work=$(mktemp -d)
shell_pid=''
shell_started=''
nodes=()
node_starts=()

process_start() {
  LC_ALL=C ps -p "$1" -o lstart= || :
}

same_process() {
  local pid=$1 started=$2 executable=$3
  [[ -n "$started" && "$(process_start "$pid")" == "$started" &&
    "$(ps -p "$pid" -o comm= || :)" == "$executable" ]]
}

cleanup() {
  local index
  if [[ -n "$shell_pid" ]] && same_process "$shell_pid" "$shell_started" "$binary"; then
    kill -9 "$shell_pid" 2>/dev/null || :
    wait "$shell_pid" 2>/dev/null || :
  fi
  for index in "${!nodes[@]}"; do
    if same_process "${nodes[$index]}" "${node_starts[$index]}" "$node"; then
      kill -9 "${nodes[$index]}" 2>/dev/null || :
    fi
  done
  rm -rf -- "$work"
}
trap cleanup EXIT

find "$app" -type f -print0 > "$work/files"
macho_count=0
while IFS= read -r -d '' path; do
  kind=$(file -b "$path")
  if [[ "$kind" != Mach-O* && "$path" != "$binary" && "$path" != "$node" ]]; then continue; fi
  archs=$(lipo -archs "$path")
  if [[ " $archs " != *" arm64 "* || " $archs " != *" x86_64 "* ]]; then
    printf 'Missing arm64 or x86_64 slice: %s (%s)\n' "$path" "$archs" >&2
    exit 1
  fi
  printf 'Mach-O: %s (%s)\n' "$path" "$archs"
  ((macho_count += 1))
done < "$work/files"
((macho_count >= 2))

# proc_pidinfo reports the selected Mach-O CPU type of the requested PID, including under Rosetta.
xcrun clang -Wall -Wextra -Werror -x c -o "$work/pid-arch" - <<'C'
#include <libproc.h>
#include <mach/machine.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/proc_info.h>

int main(int argc, char **argv) {
    if (argc != 2) return 1;
    int pid = atoi(argv[1]);
    struct proc_archinfo info;
    int size = (int)sizeof(info);
    if (proc_pidinfo(pid, PROC_PIDARCHINFO, 0, &info, size) != size) {
        fprintf(stderr, "Cannot read architecture for PID %d\n", pid);
        return 1;
    }
    switch (info.p_cputype) {
        case CPU_TYPE_ARM64: puts("arm64"); break;
        case CPU_TYPE_X86_64: puts("x86_64"); break;
        default: printf("unknown (%d)\n", info.p_cputype); break;
    }
    return 0;
}
C

check_pid_arch() {
  local label=$1 pid=$2 expected=$3 actual
  actual=$("$work/pid-arch" "$pid") || return 1
  printf '%s: pid=%s arch=%s expected=%s\n' "$label" "$pid" "$actual" "$expected"
  [[ "$actual" == "$expected" ]]
}

process_tree() {
  local root=$1
  LC_ALL=C ps -axww -o pid,ppid,lstart,comm | awk -v root="$root" '
    NR == 1 { print; next }
    {
      row[$1] = $0
      sibling[$1] = child[$2]
      child[$2] = $1
    }
    END {
      queue[1] = root
      count = 1
      for (i = 1; i <= count; i++) {
        pid = queue[i]
        if (pid in row) print row[pid]
        for (id = child[pid]; id != ""; id = sibling[id]) queue[++count] = id
      }
    }
  '
}

smoke_failure() {
  local expected=$1 reason=$2 rosetta_status=0 log
  local isolated_home="$work/home-$expected"
  {
    printf '%s\n' "$reason"
    /usr/bin/arch -x86_64 /usr/bin/true >/dev/null 2>&1 || rosetta_status=$?
    printf 'arch -x86_64 /usr/bin/true exit code: %s\n' "$rosetta_status"
    if [[ -n "$shell_pid" ]]; then
      printf 'Process tree for shell PID %s:\n' "$shell_pid"
      process_tree "$shell_pid" || :
    fi
    if [[ -f "$work/tree-before-stop" ]]; then
      printf 'Process tree before stopping the shell:\n'
      cat "$work/tree-before-stop"
    fi
    printf 'Last 200 lines of shell-%s.log:\n' "$expected"
    tail -n 200 "$work/shell-$expected.log" || :
    printf 'Isolated Nocturne home (depth 3):\n'
    find "$isolated_home" -maxdepth 3 \( -iname '*token*' -o -iname '*oauth*' -o \
      -iname '*credential*' -o -iname '*auth*' -o -name '.env' -o -name 'providers.json' -o \
      -name 'remote.json' -o -name 'grants' -o -name 'history.jsonl' -o -name 'magpie.json' \) \
      -prune -o -print || :
    if [[ -d "$isolated_home/logs" && ! -L "$isolated_home/logs" ]]; then
      for log in "$isolated_home"/logs/debug-*.jsonl; do
        [[ -f "$log" && ! -L "$log" ]] || continue
        printf 'Last 200 lines of %s:\n' "${log##*/}"
        tail -n 200 "$log" || :
      done
    fi
  } >&2
  exit 1
}

smoke() {
  local expected=$1 screenshot=$2 pid deadline alive index tree started args version warm_up_started
  local isolated_home="$work/home-$expected"
  local shell_log="$work/shell-$expected.log"
  mkdir "$isolated_home"
  # The shell's Node probe times out after 5 seconds, which Rosetta may exceed on first translation.
  warm_up_started=$SECONDS
  version=$(/usr/bin/arch "-$expected" "$node" --version 2>"$shell_log") ||
    smoke_failure "$expected" "Bundled Node --version failed under $expected"
  printf 'bundled-node warm-up (%s): %s in %ss\n' "$expected" "$version" "$((SECONDS - warm_up_started))"
  NOCTURNE_HOME="$isolated_home" NOCTURNE_DEBUG=1 env -u NOCTURNE_NODE -u NOCTURNE_DEBUG_FILE \
    /usr/bin/arch "-$expected" "$binary" >>"$shell_log" 2>&1 &
  shell_pid=$!
  shell_started=$(process_start "$shell_pid")
  deadline=$((SECONDS + 180))
  while :; do
    if [[ -z "$shell_started" || "$(process_start "$shell_pid")" != "$shell_started" ]]; then
      smoke_failure "$expected" "No running $expected shell (PID $shell_pid)"
    fi
    tree=$(process_tree "$shell_pid") || smoke_failure "$expected" "Unable to read the shell process tree"
    while read -r pid _; do
      [[ "$pid" == "$shell_pid" || "$pid" == PID ]] && continue
      started=$(process_start "$pid")
      same_process "$pid" "$started" "$node" || continue
      # The WebView first runs this same executable to probe its Node version.
      args=$(ps -ww -p "$pid" -o args=) || continue
      [[ "$args" == *' --version' ]] && continue
      same_process "$pid" "$started" "$node" || continue
      nodes+=("$pid")
      node_starts+=("$started")
    done <<< "$tree"
    [[ -n "${nodes[0]-}" ]] && break
    ((SECONDS < deadline)) || smoke_failure "$expected" "No bundled Node descendant of $shell_pid after 180 seconds"
    sleep 1
  done
  same_process "$shell_pid" "$shell_started" "$binary" ||
    smoke_failure "$expected" "No running $expected shell (PID $shell_pid)"
  check_pid_arch shell "$shell_pid" "$expected" ||
    smoke_failure "$expected" "Unexpected shell architecture for PID $shell_pid"
  for pid in "${nodes[@]}"; do
    check_pid_arch bundled-node "$pid" "$expected" ||
      smoke_failure "$expected" "Unexpected bundled Node architecture for PID $pid"
  done
  screencapture -x "$screenshot" || echo "screencapture unavailable ($expected)"
  process_tree "$shell_pid" > "$work/tree-before-stop" || :
  if same_process "$shell_pid" "$shell_started" "$binary"; then
    kill -9 "$shell_pid" || smoke_failure "$expected" "Unable to stop $expected shell (PID $shell_pid)"
  fi
  wait "$shell_pid" 2>/dev/null || :
  deadline=$((SECONDS + 10))
  while :; do
    alive=0
    for index in "${!nodes[@]}"; do
      if same_process "${nodes[$index]}" "${node_starts[$index]}" "$node"; then alive=1; fi
    done
    ((alive == 0)) && break
    ((SECONDS < deadline)) || smoke_failure "$expected" "Bundled Node outlived $expected shell"
    sleep 0.2
  done
  printf 'Bundled Node exited after %s shell stopped\n' "$expected"
  rm -f -- "$work/tree-before-stop"
  shell_pid=''
  nodes=()
  node_starts=()
}

smoke arm64 "$shot"
smoke x86_64 "${shot%.png}-x86_64.png"
