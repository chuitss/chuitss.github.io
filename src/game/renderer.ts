import { TANK_BARREL_LENGTH, TANK_RADIUS } from './physics';
import { ArenaState, PowerupItem, ProjectileState, SimEvent, TANK_PALETTES, TankState } from './types';

interface Particle {
  active: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: string;
}

interface TreadMark {
  active: boolean;
  x: number;
  y: number;
  angle: number;
  life: number;
  maxLife: number;
}

interface Shockwave {
  active: boolean;
  x: number;
  y: number;
  maxRadius: number;
  life: number;
  maxLife: number;
  color: string;
}

const MAX_PARTICLES = 240;
const MAX_TREADS = 180;
const MAX_SHOCKWAVES = 16;

export class ArenaRenderer {
  private particles: Particle[] = Array.from({ length: MAX_PARTICLES }, () => ({
    active: false,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    life: 0,
    maxLife: 1,
    size: 2,
    color: '#fff',
  }));
  private particleCursor = 0;

  private treads: TreadMark[] = Array.from({ length: MAX_TREADS }, () => ({
    active: false,
    x: 0,
    y: 0,
    angle: 0,
    life: 0,
    maxLife: 1,
  }));
  private treadCursor = 0;

  private shockwaves: Shockwave[] = Array.from({ length: MAX_SHOCKWAVES }, () => ({
    active: false,
    x: 0,
    y: 0,
    maxRadius: 40,
    life: 0,
    maxLife: 0.35,
    color: '#F59E0B',
  }));
  private shockwaveCursor = 0;

  private trauma = 0;
  private lastTankPos = new Map<number, { x: number; y: number; distAccum: number }>();

  public resetEffects(): void {
    for (const p of this.particles) p.active = false;
    for (const t of this.treads) t.active = false;
    for (const s of this.shockwaves) s.active = false;
    this.trauma = 0;
    this.lastTankPos.clear();
  }

  private spawnParticle(x: number, y: number, vx: number, vy: number, life: number, size: number, color: string): void {
    const p = this.particles[this.particleCursor];
    this.particleCursor = (this.particleCursor + 1) % MAX_PARTICLES;
    p.active = true;
    p.x = x;
    p.y = y;
    p.vx = vx;
    p.vy = vy;
    p.life = life;
    p.maxLife = life;
    p.size = size;
    p.color = color;
  }

  private spawnShockwave(x: number, y: number, maxRadius: number, color: string, duration = 0.32): void {
    const s = this.shockwaves[this.shockwaveCursor];
    this.shockwaveCursor = (this.shockwaveCursor + 1) % MAX_SHOCKWAVES;
    s.active = true;
    s.x = x;
    s.y = y;
    s.maxRadius = maxRadius;
    s.life = duration;
    s.maxLife = duration;
    s.color = color;
  }

  private spawnTread(x: number, y: number, angle: number): void {
    const t = this.treads[this.treadCursor];
    this.treadCursor = (this.treadCursor + 1) % MAX_TREADS;
    t.active = true;
    t.x = x;
    t.y = y;
    t.angle = angle;
    t.life = 4.5;
    t.maxLife = 4.5;
  }

