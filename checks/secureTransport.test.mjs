import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const built = await build({
  entryPoints: [fileURLToPath(new URL('../utils/secureTransport.ts', import.meta.url))],
  bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'error',
});
const compiled = { exports: {} };
new Function('require', 'module', 'exports', built.outputFiles[0].text)(
  createRequire(import.meta.url), compiled, compiled.exports,
);
const { createIdentity, serializeIdentity, restoreIdentity, fingerprint,
  makeInvite, parseInvite, createHostTransport, createClientTransport } = compiled.exports;

async function handshake(host, client) {
  const hello = await client.hello();
  const accepted = await host.receive(hello);
  assert(accepted.reply);
  assert(!accepted.message, 'handshake alone cannot join a seat or dispatch an action');
  const welcome = await client.receive(accepted.reply);
  assert.equal(welcome.ready, true);
  assert.equal(client.ready, true);
  return { hello, welcome: accepted.reply };
}

async function room() {
  const hostIdentity = await createIdentity();
  const playerIdentity = await createIdentity();
  const host = createHostTransport(hostIdentity, 'ABCD');
  const client = createClientTransport(playerIdentity, 'ABCD', hostIdentity.publicKey);
  const exchange = await handshake(host, client);
  return { hostIdentity, playerIdentity, host, client, ...exchange };
}

test('identity export/restore retains the private identity and key fingerprint', async () => {
  const identity = await createIdentity();
  assert.equal(identity.peerId, await fingerprint(identity.publicKey));
  const saved = await serializeIdentity(identity);
  const restored = await restoreIdentity(JSON.parse(JSON.stringify(saved)));
  assert.equal(restored.peerId, identity.peerId);
  assert.equal(restored.publicKey, identity.publicKey);
  const other = await createIdentity();
  await assert.rejects(restoreIdentity({ ...saved, publicKey: other.publicKey }));
});

test('invitations pin the exact host key, preserve key case and reject bare room codes', async () => {
  const identity = await createIdentity();
  const invitation = makeInvite('ABCD', identity.publicKey);
  assert.deepEqual(parseInvite(invitation), { roomId: 'ABCD', hostPublicKey: identity.publicKey });
  assert.deepEqual(parseInvite(`https://example.test/#${invitation}`), parseInvite(invitation));
  assert.deepEqual(parseInvite(`abcd.${identity.publicKey}`), parseInvite(invitation));
  for (const input of ['ABCD', 'ABCD.bad-key', invitation + '.extra', 'ABC.' + identity.publicKey]) {
    assert.equal(parseInvite(input), null);
  }
});

test('pairwise encryption hides payloads, authenticates sender and rejects other recipients', async () => {
  const { host, client, playerIdentity, hostIdentity } = await room();
  const payload = { type: 'SYNC_STATE', hands: ['private-hand-ace-identity'], teams: [0, 2] };
  const wire = await host.seal(playerIdentity.peerId, payload);
  assert(!JSON.stringify(wire).includes('private-hand-ace-identity'));
  assert(!JSON.stringify(wire).includes('SYNC_STATE'));
  const other = createClientTransport(await createIdentity(), 'ABCD', hostIdentity.publicKey);
  await handshake(host, other);
  assert.deepEqual(await other.receive(wire), {});
  const received = await client.receive(wire);
  assert.deepEqual(received.message, { peerId: 'host', payload });
  const action = await client.seal({ type: 'CLIENT_ACTION', originatorPeerId: 'some-other-seat', payload: { type: 'PASS_BID' } });
  const verified = await host.receive(action);
  assert.equal(verified.message.peerId, playerIdentity.peerId);
  assert.equal(verified.message.payload.originatorPeerId, 'some-other-seat');
});

test('modified ciphertext, identities, recipient, room, epochs and counters fail authentication', async () => {
  const { host, client, playerIdentity } = await room();
  const wire = await client.seal({ type: 'PLAY_CARD', cardId: 'S-3' });
  for (const alteration of [
    { ciphertext: (wire.ciphertext[0] === 'A' ? 'B' : 'A') + wire.ciphertext.slice(1) },
    { from: 'another-peer' }, { to: playerIdentity.peerId }, { roomId: 'WXYZ' },
    { senderSession: 'A'.repeat(22) }, { recipientSession: 'B'.repeat(22) },
    { sequence: wire.sequence + 1 }, { kind: 'hello' },
  ]) assert.deepEqual(await host.receive({ ...wire, ...alteration }), {});
  assert.equal((await host.receive(wire)).message.peerId, playerIdentity.peerId);
  assert.deepEqual(await host.receive(wire), {}, 'valid action cannot be replayed');
  const snapshot = await host.seal(playerIdentity.peerId, { type: 'SYNC_STATE' });
  assert((await client.receive(snapshot)).message);
  assert.deepEqual(await client.receive(snapshot), {});
});

