# Launch identity and handoff

Record identity on each design session with `create_session`, `bind_session`, or `open_like_that`. New bindings explicitly name `harness` (`antigravity` or `codex`) and `surface` (`desktop`, `ide`, or `cli`). Use the actual launching app — never infer it from the model name or another MCP reader.

## Supported harnesses

| Harness | Surface | Feedback submission route |
| --- | --- | --- |
| `antigravity` | `desktop` / `ide` | MCP App (`ui://like-that/app.html`) sends the frozen batch directly into the owning conversation via `sendMessage()`. Opening the same session in a native browser via **Browser ↗** shares the local SQLite store; while the MCP App pane stays open it relays browser-submitted batches automatically, and active `wait_for_action` calls pick them up within 250ms. |
| `codex` | `desktop` | `codex://threads/<threadId>?prompt=…` exact-chat draft link (when `draftHandoff: true` and `draftHandoffVerified: true`), or live Codex socket delivery when connected. |
| `codex` | `cli` | Live socket delivery or active `wait_for_action`; no draft deeplink. |

## Receipt vs. application

- Freezing a round moves its entries into **Applied feedback** with a `Pending` marker.
- Opening a draft link, relaying via MCP App, or calling `ack_feedback` records receipt — it does not clear `Pending`.
- Publishing a prototype revision via `publish_preview` matching the batch's iteration clears `Pending` automatically and links the revision.
