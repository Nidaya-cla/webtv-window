#!/bin/sh
# Сборка .deb (Architecture: all). Нужен только dpkg-deb.
set -e
cd "$(dirname "$0")"
VERSION=$(cat VERSION)
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

cp -a packaging/deb/. "$STAGE/"
sed "s/@VERSION@/$VERSION/" packaging/deb/DEBIAN/control.in > "$STAGE/DEBIAN/control"
rm -f "$STAGE/DEBIAN/control.in"
mkdir -p "$STAGE/usr/lib/webtv-window"
install -m 755 src/webtv_window.py "$STAGE/usr/lib/webtv-window/webtv_window.py"
mkdir -p "$STAGE/usr/lib/webtv-window/inject"
install -m 644 src/inject/*.js "$STAGE/usr/lib/webtv-window/inject/"
chmod 755 "$STAGE/DEBIAN/postinst" "$STAGE/DEBIAN/postrm" "$STAGE/usr/bin/webtv-window"

mkdir -p dist
dpkg-deb --build --root-owner-group "$STAGE" "dist/webtv-window_${VERSION}_all.deb"
echo "Готово: dist/webtv-window_${VERSION}_all.deb"
