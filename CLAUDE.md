# Cookies-Bot

Personal study project: a bot platform built in stages to understand the architecture.
Desktop app (Electron shell + local Node core). Bots run on subscription CLIs (`claude` today).
Obsidian project note: `Projetos/Cookies-Bot/Cookies-Bot.md`.

## Rules

- Code identifiers and core error messages in English. Window text in Portuguese and English. Docs in Portuguese.
- Subscription login only: never an API key or token.
- Synthetic or personal data only; no corporate data or connectors.
- An MCP server command comes only from `config/mcp-servers.json`, never from the API or the window.
- Commit and push only when Mateus asks.
- Test first. Automatic tests never call the real CLI; real tests are opt-in (`COOKIES_LIVE=1`).

## Layout

| Path | Role |
|---|---|
| `desktop/` | Electron shell: starts the core, opens the window |
| `src/api` | HTTP API + SSE; `main.ts` wires everything |
| `src/harness` | owns every turn, root and child |
| `src/gateway` | the MCP server engines see: turn tokens, connectors, internal tools |
| `src/registry` | bots (`bots.json`) and the MCP catalog |
| `src/drivers` | one driver per engine (`claude`, `fake`) |
| `src/core` | events, bus, NDJSON store, fold |
| `web/` | React window |
| `docs/specs`, `docs/plans` | design spec; one plan per stage |

## Commands

```
pnpm test            # all automatic tests
pnpm typecheck
pnpm build:web
COOKIES_LIVE=1 pnpm test tests/gateway/gateway.live.test.ts   # real claude CLI, spends quota
```

## Known traps

- `claude --resume` ignores a new `--system-prompt`: a session belongs to one set of instructions.
- The CLI cuts an MCP tool call whose plain JSON answer takes over 60 s; the gateway answers as an event stream with keep-alive.
- Electron and the real `claude` do not run inside the sandbox.
- Isolated app run: `COOKIES_HOME=<dir> ./node_modules/.bin/electron --user-data-dir=<dir> <script>`.
