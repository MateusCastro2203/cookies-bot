# Etapa 6: gateway MCP e ferramentas internas — Plano de implementação

> **Para quem executa:** SUB-SKILL OBRIGATÓRIA: superpowers:executing-plans (execução inline; o
> Claude escreve tudo e explica). Passos usam caixas (`- [ ]`).

**Objetivo:** o núcleo passa a ficar no meio de toda chamada de ferramenta. O engine enxerga um
único servidor MCP (o gateway do núcleo); o gateway repassa para os servidores reais e oferece
ferramentas internas, entre elas `delegate`, com que um bot pede uma tarefa a outro.

**Arquitetura:** o núcleo ganha a rota `POST /mcp` (servidor MCP por HTTP) e vira **cliente** MCP
dos servidores do catálogo. Cada turno recebe um token próprio; o gateway usa o token para saber
qual bot está chamando, filtrar o que ele pode ver e carimbar os eventos. Como o gateway vê cada
chamada, é ele quem emite `tool.requested` e `tool.result`: o driver para de traduzir chamadas de
ferramenta, e o repasse da etapa 4 é removido. `delegate` cria um **turno filho** na mesma thread
e devolve o texto final do filho como resultado da ferramenta.

**Stack:** entra `@modelcontextprotocol/sdk`, usado só do lado **cliente** (falar com servidores
de terceiros pede o protocolo inteiro: negociação de versão, paginação, ciclo de vida). O lado
servidor (`/mcp`) é escrito à mão em cima do Hono: são cinco métodos JSON-RPC, e assim o token, o
filtro por bot e o fluxo de resposta ficam visíveis no nosso código.

**Spec:** `docs/specs/2026-12-10-bots-plataforma-design.md` (§5.1 Gateway MCP, Time, regras de
thread; §6 linha 6). Etapa 5 (segundo engine) está adiada: esta etapa roda com `claude` + `fake`.

## Restrições globais

- Código e erros do núcleo em inglês; texto de tela em pt e en; a API devolve códigos.
- O comando de um servidor MCP continua vindo só de `config/mcp-servers.json`.
- **Dois tokens, dois mundos.** O token da janela vale para a API e nunca para `/mcp`. O token de
  turno vale só para `/mcp`, só enquanto o turno está ativo, e nunca para a API.
- O token de turno não aparece em argumento de processo (qualquer programa local lê `ps`): vai em
  um arquivo com permissão `0600`, apagado ao fim do turno.
- Ferramentas nativas do engine seguem desligadas; o bot só enxerga o gateway.
- **Conector configurado = conector carregado na sessão** (requisito do Mateus, 2026-12-11): toda
  sessão do engine que roda para um bot tem as ferramentas de **todos** os conectores configurados
  naquele bot, desde o começo do turno, inclusive em sessão retomada e logo depois de uma edição.
  Conector que não carregou não pode sumir em silêncio: aparece como falha na conversa.
- Sem dados reais ou corporativos. Só assinatura; nada de chave de API.
- Testes automáticos não chamam o CLI real (teste real é opt-in, `COOKIES_LIVE=1`).
- Commit e push só com ok do Mateus.

## Fatos medidos (CLI `claude` 2.1.341, 2026-12-11)

- `--mcp-config <arquivo.json>` com
  `{"mcpServers":{"cookies":{"type":"http","url":"http://127.0.0.1:PORTA/mcp","headers":{"Authorization":"Bearer <token>"}}}}`
  funciona em `-p` junto de `--strict-mcp-config`, `--tools ""` e `--allowedTools mcp__cookies`.
  O cabeçalho vai em **todas** as requisições.
- Sequência por processo do CLI, tudo `POST /mcp` com `Accept: application/json, text/event-stream`:
  1. `server/discover` (protocolo `2026-07-28`). Responder erro JSON-RPC `-32601` basta: o CLI cai para o passo 2.
  2. `initialize` (`protocolVersion: "2025-11-25"`). Responder ecoando a versão.
  3. `notifications/initialized` (sem `id`) → responder `202` sem corpo.
  4. `GET /mcp` (stream do servidor para o cliente) → responder `405`; o CLI segue normalmente.
  5. `tools/list`, depois um `tools/call` por chamada.
