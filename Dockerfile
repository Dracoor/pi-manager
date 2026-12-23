FROM node:22-alpine
LABEL org.opencontainers.image.title="PI Manager" \
      org.opencontainers.image.description="EVE Online planetary industry manager" \
      org.opencontainers.image.source="https://github.com/Dracoor/pi-manager"
RUN apk add --no-cache nginx openssl
COPY nginx.conf /etc/nginx/http.d/default.conf
COPY start.sh 10-selfsigned-cert.sh /opt/pi/
COPY server/server.js app/core.js /opt/pi/
COPY app/ /usr/share/nginx/html/
RUN chmod +x /opt/pi/*.sh && chmod -R a+rX /usr/share/nginx/html && nginx -v
ENV NODE_NO_WARNINGS=1
VOLUME /config
EXPOSE 80 443
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1/health >/dev/null || exit 1
ENTRYPOINT ["/opt/pi/start.sh"]
