# Tool safety

Install the plugin on the machine running Hermes. Use a Hermes build with
[streaming Chat Completions approvals](https://github.com/NousResearch/hermes-agent/blob/a6d0aa4b94379d04b12cc80d9e661432bcab8554/gateway/platforms/api_server_openai_routes.py)
and [the auxiliary model API](https://github.com/NousResearch/hermes-agent/blob/a6d0aa4b94379d04b12cc80d9e661432bcab8554/website/docs/developer-guide/plugin-llm-access.md).
Run the plugin in the Hermes profile serving Jammy. Its policy applies to all
tool calls in that profile. Use Hermes's agent runtime for tool execution and
keep tool-rewriting plugins out of the guarded profile.

```sh
mkdir -p ~/.hermes/plugins
cp -R hermes/jammy-safety ~/.hermes/plugins/
```

Enable `jammy-safety` in the profile's `config.yaml` and use Hermes's manual,
built-in approvals for the Jammy cards. Add it to the existing plugin list if
there is one.

```yaml
plugins:
  enabled:
    - jammy-safety
approvals:
  mode: manual
security:
  approval:
    transport: builtin
```

Save a JSON policy on the Hermes host. Set `JAMMY_SAFETY_POLICY` in the Hermes
gateway's environment to the policy file's absolute path. The plugin loads the
policy when the gateway starts. An empty policy blocks tool calls.

```json
{
  "read_tools": ["mcp_home_ha_overview", "mcp_home_ha_search"],
  "review_actions": {
    "mcp_home_ha_call_service": [
      {"domain": "light", "service": "turn_on", "target": {"entity_id": "light.desk"}}
    ]
  }
}
```

Use the exact tool names shown by Hermes for your integration. For a read-only
Home Assistant profile, leave `review_actions` empty. List only tools whose
implementation is read-only. Each listed change must match a complete argument
object, including the target. General execution tools such as shell, Python and
delegation are blocked.

The reviewer sees the current request and proposed arguments, with Hermes's
secret redaction applied. It runs as an auxiliary model call without tools.
Set `auxiliary.jammy_safety.provider` and `auxiliary.jammy_safety.model` in Hermes
to use a faster model available to that profile. You can also select the same
provider and model as the main chat model.

Restart the Hermes gateway. Set `JAMMY_TOOL_SAFETY=1` in Jammy's `.env` and
recreate the Jammy container. Jammy checks for the plugin and approval API before
starting a reply, and trusts a successful check for one minute.

The plugin reads a few of Hermes's internal approval functions. If a Hermes
release renames one, the plugin refuses to load and names what is missing, and
Jammy holds replies until the plugin is updated.

Use the permissions selector in the composer toolbar. **Auto** is the default.
Each configured read that the reviewer clears can proceed.
Configured changes, uncertain reviews, and reviewer errors need human approval.
Calls outside the configured policy are blocked.

**Turbo** skips Jammy's policy and reviewer for the reply you send. Hermes applies
its own permissions. You can change modes between replies. Reloading resets the
selection to Auto, and any reply already running keeps the mode it started with.
Turbo requires the current Jammy safety plugin and Hermes session authority.

Use **Approve once** or **Deny** in the live reply. The card can be recovered by
refreshing the page or handing off the live chat while the approval is pending.
Decisions apply to the exact paused action. A timed-out or cancelled action
cannot be resumed from its card.
