#!/bin/sh
# Build an isolated local macOS kit without modifying the current app or its libraries.
set -eu
umask 077
test "$(uname)" = Darwin
test "$#" -ge 2 || { echo "stage-mac.sh <pinned source tarball or checkout> <new directory> [icon.icns]" >&2; exit 2; }
D=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
SRC=$(node -p 'require("node:path").resolve(process.argv[1])' "$1")
test "$(node -p 'process.versions.node.split(".")[0]')" = 24
mkdir "$2"
OUT=$(CDPATH= cd -- "$2" && pwd -P)
CONTENTS="$OUT/Moirai Cut.app/Contents"
R="$CONTENTS/Resources"
mkdir -p "$CONTENTS/MacOS" "$R/bin" "$R/work/src"
cp "$D/Info.plist" "$CONTENTS/Info.plist"
if test "$#" -eq 3; then cp "$3" "$R/Moirai.icns"; else plutil -remove CFBundleIconFile "$CONTENTS/Info.plist"; fi
cd "$D/../.."
swiftc -O "$D/main.swift" -o "$CONTENTS/MacOS/MoiraiCut"
cp LICENSE NOTICE.md "$R/"
cp "$(command -v node)" "$R/bin/node"
# Keep release builds out of the shared development target and npm cache.
TEMP=$(mktemp -d "${TMPDIR:-/tmp}/moirai-stage.XXXXXXXX")
export CARGO_TARGET_DIR="$TEMP/target" CARGO_INCREMENTAL=0
export npm_config_cache="$TEMP/npm-cache"
export PYTHONDONTWRITEBYTECODE=1
trap 'rm -rf "$TEMP"' EXIT
cp "$D/package.json" "$D/package-lock.json" "$TEMP/"
(cd "$TEMP" && npm ci --ignore-scripts --no-audit --no-fund)
node "$D/bundle.mjs" "$SRC" "$TEMP/node_modules" "$R/engine"
cargo --config 'profile.dev.package.sha2.opt-level=3' build --locked -p moirai-footage -p interchange -p moirai-agent-analysis -p moirai-project-export
for part in moirai-footage moirai-interchange moirai-agent-analysis moirai-project-export; do
 cp "$CARGO_TARGET_DIR/debug/$part" "$R/bin/"
done
cargo build --locked --release -p moirai-knowledge
cp "$CARGO_TARGET_DIR/release/moirai-knowledge" "$OUT/"
cp apps/mcp/package.json "$R/work/"
cp apps/mcp/src/work-library.py "$R/work/src/"
for part in server moirai-cli render director-io; do
 bun build "apps/mcp/src/$part.mjs" --format=esm --target=node --outfile="$R/work/src/$part.mjs"
done
cp "$D"/prepare.mjs "$D"/workflow.mjs "$D"/archive.mjs "$D"/work-reading.txt "$R/"
cp "$D"/production*.py "$R/"
cp "$D/editorial.py" "$D/director.py" "$D/scan_audio.py" "$D/reference_io.py" "$D/cut_io.py" "$D/script_cut.py" "$D/location_audio.py" "$R/"
cp "$D/library_link.py" "$D/job_driver.py" "$D/work_dispatch.py" "$D/work_batch.py" "$D/auto.py" "$D/review_pages.py" "$D/dialogue.py" "$D/heard.py" "$D/mix_verify.py" "$R/"
swiftc -O "$D/sound_events.swift" -o "$R/bin/moirai-sound-events"
cp "$D/moirai" "$D/moirai-mcp" "$OUT/"
chmod u+x "$OUT/moirai" "$OUT/moirai-mcp"
(cd apps/web && NEXT_TELEMETRY_DISABLED=1 NEXT_PUBLIC_SITE_URL=http://127.0.0.1:3048 NEXT_PUBLIC_OPENCUT_PROJECT_FILES=1 node node_modules/next/dist/bin/next build)
cp -R apps/web/.next/standalone "$R/server"
cp -R apps/web/.next/static "$R/server/apps/web/.next/static"
if ! test -d "$R/server/apps/web/public"; then cp -R apps/web/public "$R/server/apps/web/public"; fi
if find "$R/server" -name '.env*' -type f | grep -q .; then echo "Unexpected environment file in server output" >&2;exit 1;fi
python3 -B "$D/build_opener.py" "$OUT"
sed 's|(moirai-audible/配置.md)|(配置.md)|g' "$D/使用说明.md" > "$OUT/使用说明.md"
cp "$D/moirai-audible/配置.md" "$OUT/"
python3 -B "$D/release_check.py" "$OUT" --create > "$OUT/release.json"
"$R/bin/node" "$R/engine/verify.mjs"
"$OUT/moirai" list >/dev/null
codesign --force --sign - --timestamp=none "$OUT/Moirai Cut.app"
codesign --verify "$OUT/Moirai Cut.app"
echo "$OUT"