test('a fake host cannot replace the pinned host even on the same room topic', async () => {
  const hostIdentity = await createIdentity();
  const fakeIdentity = await createIdentity();
  const playerIdentity = await createIdentity();
  const client = createClientTransport(playerIdentity, 'ABCD', hostIdentity.publicKey);
  const fakeHost = createHostTransport(fakeIdentity, 'ABCD');
  const hello = await client.hello();
  assert.deepEqual(await fakeHost.receive(hello), {}, 'fake host cannot decrypt the handshake');
  const attackerClient = createClientTransport(playerIdentity, 'ABCD', fakeIdentity.publicKey);
  const { welcome } = await handshake(fakeHost, attackerClient);
  assert.deepEqual(await client.receive(welcome), {});
  assert.equal(client.ready, false);
});

test('client reconnect retains seat identity while old actions and old hello sessions stay rejected', async () => {
  const { host, client, playerIdentity, hostIdentity, hello } = await room();
  const oldAction = await client.seal({ type: 'PASS_BID' });
  assert((await host.receive(oldAction)).message);
  const restored = await restoreIdentity(await serializeIdentity(playerIdentity));
  const reconnect = createClientTransport(restored, 'ABCD', hostIdentity.publicKey);
  await handshake(host, reconnect);
  assert.deepEqual(await host.receive(oldAction), {});
  assert.deepEqual(await host.receive(hello), {}, 'old hello must not reset counters or the active session');
  const fresh = await reconnect.seal({ type: 'PLACE_BID', amount: 220 });
  assert.equal((await host.receive(fresh)).message.peerId, playerIdentity.peerId);
});

test('host restore keeps its pinned key while old action and snapshot epochs are rejected', async () => {
  const { host, client, hostIdentity, playerIdentity } = await room();
  const oldAction = await client.seal({ type: 'PLAY_CARD', cardId: 'S-3' });
  const oldSnapshot = await host.seal(playerIdentity.peerId, { type: 'SYNC_STATE' });
  const restoredHost = createHostTransport(await restoreIdentity(await serializeIdentity(hostIdentity)), 'ABCD');
  const reconnect = createClientTransport(playerIdentity, 'ABCD', hostIdentity.publicKey);
  await handshake(restoredHost, reconnect);
  assert.deepEqual(await restoredHost.receive(oldAction), {});
  assert.deepEqual(await reconnect.receive(oldSnapshot), {});
  assert((await restoredHost.receive(await reconnect.seal({ type: 'PLAYER_JOINED' }))).message);
});

test('plaintext legacy traffic and unauthenticated actions are never accepted', async () => {
  const { host, client } = await room();
  for (const value of [null, {}, { type: 'SYNC_STATE', payload: { deck: ['S-3'] } },
    { type: 'CLIENT_ACTION', originatorPeerId: 'claimed-seat', payload: { type: 'PASS_BID' } }]) {
    assert.deepEqual(await host.receive(value), {});
    assert.deepEqual(await client.receive(value), {});
  }
  const identity = await createIdentity();
  const pending = createClientTransport(await createIdentity(), 'ABCD', identity.publicKey);
  await assert.rejects(pending.seal({ type: 'PLACE_BID', amount: 350 }));
});

test('queued crypto operations preserve packet order and support large state snapshots', async () => {
  const { host, client, playerIdentity } = await room();
  const packets = await Promise.all([
    host.seal(playerIdentity.peerId, { text: 'x'.repeat(200_000), index: 1 }),
    host.seal(playerIdentity.peerId, { index: 2 }),
  ]);
  assert(packets[0].sequence < packets[1].sequence);
  const results = await Promise.all(packets.map(packet => client.receive(packet)));
  assert.equal(results[0].message.payload.text.length, 200_000);
  assert.equal(results[1].message.payload.index, 2);
});
