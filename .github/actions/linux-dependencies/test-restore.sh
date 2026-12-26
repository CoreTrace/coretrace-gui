#!/usr/bin/env bash
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/cache" "$tmp/archives"
printf 'good' > "$tmp/cache/valid_1_all.deb"
printf 'oops' > "$tmp/cache/broken_1_all.deb"
cp "$tmp/cache/valid_1_all.deb" "$tmp/cache/valid_2_all.deb"
ln -s valid_1_all.deb "$tmp/cache/link_1_all.deb"
digest=$(printf 'good' | sha256sum | cut -d' ' -f1)
bash "$(dirname "$0")/restore.sh" "$tmp/cache" "$tmp/archives" <<PLAN
$digest broken_1_all.deb
$digest missing_1_all.deb
$digest link_1_all.deb
$digest valid_1_all.deb
PLAN
files=("$tmp/archives"/*)
[[ ${#files[@]} == 1 ]]
[[ ${files[0]} == "$tmp/archives/valid_1_all.deb" ]]
cmp "$tmp/cache/valid_1_all.deb" "${files[0]}"
