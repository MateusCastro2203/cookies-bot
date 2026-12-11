# Etapa 4: registry, bots pela tela e MCP por repasse — Plano de implementação

> **Para quem executa:** SUB-SKILL OBRIGATÓRIA: superpowers:executing-plans (execução inline; o
> Claude escreve tudo e explica). Passos usam caixas (`- [ ]`).

**Objetivo:** criar e editar bots pela janela, e um bot usar ferramentas de um servidor MCP
local, com cada chamada de ferramenta visível na conversa.

**Arquitetura:** os bots saem do código e vão para um arquivo (`<home>/bots.json`) cuidado por um
`BotRegistry`. O harness pergunta ao registry em vez de ter uma lista fixa. O MCP entra por
**repasse**: o núcleo só entrega ao engine a receita de como subir o servidor (`--mcp-config`) e o
engine fala MCP sozinho. O núcleo não vê as chamadas por dentro; ele só traduz o que o engine
conta no stream (`tool.requested`, `tool.result`). Na etapa 6 o repasse é trocado pelo gateway.

**Stack:** a mesma. Nenhuma dependência nova: o servidor MCP de exemplo é escrito à mão
(JSON-RPC por stdio), justamente para ver o protocolo cru.

**Spec:** `docs/specs/2026-12-10-bots-plataforma-design.md` (§ Bot, § tabela de etapas linha 4,
§ 4 "repasse como degrau").

## Restrições globais

- Código e mensagens de erro do núcleo em inglês. Texto de tela em pt e en; a API devolve códigos.
- O comando de um servidor MCP **nunca** vem da API nem da janela. Vem só de
  `config/mcp-servers.json`, arquivo versionado no repositório. A janela escolhe servidores pelo nome.
- Sem dados reais ou corporativos: as notas de exemplo são sintéticas.
- Só assinatura; nada de chave de API (já garantido pelo driver).
- Testes automáticos não chamam o CLI real (teste real é opt-in, `COOKIES_LIVE=1`).
- Commit e push só com ok do Mateus.

## Fatos medidos (CLI `claude` 2.1.341, 2026-12-11)

- `--mcp-config '{"mcpServers":{"notes":{"command":"node","args":["/abs/server.mjs"]}}}'` junto
  com `--strict-mcp-config` liga só esse servidor. `--tools ""` continua desligando as ferramentas
  nativas; as do MCP aparecem como `mcp__notes__list_notes`, `mcp__notes__read_note`.
- Sem permissão, toda chamada volta `is_error` ("requested permissions… haven't granted").
  `--allowedTools mcp__notes` libera o servidor inteiro; listar ferramenta por ferramenta também funciona.
- Linhas novas no stream:

| Linha | Uso |
|---|---|
| `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_…","name":"mcp__notes__read_note","input":{"name":"segunda.md"}}]}}` | `tool.requested` (aqui o `input` já vem completo; no `content_block_start` vem vazio) |
| `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_…","content":[{"type":"text","text":"…"}]}]}}` | `tool.result` ok |
| idem com `"is_error":true` e `content` string | `tool.result` com erro |
| `content_block_start` com `content_block.type === "text"` | começo de um novo bloco de texto |
| blocos `thinking`, `input_json_delta`, `signature_delta` | ignorar |

- Um turno com ferramentas tem vários blocos de texto (antes e depois das chamadas). `result.result`
  traz só o último. O que foi transmitido é a soma de todos.
- Um `--system-prompt` começando com `--` é lido como texto, não como flag (testado).
- Protocolo MCP mínimo por stdio (uma mensagem JSON por linha): `initialize` (responder ecoando
  `protocolVersion`, `capabilities: {tools:{}}`, `serverInfo`), `notifications/initialized` (sem
  resposta), `tools/list`, `tools/call` → `{content:[{type:'text',text}], isError?}`.

### Medido durante a execução (2026-12-11)

