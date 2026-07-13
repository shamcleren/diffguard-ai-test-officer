#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT_DIR"

PR_URL="${DIFFGUARD_PR_URL:-https://github.com/TencentBlueKing/bk-aidev/pull/1684}"
OFFLINE_OUT="${DIFFGUARD_ACCEPT_OFFLINE_OUT:-reports/pr-1684-offline}"
LIVE_OUT="${DIFFGUARD_ACCEPT_OUT:-reports/pr-1684}"
RUN_OFFLINE="${DIFFGUARD_ACCEPT_OFFLINE:-1}"
RUN_LIVE="${DIFFGUARD_ACCEPT_LIVE:-0}"
LIVE_REQUIRED="${DIFFGUARD_ACCEPT_LIVE_REQUIRED:-0}"
LIVE_RUNTIME="${DIFFGUARD_ACCEPT_RUNTIME:-codebuddy-acp}"

if [[ "$RUN_OFFLINE" == "1" ]]; then
  echo "[accept] PR#1684 offline-runtime dry-run -> $OFFLINE_OUT"
  echo "[accept] This disables ACP/LLM and does not execute generated tests; PR metadata/diff collection remains read-only."
  npm run agent -- run \
    --pr-url "$PR_URL" \
    --contract auto \
    --mode dry-run \
    --llm off \
    --runtime off \
    --browser-mock allow \
    --out "$OFFLINE_OUT"
fi

if [[ "$RUN_LIVE" == "1" ]]; then
  codebuddy_command="${CODEBUDDY_COMMAND:-codebuddy}"
  executable_available=0
  if [[ "$codebuddy_command" == */* ]]; then
    [[ -x "$codebuddy_command" ]] && executable_available=1
  elif command -v "$codebuddy_command" >/dev/null 2>&1; then
    executable_available=1
  fi

  if [[ "$LIVE_RUNTIME" == "codebuddy-acp" && "$executable_available" != "1" ]]; then
    message="[accept] SKIP live ACP/execute: CodeBuddy executable '$codebuddy_command' was not found (set CODEBUDDY_COMMAND or install codebuddy)."
    echo "$message"
    if [[ "$LIVE_REQUIRED" == "1" ]]; then
      exit 2
    fi
  else
    live_ci_args=()
    if [[ "$LIVE_REQUIRED" == "1" ]]; then
      live_ci_args+=(--ci)
    fi
    if [[ "$LIVE_RUNTIME" == "codebuddy-acp" ]]; then
      echo "[accept] CodeBuddy permission requests remain deny-by-default; generated files stay under the workspace jail."
    else
      echo "[accept] Runtime '$LIVE_RUNTIME' selected; runtime factory owns CodeBuddy/API fallback and required-mode checks."
    fi
    echo "[accept] PR#1684 live $LIVE_RUNTIME execute -> $LIVE_OUT"
    DIFFGUARD_LIVE_CODEBUDDY=1 npm run agent -- run \
      --pr-url "$PR_URL" \
      --contract auto \
      --mode execute \
      --runtime "$LIVE_RUNTIME" \
      --browser-mock allow \
      --out "$LIVE_OUT" \
      "${live_ci_args[@]}"
  fi
fi

echo "[accept] complete: offline=$RUN_OFFLINE live=$RUN_LIVE"
