#!/bin/sh
# The only code that runs agy, so the bar and the Linux quota helpers share one saved reading and one
# pace. Without an argument it runs agy when a run is due, then prints the saved state; "saved" only
# prints it. POSIX sh for Linux, macOS and Git for Windows.
NOT_INSTALLED=127
OK_WAIT_S=600
MAX_WAIT_S=3600
TICK_SLACK_S=30
CLOCK_SKEW_S=60
VERSION_DEADLINE_S=15
USAGE_DEADLINE_S=${HERDR_USAGE_AGY_DEADLINE_S:-60}
TERM_GRACE_ROUNDS=5
MAX_REPORT_BYTES=65536

umask 077
dir=${XDG_STATE_HOME:-$HOME/.local/state}/herdr-agy-usage
state=$dir/state
lock=$dir/lock
pid=''
tmp=''
work=''

find_agy() {
  if [ -n "$HERDR_USAGE_AGY_BIN" ]; then
    command -v "$HERDR_USAGE_AGY_BIN"
    return
  fi
  command -v agy && return
  for candidate in "$HOME/.local/bin/agy" /opt/homebrew/bin/agy /usr/local/bin/agy \
    "${LOCALAPPDATA:+$LOCALAPPDATA/agy/bin/agy.exe}"; do
    if [ -f "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return
    fi
  done
  return 1
}

# A plain decimal that shell arithmetic reads as written.
number() {
  case $1 in
    0) ;;
    '' | 0* | *[!0-9]* | ?????????????*) return 1 ;;
  esac
}

# A missing or unreadable state, or a corrupt first line, is no state. One open reads both parts, so
# a replacement in between cannot mix them.
load() {
  attempted=0 failures=0 outcome=pending observed=0 report=''
  [ -f "$state" ] || return 0
  { IFS= read -r meta && body=$(cat); } <"$state" || return 0
  read -r a f o s extra <<META
$meta
META
  number "$a" && number "$f" && number "$s" && [ -z "$extra" ] || return 0
  case $o in
    ok | failed | signed-out | unsupported) ;;
    *) return 0 ;;
  esac
  attempted=$a failures=$f outcome=$o observed=$s report=$body
}

print_state() {
  load
  printf '{"attemptedAt":%s,"outcome":"%s","observedAt":%s,"report":%s}\n' \
    "$attempted" "$outcome" "$observed" "${report:-null}"
}

save() {
  tmp=$(mktemp "$dir/state.XXXXXX") || return 1
  {
    printf '%s %s %s %s\n' "$attempted" "$failures" "$outcome" "$observed" &&
      { [ -z "$report" ] || printf '%s\n' "$report"; }
  } >"$tmp" && mv -f "$tmp" "$state"
}

wait_s() {
  case $outcome in
    ok) echo "$OK_WAIT_S" ;;
    failed)
      seconds=$OK_WAIT_S n=1
      while [ "$n" -lt "$failures" ] && [ "$seconds" -lt "$MAX_WAIT_S" ]; do
        seconds=$((seconds * 2)) n=$((n + 1))
      done
      [ "$seconds" -lt "$MAX_WAIT_S" ] || seconds=$MAX_WAIT_S
      echo "$seconds"
      ;;
    *) echo "$MAX_WAIT_S" ;;
  esac
}

due() {
  [ "$outcome" != pending ] || return 0
  now=$(date +%s)
  [ "$attempted" -le $((now + CLOCK_SKEW_S)) ] || return 0
  [ $((now - attempted)) -ge $(($(wait_s) - TICK_SLACK_S)) ]
}

take_lock() {
  mkdir "$lock" 2>/dev/null && return
  # A run ends well within this, so an older lock was left by a killed one.
  [ -n "$(find "$lock" -prune -mmin +3 2>/dev/null)" ] || return 1
  rmdir "$lock" 2>/dev/null
  mkdir "$lock" 2>/dev/null
}

cleanup() {
  [ -z "$pid" ] || kill -9 "$pid" 2>/dev/null
  [ -z "$tmp" ] || rm -f "$tmp"
  [ -z "$work" ] || rm -rf "$work"
  rmdir "$lock" 2>/dev/null
}

stop_agy() {
  kill "$pid" 2>/dev/null
  n=0
  while [ "$n" -lt "$TERM_GRACE_ROUNDS" ] && kill -0 "$pid" 2>/dev/null; do
    sleep 0.2
    n=$((n + 1))
  done
  kill -9 "$pid" 2>/dev/null
  wait "$pid" 2>/dev/null
  pid=''
}

