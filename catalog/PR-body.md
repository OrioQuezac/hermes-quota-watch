# Catalog submission — `plugin-catalog/quota-watch.yaml`

Adds one entry to the Hermes plugin catalog:

```yaml
name: quota-watch
repo: REPLACE_WITH_PUBLIC_REPO_URL
sha: "REPLACE_WITH_40_HEX_RELEASE_COMMIT"
tier: community
```

## What the plugin does

Surfaces **live subscription-quota windows** for every AI provider Hermes can route to —
Codex, Anthropic (OAuth), Nous, OpenRouter, Copilot, OpenCode Go/Zen, Z.AI, Kimi, MiniMax,
DeepSeek — as a desktop page (sidebar → *Quota Watch*), a status-bar chip showing the worst
remaining window, and a per-profile picker.

- **Read-only.** Credentials resolve in-process through Hermes's own resolver and are never
  serialized; the wire carries `configured: true/false` plus a source label.
- **Per-profile.** `GET /usage?profile=<name>` binds that profile's `HERMES_HOME` via
  `hermes_constants`' context-local override, so credentials/`state.db` follow the profile.
- **Honest about gaps.** Providers with no public quota API get an explicit reason, never a
  fabricated progress bar.
- No tokens, no cost estimates, no period filters — quota windows only.

## Submission checklist

- [x] Owner-submitted (`OrioQuezac` owns the repo)
- [ ] Public repository
- [ ] Released (tag `v2.0.0`)
- [x] Capabilities declared: none — the plugin registers no tools, hooks, or middleware;
      `requires_env: []` (it reads credentials the user already configured in Hermes)
- [ ] `hermes plugins validate` passes
- [ ] `scripts/validate_plugin_catalog.py` passes on the entry
- [ ] Pin maturity — **blocked until the pinned release commit is 2 weeks old** (it must be
      ≥2 weeks old at review time, per the catalog README)

## Verify locally

```bash
hermes plugins install REPLACE_WITH_PUBLIC_REPO_URL --enable
hermes plugins validate ~/.hermes/plugins/quota-watch
```

Repo layout is a single unified package (agent half + `desktop/plugin.js`, which Electron
materializes into `desktop-plugins/<id>/`), so one install covers both halves.