  public ingestEvents(events: SimEvent[]): void {
    for (const ev of events) {
      if (ev.type === 'shoot') {
        const count = ev.weapon === 'minigun' ? 3 : 6;
        const speed = ev.weapon === 'minigun' ? 110 : 140;
        const color = ev.weapon === 'missile' ? '#F43F5E' : '#FDE68A';
        for (let i = 0; i < count; i++) {
          const a = ev.angle + (Math.random() - 0.5) * 0.7;
          const v = speed * (0.4 + Math.random() * 0.7);
          this.spawnParticle(ev.x, ev.y, Math.cos(a) * v, Math.sin(a) * v, 0.16 + Math.random() * 0.1, 2.2, color);
        }
        this.trauma = Math.min(1, this.trauma + (ev.weapon === 'minigun' ? 0.04 : 0.12));
      } else if (ev.type === 'ricochet') {
        for (let i = 0; i < 5; i++) {
          const a = Math.random() * Math.PI * 2;
          const v = 50 + Math.random() * 90;
          this.spawnParticle(ev.x, ev.y, Math.cos(a) * v, Math.sin(a) * v, 0.18, 1.8, '#FBBF24');
        }
      } else if (ev.type === 'shield_pickup' || ev.type === 'powerup_pickup') {
        const color =
          ev.type === 'shield_pickup' ? '#38BDF8' : ev.powerup === 'minigun' ? '#F59E0B' : '#F43F5E';
        this.spawnShockwave(ev.x, ev.y, 34, color, 0.28);
        for (let i = 0; i < 10; i++) {
          const a = (i / 10) * Math.PI * 2;
          this.spawnParticle(ev.x, ev.y, Math.cos(a) * 90, Math.sin(a) * 90, 0.3, 2.4, color);
        }
      } else if (ev.type === 'shield_break') {
        this.trauma = Math.min(1, this.trauma + 0.38);
        this.spawnShockwave(ev.x, ev.y, 44, '#38BDF8', 0.3);
        for (let i = 0; i < 16; i++) {
          const a = (i / 16) * Math.PI * 2 + Math.random() * 0.2;
          const v = 70 + Math.random() * 140;
          this.spawnParticle(ev.x, ev.y, Math.cos(a) * v, Math.sin(a) * v, 0.35, 3.0, '#7DD3FC');
        }
      } else if (ev.type === 'tank_destroyed') {
        this.trauma = Math.min(1, this.trauma + 0.65);
        const palette = TANK_PALETTES[ev.tankId] ?? TANK_PALETTES[0];
        this.spawnShockwave(ev.x, ev.y, 56, '#FB923C', 0.38);
        for (let i = 0; i < 24; i++) {
          const a = Math.random() * Math.PI * 2;
          const v = 50 + Math.random() * 210;
          const col = i % 3 === 0 ? palette.hull : i % 2 === 0 ? '#FB923C' : '#FEF08A';
          this.spawnParticle(ev.x, ev.y, Math.cos(a) * v, Math.sin(a) * v, 0.35 + Math.random() * 0.3, 2.8 + Math.random() * 2.5, col);
        }
      } else if (ev.type === 'missile_explode') {
        this.trauma = Math.min(1, this.trauma + 0.6);
        this.spawnShockwave(ev.x, ev.y, ev.radius, '#F43F5E', 0.36);
        for (let i = 0; i < 22; i++) {
          const a = Math.random() * Math.PI * 2;
          const v = 60 + Math.random() * 190;
          const col = i % 2 === 0 ? '#FB7185' : '#FBBF24';
          this.spawnParticle(ev.x, ev.y, Math.cos(a) * v, Math.sin(a) * v, 0.32 + Math.random() * 0.22, 2.5 + Math.random() * 2.2, col);
        }
      }
    }
  }

