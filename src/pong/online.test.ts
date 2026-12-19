import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Peer } from 'peerjs';
import { joinPongRoom, openPongTransport } from './online';

class Link extends EventEmitter {
  open = false;
  other?: Link;
  constructor(readonly label: string) { super(); }
  send(data: object) {
    if (!this.open) throw new Error('closed');
    const remote = this.other;
    queueMicrotask(() => remote?.emit('data', structuredClone(data)));
  }
  close() {
    if (!this.open) return;
    this.open = false;
    const remote = this.other;
    queueMicrotask(() => { this.emit('close'); if (remote?.open) { remote.open = false; remote.emit('close'); } });
  }
}
function broker() {
  const peers = new Map<string, FakePeer>();
  class FakePeer extends EventEmitter {
    destroyed = false;
    links: Link[] = [];
    constructor(readonly id: string) { super(); }
    connect(id: string, opt: {label: string}) {
      const guest = new Link(opt.label), host = new Link(opt.label);
      const target = peers.get(id);
      this.links.push(guest);
      guest.other = host; host.other = guest;
      setImmediate(() => {
        if (!target || target.destroyed) { this.emit('error', {type: 'peer-unavailable'}); return; }
        target.links.push(host);
        target.emit('connection', host);
        host.open = guest.open = true;
        host.emit('open'); guest.emit('open');
      });
      return guest;
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      peers.delete(this.id); this.links.forEach(c => c.close()); this.emit('close');
    }
  }
  return { peers, factory: async (id: string) => {
    const p = new FakePeer(id); peers.set(id, p); setImmediate(() => { if (!p.destroyed) p.emit('open', id); });
    return p as unknown as Peer;
  }};
}
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
const opts = () => {
  const status: string[] = [], messages: unknown[] = [];
  return {status, messages, onStatus: (s: string) => status.push(s), onMessage: (m: unknown) => messages.push(m)};
};
test('Pong: two distinct peers exchange data; third is rejected without interrupting play', async () => {
  const b = broker(), h = opts(), g = opts();
  const host = await openPongTransport(true, 'ABCDEF', h, b.factory);
  const guest = await openPongTransport(false, 'ABCDEF', g, b.factory);
  assert.deepEqual(h.status, ['waiting', 'connected']); assert.deepEqual(g.status, ['connected']);
  await assert.rejects(openPongTransport(false, 'ABCDEF', opts(), b.factory), /два игрока/);
  guest.send({input: 1}); host.send({score: [0, 1]}); await turn();
  assert.deepEqual(h.messages, [{input: 1}]); assert.deepEqual(g.messages, [{score: [0, 1]}]);
  guest.close(); await turn();
  assert.deepEqual(h.status, ['waiting','connected','disconnected']); assert.equal(b.peers.size,0);
  host.close();
});
test('Pong: missing rooms, invalid codes and cancelled pending joins free their peers', async () => {
  const b = broker();
  await assert.rejects(joinPongRoom('???', opts()), /шести/);
  await assert.rejects(openPongTransport(false, 'ABCDEF', opts(), b.factory), /не найдена/);
  const ac = new AbortController();
  const promise = openPongTransport(true,'ABCDEF',{...opts(),signal:ac.signal},b.factory);
  ac.abort(); await assert.rejects(promise,/отменено/); await turn(); assert.equal(b.peers.size,0);
});
test('Pong: a peer that initializes after timeout is destroyed; no callbacks follow closure', async () => {
  let destroyed = false;
  const slow = () => new Promise<Peer>(resolve=> setTimeout(()=>resolve({destroy(){destroyed=true;}} as Peer),20));
  const o = opts();
  await assert.rejects(openPongTransport(true,'ABCDEF',o,slow,3),/соединиться/);
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(destroyed,true); assert.deepEqual(o.status,[]);
});

