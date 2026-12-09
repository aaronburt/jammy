# Jammy in Docker

One small container (a Rust Rocket server, 18 MB image) that serves Jammy and
passes `/v1/*` (chat) and the `/api/sessions` routes (History) through to Hermes. The page and the API share
one address, so Hermes needs no CORS setup, and replies still stream token by token.

```
browser ──► jammy container :8080 ──► /            Jammy page
                                  ├─► /v1/...      Hermes API server (:8642)
                                  └─► /api/sessions  Hermes sessions (History)
```

## Folder layout

```
jammy/
├── web/                      the page (the image copies it in at build time)
│   ├── index.html
│   └── assets/               jammy.css, js/ (ES modules, no build step), vendor/, fonts/
├── server/                   the Rocket server (Cargo.toml, Cargo.lock, src/)
├── hermes/                   optional Hermes plugins: jammy-safety, jammy-progressive
├── Dockerfile                multi-stage: Rust build -> alpine runtime
├── docker-compose.yml        runs the published image
├── docker-compose.build.yml  builds the image from source instead
├── .env.example
├── docs/docker.md            this file
└── .github/workflows/docker.yml
```

## Run it

```sh
cd jammy
cp .env.example .env        # then edit .env
docker compose up -d
```

This pulls `ghcr.io/aaronburt/jammy:latest`. To build from source instead:

```sh
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

To update the published image: `docker compose pull && docker compose up -d`.

### Update from Settings

The published Compose deployment can update Jammy from **Settings → App updates**.
Run the updater on the Docker host from the directory where you run Compose.
It needs Python 3 and the same Docker access and Compose settings you use to deploy Jammy.

1. Generate a token with `python3 -c "import secrets; print(secrets.token_hex(32))"`.
2. Set `JAMMY_UPDATER_TOKEN` to that token in `.env` and set
   `JAMMY_UPDATER_URL=http://host.docker.internal:8765/update`.
3. Start the updater with `python3 scripts/jammy-updater.py --bind 172.17.0.1`.
   Use the Docker host address that `host.docker.internal` resolves to inside Jammy
   if it differs from `172.17.0.1`. Keep the updater running on the host.
4. Recreate Jammy once with `docker compose up -d` to apply the settings.
   If the deployment predates the button, pull the published image before this step.

**Update Jammy** pulls the published image and recreates the `jammy` service
only when the image changes. It waits for the replacement to become healthy
and tries to restore the previous image if startup fails. The button is available
to users who can access Jammy, so use your reverse proxy's login for shared deployments.

Open http://localhost:8080.

All Hermes settings come from `.env`, never from the page:

| Variable | What it is |
|---|---|
| `HERMES_URL` | Hermes's API server as the container sees it, e.g. `http://192.168.1.50:8642`. Use `http://host.docker.internal:8642` only if Hermes runs on the same machine as Docker. |
| `HERMES_API_KEY` | The API server key. The server adds `Authorization: Bearer …` itself, so it never reaches the browser. |
| `HERMES_MODEL` | Optional. Forces the model name in chat requests. |

The page never holds the endpoint or key. After editing `.env`, run
`docker compose up -d` to apply it.

After changing anything in `web/`, rebuild with the two-file command above. To
work on the page without rebuilding, run the server from `server/` with
`JAMMY_WEB=../web cargo run` and reload the browser after each change.

Without compose:

```sh
cd jammy
docker build -t jammy .
docker run -d --name jammy -p 127.0.0.1:8080:8080 \
  --env-file .env jammy
```

## Hermes must be reachable from the container

