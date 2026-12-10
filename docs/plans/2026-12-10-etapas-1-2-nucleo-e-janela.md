# Cookies-Bot · Etapas 1–2 (núcleo mínimo + janela) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Autoria mista (decisão do Mateus):** cada tarefa tem dono. `[Claude]` = Claude implementa.
> `[Mateus]` = Claude escreve os testes e o esqueleto com assinaturas, **o Mateus escreve o corpo**,
> Claude revisa. Um agente nunca implementa o corpo de uma tarefa `[Mateus]`; ele para e entrega.

**Goal:** abrir uma janela desktop do Cookies-Bot em que se conversa com bots falsos, com streaming, cancelamento e histórico que sobrevive a fechar e reabrir.

**Architecture:** dois processos. O núcleo (Node) é dono dos turnos: driver → harness → store (NDJSON) → bus → SSE. A janela (Electron + React) só manda comandos HTTP e dobra eventos em estado. A casca Electron sobe o núcleo como processo filho e entrega à janela o endereço e um token.

**Tech Stack:** TypeScript rodando direto no Node 25 (sem build no núcleo), pnpm, Vitest, Zod, Hono (`@hono/node-server`), Electron, React + Vite.

**Spec:** `bots/docs/specs/2026-12-10-bots-plataforma-design.md` — este plano cobre as etapas 1 e 2 da §6. As etapas 3–10 terão planos próprios.

## Global Constraints

- Tudo vive em `bots/` no repo `AI-estudos`. Trabalhar em branch `cookies-bot/etapas-1-2`, não em `master`.
- O núcleo escuta **somente** em `127.0.0.1`.
- Nenhuma chamada a API paga de LLM. Nestas etapas o único driver é o `fake`.
- Nenhum código copiado do OpenMausBot; ele é só leitura de referência.
- Dados de execução em `~/.cookies-bot/` (variável `COOKIES_HOME` troca o lugar). Nada de transcript no git.
- Poucas dependências: só as do Tech Stack acima.
- Núcleo em TypeScript que o Node executa sem transpilar: `erasableSyntaxOnly`, imports com extensão `.ts`, sem `enum` e sem parameter properties.
- Só macOS. Sem assinatura, installedr ou atualização automática.
- **Código em inglês:** nomes de variáveis, funções, tipos e campos, comentários, nomes de teste e mensagens de erro do código. Decisão do Mateus em 2026-12-10.
- **Interface em português e inglês** (decisão do Mateus em 2026-12-10). Todo texto que aparece na janela vem de um dicionário, nunca escrito direto no componente. Documentação em português.
- Commits seguem a convenção de trailer do repo; commitar só com o ok do Mateus na execução.

## Review Focus

Entradas e falhas que a spec implica e que mais machucam quem usa. Cada uma tem teste na tarefa dona.

1. **`threadId` malicioso ou estranho** (`../x`, vazio, com `/`) → recusado com erro claro; nenhum arquivo fora de `COOKIES_HOME`. Tarefas 3 e 6.
2. **Driver falha no meio da resposta** → `turn.failed` publicado, texto parcial preservado, núcleo de pé, turno seguinte funciona. Tarefa 5.
3. **Mesmo evento chega duas vezes** (histórico + SSE se sobrepõem ao abrir a janela) → a dobra ignora o repetido; nada duplica na tela. Tarefa 7.
4. **Processo morreu no meio de uma escrita** e deixou a última linha do NDJSON cortada → a leitura devolve os eventos válidos e ignora a linha quebrada. Tarefa 3.
5. **Segunda mensagem na mesma thread com turno ainda ativo** → recusada (409), sem dois turnos intercalando texto. Tarefas 5 e 6.

Também testado, por ser local mas exposto a qualquer página do navegador: pedido sem token → 401 (Tarefa 6).

## Estrutura de arquivos

```
bots/
  package.json  tsconfig.json  vitest.config.ts  vite.config.ts  .gitignore
  config/fake-script.json        roteiro do driver fake
  src/core/events.ts             esquema e tipos do evento canônico
  src/core/bus.ts                publish/subscribe em memória
  src/core/store.ts              NDJSON por thread
  src/core/fold.ts               eventos → estado da thread (usado pelo núcleo e pela janela)
  src/drivers/driver.ts          contrato Driver
  src/drivers/fake.ts            driver roteirizado
  src/harness/harness.ts         dono dos turnos
  src/api/server.ts              rotas HTTP + SSE
  src/api/main.ts                ponto de entrada do processo do núcleo
  desktop/main.mjs               casca Electron: sobe o núcleo, abre a janela
  desktop/preload.cjs            entrega apiBase e token à janela
  web/index.html
  web/src/main.tsx  App.tsx  api.ts  useThreads.ts  styles.css
  web/src/components/Sidebar.tsx  Thread.tsx  Composer.tsx
  tests/…                        espelha src/
```

