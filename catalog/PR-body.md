# Add quota-watch to the plugin catalog

Adds one file, `plugin-catalog/quota-watch.yaml`, pinned to the `v2.0.1` release commit of
https://github.com/OrioQuezac/hermes-quota-watch.

## What the plugin does

Shows **live subscription-quota windows** for every AI provider Hermes can route to (Codex,
Claude, Claude Code subscription, Copilot, OpenCode Go/Zen, Z.AI, Kimi, MiniMax, Nous,
OpenRouter, DeepSeek) as a desktop page (sidebar → *Quota Watch*) and a status-bar chip.
Quota is coloured by what is left; a pin on each card chooses the chip's provider; the profile
picker lists only profiles where the plugin is enabled. Providers with no quota API get an
explicit reason, never a fabricated bar. Quota windows only: no token or cost tracking.

## Disclosure

- Derived from ai-usage-tracker.
- Network: read-only calls to each configured provider's quota endpoint (listed in the README),
  with the credentials already configured in Hermes. The Claude Code subscription goes through
  its provider plugin's usage hook.
- Credentials: resolved in-process through Hermes (`get_secret` / Hermes resolvers), never read
  from files, never sent to the page (the wire carries `configured: true/false` and a source label).
- Reads outside its own data: each profile's `config.yaml` (enabled plugins, timezone) and,
  read-only, its `state.db` (recently used providers).
- Stores: an in-memory 60 s cache and three UI preferences. No shell commands, background
  processes, telemetry or self-update.

## Why a separate listing (rule 16)

ai-usage-tracker is listed, but its author has not answered a PR or an issue since September
(well over 30 days). Quota Watch adds capability the original lacks:

- the Claude Code subscription provider (`claude-subscription-directsdk-experimental`);
- working probes on multiplexing gateways (profile secret scope bound per request);
- credentials through `get_secret` instead of `os.environ` (rule 11);
- no exception text on the wire, a cache race fix, profile timezones, a stale chip;
- a redesigned page: colours by remaining quota, pin to choose the chip's provider, profile
  picker limited to profiles where the plugin is enabled.

Full list: `CHANGELOG.md` (2.0.0, 2.0.1).

## Checklist

- [x] Owner-submitted (`OrioQuezac` owns the repository)
- [x] Public repository, released (tag `v2.0.1`), full 40-hex SHA pinned
- [x] Capabilities: none (no tools, hooks or middleware), `requires_env: []`
- [x] `hermes plugins validate` passes
- [x] `python3 scripts/validate_plugin_catalog.py plugin-catalog/quota-watch.yaml` passes
- [x] Screenshots below

## Screenshots

<!-- page and status-bar chip -->

## Verify locally

```bash
hermes plugins install https://github.com/OrioQuezac/hermes-quota-watch --enable
hermes plugins validate ~/.hermes/plugins/quota-watch
```

One install covers both halves (agent half + `desktop/plugin.js`).
