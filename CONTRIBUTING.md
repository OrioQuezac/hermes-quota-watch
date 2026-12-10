# Contributing to Quota Watch

## Scope

Quota Watch is a Hermes plugin that shows live **subscription quota windows** (provider, plan,
window, % remaining, reset time). It deliberately does **not** track tokens or costs. A provider
without a quota API gets an explicit "unavailable" reason, never a fabricated bar.

## Development setup

1. Use a Hermes host (Desktop app or Webapp).
2. Install from your checkout and restart the gateway after backend changes:

       hermes plugins install file://$PWD --enable
       systemctl --user restart hermes-gateway

3. Enable the **Desktop** half of `quota-watch` in the plugins list.
4. Test in the Webapp (`hermes webapp`) or the Desktop app, not `hermes dashboard`, which does
   not load desktop plugins.

## Checks before a PR

CI runs the same commands (see `AGENTS.md`, `## Verify`):

    node --check desktop/plugin.js
    node --experimental-vm-modules --test desktop/plugin.test.mjs
    python3 -m py_compile dashboard/plugin_api.py __init__.py
    python3 -m json.tool dashboard/manifest.json > /dev/null
    hermes plugins validate .

## Rules that matter here

- `desktop/plugin.js` is uncompiled ESM: only import from `@hermes/plugin-sdk`, `react` and
  `react/jsx-runtime`. No new dependencies.
- Use theme variables, never hardcoded colors.
- Use a Tailwind class only if it already appears in the Hermes desktop sources; otherwise use
  an inline `style`.
- Credentials come only through Hermes APIs (`get_secret`), never from files or direct env reads.
- Never put exception text in a response; use `_describe_error(exc)`.
- Never weaken a test assertion to make it pass.

See `AGENTS.md` for the full conventions.

## Adding a provider

In `dashboard/plugin_api.py`: add it to `_QUOTA_CAPABLE` and `_PROBES`, add its label, and add a
row to the provider table in `README.md`. Prefer the core `fetch_account_usage` hook path over
a bespoke HTTP probe.

## Pull requests

- Keep them small and focused; use [Conventional Commits](https://www.conventionalcommits.org/).
- Add a line under `## [Unreleased]` in `CHANGELOG.md` for user-visible changes.
- Include screenshots for UI changes.
- Update `README.md` when behaviour changes.

## Releases

The maintainer:

1. Bumps the version in `plugin.yaml` and `dashboard/manifest.json` together.
2. Moves `## [Unreleased]` entries under the new version with its date in `CHANGELOG.md`.
3. Tags `vX.Y.Z`; the GitHub release notes are that changelog section.
4. Opens a catalog SHA-bump PR to `NousResearch/hermes-agent`.

## License

MIT (see `LICENSE`). Contributions are made under the same license.
