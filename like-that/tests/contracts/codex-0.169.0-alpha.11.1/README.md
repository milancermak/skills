# Official Codex schemas

Generated on 2026-11-16 by the installed, bundled `codex-cli 0.169.0-alpha.11.1` using:

```
/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex app-server generate-json-schema --out /private/tmp/like-that-codex-0169-discovery-contracts
```

These four JSON files are byte-for-byte copies of the generated `v1/InitializeParams.json`, `v2/TurnStartParams.json`, `v2/TurnSteerParams.json` and `v2/ListMcpServerStatusParams.json`. No fields were edited. The discovery transport test validates actual outgoing messages against them; this fixture validation does not establish real Desktop delivery or idle wake.

The [current app-server documentation](https://learn.chatgpt.com/docs/app-server) and [changelog](https://learn.chatgpt.com/docs/changelog) were checked on the same date. No dependency was upgraded.