Hermes's API server often listens on `127.0.0.1` only, which the container
can't reach from another machine. Either make it listen on the LXC's network
address (check Hermes's API server host setting), or run the Jammy container
inside the same LXC/VM and use `HERMES_URL=http://host.docker.internal:8642`.

To check: `docker exec jammy wget -qO- --header "Authorization: Bearer KEY" $HERMES_URL/v1/models`
or use **Test connection** in Jammy's Settings.

## Generated files

Create a dedicated output folder that Hermes can write to and Jammy can read.
If they run on different hosts, mount the same shared folder on both. Set
`JAMMY_FILES_DIR` to the path Jammy sees and `JAMMY_HERMES_FILES_DIR` to the
path Hermes's tools see. If the paths are the same, the second setting is
optional. When tool safety is enabled, the existing Hermes policy also needs
to allow writes to this folder.

For example, a Compose override for Hermes running on the Docker host can use
the following configuration. Create `/srv/jammy-exports` and set permissions
for the Hermes tool user and the Jammy container before starting it.

```yaml
services:
  jammy:
    environment:
      JAMMY_FILES_DIR: /exports
      JAMMY_HERMES_FILES_DIR: /srv/jammy-exports
    volumes:
      - /srv/jammy-exports:/exports:ro
```

Ask Jammy to create a file. Finished files appear under the reply. Each reply
gets its own output subfolder. Downloads support up to 50 MiB per file and
20 files per reply. Text previews support up to 1 MiB, and PDF and common
image previews support up to 20 MiB. Files remain available while they stay
in the shared folder. Manage retention on the host that owns the folder.

## Hermes goals

For read-only goal status, Jammy connects to the same Hermes WebSocket gateway
that serves Desktop. Configure a Hermes deployment session token and use the
gateway for the same profile as the chat API.

Set `JAMMY_HERMES_GOALS_URL` to that gateway's full WebSocket address, such as
`wss://hermes.example.com/api/ws`, and `JAMMY_HERMES_GOALS_TOKEN` to the
deployment session token. Both settings belong on the Jammy server. See
[Hermes Desktop authentication](https://hermesagent.com/docs/user-guide/desktop).

Open **Chat tools → Goals** to see the objective and status for the current
Hermes chat and recent sessions. Type `@goal` in the composer to attach a
snapshot to the next message, or use **Attach to message** in the Goals panel.
Create and control persistent goals in Hermes with its `/goal` command.

## Security

Hermes runs tools, including a terminal, on its machine. Because the server holds
the key, anyone who can open the Jammy page can drive Hermes without a key. The
compose file therefore binds to `127.0.0.1` only. If you open it to your
network or put it behind a domain, add a login in front (your reverse proxy's
auth, Cloudflare Access, Tailscale, etc.), or leave `HERMES_API_KEY`
empty and let your reverse proxy send the Authorization header.

## What the server does

- `GET /` serves the page with a small JSON config block filled in when the
  server starts (whether tool safety and goals are enabled). It refuses to
  start if the page has no config block. `/assets/*` serves the page's
  scripts, styles and fonts.
- Every response carries a Content Security Policy that only allows the
  page's own scripts, styles and fonts, and connections back to this server.
- `/v1/*` (GET and POST) is forwarded to `HERMES_URL`. The response is passed
  through as it arrives. Bodies are capped at 20 MiB. The query string and the
  `X-Hermes-Session-Id` header are passed on.
- The Jammy page starts live replies through `/api/reply`. The server keeps each
  Hermes stream open while the browser is away and streams missed updates when
  it returns. Stop and Steer now explicitly close that reply's upstream
  connection. Active replies are capped at one hour and 4 MiB of buffered
  output. Completed replies are kept in memory for up to 30 minutes, with older
  replies evicted when the server reaches 32 buffered replies. A container
  restart clears the live buffer. Jammy can still check Hermes history for
  completed replies when that setting is enabled.
- **Continue on another device** uses the same Jammy address on both devices.
  Jammy holds a copy of the current chat and its attached files in memory for
  10 minutes, up to 16 MiB per link. The receiving browser saves the chat locally
  and reconnects to any live reply on the server. Generate a fresh link to hand
  off changes made after that transfer.
- The composer accepts up to four files per message and 8 MiB total. UTF-8 text
  files may be up to 64 KiB each. PNG, JPEG, WebP, and GIF images may be up to
  4 MiB each. Text files are sent as message context. Images require Hermes and
  a model that accept image input.
- History uses four routes: `GET /api/sessions`,
  `GET /api/sessions/<id>/messages`, `PATCH /api/sessions/<id>` (rename) and
  `DELETE /api/sessions/<id>`. Rename and delete only work for sessions whose id
  starts with `jammy-`, i.e. chats Jammy started, so the page can never delete a
  terminal or Telegram session.
- `GET /healthz` for the container health check.