- Não há `Mcp-Session-Id`: o servidor pode ser sem estado, cada `POST` é independente.
- Nomes vistos pelo modelo: `mcp__cookies__<nome>`. Um nome com `__` no meio
  (`notes__read_note` → `mcp__cookies__notes__read_note`) funciona.
- `tools/call` traz `params._meta["claudecode/toolUseId"]` e `params._meta.progressToken`.
- O modelo faz chamadas **em paralelo** quando uma não depende da outra.
- **Tempo limite: resposta JSON simples que demora mais de 60 s é cortada** pelo CLI
  ("The operation timed out", `is_error`). Três saídas medidas com uma chamada de 80 s, todas ok:
  `MCP_TOOL_TIMEOUT=300000` no ambiente; resposta `text/event-stream` com `notifications/progress`
  a cada 10 s; resposta `text/event-stream` só com comentários `: keep-alive` a cada 10 s.
  Decisão: **toda** `tools/call` responde em `text/event-stream` com comentário a cada 15 s e o
  resultado no fim. Fica do lado do servidor e não depende de configuração do engine.
- Matar o CLI no meio de uma chamada fecha o socket HTTP em cerca de 3 s: o gateway percebe e
  pode abortar o trabalho pendente.

## Review Focus

0. Bot com conector configurado cuja sessão **não** tem as ferramentas dele (sessão retomada,
   conector recém-adicionado, conector que falhou ao subir) → as ferramentas estão lá, ou a falha
   está visível na conversa. Nunca ausência silenciosa.

1. Token de turno usado depois que o turno acabou, ou token inventado → `401`; nenhuma ferramenta roda.
2. Página de navegador tentando `POST /mcp` (requisição com cabeçalho `Origin`) → recusada, mesmo com token.
3. Bot pede ferramenta que não é dele (servidor fora da lista do bot, `delegate` sem permissão) →
   a ferramenta nem aparece no `tools/list`, e chamar pelo nome devolve erro sem executar.
4. `delegate` em laço (A delega a B que delega a A; bot delega a si mesmo; 50 delegações) →
   barrado por profundidade e por total de turnos filhos; o turno raiz termina, não trava.
5. Cancelar o turno raiz com um filho rodando → os dois terminam como cancelados; não sobra
   processo `claude` nem turno "respondendo" na tela.
6. Servidor de conector que não sobe, cai no meio ou não responde → a chamada volta como erro em
   tempo limitado; o turno segue; a próxima chamada tenta subir o servidor de novo.
7. Fechar o app com conectores abertos → nenhum processo de servidor MCP sobra.
8. Filho que demora mais de 60 s → o pai recebe o resultado (o caso que o limite do CLI quebraria).

## Mapa de arquivos

| Arquivo | Papel |
|---|---|
| `src/core/events.ts`, `src/core/fold.ts` (mudam) | `turn.started` ganha `parentTurnId` e `task`; mensagens de turno filho |
| `src/drivers/driver.ts` (muda) | `mcpEndpoint: {url, token} \| null`; sai `mcpServers`; saem as saídas de ferramenta |
| `src/gateway/tokens.ts` (novo) | emite, resolve e revoga tokens de turno |
| `src/gateway/connectors.ts` (novo) | cliente MCP dos servidores do catálogo: sobe sob demanda, lista, chama, encerra |
| `src/gateway/gateway.ts` (novo) | `listTools` e `callTool` por turno: filtro, eventos, limites |
| `src/gateway/internal-tools.ts` (novo) | `delegate` e `read_thread` |
| `src/gateway/http.ts` (novo) | rota `/mcp`: JSON-RPC, autenticação por token de turno, resposta em stream |
| `src/harness/harness.ts` (muda) | token por turno; turnos filhos; cancelamento em cascata |
| `src/drivers/claude.ts` (muda) | arquivo de config `0600` apontando para o gateway; sai o repasse e a tradução de ferramentas |
| `src/drivers/fake.ts`, `config/fake-script.json` (mudam) | o fake chama ferramentas do gateway por HTTP, roteirizado |
| `src/registry/registry.ts`, `config/default-bots.json` (mudam) | `internalTools` por bot; bot padrão novo "Maestro" |
| `src/api/server.ts`, `src/api/main.ts` (mudam) | monta o gateway; `GET /internal-tools`; encerra conectores ao sair |
| `web/src/components/{Thread,BotEditor}.tsx`, `web/src/i18n/*`, `web/src/styles.css` (mudam) | turno filho na conversa; ferramentas internas no editor |

