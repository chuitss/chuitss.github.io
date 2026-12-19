export const W = 800, H = 440, PAD = 76, FACE = 32, BALL = 6, WIN = 7;
export type Direction = -1 | 0 | 1;
export type PongFrame = {
  l: number; r: number; x: number; y: number;
  a: number; b: number; phase: 'idle' | 'serve' | 'play' | 'won';
};
export type Match = PongFrame & { vx: number; vy: number; delay: number };
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
export const clampPaddle = (y:number) => clamp(y, PAD/2, H-PAD/2);
export const movePaddle = (y:number, dir:Direction, dt:number) => clampPaddle(y + dir * 350 * dt);
export const makeMatch = (): Match => ({ l: H/2, r: H/2, x: W/2, y: H/2, a: 0, b: 0, phase: 'idle', vx: 0, vy: 0, delay: 0 });
function serve(m: Match, direction: number) {
  m.x = W/2; m.y = H/2; m.vx = 295 * direction;
  m.vy = (m.a + m.b) % 2 ? -90 : 90;
  m.delay = 0.9; m.phase = 'serve';
}
export function beginMatch(): Match { const m = makeMatch(); serve(m, 1); return m; }
export function frame(m: Match): PongFrame {
  const { l,r,x,y,a,b,phase } = m; return { l,r,x,y,a,b,phase };
}
const between = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
export function isFrame(value: unknown): value is PongFrame {
  if (!value || typeof value !== 'object') return false;
  const s = value as Record<string, unknown>;
  return between(s.l,PAD/2,H-PAD/2) && between(s.r,PAD/2,H-PAD/2) &&
    between(s.x,-BALL,W+BALL) && between(s.y,BALL,H-BALL) &&
    between(s.a,0,WIN) && Number.isInteger(s.a) && between(s.b,0,WIN) && Number.isInteger(s.b) &&
    ['idle','serve','play','won'].some(p => p === s.phase);
}
export function advance(m: Match, elapsed: number, left: Direction, right: Direction) {
  if (m.phase === 'idle' || m.phase === 'won' || !Number.isFinite(elapsed)) return;
  let time = clamp(elapsed, 0, 0.08);
  // Cap each move below one ball radius even at maximum speed.
  while (time > 1e-8) {
    const dt = Math.min(time, 1/180); time -= dt;
    m.l = movePaddle(m.l, left, dt);
    m.r = movePaddle(m.r, right, dt);
    if (m.phase === 'serve') { m.delay -= dt; if (m.delay <= 0) m.phase = 'play'; continue; }
    const lastX = m.x;
    m.x += m.vx*dt; m.y += m.vy*dt;
    if (m.y < BALL) { m.y = BALL; m.vy = Math.abs(m.vy); }
    if (m.y > H-BALL) { m.y = H-BALL; m.vy = -Math.abs(m.vy); }
    const toLeft = m.vx < 0, face = toLeft ? FACE+BALL : W-FACE-BALL;
    const crosses = toLeft ? lastX >= face && m.x <= face : lastX <= face && m.x >= face;
    const offset = m.y - (toLeft ? m.l : m.r);
    if (crosses && Math.abs(offset) <= PAD/2+BALL) {
      const angle = clamp(offset/(PAD/2),-1,1)*Math.PI/3;
      const speed = Math.min(700,Math.hypot(m.vx,m.vy)*1.07);
      m.x = face; m.vx = (toLeft ? 1 : -1)*Math.cos(angle)*speed; m.vy = Math.sin(angle)*speed;
    }
    if (m.x < -BALL || m.x > W+BALL) {
      const missedLeft = m.x < 0;
      if (missedLeft) ++m.b; else ++m.a;
      if (Math.max(m.a,m.b) === WIN) {
        m.phase = 'won'; m.x = W/2; m.y = H/2; m.vx = m.vy = 0; return;
      }
      serve(m, missedLeft ? -1 : 1);
    }
  }
}
