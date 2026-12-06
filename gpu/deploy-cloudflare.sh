#!/usr/bin/env bash
# Uploads ./pages/ to the R2 bucket and deploys the Worker that serves it.
#
#   gpu/deploy-cloudflare.sh                  upload to Cloudflare and deploy
#   CF_TARGET=local gpu/deploy-cloudflare.sh  upload to local R2 and run wrangler dev on :8787
#
# Upload order keeps the live site consistent:
#   1. disk chunks     distros/chunks/<digest16>/NNN.bin
#   2. app release     site/<release>/...
#   3. Worker deploy   SITE_RELEASE=<release> makes the new release live
# A .complete marker object records each finished upload, so a repeat run skips it.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
PAGES="$ROOT/pages"
CF_DIR="$ROOT/gpu/cloudflare"
CONFIG="$CF_DIR/wrangler.jsonc"
MANIFEST="$PAGES/distros/omarchy.manifest.json"
BUCKET=${CF_BUCKET:-omarchy-web}
CF_TARGET=${CF_TARGET:-remote}
read -r -a WRANGLER <<< "${WRANGLER:-npx --yes wrangler@4.169.1}"

[[ -f $MANIFEST ]] || { echo "Run 'node gpu/pack-pages.mjs' first." >&2; exit 1; }
# Wrangler writes its cache to ./.wrangler/. Keep it in the repository root, away from the site files.
cd "$ROOT"

case $CF_TARGET in
  remote) WHERE=(--remote) ;;
  local) WHERE=(--local --persist-to "$CF_DIR/.wrangler/state") ;;
  *) echo "CF_TARGET must be 'remote' or 'local', not '$CF_TARGET'." >&2; exit 1 ;;
esac

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
: > "$WORK/empty"

wrangler() { "${WRANGLER[@]}" "$@" --config "$CONFIG"; }
has_object() { wrangler r2 object get "$BUCKET/$1" --pipe "${WHERE[@]}" > /dev/null 2>&1; }

# Writes a bulk put list. Arguments: key prefix, source directory, then file paths relative to it.
bulk_list() {
  node -e '
    const [prefix, dir, ...files] = process.argv.slice(1);
    console.log(JSON.stringify(files.map((f) => ({ key: prefix + f, file: dir + "/" + f }))));
  ' "$@"
}

if [[ $CF_TARGET == remote ]] && ! wrangler r2 bucket info "$BUCKET" > /dev/null 2>&1; then
  echo "[cf] Creating R2 bucket $BUCKET"
  wrangler r2 bucket create "$BUCKET"
fi

# 1. Disk chunks. The manifest lists them as chunks/<digest16>/NNN.bin, relative to distros/.
mapfile -t CHUNKS < <(node -p 'require(process.argv[1]).chunks.join("\n")' "$MANIFEST")
DIGEST_DIR=$(dirname "distros/${CHUNKS[0]}")
[[ $DIGEST_DIR =~ ^distros/chunks/[0-9a-f]{16}$ ]] || {
  echo "The manifest has unversioned chunk paths. Run 'node gpu/pack-pages.mjs' again." >&2
  exit 1
}
if has_object "$DIGEST_DIR/.complete"; then
  echo "[cf] $DIGEST_DIR is already in R2"
else
  echo "[cf] Uploading ${#CHUNKS[@]} disk chunks to $DIGEST_DIR"
  bulk_list distros/ "$PAGES/distros" "${CHUNKS[@]}" > "$WORK/chunks.json"
  wrangler r2 bulk put "$BUCKET" --filename "$WORK/chunks.json" --concurrency 4 \
    --content-type application/octet-stream "${WHERE[@]}"
  wrangler r2 object put "$BUCKET/$DIGEST_DIR/.complete" --file "$WORK/empty" "${WHERE[@]}"
fi

# 2. App release. The release ID is a hash of every file path and its content.
# Paths with a dot segment, such as .nojekyll or a .wrangler/ cache, are not part of the site.
mapfile -t SITE_FILES < <(cd "$PAGES" && find . -type f ! -path './distros/chunks/*' ! -path '*/.*' -printf '%P\n' | LC_ALL=C sort)
RELEASE=$(cd "$PAGES" && sha256sum "${SITE_FILES[@]}" | sha256sum | cut -c1-12)
if has_object "site/$RELEASE/.complete"; then
  echo "[cf] site/$RELEASE is already in R2"
else
  echo "[cf] Uploading ${#SITE_FILES[@]} app files to site/$RELEASE"
  bulk_list "site/$RELEASE/" "$PAGES" "${SITE_FILES[@]}" > "$WORK/site.json"
  wrangler r2 bulk put "$BUCKET" --filename "$WORK/site.json" "${WHERE[@]}"
  wrangler r2 object put "$BUCKET/site/$RELEASE/.complete" --file "$WORK/empty" "${WHERE[@]}"
fi

# 3. Worker.
if [[ $CF_TARGET == local ]]; then
  echo "[cf] Starting wrangler dev with release $RELEASE"
  # An empty REDIRECT_URL turns off the redirect in wrangler.jsonc, so wrangler dev serves the site.
  wrangler dev --var "SITE_RELEASE:$RELEASE" --var "REDIRECT_URL:" --persist-to "$CF_DIR/.wrangler/state" \
    --ip 127.0.0.1 --port "${PORT:-8787}"
else
  wrangler deploy --var "SITE_RELEASE:$RELEASE"
  if grep -qE '^\s*"vars".*"REDIRECT_URL"' "$CONFIG"; then
    echo "[cf] Release $RELEASE is in R2. The Worker redirects. See REDIRECT_URL in $CONFIG."
  else
    echo "[cf] Release $RELEASE is live"
  fi
fi