---

### Tarefa 1: contrato — turno filho, endpoint do gateway, ferramentas internas do bot

**Arquivos:** `src/core/events.ts`, `src/core/fold.ts`, `src/drivers/driver.ts`,
`src/registry/registry.ts`; testes `tests/core/child-turn.test.ts`, `tests/registry/registry.test.ts`.

**Interfaces — produz:**

```ts
// events.ts — turn.started ganha dois campos opcionais
'turn.started': { engine: string; model: string; parentTurnId?: string; task?: string }  // task ≤ 4 000 chars

// fold.ts
type Message = { /* como hoje */ parentTurnId: string | null; task: string | null };
// ThreadState.activeTurnId continua sendo o turno RAIZ.

// driver.ts
type McpEndpoint = { url: string; token: string };
type TurnInput = { prompt; model; systemPrompt; mcpEndpoint: McpEndpoint | null; sessionRef; signal };
// saem: TurnInput.mcpServers, McpServerSpec daqui (vai para registry/mcp-catalog.ts),
//       DriverOutput 'tool.requested' e 'tool.result'.

// registry.ts
type InternalTool = 'delegate' | 'read_thread';
type BotConfig = { /* como hoje */ internalTools: InternalTool[] };  // ausente no arquivo → []
```

**Regras da dobra:** `turn.started` com `parentTurnId` cria a mensagem do filho com
`parentTurnId` e `task`, e **não** mexe em `activeTurnId`. `turn.completed` / `turn.failed` de um
filho também não. Fim do turno raiz com filho ainda em `streaming` marca o filho como `cancelled`
(um turno raiz encerrado não pode ter filho rodando).

- [ ] **1.1 Testes que falham:** ida e volta dos campos novos; `task` com 4 001 chars recusada; dobra das três regras acima; pureza; `bots.json` sem `internalTools` abre com `[]`; valor desconhecido em `internalTools` é `invalid_bot` com `field: 'internalTools'`; repetido é recusado.
- [ ] **1.2** Rodar → falha. **1.3 Implementar** (ajustar os chamadores até `pnpm typecheck` passar; a remoção do repasse nos drivers fica na tarefa 6, aqui só os tipos). **1.4** `pnpm test && pnpm typecheck` → verde.
- [ ] **1.5 Commit:** `feat: contract for child turns and the gateway endpoint`

### Tarefa 2: tokens de turno e núcleo do gateway (sem HTTP)

**Arquivos:** `src/gateway/tokens.ts`, `src/gateway/gateway.ts`; testes `tests/gateway/{tokens,gateway}.test.ts`.

**Interfaces — produz:**

```ts
// tokens.ts
type TurnGrant = { threadId: string; turnId: string; botId: string; rootTurnId: string; depth: number; signal: AbortSignal };
class TurnTokens {
  issue(grant: TurnGrant): string;            // 32 bytes aleatórios, base64url
  resolve(token: string): TurnGrant | null;
  revoke(token: string): void;
}

// gateway.ts
type ToolSpec = { name: string; description: string; inputSchema: object };
type ToolOutcome = { text: string; isError: boolean };
type ConnectorPool = {                         // implementado na tarefa 3; falso nos testes daqui
  listTools(server: string): Promise<ToolSpec[]>;
  callTool(server: string, tool: string, args: unknown, signal: AbortSignal): Promise<ToolOutcome>;
};
type InternalToolHandler = { spec: ToolSpec; run(grant: TurnGrant, args: unknown, signal: AbortSignal): Promise<ToolOutcome> };
class Gateway {
  constructor(deps: { bots: BotSource; connectors: ConnectorPool; internal: Record<InternalTool, InternalToolHandler>;
                      catalog: string[]; emit(event: CanonicalEvent): Promise<void> });
  listTools(grant: TurnGrant): Promise<ToolSpec[]>;
  callTool(grant: TurnGrant, name: string, args: unknown, signal: AbortSignal): Promise<ToolOutcome>;
}
```

**Regras:**

- Nome exposto de ferramenta de conector: `<servidor>__<ferramenta>`; interna: o nome puro
  (`delegate`). Nome exibido no evento: `notes · read_note` / `delegate`.
