// Minimal hook and MQTT harness for exercising App's actual effects and
// handlers. Elements are inspected without rendering DOM; game rules and
// WebCrypto remain real. No public broker or browser process is used.
import React from 'react';
import { AsyncLocalStorage } from 'node:async_hooks';

const owners = new AsyncLocalStorage();
const nativeTimeout = globalThis.setTimeout;
const nativeDateNow = Date.now;
let application;
let nextTimer = 0;
const timers = new Map();
const harnesses = [];
const originalGlobals = new Map();
const baseTime = nativeDateNow();
export const clock = { now: 0, async advance(milliseconds) {
  await drain();
  const target = this.now + milliseconds;
  for (;;) {
    const due = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
    if (!due) break;
    const [id, timer] = due;
    this.now = timer.at;
    timers.delete(id);
    if (timer.repeat) timers.set(id, { ...timer, at: timer.at + timer.repeat });
    await owners.run(timer.owner, () => timer.callback());
    await drain();
  }
  this.now = target;
  await drain();
} };

async function drain() {
  // WebCrypto completes on native I/O. Do not jump the fake clock ahead
  // while encrypted frames and resulting React effects are still arriving.
  let previous = '';
  let stable = 0;
  for (let tick = 0; tick < 100; tick++) {
    await new Promise(resolve => nativeTimeout(resolve, 1));
    const current = `${broker.packets.length}:${harnesses.map(owner => owner.revision).join(',')}`;
    stable = current === previous ? stable + 1 : 0;
    if (stable >= 5) return;
    previous = current;
  }
}

const schedule = (callback, delay = 0, repeat = false) => {
  const id = ++nextTimer;
  timers.set(id, { callback, owner: owners.getStore(), at: clock.now + Number(delay), repeat: repeat ? Number(delay) : 0 });
  return id;
};

