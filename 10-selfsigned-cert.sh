#!/bin/sh
# Creates a self-signed HTTPS certificate once and keeps it in /config,
# so it survives container updates (browser warning only needs accepting once).
set -e
mkdir -p /config
if [ ! -s /config/cert.pem ] || [ ! -s /config/key.pem ]; then
  echo "Generating self-signed certificate in /config"
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -subj "/CN=pi-manager" \
    -keyout /config/key.pem -out /config/cert.pem
fi
