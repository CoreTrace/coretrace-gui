#!/usr/bin/env bash
# APT can accept a same-size file in its archive directory. Only stage files
# whose name and SHA-256 match the current install plan from the signed index.
set -euo pipefail
cache=$1
archives=$2
while read -r digest name; do
  [[ $digest =~ ^[0-9a-f]{64}$ && $name == *.deb && $name != */* ]] || continue
  [[ -f "$cache/$name" && ! -L "$cache/$name" ]] || continue
  actual=$(sha256sum < "$cache/$name")
  if [[ ${actual%% *} == "$digest" ]]; then
    cp -- "$cache/$name" "$archives/"
  fi
done
