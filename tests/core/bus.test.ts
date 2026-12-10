import { describe, expect, test, vi } from 'vitest';
import { EventBus } from '../../src/core/bus.ts';
import { makeEvent } from '../../src/core/events.ts';

const delta = (text = 'hi') =>
  makeEvent('text.delta', { threadId: 'dm-a', turnId: 't1', botId: 'a' }, { text });

describe('EventBus', () => {
  test('delivers to every subscriber, in subscription order', () => {
    const bus = new EventBus();
    const order: string[] = [];
    bus.subscribe(() => order.push('a'));
    bus.subscribe(() => order.push('b'));

    bus.publish(delta());

    expect(order).toEqual(['a', 'b']);
  });

  test('each subscriber receives exactly the published event', () => {
    const bus = new EventBus();
    const received: unknown[] = [];
    bus.subscribe((e) => received.push(e));
    const first = delta('one');
    const second = delta('two');

    bus.publish(first);
    bus.publish(second);

    expect(received).toEqual([first, second]);
  });

  test('publishing with no subscribers does nothing and does not throw', () => {
    const bus = new EventBus();
    expect(() => bus.publish(delta())).not.toThrow();
    expect(bus.listenerCount).toBe(0);
  });

  test('unsubscribing stops delivery and lowers listenerCount', () => {
    const bus = new EventBus();
    const listener = vi.fn();
    const unsubscribe = bus.subscribe(listener);
    expect(bus.listenerCount).toBe(1);

    unsubscribe();
    bus.publish(delta());

    expect(listener).not.toHaveBeenCalled();
    expect(bus.listenerCount).toBe(0);
  });

  test('a subscriber that throws does not stop the others from receiving', () => {
    const bus = new EventBus();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const second = vi.fn();
    bus.subscribe(() => {
      throw new Error('broken listener');
    });
    bus.subscribe(second);

    expect(() => bus.publish(delta())).not.toThrow();
    expect(second).toHaveBeenCalledTimes(1);

    consoleError.mockRestore();
  });

  test('unsubscribing during delivery does not skip the next subscriber', () => {
    const bus = new EventBus();
    const second = vi.fn();
    const unsubscribeFirst = bus.subscribe(() => unsubscribeFirst());
    bus.subscribe(second);

    bus.publish(delta());

    expect(second).toHaveBeenCalledTimes(1);
    expect(bus.listenerCount).toBe(1);
  });

  test('subscribing during delivery only receives from the next event on', () => {
    const bus = new EventBus();
    const latecomer = vi.fn();
    let alreadySubscribed = false;
    bus.subscribe(() => {
      if (!alreadySubscribed) {
        alreadySubscribed = true;
        bus.subscribe(latecomer);
      }
    });

    bus.publish(delta('first'));
    expect(latecomer).not.toHaveBeenCalled();

    bus.publish(delta('second'));
    expect(latecomer).toHaveBeenCalledTimes(1);
  });

  test('unsubscribing twice neither breaks nor removes another subscriber', () => {
    const bus = new EventBus();
    const second = vi.fn();
    const unsubscribeFirst = bus.subscribe(() => {});
    bus.subscribe(second);

    unsubscribeFirst();
    unsubscribeFirst();
    bus.publish(delta());

    expect(second).toHaveBeenCalledTimes(1);
    expect(bus.listenerCount).toBe(1);
  });

  test('the same function subscribed twice counts as two independent subscriptions', () => {
    const bus = new EventBus();
    const listener = vi.fn();
    const unsubscribeFirst = bus.subscribe(listener);
    bus.subscribe(listener);
    expect(bus.listenerCount).toBe(2);

    unsubscribeFirst();
    bus.publish(delta());

    expect(listener).toHaveBeenCalledTimes(1);
    expect(bus.listenerCount).toBe(1);
  });
});
