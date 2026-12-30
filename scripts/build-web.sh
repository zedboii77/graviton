#!/bin/sh
# Build the ORIGINAL Graviton frontend (packages/web) without modifying it.
#
# Master's direction: keep the UI, rewrite the backend in Blood. This script
# stages a copy of the original repo, installs deps there, and builds
# @graviton/shared + @graviton/web. The resulting dist is what the Blood
# server must serve at / (see CONTRACT.md sections 3 and 9).
#
# Usage:
#   scripts/build-web.sh [SRC] [STAGE] [OUT]
# Defaults:
#   SRC   = ~/workspace/graviton          (read-only original)
#   STAGE = ~/workspace/.tmp-ui-build     (scratch copy; /tmp is only 512MB)
#   OUT   = $STAGE/packages/web/dist      (pass e.g. ./web-dist to vendor)
#
# Env: TMPDIR and the npm cache are forced under ~/workspace so a small
# /tmp cannot break npm/Vite. Set GRAVITON_CLEAN_DIST=0 to keep the
# upstream retain-previous-hashed-assets behavior (default: clean,
# reproducible dist).
set -eu

SRC="${1:-$HOME/workspace/graviton}"
STAGE="${2:-$HOME/workspace/.tmp-ui-build}"
OUT="${3:-}"

if [ ! -f "$SRC/packages/web/package.json" ]; then
  echo "error: $SRC does not look like the original graviton repo" >&2
  exit 1
fi
case "$STAGE" in
  "$SRC"|"$SRC"/*) echo "error: STAGE must not be inside SRC (original is read-only)" >&2; exit 1 ;;
esac

export TMPDIR="${TMPDIR:-$HOME/workspace/.tmp-ui}"
export npm_config_cache="${npm_config_cache:-$HOME/workspace/.tmp-ui/npm-cache}"
mkdir -p "$TMPDIR" "$npm_config_cache"

echo ">> staging $SRC -> $STAGE"
rm -rf "$STAGE"
mkdir -p "$STAGE"
# Root manifests + all packages + tools (claude-native-stub is referenced by
# root package.json overrides; server sources are copied only so npm ci sees
# the full workspace/lockfile — they are not built).
tar -C "$SRC" --exclude=node_modules --exclude=dist --exclude=.git \
  -cf - package.json package-lock.json tsconfig.base.json packages tools \
  | tar -xf - -C "$STAGE"

cd "$STAGE"
echo ">> npm ci (node $(node -v), npm $(npm -v))"
npm ci --no-audit --no-fund

echo ">> build @graviton/shared"
npm run build --workspace=@graviton/shared

echo ">> build @graviton/web"
if [ "${GRAVITON_CLEAN_DIST:-1}" = "1" ]; then
  GRAVITON_CLEAN_DIST=1 npm run build --workspace=@graviton/web
else
  npm run build --workspace=@graviton/web
fi

DIST="$STAGE/packages/web/dist"
echo ">> dist: $(find "$DIST" -type f | wc -l) files, $(du -sh "$DIST" | cut -f1)"
find "$DIST" -type f | sort

if [ -n "$OUT" ]; then
  echo ">> vendoring dist -> $OUT"
  rm -rf "$OUT"
  mkdir -p "$(dirname "$OUT")"
  cp -R "$DIST" "$OUT"
fi
