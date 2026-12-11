# Cookies-Bot — plataforma própria de time de agentes (estilo MausBot) · Design

**Data:** 2026-12-10 · **Onde vive:** `bots/` neste repo · **Status:** aprovado pelo Mateus em 2026-12-10

## 1. Intenção e porquê

Construir uma plataforma local de time de agentes inspirada no
[OpenMausBot](https://github.com/milind-soni/OpenMausBot): vários bots, cada um um agente real
rodando sobre um CLI de assinatura já loggedIn na máquina, conversando entre si e usando conectores
MCP.

O motivo é **estudo de IA e arquitetura**. O Mateus quer terminar sabendo explicar cada peça,
não apenas ter um app rodando. Por isso o núcleo é reconstruído do zero, em etapas pequenas, e
não um fork.

O diferencial em relação ao MausBot é o **roteador de modelo**: cada bot pode ficar em modo
automático, e então a plataforma escolhe, por tarefa, o modelo que resolve bem gastando o mínimo,
entre os engines que estão disponíveis.

## 2. Objetivos, não-objetivos, anti-objetivos

**Objetivos**

- G1. Núcleo (harness) local, dono de todo processo de agente.
- G2. Drivers por engine atrás de uma interface única; o resto do sistema não sabe qual engine rodou.
- G3. Um fluxo canônico de eventos, consumido igual por log, CLI e UI.
- G4. Bots como configuração (nome, instruções, modelo ou `auto`, ferramentas permitidas).
- G5. Gateway MCP no núcleo: conectores ligados uma vez, expostos a qualquer engine.
- G6. Time: bots delegam tarefas entre si; um orquestrador é só um bot com essa ferramenta.
- G7. Aprovação humana para chamadas de ferramenta marcadas como sensíveis.
- G8. Roteador de modelo: modo `auto` ou modelo fixo por bot, com a decisão e o motivo visíveis.
- G9. Cada etapa deixa o Mateus capaz de explicar o conceito com as próprias palavras.

**Não-objetivos** (ficam fora, mesmo existindo no MausBot)

- Mobile, voz, VM/computador na nuvem, navegador controlado.
- Instalador assinado, notarização, atualização automática, Windows e Linux. O app desktop é
  só para o Mac do Mateus.
- Marketplace de apps (Composio), compartilhamento de times, multiusuário, modo organização.
- Hospedar ou distribuir a plataforma. Roda só em `127.0.0.1`.
- Tabela de benchmark que se auto-atualiza (v2). A v1 só registra os dados que permitiriam isso.

**Anti-objetivos** (falha, mesmo se funcionar)

- Código que o Mateus não consegue explicar. Etapa grande demais para entender é etapa errada.
- Chamar API paga de LLM com token. Só CLIs de assinatura já loggedIns.
- Dado real de cliente ou conector corporativo não aprovado. Vale a regra do repo: corpus
  sintético ou pessoal.
- Copiar código do MausBot. Ele é leitura de referência; o código aqui é escrito do zero.

## 3. Restrições

- Máquina hoje: `claude` 2.1.341, Node 25, pnpm. **`codex`, `grok` e `gemini` não estão installeds.**
- Conectores da conta claude.ai (Slack, Gmail) pertencem ao login do Claude e não podem ser
  reexpostos a outro engine. O gateway precisa de servidores MCP com credencial própria.
- MCP novo com dado da empresa exige aprovação da organização antes.
- Assinatura não cobra por token: "custo" é cota consumida e risco de bater limite.

## 4. Abordagens consideradas

| | Abordagem | Troca |
|---|---|---|
| **A** | Reconstruir o núcleo do zero, em etapas, lendo o trecho equivalente do MausBot antes de cada uma | Mais lento para ter algo vistoso; entende-se tudo e o código é pequeno |
| B | Fork do MausBot e roteador dentro de `server/decider` | App completo no dia 1; centenas de arquivos não escritos, aprende-se uma peça |
| C | Só estudar o repo, com spikes soltos | Rápido; não sai projeto próprio |

**Escolhida: A**, pelo Mateus. Dentro de A, para conectores:

| | Conectores | Troca |
|---|---|---|
| Repasse | Núcleo guarda a lista; cada driver traduz para a config MCP do seu engine | Pouco código; cada engine autentica sozinho e o núcleo não vê as chamadas |
| **Gateway** | Núcleo é servidor MCP; liga nos conectores reais e reexpõe; engine recebe uma única entrada | Mais código; mesmas ferramentas em todo engine, e toda chamada passa pelo núcleo |

**Escolhido: Gateway**, pelo Mateus. Proposta minha aceita junto: o repasse aparece primeiro como
degrau (etapa 4) e é substituído pelo gateway (etapa 6).

Interface:

| | Interface | Troca |
|---|---|---|
| CLI primeiro, chat web depois | Núcleo sem tela até a etapa 8 | Etapas menores; nada para ver por muito tempo |
| Chat web antecipado | Aba do navegador em `127.0.0.1` logo após API+SSE | Quase sem custo extra; não é um app |
| **App desktop desde o início** | Janela própria a partir da etapa 2; cada etapa entrega núcleo e tela | Etapas um pouco maiores; empacotar é trabalho que ensina pouco de IA |

**Escolhido: app desktop desde o início**, pelo Mateus. Casca: **Electron** *(minha escolha)*,
pois é a do MausBot e o núcleo já é Node, então embute direto. Tauri daria um app menor, mas
pediria Rust e o núcleo rodando como processo à parte de outra linguagem.

## 5. Arquitetura

```
┌─ Clientes ─────────────────────────────┐
│ App desktop (Electron)   CLI de apoio  │   não falam com LLM
└──── comandos HTTP ↓        ↑ SSE ───────┘
┌─ Núcleo (harness) em 127.0.0.1 ─────────────────────────────┐
│ API        bots, threads, turnos, aprovações, engines       │
│ Registry   config de bot → instância de driver por turno    │
│ Roteador   bot em `auto` → escolhe engine + modelo          │
│ Event bus  eventos de todos os turnos → um stream           │
│ Store      um arquivo NDJSON por thread                     │
│ Gateway    servidor MCP: conectores + ferramentas internas  │
│ Broker     segura chamada sensível até o humano decidir     │
└──── spawn ↓   ↑ protocolo nativo        ↑ MCP (HTTP local) ─┘
┌─ Drivers ─────────────────────────┐     │
│ fake │ claude CLI │ codex CLI │ … │─────┘ engine chama o gateway
└───────────────────────────────────┘
```

### 5.1 Peças e contratos

**Evento canônico.** Tudo que acontece é um evento com `id`, `ts`, `threadId`, `turnId`, `botId`,
`type`. Tipos da v1: `turn.started`, `route.decided`, `text.delta`, `text.done`, `tool.requested`,
`tool.approval_needed`, `tool.approved`, `tool.denied`, `tool.result`, `turn.usage`,
`turn.completed`, `turn.failed`. Esquema validado em runtime.

**Driver.** Interface única:

- `probe()` → `{ installed, loggedIn, models[] }` (alimenta "disponível").
- `runTurn({ prompt, model, systemPrompt, mcpEndpoint, sessionRef, signal })` → fluxo assíncrono
  de eventos canônicos. O driver traduz o protocolo nativo; nada fora dele conhece esse protocolo.
- Erro de driver vira `turn.failed`, nunca derruba o núcleo.

Drivers previstos: `fake` (determinístico, roteirizado por arquivo — serve para testes e como
segundo engine enquanto não há outro CLI), `claude` (`claude -p` com entrada e saída
`stream-json`), `codex` (quando installed). Outros engines entram pelo mesmo contrato.

**Bot.** Arquivo de configuração: `id`, `name`, `instructions`, `model` (`auto` ou
`engine/modelo`), `allowedEngines[]`, `tools[]` (permitidas no gateway),
`sensitiveTools[]`.

**Thread e Store.** Thread é uma conversa com um ou mais bots. Persistência: append de eventos
em `<home>/threads/<threadId>.ndjson`. O estado é sempre reconstruído dobrando os eventos.

Regras de thread com vários bots *(minha escolha)*:

- Cada mensagem do usuário vai para **um** bot: o endereçado (`@bot`) ou o bot padrão da thread.
  Ninguém responde sem ser chamado.
- Um bot enxerga só a própria conversa. O que outros bots disseram ele busca com `read_thread`.
- A sessão nativa do CLI é guardada por trio `(thread, bot, engine)`. Se o roteador troca o
  engine daquele bot, o núcleo abre sessão nova e passa um resumo do histórico dele, montado
  dos eventos.
- Turno filho criado por `delegate` começa sempre em sessão nova, recebendo só o texto da tarefa.

**Gateway MCP.** Servidor MCP HTTP no próprio núcleo. Cada turno recebe um token que identifica
bot e thread; o gateway usa esse token para filtrar ferramentas pelo que o bot pode usar e para
carimbar eventos. Expõe:

- ferramentas de conectores externos (o núcleo é cliente MCP deles, com credencial própria);
- ferramentas internas: `delegate(bot, task)`, `post_to_thread`, `read_thread`.
  (2026-12-11: a etapa 6 entregou `delegate` e `read_thread`; `post_to_thread` fica para a etapa 9,
  junto com threads de vários bots, onde ele passa a fazer sentido.)

Memória de longo prazo dos bots fica fora da v1 *(minha escolha)*: é uma peça inteira à parte.

Conectores da v1 *(minha escolha)*: um servidor MCP de arquivos apontado para uma pasta de
notas sintéticas ou pessoais. Um segundo conector, de conta pessoal, entra se o Mateus quiser.

Na v1 os bots só enxergam ferramentas do gateway. As ferramentas nativas do engine (shell,
edição de arquivo) ficam desligadas: assim toda ação passa pelo núcleo e o comportamento é igual
em qualquer engine.

**Broker.** Vive dentro do gateway. Ferramenta marcada como sensível para aquele bot: o gateway
emite `tool.approval_needed`, segura a chamada, e só encaminha depois de `approve`/`deny` vindo
da API. Como fica no gateway, funciona igual para todo engine.

**Time.** `delegate` cria um turno filho para o bot alvo na mesma thread e devolve o resultado
como retorno da ferramenta. Orquestrador = bot cujas instruções mandam quebrar e delegar. Limite
de profundidade e de turnos por pedido para não entrar em laço.

### 5.2 Roteador de modelo

Roda só quando o bot está em `auto`. Entrada: texto da tarefa + ferramentas do bot.

1. **Classificar** a tarefa em `taskType` (ex.: extração, síntese, código, raciocínio, conversa) e
   `difficulty` (baixa, média, alta). v1: regras simples primeiro; se não decidirem, uma chamada
   ao modelo mais barato disponível. O custo da classificação entra no log.
2. **Filtrar** candidatos: engine habilitado → permitido para o bot → `probe()` ok → não marcado
   como em limite de cota.
3. **Escolher**: entre os candidatos cuja nota para aquele `taskType` atinge o mínimo exigido pela
   `difficulty`, o de menor peso de custo. Empate → maior nota. Ninguém atinge → o de maior nota.
4. **Emitir** `route.decided` com candidatos, notas, escolhido e motivo em texto.

Dados: uma tabela editável `models.yaml` com, por modelo, `engine`, `costWeight` (relativo, não
dólar) e `scores` por tipo de tarefa. As notas iniciais vêm de benchmarks públicos, com a fonte
anotada ao lado de cada uma. O roteador escolhe engine **e** tamanho do modelo.

Erro de limite de cota vindo de um driver marca o modelo como indisponível por um tempo. O turno
só é refeito com o próximo candidato se ainda não houve nenhum `tool.requested`; depois disso
ele termina em `turn.failed` com o motivo, para não repetir ação já executada *(minha escolha)*.

Para a v2 (fora do escopo): cada turno já grava `taskType`, `difficulty`, modelo, uso e desfecho,
o que permite depois recalibrar a tabela com resultados próprios.

## 6. Etapas

Cada etapa segue o mesmo ritual: (1) conceito explicado em poucas linhas, (2) leitura guiada do
trecho equivalente no MausBot, (3) implementação mínima com testes, (4) o Mateus explica a peça
com as próprias palavras em uma nota curta. Sem o passo 4 a etapa não fecha.

| # | Etapa | Conceito | Referência no MausBot | Pronto quando |
|---|---|---|---|---|
| 1 | Núcleo mínimo: evento canônico + driver `fake` + bus + API HTTP/SSE | arquitetura dirigida a eventos; separação comando/stream | `server/harness/`, `server/index.ts`, README "How it works" | núcleo sobe em `127.0.0.1`; um comando HTTP dispara turno do fake e os eventos saem pelo SSE |
| 2 | App desktop: casca Electron + chat mínimo + store | dois processos; cliente que só dobra eventos; event sourcing | `electron/`, `src/` (store + reducer) | `pnpm dev` abre a janela; o app sobe o núcleo como processo filho; lista de bots, thread e streaming do fake na tela; fechar e reabrir reconstrói a conversa do NDJSON |
| 3 | Driver `claude` | adaptador; protocolo nativo → canônico | `server/drivers/` (driver do Claude) | resposta real em streaming na janela; botão de cancelar funciona |
| 4 | Registry + bots + repasse MCP | config → instância; MCP visto de fora | `server/harness/`, `agents-mcp.ts` | criar e editar bot pela tela; dois bots com instruções diferentes; um deles usa um servidor MCP local repassado |
| 5 | Segundo engine real | prova de que a interface de driver se sustenta | driver do Codex, `server/drivers/acp/` | painel de engines mostra installed/loggedIn/modelos; mesmo bot roda em dois engines sem mudar nada fora do driver |
| 6 | Gateway MCP + ferramentas internas | núcleo no meio de toda chamada; cliente e servidor MCP | `agents-bridge.ts`, `agents-proxy.ts`, `agents-*-tool.ts` | repasse removido; os dois engines veem as mesmas ferramentas; chamadas de ferramenta aparecem na thread; `delegate` funciona |
| 7 | Broker de aprovação | human-in-the-loop | permission broker | ferramenta sensível pausa o turno e mostra um cartão; aprovar ou negar na tela decide |
| 8 | Roteador de modelo | seleção por qualidade × custo × disponibilidade | `server/decider/` | seletor `auto`/fixo por bot; bot em `auto` escolhe modelos diferentes para tarefa fácil e difícil; a tela mostra o escolhido e o motivo; tabela de modelos editável |
| 9 | Time de exemplo | orquestração | `docs/features/bots-and-tasks` | orquestrador + coletores + redator geram um diário a partir de uma pasta de notas sintéticas; a mesma entrada roda duas vezes, time em `auto` e time fixo no maior modelo, e compara-se a soma dos pesos de custo e a qualidade por uma rubrica curta |
| 10 | App instalável na própria máquina | empacotamento; núcleo embutido | `build/`, `electron/` | um `.app` com ícone abre com duplo clique no Mac do Mateus, sem terminal; sem assinatura, notarização ou atualização automática |

A etapa 5 depende de instalar e logar um segundo CLI de assinatura (ver §8). Enquanto isso não
acontecer, as etapas 6 a 8 seguem com `claude` + `fake`, e a etapa 5 entra quando houver engine.

A janela existe a partir da etapa 2. A etapa 1 é o mínimo sem o qual a janela não teria o que
mostrar. Da etapa 3 em diante, toda etapa entrega a peça do núcleo **e** a parte de tela dela.

## 7. Decisões de como fazer (minhas, não combinadas)

O Mateus falou de arquitetura e resultado; estas escolhas de implementação são propostas minhas:

- **TypeScript em Node, pnpm.** Mesma linguagem do MausBot, o que torna a leitura de referência direta.
- **Um pacote só**, pastas por peça: `core/` (eventos, bus, store), `drivers/`, `registry/`,
  `gateway/`, `router/`, `api/`, `cli/`, `web/` (janela), `desktop/` (casca Electron).
- **Código em inglês** (decisão do Mateus): nomes de variáveis, funções, tipos e campos, comentários, nomes de teste e mensagens de erro. Documentação em português.
- **Interface em português e inglês** (decisão do Mateus): textos da janela vêm de um dicionário por idioma, com seletor; o núcleo responde erros como código, e a janela traduz.
- **Poucas dependências**: SDK oficial de MCP, um validador de esquema, um servidor HTTP leve,
  um runner de teste.
- **Electron + React + Vite** para o app. O processo principal do Electron sobe o núcleo como
  processo filho; a janela fala com ele só por HTTP e SSE, como qualquer outro cliente.
- **CLI de apoio** continua existindo: cliente fino da mesma API, para testes e scripts.
- **Visual simples e consistente**, sem sistema de design próprio; polimento não é objetivo.
- **Custo como peso relativo**, não dólar.
- **Ferramentas nativas do engine desligadas na v1.**
- **Dados em `~/.cookies-bot/`** (configurável por variável de ambiente); nada de transcript no git.
- **Config de bots e `models.yaml` versionados** em `bots/config/`.
- **Testes**: driver `fake` para o núcleo; para drivers reais, gravações do protocolo nativo
  reproduzidas em teste, mais um teste ao vivo opcional.

## 8. Decidido pelo Mateus depois da primeira versão

- **Nome do app: Cookies-Bot.** A pasta do código continua `bots/`.
- **Quem escreve o código: o Claude escreve tudo e explica.** Decisão de 2026-12-10, no lugar
  do modo misto do começo. O Claude escreve testes e código de cada etapa e explica cada peça;
  o Mateus lê, pergunta e escreve as notas de cada etapa com as próprias palavras.

## 9. Em aberto

- **Onde fica a nota do passo 4.** Proposta: no vault, seguindo a regra do repo de que
  conhecimento destilado não mora aqui.
- **Segundo engine.** Qual CLI de assinatura instalar para a etapa 5 (Codex, Grok, outro) é
  decisão do Mateus, pois depende das assinaturas que ele tem.
  **2026-12-11: etapa 5 adiada.** Decisão do Mateus: focar só no `claude` por enquanto. O Gemini
  CLI deixou de aceitar login de conta Google pessoal em 18/06/2026 (sobrou API key ou licença
  empresarial, que não servem aqui). Candidatos para quando a etapa voltar: Antigravity CLI
  (`agy`, sucessor indicado pelo Google, não medido) e `cursor-agent` (já instalado na máquina).
  As etapas 6 a 8 seguem com `claude` + `fake`, como previsto no §6.
- **Encaixe na trilha de 13 semanas.** A semana 9 da espinha é "router de modelo + cache" e a
  semana 6 é "loop agêntico + HITL". Este projeto pode contar como lab dessas semanas ou correr
  por fora; decisão do Mateus.

## 10. Deixado ao construtor

- Nomes exatos de arquivos, funções e campos além dos contratos da §5.1.
- Flags exatas de cada CLI (conferir na versão instalada no momento da etapa).
- Forma das regras de classificação e os valores iniciais da tabela de modelos.
- Aparência do app, dentro do que cada etapa pede.
- Limites numéricos (profundidade de delegação, tempo de indisponibilidade por cota).
