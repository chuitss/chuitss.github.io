import { H, movePaddle, clampPaddle, type Direction, type PongFrame } from './engine';

type Input = { t: 'input'; d: Direction; stamp: number };
const HEARTBEAT = 140;

// Only the guest's own paddle is predicted. The host still decides every hit and point.
export class GuestPaddle {
  y = H / 2;
  private active = false;
  private dir: Direction = 0;
  private at = 0;
  private changedAt = -Infinity;
  private sentAt = -Infinity;
  private correction = 0;

  tick(now: number) {
    const dt = Math.min(0.08, Math.max(0, (now - this.at) / 1000));
    this.at = Math.max(this.at, now);
    if (!this.active) return this.y;
    // Bound reconciliation below the paddle speed so a held direction never reverses.
    const ease = this.correction * -Math.expm1(-dt / 0.085);
    const step = Math.max(-120 * dt, Math.min(120 * dt, ease));
    this.correction -= step;
    this.y = clampPaddle(movePaddle(this.y, this.dir, dt) + step);
    return this.y;
  }

  input(d: Direction, now: number, send: (msg: Input) => void) {
    const changed = this.dir !== d;
    if (changed) {
      this.tick(now); // integrate the old direction up to the actual edge, even between paints
      this.dir = d;
      this.changedAt = now;
      this.correction = 0;
    }
    if (changed || now - this.sentAt >= HEARTBEAT) {
      this.sentAt = now;
      send({ t: 'input', d, stamp: now });
    }
  }

  receive(s: PongFrame, now: number, echo?: unknown, age?: unknown) {
    this.tick(now);
    const playing = s.phase === 'play' || s.phase === 'serve';
    if (!this.active || !playing) {
      this.y = s.r;
      this.correction = 0;
    } else if (typeof echo === 'number' && Number.isFinite(echo) &&
               typeof age === 'number' && Number.isFinite(age) && age >= 0) {
      // echo is in the guest's clock, age is a duration measured by the host.
      // Ignore snapshots from before our latest press/release instead of rewinding it.
      if (echo >= this.changedAt && echo <= now) {
        const lead = Math.min(0.25, Math.max(0, (now - echo - age) / 1000));
        this.correction = movePaddle(s.r, this.dir, lead) - this.y;
      }
    } else if (!this.dir && now - this.changedAt >= 150) {
      // A cached v1 host does not echo stamps. Settle at rest, not against a moving, stale sample.
      this.correction = s.r - this.y;
    }
    this.active = playing;
    return this.y;
  }
}
