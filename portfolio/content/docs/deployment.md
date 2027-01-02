# Deployment

dihlabs.lol runs on one $1.50 VPS: 1 vCPU, 2 GB of memory, Ubuntu 24.04. nginx in front, the site
on Bun, the Rust engine next to it, all under systemd, promoted from explicitly reviewed commits.

## Production layout

| piece | where | runs as |
|---|---|---|
| nginx | `:80` (and `:443` with TLS) | `www-data` |
| The site (`optz start`) | `127.0.0.1:3001`, from `/opt/optz/current/web/portfolio` | `optz-web.service` |
| The Rust engine | `127.0.0.1:3000` | `optz.service` |
| Releases | `/opt/optz/releases/<sha>`, `/opt/optz/current` → the live one | |
| Data and backups | `/var/lib/optz` (SQLite), hourly verified snapshots | `optz-backup.timer` |
| Secrets | `/etc/optz/env` | root only |

## First install

```sh
ssh root@your-server
# Clone, review and select the exact commit before running administrative scripts.
git clone https://github.com/sxnistxr/OPTZ.git /srv/optz
git -C /srv/optz checkout --detach YOUR_REVIEWED_COMMIT
sudo bash /srv/optz/ops/install-prod.sh        # users, toolchains (pinned, checksummed), units, first deploy
```

`install-prod.sh` installs Bun 1.4.4 and the Rust toolchain from pinned, checksummed archives,
creates the `optz` user and directories, writes `/etc/optz/env` with a random secret, installs
the systemd units and runs the first deploy.

## Every deploy

`ops/deploy.sh` builds the commit, switches releases and health-checks them; it rolls back by
itself if the new release isn't healthy within 30 seconds, and keeps the five newest releases.
Run `sudo bash /srv/optz/ops/deploy.sh /srv/optz` after selecting the reviewed commit.
Follow service logs with `journalctl -u optz -u optz-web -f`.

On existing installations, run `sudo bash /srv/optz/deploy/setup-vps.sh` to stop the old root
branch-polling timer. The old HTTP runner must also be disabled; the optional replacement is
an SSH forced command with fixed tasks and an unprivileged account (see `ops/runner/README.md`).

The site build downloads its fonts from Google at build time and renders Open Graph images, so
the server needs outbound HTTPS while building (not while serving). Downloads are cached in
`~/.cache/optz`, so later builds only fetch what changed.

### Behind Cloudflare

The site sends `Cache-Control: s-maxage=300, stale-while-revalidate=86400` on pages
(`server.cdnMaxAge` in `optz.config.ts`), so a CDN in front serves them for five minutes and
refreshes in the background. To clear Cloudflare's copy on every deploy, add a zone id and an API
token with the "Cache Purge" permission to `/etc/optz/env`:

```sh
CF_ZONE_ID=...
CF_API_TOKEN=...
```

`deploy.sh` purges the zone after the new release is live. Without them it skips the purge, and
pages update at the CDN within five minutes.

## The domain and TLS

Point `dihlabs.lol` (and `www`) at the server with A records, then get a certificate. Use
`certonly`: the nginx config is generated on every deploy, so certbot shouldn't edit it.

```sh
sudo apt install certbot python3-certbot-nginx
sudo certbot certonly --nginx -d dihlabs.lol -d www.dihlabs.lol --deploy-hook "systemctl reload nginx"
sudo bash /srv/optz/ops/deploy.sh        # regenerates nginx with HTTPS; "already live" is fine
```

Once `/etc/letsencrypt/live/<domain>/` exists, every deploy generates the config with HTTPS
(HTTP/2, HSTS) and a redirect from port 80. certbot renews the certificate by itself and the
deploy hook reloads nginx. The site's absolute URLs (canonical links, Open Graph, sitemap) come
from `url` in `portfolio/content/site.json`, or the `SITE_URL` environment variable.

## nginx

The config is generated, not hand-written: `optz nginx` turns `optz.config.ts` into a server
block (hashed assets from disk with `gzip_static`, everything else to Bun with keep-alive, and
micro-caching for proxied APIs). The deploy regenerates and reloads it when it changes.

## Other ways to run an optz app

