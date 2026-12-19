import test from 'node:test';
import assert from 'node:assert/strict';
import { beginMatch, frame, H, PAD } from './engine';
import { GuestPaddle } from './prediction';

test('Guest reacts on the next paint without a snapshot; press and release are sent between paints', () => {
  const guest = new GuestPaddle(), serve = frame(beginMatch()), messages: unknown[] = [];
  guest.receive(serve, 1000);
  guest.input(-1, 1001, m => messages.push(m));
  // No packet from the host for 120 ms. The very first 16 ms frame must already show a move.
  assert.equal(guest.tick(1017), H / 2 - 350 * 0.016);
  guest.tick(1050);
  // A stale state received during this delay must not pull back our paddle.
  guest.receive(serve, 1060, 1000, 0);
  assert.ok(Math.abs(guest.tick(1081) - (H / 2 - 28)) < 1e-8);
  guest.input(0, 1082, m => messages.push(m));
  const stopped = guest.y;
  guest.receive(serve, 1121, 1001, 0); // host has not seen the release
  assert.equal(guest.tick(1137), stopped);
  assert.deepEqual(messages, [{t:'input',d:-1,stamp:1001},{t:'input',d:0,stamp:1082}]);
  guest.input(0, 1230, m => messages.push(m));
  assert.equal(messages.length, 3); // idle heartbeat repairs a lost release
});

test('Guest correction is bounded, converges to host and does not alter authoritative game data', () => {
  const g = new GuestPaddle(), s = frame(beginMatch());
  g.receive(s, 1000); g.input(1, 1000, () => {}); g.tick(1030);
  g.input(0, 1030, () => {});
  const old = g.y, state = {...s, phase:'play' as const, r:old + 16, a:2};
  g.receive(state, 1100, 1030, 20);
  assert.equal(g.y, old);
  assert.ok(g.tick(1116) > old && g.y - old <= 120 * 0.016 + 1e-8);
  for (let t=1132;t<=2400;t+=16) g.tick(t);
  assert.ok(Math.abs(g.y - state.r) < 0.001);
  assert.equal(state.r, old + 16); assert.equal(state.a, 2);
});

test('Guest preserves held movement across serve, clamps after stalls, and supports old snapshots', () => {
  const g = new GuestPaddle(), s=frame(beginMatch());
  g.receive(s, 0); g.input(-1, 0, () => {});
  assert.equal(g.tick(1000), H/2 - 28);
  for(let t=1016;t<2000;t+=16) {g.receive({...s,phase:'play'},t);g.tick(t);}
  assert.equal(g.y, PAD/2);
  g.input(0, 2000, () => {});
  g.receive({...s,r:PAD/2+12}, 2160);
  for(let t=2176;t<3500;t+=16) g.tick(t);
  assert.ok(Math.abs(g.y - (PAD/2+12)) < 0.001);
  g.receive({...s,phase:'won'}, 3600); assert.equal(g.y,s.r);
  g.input(-1,3605,()=>{}); g.tick(3620); assert.equal(g.y,s.r);
});
