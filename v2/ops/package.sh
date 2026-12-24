#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p release
umask 077
out=release/tynk-coordinator-2.1.0.tar.gz
COPYFILE_DISABLE=1 tar -czf "$out" --exclude '.DS_Store' --exclude '._*' \
  README.md Dockerfile compose.yaml .dockerignore .gitignore package.json package-lock.json tsconfig.json index.html \
  src/*.ts ui/*.tsx ui/*.css ui/tsconfig.json test/*.ts ops/*.mjs ops/Caddyfile ops/package.sh
shasum -a 256 "$out" > "$out.sha256"
