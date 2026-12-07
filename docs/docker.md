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
├── web/index.html            the page (the image copies it in at build time)
├── server/                   the Rocket server (Cargo.toml, Cargo.lock, src/main.rs)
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

Open http://localhost:8080.

All Hermes settings come from `.env`, never from the page:

| Variable | What it is |
|---|---|
| `HERMES_URL` | Hermes's API server as the container sees it, e.g. `http://192.168.1.50:8642`. Use `http://host.docker.internal:8642` only if Hermes runs on the same machine as Docker. |
| `HERMES_API_KEY` | The API server key. The server adds `Authorization: Bearer …` itself, so it never reaches the browser. |
| `HERMES_MODEL` | Optional. Forces the model name in chat requests. |

The endpoint and key fields are hidden in Jammy's Settings in this setup.
After editing `.env`, run `docker compose up -d` to apply it.

After changing `web/index.html`, rebuild with the two-file command above.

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

## Security

Hermes runs tools, including a terminal, on its machine. Because the server holds
the key, anyone who can open the Jammy page can drive Hermes without a key. The
compose file therefore binds to `127.0.0.1` only. If you open it to your
network or put it behind a domain, add a login in front (your reverse proxy's
auth, Cloudflare Access, Tailscale, etc.), or leave `HERMES_API_KEY`
empty and let your reverse proxy send the Authorization header.

## What the server does

- `GET /` serves the page, patched when the server starts: it always calls
  this server's own `/v1/chat/completions` (ignoring any saved endpoint), and
  the endpoint and key fields are hidden. It refuses to start if the page no
  longer contains the text it patches, so a future page edit can't silently
  break it.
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
