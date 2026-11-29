import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
const start = source.indexOf('handleDataRef.current =');
const end = source.indexOf('\n    };', start) + '\n    };'.length;
assert(start >= 0 && end > start, 'the actual host message handler must be present');
const handlerSource = ts.transpileModule(source.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

/** React batches dispatch until commit. Two authenticated callbacks can
 * arrive before that commit; the app must commit admission before replying. */
function host(seats = basename(root).startsWith('350') ? 5 : 4, phase = 'LOBBY') {
  const empty = 'Waiting...';
  const stateRef = { current: { roomId: 'ROOM', gamePhase: phase, spectators: [], players: [
    { id: 0, name: 'Host', isHuman: true, peerId: 'host-key' },
    ...Array.from({ length: seats - 1 }, (_, index) => ({ id: index + 1, name: empty, isHuman: false })),
  ] } };
  const pending = [];
  const replies = [];
  const bindings = {
    stateRef, handleDataRef: { current: null }, lastSeenRef: { current: new Map() }, EMPTY_SLOT_NAME: empty,
    dispatch: action => pending.push(action),
    flushSync: operation => {
      operation();
      while (pending.length) {
        const action = pending.shift();
        if (action.type === 'UPDATE_PLAYERS') stateRef.current = { ...stateRef.current, players: action.payload };
        else if (action.type === 'ADD_SPECTATOR') stateRef.current = { ...stateRef.current,
          spectators: [...stateRef.current.spectators, action.payload] };
        else throw new Error(`Unexpected admission action: ${action.type}`);
      }
    },
    sendToPeer: (peer, message) => replies.push({ peer, ...message }),
    broadcastSnapshot() {}, broadcastState() {},
  };
  new Function(...Object.keys(bindings), handlerSource)(...Object.values(bindings));
  return {
    stateRef, replies,
    join(peer, name) {
      const payload = { type: 'PLAYER_JOINED', payload: { name } };
      return basename(root).startsWith('29')
        ? bindings.handleDataRef.current({ peerId: peer, payload })
        : bindings.handleDataRef.current({ ...payload, originatorPeerId: peer });
    },
  };
}

test('simultaneous authenticated joins keep distinct seats before React next renders', () => {
  const table = host();
  table.join('alice-key', 'Alice');
  table.join('bob-key', 'Bob');
  assert.deepEqual(table.replies.filter(reply => reply.type === 'JOIN_ACCEPTED').map(reply => reply.playerIndex), [1, 2]);
  assert.deepEqual(table.stateRef.current.players.filter(player => player.isHuman).map(player => player.name), ['Host', 'Alice', 'Bob']);
});

test('simultaneous joins cannot both occupy the last seat', () => {
  const table = host();
  const lastSeat = table.stateRef.current.players.length - 1;
  table.stateRef.current.players = table.stateRef.current.players.map(player => player.id > 0 && player.id < lastSeat
    ? { ...player, name: `Existing ${player.id}`, isHuman: true, peerId: `existing-${player.id}` } : player);
  table.join('alice-key', 'Alice');
  table.join('bob-key', 'Bob');
  assert.deepEqual(table.replies.map(reply => [reply.type, reply.reason ?? reply.playerIndex]),
    [['JOIN_ACCEPTED', lastSeat], ['JOIN_REJECTED', 'LOBBY_FULL']]);
  assert.equal(table.stateRef.current.players[lastSeat].peerId, 'alice-key');
});

test('simultaneous players cannot claim the same name', () => {
  const table = host();
  table.join('alice-key', 'Alice');
  table.join('other-key', 'Alice');
  assert.deepEqual(table.replies.map(reply => reply.type), ['JOIN_ACCEPTED', 'JOIN_REJECTED']);
  assert.equal(table.replies[1].reason, 'NAME_TAKEN');
});

test('simultaneous spectators cannot claim the same name', () => {
  const table = host(undefined, 'PLAYING');
  table.join('alice-key', 'Alice');
  table.join('other-key', 'Alice');
  assert.deepEqual(table.replies.map(reply => reply.type), ['JOIN_ACCEPTED', 'JOIN_REJECTED']);
  assert.equal(table.stateRef.current.spectators.length, 1);
  assert.equal(table.replies[1].reason, 'NAME_TAKEN');
});