Um desvio da spec, proposto aqui: a lista de tipos da §5.1 não tem evento para a fala do usuário, e sem ele não dá para reconstruir a conversa. Este plano adiciona **`user.message`**.

---

## Etapa 1 — Núcleo mínimo

### Task 1 `[Claude]`: Projeto + evento canônico

**Files:** Create `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `src/core/events.ts`; Test `tests/core/events.test.ts`

**Interfaces — Produces:**

```ts
// src/core/events.ts
export type EventType =
  | 'user.message' | 'turn.started' | 'text.delta' | 'text.done'
  | 'turn.usage' | 'turn.completed' | 'turn.failed';

export type EventData = {
  'user.message':   { text: string };
  'turn.started':   { engine: string; model: string };
  'text.delta':     { text: string };
  'text.done':      { text: string };
  'turn.usage':     { inputTokens: number; outputTokens: number };
  'turn.completed': {};
  'turn.failed':    { code: 'cancelled' | 'driver_error'; message: string };
};

export type CanonicalEvent<T extends EventType = EventType> = {
  id: string;            // uuid
  ts: string;            // ISO 8601
  threadId: string;
  turnId: string | null; // null só em user.message
  botId: string | null;
  type: T;
  data: EventData[T];
};

export const THREAD_ID_RE: RegExp;               // /^[a-z0-9][a-z0-9-]{0,63}$/
export function parseEvent(raw: unknown): CanonicalEvent;          // lança ZodError se inválido
export function makeEvent<T extends EventType>(
  type: T, ctx: { threadId: string; turnId: string | null; botId: string | null }, data: EventData[T],
): CanonicalEvent<T>;
```

Os tipos restantes da spec (`route.decided`, `tool.*`) entram nas etapas que os usam.

- [ ] **Step 1:** criar branch `cookies-bot/etapas-1-2`; `pnpm init`; instalar `zod hono @hono/node-server` e dev `typescript vitest @types/node`. `tsconfig`: `module`/`moduleResolution` `nodenext`, `strict`, `noEmit`, `erasableSyntaxOnly`, `allowImportingTsExtensions`, `verbatimModuleSyntax`. `.gitignore`: `node_modules/`, `dist/`, `out/`. Scripts: `test` = `vitest run`, `typecheck` = `tsc`.
- [ ] **Step 2:** testes que falham:

```ts
test('makeEvent preenche id, ts e contexto', () => {
  const e = makeEvent('text.delta', { threadId: 'dm-a', turnId: 't1', botId: 'a' }, { text: 'oi' });
  expect(e.id).toMatch(/^[0-9a-f-]{36}$/);
  expect(new Date(e.ts).toISOString()).toBe(e.ts);
  expect(e).toMatchObject({ threadId: 'dm-a', turnId: 't1', botId: 'a', type: 'text.delta', data: { text: 'oi' } });
});
test('parseEvent devolve o mesmo evento depois de JSON', () => { /* parseEvent(JSON.parse(JSON.stringify(e))) toEqual e */ });
test.each([{ type: 'tipo.inexistente' }, { type: 'text.delta', data: {} }, { type: 'turn.failed', data: { code: 'x', message: '' } }])
  ('parseEvent recusa %j', (parcial) => { /* base válida + parcial → toThrow */ });
