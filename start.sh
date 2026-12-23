#!/bin/sh
# nginx serves the page and HTTPS; the Node server handles EVE logins, refreshes, the database and alerts.
# If either one stops, the container exits so Docker's restart policy can bring it back.
set -e
/opt/pi/10-selfsigned-cert.sh
node /opt/pi/server.js & N=$!
nginx -g 'daemon off;' & W=$!
trap 'kill $N $W 2>/dev/null; wait; exit 0' TERM INT
while kill -0 $N 2>/dev/null && kill -0 $W 2>/dev/null; do sleep 2 & wait $! || true; done
echo "A process stopped; exiting"; kill $N $W 2>/dev/null || true; exit 1
