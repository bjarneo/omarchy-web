#!/usr/bin/env bash
# Publishes the redirect in gpu/gh-pages-redirect/ to the gh-pages branch.
# The old GitHub Pages site then sends every visitor to try.omarchy.org
# and removes the old service worker and its cached disk blocks.
# Each run replaces the gh-pages branch with one new commit.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
SRC="$ROOT/gpu/gh-pages-redirect"
REMOTE_URL=$(git -C "$ROOT" remote get-url origin)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# GitHub Pages serves 404.html for every path that has no file, so old links also redirect.
cp "$SRC/index.html" "$SRC/sw.js" "$WORK/"
cp "$SRC/index.html" "$WORK/404.html"
cp "$SRC/index.html" "$WORK/how-it-works.html"
: > "$WORK/.nojekyll"

cd "$WORK"
git init -q -b gh-pages
git add -A
git commit -q -m "Redirect GitHub Pages to try.omarchy.org"
git push --force "$REMOTE_URL" gh-pages

echo "Deployed the GitHub Pages redirect to $REMOTE_URL"
