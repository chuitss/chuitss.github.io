import test from 'node:test';
import assert from 'node:assert/strict';
import { advance, beginMatch, makeMatch, frame, isFrame, W, H, PAD, FACE, BALL, WIN } from './engine';
test('Pong: countdown, opposing controls, paddle limits and rematch reset', () => {
  const m = beginMatch();
  assert.equal(m.phase,'serve'); advance(m,0.08,-1,1);
  assert.ok(m.l < H/2 && m.r > H/2); assert.equal(m.x,W/2);
  for(let i=0;i<15;i++) advance(m,0.08,-1,1);
  assert.equal(m.phase,'play'); assert.equal(m.l,PAD/2); assert.equal(m.r,H-PAD/2);
  assert.ok(m.x>W/2); assert.deepEqual(frame(makeMatch()),{l:H/2,r:H/2,x:W/2,y:H/2,a:0,b:0,phase:'idle'});
});
test('Pong: paddle contact and wall reflect, miss awards opponent, seventh point ends play', () => {
  const m=beginMatch(); Object.assign(m,{phase:'play',x:FACE+BALL+1,y:H/2,vx:-400,vy:0});
  advance(m,0.02,0,0); assert.ok(m.vx>0);
  Object.assign(m,{x:W/2,y:BALL+1,vy:-180}); advance(m,0.02,0,0); assert.ok(m.vy>0);
  Object.assign(m,{x:W+BALL-1,vx:400,y:20}); advance(m,0.02,0,0);
  assert.equal(m.a,1); assert.equal(m.phase,'serve');
  Object.assign(m,{phase:'play',x:-BALL+1,vx:-400,y:20,b:WIN-1});
  advance(m,0.02,0,0); assert.equal(m.phase,'won'); assert.equal(m.b,WIN);
  const old=frame(m); advance(m,0.08,-1,1); assert.deepEqual(frame(m),old);
});
test('Pong: reject malformed snapshots and accept generated state', () => {
  const s=frame(beginMatch()); assert.ok(isFrame(s));
  for (const corrupt of [{x:Infinity},{l:-2},{b:2.4},{a:8},{phase:'other'},{y:NaN}]) assert.equal(isFrame({...s,...corrupt}),false);
});

test('Pong: moving-paddle edge contacts are decided at face crossing, on both sides', () => {
  for (const sign of [-1, 1] as const) {
    const m = beginMatch();
    const face = sign === 1 ? W-FACE-BALL : FACE+BALL;
    Object.assign(m, { phase:'play', x:face-sign*0.1, y:H/2+PAD/2+BALL-0.4, vx:sign*600, vy:200 });
    advance(m, 0.08, -1, -1);
    assert.ok(sign*m.vx < 0, 'paddle covered the ball when it crossed the face');
    assert.equal(m.a+m.b, 0);
  }
});

test('Pong: a moving paddle cannot save a ball after it has missed the face', () => {
  const m = beginMatch();
  Object.assign(m, { phase:'play', x:W-FACE-BALL-0.1, y:H/2+PAD/2+BALL+1, vx:600, vy:-200 });
  advance(m, 0.08, 0, 1);
  assert.equal(m.a, 1);
  assert.equal(m.phase, 'serve');
});

test('Pong: splitting a frame at paddle impact leaves the same state near a wall', () => {
  const m = beginMatch();
  Object.assign(m, { phase:'play', r:PAD/2+0.2, x:W-FACE-BALL-1.6, y:BALL+0.3, vx:500, vy:-250 });
  const split = {...m};
  advance(m, 0.03, 0, -1);
  advance(split, 1.6/500, 0, -1);
  advance(split, 0.03-1.6/500, 0, -1);
  assert.ok(m.vx < 0 && m.vy > 0);
  for (const key of ['x','y','vx','vy','r'] as const) {
    assert.ok(Math.abs(m[key]-split[key]) < 1e-8, key);
  }
});