- `--resume <sessão>` com um `--system-prompt` diferente: o CLI **ignora o novo** e segue o prompt
  com que a sessão foi criada (3 turnos medidos; sessão nova com o mesmo prompt obedece). Logo,
  "editar instruções vale no turno seguinte" exige sessão nova. Decisão: `session.ref` passa a
  guardar `instructionsHash` (16 hex do SHA-256 das instruções) e o harness só retoma a sessão se
  o hash atual for igual. Custo: ao editar as instruções o bot perde a memória da conversa no
  engine (as mensagens continuam na tela). Sessões gravadas antes disso (sem hash) não são retomadas.

## Review Focus

1. Arquivo `bots.json` corrompido ou editado à mão com lixo → o app abre, avisa no log e usa os
   bots padrão; o arquivo ruim é preservado como `bots.json.broken`, não sobrescrito em silêncio.
2. Apagar ou editar um bot com turno em andamento → recusado com `bot_busy`; nada fica pela metade.
3. Bot aponta para engine ausente ou servidor MCP que saiu do catálogo → o bot continua listado
   e editável; o turno falha com mensagem clara (engine) ou roda sem aquele servidor (MCP).
4. Servidor MCP que não sobe ou cai no meio → o turno não trava; a chamada aparece como falha.
5. Nome de nota com `../` ou caminho absoluto no servidor de notas → recusado; nada fora da pasta é lido.
6. Queda do núcleo no meio da gravação de `bots.json` → o arquivo antigo continua inteiro (escrita atômica).

## Mapa de arquivos

| Arquivo | Papel |
|---|---|
| `src/core/events.ts`, `src/core/fold.ts`, `src/drivers/driver.ts` (mudam) | eventos de ferramenta; `Message.tools` |
| `src/drivers/claude.ts` (muda) | repasse MCP nos argumentos; tradução de `tool_use` / `tool_result` |
| `mcp-servers/notes.mjs` (novo) | servidor MCP de exemplo, só leitura |
| `config/notes-sample/*.md` (novo) | notas sintéticas |
| `config/mcp-servers.json` (novo) | catálogo de servidores MCP |
| `config/default-bots.json` (novo) | bots criados na primeira execução |
| `src/registry/mcp-catalog.ts` (novo) | lê e valida o catálogo |
| `src/registry/registry.ts` (novo) | `BotRegistry`: listar, criar, editar, apagar, persistir |
| `src/harness/harness.ts` (muda) | usa o registry; passa `mcpServers` ao driver |
| `src/api/server.ts`, `src/api/main.ts` (mudam) | rotas de bots, engines e servidores |
| `web/src/api.ts`, `web/src/useThreads.ts`, `web/src/App.tsx` (mudam) | chamadas novas; recarregar bots |
| `web/src/components/BotEditor.tsx` (novo) | formulário de bot |
| `web/src/components/{Sidebar,Thread}.tsx`, `web/src/i18n/*`, `web/src/styles.css` (mudam) | botão novo bot, editar, chips de ferramenta |

---

### Tarefa 1: eventos de ferramenta no contrato

**Arquivos:** `src/core/events.ts`, `src/core/fold.ts`, `src/drivers/driver.ts`; teste novo
`tests/core/tool-events.test.ts`.

**Interfaces — produz:**

```ts
// DriverOutput e EventData ganham (mesmos dados nos dois):
'tool.requested': { toolId: string; name: string; input: string }   // input: JSON em texto, ≤ 2000 chars
'tool.result':    { toolId: string; ok: boolean; preview: string }  // preview ≤ 500 chars
// toolId e name: string não vazia, ≤ 200 chars.

// fold.ts
export type ToolCall = { id: string; name: string; status: 'running' | 'ok' | 'error' };
// Message ganha: tools: ToolCall[]   (sempre presente; [] para mensagem de usuário)

// TurnInput ganha:
mcpServers: McpServerSpec[];
export type McpServerSpec = { name: string; command: string; args: string[]; env: Record<string, string> };
```

**Regras da dobra:**

- `tool.requested` no turno em streaming acrescenta `{id, name, status:'running'}`; `toolId` repetido é ignorado.
- `tool.result` muda o status para `ok` ou `error`; `toolId` desconhecido é ignorado.
- `turn.completed` e `turn.failed`: toda ferramenta ainda `running` vira `error`.
- Eventos de ferramenta de turno desconhecido ou terminado devolvem o mesmo objeto de estado.

