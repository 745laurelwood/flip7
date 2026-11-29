import React, { useEffect, useReducer, useRef, useState } from 'react';
import mqtt from 'mqtt';
import { flushSync } from 'react-dom';
import { GameLog, ChatRoom } from '@laurelwood/card-class';
import { Action, gameReducer, INITIAL_STATE, makeEmptyPlayer } from './gameReducer';
import { GameProvider, GameContextValue } from './GameContext';
import { FeltContent } from './components/FeltContent';
import { RoundSummary } from './components/RoundSummary';
import { MomentBanner, isShownMoment } from './components/MomentBanner';
import { Lobby } from './views/Lobby';
import { MOMENT_CUES, sounds } from './utils/sound';
import { chooseTarget, shouldHit } from './utils/ai';
import { MQTT_BROKER, redactForWire, roomTopic, isAuthorizedClientAction } from './utils/net';
import { clearSession, loadSession, saveSession, SavedSession } from './utils/session';
import { ChatMessage, GameState, Player, Spectator, TableMoment } from './types';
import {
  AI_AIM_DELAY_MS, AI_TURN_DELAY_MS, CHAT_MAX_LEN, EMPTY_SLOT_NAME,
  FLIP_THREE_STEP_MS, MOMENT_SHOW_MS, ROUND_END_DELAY_MS, Z_HUD,
} from './constants';
import { DEFAULT_PLAYERS } from './rules';
import { createIdentity, restoreIdentity, serializeIdentity, createHostTransport, createClientTransport,
  makeInvite, parseInvite, HostTransport, ClientTransport, SerializedIdentity, WirePacket } from './utils/secureTransport';

