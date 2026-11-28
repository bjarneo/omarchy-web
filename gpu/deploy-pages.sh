#!/usr/bin/env bash
# Deploys ./pages/ to the orphan gh-pages branch in batched pushes (<=4 chunks
# per push) so GitHub never rejects a large pack, then enables GitHub Pages.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
PAGES="$ROOT/pages"
REMOTE_URL=$(git -C "$ROOT" remote get-url origin)
WORK="$ROOT/gpu/cache/.gh-pages-deploy"
rm -rf "$WORK"
mkdir -p "$WORK"
trap 'rm -rf "$WORK"' EXIT

[[ -f "$PAGES/distros/omarchy.manifest.json" ]] || { echo "Run 'node gpu/pack-pages.mjs' first." >&2; exit 1; }

cd "$WORK"
git init -b gh-pages
git remote add origin "$REMOTE_URL"

# Commit 1: web app, unkernel wasm, manifest, .nojekyll (everything except chunks/)
cp -a "$PAGES"/. "$WORK"/
rm -rf "$WORK/distros/chunks"
mkdir -p "$WORK/distros/chunks"
git add -A
git commit -m "Deploy Omarchy in a Tab frontend + unkernel runtime"
git push --force origin gh-pages

# Commit chunks in batches of 4 (~180 MiB each) so every push stays well below GitHub limits
mapfile -t CHUNKS < <(find "$PAGES/distros/chunks" -maxdepth 1 -type f -name '*.bin' | sort)
total=${#CHUNKS[@]}
batch=4
for ((i = 0; i < total; i += batch)); do
  end=$((i + batch))
  (( end > total )) && end=$total
  for ((j = i; j < end; j++)); do
    cp "${CHUNKS[$j]}" "$WORK/distros/chunks/"
  done
  git add distros/chunks
  git commit -m "Add EROFS rootfs chunks $((i + 1))..$end of $total"
  git push origin gh-pages
done

echo "Deployed gh-pages ($total chunks) to $REMOTE_URL"