test.each(['dm-a', 'a', 'a1-b2'])('THREAD_ID_RE aceita %s', ...);
test.each(['', '../x', 'A', 'a/b', '-a', 'a'.repeat(65)])('THREAD_ID_RE recusa %s', ...);
```

- [ ] **Step 3:** `pnpm test` → falha por módulo inexistente.
- [ ] **Step 4:** implementar `events.ts` com um `z.discriminatedUnion('type', …)`; `makeEvent` usa `crypto.randomUUID()`.
- [ ] **Step 5:** `pnpm test && pnpm typecheck` → verde.
- [ ] **Step 6:** commit `feat(cookies-bot): projeto e evento canônico`.

### Task 2 `[Mateus]`: Event bus

**Ritual antes de codar:** Claude explica "arquitetura dirigida a eventos" em poucas linhas e guia a leitura de `server/harness/` do MausBot (o fan-in de eventos).

**Files:** Create `src/core/bus.ts`; Test `tests/core/bus.test.ts`

**Interfaces — Consumes:** `CanonicalEvent`. **Produces:**

```ts
export type Listener = (e: CanonicalEvent) => void;
export class EventBus {
  publish(e: CanonicalEvent): void;          // síncrono, na ordem de inscrição
  subscribe(fn: Listener): () => void;       // devolve a função de cancelar
  get listenerCount(): number;
}
```

- [ ] **Step 1 (Claude):** escrever os testes e o esqueleto da classe com corpos `throw new Error('TODO')`:

```ts
test('entrega a todos os inscritos, na ordem de inscrição', …);      // ordem ['a','b']
test('cancelar a inscrição para de entregar e baixa listenerCount', …);
test('inscrito que lança não impede os outros de receber', …);       // b recebe mesmo com a lançando; publish não lança
test('cancelar durante a entrega não pula o inscrito seguinte', …);  // a se cancela dentro do callback; b ainda recebe
test('cancelar duas vezes não quebra', …);
```

- [ ] **Step 2:** `pnpm test tests/core/bus.test.ts` → 5 falhas `TODO`.
- [ ] **Step 3 (Mateus):** implementar o corpo.
- [ ] **Step 4:** mesmos testes → verde. Claude revisa o código do Mateus.
- [ ] **Step 5:** commit `feat(cookies-bot): event bus`.

### Task 3 `[Claude]`: Store NDJSON

**Files:** Create `src/core/store.ts`; Test `tests/core/store.test.ts`

**Interfaces — Produces:**

```ts
export class InvalidThreadIdError extends Error {}
export function resolveHome(env?: NodeJS.ProcessEnv): string;   // COOKIES_HOME ou ~/.cookies-bot
export class ThreadStore {
  constructor(home: string);
  append(e: CanonicalEvent): Promise<void>;           // cria <home>/threads/ se faltar; uma linha JSON + '\n'
  read(threadId: string): Promise<CanonicalEvent[]>;  // [] se o arquivo não existe
  listThreads(): Promise<string[]>;
}
```

- [ ] **Step 1:** testes que falham, cada um em diretório temporário:

```ts
test('append seguido de read devolve os eventos na ordem', …);
test('read de thread inexistente devolve []', …);
test('appends concorrentes na mesma thread não se misturam', …);   // 50 appends com Promise.all → 50 linhas válidas, mesma ordem de chamada
test('linha final cortada é ignorada', …);                          // gravar 2 eventos + '{"id":"x","ty' → read devolve 2
test('linha inválida no meio é ignorada e as demais voltam', …);
test.each(['../x', 'a/b', '', 'A'])('threadId %j lança InvalidThreadIdError em append e em read', …);
test('nenhum arquivo é criado fora de home', …);                    // após tentativa com '../x', readdir(pai de home) inalterado
test('listThreads devolve só ids válidos, sem extensão', …);
```

- [ ] **Step 2:** rodar → falha.
- [ ] **Step 3:** implementar. Validar `threadId` com `THREAD_ID_RE` antes de montar qualquer caminho. Serializar appends por thread com uma fila de promessas por `threadId`. `read` usa `parseEvent` linha a linha e descarta as que falham.
- [ ] **Step 4:** verde. **Step 5:** commit `feat(cookies-bot): store NDJSON por thread`.

### Task 4 `[Claude]`: Contrato de driver + driver fake

**Files:** Create `src/drivers/driver.ts`, `src/drivers/fake.ts`, `config/fake-script.json`; Test `tests/drivers/fake.test.ts`

**Interfaces — Produces:**

```ts
// driver.ts
export type ProbeResult = { installed: boolean; loggedIn: boolean; models: string[] };
export type TurnInput = {
  prompt: string; model: string; systemPrompt: string;
  mcpEndpoint: string | null; sessionRef: string | null; signal: AbortSignal;
};
export type DriverOutput =                      // o driver não conhece thread nem turno
  | { type: 'text.delta'; data: { text: string } }
  | { type: 'text.done';  data: { text: string } }
  | { type: 'turn.usage'; data: { inputTokens: number; outputTokens: number } };
