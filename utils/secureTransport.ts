/** Pairwise encrypted transport over an untrusted shared message broker.
 * Trust comes from the host public key in the invitation, not from MQTT
 * topics or a claimed peer id. The host remains authoritative for game rules. */
export interface Identity {
  publicKey: string;
  peerId: string;
  privateKey: CryptoKey;
}

export interface SerializedIdentity {
  publicKey: string;
  privateKey: JsonWebKey;
}

export interface WirePacket {
  type: 'SECURE_MESSAGE';
  version: 1;
  roomId: string;
  from: string;
  to: string;
  publicKey: string;
  senderSession: string;
  recipientSession: string;
  sequence: number;
  kind: 'hello' | 'welcome' | 'message';
  iv: string;
  ciphertext: string;
}

export interface VerifiedMessage {
  peerId: string;
  payload: any;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const encode = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const decode = (text: string): Uint8Array => {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('Invalid key encoding');
  const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
};
const sessionId = (): string => encode(crypto.getRandomValues(new Uint8Array(16)));

export const fingerprint = async (publicKey: string): Promise<string> => {
  const raw = decode(publicKey);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error('Invalid P-256 public key');
  return encode(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)));
};

export const createIdentity = async (): Promise<Identity> => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const publicKey = encode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  return { publicKey, peerId: await fingerprint(publicKey), privateKey: pair.privateKey };
};

export const serializeIdentity = async (identity: Identity): Promise<SerializedIdentity> => ({
  publicKey: identity.publicKey,
  privateKey: await crypto.subtle.exportKey('jwk', identity.privateKey),
});

export const restoreIdentity = async (saved: SerializedIdentity): Promise<Identity> => {
  const jwk = saved.privateKey;
  if (!jwk?.x || !jwk?.y || !jwk?.d) throw new Error('Missing private identity');
  const raw = new Uint8Array(65);
  raw[0] = 4;
  raw.set(decode(jwk.x), 1);
  raw.set(decode(jwk.y), 33);
  if (encode(raw) !== saved.publicKey) throw new Error('Identity key mismatch');
  const privateKey = await crypto.subtle.importKey('jwk', jwk,
    { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return { publicKey: saved.publicKey, peerId: await fingerprint(saved.publicKey), privateKey };
};

export const makeInvite = (roomId: string, hostPublicKey: string): string => `${roomId}.${hostPublicKey}`;

export const parseInvite = (input: string): { roomId: string; hostPublicKey: string } | null => {
  try {
    let text = input.trim();
    if (text.includes('://')) text = new URL(text).hash.slice(1);
    const [room, hostPublicKey, extra] = text.split('.');
    const roomId = room.toUpperCase();
    if (extra || !/^[A-Z0-9]{4}$/.test(roomId) || !hostPublicKey) return null;
    const raw = decode(hostPublicKey);
    if (raw.length !== 65 || raw[0] !== 4) return null;
    return { roomId, hostPublicKey };
  } catch { return null; }
};

const pairKey = async (identity: Identity, publicKey: string, roomId: string, hostPublicKey: string): Promise<CryptoKey> => {
  const remote = await crypto.subtle.importKey('raw', decode(publicKey),
    { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: remote }, identity.privateKey, 256);
  const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const peerPublicKey = identity.publicKey === hostPublicKey ? publicKey : identity.publicKey;
  return crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(roomId),
    info: encoder.encode(`laurelwood-secure-v1|${hostPublicKey}|${peerPublicKey}`),
  }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
};

const header = (packet: Omit<WirePacket, 'iv' | 'ciphertext'>): string => JSON.stringify([
  packet.type, packet.version, packet.roomId, packet.from, packet.to, packet.publicKey,
  packet.senderSession, packet.recipientSession, packet.sequence, packet.kind,
]);

const seal = async (key: CryptoKey, packet: Omit<WirePacket, 'iv' | 'ciphertext'>, payload: any): Promise<WirePacket> => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv,
    additionalData: encoder.encode(header(packet)) }, key, encoder.encode(JSON.stringify(payload)));
  // State payloads can exceed the argument limit of String.fromCharCode.
  const bytes = new Uint8Array(encrypted);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return { ...packet, iv: encode(iv), ciphertext: btoa(binary)
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') };
};

const unseal = async (key: CryptoKey, packet: WirePacket): Promise<any> => {
  const iv = decode(packet.iv);
  if (iv.length !== 12) throw new Error('Invalid message IV');
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv,
    additionalData: encoder.encode(header(packet)) }, key, decode(packet.ciphertext));
  return JSON.parse(decoder.decode(plaintext));
};

const isPacket = (value: any, roomId: string): value is WirePacket => !!value
  && value.type === 'SECURE_MESSAGE' && value.version === 1 && value.roomId === roomId
  && ['from', 'to', 'publicKey', 'senderSession', 'recipientSession', 'iv', 'ciphertext']
    .every(field => typeof value[field] === 'string')
  && value.publicKey.length === 87 && value.senderSession.length === 22
  && (value.recipientSession === '' || value.recipientSession.length === 22)
  && ['hello', 'welcome', 'message'].includes(value.kind)
  && Number.isSafeInteger(value.sequence) && value.sequence >= 0 && value.ciphertext.length < 1_000_000;

/** Serialize encryption and decryption so async WebCrypto completion cannot
 * reorder counter-bearing messages from MQTT. */
class OrderedChannel {
  private tail: Promise<unknown> = Promise.resolve();
  protected ordered<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.catch(() => {});
    return next;
  }
}

