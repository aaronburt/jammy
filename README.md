# Jammy

A chat window for a Hermes agent, with a jam-jar personality. One small Rust (Rocket) container serves the page and proxies it to Hermes, so there is no CORS setup and the API key stays on the server.

- `web/` is the UI: `index.html`, a stylesheet, and plain ES modules in `web/assets/js/` with no build step. marked, DOMPurify and the fonts are bundled in `web/assets/`, so the page makes no third-party requests.
- `server/` is the Rocket server that serves it and proxies `/v1/*` (chat) and `/api/sessions` (History) to Hermes. Jammy always runs behind this server; the page can't be opened on its own.
- **History** lists Jammy chats and sessions from Hermes and shows which replies are running, need approval, or are new. Pin chats to keep them at the top in this browser. Search a saved Jammy chat by message text and open a matching snippet to jump to it. Hermes sessions require the sessions API and can be enabled under Settings → History.
- **Chat links** use the chat ID in the address bar (`#chat=<id>`). Copy the URL to reopen a Jammy chat saved in this browser, or open Jammy without the ID to start a fresh conversation. An unsent draft from the new-chat screen is saved as a chat in History when you reopen the bare URL.
- **Chats** are saved in this browser's IndexedDB, with attachments alongside them. Jammy shows a warning if the browser refuses to save, and removes stored attachments once no chat or draft uses them.
- **Live replies** can run in separate chats at the same time, with Stop and approvals scoped to the open chat. Replies keep running on the Jammy server if the browser disconnects and catch up when it returns or reloads, even with Hermes history turned off.
- **Drafts** keep unsent text and attachments in their own chat in this browser. Scroll up while a reply is arriving and use **Jump to latest** when you're ready to return to it.
- **Continue on another device** creates a link in the chat header. Open it on your other device within 10 minutes to pick up the chat, its attached files, and any live reply. Each link can be claimed by one browser.
- **Branch here** opens a separate chat with the conversation up to the selected message, including attachments and pinned context.
- **File attachments** accept UTF-8 text files and PNG, JPEG, WebP, or GIF images. Use the paperclip, paste a screenshot, or drop files on the composer. Image input requires a compatible Hermes setup.
- **Generated files** appear below the reply, with downloads and previews for PDF, common images, and text files. [Set up the shared output folder](docs/docker.md#generated-files).
- **Question cards** appear when Jammy offers distinct choices. Tap an option, including its recommendation when available, or write your own reply. If you already have a draft or attachments, tapping an answer adds the choice to your draft for review.
- **Chat tools** include saved tasks, a preview of the next message's attachments, and an editable summary for starting a fresh chat. Saved tasks keep a prompt, thinking level, and optional Hermes skill in the browser.
- **Goals** shows the status and objective of native Hermes goals in recent chats. Type `@goal` to attach a goal as context. [Connect the Hermes goal gateway](docs/docker.md#hermes-goals).
- **Reply actions** let you download replies as Markdown, save individual code blocks, or quote selected text into the composer.
- **Auto-compact** keeps recent messages in full and progressively reduces older model context. Set it up with the [Jammy context engine for Hermes](docs/auto-compact.md).
- **Tool safety** can check proposed actions against a server policy and the user's request, then pause for a decision in Jammy. Set it up with the [Jammy safety plugin for Hermes](docs/tool-safety.md).
- **@ in the message box** attaches a past chat (Jammy's own or a Hermes session) or an installed skill to the message. A chat goes in front of the message as a transcript (capped at about 12,000 characters); a skill becomes an instruction to load it first, since Hermes's own `@file:` and `/skill` shortcuts are not expanded through the API. The skills list comes from `GET /v1/skills`.
- `Dockerfile` and the compose files run it. See [docs/docker.md](docs/docker.md).

## Run it

```sh
git clone https://github.com/aaronburt/jammy && cd jammy
cp .env.example .env     # set HERMES_URL and HERMES_API_KEY
docker compose up -d
```

Open http://localhost:8080.

This pulls `ghcr.io/aaronburt/jammy:latest`. To build locally instead:

```sh
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

To update: `docker compose pull && docker compose up -d`.

The first time, GitHub keeps a new package private: on github.com open your profile > Packages > jammy > Package settings and set visibility to Public (or `docker login ghcr.io` first).

## Prebuilt image

Every push to `main` builds the image in GitHub Actions and publishes it to
`ghcr.io/aaronburt/jammy` (`latest`, plus a tag per commit and per `v*` release).
To use it instead of building locally:

```sh
docker run -d -p 127.0.0.1:8080:8080 --env-file .env ghcr.io/aaronburt/jammy:latest
```

Never commit `.env`; it holds your Hermes key.
