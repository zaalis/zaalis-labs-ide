#!/usr/bin/env sh
# Builds « Zaalis Assistant.app » (Apple Silicon and Intel in one file) and
# packs it into src/mac-build/assistant/zaalis-assistant-mac.zip.
# Runs on a Mac with Xcode or its command line tools. No Apple account needed:
# the signature is « ad hoc », so macOS asks for a confirmation at first launch.
set -eu
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
OUT="${1:-$HERE/../../src/mac-build/assistant/zaalis-assistant-mac.zip}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
APP="$WORK/Zaalis Assistant.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$(dirname -- "$OUT")"
SDK="$(xcrun --sdk macosx --show-sdk-path)"
for arch in arm64 x86_64; do
  xcrun swiftc -O -swift-version 5 -parse-as-library -target "$arch-apple-macos11.0" -sdk "$SDK" "$HERE"/Sources/*.swift -o "$WORK/$arch"
done
xcrun lipo -create "$WORK/arm64" "$WORK/x86_64" -output "$APP/Contents/MacOS/ZaalisAssistant"
xcrun lipo "$APP/Contents/MacOS/ZaalisAssistant" -verify_arch arm64 x86_64
cp "$HERE/Info.plist" "$APP/Contents/Info.plist"
plutil -lint "$APP/Contents/Info.plist"
cp "$HERE/../image/logo-zaalis.icns" "$APP/Contents/Resources/app.icns"
codesign --force --sign - "$APP"
codesign --verify --strict --verbose=2 "$APP"
rm -f "$OUT"
ditto -c -k --keepParent "$APP" "$OUT"
shasum -a 256 "$OUT"
