FROM nginx:1.27-alpine
LABEL org.opencontainers.image.title="PI Manager" \
      org.opencontainers.image.description="EVE Online planetary industry manager" \
      org.opencontainers.image.source="https://github.com/Dracoor/pi-manager"
RUN apk add --no-cache openssl
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY 10-selfsigned-cert.sh /docker-entrypoint.d/10-selfsigned-cert.sh
RUN chmod +x /docker-entrypoint.d/10-selfsigned-cert.sh
COPY app/ /usr/share/nginx/html/
VOLUME /config
EXPOSE 80 443
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1/health >/dev/null || exit 1
