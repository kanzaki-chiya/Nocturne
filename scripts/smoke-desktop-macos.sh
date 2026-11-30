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
  actual=$("$work/pid-arch" "$pid")
  printf '%s: pid=%s arch=%s expected=%s\n' "$label" "$pid" "$actual" "$expected"
  [[ "$actual" == "$expected" ]]
}

smoke() {
  local expected=$1 screenshot=$2 pid deadline alive index
  local isolated_home="$work/home-$expected"
  mkdir "$isolated_home"
  NOCTURNE_HOME="$isolated_home" env -u NOCTURNE_NODE /usr/bin/arch "-$expected" "$binary" &
  shell_pid=$!
  shell_started=$(process_start "$shell_pid")
  sleep 20
  if ! same_process "$shell_pid" "$shell_started" "$binary"; then
    echo "No running $expected shell (PID $shell_pid)" >&2
    exit 1
  fi
  while read -r pid; do
    if [[ "$(ps -p "$pid" -o comm= || :)" == "$node" ]]; then
      nodes+=("$pid")
      node_starts+=("$(process_start "$pid")")
    fi
  done < <(pgrep -P "$shell_pid" || :)
  ((${#nodes[@]} > 0)) || { echo "No bundled Node child of $shell_pid" >&2; exit 1; }
  check_pid_arch shell "$shell_pid" "$expected"
  for pid in "${nodes[@]}"; do check_pid_arch bundled-node "$pid" "$expected"; done
  screencapture -x "$screenshot" || echo "screencapture unavailable ($expected)"
  if same_process "$shell_pid" "$shell_started" "$binary"; then kill -9 "$shell_pid"; fi
  wait "$shell_pid" 2>/dev/null || :
  shell_pid=''
  deadline=$((SECONDS + 10))
  while :; do
    alive=0
    for index in "${!nodes[@]}"; do
      if same_process "${nodes[$index]}" "${node_starts[$index]}" "$node"; then alive=1; fi
    done
    ((alive == 0)) && break
    ((SECONDS < deadline)) || { echo "Bundled Node outlived $expected shell" >&2; exit 1; }
    sleep 0.2
  done
  printf 'Bundled Node exited after %s shell stopped\n' "$expected"
  nodes=()
  node_starts=()
}

smoke arm64 "$shot"
smoke x86_64 "${shot%.png}-x86_64.png"
