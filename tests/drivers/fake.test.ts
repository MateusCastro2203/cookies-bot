import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { afterEach, describe, expect, test } from 'vitest';
import type { DriverOutput, TurnInput } from '../../src/drivers/driver.ts';
import { FakeDriver, loadFakeScript, type FakeScript } from '../../src/drivers/fake.ts';
import { mountGateway } from '../../src/gateway/http.ts';
import { TurnTokens } from '../../src/gateway/tokens.ts';

const script: FakeScript = {
  delayMs: 0,
  replies: [
    { match: '^hi', chunks: ['Hello', ', ', 'how are you?'] },
    { match: '^!error', chunks: ['starting…'], error: 'scripted failure' },
    { match: '^!dry', error: 'failure with no text' },
    { match: 'hi', chunks: ['should never get here'] },
  ],
};

function turnInput(prompt: string, overrides: Partial<TurnInput> = {}): TurnInput {
  return {
    prompt,
    model: 'fast',
    systemPrompt: '',
    mcpEndpoint: null,
    sessionRef: null,
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function collect(stream: AsyncIterable<DriverOutput>) {
  const outputs: DriverOutput[] = [];
  let error: unknown = null;
  try {
    for await (const output of stream) outputs.push(output);
  } catch (e) {
    error = e;
  }
  return { outputs, error };
}

describe('FakeDriver', () => {
  test('emits deltas, then done with the whole text, then usage', async () => {
    const { outputs, error } = await collect(new FakeDriver(script).runTurn(turnInput('hi, bot')));

    expect(error).toBeNull();
    expect(outputs).toEqual([
      { type: 'text.delta', data: { text: 'Hello' } },
      { type: 'text.delta', data: { text: ', ' } },
      { type: 'text.delta', data: { text: 'how are you?' } },
      { type: 'text.done', data: { text: 'Hello, how are you?' } },
      { type: 'turn.usage', data: { inputTokens: 2, outputTokens: 4 } },
    ]);
  });

  test('the first matching reply wins', async () => {
    const { outputs } = await collect(new FakeDriver(script).runTurn(turnInput('hi')));
    expect(outputs.at(-2)).toEqual({ type: 'text.done', data: { text: 'Hello, how are you?' } });
  });

  test('with no scripted reply it echoes the prompt with the model, word by word', async () => {
    const { outputs } = await collect(new FakeDriver(script).runTurn(turnInput('good morning')));

    const deltas = outputs.filter((o) => o.type === 'text.delta').map((o) => o.data.text);
    expect(deltas.join('')).toBe('[fake/fast] good morning');
    expect(deltas.length).toBe(3);
    expect(outputs.at(-2)).toEqual({ type: 'text.done', data: { text: '[fake/fast] good morning' } });
  });

  test('the echo uses the model given in the input', async () => {
    const { outputs } = await collect(
      new FakeDriver(script).runTurn(turnInput('test', { model: 'careful' })),
    );
    expect(outputs.at(-2)).toEqual({ type: 'text.done', data: { text: '[fake/careful] test' } });
  });

  test('an entry with error emits the first chunk and throws', async () => {
    const { outputs, error } = await collect(new FakeDriver(script).runTurn(turnInput('!error now')));

    expect(outputs).toEqual([{ type: 'text.delta', data: { text: 'starting…' } }]);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('scripted failure');
  });

  test('an entry with error and no chunks throws without emitting anything', async () => {
    const { outputs, error } = await collect(new FakeDriver(script).runTurn(turnInput('!dry')));

    expect(outputs).toEqual([]);
    expect((error as Error).message).toBe('failure with no text');
  });

  test('aborting midway stops the emission and throws AbortError', async () => {
    const longScript: FakeScript = {
      delayMs: 5,
      replies: [{ match: '.', chunks: Array.from({ length: 40 }, (_, i) => `c${i} `) }],
    };
    const controller = new AbortController();
    const outputs: DriverOutput[] = [];
    let error: unknown = null;

    try {
      const stream = new FakeDriver(longScript).runTurn(turnInput('go', { signal: controller.signal }));
      for await (const output of stream) {
        outputs.push(output);
        if (outputs.length === 2) controller.abort();
      }
    } catch (e) {
      error = e;
    }

    expect((error as Error).name).toBe('AbortError');
    expect(outputs.length).toBeLessThan(5);
    expect(outputs.some((o) => o.type === 'text.done')).toBe(false);
  });

  test('an already aborted signal throws AbortError without emitting anything', async () => {
    const controller = new AbortController();
    controller.abort();
    const { outputs, error } = await collect(
      new FakeDriver(script).runTurn(turnInput('hi', { signal: controller.signal })),
    );

    expect(outputs).toEqual([]);
    expect((error as Error).name).toBe('AbortError');
  });

  test('probe reports installed, logged in and lists both models', async () => {
    expect(await new FakeDriver(script).probe()).toEqual({
      installed: true,
      loggedIn: true,
      models: ['fast', 'careful'],
    });
  });

  test('id is fake', () => {
    expect(new FakeDriver(script).id).toBe('fake');
  });

  test('an invalid regex in the script is rejected at construction', () => {
    expect(() => new FakeDriver({ delayMs: 0, replies: [{ match: '(', chunks: ['x'] }] })).toThrow();
  });
});

describe('loadFakeScript', () => {
  const scriptPath = join(import.meta.dirname, '../../config/fake-script.json');

  test('loads the default project script', async () => {
    const loaded = await loadFakeScript(scriptPath);
    expect(loaded.delayMs).toBe(40);
    expect(loaded.replies.length).toBeGreaterThanOrEqual(3);
  });

  test('the default script has a long reply for "conta" and an error for "!erro"', async () => {
    const loaded = await loadFakeScript(scriptPath);
    const story = loaded.replies.find((r) => new RegExp(r.match).test('conta uma história'));
    const failure = loaded.replies.find((r) => new RegExp(r.match).test('!erro'));

    expect(story?.chunks?.length).toBeGreaterThanOrEqual(30);
    expect(failure).toMatchObject({ chunks: ['começando…'], error: 'falha roteirizada' });
  });

  test('a file with the wrong shape is rejected', async () => {
    await expect(loadFakeScript(join(import.meta.dirname, '../../package.json'))).rejects.toThrow();
  });
});

describe('FakeDriver calling tools through the gateway', () => {
  const withCalls: FakeScript = {
    delayMs: 0,
    replies: [
      { match: '^notes', chunks: ['Notes:'], calls: [{ tool: 'notes__list_notes', arguments: {} }] },
      { match: '^two', calls: [{ tool: 'a', arguments: { n: 1 } }, { tool: 'broken', arguments: {} }] },
    ],
  };
  let close: (() => void) | null = null;
  let called: { name: string; args: unknown }[] = [];
  let lists = 0;

  afterEach(() => {
    close?.();
    close = null;
    called = [];
    lists = 0;
  });

  async function gateway() {
    const tokens = new TurnTokens();
    const token = tokens.issue({ threadId: 't', turnId: 'x', botId: 'a', rootTurnId: 'x', depth: 0, signal: new AbortController().signal });
    const app = new Hono();
    mountGateway(app, {
      tokens,
      gateway: {
        listTools: async () => {
          lists += 1;
          return [];
        },
        async callTool(_grant, name, args) {
          called.push({ name, args });
          return name === 'broken' ? { text: 'it broke', isError: true } : { text: `result of ${name}`, isError: false };
        },
      },
    });
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    await new Promise((resolve) => server.once('listening', resolve));
    close = () => server.close();
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, token, tokens };
  }

  const textOf = (outputs: DriverOutput[]) => {
    const done = outputs.find((o) => o.type === 'text.done');
    return done?.type === 'text.done' ? done.data.text : null;
  };

  test('a scripted reply with calls runs them on the gateway and adds what came back to the answer', async () => {
    const { url, token } = await gateway();
    const { outputs, error } = await collect(new FakeDriver(withCalls).runTurn(turnInput('notes please', { mcpEndpoint: { url, token } })));
    expect(error).toBeNull();
    expect(called).toEqual([{ name: 'notes__list_notes', args: {} }]);
    expect(textOf(outputs)).toBe('Notes:\n[notes__list_notes] result of notes__list_notes');
    expect(outputs.at(-1)!.type).toBe('turn.usage');
  });

  test('like a real engine, it lists the tools once at the start of every turn, even one without calls', async () => {
    const { url, token } = await gateway();
    await collect(new FakeDriver(withCalls).runTurn(turnInput('anything', { mcpEndpoint: { url, token } })));
    expect(lists).toBe(1);
    expect(called).toEqual([]);
  });

  test('several calls run in order; a tool error is shown as one', async () => {
    const { url, token } = await gateway();
    const { outputs } = await collect(new FakeDriver(withCalls).runTurn(turnInput('two', { mcpEndpoint: { url, token } })));
    expect(called.map((c) => c.name)).toEqual(['a', 'broken']);
    expect(called[0]!.args).toEqual({ n: 1 });
    expect(textOf(outputs)).toBe('\n[a] result of a\n[broken] error: it broke');
  });

  test('without a gateway the reply says so instead of failing', async () => {
    const { outputs, error } = await collect(new FakeDriver(withCalls).runTurn(turnInput('notes please')));
    expect(error).toBeNull();
    expect(textOf(outputs)).toBe('Notes:\n[notes__list_notes] not called: this turn has no gateway');
  });

  test('a gateway that refuses the token is reported in the reply', async () => {
    const { url, token, tokens } = await gateway();
    tokens.revoke(token);
    const { outputs, error } = await collect(new FakeDriver(withCalls).runTurn(turnInput('notes please', { mcpEndpoint: { url, token } })));
    expect(error).toBeNull();
    expect(textOf(outputs)).toBe('Notes:\n[notes__list_notes] failed: HTTP 401');
  });

  test('a gateway that is not there is reported in the reply', async () => {
    const endpoint = { url: 'http://127.0.0.1:1/mcp', token: 'x' };
    const { outputs, error } = await collect(new FakeDriver(withCalls).runTurn(turnInput('notes please', { mcpEndpoint: endpoint })));
    expect(error).toBeNull();
    expect(textOf(outputs)).toMatch(/^Notes:\n\[notes__list_notes\] failed: /);
  });

  test('cancelling during a call ends the turn as cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const { error } = await collect(
      new FakeDriver(withCalls).runTurn(turnInput('notes please', { signal: controller.signal, mcpEndpoint: { url: 'http://127.0.0.1:1/mcp', token: 'x' } })),
    );
    expect((error as Error).name).toBe('AbortError');
  });

  test('the shipped script has a reply that lists the notes', async () => {
    const shipped = await loadFakeScript(join(import.meta.dirname, '../../config/fake-script.json'));
    const reply = shipped.replies.find((r) => new RegExp(r.match).test('notas'));
    expect(reply?.calls).toEqual([{ tool: 'notes__list_notes', arguments: {} }]);
  });
});