export interface Driver {
  readonly id: string;
  probe(): Promise<ProbeResult>;
  runTurn(input: TurnInput): AsyncIterable<DriverOutput>;   // termina = turno completo; lança = falha
}

// fake.ts
export type FakeScript = {
  delayMs: number;
  replies: Array<{ match: string; chunks?: string[]; error?: string }>;  // match = regex sobre o prompt; primeira que casa vence
};
export class FakeDriver implements Driver {
  constructor(script: FakeScript);
  readonly id: 'fake';
}
export function loadFakeScript(path: string): Promise<FakeScript>;
```

Comportamento: `probe()` → `{ installed: true, loggedIn: true, models: ['fast', 'careful'] }`. Sem `reply` que case, responde `"[fake/<model>] <prompt>"` em pedaços de uma palavra. Emite um `text.delta` por pedaço com `delayMs` entre eles, depois `text.done` com o texto inteiro, depois `turn.usage` (tokens = número de palavras do prompt e da resposta). `error` → lança `Error(error)` **depois** de emitir o primeiro pedaço, se houver `chunks`. Se `signal` abortar, para de emitir e lança `DOMException` de nome `AbortError`.

`config/fake-script.json`: `delayMs: 40`, uma resposta para `^oi`, uma longa (≥ 30 pedaços) para `^conta`, e `{ "match": "^!erro", "chunks": ["começando…"], "error": "falha roteirizada" }`.

- [ ] **Step 1:** testes que falham (script com `delayMs: 0`):

```ts
test('emite deltas, depois done com o texto inteiro, depois usage', …);
test('sem resposta roteirizada ecoa o prompt com o modelo', …);          // text.done.data.text === '[fake/fast] bom dia'
test('entrada com error emite o primeiro pedaço e lança', …);
test('abortar no meio para a emissão e lança AbortError', …);            // delayMs 5, abort após o 2º delta; nenhum text.done
test('probe lista os dois modelos', …);
```

- [ ] **Step 2–5:** falha → implementar → verde → commit `feat(cookies-bot): contrato de driver e driver fake`.

### Task 5 `[Mateus]`: Harness (dono dos turnos)

**Ritual antes de codar:** Claude explica "bot é config, turno é processo" e o motivo de gravar antes de publicar.

**Files:** Create `src/harness/harness.ts`; Test `tests/harness/harness.test.ts`

**Interfaces — Consumes:** `EventBus`, `ThreadStore`, `Driver`, `makeEvent`. **Produces:**

```ts
export type BotConfig = { id: string; name: string; instructions: string; model: string }; // 'engine/modelo'; campos restantes da spec na etapa 4
export class UnknownBotError extends Error {}
export class TurnActiveError extends Error {}
export class Harness {
  constructor(deps: { bus: EventBus; store: ThreadStore; drivers: Record<string, Driver>; bots: BotConfig[] });
  listBots(): BotConfig[];
  history(threadId: string): Promise<CanonicalEvent[]>;
  sendMessage(input: { threadId: string; botId: string; text: string }): Promise<{ turnId: string }>;
  cancelTurn(turnId: string): boolean;        // false se o turno não existe ou já terminou
  idle(): Promise<void>;                      // resolve quando não há turno em andamento (para testes e desligamento)
}
```

Regras que o corpo deve cumprir:

1. `sendMessage` valida bot e engine, recusa se a thread já tem turno ativo, grava e publica `user.message` e `turn.started`, e **retorna**; o resto do turno roda em segundo plano.
2. Para cada saída do driver: `makeEvent` com o contexto do turno → `store.append` → `bus.publish`. Sempre nessa ordem.
3. Driver terminou → `turn.completed`. Driver lançou `AbortError` → `turn.failed` com `code: 'cancelled'`. Qualquer outro erro → `turn.failed` com `code: 'driver_error'` e a mensagem do erro.
4. Nada que aconteça dentro de um turno pode rejeitar uma promessa sem tratamento nem deixar a thread presa como "ativa".

- [ ] **Step 1 (Claude):** testes + esqueleto `TODO`. Dois bots: `a` (`fake/fast`) e `b` (`fake/careful`); store em diretório temporário; `delayMs: 0` salvo indicado.

```ts
test('turno feliz publica a sequência completa', …);
  // tipos no bus: user.message, turn.started, text.delta…, text.done, turn.usage, turn.completed
  // todos com o mesmo threadId; todos menos user.message com o mesmo turnId e botId 'a'
