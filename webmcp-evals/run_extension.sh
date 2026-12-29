#!/bin/bash
# Copyright 2026 Google LLC
# SPDX-License-Identifier: Apache-2.0

set -e

if [ "$CI" != "true" ]; then
  echo "📦 Installing dependencies and building project..."
  npm ci
  npm run build
  echo
fi

TARGET="${1}"
VERBOSE_FLAG=""

if [ "${2}" = "-v" ] || [ "${2}" = "--verbose" ]; then
  VERBOSE_FLAG="-v"
fi

CHROME_CHANNEL_FLAG=""
if [ -n "$CHROME_CHANNEL" ]; then
  CHROME_CHANNEL_FLAG="--chrome-channel $CHROME_CHANNEL"
fi

HEADLESS_FLAG=""
if [ "$HEADLESS" = "true" ]; then
  HEADLESS_FLAG="--headless"
fi

SIDEPANEL_EXTENSION_DIR="./test/fixtures/extension"
POPUP_EXTENSION_DIR="./test/fixtures/popup-extension"
ALL_TARGETS=("doors" "pizza" "pizza-simulate" "popup-pizza" "popup-pizza-simulate")

if [ -z "$TARGET" ]; then
  echo "Error: Missing target parameter."
  echo "Usage: $0 <doors|pizza|pizza-simulate|popup-pizza|popup-pizza-simulate|all> [-v|--verbose]"
  exit 1
fi

get_target_url() {
  local target_path="${1}"
  local default_url="${2}"

  if [ -n "$URL" ]; then
    echo "$URL"
  elif [ -n "$BASE_URL" ]; then
    echo "${BASE_URL%/}/${target_path}"
  else
    echo "$default_url"
  fi
}

run_single_extension_suite() {
  local t="${1}"
  case "$t" in
    "doors")
      echo "🚪 Running Extension Browser Eval for Doors..."
      node dist/bin/webmcp-evals.js browser \
        -u "$(get_target_url "doors/" "https://googlechromelabs.github.io/webmcp-tools/demos/doors/")" \
        -e test/fixtures/extension/evals.json \
        --extension "$SIDEPANEL_EXTENSION_DIR" \
        $CHROME_CHANNEL_FLAG \
        $HEADLESS_FLAG \
        $VERBOSE_FLAG
      ;;
    "pizza")
      echo "🍕 Running Extension Browser Eval for Pizza Maker..."
      node dist/bin/webmcp-evals.js browser \
        -u "$(get_target_url "pizza-maker/" "https://googlechromelabs.github.io/webmcp-tools/demos/pizza-maker/")" \
        -e test/fixtures/extension/pizza-evals.json \
        --extension "$SIDEPANEL_EXTENSION_DIR" \
        $CHROME_CHANNEL_FLAG \
        $HEADLESS_FLAG \
        $VERBOSE_FLAG
      ;;
    "pizza-simulate")
      echo "🍕 Running Extension Simulation for Pizza Maker..."
      node dist/bin/webmcp-evals.js simulate \
        -u "$(get_target_url "pizza-maker/" "https://googlechromelabs.github.io/webmcp-tools/demos/pizza-maker/")" \
        -s test/fixtures/extension/pizza-simulations.json \
        --extension "$SIDEPANEL_EXTENSION_DIR" \
        $CHROME_CHANNEL_FLAG \
        $HEADLESS_FLAG \
        $VERBOSE_FLAG
      ;;
    "popup-pizza")
      echo "🪟 Running Popup Extension Browser Eval for Pizza Maker..."
      node dist/bin/webmcp-evals.js browser \
        -u "$(get_target_url "pizza-maker/" "https://googlechromelabs.github.io/webmcp-tools/demos/pizza-maker/")" \
        -e test/fixtures/extension/pizza-evals.json \
        --extension "$POPUP_EXTENSION_DIR" \
        $CHROME_CHANNEL_FLAG \
        $HEADLESS_FLAG \
        $VERBOSE_FLAG
      ;;
    "popup-pizza-simulate")
      echo "🪟 Running Popup Extension Simulation for Pizza Maker..."
      node dist/bin/webmcp-evals.js simulate \
        -u "$(get_target_url "pizza-maker/" "https://googlechromelabs.github.io/webmcp-tools/demos/pizza-maker/")" \
        -s test/fixtures/extension/pizza-simulations.json \
        --extension "$POPUP_EXTENSION_DIR" \
        $CHROME_CHANNEL_FLAG \
        $HEADLESS_FLAG \
        $VERBOSE_FLAG
      ;;
    *)
      echo "Error: Invalid target '$t'."
      echo "Supported targets: doors, pizza, pizza-simulate, popup-pizza, popup-pizza-simulate, all"
      exit 1
      ;;
  esac
}

echo "=============================================================="
echo "🚀 Running WebMCP Extension Fixture Suite for: $TARGET"
echo "=============================================================="
echo

if [ "$TARGET" = "all" ]; then
  echo "Running all extension fixture suites..."
  for t in "${ALL_TARGETS[@]}"; do
    echo "--------------------------------------------------------------"
    echo "Executing target: $t"
    echo "--------------------------------------------------------------"
    run_single_extension_suite "$t"
  done
  echo "All extension fixture suites finished!"
else
  run_single_extension_suite "$TARGET"
fi

echo "--------------------------------------------------------------"
echo "✅ WebMCP extension fixture suite for '$TARGET' completed successfully!"
echo "=============================================================="
