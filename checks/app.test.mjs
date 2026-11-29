import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const built = await build({
  stdin: { contents: `export { default as App } from './App'; export * from './checks/appHarness.mjs';`, resolveDir: root, loader: 'ts' },
  plugins: [{ name: 'app-boundaries', setup(builder) {
    builder.onLoad({ filter: /\/App\.tsx$/ }, async args => ({ loader: 'tsx', contents: (await readFile(args.path, 'utf8'))
      .replace("import React, { useEffect, useReducer, useRef, useState } from 'react';", "import React, { useEffect, useReducer, useRef, useState } from './checks/appHarness.mjs';")
      .replace("import { flushSync } from 'react-dom';", "import { flushSync } from './checks/appHarness.mjs';")
      .replace("import mqtt from 'mqtt';", "import { mqtt } from './checks/appHarness.mjs';"),
    }));
  } }],
  bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'error',
});
const compiled = { exports: {} };
new Function('require', 'module', 'exports', built.outputFiles[0].text)(
  createRequire(import.meta.url), compiled, compiled.exports,
);
const { App, install, cleanup, createHarness, withHarness, broker, until, clock } = compiled.exports;
const num = (value, tag = '') => ({ kind: 'number', value, id: `n-${value}-${tag}` });
const act = (action, tag = '') => ({ kind: 'action', action, id: `a-${action}-${tag}` });
const harness = name => createHarness(name, [['flip7_playerName', name]]);