- [ ] **1.1 Testes que falham:** ida e volta por `parseEvent`; recusa de `input` com 2001 chars e `toolId` vazio; cada regra da dobra; `foldEvent` não altera o estado recebido.
- [ ] **1.2** `pnpm test tests/core` → falha.
- [ ] **1.3 Implementar.** Ajustar o `stamp` do harness e os lugares que constroem `Message` e `TurnInput` (fake driver ignora `mcpServers`; harness passa `[]` por enquanto).
- [ ] **1.4** `pnpm test && pnpm typecheck` → verde.
- [ ] **1.5 Commit:** `feat: tool events in the contract`

### Tarefa 2: driver `claude` com repasse MCP

**Arquivos:** `src/drivers/claude.ts`, `tests/drivers/claude.test.ts`,
`tests/fixtures/claude/tools.ndjson` (novo), `tests/fixtures/fake-claude.mjs`.

**Regras:**

- `buildClaudeArgs` recebe também `mcpServers`. Se não vazio: `--mcp-config <json>` com
  `{mcpServers: {[name]: {command, args, env}}}` e `--allowedTools` com `mcp__<name>` de cada
  servidor, separados por vírgula. Se vazio, nenhum dos dois (como hoje). `--strict-mcp-config`
  fica sempre.
- Tradução:
  - linha `assistant`: cada bloco `tool_use` com `id` ainda não visto → `tool.requested`
    (`name` sem o prefixo `mcp__`, trocando o `__` seguinte por ` · `: `mcp__notes__read_note` →
    `notes · read_note`; `input` = `JSON.stringify(input)` cortado em 2000 chars).
  - linha `user`: cada bloco `tool_result` com `tool_use_id` já pedido e ainda sem resultado →
    `tool.result` (`ok = is_error !== true`; `preview` = texto do `content`, string ou lista de
    blocos de texto, cortado em 500 chars).
  - `content_block_start` de tipo `text` quando já há texto acumulado → `text.delta` com `"\n\n"`
    (separa os blocos; assim o que foi transmitido é igual ao `text.done`).
- `ClaudeTurnState` ganha `tools: Map<string, 'requested' | 'done'>`.

**CLI falso:** modo `tools` imprime `tools.ndjson`; grava `--mcp-config` recebido no `ARGSFILE`
(já grava todos os argumentos).

- [ ] **2.1 Fixture** `tools.ndjson` a partir da captura real (duas chamadas ok, uma com erro, texto antes e depois), ids trocados por valores fixos, blocos `thinking` mantidos.
- [ ] **2.2 Testes que falham:** sequência do fixture → `session.ref`, `tool.requested`/`tool.result` na ordem, deltas, `text.done` igual à concatenação dos deltas; `tool_use` repetido não duplica; `tool_result` sem pedido é ignorado; `input` gigante é cortado; `content` string e lista; argumentos com um e dois servidores; sem servidores não há `--mcp-config` nem `--allowedTools`; nome de servidor nunca vira flag (vem validado do catálogo, ver Tarefa 3; aqui: `buildClaudeArgs` lança para nome fora de `^[a-z0-9][a-z0-9-]{0,39}$`).
- [ ] **2.3** Rodar → falha. **2.4 Implementar.** **2.5** `pnpm test tests/drivers && pnpm typecheck` → verde.
- [ ] **2.6 Commit:** `feat: claude driver passes MCP servers through and reports tool calls`

### Tarefa 3: servidor MCP de notas e catálogo

**Arquivos:** `mcp-servers/notes.mjs`, `config/notes-sample/{segunda,terca,quarta}.md`,
`config/mcp-servers.json`, `src/registry/mcp-catalog.ts`; testes `tests/mcp/notes.test.ts`,
`tests/registry/mcp-catalog.test.ts`.