| | command | notes |
|---|---|---|
| Single executable | `optz build --compile` → `dist/server` | copy one file and run it; sharp is used if it can be found |
| Edge worker | `optz build --target edge` → `dist/edge/` | `npx wrangler deploy` from there (Cloudflare), or Deno Deploy / Vercel Edge |
| Vercel | `optz build --target vercel` → `.vercel/output` | `vercel deploy --prebuilt`, or set it as the project's build command. Static files go to Vercel's CDN with the headers your middleware sets; API routes, actions, MCP and per-request pages run in one Node.js function. `--out dir` picks another output directory |
| Netlify | `optz build --target netlify` → `dist/netlify/` | `npx netlify deploy --prod` from there |
| Cloudflare Pages | `optz build --target cloudflare` → `dist/cloudflare/` | `npx wrangler pages deploy` from there |
| Static host | `optz export` → `dist/static` | no server features |

### Vercel

`optz build --target vercel` writes a [Build Output API](https://vercel.com/docs/build-output-api/v3) directory. It asks the app's own request handler, middleware included, what it answers for every built page and file, and gives the CDN copy the same headers. A page your middleware refuses or redirects for an anonymous visitor (a 403 for a members-only page, say) is never put on the CDN: the function answers it, with the middleware deciding. Static copies can't vary per visitor, so middleware that personalises a static page needs that page to render per request.

If the app has per-request or ISR pages, every path the CDN doesn't have goes to the function. ISR pages (and pages or APIs with `tags`) stay off the CDN so that they can regenerate: the function serves them. Each function instance keeps its renders in memory, so a new one starts from the build's copy unless `cache.store` (for example `redisStore()` from `optz/cache`) shares them.

### Netlify

`optz build --target netlify` writes a Netlify deploy to `dist/netlify` (or `--out <dir>`): the
built files in `public/`, one function in `functions/optz/`, and a `netlify.toml`. Pages are saved
as `<slug>.html`, so Netlify serves `/docs` and `/docs/` from its CDN, with the headers the optz
server sends them (middleware included) written to `public/_headers`. Prerendered API responses
that only answer GET go on the CDN too, through `_redirects`. The function runs the edge worker
and answers everything else: API routes, actions, MCP, per-request pages, paths that middleware
refuses or redirects for an anonymous visitor, and ISR pages, which stay off the CDN so that they
can regenerate. Netlify Scheduled Functions aren't wired up, so `app/scheduled.ts` needs
`--target edge` on a Worker.

### Cloudflare Pages

`optz build --target cloudflare` writes a Pages project to `dist/cloudflare` (or `--out <dir>`):
the edge worker as `public/_worker.js`, the hashed assets next to it, and a `wrangler.toml`.
Pages serves `/assets/*` from its CDN with immutable caching and never wakes the worker for them.
Built social images (`/_optz/og/*`) go the same way when the app sends every one of them the same
headers, middleware included. If they differ, the worker keeps serving them.
Every other request goes to the worker, which has the built pages in memory and answers with the
same headers as the optz server, middleware included. The worker doesn't embed the files that Pages serves, so it
stays smaller, and the build warns when it passes Cloudflare's size limits (3 MB compressed on
Workers Free, 10 MB on Workers Paid). Pages has no Cron Triggers: `app/scheduled.ts` needs
`--target edge` on a Worker.

## Deploying a full-stack application

The portfolio deploy script does not deploy every demo application. Run the full-stack
starter as a separate Bun service with its own public origin and persistent database/upload
paths outside immutable releases. Configure `PUBLIC_URL`, `DATABASE_PATH` and `UPLOAD_DIR`;
use HTTPS for secure sessions and back up both SQLite (with its online backup API) and files.
The [full-stack guide](full-stack.md#configure-persistent-state) covers these settings.
Local SQLite and file storage are not edge-worker adapters.

## Operations

- Logs: `journalctl -u optz -u optz-web -f`
- Restart: `sudo systemctl restart optz optz-web`
- Restarts don't drop requests: on SIGTERM (or Ctrl-C), `optz start` stops taking new connections and finishes the requests in flight and any `after()`, `waitUntil()` and ISR work before it exits, for up to `server.shutdownTimeout` seconds (default 10). A second signal exits at once.
- Memory per connection on the box: `bash /srv/optz/ops/vps-mem.sh`
- Restore a backup: `ops/RESTORE.md`
