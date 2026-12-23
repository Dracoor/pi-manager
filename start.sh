#!/bin/sh
# nginx serves the page and HTTPS; the Node server handles EVE logins, refreshes, the database and alerts.
# Unraid does not restart stopped containers by default, so the server is restarted in here if it ever crashes.
/opt/pi/10-selfsigned-cert.sh || exit 1
nginx -g 'daemon off;' & W=$!
N=
trap 'trap - TERM INT; kill $N $W 2>/dev/null; wait $N $W; exit 0' TERM INT
while kill -0 $W 2>/dev/null; do
  node /opt/pi/server.js & N=$!
  wait $N
  echo "Server stopped; restarting in 3 seconds"
  sleep 3
done
exit 1
