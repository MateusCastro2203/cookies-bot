import { describe, expect, test, vi } from 'vitest';
import { EventBus } from '../../src/core/bus.ts';
import { makeEvent } from '../../src/core/events.ts';

const evento = (text = 'oi') =>
  makeEvent('text.delta', { threadId: 'dm-a', turnId: 't1', botId: 'a' }, { text });

describe('EventBus', () => {
  test('entrega a todos os inscritos, na ordem de inscrição', () => {
    const bus = new EventBus();
    const ordem: string[] = [];
    bus.subscribe(() => ordem.push('a'));
    bus.subscribe(() => ordem.push('b'));

    bus.publish(evento());

    expect(ordem).toEqual(['a', 'b']);
  });

  test('cada inscrito recebe exatamente o evento publicado', () => {
    const bus = new EventBus();
    const recebidos: unknown[] = [];
    bus.subscribe((e) => recebidos.push(e));
    const e1 = evento('um');
    const e2 = evento('dois');

    bus.publish(e1);
    bus.publish(e2);

    expect(recebidos).toEqual([e1, e2]);
  });

  test('publicar sem inscritos não faz nada e não lança', () => {
    const bus = new EventBus();
    expect(() => bus.publish(evento())).not.toThrow();
    expect(bus.listenerCount).toBe(0);
  });

  test('cancelar a inscrição para de entregar e baixa listenerCount', () => {
    const bus = new EventBus();
    const fn = vi.fn();
    const cancelar = bus.subscribe(fn);
    expect(bus.listenerCount).toBe(1);

    cancelar();
    bus.publish(evento());

    expect(fn).not.toHaveBeenCalled();
    expect(bus.listenerCount).toBe(0);
  });

  test('inscrito que lança não impede os outros de receber', () => {
    const bus = new EventBus();
    const erroNoConsole = vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = vi.fn();
    bus.subscribe(() => {
      throw new Error('inscrito quebrado');
    });
    bus.subscribe(b);

    expect(() => bus.publish(evento())).not.toThrow();
    expect(b).toHaveBeenCalledTimes(1);

    erroNoConsole.mockRestore();
  });

  test('cancelar durante a entrega não pula o inscrito seguinte', () => {
    const bus = new EventBus();
    const b = vi.fn();
    const cancelarA = bus.subscribe(() => cancelarA());
    bus.subscribe(b);

    bus.publish(evento());

    expect(b).toHaveBeenCalledTimes(1);
    expect(bus.listenerCount).toBe(1);
  });

  test('quem se inscreve durante a entrega só recebe a partir do próximo evento', () => {
    const bus = new EventBus();
    const tardio = vi.fn();
    let jaInscreveu = false;
    bus.subscribe(() => {
      if (!jaInscreveu) {
        jaInscreveu = true;
        bus.subscribe(tardio);
      }
    });

    bus.publish(evento('primeiro'));
    expect(tardio).not.toHaveBeenCalled();

    bus.publish(evento('segundo'));
    expect(tardio).toHaveBeenCalledTimes(1);
  });

  test('cancelar duas vezes não quebra nem remove outro inscrito', () => {
    const bus = new EventBus();
    const b = vi.fn();
    const cancelarA = bus.subscribe(() => {});
    bus.subscribe(b);

    cancelarA();
    cancelarA();
    bus.publish(evento());

    expect(b).toHaveBeenCalledTimes(1);
    expect(bus.listenerCount).toBe(1);
  });

  test('a mesma função inscrita duas vezes conta como duas inscrições independentes', () => {
    const bus = new EventBus();
    const fn = vi.fn();
    const cancelar1 = bus.subscribe(fn);
    bus.subscribe(fn);
    expect(bus.listenerCount).toBe(2);

    cancelar1();
    bus.publish(evento());

    expect(fn).toHaveBeenCalledTimes(1);
    expect(bus.listenerCount).toBe(1);
  });
});
