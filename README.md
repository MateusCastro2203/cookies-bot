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
| Biscoito, Arquivista | `claude/haiku` | the `claude` CLI installed and logged in to a subscription (`claude auth status`) |
| Migalha, Farelo | `fake` | nothing |

A Claude bot runs as `claude -p` with no native tools and none of your settings, hooks
or `CLAUDE.md`. The only tools it can have are the MCP servers its
configuration names (see below); without any, it can only write text. File reads are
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

## Bots

A bot is configuration, not a process: a name, instructions, an `engine/model`
and a list of MCP servers. Bots live in `~/.cookies-bot/bots.json`, written the
first time the app runs from `config/default-bots.json`. Create, edit and delete
them in the window ("New bot", "Edit").

- An edit applies from the next message on. Editing or deleting a bot that is
  answering is refused.
- Changing the **instructions** starts a new engine session: the bot follows the
  new instructions but no longer remembers the earlier conversation (the
  messages stay on screen). The `claude` CLI keeps a session's original system
  prompt when resuming, so this is the only way an edit takes effect.
- Deleting a bot removes its configuration. Its conversation stays on disk in
  `~/.cookies-bot/threads/`.
- If `bots.json` cannot be read, it is renamed to `bots.json.broken` and the
  app starts with the default bots.

## MCP servers

`config/mcp-servers.json` is the catalog of MCP servers a bot may be given. The
window lists them by name and a bot picks from that list.

```json
{
  "notes": {
    "description": { "pt": "…", "en": "…" },
    "command": "node",
    "args": ["mcp-servers/notes.mjs"],
    "env": { "NOTES_DIR": "config/notes-sample" }
  }
}
```

**An MCP server is a command that runs on your machine, with your user's
permissions.** That is why the catalog is a file in the repository and the API
has no way to add or change a server: a web page, or anything else that reached
the API, could otherwise make the app run a command of its choice. Add only
servers you trust, and restart the app after editing the file.

`mcp-servers/notes.mjs` is a small read-only server written by hand, with no
SDK, to show the protocol. It serves the sample notes in `config/notes-sample`.
The bot Arquivista uses it.

The core starts a server the first time a bot needs it and keeps it running
until the app closes. The engine never talks to it directly; see the next
section.

## Gateway

Every tool call of every bot passes through the core. To an engine there is
one MCP server, the **gateway** (`POST /mcp` on the core, named `cookies`
inside the CLI). Behind it are the servers of the catalog, which the core
reaches as an MCP client, and the core's own tools.

```
claude CLI ──HTTP MCP──► gateway (core) ──stdio MCP──► notes server
                             └──► internal tools: delegate, read_thread
```

- **What a bot sees.** The tools of every server configured on that bot, named
  `<server>__<tool>`, plus its internal tools. The list is built from the bot's
  configuration at the start of each turn, so a server ticked in the editor is
  there on the next message. A configured server that fails to start is never
  silently missing: it shows under the message as `notes · connect failed`.
- **What the core sees.** Each call and its result, as they happen. They are
  recorded in the thread (`notes · read_note ok`). This is where approval of a
  call will live in a later stage.
- **Two tokens.** The window has its token for the API. Each turn gets its own
  token for the gateway, valid only while that turn runs and only on `/mcp`.
  Neither opens the other door, and the gateway refuses any request that comes
  from a web page. The turn token reaches the CLI in a file only your user can
  read, never in a command-line argument.
- **`delegate(bot, task)`** hands a task to another bot. That bot runs a turn of
  its own in the same thread, in a fresh session that sees only the task, and
  its answer comes back as the tool's result. In the window the delegated turn
  appears set in below the message that asked for it. Limits: two levels deep,
  eight delegated turns per message, ten minutes each. Cancelling the message
  cancels everything under it.
- **`read_thread()`** returns the finished messages of the conversation the bot
  is in. It has no thread parameter: a bot reads only its own conversation.

A bot gets internal tools in the editor ("Internal tools"). The default bot
Maestro has both and is told to pass questions about notes to Arquivista. It is
created on a first run only; on an existing install, tick `delegate` on any bot.

## How it fits together

```
desktop/main.mjs   Electron shell: starts the core, opens the window, stops both
      │ spawns (random token, random port on 127.0.0.1)
      ▼
src/api            HTTP API + SSE stream            ◄── web/ (React window)
src/harness        runs one turn: prompt → driver → events
src/gateway        the one MCP server engines see: connectors, internal tools, turn tokens
src/registry       the bots (bots.json) and the MCP server catalog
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