  public updateEffects(state: ArenaState, dt: number): void {
    this.trauma = Math.max(0, this.trauma - dt * 1.9);

    for (const p of this.particles) {
      if (!p.active) continue;
      p.life -= dt;
      if (p.life <= 0) {
        p.active = false;
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= 0.94;
      p.vy *= 0.94;
    }

    for (const t of this.treads) {
      if (!t.active) continue;
      t.life -= dt;
      if (t.life <= 0) t.active = false;
    }

    for (const s of this.shockwaves) {
      if (!s.active) continue;
      s.life -= dt;
      if (s.life <= 0) s.active = false;
    }

    // Track tank travel distance for tread decals
    for (const tank of state.tanks) {
      if (!tank.alive) continue;
      const prev = this.lastTankPos.get(tank.id);
      if (!prev) {
        this.lastTankPos.set(tank.id, { x: tank.x, y: tank.y, distAccum: 0 });
      } else {
        const d = Math.hypot(tank.x - prev.x, tank.y - prev.y);
        prev.x = tank.x;
        prev.y = tank.y;
        prev.distAccum += d;
        if (prev.distAccum >= 11) {
          prev.distAccum = 0;
          this.spawnTread(tank.x, tank.y, tank.angle);
        }
      }
    }
  }

  public render(
    ctx: CanvasRenderingContext2D,
    canvasWidth: number,
    canvasHeight: number,
    state: ArenaState,
    timeSec: number,
    isAttractMode = false
  ): void {
    // Background slate void
    ctx.fillStyle = '#11151B';
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);

    const padX = isAttractMode ? 24 : 36;
    const padTop = isAttractMode ? 24 : 76;
    const padBottom = isAttractMode ? 24 : 32;
    const availW = Math.max(200, canvasWidth - padX * 2);
    const availH = Math.max(200, canvasHeight - padTop - padBottom);
    const scale = Math.min(availW / state.maze.width, availH / state.maze.height);

    const shakeMag = this.trauma * this.trauma * 9;
    const shakeX = shakeMag > 0.1 ? (Math.random() * 2 - 1) * shakeMag : 0;
    const shakeY = shakeMag > 0.1 ? (Math.random() * 2 - 1) * shakeMag : 0;

    const offsetX = (canvasWidth - state.maze.width * scale) * 0.5 + shakeX;
    const offsetY = padTop + (availH - state.maze.height * scale) * 0.5 + shakeY;

    ctx.save();
    ctx.translate(offsetX, offsetY);
    ctx.scale(scale, scale);

    // Arena floor
    ctx.fillStyle = '#1B212A';
    ctx.fillRect(0, 0, state.maze.width, state.maze.height);

    // Subtle concrete cell grid
    ctx.strokeStyle = '#222A35';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let c = 1; c < state.maze.cols; c++) {
      const x = c * state.maze.cellSize;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, state.maze.height);
    }
    for (let r = 1; r < state.maze.rows; r++) {
      const y = r * state.maze.cellSize;
      ctx.moveTo(0, y);
      ctx.lineTo(state.maze.width, y);
    }
    ctx.stroke();

    // Tread marks
    for (const tr of this.treads) {
      if (!tr.active) continue;
      const alpha = (tr.life / tr.maxLife) * 0.18;
      ctx.save();
      ctx.translate(tr.x, tr.y);
      ctx.rotate(tr.angle);
      ctx.fillStyle = `rgba(9, 12, 16, ${alpha.toFixed(3)})`;
      ctx.fillRect(-3, -12, 5, 4);
      ctx.fillRect(-3, 8, 5, 4);
      ctx.restore();
    }

    // Scorch marks
    for (const sc of state.scorchMarks) {
      const grad = ctx.createRadialGradient(sc.x, sc.y, 2, sc.x, sc.y, sc.radius);
      grad.addColorStop(0, `rgba(8, 10, 14, ${sc.alpha})`);
      grad.addColorStop(0.55, `rgba(24, 20, 18, ${sc.alpha * 0.5})`);
      grad.addColorStop(1, 'rgba(8, 10, 14, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(sc.x, sc.y, sc.radius, 0, Math.PI * 2);
      ctx.fill();
    }

    // Power-up crates
    for (const pw of state.powerups) {
      this.drawPowerup(ctx, pw, timeSec);
    }

    // Maze walls with subtle drop shadow and crisp beveled top edge
    ctx.fillStyle = 'rgba(0, 0, 0, 0.42)';
    for (const w of state.maze.walls) {
      ctx.fillRect(w.x + 2, w.y + 3, w.w, w.h);
    }
    for (const w of state.maze.walls) {
      ctx.fillStyle = '#475569';
      ctx.fillRect(w.x, w.y, w.w, w.h);
      ctx.fillStyle = '#64748B';
      ctx.fillRect(w.x, w.y, w.w, Math.min(2, w.h));
    }

    // Guided missile guidance link & blast preview
    for (const proj of state.projectiles) {
      if (proj.kind === 'missile') {
        const owner = state.tanks.find((t) => t.id === proj.ownerId);
        if (owner && owner.alive) {
          ctx.save();
          ctx.setLineDash([5, 5]);
          ctx.lineDashOffset = -timeSec * 30;
          ctx.strokeStyle = 'rgba(244, 63, 94, 0.42)';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(owner.x, owner.y);
          ctx.lineTo(proj.x, proj.y);
          ctx.stroke();
          ctx.restore();
        }
        // Subtle blast radius ring
        ctx.save();
        ctx.strokeStyle = 'rgba(244, 63, 94, 0.22)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(proj.x, proj.y, proj.blastRadius, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }

    // Projectiles
    for (const proj of state.projectiles) {
      this.drawProjectile(ctx, proj, timeSec);
    }

    // Tanks
    for (const tank of state.tanks) {
      this.drawTank(ctx, tank, timeSec);
    }

    // Shockwaves
    for (const sw of this.shockwaves) {
      if (!sw.active) continue;
      const progress = 1 - sw.life / sw.maxLife;
      const r = sw.maxRadius * (0.2 + 0.8 * progress);
      ctx.save();
      ctx.globalAlpha = 1 - progress;
      ctx.strokeStyle = sw.color;
      ctx.lineWidth = 3 * (1 - progress * 0.6);
      ctx.beginPath();
      ctx.arc(sw.x, sw.y, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Particles
    for (const p of this.particles) {
      if (!p.active) continue;
      ctx.save();
      ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    ctx.restore();
  }

  private drawPowerup(ctx: CanvasRenderingContext2D, pw: PowerupItem, timeSec: number): void {
    const bob = Math.sin(timeSec * 3.2 + pw.id) * 1.8;
    const x = pw.x;
    const y = pw.y + bob;
    const size = 24;
    const half = size / 2;

    const theme =
      pw.type === 'shield'
        ? { bg: '#0C4A6E', border: '#38BDF8', fg: '#E0F2FE' }
        : pw.type === 'minigun'
        ? { bg: '#78350F', border: '#F59E0B', fg: '#FEF3C7' }
        : { bg: '#881337', border: '#F43F5E', fg: '#FFE4E6' };

    ctx.save();
    ctx.translate(x, y);

    // Subtle pulsing pickup beacon ring
    const pulse = 0.25 + 0.15 * Math.sin(timeSec * 4 + pw.id);
    ctx.strokeStyle = theme.border;
    ctx.globalAlpha = pulse;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, 17 + Math.sin(timeSec * 4 + pw.id) * 1.5, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;

    // Shadow
    ctx.fillStyle = 'rgba(0,0,0,0.42)';
    ctx.fillRect(-half + 2, -half + 3, size, size);

    // Crate body
    ctx.fillStyle = theme.bg;
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(-half, -half, size, size, 5);
    ctx.fill();
    ctx.stroke();

    // Icon glyph
    ctx.strokeStyle = theme.fg;
    ctx.fillStyle = theme.fg;
    ctx.lineWidth = 2;
    if (pw.type === 'shield') {
      ctx.beginPath();
      ctx.moveTo(0, -7);
      ctx.lineTo(6, -4);
      ctx.lineTo(5, 3);
      ctx.lineTo(0, 7);
      ctx.lineTo(-5, 3);
      ctx.lineTo(-6, -4);
      ctx.closePath();
      ctx.stroke();
    } else if (pw.type === 'minigun') {
      // Three parallel rapid barrels
      ctx.fillRect(-6, -5, 12, 2.2);
      ctx.fillRect(-6, -1.1, 12, 2.2);
      ctx.fillRect(-6, 2.8, 12, 2.2);
    } else {
      // Guided missile silhouette
      ctx.beginPath();
      ctx.moveTo(7, 0);
      ctx.lineTo(1, -4);
      ctx.lineTo(-5, -4);
      ctx.lineTo(-3, 0);
      ctx.lineTo(-5, 4);
      ctx.lineTo(1, 4);
      ctx.closePath();
      ctx.fill();
    }

    ctx.restore();
  }

  private drawProjectile(ctx: CanvasRenderingContext2D, proj: ProjectileState, timeSec: number): void {
    const fade =
      proj.maxLifetime - proj.age < 0.8
        ? 0.4 + 0.6 * Math.abs(Math.sin(timeSec * 22))
        : 1;

    ctx.save();
    ctx.globalAlpha = fade;

    if (proj.kind === 'missile') {
      // Exhaust trail
      for (let i = 0; i < proj.trail.length; i++) {
        const pt = proj.trail[i];
        const ratio = (i + 1) / proj.trail.length;
        ctx.fillStyle = `rgba(251, 113, 133, ${(ratio * 0.45).toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 1.5 + ratio * 3.2, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.translate(proj.x, proj.y);
      ctx.rotate(proj.angle);
      // Missile body
      ctx.fillStyle = '#F43F5E';
      ctx.strokeStyle = '#FFF1F2';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(9, 0);
      ctx.lineTo(-4, -5);
      ctx.lineTo(-7, -3);
      ctx.lineTo(-7, 3);
      ctx.lineTo(-4, 5);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Thruster flame
      ctx.fillStyle = '#FDE047';
      ctx.beginPath();
      ctx.arc(-8, 0, 2.6 + Math.sin(timeSec * 45) * 0.8, 0, Math.PI * 2);
      ctx.fill();
    } else if (proj.kind === 'minigun') {
      ctx.translate(proj.x, proj.y);
      ctx.rotate(proj.angle);
      ctx.fillStyle = '#FCD34D';
      ctx.beginPath();
      ctx.roundRect(-4.5, -2.2, 9, 4.4, 2);
      ctx.fill();
    } else {
      // Standard ricochet shell
      ctx.fillStyle = 'rgba(0,0,0,0.4)';
      ctx.beginPath();
      ctx.arc(proj.x + 1.5, proj.y + 2, proj.radius, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#F8FAFC';
      ctx.strokeStyle = '#0F172A';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(proj.x, proj.y, proj.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    ctx.restore();
  }

  private drawTank(ctx: CanvasRenderingContext2D, tank: TankState, timeSec: number): void {
    if (!tank.alive) return;
    const palette = TANK_PALETTES[tank.id] ?? TANK_PALETTES[0];

    ctx.save();
    ctx.translate(tank.x, tank.y);

    // Shield energy dome
    if (tank.shieldTimer > 0) {
      const blink = tank.shieldTimer < 2.5 && Math.sin(timeSec * 18) < 0 ? 0.35 : 1;
      ctx.save();
      ctx.globalAlpha = blink;
      ctx.rotate(timeSec * 1.4);
      ctx.strokeStyle = '#38BDF8';
      ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      const shieldR = TANK_RADIUS + 7;
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        const px = Math.cos(a) * shieldR;
        const py = Math.sin(a) * shieldR;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // Active guided-missile RC ring
    if (tank.activeMissileId !== null) {
      ctx.save();
      ctx.strokeStyle = '#F43F5E';
      ctx.lineWidth = 1.8;
      ctx.setLineDash([4, 3]);
      ctx.rotate(-timeSec * 2.5);
      ctx.beginPath();
      ctx.arc(0, 0, TANK_RADIUS + 5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    ctx.rotate(tank.angle);

    // Drop shadow
    ctx.fillStyle = 'rgba(0, 0, 0, 0.42)';
    ctx.beginPath();
    ctx.roundRect(-14 + 2, -13 + 3, 28, 26, 4);
    ctx.fill();

    // Left & right tracks
    ctx.fillStyle = '#0F141B';
    ctx.fillRect(-14, -15, 28, 5);
    ctx.fillRect(-14, 10, 28, 5);

    ctx.fillStyle = '#2A3441';
    for (let tx = -12; tx <= 10; tx += 5) {
      ctx.fillRect(tx, -14.5, 2.5, 4);
      ctx.fillRect(tx, 10.5, 2.5, 4);
    }

    // Main chassis hull
    ctx.fillStyle = tank.hitFlash > 0 ? '#FFFFFF' : palette.hullDark;
    ctx.strokeStyle = '#0B0F14';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(-13, -11, 26, 22, 4);
    ctx.fill();
    ctx.stroke();

    // Top armor plate
    ctx.fillStyle = tank.hitFlash > 0 ? '#FFFFFF' : palette.hull;
    ctx.beginPath();
    ctx.roundRect(-10, -8.5, 20, 17, 3);
    ctx.fill();

    // Cannon barrel (with recoil offset)
    const barrelShift = -tank.recoil;
    if (tank.weapon === 'minigun') {
      ctx.fillStyle = '#D97706';
      ctx.strokeStyle = '#0B0F14';
      ctx.lineWidth = 1.2;
      ctx.fillRect(4 + barrelShift, -4.5, TANK_BARREL_LENGTH - 3, 3.2);
      ctx.strokeRect(4 + barrelShift, -4.5, TANK_BARREL_LENGTH - 3, 3.2);
      ctx.fillRect(4 + barrelShift, 1.3, TANK_BARREL_LENGTH - 3, 3.2);
      ctx.strokeRect(4 + barrelShift, 1.3, TANK_BARREL_LENGTH - 3, 3.2);
    } else if (tank.weapon === 'missile') {
      ctx.fillStyle = '#334155';
      ctx.strokeStyle = '#0B0F14';
      ctx.lineWidth = 1.4;
      ctx.fillRect(4 + barrelShift, -3.5, TANK_BARREL_LENGTH - 7, 7);
      ctx.strokeRect(4 + barrelShift, -3.5, TANK_BARREL_LENGTH - 7, 7);
      // Red missile nose
      ctx.fillStyle = '#F43F5E';
      ctx.beginPath();
      ctx.moveTo(TANK_BARREL_LENGTH + 3 + barrelShift, 0);
      ctx.lineTo(TANK_BARREL_LENGTH - 5 + barrelShift, -4.5);
      ctx.lineTo(TANK_BARREL_LENGTH - 5 + barrelShift, 4.5);
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.fillStyle = '#1E293B';
      ctx.strokeStyle = '#0B0F14';
      ctx.lineWidth = 1.4;
      ctx.fillRect(4 + barrelShift, -2.8, TANK_BARREL_LENGTH - 3, 5.6);
      ctx.strokeRect(4 + barrelShift, -2.8, TANK_BARREL_LENGTH - 3, 5.6);
    }

    // Turret dome
    ctx.fillStyle = tank.hitFlash > 0 ? '#FFFFFF' : palette.turret;
    ctx.strokeStyle = '#0B0F14';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, 7.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Un-rotate to draw crisp upright tank number badge (accessible non-hue cue)
    ctx.rotate(-tank.angle);
    ctx.fillStyle = '#0B0F14';
    ctx.font = '700 10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(tank.id + 1), 0, 0.5);

    ctx.restore();
  }
}