interface PeerSession {
  publicKey: string;
  key: CryptoKey;
  session: string;
  seenSessions: Set<string>;
  received: number;
}

export class HostTransport extends OrderedChannel {
  private session = sessionId();
  private sequence = 0;
  private peers = new Map<string, PeerSession>();
  constructor(private identity: Identity, private roomId: string) { super(); }

  receive(value: unknown): Promise<{ reply?: WirePacket; message?: VerifiedMessage }> {
    return this.ordered(async () => {
      try {
        if (!isPacket(value, this.roomId) || value.to !== 'host' || value.from === 'host') return {};
        const packet = value;
        if (await fingerprint(packet.publicKey) !== packet.from) return {};
        let peer = this.peers.get(packet.from);
        if (packet.kind === 'hello') {
          if (packet.recipientSession !== '' || packet.sequence !== 0) return {};
          if (peer && peer.seenSessions.has(packet.senderSession) && peer.session !== packet.senderSession) return {};
          const key = peer?.key ?? await pairKey(this.identity, packet.publicKey, this.roomId, this.identity.publicKey);
          const hello = await unseal(key, packet);
          if (hello?.protocol !== 'hello') return {};
          if (!peer) {
            peer = { publicKey: packet.publicKey, key, session: packet.senderSession,
              seenSessions: new Set(), received: 0 };
            this.peers.set(packet.from, peer);
          }
          if (peer.session !== packet.senderSession) peer.received = 0;
          peer.session = packet.senderSession;
          peer.seenSessions.add(packet.senderSession);
          return { reply: await this.sealFor(packet.from, peer, 'welcome', { protocol: 'welcome' }) };
        }
        if (packet.kind !== 'message' || !peer || packet.senderSession !== peer.session
          || packet.recipientSession !== this.session || packet.sequence <= peer.received) return {};
        const payload = await unseal(peer.key, packet);
        peer.received = packet.sequence;
        return { message: { peerId: packet.from, payload } };
      } catch { return {}; }
    });
  }

  seal(peerId: string, payload: any): Promise<WirePacket> {
    return this.ordered(async () => {
      const peer = this.peers.get(peerId);
      if (!peer) throw new Error('Peer has not authenticated');
      return this.sealFor(peerId, peer, 'message', payload);
    });
  }

  private sealFor(peerId: string, peer: PeerSession, kind: 'welcome' | 'message', payload: any): Promise<WirePacket> {
    return seal(peer.key, {
      type: 'SECURE_MESSAGE', version: 1, roomId: this.roomId, from: 'host', to: peerId,
      publicKey: this.identity.publicKey, senderSession: this.session, recipientSession: peer.session,
      sequence: ++this.sequence, kind,
    }, payload);
  }
}

export class ClientTransport extends OrderedChannel {
  private session = sessionId();
  private hostSession = '';
  private sequence = 0;
  private received = 0;
  private key: Promise<CryptoKey>;
  constructor(private identity: Identity, private roomId: string, private hostPublicKey: string) {
    super();
    this.key = pairKey(identity, hostPublicKey, roomId, hostPublicKey);
    // Validation errors are still returned by hello/seal, without an
    // unhandled rejection while MQTT is establishing the connection.
    void this.key.catch(() => {});
  }

  get ready(): boolean { return !!this.hostSession; }

  hello(): Promise<WirePacket> {
    return this.ordered(async () => {
      this.session = sessionId();
      this.hostSession = '';
      this.sequence = 0;
      this.received = 0;
      return this.sealMessage('hello', { protocol: 'hello' });
    });
  }

  receive(value: unknown): Promise<{ ready?: boolean; message?: VerifiedMessage }> {
    return this.ordered(async () => {
      try {
        if (!isPacket(value, this.roomId) || value.from !== 'host' || value.to !== this.identity.peerId
          || value.publicKey !== this.hostPublicKey || value.recipientSession !== this.session) return {};
        const packet = value;
        if (packet.kind === 'welcome') {
          if (this.hostSession && packet.senderSession !== this.hostSession) return {};
          if (packet.sequence <= this.received) return {};
          const welcome = await unseal(await this.key, packet);
          if (welcome?.protocol !== 'welcome') return {};
          const firstWelcome = !this.ready;
          this.hostSession = packet.senderSession;
          this.received = packet.sequence;
          return { ready: firstWelcome };
        }
        if (packet.kind !== 'message' || !this.ready || packet.senderSession !== this.hostSession
          || packet.sequence <= this.received) return {};
        const payload = await unseal(await this.key, packet);
        this.received = packet.sequence;
        return { message: { peerId: 'host', payload } };
      } catch { return {}; }
    });
  }

  seal(payload: any): Promise<WirePacket> {
    return this.ordered(async () => {
      if (!this.ready) throw new Error('Host has not authenticated');
      return this.sealMessage('message', payload);
    });
  }

  private async sealMessage(kind: 'hello' | 'message', payload: any): Promise<WirePacket> {
    return seal(await this.key, {
      type: 'SECURE_MESSAGE', version: 1, roomId: this.roomId,
      from: this.identity.peerId, to: 'host', publicKey: this.identity.publicKey,
      senderSession: this.session, recipientSession: kind === 'hello' ? '' : this.hostSession,
      sequence: kind === 'hello' ? 0 : ++this.sequence, kind,
    }, payload);
  }
}

export const createHostTransport = (identity: Identity, roomId: string): HostTransport => new HostTransport(identity, roomId);
export const createClientTransport = (identity: Identity, roomId: string, pinnedHostPublicKey: string): ClientTransport =>
  new ClientTransport(identity, roomId, pinnedHostPublicKey);