**Servidor de notas:** stdio, uma mensagem JSON por linha. Pasta vem de `NOTES_DIR` (obrigatória;
sem ela, sai com código 1). Ferramentas: `list_notes()` → nomes `.md` em ordem alfabética;
`read_note({name})` → conteúdo (até 20 000 chars). `name` precisa casar com
`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.md$`; fora disso, ou arquivo inexistente, ou link simbólico
apontando para fora da pasta → resultado com `isError: true` e texto `note not found`. Método
desconhecido com `id` → erro JSON-RPC `-32601`. Linha que não é JSON é ignorada. Só leitura.

**Catálogo — produz:**

```ts
export type McpServerEntry = McpServerSpec & { description: { pt: string; en: string } };
export async function loadMcpCatalog(file: string, repoRoot: string): Promise<Record<string, McpServerEntry>>;
```

Formato do arquivo: `{ "<name>": { "description": {pt,en}, "command": "node", "args": ["mcp-servers/notes.mjs"], "env": {"NOTES_DIR": "config/notes-sample"} } }`.
Nome casa com `^[a-z0-9][a-z0-9-]{0,39}$`. `command: "node"` vira `process.execPath`. Argumentos
e valores de `env` que começam com `./`, `mcp-servers/` ou `config/` são resolvidos contra
`repoRoot`. Arquivo ausente → catálogo vazio. Arquivo inválido → lança com o motivo (o núcleo não sobe).

- [ ] **3.1 Testes que falham** (o teste do servidor sobe o processo e conversa por stdio): `initialize` ecoa a versão; `tools/list` lista as duas; `list_notes`; `read_note` ok; `../segunda.md`, `/etc/hosts`, `nota.txt`, inexistente e link simbólico para fora → `note not found`; linha lixo não derruba; sem `NOTES_DIR` sai com 1. Catálogo: resolve caminhos, troca `node`, recusa nome inválido, ausente → vazio.
- [ ] **3.2** Rodar → falha. **3.3 Implementar.** **3.4** `pnpm test tests/mcp tests/registry && pnpm typecheck` → verde.
- [ ] **3.5 Commit:** `feat: sample notes MCP server and server catalog`

### Tarefa 4: `BotRegistry` e harness ligado nele

**Arquivos:** `src/registry/registry.ts`, `config/default-bots.json`, `src/harness/harness.ts`;
testes `tests/registry/registry.test.ts`, ajustes em `tests/harness/*.test.ts`.

**Interfaces — produz:**

```ts
// BotConfig passa a morar aqui (harness reexporta o tipo):
export type BotConfig = { id: string; name: string; instructions: string; model: string; mcpServers: string[] };
export type BotInput = Omit<BotConfig, 'id'>;

export class InvalidBotError extends Error { readonly field: 'name' | 'instructions' | 'model' | 'mcpServers' }
export class BotLimitError extends Error {}

export class BotRegistry {
  static async open(opts: { file: string; defaults: BotConfig[]; engines: () => Record<string, string[]>; mcpServers: string[] }): Promise<BotRegistry>;
  list(): BotConfig[];                       // ordem de criação
  get(id: string): BotConfig | null;
  create(input: BotInput): Promise<BotConfig>;
  update(id: string, input: BotInput): Promise<BotConfig>;   // lança UnknownBotError
  remove(id: string): Promise<void>;                          // lança UnknownBotError
}
```

**Regras:**

- Validação: `name` 1–40 chars depois de `trim`, único sem diferenciar maiúsculas; `instructions`
  ≤ 20 000 chars; `model` no formato `engine/model`, com engine em `engines()` e modelo na lista
  daquele engine; `mcpServers` sem repetição, todos no catálogo. No máximo 50 bots.
- `id`: gerado do nome (minúsculas, sem acento, não alfanumérico vira `-`, até 40 chars), com
  sufixo `-2`, `-3`… se já existir; `bot` se sobrar vazio. Nunca muda depois.
- Persistência: `{ "version": 1, "bots": [...] }`, gravado em arquivo temporário na mesma pasta e
  renomeado por cima (atômico). Escritas em fila, uma por vez.
- Abrir: arquivo ausente → grava os padrões. Arquivo ilegível ou fora do esquema → renomeia para
  `bots.json.broken` (sobrescrevendo um `.broken` anterior), registra em `console.error`, grava os
  padrões. Ao **ler**, bot com engine ou servidor que não existe mais é mantido como está (a
  validação estrita vale só para criar e editar).