export function install(App) {
  application = App;
  const globalValues = {
    window: new Proxy({}, { get: (_, field) => owners.getStore()?.environment.window[field] }),
    document: new Proxy({}, { get: (_, field) => owners.getStore()?.environment.document[field] }),
    localStorage: new Proxy({}, { get: (_, field) => owners.getStore()?.environment.localStorage[field] }),
    location: new Proxy({}, { get: (_, field) => owners.getStore()?.environment.location[field] }),
    navigator: {},
    setTimeout: (fn, delay) => schedule(fn, delay), clearTimeout: id => timers.delete(id),
    setInterval: (fn, delay) => schedule(fn, delay, true), clearInterval: id => timers.delete(id),
  };
  for (const [key, value] of Object.entries(globalValues)) {
    originalGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Date.now = () => baseTime + clock.now;
}

export function cleanup() {
  for (const client of broker.clients) client.connected = false;
  broker.clients.clear();
  broker.packets.length = 0;
  timers.clear();
  harnesses.length = 0;
  Date.now = nativeDateNow;
  for (const [key, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
  originalGlobals.clear();
}

export const withHarness = (harness, operation) => owners.run(harness, operation);

export function createHarness(name, savedStorage) {
  const storage = new Map(savedStorage ?? [['three_fifty_playerName', name]]);
  const events = new Map();
  const addEventListener = (name, callback) => {
    if (!events.has(name)) events.set(name, new Set());
    events.get(name).add(callback);
  };
  const removeEventListener = (name, callback) => events.get(name)?.delete(callback);
  const owner = {
    name, storage, slots: [], cursor: 0, effects: [], scheduled: false, dirty: false, rendering: false, result: null, revision: 0,
    environment: {
      localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
      location: { hash: '', href: 'https://example.test/', reload() {} },
      document: { visibilityState: 'visible', addEventListener, removeEventListener, querySelector: () => null },
      window: { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        addEventListener, removeEventListener, setTimeout: (fn, delay) => schedule(fn, delay), clearTimeout: id => timers.delete(id),
        setInterval: (fn, delay) => schedule(fn, delay, true), clearInterval: id => timers.delete(id) },
    },
    schedule() {
      if (this.disposed) return;
      this.dirty = true;
      if (this.scheduled) return;
      this.scheduled = true;
      queueMicrotask(() => { this.scheduled = false; if (this.dirty) this.render(); });
    },
    render() {
      if (this.rendering || this.disposed) return;
      owners.run(this, () => {
        this.rendering = true;
        this.dirty = false;
        this.cursor = 0;
        this.revision++;
        this.effects = [];
        try { this.result = application(); for (const effect of this.effects) effect(); }
        finally { this.rendering = false; }
      });
    },
    state() { return this.result.props.value?.state ?? this.result.props.state; },
    context() { return this.result.props.value; },
    props() { return this.result.props; },
    unmount() {
      this.disposed = true;
      owners.run(this, () => { for (const slot of this.slots) slot?.cleanup?.(); });
      for (const [id, timer] of timers) if (timer.owner === this) timers.delete(id);
      for (const client of broker.clients) if (client.owner === this) client.end();
    },
    wake() { return owners.run(this, () => { for (const callback of events.get('pageshow') ?? []) callback(); }); },
  };
  harnesses.push(owner);
  owner.render();
  return owner;
}

export function useState(initial) {
  const owner = owners.getStore();
  const index = owner.cursor++;
  if (!owner.slots[index]) owner.slots[index] = { value: typeof initial === 'function' ? initial() : initial };
  return [owner.slots[index].value, next => {
    const previous = owner.slots[index].value;
    const value = typeof next === 'function' ? next(previous) : next;
    if (!Object.is(previous, value)) { owner.slots[index].value = value; owner.schedule(); }
  }];
}

export function useReducer(reducer, initial) {
  const owner = owners.getStore();
  const index = owner.cursor;
  const [state, setState] = useState(initial);
  return [state, action => setState(reducer(owner.slots[index].value, action))];
}

export function useRef(initial) {
  const owner = owners.getStore();
  const index = owner.cursor++;
  if (!owner.slots[index]) owner.slots[index] = { current: initial };
  return owner.slots[index];
}

export function useEffect(effect, dependencies) {
  const owner = owners.getStore();
  const index = owner.cursor++;
  const previous = owner.slots[index];
  if (!previous || !dependencies || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) {
    owner.effects.push(() => {
      previous?.cleanup?.();
      owner.slots[index] = { dependencies, cleanup: effect() };
    });
  }
}

export function flushSync(operation) {
  operation();
  for (const owner of harnesses) if (owner.dirty) owner.render();
}

export const flipTransition = async operation => { flushSync(operation); };
export default React;

class FakeClient {
  constructor(owner) { this.owner = owner; this.connected = true; this.handlers = new Map(); this.topics = new Set(); }
  on(event, handler) { if (!this.handlers.has(event)) this.handlers.set(event, []); this.handlers.get(event).push(handler); return this; }
  emit(event, ...args) { owners.run(this.owner, () => { for (const handler of this.handlers.get(event) ?? []) handler(...args); }); }
  subscribe(topic, callback) { for (const name of Array.isArray(topic) ? topic : [topic]) this.topics.add(name); queueMicrotask(() => owners.run(this.owner, () => callback?.(null))); }
  publish(topic, payload) {
    if (!this.connected) return;
    const packet = JSON.parse(payload);
    broker.packets.push({ topic, payload: packet });
    if (broker.dropNext?.(packet)) { broker.dropNext = null; return; }
    for (const recipient of broker.clients) if (recipient.connected && recipient.topics.has(topic)) {
      queueMicrotask(() => recipient.emit('message', topic, Buffer.from(payload)));
    }
  }
  reconnect() { this.connected = true; queueMicrotask(() => this.emit('connect')); }
  end() { this.connected = false; this.emit('close'); }
}

export const broker = {
  clients: new Set(), packets: [], dropNext: null,
  connect() { const client = new FakeClient(owners.getStore()); broker.clients.add(client); queueMicrotask(() => client.emit('connect')); return client; },
};

export const mqtt = { connect: broker.connect };
export async function until(predicate, message) {
  for (let tick = 0; tick < 1000; tick++) {
    if (predicate()) return;
    await new Promise(resolve => nativeTimeout(resolve, 2));
  }
  throw new Error(`App did not settle: ${message}`);
}
