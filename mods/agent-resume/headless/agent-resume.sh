#!/bin/bash
# Shipped in the herdr-glass pack at mods/agent-resume/headless/agent-resume.sh
# and installed with the mod; Linux's herdr-glass-agent-resume.path unit runs it.
# Resumes Claude sessions in herdr-core terminals that came back from a reboot as a bare shell.
# herdr-core keeps a terminal across a reboot but restarts it as a fresh shell, and the Claude
# statusline's claude.* labels survive only when the session died from a signal (see
# hc-session-end.sh), so a labelled shell is a session to resume. This does what the herdr-glass
# agent-resume mod does, without needing an app window, so it can run at login.
# Rules shared with the mod: the id must be a UUID, a session already running in another
# terminal is never resumed, the resume line is typed into the terminal's own shell, and a
# herdr-spawn lane gets back the LANE_* variables its lane_mode and lane_of labels record and
# the brief its goal_id label names.
set -euo pipefail

wait_s="${HERDR_RESUME_WAIT_S:-60}"
gap_s="${HERDR_RESUME_GAP_S:-3}"
dry_run=0
for arg in "$@"; do
  case $arg in
    --dry-run) dry_run=1 ;;
    *) printf 'usage: %s [--dry-run]\n' "$0" >&2; exit 2 ;;
  esac
done

command -v hc >/dev/null 2>&1 || exit 0

log() { printf '%s\n' "$*"; }

# `hc ls --json` only summarises; the foreground and labels come from `hc get`.
# Remote machines' terminals ("machine/t7") belong to their own core.
local_addresses() { hc ls --json | jq -r '.terminals[].address | select(contains("/") | not)'; }

snapshot() {
  local addr
  while IFS= read -r addr; do hc get "$addr" --json || true; done < <(local_addresses) | jq -s '.'
}

hc server status >/dev/null 2>&1 || hc server start >/dev/null

# Right after the core starts, terminals may not have reported a foreground yet.
terminals=$(snapshot)
for ((waited = 0; waited < wait_s; waited++)); do
  jq -e 'all(.[]; .foreground != null)' <<<"$terminals" >/dev/null && break
  sleep 1
  terminals=$(snapshot)
done

# One tab-separated row per labelled terminal: address, verdict, session, lane variables, goal, dir.
# read merges empty tab-separated fields, so no lane or goal is "-" and only the last field may be empty.
# Another session opened later in a lane's terminal keeps the lane's labels but not the session name
# herdr-spawn gave the lane, and gets no goal.
# A terminal needs resuming when its foreground is its own shell; any other foreground carrying the
# label, or the id in its argv, means the session is already alive somewhere. The pids tell the
# terminal's shell from the shell of a wrapper script that runs Claude.
plan() { jq -r '
  def shell: .foreground.pid == .pid
    and ((.foreground.name // "") | IN("zsh", "bash", "sh", "dash", "fish", "nu", "ksh", "tcsh"));
  def session: .labels["claude.session"] // "";
  def lane: .labels | if (.lane_mode // "" | IN("unit", "driver", "orchestrator"))
      and (.lane_of // "" | test("\\A[A-Za-z0-9][A-Za-z0-9_:.-]*\\z"))
    then "LANE_MODE=\(.lane_mode) LANE_COORDINATOR=\(.lane_of)" else "-" end;
  ([.[] | select(.foreground != null and (shell | not)) | session, .foreground.argv[]]) as $busy
  | .[] | select(session != "" and .state == "live")
  | session as $id
  | [.address,
     (if ($id | test("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$") | not) then "skip:invalid session id"
      elif .foreground == null then "skip:no foreground yet"
      elif (shell | not) then "skip:\(.foreground.name) is running"
      elif $busy | index($id) then "skip:session already running elsewhere"
      else "resume" end),
     $id,
     lane,
     (if lane != "-" and (.labels.goal_id // "" | test("\\Ag\\.[A-Za-z0-9]{12}\\z"))
        and (.name // "") != "" and .labels["claude.title"] == "lane-" + (.name | ltrimstr("lane-"))
      then .labels.goal_id else "-" end),
     (.labels["claude.dir"] // "" | if test("[[:cntrl:]]") then "" else . end)]
  | @tsv'; }
rows=$(plan <<<"$terminals")

quote() { local s=${1//\'/\'\\\'\'}; printf "'%s'" "$s"; }

declare -A seen=()
first=1
while IFS=$'\t' read -r addr verdict session lane goal dir; do
  [[ -n $addr ]] || continue
  if [[ $verdict == skip:* ]]; then
    log "skip $addr: ${verdict#skip:}"
    continue
  fi
  if [[ -n ${seen[$session]:-} ]]; then
    log "skip $addr: session $session already resumed in ${seen[$session]}"
    continue
  fi
  seen[$session]=$addr
  # The braces stay literal: the terminal's shell expands HERDR_CLAUDE_BIN, not this script.
  line="\${HERDR_CLAUDE_BIN:-claude} --resume $session"
  [[ $lane == - ]] || line="$lane $line"
  # Claude rebuilds the system prompt from its launch options at each compaction, so without this
  # the lane loses its brief at the next one. Claude does not start when the file is missing.
  brief="${XDG_STATE_HOME:-$HOME/.local/state}/herdr-spawn/goals/$goal/brief.md"
  [[ $goal != - && -s $brief && -r $brief ]] && line+=" --append-system-prompt-file $(quote "$brief")"
  [[ -n $dir && -d $dir ]] && line="cd $(quote "$dir") && $line"
  if ((dry_run)); then
    log "would resume $addr: $line"
    continue
  fi
  ((first)) || sleep "$gap_s"
  first=0
  # The app's mod resumes the same sessions meanwhile, and a second line would reach Claude as a message.
  # A failed read says nothing about the session, so look again before giving it up.
  for _ in 1 2 3; do
    now=$'\n'$(snapshot | plan) || now=
    [[ $now == *$'\n'"$addr"$'\t'* ]] && break
    sleep 1
  done
  if [[ $now != *$'\n'"$addr"$'\tresume\t'"$session"$'\t'* ]]; then
    log "skip $addr: no longer a bare shell with session $session"
    continue
  fi
  if hc send "$addr" "$line" >/dev/null; then
    log "resumed $addr: $line"
  else
    log "failed to resume $addr"
  fi
done <<<"$rows"