test('o que está no store é igual ao que passou no bus, na mesma ordem', …);
test('turn.started carrega engine e modelo do bot', …);                       // { engine: 'fake', model: 'fast' }
test('sendMessage retorna antes de o turno terminar', …);                     // delayMs 20: ao retornar, ainda não há turn.completed
test('bot desconhecido lança UnknownBotError e não grava nada', …);
test('engine sem driver registrado lança UnknownBotError', …);
test('segunda mensagem na mesma thread com turno ativo lança TurnActiveError', …);
test('threads diferentes rodam turnos ao mesmo tempo', …);
test('driver que falha no meio gera turn.failed driver_error e preserva o delta já emitido', …);  // prompt '!erro'
test('depois de uma falha a mesma thread aceita nova mensagem', …);
test('cancelTurn gera turn.failed cancelled e devolve true', …);
test('cancelTurn de turno terminado ou inexistente devolve false', …);
test('inscrito do bus que lança não derruba o turno', …);
test('threadId inválido rejeita com InvalidThreadIdError', …);
```

- [ ] **Step 2:** rodar → falhas `TODO`.
- [ ] **Step 3 (Mateus):** implementar.
- [ ] **Step 4:** verde; Claude revisa.
- [ ] **Step 5:** commit `feat(cookies-bot): harness de turnos`.

### Task 6 `[Claude]`: API HTTP + SSE + processo do núcleo

**Files:** Create `src/api/server.ts`, `src/api/main.ts`; Test `tests/api/server.test.ts`

**Interfaces — Consumes:** `Harness`, `EventBus`, erros das tarefas 3 e 5. **Produces:**

```ts
export function createApp(deps: { harness: Harness; bus: EventBus; token: string; allowedOrigins: string[] }): Hono;
```

| Rota | Resposta |
|---|---|
| `GET /health` (sem token) | `200 { ok: true }` |
| `GET /bots` | `200 { bots: BotConfig[] }` |
| `GET /threads/:id/events` | `200 { events }` · `400` id inválido |
| `POST /threads/:id/messages` `{ botId, text }` | `202 { turnId }` · `400` corpo inválido, `text` vazio ou só espaços, id inválido · `404` bot desconhecido · `409` turno ativo |
| `POST /turns/:id/cancel` | `200 { cancelled: boolean }` |
| `GET /events` | SSE; cada evento `data: <json>\n\n`; comentário `: ping` a cada 15 s |

Todas menos `/health` exigem `Authorization: Bearer <token>`; sem ele ou errado → `401`. CORS: só as origens de `allowedOrigins`, com o cabeçalho `Authorization` liberado. Erros respondem `{ error: string }`, onde `error` é um código estável em inglês (`unauthorized`, `invalid_body`, `invalid_thread_id`, `unknown_bot`, `turn_active`); quem traduz para a pessoa é a janela.

`main.ts`: lê `COOKIES_TOKEN` (obrigatório; sai com código 1 e mensagem se faltar), `COOKIES_PORT` (padrão `0`), `COOKIES_ALLOWED_ORIGINS` (lista separada por vírgula), `COOKIES_HOME`. Monta bus, store, `FakeDriver` com `config/fake-script.json` e dois bots: `{ id: 'biscoito', name: 'Biscoito', model: 'fake/fast' }` e `{ id: 'migalha', name: 'Migalha', model: 'fake/careful' }`. Escuta em `127.0.0.1` e imprime **uma linha** `COOKIES_LISTENING {"port":N}` no stdout. Em `SIGTERM`/`SIGINT`: para de aceitar, cancela turnos ativos, espera `harness.idle()`, sai com 0.

- [ ] **Step 1:** testes que falham, via `app.request(...)`:

```ts
test('GET /health responde sem token', …);
test.each(['/bots', '/threads/dm-a/events', '/events'])('GET %s sem token → 401', …);
test('token errado → 401', …);
test('GET /bots lista os bots', …);
test('POST mensagem → 202 e o turno aparece em GET events', …);
test.each([{}, { botId: 'a' }, { botId: 'a', text: '' }, { botId: 'a', text: '   ' }])('corpo %j → 400', …);
test('bot desconhecido → 404', …);
test('thread com turno ativo → 409', …);
test.each(['..%2Fx', 'A', 'a%2Fb'])('threadId %s → 400', …);
test('POST cancel de turno ativo → cancelled true; de inexistente → false', …);
test('SSE entrega os eventos de um turno como linhas data:', …);
test('fechar a conexão SSE remove a inscrição no bus', …);          // listenerCount volta ao valor anterior
test('origem fora da lista não recebe cabeçalho de CORS', …);
```

- [ ] **Step 2–3:** falha → implementar com `streamSSE` do Hono; mapear `InvalidThreadIdError`→400, `UnknownBotError`→404, `TurnActiveError`→409.
- [ ] **Step 4:** verde + `pnpm typecheck`.
- [ ] **Step 5:** verificação manual da etapa 1:

```bash
COOKIES_TOKEN=dev COOKIES_PORT=8787 COOKIES_HOME=/tmp/cookies-dev node src/api/main.ts &
curl -N -H 'Authorization: Bearer dev' localhost:8787/events &
curl -X POST -H 'Authorization: Bearer dev' -H 'content-type: application/json' \
  -d '{"botId":"biscoito","text":"conta uma história"}' localhost:8787/threads/dm-biscoito/messages