- Padrões (`config/default-bots.json`): Biscoito `claude/haiku`; **Arquivista** `claude/haiku` com
  `mcpServers: ["notes"]` e instruções para responder a partir das notas; Migalha `fake/careful`;
  Farelo `fake/fast`.

**Harness:** `HarnessDeps.bots` passa a ser `{ list(): BotConfig[]; get(id): BotConfig | null }`
e ganha `mcpCatalog: Record<string, McpServerSpec>`. A cada turno lê o bot na hora (edição vale
no turno seguinte) e monta `mcpServers` com os nomes do bot que existem no catálogo (os que não
existem são pulados). Novo método `isBotBusy(botId): boolean`.

- [ ] **4.1 Testes que falham:** cada regra de validação com o `field` certo; geração de id (`"Café com Leite!"` → `cafe-com-leite`; repetido → `-2`; `"!!!"` → `bot`); criar/editar/apagar persistem e sobrevivem a `open` de novo; 20 `create` simultâneos não se perdem; arquivo com JSON cortado → `.broken` + padrões; bot com engine sumido é listado; o arquivo temporário não fica para trás; harness usa instruções editadas no turno seguinte; `mcpServers` chega ao driver; servidor fora do catálogo é pulado; `isBotBusy`.
- [ ] **4.2** Rodar → falha. **4.3 Implementar.** **4.4** `pnpm test && pnpm typecheck` → verde.
- [ ] **4.5 Commit:** `feat: bot registry persisted on disk`

### Tarefa 5: API de bots, engines e servidores

**Arquivos:** `src/api/server.ts`, `tests/api/server.test.ts`.

| Rota | Resposta |
|---|---|
| `POST /bots` `{name, instructions, model, mcpServers}` | 201 `{bot}` |
| `PUT /bots/:id` (mesmo corpo) | 200 `{bot}` |
| `DELETE /bots/:id` | 200 `{deleted: true}` |
| `GET /engines` | 200 `{engines: [{id, installed, loggedIn, models}]}` (cada `probe()` guardado por 30 s) |
| `GET /mcp-servers` | 200 `{servers: [{name, description: {pt, en}}]}` (sem comando nem caminho) |

Erros novos: `invalid_bot` 400 com `{error, field}`; `bot_busy` 409 (editar ou apagar com turno
ativo daquele bot); `bot_limit` 409. `unknown_bot` 404 já existe. Corpo com campo a mais é recusado
(`invalid_body`). Todas exigem o token. Apagar um bot não apaga a conversa dele do disco.

- [ ] **5.1 Testes que falham:** cada rota feliz; cada erro; sem token → 401; `GET /mcp-servers` não vaza `command`; `GET /engines` chama `probe` uma vez em duas chamadas seguidas; apagar com turno ativo → 409 e o bot continua.
- [ ] **5.2** Rodar → falha. **5.3 Implementar.** **5.4** `pnpm test tests/api && pnpm typecheck` → verde.
- [ ] **5.5 Commit:** `feat: API to manage bots and list engines`

### Tarefa 6: janela — editor de bot e chamadas de ferramenta

**Arquivos:** `web/src/api.ts`, `web/src/useThreads.ts`, `web/src/App.tsx`,
`web/src/components/{BotEditor,Sidebar,Thread}.tsx`, `web/src/i18n/{pt,en}.ts`,
`web/src/styles.css`; testes `tests/web/{api,BotEditor,Thread}.test.tsx`.

**Comportamento:**

- Barra lateral: botão "Novo bot" abaixo da lista. Cabeçalho da conversa: botão "Editar".
- Editor (painel no lugar da conversa, não modal): nome, instruções (textarea), engine e modelo
  (dois seletores; engine não instalado ou não logado aparece desabilitado com o motivo),
  servidores MCP (caixas de seleção com a descrição no idioma da tela), Salvar, Cancelar e, ao
  editar, Apagar (pede confirmação na própria tela, sem `window.confirm`).
- Erro `invalid_bot` marca o campo indicado com a mensagem traduzida; o que foi digitado não se
  perde. `bot_busy` e `bot_limit` aparecem como aviso no topo do editor.
