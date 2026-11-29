// The draw pile is the only thing in Flip 7 that anyone is not entitled to
// see, so it is the only thing the host redacts.

import { describe, expect, it } from 'vitest';
import { INITIAL_STATE, makeEmptyPlayer, gameReducer } from '../gameReducer';
import { GameState } from '../types';
import { createDeck, shuffle } from '../utils/deck';
import { isRedacted, redactForWire, roomTopic, isAuthorizedClientAction } from '../utils/net';
import { CHAT_MAX_LEN } from '../constants';

const table = (): GameState => ({
  ...INITIAL_STATE,
  gamePhase: 'PLAYING',
  players: [makeEmptyPlayer(0, 'A', true), makeEmptyPlayer(1, 'B', false)],
  deck: shuffle(createDeck()),
  discard: [],
});

describe('redacting for the wire', () => {
  it('keeps the pile size so the table still shows a count', () => {
    const s = table();
    expect(redactForWire(s).deck).toHaveLength(s.deck.length);
  });

  it('gives away nothing about what is coming', () => {
    const s = table();
    const wire = redactForWire(s);
    const realIds = new Set(s.deck.map(c => c.id));
    expect(wire.deck.some(c => realIds.has(c.id))).toBe(false);
    expect(isRedacted(wire)).toBe(true);
    expect(isRedacted(s)).toBe(false);
  });

  it('leaves everything face up exactly as it was', () => {
    const s = table();
    s.players[0] = { ...s.players[0], line: [{ kind: 'number', value: 9, id: 'n9-x' }], total: 40 };
    s.discard = [{ kind: 'action', action: 'freeze', id: 'a-freeze-0' }];
    const wire = redactForWire(s);
    expect(wire.players).toEqual(s.players);
    expect(wire.discard).toEqual(s.discard);
    expect(wire.currentTurn).toBe(s.currentTurn);
  });
});

describe('room topics', () => {
  it('are namespaced per game so two games cannot share a room code', () => {
    expect(roomTopic('ABCD')).toBe('flip7_game_ABCD');
  });
});

describe('sender permissions and canonical chat', () => {
  it('rejects missing or forged seats and host bookkeeping', () => {
    const s = { ...table(), players: table().players.map(p => ({ ...p, isHuman: true })) };
    expect(isAuthorizedClientAction(s, 0, { type: 'HIT', payload: { playerIndex: 0 } })).toBe(true);
    expect(isAuthorizedClientAction(s, 1, { type: 'HIT', payload: { playerIndex: 0 } })).toBe(false);
    expect(isAuthorizedClientAction(s, 1, { type: 'STAY', payload: { playerIndex: 1 } })).toBe(false);
    for (const action of [{ type: 'HIT' }, { type: 'HIT', payload: {} },
      { type: 'END_ROUND', payload: { playerIndex: 0 } }, { type: 'START_ROUND', payload: { playerIndex: 0 } }]) {
      expect(isAuthorizedClientAction(s, 0, action)).toBe(false);
    }
  });

  it('takes a chat name from the seat and trims and caps text on the reducer', () => {
    const s = table();
    const next = gameReducer(s, { type: 'SEND_CHAT', payload: {
      id: 'message', playerIndex: 0, name: 'Forged name', text: '  ' + 'x'.repeat(CHAT_MAX_LEN + 20) + '  ', ts: 1,
    } });
    expect(next.chatLog[0].name).toBe('A');
    expect(next.chatLog[0].text).toBe('x'.repeat(CHAT_MAX_LEN));
    expect(gameReducer(s, { type: 'SEND_CHAT', payload: {
      id: 'empty', playerIndex: 0, name: 'A', text: '   ', ts: 1,
    } })).toBe(s);
  });
});
