# Like That

A local visual preference workspace for exploring UI direction with exact image feedback, region annotations, and versioned prototype revisions — all in your existing agent chat.

Everything runs locally on Node.js 24+. No account, hosted backend, or embedded model API is required.

## Supported harnesses

- **Antigravity** — ships as an MCP App (`ui://like-that/app.html`) that opens in the side pane or full page via `open_like_that`, with a **Browser ↗** button to pop out the exact same session into your native browser. Feedback submitted from either the MCP App or the native browser flows back to your Antigravity chat over MCP.
- **Codex Desktop** — opens the local browser workspace and submits rounds back to the bound chat via `codex://threads/<threadId>?prompt=…` (or live socket delivery when available).

## Install

Prerequisite: Node.js 24 or newer.

```bash
npm ci
```

### Antigravity

Symlink or copy this directory into `~/.gemini/config/plugins/like-that` (it includes `plugin.json`, `mcp_config.json`, and `skills/like-that/SKILL.md`):

```bash
ln -s "$(pwd)" ~/.gemini/config/plugins/like-that
```

Antigravity discovers the plugin automatically, registers the `like_that` stdio MCP server, and exposes **Like That** in the side pane `+` menu and sidebar.

### Codex

Register this directory through Codex's local plugin mechanism using `plugin.json` and `mcp.json` (Agent Plugins 1.0.0).

## Run standalone

```bash
node bin/like-that.mjs --open
```

- `LIKE_THAT_DATA_DIR` selects persistent SQLite + media storage outside the plugin directory (defaults to `PLUGIN_DATA` or `~/Library/Application Support/Like That`).
- `LIKE_THAT_PORT` selects the loopback port (default `47321`).

## Development

```bash
npm test
npm run bundle
```
