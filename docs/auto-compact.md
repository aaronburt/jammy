# Auto-compact

Install the context engine on the machine running Hermes. Use a Hermes release
that supports the request-only `ContextEngine.select_context` hook.

```sh
mkdir -p ~/.hermes/plugins
cp -R hermes/jammy-progressive ~/.hermes/plugins/
```

Use the matching profile directory if Hermes runs under a named profile. In that
profile's `config.yaml`, set the context engine and restart its gateway.

```yaml
context:
  engine: jammy-progressive
```

Open **Jammy Settings → Model context**, turn on **Auto-compact**, and choose how
many recent messages to keep in full. The default is 20. Open Settings from
**New chat** to set the default, or from an open Jammy chat to set it for that
conversation. Handoffs carry the conversation's settings and pins to the
receiving browser.

When the estimated request reaches 60% of the model's context window, the engine
keeps the configured recent messages and their associated tool calls in full.
It gives the preceding 60 messages progressively shorter excerpts and
prioritizes decisions, requirements, and open questions in the oldest notes.
Use **Pin to context** on up to five messages to keep their text available
verbatim. Jammy limits each pin to 4,000 characters.

The taper changes Hermes's model request. The original messages and attachments
remain available in Jammy's chat, and the session stays in Hermes. Hermes's
ordinary compaction can still archive history separately when its own
thresholds are reached. Recent messages and pinned text still consume context,
so lower the recent-message count if you regularly send large inputs.

The engine uses excerpts and counts tokens conservatively. It makes no
additional model calls. It runs on provider paths that call Hermes's
`select_context` hook. If you already use a different context engine, install
this one in a separate Hermes profile. Hermes selects one engine per profile.
