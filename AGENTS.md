# Quota Watch — agent notes

## Project purpose

Quota Watch is a Hermes plugin (fork of lvabarajithan/hermes-ai-usage-tracker, MIT) that shows
live subscription-quota windows for every AI provider Hermes can route to: a desktop page, a
status-bar chip and a per-profile picker. Quota windows only — no token counting, no cost
estimates. Credentials are resolved in-process and never serialized.

## Layout

- `plugin.yaml` + `__init__.py` — agent half; `register(ctx)` is a no-op so `plugins.enabled`
  can gate the package.
- `dashboard/manifest.json` + `dashboard/plugin_api.py` — FastAPI backend mounted at
  `/api/plugins/quota-watch/{usage,profiles,health}`; all provider probes live here.
- `desktop/plugin.js` — desktop half (page, sidebar entry, chip), plain ESM loaded uncompiled:
  `jsx()` calls, imports only from `@hermes/plugin-sdk`, `react`, `react/jsx-runtime`.
  Hermes copies it to `desktop-plugins/<id>/`.
- `desktop/plugin.test.mjs` — node tests that run the registered chip against SDK/React stubs.
- `catalog/` — Hermes plugin-catalog submission template and PR body (repo URL and SHA filled in at
  submission time).
- `.github/workflows/ci.yml` — CI, also run by Gitea Actions.

## Conventions

- The plugin id `quota-watch` is identical in `plugin.yaml`, `dashboard/manifest.json` and
  `ID` in `desktop/plugin.js`; the backend route prefix derives from it.
- Bump the version in `plugin.yaml` and `dashboard/manifest.json` together.
- Keep the original `Copyright (c) 2026 Abarajithan` line in `LICENSE`.
- Never fabricate a bar: a provider without a quota API gets an explicit reason.
- Probe errors go on the wire as `_describe_error(exc)` only (class name, HTTP status), never
  exception text.
- Probes run through `_run_in_home`, which binds the profile's secret scope (needed on
  multiplexing gateways); a worker thread that is not started by `_run_in_home` must copy the
  context.
- Times use the profile's timezone, never a hardcoded one.
- Desktop UI uses theme variables, never hardcoded colors.
- The app compiles only the Tailwind classes present in its own sources: use a class only if
  it already appears in `apps/desktop/src`, otherwise use an inline `style`. Under the
  redesigned shell, `Codicon` names may be swapped for pixel icons (`pin` becomes a map
  marker); draw an inline SVG when the exact glyph matters.
- No new dependencies; the node tests need no npm install. Do not weaken test assertions.
- Conventional Commits; README claims must match the code.
- Every user-visible change adds a line under `## [Unreleased]` in `CHANGELOG.md`
  (Keep a Changelog: Added / Changed / Fixed / Removed), in the same PR. Don't bump the
  version: releases are the maintainer's job (see `CONTRIBUTING.md`).

## Verify

Static checks and tests (the same as CI):

    node --check desktop/plugin.js
    node --experimental-vm-modules --test desktop/plugin.test.mjs   # all tests pass
    python3 -m py_compile dashboard/plugin_api.py __init__.py
    python3 -m json.tool dashboard/manifest.json > /dev/null
    hermes plugins validate .   # ends with "Validation passed." (private-core-imports warning known)

End-to-end on a Hermes host (install from this checkout, then restart the gateway so the
backend routes mount):

    hermes plugins remove quota-watch   # only if already installed
    hermes plugins install file://$PWD --enable
    systemctl --user restart hermes-gateway

Expected: in the Webapp (`hermes webapp`) or the native Desktop app, enable `quota-watch` in
the Desktop plugins list; the sidebar shows **Quota Watch**, the page lists every active or
configured provider with its windows (or an explicit unavailable reason), and the status-bar
chip shows a percentage. The deprecated `hermes dashboard` surface does not load desktop
plugins.
