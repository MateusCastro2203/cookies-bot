import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { DriverOutput, TurnInput } from '../../src/drivers/driver.ts';
import { FakeDriver, loadFakeScript, type FakeScript } from '../../src/drivers/fake.ts';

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
    mcpServers: [], mcpEndpoint: null,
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
