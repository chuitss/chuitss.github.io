import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeSignalParticles, stepSignalParticles } from './signalField';
const inactive = { x: 0, y: 0, strength: 0 };

test('signal field: stable seed and distinct physical trajectories', () => {
  const particles = makeSignalParticles(128, 1280, 460);
  assert.deepEqual(particles, makeSignalParticles(128, 1280, 460));
  const initial = particles.map(p => ({x:p.x,y:p.y}));
  for (let i = 1; i <= 60; i++) stepSignalParticles(particles, 1280, 460, i / 60, 1 / 60, inactive);
  const displacements = particles.map((p,i) => [p.x-initial[i].x,p.y-initial[i].y]);
  assert.ok(displacements.some(([dx])=>dx>8) && displacements.some(([dx])=>dx< -8));
  assert.ok(new Set(displacements.map(([x,y])=>`${Math.round(x)},${Math.round(y)}`)).size > 100);
});
test('signal field: trajectory time not tied to monitor rate', () => {
  const speeds = [60, 120].map(hz => {
    const p = makeSignalParticles(60, 1280, 460);
    // Keep probes away from wrapping boundaries.
    for (const point of p) {point.x=400+point.x*0.25;point.y=120+point.y*0.45;}
    for (let i=1;i<=hz;i++)stepSignalParticles(p,1280,460,i/hz,1/hz,inactive);
    return p;
  });
  const error=Math.max(...speeds[0].map((p,i)=>Math.hypot(p.x-speeds[1][i].x,p.y-speeds[1][i].y)));
  assert.ok(error < 1, `60vs120Hz error ${error}`);
});
test('signal field: pointer affects nearby particle velocity only, without teleportation', () => {
  const a=makeSignalParticles(2,1200,460);Object.assign(a[0],{x:560,y:220});Object.assign(a[1],{x:160,y:80});
  const b=a.map(p=>({...p}));
  stepSignalParticles(a,1200,460,1/60,1/60,{x:600,y:230,strength:1});
  stepSignalParticles(b,1200,460,1/60,1/60,inactive);
  assert.deepEqual(a[1],b[1]);
  assert.ok(Math.hypot(a[0].vx-b[0].vx,a[0].vy-b[0].vy)>1);
  assert.ok(Math.hypot(a[0].x-b[0].x,a[0].y-b[0].y)<0.3);
});
test('signal field: bounded velocities and finite wrapped positions', () => {
  const p=makeSignalParticles(80,320,370);
  for(let i=1;i<=1200;i++)stepSignalParticles(p,320,370,i/60,1/60,{x:160+90*Math.sin(i/50),y:180,strength:1});
  assert.ok(p.every(q=>q.x>=-12&&q.x<=332&&q.y>=-12&&q.y<=382&&Math.hypot(q.vx,q.vy)<=120.000001));
});
