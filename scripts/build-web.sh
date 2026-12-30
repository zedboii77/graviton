#!/bin/sh
# Build the web UI (web/, the original Graviton frontend) into web-dist/,
# which the server serves at /. Works in Git Bash on Windows too.
# Usage: scripts/build-web.sh [OUT]        (default OUT: web-dist)
#
# npm works in web/.build, a copy: `blood build` reads the whole repository
# except dot folders and refuses the links npm puts in node_modules.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-$root/web-dist}
mkdir -p "$out"
out=$(cd "$out" && pwd)
case "$(uname -s)" in
    MINGW* | MSYS*) out=$(cygpath -m "$out") ;;
esac
work=$root/web/.build
mkdir -p "$work"
cmp -s "$root/web/package-lock.json" "$work/package-lock.json" || rm -rf "$work/node_modules"
rm -rf "$work/packages"
cp -R "$root/web/packages" "$root/web/package.json" "$root/web/package-lock.json" "$root/web/tsconfig.base.json" "$work/"
cd "$work"
[ -d node_modules ] || npm ci --no-audit --no-fund
npm run build --workspace=@graviton/shared
# Old hashed files are removed; the rest of OUT stays.
GRAVITON_CLEAN_DIST=1 npm run build --workspace=@graviton/web -- --outDir "$out"