```

Esperado: `202` com `turnId`; no primeiro `curl`, `turn.started`, vários `text.delta`, `text.done`, `turn.usage`, `turn.completed`; `/tmp/cookies-dev/threads/dm-biscoito.ndjson` com as mesmas linhas.

- [ ] **Step 6:** commit `feat(cookies-bot): API HTTP e SSE do núcleo`.

### Task 6b `[Mateus]`: Fecho da etapa 1

- [ ] Nota curta, com as próprias palavras: o que é o evento canônico, por que o driver não conhece thread, por que gravar antes de publicar. Local: vault (proposta da spec §9). Sem a nota a etapa não fecha.

---

## Etapa 2 — Janela

### Task 7 `[Mateus]`: Dobra de eventos (event sourcing)

**Ritual antes de codar:** Claude explica event sourcing e guia a leitura do reducer em `src/` do MausBot.

**Files:** Create `src/core/fold.ts`; Test `tests/core/fold.test.ts`

**Interfaces — Consumes:** `CanonicalEvent`. **Produces:**

```ts
export type Message = {
  id: string;                       // id do user.message, ou o turnId para fala de bot
  role: 'user' | 'bot';
  botId: string | null;
  text: string;
  status: 'streaming' | 'done' | 'failed' | 'cancelled';
  error: string | null;
  usage: { inputTokens: number; outputTokens: number } | null;
};
export type ThreadState = {
  threadId: string;
  messages: Message[];
  activeTurnId: string | null;
  seenIds: ReadonlySet<string>;
};
export function emptyThread(threadId: string): ThreadState;
export function foldEvent(state: ThreadState, e: CanonicalEvent): ThreadState;   // puro: nunca altera `state`
export function foldThread(threadId: string, events: CanonicalEvent[]): ThreadState;
```

- [ ] **Step 1 (Claude):** testes + esqueleto `TODO`:

```ts
test('user.message vira mensagem de usuário done', …);
test('turn.started abre mensagem de bot streaming vazia e marca activeTurnId', …);
test('deltas se acumulam na mensagem do turno', …);                    // 'Olá' + ' mundo' → 'Olá mundo'
test('text.done substitui o texto pelo final', …);
test('turn.usage preenche usage', …);
test('turn.completed marca done e limpa activeTurnId', …);
test('turn.failed driver_error marca failed, guarda a mensagem e mantém o texto parcial', …);
test('turn.failed cancelled marca cancelled e mantém o texto parcial', …);
test('evento com id já visto é ignorado', …);                          // mesmo delta duas vezes → texto uma vez só
test('evento de outra thread é ignorado', …);
test('evento de turno desconhecido é ignorado sem lançar', …);
test('foldEvent não altera o estado recebido', …);                     // Object.freeze profundo no estado de entrada
test('dobrar histórico inteiro dá o mesmo que dobrar evento a evento', …);
test('dois turnos seguidos geram quatro mensagens na ordem', …);
```

- [ ] **Step 2–5:** falha → **Mateus implementa** → verde + revisão → commit `feat(cookies-bot): dobra de eventos da thread`.

### Task 8 `[Claude]`: Cliente web

**Files:** Create `vite.config.ts`, `web/index.html`, `web/src/{main.tsx,App.tsx,api.ts,useThreads.ts,styles.css}`, `web/src/components/{Sidebar,Thread,Composer}.tsx`; Test `tests/web/api.test.ts`, `tests/web/useThreads.test.ts`

**Interfaces — Consumes:** `foldEvent`, `emptyThread`, `BotConfig`, rotas da Task 6. **Produces:**

```ts
// api.ts
export type ApiConfig = { apiBase: string; token: string };
export function createApi(cfg: ApiConfig): {
  listBots(): Promise<BotConfig[]>;
  history(threadId: string): Promise<CanonicalEvent[]>;
  send(threadId: string, botId: string, text: string): Promise<{ turnId: string }>;
  cancel(turnId: string): Promise<boolean>;
  subscribe(onEvent: (e: CanonicalEvent) => void, onStatus: (s: 'connected' | 'reconnecting') => void): () => void;
};
export function parseSseChunk(buffer: string): { events: unknown[]; rest: string };
```

`subscribe` usa `fetch` com leitura de stream (o `EventSource` do navegador não envia `Authorization`); ao cair, reconecta com espera de 1 s, 2 s, 4 s, teto 10 s.

`useThreads(api)`: guarda um `ThreadState` por thread. **Ordem ao abrir: primeiro `subscribe`, depois `history` de cada thread**, e tudo passa por `foldEvent` — a sobreposição é resolvida pela dobra. Depois de reconectar, busca o histórico de novo.

Tela (uma thread por bot, id `dm-<botId>`):

```
┌───────────────┬──────────────────────────────────────┐
│ Cookies-Bot   │ Biscoito · fake/fast               │
│               ├──────────────────────────────────────┤
│ ● Biscoito    │                       conta uma…  ▐ │
│   Migalha     │ ▌Era uma vez um biscoito que…       │
│               │                                      │
│               ├──────────────────────────────────────┤
│ ○ conectado   │ [ mensagem…                ] [Enviar]│
└───────────────┴──────────────────────────────────────┘
```

- Barra lateral: bots, ponto pulsando em quem tem turno ativo, estado da conexão no rodapé.
- Thread: fala do usuário à direita, do bot à esquerda; cursor enquanto `streaming`; `failed` mostra o texto parcial e o erro em vermelho; `cancelled` mostra "cancelado".
- Composer: Enter envia, Shift+Enter quebra linha; com turno ativo o botão vira **Parar** e chama `cancel`; texto vazio não envia; erro de envio (409, rede) aparece acima do campo e o texto digitado **não** se perde.
- Rola para o fim a cada novo texto, exceto se o usuário subiu a rolagem.
- Tema claro e escuro por `prefers-color-scheme`.
- **Dois idiomas.** `web/src/i18n/pt.ts` e `web/src/i18n/en.ts` exportam o mesmo conjunto de chaves; `en.ts` é tipado por `typeof pt`, então chave faltando quebra o `typecheck`. `web/src/i18n/index.ts` exporta `type Lang = 'pt' | 'en'`, `detectLang(navigatorLanguage: string): Lang` (começa com `pt` → `'pt'`, qualquer outro → `'en'`) e `useT()`, que devolve `{ t, lang, setLang }`. Idioma inicial: o salvo em `localStorage` (`cookies.lang`), senão `detectLang(navigator.language)`. Seletor PT/EN no rodapé da barra lateral. Erros vindos do núcleo chegam como código (`turn_active`, `unknown_bot`, `invalid_body`) e a janela traduz; o núcleo não manda frase pronta.
- Testes extras em `tests/web/i18n.test.ts`: `detectLang` para `pt-BR`, `pt`, `en-US`, `es` e string vazia; `pt` e `en` têm exatamente as mesmas chaves; nenhuma chave com texto vazio.

- [ ] **Step 1:** instalar `react react-dom` e dev `vite @vitejs/plugin-react @types/react @types/react-dom jsdom @testing-library/react`. Vite com `root: 'web'`, saída em `dist/web`, `base: './'`.
- [ ] **Step 2:** testes que falham:

```ts
// api.test.ts
test('parseSseChunk separa eventos completos e devolve o resto', …);   // 'data: {"a":1}\n\ndata: {"b"' → 1 evento, rest 'data: {"b"'
test('parseSseChunk ignora comentários de ping e linhas em branco', …);
test('parseSseChunk ignora data que não é JSON', …);
test('send envia Authorization e corpo JSON', …);                      // fetch substituído
test('send com 409 rejeita com a mensagem de erro do núcleo', …);
// useThreads.test.ts
test('assina antes de buscar o histórico', …);                         // ordem das chamadas no api falso
test('evento que chega pelo SSE e também pelo histórico aparece uma vez', …);
test('depois de reconectar busca o histórico de novo', …);
```

- [ ] **Step 3–4:** falha → implementar api, hook e componentes.
- [ ] **Step 5:** verde + `pnpm typecheck` + `pnpm vite build` sem erro.
- [ ] **Step 6:** commit `feat(cookies-bot): cliente web do chat`.

### Task 9 `[Claude]`: Casca Electron

**Files:** Create `desktop/main.mjs`, `desktop/preload.cjs`; Modify `package.json` (`main`, scripts)

**Interfaces — Consumes:** linha `COOKIES_LISTENING` e variáveis de ambiente da Task 6; `ApiConfig` da Task 8. **Produces:** `window.cookies: ApiConfig` na janela.

Comportamento de `main.mjs`:

1. Gera token com `crypto.randomBytes(32).toString('hex')`.
2. Sobe o núcleo com `spawn('node', ['src/api/main.ts'])`, `COOKIES_PORT=0`, o token, e `COOKIES_ALLOWED_ORIGINS` = `http://localhost:5173` em dev ou `null` (origem de `file://`) com build.
3. Espera a linha `COOKIES_LISTENING` por até 10 s. Se o núcleo sair antes ou o tempo estourar: `dialog.showErrorBox` com o stderr do núcleo e encerra.
4. Abre `BrowserWindow` 1100×720, título `Cookies-Bot`, `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, preload. Carrega `http://localhost:5173` se `COOKIES_DEV=1`, senão `dist/web/index.html`.
5. `apiBase` e token vão ao preload por `additionalArguments`; o preload expõe `window.cookies` com `contextBridge`.
6. Bloqueia navegação para fora do app e `window.open` (links externos abrem no navegador do sistema).
7. Ao sair: `SIGTERM` no núcleo, espera 3 s, `SIGKILL` se preciso. Se o núcleo morrer com a janela aberta: caixa de erro e encerra.

