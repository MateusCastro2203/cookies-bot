# Etapa 3: driver `claude` — Plano de implementação

> **Para quem executa:** SUB-SKILL OBRIGATÓRIA: superpowers:executing-plans (execução inline; o
> Claude escreve tudo e explica). Passos usam caixas (`- [ ]`).

**Objetivo:** um bot responde de verdade, em streaming, usando o CLI `claude` da assinatura, e
lembra da conversa entre turnos e entre reinícios do app.

**Arquitetura:** um arquivo novo, `src/drivers/claude.ts`, sobe `claude -p` como processo filho
por turno e traduz as linhas `stream-json` para `DriverOutput`. A tradução é uma função pura,
testada com linhas reais gravadas; o processo é testado com um CLI falso. O harness ganha uma
coisa só: guardar e devolver a referência de sessão do engine. Janela, API e store não mudam de
forma.

**Stack:** a mesma (Node 25, TypeScript sem build, Vitest, Zod). Nenhuma dependência nova.

**Spec:** `docs/specs/2026-12-10-bots-plataforma-design.md` (§ Driver, tabela de etapas linha 3).

## Restrições globais

- Código, identificadores e mensagens de erro do núcleo em inglês. Texto de tela em pt e en.
- Só assinatura: o driver nunca usa chave de API. Remove do ambiente do processo filho tudo que
  começa com `ANTHROPIC_`, `CLAUDE_CODE_USE_` (Bedrock, Vertex, Foundry) e `COOKIES_` (segredos
  do núcleo).
- Nada fora de `src/drivers/claude.ts` conhece o protocolo do CLI.
- Erro de driver vira `turn.failed`; nunca derruba o núcleo.
- Sem shell: `spawn` com lista de argumentos. O prompt vai por stdin, nunca por argumento.
- Testes automáticos não chamam o CLI real. O teste real é opt-in (`COOKIES_LIVE=1`).
- Commit e push só com ok do Mateus.

## Fatos medidos (CLI `claude` 2.1.341, 2026-12-11)

Comando por turno:

```
claude -p --output-format stream-json --include-partial-messages --verbose
       --model <model> --system-prompt <instructions>
       --tools "" --setting-sources "" --strict-mcp-config
       --settings '{"permissions":{"deny":["Read"]}}'
       (--session-id <uuid novo> | --resume <sessionRef>)
```

- `--tools ""`: o bot não lê nem escreve arquivo, não roda comando. Ferramentas entram na etapa 6.
- `--setting-sources ""`: ignora hooks, CLAUDE.md e plugins do usuário (senão o bot herda o
  modo "caveman" e afins).
- `--strict-mcp-config` sem `--mcp-config`: zero servidor MCP.
- `--settings` negando `Read`: achado na revisão. Só `--tools ""` não basta: o CLI anexa sozinho
  qualquer arquivo escrito como `@/caminho` no prompt (medido: o bot leu o arquivo). Negar `Read`
  bloqueia o anexo. Mandar o prompt como JSON, `--disallowedTools Read` e pasta vazia não bloqueiam.
- Sem stdin o CLI espera 3 s e avisa; por isso o prompt vai por stdin e o stdin é fechado.

Linhas que importam (uma por linha de stdout, JSON):

| Linha | Uso |
|---|---|
| `{"type":"system","subtype":"init","session_id":…}` | referência de sessão |
| `{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":…}}}` | `text.delta` |
| `{"type":"result","is_error":false,"result":"<texto final>","usage":{…},"session_id":…}` | `text.done` + `turn.usage` |
| `{"type":"result","is_error":true,"result":"<mensagem>"}` | falha (ex.: modelo inexistente; sai com código 1) |
| `assistant`, `rate_limit_event`, `system/status`, outros `stream_event` | ignorar |

- `usage`: `input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens`.
- `--resume <id desconhecido>`: código 1, uma linha `result` com `is_error:true` e `result:null`,
  stderr `No conversation found with session ID: <id>`.
- `--session-id X` seguido de `--resume X` mantém o contexto e o mesmo `session_id` (testado).
- `claude auth status` imprime JSON com `loggedIn: boolean`. `claude --version` sai com 0.

## Review Focus

1. CLI não instalado → turno falha com mensagem clara (`claude CLI not found`), núcleo segue.
2. Sessão sumiu do disco (usuário limpou `~/.claude`) → o turno ainda responde, em sessão nova.
3. Parar no meio → processo filho morre de fato (sem `claude` órfão), texto parcial fica.
4. Linha de stdout cortada entre dois chunks, ou linha que não é JSON → sem perda e sem exceção.
5. Prompt começando com `-` ou com 200 000 caracteres → chega inteiro (por isso stdin).