# Runs agy with a deadline and with no input, display or browser, so it cannot start an interactive
# sign-in. The MSYS settings keep Git for Windows from rewriting "/usage" into a path, which agy
# would send to a model.
run_agy() {
  limit=$1
  shift
  cwd=$(mktemp -d "$work/cwd.XXXXXX") || return 1
  (
    cd "$cwd" || exit 1
    unset DISPLAY WAYLAND_DISPLAY
    PATH=$work/bin:$PATH
    BROWSER=/bin/false
    AGY_CLI_DISABLE_AUTO_UPDATE=true
    MSYS_NO_PATHCONV=1
    MSYS2_ARG_CONV_EXCL='*'
    export PATH BROWSER AGY_CLI_DISABLE_AUTO_UPDATE MSYS_NO_PATHCONV MSYS2_ARG_CONV_EXCL
    exec "$bin" "$@"
  ) </dev/null >"$work/out" 2>"$work/err" &
  pid=$!
  end=$(($(date +%s) + limit))
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$(date +%s)" -ge "$end" ]; then
      stop_agy
      return 1
    fi
    sleep 0.2
  done
  wait "$pid"
  status=$?
  pid=''
  return "$status"
}

# /usage reports without a model turn from 1.1.11; an older agy would send it to a model.
version_supported() {
  version=$(sed -n '1s/^[[:space:]]*\([0-9][0-9]*\)\.\([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2 \3/p' "$work/out")
  read -r major minor patch <<VERSION
$version
VERSION
  [ -n "$patch" ] || return 1
  [ "$major" -gt 1 ] && return
  [ "$major" -eq 1 ] || return 1
  [ "$minor" -gt 1 ] || { [ "$minor" -eq 1 ] && [ "$patch" -ge 11 ]; }
}

reports() {
  grep -Eq "$1" "$work/line"
}

# Turns the recorded failed attempt into what agy answered; only success replaces the report.
ask_agy() {
  run_agy "$VERSION_DEADLINE_S" --version || return 0
  if ! version_supported; then
    outcome=unsupported
    return 0
  fi
  run_agy "$USAGE_DEADLINE_S" -p /usage --output-format json
  status=$?
  tr '\n\r\t' '   ' <"$work/out" >"$work/line"
  if reports '"num_turns":[[:space:]]*-?[1-9]'; then
    outcome=unsupported
  elif [ "$status" -eq 0 ] && [ $(($(wc -c <"$work/out"))) -le "$MAX_REPORT_BYTES" ] &&
    reports '"status":[[:space:]]*"SUCCESS"' &&
    reports '"num_turns":[[:space:]]*0[[:space:]]*([,}]|$)' &&
    reports '"name":[[:space:]]*"usage"'; then
    outcome=ok failures=0 observed=$(date +%s) report=$(cat "$work/out")
  elif grep -Eiq 'authenticat|sign[ -]?in|log[ -]?in|unauthorized' "$work/out" "$work/err"; then
    outcome=signed-out
  fi
}

attempt() {
  # Saved before the run, so a killed one still counts.
  attempted=$(date +%s) failures=$((failures + 1)) outcome=failed
  save || exit 1
  work=$(mktemp -d "${TMPDIR:-/tmp}/herdr-agy-usage.XXXXXX") || exit 1
  # Absolute and without a drive letter, as it goes into PATH and agy runs elsewhere.
  work=$(cd "$work" && pwd) || exit 1
  mkdir "$work/bin" || exit 1
  for opener in open xdg-open; do
    printf '#!/bin/sh\nexit 1\n' >"$work/bin/$opener" && chmod 700 "$work/bin/$opener" || exit 1
  done
  ask_agy
  save || exit 1
}

mode=${1-}
if [ "$mode" != saved ]; then
  bin=$(find_agy) || exit "$NOT_INSTALLED"
  case $bin in
    /* | ?:*) ;;
    *) bin=$PWD/$bin ;;
  esac
fi

if [ -L "$dir" ] || [ -L "$state" ] || { [ -e "$state" ] && [ ! -f "$state" ]; }; then
  echo "agy-usage: refusing an unsafe state directory or file" >&2
  exit 1
fi

if [ "$mode" != saved ]; then
  mkdir -p "$dir" || exit 1
  load
  if due && take_lock; then
    trap cleanup EXIT
    trap 'exit 1' HUP INT TERM
    # Another run may have finished since the first look.
    load
    if due; then attempt; fi
  fi
fi
print_state