test('actual App keeps queued aims, nested draws, restored identities and results synchronized', async () => {
  install(App);
  try {
    let host = harness('Host');
    await withHarness(host, () => host.props().onHostRoom());
    await until(() => !!host.state().roomId, 'host lobby');
    const roomId = host.state().roomId;
    const invitation = host.props().roomInvite;
    assert(invitation.startsWith(roomId + '.'));
    const players = [host];
    for (let seat = 1; seat < 4; seat++) {
      const player = harness(`Player ${seat}`);
      withHarness(player, () => player.props().setJoinId(invitation));
      await until(() => player.props().joinId === invitation, 'invitation input');
      if (seat === 1) broker.dropNext = packet => packet.kind === 'hello';
      await withHarness(player, () => player.props().onJoinRoom());
      if (seat === 1) await clock.advance(31_000);
      await until(() => player.state().players.some(p => p.name === `Player ${seat}`), 'authenticated join');
      players.push(player);
    }
    withHarness(host, () => host.props().onStartRound());
    await until(() => players.every(p => p.state().gamePhase === 'PLAYING'), 'initial public snapshots');
    assert(players[1].state().deck.every(c => c.value === -1));
    assert(host.state().deck.some(c => c.value >= 0));
    const observer = harness('Observer');
    withHarness(observer, () => observer.props().setJoinId(invitation));
    await until(() => observer.props().joinId === invitation, 'observer invitation');
    await withHarness(observer, () => observer.props().onJoinRoom());
    await until(() => observer.state().gamePhase === 'PLAYING', 'observer state');
    assert(observer.state().deck.every(c => c.value === -1));

    const prepare = async (deck, extra = {}) => {
      withHarness(host, () => host.context().dispatch({ type: 'SET_GAME_STATE', payload: {
        ...host.state(), gamePhase: 'PLAYING', currentTurn: 0, pendingAction: null, flipThree: null, flipped7By: -1,
        deck, discard: [], players: host.state().players.map(p => ({ ...p, line: [], status: 'active',
          hasSecondChance: false, frozen: false, total: 0, lastRoundScore: 0 })), ...extra,
      } }));
      await until(() => players.slice(1).every(p => p.state().deck.length === deck.length), 'stacked draw count');
    };

    await prepare([act('flipThree', 'outer'), num(4), act('freeze', 'queued'), act('secondChance', 'queued'), num(9)]);
    withHarness(host, () => host.context().executeHit());
    await until(() => host.state().pendingAction?.action === 'flipThree', 'outer aim');
    withHarness(host, () => host.context().executeAim(1));
    await clock.advance(2400);
    await until(() => players[1].state().pendingAction?.action === 'freeze', 'queued freeze aim');
    const pendingId = host.state().pendingAction.cardId;
    await clock.advance(1000);
    assert.equal(host.state().pendingAction.cardId, pendingId);
    assert.equal(players[1].state().pendingAction.cardId, pendingId);

    // Host reload preserves the pending aim and zero-draw continuation.
    const savedHost = JSON.parse(host.storage.get('flip7_session_v2'));
    const oldHost = host;
    oldHost.unmount();
    host = createHarness('Host', oldHost.storage);
    await withHarness(host, () => host.props().onHostRoom(savedHost));
    await until(() => host.state().pendingAction?.cardId === pendingId, 'host restored queued aim');
    assert.equal(host.context().roomInvite, invitation);
    players[0] = host;
    const oldViews = players.map(p => p.state());
    await clock.advance(31_000);
    await until(() => players.slice(1).every((p, index) => p.state() !== oldViews[index + 1]), 'automatic host-epoch recovery');

    // A player reload preserves its fingerprint and ability to resolve aim.
    const oldPlayer = players[1];
    const savedPlayer = JSON.parse(oldPlayer.storage.get('flip7_session_v2'));
    oldPlayer.unmount();
    const restoredPlayer = createHarness('Player 1', oldPlayer.storage);
    await withHarness(restoredPlayer, () => restoredPlayer.props().onJoinRoom(savedPlayer));
    await until(() => restoredPlayer.state().pendingAction?.cardId === pendingId, 'player restored pending aim');
    assert.equal(restoredPlayer.state().players[1].peerId, host.state().players[1].peerId);
    players[1] = restoredPlayer;
    withHarness(restoredPlayer, () => restoredPlayer.context().executeAim(2));
    await until(() => host.state().players[2].frozen, 'authenticated queued aim');
    await clock.advance(1200);
    await until(() => players.every(p => !p.state().flipThree), 'queued Second Chance completion');
    assert.equal(host.state().players[1].hasSecondChance, true);
    assert.equal(host.state().currentTurn, 1);

    await prepare([act('flipThree', 'a'), act('flipThree', 'b'), act('freeze', 'x'), num(7), num(8), num(9), num(10)], {
      players: host.state().players.map((p, i) => ({ ...p, line: i === 0 ? [num(3)] : [],
        status: i === 0 ? 'active' : 'stayed', hasSecondChance: false, frozen: false, total: 0, lastRoundScore: 0 })),
    });
    withHarness(host, () => host.context().executeHit());
    await clock.advance(5400);
    await until(() => players.every(p => p.state().gamePhase === 'ROUND_OVER'), 'nested run banked once');
    assert.equal(host.state().players[0].total, 37);
    assert(host.state().discard.some(c => c.id === 'a-freeze-x'));
    for (const player of players.slice(1)) assert.deepEqual(player.state().players.map(p => p.total), [37, 0, 0, 0]);

    await prepare([num(6), num(12)], {
      players: host.state().players.map((p, i) => ({ ...p, line: i === 2 ? [0, 1, 2, 3, 4, 5].map(value => num(value)) : [],
        status: 'active', hasSecondChance: false, frozen: false, total: 0, lastRoundScore: 0 })),
      flipThree: { target: 2, drawnBy: 1, remaining: 3, deferred: [act('freeze', 'inner')],
        resume: { target: 1, drawnBy: 0, remaining: 0, deferred: [act('secondChance', 'outer')] } },
    });
    await clock.advance(600);
    await until(() => players.every(p => p.state().gamePhase === 'ROUND_OVER'), 'immediate Flip7 result');
    assert.equal(host.state().players[2].total, 36);
    assert.equal(host.state().deck.length, 1);
    assert.deepEqual(host.state().discard.map(c => c.id), ['a-freeze-inner', 'a-secondChance-outer']);
    await until(() => observer.state().gamePhase === 'ROUND_OVER', 'spectator round result');
    assert(broker.packets.length > 0);
    assert(broker.packets.every(({ payload }) => payload.type === 'SECURE_MESSAGE'));
    assert(broker.packets.every(({ topic }) => topic === `flip7_game_${roomId}`));
  } finally { cleanup(); }
});