export default function App() {
  const [state, dispatch] = useReducer(gameReducer, INITIAL_STATE);

  const [playerName, setPlayerName] = useState(() => localStorage.getItem('flip7_playerName') || '');
  const [seats, setSeats] = useState(DEFAULT_PLAYERS);

  // Networking
  const [isMultiplayer, setIsMultiplayer] = useState(false);
  const [isHost, setIsHost] = useState(false);
  const [peerId, setPeerId] = useState('');
  const [joinId, setJoinId] = useState(() => location.hash.slice(1));
  const [roomInvite, setRoomInvite] = useState('');
  const [myIndex, setMyIndex] = useState(0);
  const [isSpectator, setIsSpectator] = useState(false);
  const [isDisconnected, setIsDisconnected] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [savedSession, setSavedSession] = useState<SavedSession | null>(() => loadSession());
  const [chatUnread, setChatUnread] = useState(0);

  const stateRef = useRef(state);
  const mqttClientRef = useRef<mqtt.MqttClient | null>(null);
  const handleDataRef = useRef<(data: any) => void>(() => {});
  const hostInitializedRef = useRef(false);
  const secureHostRef = useRef<HostTransport | null>(null);
  const secureClientRef = useRef<ClientTransport | null>(null);
  const identityRef = useRef<SerializedIdentity | null>(null);
  const hostPublicKeyRef = useRef('');
  const lastSeenRef = useRef(new Map<string, number>());
  const lastHostSeenRef = useRef(Date.now());
  const logEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => { stateRef.current = state; }, [state]);
  useEffect(() => { localStorage.setItem('flip7_playerName', playerName); }, [playerName]);

  // Only the host runs the game: it owns the draw pile, the bots and the
  // timers. A client sends what its player did and renders what comes back.
  const isDriver = !isMultiplayer || isHost;

  const publishWire = (packet: WirePacket) => {
    mqttClientRef.current?.publish(roomTopic(packet.roomId), JSON.stringify(packet));
  };

  const sendToPeer = async (recipient: string, payload: any) => {
    const host = secureHostRef.current;
    if (!host) return;
    try { publishWire(await host.seal(recipient, payload)); }
    catch { /* A restored peer resumes after a fresh authenticated HELLO. */ }
  };

  const sendToHost = async (payload: any) => {
    const client = secureClientRef.current;
    if (!client?.ready) return;
    try { publishWire(await client.seal(payload)); }
    catch (e) { console.error('Encrypted send error:', e); }
  };

  const broadcastSnapshot = async (snapshot: GameState = stateRef.current) => {
    const payload = { type: 'SYNC_STATE', payload: redactForWire(snapshot) };
    for (const p of snapshot.players) {
      if (p.id !== 0 && p.isHuman && p.peerId) await sendToPeer(p.peerId, payload);
    }
    for (const spectator of snapshot.spectators) await sendToPeer(spectator.peerId, payload);
  };

  /** Host applies locally; clients send only authenticated requests. */
  const handleDispatch = (action: Action) => {
    if (isMultiplayer && !isHost) {
      if (!isSpectator) void sendToHost({ type: 'CLIENT_ACTION', payload: action });
      return;
    }
    dispatch(action);
  };

  useEffect(() => {
    if (!isHost || !isMultiplayer || !mqttClientRef.current || !state.roomId) return;
    void broadcastSnapshot(state);
  }, [state, isHost, isMultiplayer]);

  // Reconnect and every periodic/wake rebroadcast use encryption too.
  useEffect(() => {
    if (!isHost || !isMultiplayer || !state.roomId || state.gamePhase === 'LOBBY') return;
    const interval = setInterval(() => {
      const client = mqttClientRef.current;
      if (client && !client.connected) { client.reconnect(); return; }
      void broadcastSnapshot();
    }, 4000);
    return () => clearInterval(interval);
  }, [isHost, isMultiplayer, state.roomId, state.gamePhase]);

  useEffect(() => {
    if (!isMultiplayer) return;
    const wake = () => {
      if (document.visibilityState !== 'visible') return;
      const client = mqttClientRef.current;
      if (!client) return;
      if (!client.connected) { client.reconnect(); return; }
      if (secureHostRef.current) void broadcastSnapshot();
      else void secureClientRef.current?.hello().then(publishWire).catch(console.error);
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('pageshow', wake);
    return () => {
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('pageshow', wake);
    };
  }, [isMultiplayer]);

  // Public MQTT last-will messages cannot authenticate a disconnected seat.
  useEffect(() => {
    if (!isMultiplayer || (!state.roomId && !secureClientRef.current)) return;
    const interval = setInterval(() => {
      const client = secureClientRef.current;
      if (client) {
        if (Date.now() - lastHostSeenRef.current > 20_000) void client.hello().then(publishWire).catch(console.error);
        else if (client.ready) void sendToHost({ type: 'HEARTBEAT' });
      }
      if (secureHostRef.current) {
        for (const p of stateRef.current.players) {
          const seen = p.peerId ? lastSeenRef.current.get(p.peerId) : undefined;
          if (p.id !== 0 && p.isHuman && p.isOnline && p.peerId && seen && Date.now() - seen > 60_000) {
            dispatch({ type: 'SET_PLAYER_OFFLINE', payload: { peerId: p.peerId } });
          }
        }
      }
    }, 10_000);
    return () => clearInterval(interval);
  }, [isMultiplayer, state.roomId]);

  // ── Host: everything arriving from clients ──
  useEffect(() => {
    handleDataRef.current = (data: any) => {
      const s = stateRef.current;
      // Commit a seat or action before accepting another authenticated message.
      const commit = (action: Action) => flushSync(() => dispatch(action));
      const room = s.roomId;
      if (!room) return;
      const publish = (msg: any) => { void sendToPeer(msg.peerId, msg); };
      const rebroadcast = (players: Player[], spectators: Spectator[]) => {
        void broadcastSnapshot({ ...s, players, spectators });
      };

      if (data.type === 'PLAYER_JOINED') {
        const name = data.payload?.name;
        const joiner = data.originatorPeerId;
        if (typeof name !== 'string' || !name.trim() || name.length > 30 || !joiner) return;
        const specs = s.spectators ?? [];

        // Same identity coming back, at any phase and under any name.
        const returning = s.players.findIndex(p => p.peerId === joiner && p.isHuman);
        if (returning !== -1) {
          const np = [...s.players];
          np[returning] = { ...np[returning], isOnline: true };
          commit({ type: 'UPDATE_PLAYERS', payload: np });
          publish({ type: 'JOIN_ACCEPTED', peerId: joiner, role: 'player', playerIndex: returning });
          rebroadcast(np, specs);
          return;
        }
        if (specs.some(sp => sp.peerId === joiner)) {
          publish({ type: 'JOIN_ACCEPTED', peerId: joiner, role: 'spectator' });
          rebroadcast(s.players, specs);
          return;
        }

        const nameTaken =
          s.players.some(p => p.isHuman && p.name === name)
          || specs.some(sp => sp.name === name);
        if (nameTaken) {
          publish({ type: 'JOIN_REJECTED', peerId: joiner, reason: 'NAME_TAKEN' });
          return;
        }

        if (s.gamePhase === 'LOBBY') {
          const slot = s.players.findIndex((p, i) => i !== 0 && p.name === EMPTY_SLOT_NAME);
          if (slot !== -1) {
            const np = [...s.players];
            np[slot] = { ...np[slot], name, isHuman: true, peerId: joiner, isOnline: true };
            commit({ type: 'UPDATE_PLAYERS', payload: np });
            publish({ type: 'JOIN_ACCEPTED', peerId: joiner, role: 'player', playerIndex: slot });
            rebroadcast(np, specs);
            return;
          }
          publish({ type: 'JOIN_REJECTED', peerId: joiner, reason: 'LOBBY_FULL' });
          return;
        }

        // Turning up mid-game: watch until the next match.
        const spec: Spectator = { name, peerId: joiner };
        commit({ type: 'ADD_SPECTATOR', payload: spec });
        publish({ type: 'JOIN_ACCEPTED', peerId: joiner, role: 'spectator' });
        rebroadcast(s.players, [...specs, spec]);
        return;
      }

      if (data.type === 'CLIENT_ACTION') {
        const { payload: action, originatorPeerId } = data;
        if (!originatorPeerId || !action || typeof action.type !== 'string') return;
        const sender = s.players.find(p => p.peerId === originatorPeerId && p.isHuman);
        if (!sender) return;
        if (!isAuthorizedClientAction(s, sender.id, action)) return;
        commit(action);
        return;
      }

      if (data.type === 'PLAYER_OFFLINE') {
        const gone = data.originatorPeerId;
        const specs = s.spectators ?? [];
        if (specs.some(sp => sp.peerId === gone)) {
          commit({ type: 'REMOVE_SPECTATOR', payload: { peerId: gone } });
          rebroadcast(s.players, specs.filter(sp => sp.peerId !== gone));
          return;
        }
        commit({ type: 'SET_PLAYER_OFFLINE', payload: { peerId: gone } });
        return;
      }

      if (data.type === 'PLAYER_LEAVE') {
        const gone = data.originatorPeerId;
        const specs = s.spectators ?? [];
        if (specs.some(sp => sp.peerId === gone)) {
          commit({ type: 'REMOVE_SPECTATOR', payload: { peerId: gone } });
          rebroadcast(s.players, specs.filter(sp => sp.peerId !== gone));
          return;
        }
        // Leaving mid-game is treated as a drop, so the seat and its line stay
        // put and the player can come back to them.
        if (s.gamePhase !== 'LOBBY') return;
        const idx = s.players.findIndex(p => p.peerId === gone);
        if (idx <= 0) return;
        const np = [...s.players];
        np[idx] = makeEmptyPlayer(idx, EMPTY_SLOT_NAME, false);
        commit({ type: 'UPDATE_PLAYERS', payload: np });
        rebroadcast(np, specs);
      }
    };
  }, []);

  // ── Sessions ──
  useEffect(() => {
    if (!isMultiplayer || !state.roomId || !identityRef.current) return;
    if (state.gamePhase === 'GAME_OVER') { clearSession(); return; }
    if (isHost) {
      saveSession({ role: 'host', roomId: state.roomId, playerName, state,
        identity: identityRef.current, hostPublicKey: hostPublicKeyRef.current });
    } else if (peerId) {
      saveSession({ role: 'client', roomId: state.roomId, playerName, myPeerId: peerId,
        identity: identityRef.current, hostPublicKey: hostPublicKeyRef.current });
    }
  }, [state, isMultiplayer, isHost, peerId, playerName]);

  const hostRoom = async (resume?: Extract<SavedSession, { role: 'host' }>) => {
    try {
      const identity = resume ? await restoreIdentity(resume.identity) : await createIdentity();
      const roomId = resume?.roomId ?? Array.from(crypto.getRandomValues(new Uint8Array(4)), x => (x % 36).toString(36)).join('').toUpperCase();
      identityRef.current = await serializeIdentity(identity);
      hostPublicKeyRef.current = identity.publicKey;
      secureHostRef.current = createHostTransport(identity, roomId);
      secureClientRef.current = null;
      setRoomInvite(makeInvite(roomId, identity.publicKey));
      setIsMultiplayer(true);
      setIsHost(true);
      setMyIndex(0);
      setIsDisconnected(false);
      setJoinError(null);
      setPeerId(roomId);
      if (!resume) clearSession();
      hostInitializedRef.current = false;
      lastSeenRef.current.clear();
      for (const p of resume?.state.players ?? []) if (p.peerId && p.id !== 0) lastSeenRef.current.set(p.peerId, Date.now());

      const client = mqtt.connect(MQTT_BROKER, { keepalive: 15, reschedulePings: true });
      mqttClientRef.current = client;
      client.on('connect', () => {
        setIsDisconnected(false);
        client.subscribe(roomTopic(roomId), err => {
          if (err) { console.error('Host subscribe error:', err); return; }
          if (!hostInitializedRef.current) {
            hostInitializedRef.current = true;
            flushSync(() => {
              if (resume) dispatch({ type: 'SET_GAME_STATE', payload: resume.state });
              else {
                dispatch({ type: 'INIT_LOBBY', payload: { isHost: true, roomId, hostName: playerName || 'You (Host)', seats } });
                dispatch({ type: 'UPDATE_PLAYERS', payload: Array.from({ length: seats }, (_, i) => i === 0
                  ? makeEmptyPlayer(0, playerName || 'You (Host)', true, roomId)
                  : makeEmptyPlayer(i, EMPTY_SLOT_NAME, false)) });
              }
            });
          } else void broadcastSnapshot();
        });
      });
      client.on('message', (_topic, message) => {
        void (async () => {
          try {
            const result = await secureHostRef.current?.receive(JSON.parse(message.toString()));
            if (result?.reply) publishWire(result.reply);
            if (!result?.message) return;
            const data = result.message.payload;
            if (!data || typeof data !== 'object') return;
            lastSeenRef.current.set(result.message.peerId, Date.now());
            const disconnected = stateRef.current.players.find(p => p.peerId === result.message.peerId && !p.isOnline);
            if (disconnected) dispatch({ type: 'UPDATE_PLAYERS', payload: stateRef.current.players.map(p =>
              p.peerId === result.message!.peerId ? { ...p, isOnline: true } : p) });
            if (data.type === 'HEARTBEAT') { await sendToPeer(result.message.peerId, { type: 'HEARTBEAT_ACK' }); return; }
            handleDataRef.current({ ...data, originatorPeerId: result.message.peerId });
          } catch (e) { console.error('Host message error:', e); }
        })();
      });
      client.on('close', () => setIsDisconnected(true));
    } catch (e) {
      setJoinError('Unable to create or restore this encrypted room.');
      console.error('Host identity error:', e);
    }
  };

  const joinRoom = async (resume?: Extract<SavedSession, { role: 'client' }>) => {
    const invitation = resume ? { roomId: resume.roomId, hostPublicKey: resume.hostPublicKey } : parseInvite(joinId);
    if (!invitation) { setJoinError('Paste the complete invitation shared by the host.'); return; }
    try {
      const { roomId, hostPublicKey } = invitation;
      const identity = resume ? await restoreIdentity(resume.identity) : await createIdentity();
      identityRef.current = await serializeIdentity(identity);
      hostPublicKeyRef.current = hostPublicKey;
      secureClientRef.current = createClientTransport(identity, roomId, hostPublicKey);
      lastHostSeenRef.current = Date.now();
      secureHostRef.current = null;
      setRoomInvite(makeInvite(roomId, hostPublicKey));
      setIsMultiplayer(true);
      setIsHost(false);
      setIsSpectator(false);
      setIsDisconnected(false);
      setJoinError(null);
      const myPeerId = identity.peerId;
      setPeerId(myPeerId);
      const displayName = (resume?.playerName ?? playerName) || `Player ${myPeerId.slice(0, 4)}`;
      const client = mqtt.connect(MQTT_BROKER);
      mqttClientRef.current = client;
      let confirmedRole: 'player' | 'spectator' | null = null;
      client.on('connect', () => {
        setIsDisconnected(false);
        client.subscribe(roomTopic(roomId), err => {
          if (err) { console.error('Client subscribe error:', err); return; }
          void secureClientRef.current?.hello().then(publishWire).catch(e => {
            setJoinError('Unable to authenticate this invitation.');
            secureClientRef.current = null;
            mqttClientRef.current = null;
            setIsMultiplayer(false);
            client.end(true);
            console.error('Handshake error:', e);
          });
        });
      });
      client.on('message', (_topic, message) => {
        void (async () => {
          try {
            const result = await secureClientRef.current?.receive(JSON.parse(message.toString()));
            if (result?.ready || result?.message) lastHostSeenRef.current = Date.now();
            if (result?.ready) await sendToHost({ type: 'PLAYER_JOINED', payload: { name: displayName } });
            if (!result?.message) return;
            const data = result.message.payload;
            if (!data || typeof data !== 'object') return;
            if (data.type === 'JOIN_REJECTED') {
              setJoinError(data.reason === 'NAME_TAKEN' ? 'Someone in that room is already using that name.' : 'That room is full.');
              clearSession();
              mqttClientRef.current = null;
              secureClientRef.current = null;
              setIsMultiplayer(false);
              setIsHost(false);
              client.end(true);
              return;
            }
            if (data.type === 'JOIN_ACCEPTED') {
              confirmedRole = data.role;
              setIsSpectator(data.role === 'spectator');
              if (typeof data.playerIndex === 'number') setMyIndex(data.playerIndex);
              return;
            }
            if (!confirmedRole) return;
            if (data.type === 'SYNC_STATE') {
              const next = data.payload as GameState;
              if (confirmedRole === 'player') {
                const me = next.players.find(p => p.peerId === myPeerId);
                if (!me) return;
                setMyIndex(me.id);
              }
              dispatch({ type: 'SET_GAME_STATE', payload: next });
            }
          } catch (e) { console.error('Client message error:', e); }
        })();
      });
      client.on('close', () => setIsDisconnected(true));
    } catch (e) {
      setJoinError('Unable to join or restore this encrypted room.');
      console.error('Client identity error:', e);
    }
  };

  const leaveRoom = () => {
    const finish = () => { clearSession(); window.location.reload(); };
    if (isMultiplayer && !isHost && secureClientRef.current?.ready) {
      void sendToHost({ type: 'PLAYER_LEAVE' }).finally(() => setTimeout(finish, 100));
      return;
    }
    finish();
  };

  // ── What just happened ──
  // One place decides what the table sounds, because a card landing and the
  // moment it caused arrive in the same commit and only one of them should be
  // heard. Watches the sequence number rather than the object: a client is
  // sent the whole state every few seconds, and each of those is a fresh
  // object that would otherwise read as another moment. Lives here rather
  // than in the table so a round ending right after one does not cut it short.
  const [moment, setMoment] = useState<TableMoment | null>(null);
  const seenRef = useRef<{ seq: number; card: string | null } | null>(null);

  useEffect(() => {
    // Back in the lobby there is nothing to watch, and the next match starts
    // its count again, so the anchor is dropped here rather than carried over.
    if (state.gamePhase === 'LOBBY') {
      seenRef.current = null;
      setMoment(null);
      return;
    }

    const seq = state.lastMoment?.seq ?? 0;
    const card = state.lastCardId;
    const seen = seenRef.current;
    seenRef.current = { seq, card };

    // The first state this client sees in play is history, not news: joining
    // a room mid-match, or resuming one, arrives with both already set.
    if (!seen) return;

    if (seq !== seen.seq) {
      const latest = state.lastMoment;
      if (!latest) return;
      MOMENT_CUES[latest.kind]();
      if (!isShownMoment(latest)) return;
      setMoment(latest);
      const timer = setTimeout(() => setMoment(null), MOMENT_SHOW_MS);
      return () => clearTimeout(timer);
    }

    // A card landed with nothing else attached to it. Driven off the state
    // rather than the dispatch sites, so everyone at the table hears every
    // card instead of the host hearing only its own.
    if (card !== null && card !== seen.card) sounds.flip();
  }, [state.lastMoment?.seq, state.lastCardId, state.gamePhase]);

  // ── The round, and the match, being over ──
  // Held back a beat so it lands after whatever ended it rather than on top
  // of it: a bust and the round ending arrive in the same dispatch.
  useEffect(() => {
    if (state.gamePhase !== 'ROUND_OVER' && state.gamePhase !== 'GAME_OVER') return;
    const over = state.gamePhase === 'GAME_OVER';
    const timer = setTimeout(() => (over ? sounds.win() : sounds.roundOver()), 480);
    return () => clearTimeout(timer);
  }, [state.gamePhase]);

  const me = state.players[myIndex];
  const myTurn =
    !isSpectator
    && state.gamePhase === 'PLAYING'
    && state.currentTurn === myIndex
    && !state.pendingAction
    && !state.flipThree
    && me?.status === 'active';

  const awaitingMyAim = !isSpectator && !!state.pendingAction && state.pendingAction.drawnBy === myIndex;
  const active = state.players.filter(p => p.status === 'active');
  // A spare Second Chance is the one action card that cannot go anywhere:
  // only a seat not already holding one can take it.
  const legalTargets = (state.pendingAction?.action === 'secondChance'
    ? active.filter(p => !p.hasSecondChance)
    : active
  ).map(p => p.id);

  // ── Bots: hit or stay ──
  useEffect(() => {
    if (!isDriver) return;
    if (state.gamePhase !== 'PLAYING') return;
    if (state.pendingAction || state.flipThree) return;
    const player = state.players[state.currentTurn];
    if (!player || player.isHuman || player.status !== 'active') return;

    const timer = setTimeout(() => {
      if (shouldHit(state, player)) {
        dispatch({ type: 'HIT', payload: { playerIndex: player.id } });
      } else {
        dispatch({ type: 'STAY', payload: { playerIndex: player.id } });
      }
    }, AI_TURN_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isDriver, state.gamePhase, state.currentTurn, state.players, state.pendingAction, state.flipThree]);

  // ── Bots: aim a drawn action card ──
  useEffect(() => {
    if (!isDriver) return;
    const pending = state.pendingAction;
    if (state.gamePhase !== 'PLAYING' || !pending) return;
    const drawer = state.players[pending.drawnBy];
    if (!drawer || drawer.isHuman) return;

    const timer = setTimeout(() => {
      dispatch({
        type: 'AIM_ACTION',
        payload: { playerIndex: drawer.id, target: chooseTarget(state, drawer.id, pending.action) },
      });
    }, AI_AIM_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isDriver, state.gamePhase, state.pendingAction, state.players]);

  // ── Flip Three draws itself out, one card at a time ──
  // Stepped from here rather than inside the reducer so it reads as three
  // separate flips instead of one jump.
  useEffect(() => {
    if (!isDriver) return;
    if (state.gamePhase !== 'PLAYING' || !state.flipThree || state.pendingAction) return;
    const timer = setTimeout(() => {
      dispatch({ type: 'RESOLVE_FLIP_THREE' });
    }, FLIP_THREE_STEP_MS);
    return () => clearTimeout(timer);
  }, [isDriver, state.gamePhase, state.flipThree, state.pendingAction]);

  // ── Round end ──
  useEffect(() => {
    if (!isDriver) return;
    if (state.gamePhase !== 'PLAYING') return;
    if (state.players.some(p => p.status === 'active')) return;
    if (state.pendingAction || state.flipThree) return;
    const timer = setTimeout(() => dispatch({ type: 'END_ROUND' }), ROUND_END_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isDriver, state.gamePhase, state.players, state.pendingAction, state.flipThree]);

  // ── Chat ──
  const lastChatRef = useRef(0);
  useEffect(() => {
    const log = state.chatLog ?? [];
    if (log.length <= lastChatRef.current) { lastChatRef.current = log.length; return; }
    const latest = log[log.length - 1];
    lastChatRef.current = log.length;
    if (latest && latest.playerIndex !== myIndex) {
      sounds.chat();
      setChatUnread(n => n + 1);
    }
  }, [state.chatLog, myIndex]);

  const sendChat = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || !me) return;
    const msg: ChatMessage = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      playerIndex: myIndex,
      name: me.name,
      text: trimmed.slice(0, CHAT_MAX_LEN),
      ts: Date.now(),
    };
    handleDispatch({ type: 'SEND_CHAT', payload: msg });
  };

  const startSinglePlayer = () => {
    setIsMultiplayer(false);
    setIsHost(true);
    setMyIndex(0);
    dispatch({ type: 'START_GAME', payload: { playerName: playerName || 'You', numPlayers: seats } });
    dispatch({ type: 'START_ROUND' });
  };

  const ctx: GameContextValue = {
    state, dispatch, myIndex, roomInvite,
    isMyTurn: myTurn,
    canHit: myTurn,
    canStay: myTurn,
    executeHit: () => {
      if (!myTurn) return;
      handleDispatch({ type: 'HIT', payload: { playerIndex: myIndex } });
    },
    executeStay: () => {
      if (!myTurn) return;
      handleDispatch({ type: 'STAY', payload: { playerIndex: myIndex } });
    },
    awaitingMyAim,
    legalTargets,
    executeAim: (target: number) => {
      if (!awaitingMyAim) return;
      handleDispatch({ type: 'AIM_ACTION', payload: { playerIndex: myIndex, target } });
    },
    freshCardId: state.lastCardId,
    moment,
    startRound: () => { if (isDriver) dispatch({ type: 'START_ROUND' }); },
    returnToLobby: () => handleDispatch({ type: 'RETURN_TO_LOBBY', payload: { playerIndex: myIndex } }),
    logEndRef,
  };

  if (state.gamePhase === 'LOBBY') {
    return (
      <Lobby
        state={state}
        isMultiplayer={isMultiplayer}
        isHost={isHost}
        myIndex={myIndex}
        peerId={peerId}
        roomInvite={roomInvite}
        playerName={playerName}
        setPlayerName={setPlayerName}
        seats={seats}
        setSeats={(n) => {
          setSeats(n);
          if (isMultiplayer && isHost) dispatch({ type: 'SET_SEATS', payload: { seats: n } });
        }}
        joinId={joinId}
        setJoinId={setJoinId}
        joinError={joinError}
        clearJoinError={() => setJoinError(null)}
        savedSession={savedSession}
        setSavedSession={setSavedSession}
        onHostRoom={hostRoom}
        onJoinRoom={joinRoom}
        onStartSinglePlayer={startSinglePlayer}
        onStartRound={() => dispatch({ type: 'START_ROUND' })}
        onLeaveRoom={leaveRoom}
      />
    );
  }

  const roundOver = state.gamePhase === 'ROUND_OVER' || state.gamePhase === 'GAME_OVER';
  const chatEnabled = isMultiplayer && !!state.roomId;
  const offline = state.players.filter(p => p.isHuman && p.id !== myIndex && p.isOnline === false);
  const paused = isMultiplayer && (isDisconnected || offline.length > 0);

  return (
    <GameProvider value={ctx}>
      <div className="min-h-screen min-h-dvh royal-bg" style={{ color: 'var(--fg)' }}>
        <div className="max-w-2xl mx-auto px-3 sm:px-4 pb-28" style={{ paddingTop: 'calc(var(--safe-t) + 0.75rem)' }}>
          <header className="flex items-center justify-between gap-2 mb-3">
            <h1 className="font-display text-xl sm:text-2xl" style={{ color: 'var(--accent)' }}>Flip 7</h1>
            <div className="flex items-center gap-2">
              {isMultiplayer && state.roomId && (
                <button
                  onClick={() => navigator.clipboard?.writeText(roomInvite).catch(() => {})}
                  title="Copy invitation"
                  className="pill-chip px-3 py-1.5 font-mono text-xs transition-colors hover:text-[color:var(--accent)]"
                  style={{ color: 'var(--fg-soft)' }}
                >
                  {state.roomId}
                </button>
              )}
              <GameLog entries={state.gameLog} logEndRef={logEndRef} />
            </div>
          </header>

          {isSpectator && (
            <div
              className="mb-3 rounded-xl px-3 py-2 text-center text-xs uppercase tracking-[0.18em]"
              style={{ background: 'rgba(111,215,196,0.06)', border: '1px solid var(--accent-soft)', color: 'var(--accent)' }}
            >
              Spectating
            </div>
          )}

          {moment && (
            <MomentBanner moment={moment} players={state.players} myIndex={myIndex} />
          )}

          {roundOver ? <RoundSummary /> : <FeltContent />}

          {chatEnabled && (
            // Pinned over the table while the round runs, where it clears the
            // Hit and Stay bar. Once the round is over that bar is gone and
            // the scoreboard is the whole screen, so the chat drops into the
            // page underneath it rather than floating across the scores.
            <div
              className={roundOver
                ? 'flex justify-end mt-5'
                : 'fixed right-0 flex justify-end p-2 sm:p-3 pointer-events-none'}
              style={roundOver ? undefined : { zIndex: Z_HUD, bottom: 'calc(var(--safe-b) + 5rem)' }}
            >
              <div className={roundOver ? undefined : 'pointer-events-auto'}>
                <ChatRoom
                  messages={state.chatLog ?? []}
                  myIndex={myIndex}
                  unread={chatUnread}
                  onOpen={() => setChatUnread(0)}
                  onClose={() => setChatUnread(0)}
                  onSend={sendChat}
                />
              </div>
            </div>
          )}
        </div>

        {!roundOver && !isSpectator && (
          <div
            className="f7-action-bar fixed left-0 right-0 bottom-0 flex items-center justify-center gap-3 px-4"
            style={{ zIndex: Z_HUD, paddingBottom: 'calc(var(--safe-b) + 1rem)' }}
          >
            <button
              onClick={ctx.executeStay}
              disabled={!ctx.canStay}
              className="rounded-2xl px-6 h-[52px] font-display transition-all active:scale-[0.96]"
              style={{
                background: ctx.canStay ? 'rgba(127,215,169,0.18)' : 'var(--bg-1)',
                color: ctx.canStay ? 'var(--good)' : 'var(--dimmer)',
                border: `1px solid ${ctx.canStay ? 'rgba(127,215,169,0.55)' : 'var(--line-soft)'}`,
                cursor: ctx.canStay ? 'pointer' : 'not-allowed',
              }}
            >
              Stay
            </button>
            <button
              onClick={ctx.executeHit}
              disabled={!ctx.canHit}
              className={`rounded-2xl px-8 h-[52px] font-display transition-all active:scale-[0.96] ${ctx.canHit ? 'btn-accent' : ''}`}
              style={!ctx.canHit ? {
                background: 'var(--bg-1)', color: 'var(--dimmer)',
                border: '1px solid var(--line-soft)', cursor: 'not-allowed',
              } : undefined}
            >
              Hit
            </button>
          </div>
        )}

        {paused && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.82)' }}>
            <div className="glass-panel p-6 sm:p-9 rounded-2xl max-w-md w-full text-center">
              <h2 className="text-xl sm:text-2xl font-display mb-3" style={{ color: 'var(--red)' }}>Connection lost</h2>
              <p className="text-sm mb-2" style={{ color: 'var(--fg-soft)' }}>
                {isDisconnected
                  ? <>Refresh and you will be offered a Resume back into room <span className="font-mono" style={{ color: 'var(--fg)' }}>{state.roomId}</span>.</>
                  : <>Waiting for {offline.map(p => p.name).join(', ')} to come back.</>}
              </p>
            </div>
          </div>
        )}
      </div>
    </GameProvider>
  );
}
