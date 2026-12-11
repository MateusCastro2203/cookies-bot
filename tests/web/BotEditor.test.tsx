// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { BotConfig } from '../../src/harness/harness.ts';
import { ApiError, type Api } from '../../web/src/api.ts';
import { BotEditor } from '../../web/src/components/BotEditor.tsx';
import { en } from '../../web/src/i18n/en.ts';

const engines = [
  { id: 'fake', installed: true, loggedIn: true, models: ['fast', 'careful'] },
  { id: 'claude', installed: true, loggedIn: false, models: ['haiku'] },
  { id: 'other', installed: false, loggedIn: false, models: [] },
];
const servers = [{ name: 'notes', description: { pt: 'Notas de exemplo', en: 'Sample notes' } }];
const existing: BotConfig = { id: 'helper', name: 'Helper', instructions: 'help', model: 'fake/careful', mcpServers: ['notes'], internalTools: [] };

function fakeApi(overrides: Partial<Api> = {}) {
  const api = {
    listEngines: vi.fn(async () => engines),
    listMcpServers: vi.fn(async () => servers),
    listInternalTools: vi.fn(async () => ['delegate', 'read_thread']),
    createBot: vi.fn(async (input) => ({ id: 'new-bot', ...input })),
    updateBot: vi.fn(async (id, input) => ({ id, ...input })),
    deleteBot: vi.fn(async () => {}),
    ...overrides,
  };
  return api as unknown as Api & typeof api;
}

async function open(api: Api, bot: BotConfig | null = null) {
  const handlers = { onSaved: vi.fn(), onDeleted: vi.fn(), onCancel: vi.fn() };
  render(<BotEditor api={api} bot={bot} {...handlers} />);
  await screen.findByLabelText(en.editor.name);
  return handlers;
}

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement & HTMLSelectElement;
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const saveButton = () => screen.getByRole('button', { name: en.editor.save }) as HTMLButtonElement;

// The tests read English labels; jsdom reports en-US.
afterEach(cleanup);

