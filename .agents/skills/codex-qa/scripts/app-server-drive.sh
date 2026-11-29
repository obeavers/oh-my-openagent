#!/usr/bin/env bash
# app-server-drive.sh - FIRST-PARTY codex QA: drive a real `codex app-server`
# turn against an ISOLATED CODEX_HOME + a LOCAL mock model, and read the
# structured notification stream. This is how you prove the omo plugin behaves
# in a live Codex session without scripting the TUI and without a real API call.
#
# Modes:
#   --self-test   Bare isolated home (no plugin). Proves the driver works: a
#                 turn runs and the assistant message comes back from the mock.
#                 Fast; no install.
#   --plugin      Install THIS repo's local omo build into the isolated home,
#                 then drive a turn and PROVE the plugin hooks fire by asserting
#                 hook/completed notifications for the expected events.
#                 Heavier (runs install-local).
#
# Options (any mode):
#   --prompt <text>    user message (default: "say hello"; --plugin defaults to
#                      "ulw: say hello" so the ultrawork userPromptSubmit hook fires)
#   --expect <ev,...>  hook eventNames that MUST complete (default in --plugin:
#                      "sessionStart,userPromptSubmit")
#   --keep             do not delete the isolated home (for inspection)
#
# The captured JSON summary IS the evidence; redirect it into .omo/evidence/.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$SCRIPT_DIR/lib/common.sh"

# Pin the lazycodex SessionStart auto-update hook inside the sandbox so a live
# drive never checks the network, runs a real updater, or writes the user's
# ~/.local/share/lazycodex state. Requires the installed plugin version.
cqa_pin_auto_update() {
  local version="$1"
  export LAZYCODEX_LATEST_VERSION="$version"
  export LAZYCODEX_AUTO_UPDATE_COMMAND=true
  export LAZYCODEX_RELEASE_NOTES_DISABLED=1
  export LAZYCODEX_AUTO_UPDATE_STATE_PATH="$CQA_HOME_ROOT/auto-update-state.json"
  export LAZYCODEX_AUTO_UPDATE_LOG_PATH="$CQA_HOME_ROOT/auto-update.log"
  export LAZYCODEX_AUTO_UPDATE_LOCK_PATH="$CQA_HOME_ROOT/auto-update.lock"
}

# Drop SSL_CERT_FILE / SSL_CERT_DIR when empty or pointing at an empty PEM so
# the app-server child does not fail TLS setup on a broken inherited value.
cqa_sanitize_ssl_env() {
  if [ -n "${SSL_CERT_FILE+x}" ] && { [ ! -f "$SSL_CERT_FILE" ] || [ ! -s "$SSL_CERT_FILE" ]; }; then
    unset SSL_CERT_FILE
  fi
  if [ -n "${SSL_CERT_DIR+x}" ] && { [ ! -d "$SSL_CERT_DIR" ] || [ -z "$(ls -A "$SSL_CERT_DIR" 2>/dev/null)" ]; }; then
    unset SSL_CERT_DIR
  fi
}

cqa_drive() {
  local plugin="$1" prompt="$2" expect="$3"
  cqa_require codex node jq || return 1
  cqa_guard_real_home
  cqa_mk_isolated_home || return 1
  if [ "$plugin" = "1" ]; then
    cqa_log "installing local omo build into $CODEX_HOME (this builds the plugin)..."
    if ! cqa_install_local_omo; then
      cqa_log "install failed; tail:"; tail -20 "$CQA_HOME_ROOT/install.log" >&2 2>/dev/null
      return 1
    fi
    grep -q 'omo@sisyphuslabs' "$CODEX_HOME/config.toml" || { cqa_fail "omo not enabled in isolated config.toml"; return 1; }
    local version
    local manifests=("$CODEX_HOME/plugins/cache/sisyphuslabs/omo"/*/.codex-plugin/plugin.json)
    if [ "${#manifests[@]}" -ne 1 ] || ! version="$(jq -er '.version | strings | select(length > 0)' "${manifests[0]}")"; then
      cqa_fail "expected one installed omo manifest with a version under $CODEX_HOME/plugins/cache"
      return 1
    fi
    cqa_pin_auto_update "$version"
  fi
  cqa_sanitize_ssl_env
  cqa_start_mock || return 1
  local out
  out="$(EXPECT_HOOK="$expect" PROMPT="$prompt" DEADLINE_MS="${DEADLINE_MS:-90000}" \
    node "$SCRIPT_DIR/lib/app-server-client.mjs")"
  local rc=$?
  printf '%s\n' "$out"
  cqa_assert_real_home_unchanged || rc=1
  if [ "$rc" -eq 0 ]; then
    cqa_pass "app-server turn completed; assistant text: $(printf '%s' "$out" | jq -r '.assistantText')"
    [ -n "$expect" ] && cqa_pass "hooks fired: $(printf '%s' "$out" | jq -r '[.hooks[]|select(.method=="hook/completed")|.eventName]|unique|join(", ")')"
  else
    cqa_log "missing hooks: $(printf '%s' "$out" | jq -rc '.missingHooks? // []')"
  fi
  return "$rc"
}

MODE="--self-test"; PROMPT=""; EXPECT=""; KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --self-test|--plugin) MODE="$1"; shift ;;
    --prompt) PROMPT="$2"; shift 2 ;;
    --expect) EXPECT="$2"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,33p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) cqa_log "unknown option: $1"; shift ;;
  esac
done

if [ "$KEEP" = "1" ]; then trap - EXIT; fi

if [ "$MODE" = "--plugin" ]; then
  cqa_drive 1 "${PROMPT:-ulw: say hello}" "${EXPECT:-sessionStart,userPromptSubmit}"
else
  cqa_drive 0 "${PROMPT:-say hello}" "$EXPECT"
fi
exit $?
