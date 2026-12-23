export interface SignalParticle {
  x: number; y: number; vx: number; vy: number;
  heading: number; phase: number; turn: number; speed: number;
  size: number; brightness: number; color: number;
}
export interface SignalPointer { x: number; y: number; strength: number; }
const TAU = Math.PI * 2;

/** Each particle owns its position, velocity, speed and turn phase. */
export function makeSignalParticles(count: number, width: number, height: number, seed = 0x7d3012): SignalParticle[] {
  let state = seed >>> 0;
  const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
  return Array.from({ length: count }, (_unused, i) => {
    const x = random() * width;
    const band = i % 5;
    const center = 0.5 + 0.23 * Math.sin(x / width * 5 + band * 1.15);
    const y = ((center + (random() - 0.5) * 0.75 + 1) % 1) * height;
    const heading = random() * TAU;
    const speed = 13 + random() * 37;
    const phase = random() * TAU;
    return { x, y, vx: Math.cos(heading) * speed, vy: Math.sin(heading) * speed,
      heading, phase, speed, turn: 0.35 + random() * 0.8,
      size: 1.15 + random() * 3.0, brightness: 0.48 + random() * 0.52,
      color: random() < 0.72 ? i % 2 : (random() < 0.35 ? 2 : 3) };
  });
}

/** Flow field plus a soft, local vortex around the pointer. Integrates actual
 * positions and velocities, so moving a mouse never translates the entire layer. */
export function stepSignalParticles(particles: SignalParticle[], width: number, height: number, time: number, dt: number, pointer: SignalPointer) {
  if (!(dt > 0) || width <= 0 || height <= 0) return;
  const response = 1 - Math.exp(-6.8 * dt);
  const radius = Math.min(196, width * 0.36);
  const r2 = radius * radius;
  const pad = 12;
  for (const p of particles) {
    const heading = p.heading + 0.85 * Math.sin(time * p.turn + p.phase) + 0.42 * Math.sin(p.y / height * 5 + p.phase);
    let targetX = Math.cos(heading) * p.speed, targetY = Math.sin(heading) * p.speed;
    if (pointer.strength > 0.001) {
      const dx = p.x - pointer.x, dy = p.y - pointer.y;
      const d2 = dx * dx + dy * dy;
      if (d2 < r2 && d2 > 0.01) {
        const distance = Math.sqrt(d2);
        const falloff = (1 - distance / radius) ** 2 * pointer.strength;
        const nx = dx / distance, ny = dy / distance;
        // A radial push near the cursor and a tangential stream around it;
        // acceleration is damped and capped, no position jump on pointermove.
        const outward = 76 * falloff;
        const spin = 100 * falloff * Math.min(1, distance / 25);
        targetX += nx * outward - ny * spin;
        targetY += ny * outward + nx * spin;
      }
    }
    p.vx += (targetX - p.vx) * response;
    p.vy += (targetY - p.vy) * response;
    const speed2 = p.vx * p.vx + p.vy * p.vy;
    if (speed2 > 120 * 120) { const multiplier = 120 / Math.sqrt(speed2); p.vx *= multiplier; p.vy *= multiplier; }
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    // Respawn beyond the clipped edge, so neither the point nor a long line
    // jumps across the visible hero when it leaves the viewport.
    if (p.x < -pad) p.x += width + 2 * pad;
    else if (p.x > width + pad) p.x -= width + 2 * pad;
    if (p.y < -pad) p.y += height + 2 * pad;
    else if (p.y > height + pad) p.y -= height + 2 * pad;
  }
}