- O bot é relido do registry a cada chamada. Vê as ferramentas dos servidores em
  `bot.mcpServers` que existem no catálogo, mais as de `bot.internalTools`.
- Ferramenta de conector cujo nome exposto não casa com `^[A-Za-z0-9_-]{1,64}$`, ou repetido, é
  deixada de fora (com aviso no log).
- `listTools` sobe e consulta **todos** os conectores do bot (é a primeira coisa que o engine pede
  ao iniciar, então o conector fica carregado antes de o modelo responder).
- Servidor que falha ao listar não derruba o `listTools`: as ferramentas dele ficam de fora daquela
  lista **e** o gateway grava o par `tool.requested` / `tool.result` com `ok: false`, nome
  `<servidor> · connect` e a causa resumida no `preview`. Na tela vira `notes · connect falhou`.
- `callTool`: nome fora da lista do bot → `{isError: true, text: 'unknown tool'}` **sem** executar
  e sem evento. Caso contrário: emite `tool.requested` (`toolId` = uuid novo, `input` cortado em
  2 000), executa, emite `tool.result` (`preview` cortado em 500). Exceção vira resultado de erro,
  nunca exceção para quem chamou. Texto devolvido ao modelo cortado em 100 000 chars.
- Tempo limite de conector: 60 s por chamada (`delegate` tem o próprio, tarefa 4).

- [ ] **2.1 Testes que falham:** token emitido resolve, revogado não, inventado não, dois tokens nunca iguais; lista filtrada por bot; servidor fora do catálogo ou do bot some; nome inválido some; servidor que falha ao listar fica de fora sem derrubar e grava a falha `<servidor> · connect`; bot com dois conectores recebe as ferramentas dos dois; conector acrescentado ao bot entre duas chamadas aparece na seguinte; `callTool` feliz emite os dois eventos com o mesmo `toolId` e o contexto do `grant`; ferramenta de outro bot não executa; conector que lança vira `isError`; tempo limite com relógio falso; cortes de tamanho; bot apagado no meio → `unknown tool`.
- [ ] **2.2** Rodar → falha. **2.3 Implementar.** **2.4** `pnpm test tests/gateway && pnpm typecheck` → verde.
- [ ] **2.5 Commit:** `feat: turn tokens and the gateway core`

### Tarefa 3: conectores — o núcleo como cliente MCP

**Arquivos:** `src/gateway/connectors.ts`, `package.json`; teste `tests/gateway/connectors.test.ts`
(usa o `mcp-servers/notes.mjs` real e servidores de teste em `tests/fixtures/mcp/`).

**Interface — produz:** `class Connectors implements ConnectorPool { constructor(catalog: Record<string, McpServerEntry>); stop(): Promise<void> }`.

**Regras:**

- `pnpm add @modelcontextprotocol/sdk`. Antes de escrever, ler no pacote instalado a API de
  `Client` e `StdioClientTransport` (não confiar na memória da API).
- Um processo por servidor do catálogo, **subido na primeira chamada** e reaproveitado entre turnos.
- Subida com tempo limite de 10 s. Processo que morreu ou falhou ao subir é descartado; a próxima
  chamada tenta de novo.
- Ambiente do processo: só `PATH` e o `env` do catálogo (nada de `COOKIES_*`, nada de tokens).
- `callTool` junta os blocos `text` do resultado com `\n`; `isError` do servidor é repassado.
  `signal` abortado rejeita na hora (a chamada pendente é abandonada).
- `stop()` encerra todos os processos (SIGTERM, SIGKILL após 2 s) e espera saírem.

- [ ] **3.1 Testes que falham:** lista e chama o servidor de notas real; duas chamadas usam o mesmo processo (pid igual); servidor que sai na hora → erro, e chamada seguinte tenta de novo; servidor que nunca responde ao `initialize` → erro em tempo limitado; servidor que morre no meio de uma chamada → erro, sem travar; `stop()` não deixa processo vivo (inclusive um que ignora SIGTERM); o processo filho não recebe `COOKIES_TOKEN`.
- [ ] **3.2** Rodar → falha. **3.3 Implementar.** **3.4** `pnpm test tests/gateway && pnpm typecheck` → verde.
- [ ] **3.5 Commit:** `feat: connector pool, the core as an MCP client`

