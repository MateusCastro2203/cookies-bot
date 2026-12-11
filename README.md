# Cookies-Bot

A desktop app to talk to a team of bots, where each bot runs on an engine and
model of your choice (subscription CLIs such as `claude`, `codex`, `grok`).
Built in stages to learn the architecture; see the design in
[`docs/specs`](docs/specs/2026-12-10-bots-plataforma-design.md).

**Current state: stages 1 to 3.** The core, the event stream and the chat
window work end to end. One bot answers through the real `claude` CLI; two
scripted bots cost nothing and are there for trying things out.

## Run

Requires Node 25+ and pnpm.

```bash
pnpm install
pnpm start      # builds the window and opens the app
pnpm dev        # same, with hot reload
pnpm test       # unit and integration tests
pnpm typecheck
```

## Engines

| Bot | Engine | Needs |
|---|---|---|
| Biscoito | `claude/haiku` | the `claude` CLI installed and logged in to a subscription (`claude auth status`) |
| Migalha, Farelo | `fake` | nothing |

The Claude bot runs as `claude -p` with no tools, none of your settings, hooks
or `CLAUDE.md`, and no MCP servers: it can only write text. File reads are
denied as well, because the CLI would otherwise attach any file written as
`@/path` in a message. It never uses an API key or another provider: the
driver strips `ANTHROPIC_*` and `CLAUDE_CODE_USE_*` from the CLI's environment. The
conversation continues across turns and restarts because the engine's session
id is stored as an event (`session.ref`).

`COOKIES_LIVE=1 pnpm test tests/drivers/claude.live.test.ts` runs the driver
against the real CLI (spends a little quota). The normal suite never does.

The fake engine answers `oi`, streams a long text for `conta ...` (use it to
try the Stop button) and fails on purpose for `!erro`.

Conversations are stored in `~/.cookies-bot` (override with `COOKIES_HOME`).

## How it fits together

```
desktop/main.mjs   Electron shell: starts the core, opens the window, stops both
      │ spawns (random token, random port on 127.0.0.1)
      ▼
src/api            HTTP API + SSE stream            ◄── web/ (React window)
src/harness        runs one turn: prompt → driver → events
src/drivers        one driver per engine, all emit the same events
src/core           events, bus, NDJSON store, fold (events → screen state)
```

- **Two processes.** The window holds no agent logic. It sends commands over
  HTTP and renders what arrives on the event stream.
- **Events are the source of truth.** Every event is written to disk before it
  is published. The screen state is a pure fold over the events, so a restart
  rebuilds the conversation from the file.
- **Local only.** The core listens on loopback, on a port picked at launch, and
  requires a token generated at launch.
- **Two languages.** Code is in English. Interface text comes from
  `web/src/i18n` (Portuguese and English).