describe('BotEditor', () => {
  test('a new bot starts on the first usable engine and is created with what was typed', async () => {
    const api = fakeApi();
    const handlers = await open(api);
    expect(field(en.editor.engine).value).toBe('fake');
    expect(field(en.editor.model).value).toBe('fast');

    type(en.editor.name, 'Scribe');
    type(en.editor.instructions, 'Write things down.');
    type(en.editor.model, 'careful');
    fireEvent.click(screen.getByRole('checkbox', { name: /notes/ }));
    click(en.editor.save);

    await waitFor(() => expect(handlers.onSaved).toHaveBeenCalled());
    const created = { name: 'Scribe', instructions: 'Write things down.', model: 'fake/careful', mcpServers: ['notes'], internalTools: [] };
    expect(api.createBot).toHaveBeenCalledWith(created);
    expect(handlers.onSaved).toHaveBeenCalledWith({ id: 'new-bot', ...created });
  });

  test('an existing bot opens with its values and is updated, not created', async () => {
    const api = fakeApi();
    const handlers = await open(api, existing);
    expect(field(en.editor.name).value).toBe('Helper');
    expect(field(en.editor.engine).value).toBe('fake');
    expect(field(en.editor.model).value).toBe('careful');
    expect((screen.getByRole('checkbox', { name: /notes/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText('Sample notes')).toBeTruthy();

    type(en.editor.name, 'Renamed');
    click(en.editor.save);

    await waitFor(() => expect(handlers.onSaved).toHaveBeenCalled());
    expect(api.updateBot).toHaveBeenCalledWith('helper', {
      name: 'Renamed',
      instructions: 'help',
      model: 'fake/careful',
      mcpServers: ['notes'],
      internalTools: [],
    });
    expect(api.createBot).not.toHaveBeenCalled();
  });

  test('an engine that is not installed or not logged in cannot be chosen, and says why', async () => {
    await open(fakeApi());
    const options = Array.from(field(en.editor.engine).options);
    expect(options.map((o) => [o.value, o.disabled])).toEqual([['fake', false], ['claude', true], ['other', true]]);
    expect(options[1]!.textContent).toContain(en.editor.notLoggedIn);
    expect(options[2]!.textContent).toContain(en.editor.notInstalled);
  });

  test('a field the core refuses is marked with its message and nothing typed is lost', async () => {
    const api = fakeApi({ createBot: vi.fn(async () => Promise.reject(new ApiError('invalid_bot', 400, 'name'))) });
    const handlers = await open(api);
    type(en.editor.name, 'Biscoito');
    type(en.editor.instructions, 'keep me');
    click(en.editor.save);

    expect((await screen.findByRole('alert')).textContent).toBe(en.editor.fieldErrors.name);
    expect(field(en.editor.name).getAttribute('aria-invalid')).toBe('true');
    expect(field(en.editor.name).value).toBe('Biscoito');
    expect(field(en.editor.instructions).value).toBe('keep me');
    expect(handlers.onSaved).not.toHaveBeenCalled();
    expect(saveButton().disabled).toBe(false);
  });

  test('a busy bot is reported at the top of the editor', async () => {
    const api = fakeApi({ updateBot: vi.fn(async () => Promise.reject(new ApiError('bot_busy', 409))) });
    await open(api, existing);
    click(en.editor.save);
    expect((await screen.findByRole('alert')).textContent).toBe(en.errors.bot_busy);
  });

  test('Save is off while the name is empty', async () => {
    await open(fakeApi());
    expect(saveButton().disabled).toBe(true);
    type(en.editor.name, '   ');
    expect(saveButton().disabled).toBe(true);
    type(en.editor.name, 'x');
    expect(saveButton().disabled).toBe(false);
  });

  test('a server or engine that no longer exists is shown as unavailable and blocks saving until replaced', async () => {
    const stale: BotConfig = { ...existing, model: 'gone/big', mcpServers: ['vanished'], internalTools: [] };
    await open(fakeApi(), stale);

    expect(field(en.editor.engine).value).toBe('gone');
    expect(field(en.editor.engine).selectedOptions[0]!.textContent).toContain(en.editor.unavailable);
    const vanished = screen.getByRole('checkbox', { name: /vanished/ }) as HTMLInputElement;
    expect(vanished.checked).toBe(true);
    expect(saveButton().disabled).toBe(true);

    type(en.editor.engine, 'fake');
    expect(field(en.editor.model).value).toBe('fast');
    expect(saveButton().disabled).toBe(true);
    fireEvent.click(vanished);
    expect(saveButton().disabled).toBe(false);
    expect(screen.queryByRole('checkbox', { name: /vanished/ })).toBeNull();
  });

  test('a bot on an engine that is merely logged out can still be renamed', async () => {
    const api = fakeApi();
    const handlers = await open(api, { ...existing, model: 'claude/haiku', mcpServers: [], internalTools: [] });
    expect(field(en.editor.engine).value).toBe('claude');
    type(en.editor.name, 'Still mine');
    click(en.editor.save);
    await waitFor(() => expect(handlers.onSaved).toHaveBeenCalled());
    expect(api.updateBot).toHaveBeenCalledWith('helper', expect.objectContaining({ model: 'claude/haiku' }));
  });

  test('Delete asks first, and No backs out', async () => {
    const api = fakeApi();
    const handlers = await open(api, existing);

    click(en.editor.delete);
    expect(api.deleteBot).not.toHaveBeenCalled();
    expect(screen.getByText(en.editor.confirmDelete('Helper'))).toBeTruthy();
    click(en.editor.confirmNo);
    expect(screen.queryByText(en.editor.confirmDelete('Helper'))).toBeNull();

    click(en.editor.delete);
    click(en.editor.confirmYes);
    await waitFor(() => expect(handlers.onDeleted).toHaveBeenCalled());
    expect(api.deleteBot).toHaveBeenCalledWith('helper');
  });

  test('a new bot has no Delete button', async () => {
    await open(fakeApi());
    expect(screen.queryByRole('button', { name: en.editor.delete })).toBeNull();
  });

  test('Cancel changes nothing', async () => {
    const api = fakeApi();
    const handlers = await open(api, existing);
    type(en.editor.name, 'Changed my mind');
    click(en.editor.cancel);
    expect(handlers.onCancel).toHaveBeenCalled();
    expect(api.updateBot).not.toHaveBeenCalled();
    expect(api.createBot).not.toHaveBeenCalled();
  });

  test('when the lists cannot be loaded the editor says so and can be closed', async () => {
    const api = fakeApi({ listEngines: vi.fn(async () => Promise.reject(new ApiError('network', 0))) });
    const handlers = { onSaved: vi.fn(), onDeleted: vi.fn(), onCancel: vi.fn() };
    render(<BotEditor api={api} bot={null} {...handlers} />);
    expect((await screen.findByRole('alert')).textContent).toBe(en.errors.network);
    click(en.editor.cancel);
    expect(handlers.onCancel).toHaveBeenCalled();
  });

  describe('internal tools', () => {
    const box = (name: RegExp) => screen.getByRole('checkbox', { name }) as HTMLInputElement;

    test('each internal tool is a checkbox with an explanation; checked ones are saved', async () => {
      const api = fakeApi();
      const handlers = await open(api);
      expect(screen.getByText(en.editor.internalTools)).toBeTruthy();
      expect(screen.getByText(en.editor.internalToolHints.delegate)).toBeTruthy();
      expect(box(/delegate/).checked).toBe(false);

      type(en.editor.name, 'Boss');
      fireEvent.click(box(/delegate/));
      click(en.editor.save);
      await waitFor(() => expect(handlers.onSaved).toHaveBeenCalled());
      expect(api.createBot).toHaveBeenCalledWith(expect.objectContaining({ name: 'Boss', internalTools: ['delegate'] }));
    });

    test('an existing bot opens with its internal tools checked and can lose one', async () => {
      const api = fakeApi();
      const handlers = await open(api, { ...existing, internalTools: ['delegate', 'read_thread'] });
      expect(box(/delegate/).checked).toBe(true);
      expect(box(/read_thread/).checked).toBe(true);
      fireEvent.click(box(/read_thread/));
      click(en.editor.save);
      await waitFor(() => expect(handlers.onSaved).toHaveBeenCalled());
      expect(api.updateBot).toHaveBeenCalledWith('helper', expect.objectContaining({ internalTools: ['delegate'] }));
    });

    test('a refused internal tool is explained next to the boxes', async () => {
      const api = fakeApi({ createBot: vi.fn(async () => Promise.reject(new ApiError('invalid_bot', 400, 'internalTools'))) });
      await open(api);
      type(en.editor.name, 'Boss');
      click(en.editor.save);
      expect(await screen.findByText(en.editor.fieldErrors.internalTools)).toBeTruthy();
    });

    test('a core that offers no internal tools shows no such section', async () => {
      await open(fakeApi({ listInternalTools: vi.fn(async () => []) }));
      expect(screen.queryByText(en.editor.internalTools)).toBeNull();
    });
  });
});