### Tarefa 4: harness — token por turno, turnos filhos, `delegate` e `read_thread`

**Arquivos:** `src/harness/harness.ts`, `src/gateway/internal-tools.ts`; testes
`tests/harness/child-turns.test.ts`, `tests/gateway/internal-tools.test.ts`.

**Interfaces — produz:**

```ts
// harness.ts
type HarnessDeps = { bus; store; drivers; bots; tokens: TurnTokens; gatewayUrl: () => string | null };  // sai mcpCatalog
class Harness {
  /** Roda um turno do bot alvo dentro do turno raiz do pai e devolve o texto final. */
  runChildTurn(parent: TurnGrant, input: { botId: string; task: string }): Promise<string>;
  emit(event: CanonicalEvent): Promise<void>;   // passa a ser público: o gateway grava por aqui
}
class DelegationLimitError extends Error {}     // profundidade ou total excedido

// internal-tools.ts
function internalTools(deps: { harness: Pick<Harness, 'runChildTurn' | 'history'>; bots: BotSource }): Record<InternalTool, InternalToolHandler>;
```

**Regras:**

- Todo turno (raiz ou filho) recebe um token, emitido antes de chamar o driver e revogado no
  `finally`. O driver recebe `mcpEndpoint: { url: gatewayUrl(), token }`, ou `null` se o gateway
  não estiver no ar.
- Turno filho: `turn.started` com `parentTurnId` e `task`; **sem** `user.message`; `sessionRef`
  sempre `null` e a sessão dele não é lembrada; `depth = pai + 1`; sinal de aborto ligado ao do pai.
  Não passa por `activeByThread` (a thread já está reservada pela raiz), mas entra na conta de
  `isBotBusy`.
- Limites: profundidade máxima 2 (raiz → filho → neto); no máximo 8 turnos filhos por turno raiz;
  no máximo 10 min por filho. Estourou → `DelegationLimitError` (ou aborto do filho, no caso do tempo).
- `runChildTurn` resolve com o texto do `text.done` do filho; rejeita se o filho falhar ou for cancelado.
- `recoverInterrupted` fecha também turnos filhos que ficaram abertos.
- `delegate({bot, task})`: `bot` é um id existente e diferente do próprio; `task` 1 a 4 000 chars.
  Devolve o texto do filho; erro (bot desconhecido, limite, falha do filho) vira `isError` com
  mensagem curta em inglês que o modelo consegue ler. A descrição da ferramenta lista os bots
  disponíveis (id e nome), montada na hora.
- `read_thread({})`: sem parâmetro de thread, sempre a thread do próprio token. Devolve as
  mensagens já concluídas (usuário e bots, com o nome de quem falou), no máximo as 50 últimas e
  20 000 chars.

- [ ] **4.1 Testes que falham** (drivers de teste, sem HTTP): filho grava `turn.started` com pai e tarefa e termina; o pai recebe o texto; filho que falha rejeita e o pai continua; A→B→A barrado na profundidade; nono filho barrado; delegar a si mesmo ou a bot inexistente → erro sem turno; cancelar a raiz cancela o filho e os dois gravam `cancelled`; dois filhos em paralelo não misturam eventos; filho nunca recebe `sessionRef`; token do turno deixa de resolver depois do fim (inclusive em falha); `isBotBusy` do bot alvo durante a delegação; `read_thread` devolve só a thread do token e respeita os cortes; núcleo reaberto fecha filho pendente.
- [ ] **4.2** Rodar → falha. **4.3 Implementar.** **4.4** `pnpm test && pnpm typecheck` → verde.
- [ ] **4.5 Commit:** `feat: child turns, delegate and read_thread`

### Tarefa 5: rota `/mcp`

**Arquivos:** `src/gateway/http.ts`, `src/api/server.ts`; teste `tests/gateway/http.test.ts`.

**Interface — produz:** `function mountGateway(app: Hono, deps: { gateway: Gateway; tokens: TurnTokens }): void`,
chamada em `createApp` **antes** do middleware do token da janela.

**Regras:**

- Só `POST /mcp`. Outros métodos → `405`. Requisição com cabeçalho `Origin` → `403` (navegador
  não fala com o gateway). CORS não se aplica a esta rota.
