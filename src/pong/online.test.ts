import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Peer } from 'peerjs';
import { joinPongRoom, openPongTransport } from './online';

class Link extends EventEmitter {
  open = false;
  dataChannel = {bufferedAmount: 0};
  bufferSize = 0;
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

test('Pong: a stalled link drains only the newest snapshot and the final key release', { timeout: 2000 }, async t => {
  const b = broker(), h = opts(), g = opts();
  const host = await openPongTransport(true, 'ABCDEF', h, b.factory);
  t.after(() => host.close());
  const guest = await openPongTransport(false, 'ABCDEF', g, b.factory);
  const out = b.peers.get('chuits-pong-v1-ABCDEF')!.links[0], back = out.other!;
  // WebRTC has unsent bytes in one direction; PeerJS still holds a packet in the other.
  out.dataChannel.bufferedAmount = 200; back.bufferSize = 1;
  for (let i=1; i<=60; i++) host.send({t:'state',s:{x:i,a:0,b:0}});
  host.send({t:'state',s:{x:0,a:1,b:0}});
  guest.send({t:'input',d:-1}); guest.send({t:'input',d:0});
  await turn();
  assert.deepEqual(g.messages, []); assert.deepEqual(h.messages, []);
  out.dataChannel.bufferedAmount = 0; back.bufferSize = 0;
  // No subsequent render or heartbeat is needed after recovery.
  await Promise.all([new Promise<void>(r=>out.once('data',()=>r())),
                     new Promise<void>(r=>back.once('data',()=>r()))]);
  assert.deepEqual(g.messages,[{t:'state',s:{x:0,a:1,b:0}}]);
  assert.deepEqual(h.messages,[{t:'input',d:0}]);
});

test('Pong: closing a stalled room discards pending updates', async () => {
  const b = broker(), g = opts();
  const host = await openPongTransport(true, 'ABCDEF', opts(), b.factory);
  const guest = await openPongTransport(false, 'ABCDEF', g, b.factory);
  const link = b.peers.get('chuits-pong-v1-ABCDEF')!.links[0];
  link.dataChannel.bufferedAmount = 200; host.send({t:'state',s:{x:1}});
  host.close(); link.dataChannel.bufferedAmount = 0;
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.deepEqual(g.messages,[]); assert.deepEqual(g.status,['connected','disconnected']);
  guest.close();
});
