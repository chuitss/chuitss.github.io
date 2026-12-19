import test from 'node:test';
import assert from 'node:assert/strict';
import { advance, BALL, FACE, frame, makeMatch, PAD, W, type Match } from './engine';
import { GuestScene } from './guest-scene';

const face = W-FACE-BALL;
function rally(y: number, r: number): Match {
  return {...makeMatch(),phase:'play',x:face-28,y,r,vx:350,vy:0};
}

test('Delayed host miss: predicted paddle cannot cover the ball crossing the face, even between packets', () => {
  const match = rally(230,150), scene = new GuestScene();
  let crossed = false;
  const packets = [100, 155, 190, 250, 300]; // host frames at 0,40,80,120,160 ms
  for (let i=0;i<packets.length;i++) {
    if (i) advance(match,0.04,0,0);
    scene.receive(frame(match), packets[i]);
    for (let t=packets[i];t<(packets[i+1] ?? packets[i]+140);t+=2) {
      // The local press appears to cover the shot; it hasn't reached the host.
      const s = scene.render(t,230)!;
      if (s.x >= face-1) {
        assert.equal(s.r,match.r);
        assert.ok(Math.abs(s.y-s.r) > PAD/2+BALL);
        crossed ||= s.x > face;
      }
    }
  }
  assert.ok(crossed);
  assert.ok(match.vx > 0);
});

test('Confirmed bounce uses the paddle that hit it, not a local move away; late packets never fabricate scores', () => {
  const match = rally(215,215), scene = new GuestScene();
  let nearest = 0, departed = false;
  for (const [i,at] of [100,144,191,236,288,500].entries()) {
    if (i) advance(match,0.04,0,0);
    scene.receive(frame(match),at);
    for(let dt=0;dt<40;dt+=5) {
      const shown = scene.render(at+dt,310)!;
      if (shown.x > face-10) assert.equal(shown.r,215);
      nearest = Math.max(nearest,shown.x);
      departed ||= shown.x < nearest-5;
      assert.ok(shown.x <= face + 0.00001);
      assert.equal(shown.a + shown.b,0);
    }
  }
  assert.ok(nearest >= face-2 && departed && match.vx < 0);
});

test('New input remains immediate at midcourt; no interpolation across scores, stalls or restarts', () => {
  const scene = new GuestScene(), m = rally(180,150);
  scene.receive({...frame(m),x:400},100);
  assert.equal(scene.render(101,202)!.r,202);
  assert.equal(scene.render(115,209)!.r,209);
  scene.receive({...frame(m),x:face+9},160);
  assert.equal(scene.render(160,209)!.x,face+9); // distant samples: no invented trajectory
  assert.equal(scene.render(400,209)!.r,150);
  const served={...frame(m),a:1,phase:'serve' as const,x:W/2};
  scene.receive(served,405);
  assert.deepEqual(scene.render(405,211),{...served,r:211});
});