- `Authorization: Bearer <token de turno>`; token que não resolve → `401`. O token da janela aqui → `401`.
- Corpo: uma mensagem JSON-RPC, no máximo 1 MiB. Não é JSON → erro `-32700`.
- Sem `id` (notificação) → `202` sem corpo.
- `initialize` → ecoa `protocolVersion`, `capabilities: {tools: {}}`, `serverInfo: {name: 'cookies', version}`.
  `ping` → `{}`. `tools/list` → `gateway.listTools`. Método desconhecido (inclui `server/discover`) → `-32601`.
- `tools/call` → resposta `text/event-stream`: comentário `: keep-alive` a cada 15 s e, no fim, um
  evento `message` com a resposta JSON-RPC (`{content: [{type: 'text', text}], isError?}`).
  Conexão fechada pelo cliente aborta o `signal` passado ao `callTool`.
- Argumentos que não são objeto → erro `-32602`, sem executar.

- [ ] **5.1 Testes que falham:** a sequência medida do CLI inteira (discover → initialize → initialized → GET → tools/list → tools/call) com as respostas esperadas; cada recusa (sem token, token da janela, token revogado, `Origin` presente, corpo gigante, JSON quebrado); token de turno nas rotas da API → `401`; `tools/call` lento manda keep-alive antes do resultado (relógio falso); cliente que desconecta aborta o sinal; duas chamadas em paralelo com o mesmo token respondem cada uma com o seu `id`.
- [ ] **5.2** Rodar → falha. **5.3 Implementar.** **5.4** `pnpm test tests/gateway tests/api && pnpm typecheck` → verde.
- [ ] **5.5 Commit:** `feat: MCP endpoint of the gateway`

### Tarefa 6: drivers falam com o gateway; repasse removido

**Arquivos:** `src/drivers/claude.ts`, `src/drivers/fake.ts`, `config/fake-script.json`; testes
`tests/drivers/{claude,fake}.test.ts`, `tests/fixtures/fake-claude.mjs`.

**Regras — claude:**

- Com `mcpEndpoint`: grava `<cwd>/mcp-<uuid>.json` com modo `0600` contendo a entrada `cookies`
  (`type: "http"`, `url`, cabeçalho `Authorization`), passa `--mcp-config <arquivo>` e
  `--allowedTools mcp__cookies`, e apaga o arquivo no `finally` (também em aborto e em falha).
  Sem `mcpEndpoint`: nenhuma das duas flags.
- O token **nunca** entra em `args`. `--strict-mcp-config`, `--tools ""` e o `deny Read` continuam.
- Saem `tool_use` / `tool_result` da tradução e `MCP_SERVER_NAME_RE`. Fica o separador `\n\n`
  entre blocos de texto.

**Regras — fake:** uma resposta do roteiro pode ter `calls: [{ tool, arguments }]`. Antes de
emitir o texto, o fake faz `tools/call` por HTTP no `mcpEndpoint` para cada uma e acrescenta o
texto devolvido à resposta. Sem `mcpEndpoint`, ou com erro HTTP, a resposta diz isso em texto
(não lança). Roteiro novo: mensagem começando com `notas` chama `notes__list_notes`.

- [ ] **6.1 Testes que falham:** `buildClaudeArgs` com e sem endpoint; o token não aparece em nenhum argumento; arquivo criado com `0600`, conteúdo certo, apagado depois de turno ok, falho e abortado (CLI falso registra o que leu do arquivo); turno gravado com ferramentas ainda produz o texto completo e nenhuma saída de ferramenta; fake com `calls` contra um servidor HTTP de teste.
- [ ] **6.2** Rodar → falha. **6.3 Implementar.** **6.4** `pnpm test && pnpm typecheck` → verde.
- [ ] **6.5 Commit:** `feat: drivers reach tools through the gateway; passthrough removed`

### Tarefa 7: ligar no núcleo, API e janela

**Arquivos:** `src/api/main.ts`, `src/api/server.ts`, `config/default-bots.json`, `web/src/api.ts`,
`web/src/components/{Thread,BotEditor}.tsx`, `web/src/App.tsx`, `web/src/i18n/{pt,en}.ts`,
`web/src/styles.css`; testes `tests/api/{server,main}.test.ts`, `tests/web/{Thread,BotEditor}.test.tsx`.

**Comportamento:**