Cada item tem teste na tarefa dona do código (Tarefas 2, 3 e 4).

## Mapa de arquivos

| Arquivo | Papel |
|---|---|
| `src/drivers/driver.ts` (muda) | `DriverOutput` ganha `session.ref` |
| `src/core/events.ts` (muda) | evento canônico `session.ref` |
| `src/core/fold.ts` (muda) | ignora `session.ref` de forma explícita |
| `src/drivers/claude.ts` (novo) | tradução + processo filho + `probe` |
| `src/harness/harness.ts` (muda) | carimba `session.ref`; passa `sessionRef` ao driver |
| `src/api/main.ts` (muda) | registra o driver; Biscoito vira `claude/haiku` |
| `tests/fixtures/claude/*.ndjson` (novo) | linhas reais gravadas, sem dados pessoais |
| `tests/fixtures/fake-claude.mjs` (novo) | CLI falso para testar o processo |
| `tests/drivers/claude.test.ts` (novo) | |
| `tests/drivers/claude.live.test.ts` (novo) | só com `COOKIES_LIVE=1` |

---

### Tarefa 1: evento `session.ref` no contrato

**Arquivos:** muda `src/drivers/driver.ts`, `src/core/events.ts`, `src/core/fold.ts`; testes em
`tests/core/events.test.ts`, `tests/core/fold.test.ts`.

**Interfaces — produz:**

```ts
// driver.ts
export type DriverOutput =
  | …os três atuais
  | { type: 'session.ref'; data: { sessionRef: string } };

// events.ts: novo EventType 'session.ref'
// data: { engine: string; sessionRef: string }   (ambos string não vazia, sessionRef ≤ 200 chars)
```

- [ ] **1.1 Testes que falham.** `events.test.ts`: `makeEvent('session.ref', ctx, {engine:'claude', sessionRef:'abc'})` passa por `parseEvent`; `sessionRef: ''` é recusado. `fold.test.ts`: dobrar `session.ref` devolve **o mesmo objeto** de estado (`toBe`), em thread com e sem turno ativo.
- [ ] **1.2** Rodar `pnpm test tests/core` → falha em `session.ref` desconhecido.
- [ ] **1.3 Implementar** o esquema Zod e o tipo; em `fold.ts`, `case 'session.ref': return state`.
- [ ] **1.4** `pnpm test tests/core && pnpm typecheck` → verde. O typecheck vai acusar o `switch` de `stamp` no harness: resolver na Tarefa 3; até lá, `case 'session.ref'` lançando `Error('not wired yet')` para compilar.
- [ ] **1.5 Commit:** `feat: session.ref event for engine sessions`

### Tarefa 2: tradução e processo do driver `claude`

**Arquivos:** cria `src/drivers/claude.ts`, `tests/drivers/claude.test.ts`,
`tests/fixtures/fake-claude.mjs`, `tests/fixtures/claude/{ok,bad-model,unknown-session}.ndjson`.

**Interfaces — produz:**

```ts
export type ClaudeDriverOptions = {
  command?: string;        // default 'claude'
  commandArgs?: string[];  // prefixo de argumentos; testes usam [caminho do fake-claude.mjs] com command = process.execPath
  cwd: string;             // pasta vazia e neutra; criada se não existir
  env?: NodeJS.ProcessEnv; // default process.env
  killGraceMs?: number;    // default 2000
};

export class ClaudeCliNotFoundError extends Error {}  // message: 'claude CLI not found'

/** Pura. Uma linha de stdout já parseada → saídas do driver. Mantém o texto acumulado em `state`. */
export function translateClaudeLine(state: ClaudeTurnState, line: unknown): ClaudeLineResult;
export type ClaudeTurnState = { text: string; sessionRef: string | null; finished: boolean };
export type ClaudeLineResult =
  | { kind: 'outputs'; outputs: DriverOutput[] }
  | { kind: 'error'; message: string };

export function buildClaudeArgs(input: Pick<TurnInput, 'model' | 'systemPrompt' | 'sessionRef'>, newSessionId: string): string[];

export class ClaudeDriver implements Driver {
  readonly id = 'claude';
  constructor(options: ClaudeDriverOptions);
  probe(): Promise<ProbeResult>;
  runTurn(input: TurnInput): AsyncIterable<DriverOutput>;
}
```

**Regras de tradução:**

- `system/init` com `session_id` → `session.ref` (uma vez por turno).
- `text_delta` com texto não vazio → `text.delta`; acumula em `state.text`.
- `result` com `is_error: false` → `text.done` com `state.text` (se vazio, usa `result.result`),
  depois `turn.usage` com `inputTokens = input_tokens + cache_creation_input_tokens +
  cache_read_input_tokens` e `outputTokens = output_tokens` (campo ausente conta 0).