- Depois de salvar: lista de bots recarregada, bot novo selecionado. Depois de apagar: seleciona o primeiro.
- Bot com servidor que saiu do catálogo ou engine ausente: o editor abre, mostra o valor atual
  marcado como indisponível e obriga a escolher um válido para salvar.
- Conversa: abaixo do balão do bot, uma linha por ferramenta: nome (`notes · read_note`) e estado
  (em andamento / ok / falhou), com texto e não só cor.
- Chaves i18n novas nos dois idiomas (o teste de paridade já cobra).

- [ ] **6.1 Testes que falham:** `api.ts` (cada chamada nova, erro com `field`); `BotEditor` em jsdom (cria com os valores digitados; erro de campo aparece no campo; engine indisponível desabilitado; Apagar só depois de confirmar; Cancelar não chama a API); `Thread` mostra as ferramentas com estado em texto.
- [ ] **6.2** Rodar → falha. **6.3 Implementar.** **6.4** `pnpm test && pnpm typecheck && pnpm build:web` → verde.
- [ ] **6.5 Commit:** `feat: create and edit bots in the window, show tool calls`

### Tarefa 7: ligar no núcleo e verificar

**Arquivos:** `src/api/main.ts`, `tests/api/main.test.ts`, `tests/drivers/claude.live.test.ts`, `README.md`.

- `main.ts`: carrega o catálogo (`config/mcp-servers.json`), abre o registry em `<home>/bots.json`
  com os padrões, cria o harness com os dois. `engines()` do registry = drivers registrados e seus
  modelos (`fake`: `fast`, `careful`; `claude`: `haiku`, `sonnet`, `opus`).

- [ ] **7.1 Testes que falham** (`main.test.ts`, CLI falso): primeira execução cria `bots.json` com os quatro padrões; criar um bot por HTTP, reiniciar o núcleo, o bot continua lá; turno do Arquivista com o CLI falso em modo `tools` grava `tool.requested` e `tool.result`, e o CLI recebeu `--mcp-config` apontando para `mcp-servers/notes.mjs`.
- [ ] **7.2** Rodar → falha. **7.3 Implementar.** **7.4** `pnpm test && pnpm typecheck` → verde.
- [ ] **7.5 Teste real opt-in:** driver real + servidor de notas real: pergunta "o que foi decidido na segunda?" → a resposta contém o dado da nota e houve ao menos um `tool.result` ok; pedir `../../etc/hosts` não devolve conteúdo de fora.
- [ ] **7.6 Verificação no app:** criar um bot novo pela tela e conversar; editar as instruções e ver o efeito; Arquivista responde das notas com as chamadas aparecendo; apagar o bot; fechar e abrir: os bots criados continuam; sem processo `claude` ou `notes.mjs` sobrando.
- [ ] **7.7** README: seção "Bots" e "MCP servers" (como adicionar um ao catálogo; aviso de que é um comando que roda na máquina).
- [ ] **7.8 Commit:** `feat: bots come from the registry; Arquivista reads notes over MCP`

### Tarefa 8: fecho

- [ ] **8.1** Quadro (cartões da etapa 4).
- [ ] **8.2** Revisão do branch inteiro por revisor independente; críticos e importantes corrigidos com teste que falha antes; menores listados para o Mateus.
- [ ] **8.3** Explicar: registry (config → instância), repasse x gateway (o que o núcleo vê e o que não vê), por que o comando MCP nunca vem da janela.

## Fora desta etapa

- Adicionar servidor MCP pela janela, ou servidor com credencial (etapa 6, com o gateway).
- Aprovar chamada de ferramenta (etapa 7). Aqui o bot usa livremente os servidores que lhe foram dados, e todos são só leitura.
- Modo `auto` e `allowedEngines` (etapa 8). `delegate` e threads com vários bots (etapas 6 e 9).
- Segundo engine real (etapa 5): o seletor de engine já fica pronto para ele.
- Mostrar a entrada e o resultado completos de cada chamada na tela (ficam no arquivo de eventos; a tela mostra nome e estado).
