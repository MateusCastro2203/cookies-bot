// Event bus: the single point every canonical event goes through.
// Producers (the harness) call publish; consumers (SSE, tests, later the
// gateway) call subscribe. Producer and consumer never know each other.

import type { CanonicalEvent } from './events.ts';

export type Listener = (e: CanonicalEvent) => void;

/**
 * Every subscribe call creates a new object. The identity of a subscription is
 * that object, not the function: the same function can be subscribed twice and
 * each subscription is cancelled on its own. A Set<Listener> would merge them.
 */
type Subscription = { fn: Listener };

export class EventBus {
  private subscriptions: Subscription[] = [];

  /** Delivers the event to every subscriber, synchronously, in subscription order. */
  publish(e: CanonicalEvent): void {
    // Iterate over a copy: whoever unsubscribes or subscribes during delivery
    // changes `this.subscriptions`, not the list being walked. So nobody is
    // skipped, and a newcomer only receives the next event.
    for (const subscription of [...this.subscriptions]) {
      try {
        subscription.fn(e);
      } catch (error) {
        // A broken consumer must not take the turn down or silence the others.
        console.error('bus: listener threw while receiving', e.type, error);
      }
    }
  }

  /** Subscribes `fn` and returns the function that cancels this subscription. */
  subscribe(fn: Listener): () => void {
    const subscription: Subscription = { fn };
    this.subscriptions.push(subscription);
    return () => {
      // filter builds a new array instead of mutating the current one, and does
      // nothing if the subscription is already gone: unsubscribing twice is safe.
      this.subscriptions = this.subscriptions.filter((s) => s !== subscription);
    };
  }

  /** How many subscriptions are active right now. */
  get listenerCount(): number {
    return this.subscriptions.length;
  }
}
