#!/bin/sh
# Build bgrep (Blood's ripgrep-compatible search) and put it beside the
# server, which prefers it over `rg`. Works in Git Bash on Windows too.
# Usage: scripts/build-search.sh
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
version=$(sed -n 's/.*toolchain: "\([0-9.]*\)".*/\1/p' "$root/package.blood")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git clone -q --depth 1 --branch "v$version" -c core.autocrlf=false -c core.symlinks=false \
    -c advice.detachedHead=false https://github.com/anomalyco/blood.git "$work/blood"
case "$(uname -s)" in
    MINGW* | MSYS*) name=bgrep.exe; out=$(cygpath -m "$root")/$name ;;
    *) name=bgrep; out=$root/$name ;;
esac
cd "$work/blood"
blood build bgrep.main -o "$out"
"$root/$name" --version | head -1
