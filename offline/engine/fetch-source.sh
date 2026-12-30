#!/usr/bin/env bash
# The pinned llama.cpp plus offline/engine/patches. Safe to run twice.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
bash src-tauri/build-utils/fetch-engine-source.sh
src=src-tauri/plugins/tauri-plugin-llamacpp/vendor/llama.cpp
git -C "$src" checkout -q -- .
for p in "$PWD"/offline/engine/patches/*.patch; do
  git -C "$src" apply --whitespace=nowarn "$p"
  echo "applied $(basename "$p")"
done
