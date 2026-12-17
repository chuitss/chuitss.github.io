import { ProjectileState, TankState, WallRect } from './types';

export const TANK_RADIUS = 15;
export const TANK_BARREL_LENGTH = 21;

export function normalizeAngle(a: number): number {
  let angle = a % (Math.PI * 2);
  if (angle > Math.PI) angle -= Math.PI * 2;
  if (angle < -Math.PI) angle += Math.PI * 2;
  return angle;
}

export function circleIntersectsRect(cx: number, cy: number, r: number, rect: WallRect): boolean {
  const closestX = Math.max(rect.x, Math.min(cx, rect.x + rect.w));
  const closestY = Math.max(rect.y, Math.min(cy, rect.y + rect.h));
  const dx = cx - closestX;
  const dy = cy - closestY;
  return dx * dx + dy * dy < r * r;
}

export function resolveCircleWallCollisions(
  x: number,
  y: number,
  radius: number,
  walls: WallRect[],
  arenaW: number,
  arenaH: number
): { x: number; y: number; collided: boolean } {
  let px = Math.max(radius, Math.min(arenaW - radius, x));
  let py = Math.max(radius, Math.min(arenaH - radius, y));
  let collided = false;

  // Two relaxation passes prevent corner jitter when wedged between two walls
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < walls.length; i++) {
      const rect = walls[i];
      const closestX = Math.max(rect.x, Math.min(px, rect.x + rect.w));
      const closestY = Math.max(rect.y, Math.min(py, rect.y + rect.h));
      const dx = px - closestX;
      const dy = py - closestY;
      const distSq = dx * dx + dy * dy;

      if (distSq < radius * radius) {
        collided = true;
        if (distSq > 1e-6) {
          const dist = Math.sqrt(distSq);
          const overlap = radius - dist;
          px += (dx / dist) * overlap;
          py += (dy / dist) * overlap;
        } else {
          // Center inside rect: push out along nearest edge
          const leftPen = px - rect.x;
          const rightPen = rect.x + rect.w - px;
          const topPen = py - rect.y;
          const bottomPen = rect.y + rect.h - py;
          const minPen = Math.min(leftPen, rightPen, topPen, bottomPen);
          if (minPen === leftPen) px = rect.x - radius;
          else if (minPen === rightPen) px = rect.x + rect.w + radius;
          else if (minPen === topPen) py = rect.y - radius;
          else py = rect.y + rect.h + radius;
        }
      }
    }
  }

  return { x: px, y: py, collided };
}

export interface ProjectileStepResult {
  bounced: boolean;
  bouncePoint: { x: number; y: number } | null;
  hitWallAndExplode: boolean;
}

export function stepProjectileMove(
  proj: ProjectileState,
  dt: number,
  walls: WallRect[],
  arenaW: number,
  arenaH: number
): ProjectileStepResult {
  const totalDx = proj.vx * dt;
  const totalDy = proj.vy * dt;
  const dist = Math.hypot(totalDx, totalDy);
  const maxSubStep = 2.5;
  const steps = Math.max(1, Math.ceil(dist / maxSubStep));
  const stepDt = dt / steps;

  let bounced = false;
  let bouncePoint: { x: number; y: number } | null = null;
  let hitWallAndExplode = false;

  for (let s = 0; s < steps; s++) {
    const stepX = proj.vx * stepDt;
    const stepY = proj.vy * stepDt;

    // Guided missile never ricochets: explodes immediately on any wall contact
    if (proj.kind === 'missile') {
      const nextX = proj.x + stepX;
      const nextY = proj.y + stepY;
      let hit =
        nextX - proj.radius <= 0 ||
        nextX + proj.radius >= arenaW ||
        nextY - proj.radius <= 0 ||
        nextY + proj.radius >= arenaH;

      if (!hit) {
        for (let i = 0; i < walls.length; i++) {
          if (circleIntersectsRect(nextX, nextY, proj.radius, walls[i])) {
            hit = true;
            break;
          }
        }
      }

      if (hit) {
        hitWallAndExplode = true;
        break;
      }

      proj.x = nextX;
      proj.y = nextY;
      continue;
    }

    // Standard & Minigun shells: axis-separated substep for clean wall reflections
    let hitX = false;
    const tryX = proj.x + stepX;
    if (tryX - proj.radius < 0 || tryX + proj.radius > arenaW) {
      hitX = true;
    } else {
      for (let i = 0; i < walls.length; i++) {
        if (circleIntersectsRect(tryX, proj.y, proj.radius, walls[i])) {
          hitX = true;
          break;
        }
      }
    }

    if (hitX) {
      proj.vx = -proj.vx;
      proj.bounces += 1;
      bounced = true;
      bouncePoint = { x: proj.x, y: proj.y };
    } else {
      proj.x = tryX;
    }

    let hitY = false;
    const tryY = proj.y + stepY;
    if (tryY - proj.radius < 0 || tryY + proj.radius > arenaH) {
      hitY = true;
    } else {
      for (let i = 0; i < walls.length; i++) {
        if (circleIntersectsRect(proj.x, tryY, proj.radius, walls[i])) {
          hitY = true;
          break;
        }
      }
    }

    if (hitY) {
      proj.vy = -proj.vy;
      proj.bounces += 1;
      bounced = true;
      bouncePoint = { x: proj.x, y: proj.y };
    } else {
      proj.y = tryY;
    }

    proj.angle = Math.atan2(proj.vy, proj.vx);
  }

  return { bounced, bouncePoint, hitWallAndExplode };
}

