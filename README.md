# Eve App

EVE Online companion for planets, sales, mining, ratting, industry jobs and skills (first called PI Manager; the image, data path and Unraid name keep `pi-manager` so existing installs carry on), one container: nginx (page + HTTPS) and a small Node server (EVE logins, scheduled refresh, SQLite history, Discord alerts).

- Image: `ghcr.io/dracoor/pi-manager:latest`, built and tested on every push to `main`
- Page: `app/index.html`; shared planet maths: `app/core.js`; server: `server/server.js`
- Data: `/config/pi-manager.db`. It holds EVE refresh tokens and the Discord webhook, so keep that folder private and back it up like a password file.
- There is no user login. Run it on a trusted home network only.
- Unraid template: `unraid/pi-manager.xml`