- `result` com `is_error: true` → `{ kind: 'error', message: result.result ?? 'claude reported an error' }`.
- Qualquer outra coisa, inclusive valor que não é objeto → `outputs: []`.

**Regras do processo:**

- Argumentos: exatamente os de "Fatos medidos"; `--resume <sessionRef>` se houver, senão
  `--session-id <uuid novo>`. `--system-prompt` só entra se `systemPrompt` não for vazio.
- `stdio: ['pipe','pipe','pipe']`; escreve o prompt no stdin e fecha. Erro `EPIPE` no stdin é ignorado.
- stdout: acumula, quebra em `\n`, `JSON.parse` por linha; linha inválida é ignorada. Guarda os
  últimos 2 000 caracteres de stderr.
- Fim sem linha `result`: lança `Error` com `claude exited with code <n>: <stderr>`.
- `spawn` com `ENOENT` → `ClaudeCliNotFoundError`.
- **Sessão perdida:** se havia `sessionRef`, nenhuma saída de texto foi emitida, e o stderr contém
  `No conversation found with session ID` → roda de novo uma vez com sessão nova. A segunda falha é final.
- **Abort:** `SIGTERM` no filho; `SIGKILL` depois de `killGraceMs`; lança erro com `name = 'AbortError'`.
  Se o sinal já chega abortado, não sobe processo.
- Sair do `for await` antes do fim (consumidor desistiu) também mata o filho.
- `probe()`: `claude --version` (código 0 → `installed`), `claude auth status` (JSON com
  `loggedIn === true`), cada um com limite de 5 s; qualquer falha vira `false`.
  `models: ['haiku', 'sonnet', 'opus']` quando instalado, `[]` quando não.

**`fake-claude.mjs`:** lê stdin inteiro; comportamento por `FAKE_CLAUDE_MODE`: `ok` (imprime
`fixtures/claude/ok.ndjson` em dois pedaços cortando uma linha no meio), `slow` (init, um delta,
depois dorme 60 s; grava o próprio pid em `FAKE_CLAUDE_PIDFILE`), `bad-model`, `unknown-session`
(falha se `--resume` estiver nos argumentos, responde ok se não), `crash` (stderr `boom`, código 3),
`echo-stdin` (responde com o prompt recebido e grava os argumentos em `FAKE_CLAUDE_ARGSFILE`).

- [ ] **2.1 Gravar fixtures.** A partir das capturas reais, manter só os campos usados; trocar `session_id` e `uuid` por valores fixos de mentira; sem e-mail, org ou caminho de pasta.
- [ ] **2.2 Testes de `translateClaudeLine` e `buildClaudeArgs`** (falham): cada regra acima; sequência do `ok.ndjson` inteira dá `session.ref`, deltas, `text.done`, `turn.usage` nessa ordem; `null`, número e string viram `outputs: []`; `--resume` e `--session-id` nunca juntos; sem `--system-prompt` quando vazio; o prompt não aparece nos argumentos.
- [ ] **2.3 Testes do processo com o CLI falso** (falham): `ok` com linha cortada entre chunks; `echo-stdin` com prompt `--help` e com 200 000 caracteres chega inteiro; `bad-model` lança com a mensagem do CLI; `crash` lança contendo `code 3` e `boom`; comando inexistente lança `ClaudeCliNotFoundError`; `slow` + abort lança `AbortError` e o pid do arquivo não existe mais em até 3 s; sinal já abortado não cria o pidfile; `unknown-session` com `sessionRef` responde e emite um `session.ref` novo; ambiente do filho sem `ANTHROPIC_API_KEY` mesmo quando o pai tem; `probe` com comando inexistente → `{installed:false, loggedIn:false, models:[]}`.
- [ ] **2.4** `pnpm test tests/drivers/claude.test.ts` → falha (módulo não existe).
- [ ] **2.5 Implementar** `src/drivers/claude.ts`.
- [ ] **2.6** `pnpm test tests/drivers && pnpm typecheck` → verde.
- [ ] **2.7 Commit:** `feat: claude driver that translates the CLI stream`

### Tarefa 3: harness guarda e devolve a sessão

**Arquivos:** muda `src/harness/harness.ts`; testes em `tests/harness/harness.test.ts`.

**Interfaces — consome:** `DriverOutput` `session.ref` (Tarefa 1). **Produz:** nenhuma API nova.

**Regras:**