export function checkProjectileTankHit(proj: ProjectileState, tank: TankState): boolean {
  if (!tank.alive) return false;
  // Brief barrel-clearance grace so the shell doesn't kill the shooter at the muzzle on frame 0
  if (proj.ownerId === tank.id && proj.bounces === 0) {
    const minSelfAge = proj.kind === 'missile' ? 0.25 : 0.14;
    if (proj.age < minSelfAge) return false;
  }
  const hitDist = proj.radius + TANK_RADIUS - 1.5;
  const dx = proj.x - tank.x;
  const dy = proj.y - tank.y;
  return dx * dx + dy * dy <= hitDist * hitDist;
}

function segmentIntersectsRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  rect: WallRect
): boolean {
  const dx = x2 - x1;
  const dy = y2 - y1;
  let t0 = 0;
  let t1 = 1;

  const p = [-dx, dx, -dy, dy];
  const q = [x1 - rect.x, rect.x + rect.w - x1, y1 - rect.y, rect.y + rect.h - y1];

  for (let i = 0; i < 4; i++) {
    if (Math.abs(p[i]) < 1e-8) {
      if (q[i] < 0) return false;
    } else {
      const t = q[i] / p[i];
      if (p[i] < 0) {
        if (t > t1) return false;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return false;
        if (t < t1) t1 = t;
      }
    }
  }
  return t0 <= t1;
}

export function hasLineOfSight(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  walls: WallRect[]
): boolean {
  for (let i = 0; i < walls.length; i++) {
    if (segmentIntersectsRect(x1, y1, x2, y2, walls[i])) {
      return false;
    }
  }
  return true;
}

export function raycastWithRicochet(
  startX: number,
  startY: number,
  angle: number,
  maxDist: number,
  walls: WallRect[],
  arenaW: number,
  arenaH: number,
  maxBounces = 1
): Array<{ x1: number; y1: number; x2: number; y2: number }> {
  const segments: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  let x = startX;
  let y = startY;
  let vx = Math.cos(angle);
  let vy = Math.sin(angle);
  let remaining = maxDist;
  const step = 4;

  for (let b = 0; b <= maxBounces && remaining > 0; b++) {
    const segStartX = x;
    const segStartY = y;
    let bouncedHere = false;

    while (remaining > 0) {
      const nextX = x + vx * step;
      const nextY = y + vy * step;
      remaining -= step;

      let hitX = nextX < 2 || nextX > arenaW - 2;
      let hitY = nextY < 2 || nextY > arenaH - 2;

      if (!hitX) {
        for (let i = 0; i < walls.length; i++) {
          if (circleIntersectsRect(nextX, y, 2.5, walls[i])) {
            hitX = true;
            break;
          }
        }
      }
      if (!hitY) {
        for (let i = 0; i < walls.length; i++) {
          if (circleIntersectsRect(x, nextY, 2.5, walls[i])) {
            hitY = true;
            break;
          }
        }
      }

      if (hitX || hitY) {
        segments.push({ x1: segStartX, y1: segStartY, x2: x, y2: y });
        if (hitX) vx = -vx;
        if (hitY) vy = -vy;
        bouncedHere = true;
        break;
      }

      x = nextX;
      y = nextY;
    }

    if (!bouncedHere) {
      segments.push({ x1: segStartX, y1: segStartY, x2: x, y2: y });
      break;
    }
  }

  return segments;
}