Scripts: `dev` sobe o Vite e, quando a porta 5173 responde, o Electron com `COOKIES_DEV=1`; `start` faz `vite build` e abre o Electron sem dev.

- [ ] **Step 1:** instalar dev `electron concurrently wait-on`; escrever `main.mjs` e `preload.cjs`.
- [ ] **Step 2:** `pnpm dev` → abre a janela. Conferir cada linha:

| Ação | Esperado |
|---|---|
| abrir | Biscoito e Migalha na lateral; "conectado" |
| enviar "oi" ao Biscoito | resposta aparece palavra por palavra |
| enviar "conta uma história" e clicar **Parar** | texto para; mensagem marcada "cancelado"; campo liberado |
| enviar "!erro" | "começando…" seguido do erro "falha roteirizada" em vermelho; próxima mensagem funciona |
| enviar ao Migalha enquanto o Biscoito responde | as duas threads andam ao mesmo tempo |
| fechar e reabrir o app | conversas voltam iguais |
| `ps` depois de fechar | nenhum processo `src/api/main.ts` sobrando |
| matar o núcleo com `kill` com a janela aberta | caixa de erro e o app fecha |

- [ ] **Step 3:** `pnpm start` (com build) → repetir as três primeiras linhas.
- [ ] **Step 4:** commit `feat(cookies-bot): casca Electron`.

### Task 10 `[Mateus]`: Fecho da etapa 2

- [ ] Nota curta: por que dois processos, o que é dobrar eventos, por que a janela assina antes de buscar o histórico.
- [ ] `bots/README.md` (Claude): como rodar (`pnpm dev`, `pnpm test`), mapa das pastas, link para spec e plano.
- [ ] Commit `docs(cookies-bot): README das etapas 1–2`.

---

## Fora deste plano

- CLI de apoio (spec §7): entra no plano da etapa 3, junto com o driver `claude`, quando houver o que testar por script.
- Registry e criação de bots pela tela: etapa 4. Aqui os dois bots são fixos em `main.ts`.
- Empacotar `.app`: etapa 10. A partir daí o núcleo não poderá depender do `node` do sistema; a troca fica isolada no `spawn` de `desktop/main.mjs`.