- `stamp`: `session.ref` vira o evento canônico com `engine` = engine do turno.
- Antes de chamar o driver, o harness lê o histórico da thread e passa como `sessionRef` o do
  **último** `session.ref` com o mesmo `botId` **e** o mesmo `engine`; se não houver, `null`.
  (Trocar o bot de engine começa sessão nova: sessão de um engine não serve em outro.)
- A leitura acontece depois da reserva da thread e de gravar `turn.started`; falha de leitura
  vira `turn.failed` como qualquer erro de turno.

- [ ] **3.1 Testes que falham**, com um driver de teste que emite `session.ref` e registra o `sessionRef` recebido: primeiro turno recebe `null`; segundo recebe o emitido no primeiro; `session.ref` vai para o store e para o bus com `engine` certo; outro bot na mesma thread recebe `null`; harness novo sobre o mesmo store (simula reinício) ainda recebe a sessão; driver que emite dois `session.ref` no mesmo turno → vale o último.
- [ ] **3.2** `pnpm test tests/harness` → falha (`not wired yet`).
- [ ] **3.3 Implementar.**
- [ ] **3.4** `pnpm test && pnpm typecheck` → tudo verde.
- [ ] **3.5 Commit:** `feat: harness keeps the engine session across turns`

### Tarefa 4: ligar no núcleo e na janela

**Arquivos:** muda `src/api/main.ts`, `tests/api/main.test.ts`, `web/src/i18n/{pt,en}.ts`,
`web/src/components/Thread.tsx`, `README.md`; cria `tests/drivers/claude.live.test.ts`.

**Regras:**

- `main.ts` registra `claude: new ClaudeDriver({ command, commandArgs, cwd: join(home, 'engines', 'claude') })`.
  `COOKIES_CLAUDE_BIN` troca o comando (os testes apontam para o CLI falso).
- Bots: `biscoito` → `claude/haiku`; `migalha` continua `fake/careful`; novo `farelo` → `fake/fast`
  (mantém um bot rápido de mentira para testar a janela sem gastar cota).
- Janela: mensagem `failed` cujo erro é `claude CLI not found` mostra texto traduzido
  (`errors.engine_missing`: pt "O Claude não está instalado nesta máquina." / en "Claude is not
  installed on this machine."). Os demais erros de engine continuam aparecendo como vieram.
- README: seção "Engines" com pré-requisito (`claude` instalado e logado na assinatura) e o aviso
  de que o bot roda sem ferramentas.

- [ ] **4.1 Testes que falham.** `main.test.ts`: com `COOKIES_CLAUDE_BIN` no CLI falso (`ok`), `POST` para `biscoito` termina em `turn.completed` e o histórico tem `session.ref`; com `COOKIES_CLAUDE_BIN=/nao/existe`, termina em `turn.failed` com `claude CLI not found` e `GET /health` segue 200; `GET /bots` lista os três. `i18n.test.ts` já cobre a chave nova nos dois idiomas.
- [ ] **4.2** Rodar → falha.
- [ ] **4.3 Implementar.**
- [ ] **4.4 Teste real opt-in** `claude.live.test.ts` (`describe.skipIf(process.env.COOKIES_LIVE !== '1')`): dois turnos com `haiku`; o segundo prova memória ("qual palavra pedi para lembrar"); um turno abortado não deixa processo `claude` filho vivo.
- [ ] **4.5** `pnpm test && pnpm typecheck` → verde. `COOKIES_LIVE=1 pnpm test tests/drivers/claude.live.test.ts` → verde.
- [ ] **4.6 Verificação no app** (`pnpm start`): Biscoito responde em streaming; segunda pergunta usa o contexto da primeira; Parar no meio de resposta longa; fechar e abrir o app e continuar a conversa; Migalha e Farelo seguem funcionando.
- [ ] **4.7 Commit:** `feat: Biscoito answers through the claude CLI`

### Tarefa 5: fecho

- [ ] **5.1** Atualizar o quadro (cartões da etapa 3) e a tabela de etapas na spec, se algo mudou.
- [ ] **5.2** Revisão do branch inteiro por revisor independente; corrigir achados críticos e importantes com teste que falha antes.
- [ ] **5.3** Explicar ao Mateus cada peça: por que tradução pura, por que stdin, por que `session.ref` é evento.

## Fora desta etapa

- Ferramentas e MCP (etapas 4 e 6), aprovação (7), escolha automática de modelo (8).
- Mostrar "instalado / logado" na janela: `probe()` fica pronto, a tela vem na etapa 5.
- Tratar limite de cota como indisponibilidade temporária (8); aqui é só mensagem de erro.
- Pensamento estendido e blocos que não são texto: ignorados.
