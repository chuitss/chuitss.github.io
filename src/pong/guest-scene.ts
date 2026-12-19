import { BALL, FACE, W, type PongFrame } from './engine';

// The host samples at 25 Hz. Playout is delayed by one sample; never
// extrapolate a hit, a miss, or a score that hasn't arrived from the host.
const PLAYOUT_MS = 40;
const IMPACT_X = W - FACE - BALL;
const AUTHORITY_MARGIN = BALL * 2;
const BLEND_WIDTH = 80;
type Sample = { s: PongFrame; at: number };

export class GuestScene {
  private samples: Sample[] = [];
  private cached?: { source: PongFrame; r: number; shown: PongFrame };

  receive(s: PongFrame, at: number) {
    const last = this.samples.at(-1);
    // A score/serve/reset is a discontinuity, not a flight across the board.
    // After a prolonged gap the route is unknown (there may have been a
    // bounce); don't invent one by drawing a line between distant samples.
    if (!last || s.phase !== 'play' || last.s.phase !== 'play' ||
        s.a !== last.s.a || s.b !== last.s.b || at - last.at > 3 * PLAYOUT_MS ||
        Math.hypot(s.x-last.s.x, s.y-last.s.y) > 85) this.samples.length = 0;
    this.samples.push({ s, at });
    this.trim(at - PLAYOUT_MS);
  }

  private trim(cursor: number) {
    while (this.samples.length > 1 && this.samples[1].at <= cursor) this.samples.shift();
  }

  render(now: number, predictedR: number): PongFrame | undefined {
    const cursor = now - PLAYOUT_MS;
    this.trim(cursor);
    const [a,b] = this.samples;
    if (!a) return;
    let s = a.s;
    if (b && cursor > a.at) {
      const t = (cursor - a.at) / (b.at - a.at);
      const mix = (lo: number, hi: number) => lo + (hi - lo) * t;
      s = {...s, x:mix(s.x,b.s.x), y:mix(s.y,b.s.y), l:mix(s.l,b.s.l), r:mix(s.r,b.s.r)};
    }

    // Away from contact show the guest's instant input. As the ball nears
    // the local face, smoothly fade the prediction offset: ball and paddle
    // must share the same authoritative instant when judging a hit or miss.
    const u = s.phase === 'play'
      ? Math.min(1, Math.max(0, (IMPACT_X - AUTHORITY_MARGIN - s.x) / BLEND_WIDTH)) : 1;
    const r = u === 1 ? predictedR : s.r + (predictedR - s.r) * u * u * (3 - 2*u);
    if (r === s.r) return s;
    if (this.cached?.source === s && this.cached.r === r) return this.cached.shown;
    const shown = {...s,r};
    this.cached = {source:s,r,shown};
    return shown;
  }
}
