import { describe, expect, test } from 'vitest';
import { TurnTokens, type TurnGrant } from '../../src/gateway/tokens.ts';

const grant = (turnId = 't1'): TurnGrant => ({
  threadId: 'dm-a',
  turnId,
  botId: 'a',
  rootTurnId: turnId,
  depth: 0,
  signal: new AbortController().signal,
});

describe('TurnTokens', () => {
  test('an issued token resolves to its grant', () => {
    const tokens = new TurnTokens();
    const g = grant();
    expect(tokens.resolve(tokens.issue(g))).toBe(g);
  });

  test('tokens are long, URL-safe and never repeat', () => {
    const tokens = new TurnTokens();
    const issued = Array.from({ length: 200 }, (_, i) => tokens.issue(grant(`t${i}`)));
    expect(new Set(issued).size).toBe(200);
    for (const token of issued) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test('a revoked token no longer resolves; revoking twice is harmless', () => {
    const tokens = new TurnTokens();
    const token = tokens.issue(grant());
    tokens.revoke(token);
    tokens.revoke(token);
    expect(tokens.resolve(token)).toBeNull();
  });

  test.each(['', 'made-up', 'constructor', '__proto__', 'toString'])('the made-up token %j does not resolve', (token) => {
    const tokens = new TurnTokens();
    tokens.issue(grant());
    expect(tokens.resolve(token)).toBeNull();
  });

  test('revoking one token leaves the others valid', () => {
    const tokens = new TurnTokens();
    const first = tokens.issue(grant('t1'));
    const second = tokens.issue(grant('t2'));
    tokens.revoke(first);
    expect(tokens.resolve(second)?.turnId).toBe('t2');
  });
});
