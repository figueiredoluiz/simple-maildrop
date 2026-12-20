#!/bin/sh
set -eu

artifact_dir="$(cd "$(dirname "$1")" && pwd)"
artifact="$artifact_dir/$(basename "$1")"
destination="$2"
mkdir -p "$destination"
(
  cd "$destination"
  printf '%s\n' '{"name":"simple-maildrop-consumer","version":"1.0.0","private":true}' >package.json
  npm install --engine-strict --ignore-scripts --offline --no-audit --no-fund --no-package-lock --no-save "$artifact"
)
cp "$(dirname "$0")/consumer.cjs" "$(dirname "$0")/modern.mjs" "$destination"
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 \
  -subj '/CN=127.0.0.1' -addext 'subjectAltName=IP:127.0.0.1' \
  -keyout "$destination/key.pem" -out "$destination/cert.pem" 2>"$destination/certificate.log"