- `main.ts`: cria `TurnTokens`, `Connectors`, `Gateway` e o harness; `gatewayUrl` devolve
  `http://127.0.0.1:<porta>/mcp` depois que o servidor sobe; ao encerrar, espera `connectors.stop()`.
- API: corpo de bot aceita `internalTools`; `GET /internal-tools` → `{tools: ['delegate', 'read_thread']}`.
- Bot padrão novo: **Maestro** (`claude/haiku`, `internalTools: ['delegate', 'read_thread']`, sem
  servidores), com instruções para repassar perguntas sobre notas ao Arquivista e responder com o
  que voltar. Só entra em instalação nova; em `bots.json` existente cria-se pela tela.
- Editor: grupo "Ferramentas internas" com uma caixa por ferramenta e descrição no idioma da tela.
- Conversa: mensagem de turno filho aparece recuada logo abaixo da mensagem do pai, com o nome do
  bot que respondeu e a tarefa recebida ("Maestro pediu: …"). O autor de cada mensagem de bot
  passa a vir do `botId` da mensagem (hoje é sempre o bot da conversa); bot apagado aparece pelo id.
- O chip de ferramenta continua igual; `delegate` aparece como uma chamada do pai.

- [ ] **7.1 Testes que falham:** `main.test.ts` com o fake: turno do roteiro `notas` grava `tool.requested`/`tool.result` vindos do gateway e o texto traz a lista de notas; com o CLI falso, o arquivo de config aponta para a porta do núcleo e o token dele funciona em `/mcp` durante o turno e dá `401` depois; após SIGTERM não sobra `notes.mjs`. `server.test.ts`: `internalTools` no corpo, valor inválido, `GET /internal-tools`. Janela: filho recuado com autor e tarefa; autor por `botId`; caixas de ferramentas internas salvam.
- [ ] **7.2** Rodar → falha. **7.3 Implementar.** **7.4** `pnpm test && pnpm typecheck && pnpm build:web` → verde.
- [ ] **7.5 Commit:** `feat: gateway wired into the core; delegation shown in the window`

### Tarefa 8: verificação real e fecho

- [ ] **8.1 Teste real opt-in** (`tests/gateway/gateway.live.test.ts`): bot sem conector conversa, ganha o conector `notes` por edição (sem mudar as instruções, logo a sessão é **retomada**) e no turno seguinte usa a ferramenta; Arquivista pelo gateway responde o dia do piloto a partir da nota; Maestro delega ao Arquivista e a resposta final traz o dado da nota; uma ferramenta de teste que demora 150 s devolve o resultado (keep-alive além dos 80 s já medidos); cancelar no meio de uma delegação não deixa processo `claude`.
- [ ] **8.2 Verificação no app:** marcar `notes` no Biscoito pelo editor e, na mesma conversa, pedir uma nota (o conector tem de estar carregado); conversar com o Arquivista (chips vindos do gateway); criar ou usar o Maestro e pedir algo das notas (turno filho aparece recuado, com a tarefa); cancelar durante a delegação; marcar `delegate` em outro bot pelo editor; fechar o app: nenhum processo `claude` ou `notes.mjs` sobrando.
- [ ] **8.3** README: seção "Gateway" (dois tokens, o que o núcleo vê agora, `delegate` e seus limites); atualizar "MCP servers" (sai o texto do repasse).
- [ ] **8.4** Quadro; revisão do branch por revisor independente; críticos e importantes corrigidos com teste que falha antes; menores listados.
- [ ] **8.5** Explicar: gateway (cliente e servidor ao mesmo tempo), por que dois tokens, turno filho e por que ele começa em sessão nova, o que o limite de 60 s ensinou.
- [ ] **8.6 Commit:** `docs: gateway and delegation`

## Fora desta etapa

- Aprovar chamada de ferramenta (etapa 7): o broker entra dentro do `callTool` do gateway.
- `post_to_thread`, mensagens endereçadas com `@bot` e threads com vários bots lado a lado (etapa 9).
- Restringir a quais bots cada bot pode delegar (etapa 9, junto com o time de exemplo).
- Conector com credencial (conta pessoal) e adicionar servidor pela janela.
- Segundo engine real (etapa 5, adiada). O `fake` chamando o gateway cobre "dois engines, mesmas ferramentas".
- Mostrar entrada e resultado completos de cada chamada na tela.
