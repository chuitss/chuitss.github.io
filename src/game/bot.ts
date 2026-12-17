import { findBfsNextCell, getCellCenter, worldToCell } from './maze';
import {
  hasLineOfSight,
  normalizeAngle,
  raycastWithRicochet,
  TANK_BARREL_LENGTH,
  TANK_RADIUS,
} from './physics';
import { ArenaState, BotMemory, PlayerInput, TankState } from './types';

export const BOT_ROUND_START_DELAY = 0.5;

function pointToSegmentDist(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function createInitialBotMemory(x: number, y: number): BotMemory {
  return {
    targetCellCol: 0,
    targetCellRow: 0,
    repathTimer: 0,
    strafeSign: 1,
    strafeTimer: 1.5,
    stuckCheckTimer: 0.6,
    lastX: x,
    lastY: y,
    unstuckTimer: 0,
    fireDelay: 0.25,
    aimAngle: null,
    aimHoldTimer: 0,
  };
}

function evaluateShotAngle(
  tank: TankState,
  angle: number,
  enemies: TankState[],
  state: ArenaState,
  maxBounces: number
): { hitsEnemy: boolean; hitsSelf: boolean; distance: number } {
  const muzzleX = tank.x + Math.cos(angle) * (TANK_BARREL_LENGTH + 2);
  const muzzleY = tank.y + Math.sin(angle) * (TANK_BARREL_LENGTH + 2);
  const segments = raycastWithRicochet(
    muzzleX,
    muzzleY,
    angle,
    420,
    state.maze.walls,
    state.maze.width,
    state.maze.height,
    maxBounces
  );

  let traveled = 0;
  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    const seg = segments[sIdx];
    const segLen = Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1);

    // Avoid firing straight into a wall less than 26px away
    if (sIdx === 0 && segLen < 26) {
      return { hitsEnemy: false, hitsSelf: true, distance: traveled + segLen };
    }

    // Check self-hit on bounced segments
    if (sIdx > 0 && pointToSegmentDist(tank.x, tank.y, seg.x1, seg.y1, seg.x2, seg.y2) < TANK_RADIUS + 10) {
      return { hitsEnemy: false, hitsSelf: true, distance: traveled + segLen };
    }

    // Check enemy hit on this segment
    for (const enemy of enemies) {
      if (pointToSegmentDist(enemy.x, enemy.y, seg.x1, seg.y1, seg.x2, seg.y2) < TANK_RADIUS + 5) {
        return { hitsEnemy: true, hitsSelf: false, distance: traveled + segLen * 0.5 };
      }
    }

    traveled += segLen;
  }

  return { hitsEnemy: false, hitsSelf: false, distance: traveled };
}

function findRicochetBankAngle(
  tank: TankState,
  enemies: TankState[],
  state: ArenaState
): number | null {
  const nearest = enemies[0];
  const baseToEnemy = Math.atan2(nearest.y - tank.y, nearest.x - tank.x);
  // Test candidate offsets around enemy direction + cardinal/diagonal wall bounces
  const offsets = [
    0, 0.25, -0.25, 0.5, -0.5, 0.78, -0.78, 1.1, -1.1,
    1.57, -1.57, 2.1, -2.1, 2.6, -2.6, Math.PI,
  ];

  let bestAngle: number | null = null;
  let bestScore = Infinity;

  for (const off of offsets) {
    const cand = normalizeAngle(baseToEnemy + off);
    const res = evaluateShotAngle(tank, cand, enemies, state, 2);
    if (res.hitsEnemy && !res.hitsSelf) {
      const turnPenalty = Math.abs(normalizeAngle(cand - tank.angle)) * 45;
      const score = res.distance + turnPenalty;
      if (score < bestScore) {
        bestScore = score;
        bestAngle = cand;
      }
    }
  }

  return bestAngle;
}

export function computeBotInput(tank: TankState, state: ArenaState, dt: number): PlayerInput {
  const input: PlayerInput = {
    forward: false,
    backward: false,
    left: false,
    right: false,
    fireJustPressed: false,
    fireHeld: false,
  };

  if (!tank.alive) return input;

  // Wait 0.5s at the beginning of each new round before acting
  if (state.roundTime < BOT_ROUND_START_DELAY) {
    return input;
  }

  if (!tank.botMemory) {
    tank.botMemory = createInitialBotMemory(tank.x, tank.y);
  }
  const mem = tank.botMemory;

  // 1. Piloting an active guided missile
  if (tank.activeMissileId !== null) {
    const missile = state.projectiles.find((p) => p.id === tank.activeMissileId);
    if (missile) {
      const enemies = state.tanks.filter((t) => t.alive && t.id !== tank.id);
      if (enemies.length > 0) {
        enemies.sort(
          (a, b) =>
            Math.hypot(a.x - missile.x, a.y - missile.y) -
            Math.hypot(b.x - missile.x, b.y - missile.y)
        );
        const nearest = enemies[0];
        const distToEnemy = Math.hypot(nearest.x - missile.x, nearest.y - missile.y);
        const distToSelf = Math.hypot(tank.x - missile.x, tank.y - missile.y);
        const safeSelf = distToSelf > missile.blastRadius + 8 || tank.shieldTimer > 0.5;

        // Manual detonation when enemy is inside blast radius (and bot is safe)
        if (distToEnemy <= missile.blastRadius * 0.88 && safeSelf) {
          input.fireJustPressed = true;
          return input;
        }

        const mCell = worldToCell(state.maze, missile.x, missile.y);
        const eCell = worldToCell(state.maze, nearest.x, nearest.y);
        const directMissileLos = hasLineOfSight(
          missile.x,
          missile.y,
          nearest.x,
          nearest.y,
          state.maze.walls
        );

        let waypoint: { x: number; y: number };
        if (directMissileLos) {
          waypoint = { x: nearest.x, y: nearest.y };
        } else {
          const nextCell = findBfsNextCell(state.maze, mCell.col, mCell.row, eCell.col, eCell.row);
          const centerCurr = getCellCenter(state.maze, mCell.col, mCell.row);
          // Steer toward current cell center first if far off-center to avoid clipping corner walls
          const distFromCenter = Math.hypot(missile.x - centerCurr.x, missile.y - centerCurr.y);
          if (
            distFromCenter > state.maze.cellSize * 0.28 &&
            !hasLineOfSight(
              missile.x,
              missile.y,
              getCellCenter(state.maze, nextCell.col, nextCell.row).x,
              getCellCenter(state.maze, nextCell.col, nextCell.row).y,
              state.maze.walls
            )
          ) {
            waypoint = centerCurr;
          } else {
            waypoint = getCellCenter(state.maze, nextCell.col, nextCell.row);
          }
        }

        const desiredAngle = Math.atan2(waypoint.y - missile.y, waypoint.x - missile.x);
        const diff = normalizeAngle(desiredAngle - missile.angle);
        if (diff > 0.06) input.right = true;
        else if (diff < -0.06) input.left = true;
      }
      return input;
    }
  }

  mem.repathTimer -= dt;
  mem.strafeTimer -= dt;
  mem.fireDelay -= dt;
  mem.stuckCheckTimer -= dt;
  if (mem.unstuckTimer > 0) mem.unstuckTimer -= dt;
  if (mem.aimHoldTimer && mem.aimHoldTimer > 0) {
    mem.aimHoldTimer = Math.max(0, mem.aimHoldTimer - dt);
    if (mem.aimHoldTimer === 0) mem.aimAngle = null;
  }

  if (mem.stuckCheckTimer <= 0) {
    const moved = Math.hypot(tank.x - mem.lastX, tank.y - mem.lastY);
    mem.lastX = tank.x;
    mem.lastY = tank.y;
    mem.stuckCheckTimer = 0.65;
    if (moved < 8 && mem.unstuckTimer <= 0) {
      mem.unstuckTimer = 0.45;
      mem.strafeSign = -mem.strafeSign;
    }
  }

  const enemies = state.tanks.filter((t) => t.alive && t.id !== tank.id);
  if (enemies.length === 0) return input;

  enemies.sort(
    (a, b) => Math.hypot(a.x - tank.x, a.y - tank.y) - Math.hypot(b.x - tank.x, b.y - tank.y)
  );
  const targetEnemy = enemies[0];
  const distToEnemy = Math.hypot(targetEnemy.x - tank.x, targetEnemy.y - tank.y);
  const hasShield = tank.shieldTimer > 1.5;

  // 2. Incoming projectile & ricochet threat detection
  let threatOriginX = 0;
  let threatOriginY = 0;
  let hasThreat = false;
  if (!hasShield || state.projectiles.some((p) => p.kind === 'missile')) {
    for (const p of state.projectiles) {
      if (p.ownerId === tank.id && p.age < 0.28 && p.bounces === 0) continue;
      const d = Math.hypot(p.x - tank.x, p.y - tank.y);
      if (d > 220) continue;

      if (p.kind === 'missile') {
        if (d < 165) {
          hasThreat = true;
          threatOriginX = p.x;
          threatOriginY = p.y;
          break;
        }
        continue;
      }

      // Trace bullet's upcoming direct path + 1 ricochet bounce
      const pAngle = Math.atan2(p.vy, p.vx);
      const previewSegs = raycastWithRicochet(
        p.x,
        p.y,
        pAngle,
        210,
        state.maze.walls,
        state.maze.width,
        state.maze.height,
        1
      );
      for (const seg of previewSegs) {
        const closest = pointToSegmentDist(tank.x, tank.y, seg.x1, seg.y1, seg.x2, seg.y2);
        if (closest < TANK_RADIUS + p.radius + 14) {
          hasThreat = true;
          threatOriginX = seg.x1;
          threatOriginY = seg.y1;
          break;
        }
      }
      if (hasThreat) break;
    }
  }

  // 3. Evaluate firing: Direct LOS, Guided Missile corridor launch, or 1-2 bounce Ricochet bank shot
  let wantsToShoot = false;
  let wantsContinuousFire = false;
  let aimTargetAngle: number | null = null;

  const directLos = hasLineOfSight(tank.x, tank.y, targetEnemy.x, targetEnemy.y, state.maze.walls);

  if (tank.weapon === 'missile') {
    // Launch guided missile toward open corridor leading to enemy (with safe wall clearance)
    const myCell = worldToCell(state.maze, tank.x, tank.y);
    const eCell = worldToCell(state.maze, targetEnemy.x, targetEnemy.y);
    const next = findBfsNextCell(state.maze, myCell.col, myCell.row, eCell.col, eCell.row);
    const launchPoint = directLos
      ? { x: targetEnemy.x, y: targetEnemy.y }
      : getCellCenter(state.maze, next.col, next.row);
    aimTargetAngle = Math.atan2(launchPoint.y - tank.y, launchPoint.x - tank.x);

    const diff = Math.abs(normalizeAngle(aimTargetAngle - tank.angle));
    const safeClearance = hasLineOfSight(
      tank.x,
      tank.y,
      tank.x + Math.cos(tank.angle) * 46,
      tank.y + Math.sin(tank.angle) * 46,
      state.maze.walls
    );
    if (diff < 0.25 && safeClearance && distToEnemy > 52 && mem.fireDelay <= 0) {
      wantsToShoot = true;
    }
  } else if (directLos && distToEnemy < 500) {
    aimTargetAngle = Math.atan2(targetEnemy.y - tank.y, targetEnemy.x - tank.x);
    const angleDiff = Math.abs(normalizeAngle(aimTargetAngle - tank.angle));
    const tol = tank.weapon === 'minigun' ? 0.28 : 0.2;
    if (angleDiff < tol && mem.fireDelay <= 0) {
      wantsToShoot = true;
      if (tank.weapon === 'minigun') wantsContinuousFire = true;
    }
  } else {
    // Check current barrel ricochet first, then search for a smart bank shot
    const currentCheck = evaluateShotAngle(tank, tank.angle, enemies, state, 2);
    if (currentCheck.hitsEnemy && !currentCheck.hitsSelf && mem.fireDelay <= 0) {
      wantsToShoot = true;
      if (tank.weapon === 'minigun') wantsContinuousFire = true;
    } else if (mem.repathTimer <= 0 || !mem.aimAngle) {
      const bank = findRicochetBankAngle(tank, enemies, state);
      if (bank !== null) {
        mem.aimAngle = bank;
        mem.aimHoldTimer = 0.65;
      }
    }
    if (mem.aimAngle !== null && mem.aimAngle !== undefined) {
      aimTargetAngle = mem.aimAngle;
      const diff = Math.abs(normalizeAngle(mem.aimAngle - tank.angle));
      if (diff < 0.14 && mem.fireDelay <= 0) {
        const recheck = evaluateShotAngle(tank, tank.angle, enemies, state, 2);
        if (recheck.hitsEnemy && !recheck.hitsSelf) {
          wantsToShoot = true;
          if (tank.weapon === 'minigun') wantsContinuousFire = true;
        }
      }
    }
  }

  // 4. Destination planning: Power-up seeking vs Enemy pursuit
  let goalX = targetEnemy.x;
  let goalY = targetEnemy.y;
  let seekingPowerup = false;

  if (state.powerups.length > 0) {
    let bestScore = Infinity;
    let bestPw = state.powerups[0];
    for (const pw of state.powerups) {
      // Skip shield if already shielded for > 5s; skip weapon if already carrying special weapon
      if (pw.type === 'shield' && tank.shieldTimer > 5) continue;
      if (pw.type !== 'shield' && tank.weapon !== 'standard') continue;

      const d = Math.hypot(pw.x - tank.x, pw.y - tank.y);
      const priorityWeight = pw.type === 'shield' ? 0.85 : 0.9;
      if (d * priorityWeight < bestScore) {
        bestScore = d * priorityWeight;
        bestPw = pw;
      }
    }
    if (bestScore < distToEnemy * 1.15 || bestScore < 260) {
      goalX = bestPw.x;
      goalY = bestPw.y;
      seekingPowerup = true;
    }
  }

  const myCell = worldToCell(state.maze, tank.x, tank.y);
  const goalCell = worldToCell(state.maze, goalX, goalY);

  if (mem.repathTimer <= 0 || (myCell.col === mem.targetCellCol && myCell.row === mem.targetCellRow)) {
    const next = findBfsNextCell(state.maze, myCell.col, myCell.row, goalCell.col, goalCell.row);
    mem.targetCellCol = next.col;
    mem.targetCellRow = next.row;
    mem.repathTimer = 0.24;
  }

  const waypoint =
    myCell.col === goalCell.col && myCell.row === goalCell.row
      ? { x: goalX, y: goalY }
      : getCellCenter(state.maze, mem.targetCellCol, mem.targetCellRow);

  if (mem.unstuckTimer > 0) {
    input.backward = true;
    if (mem.strafeSign > 0) input.right = true;
    else input.left = true;
    return input;
  }

  if (hasThreat) {
    const awayAngle = Math.atan2(tank.y - threatOriginY, tank.x - threatOriginX);
    const dodgeAngle = normalizeAngle(awayAngle + mem.strafeSign * (Math.PI * 0.42));
    const diff = normalizeAngle(dodgeAngle - tank.angle);
    if (Math.abs(diff) > Math.PI * 0.65) {
      input.backward = true;
    } else {
      input.forward = true;
      if (diff > 0.1) input.right = true;
      else if (diff < -0.1) input.left = true;
    }
    if (wantsToShoot) {
      const safeBarrel = hasLineOfSight(
        tank.x,
        tank.y,
        tank.x + Math.cos(tank.angle) * 28,
        tank.y + Math.sin(tank.angle) * 28,
        state.maze.walls
      );
      if (safeBarrel) {
        input.fireJustPressed = true;
        input.fireHeld = wantsContinuousFire;
        mem.fireDelay = tank.weapon === 'minigun' ? 0.08 : 0.36;
      }
    }
    return input;
  }

  // Decide steering angle: prioritize aim if lining up a direct/bank shot, else follow BFS path
  const shouldAim =
    aimTargetAngle !== null &&
    !seekingPowerup &&
    (directLos || (mem.aimAngle !== null && mem.aimAngle !== undefined));

  const navAngle = shouldAim
    ? aimTargetAngle!
    : Math.atan2(waypoint.y - tank.y, waypoint.x - tank.x);

  const angleError = normalizeAngle(navAngle - tank.angle);
  if (angleError > 0.08) input.right = true;
  else if (angleError < -0.08) input.left = true;

  if (shouldAim) {
    // When shielded, push closer; otherwise keep tactical spacing
    const minSpacing = hasShield ? 48 : 95;
    if (directLos && distToEnemy > minSpacing && Math.abs(angleError) < 0.6) {
      input.forward = true;
    } else if (directLos && distToEnemy < minSpacing - 20 && !hasShield) {
      input.backward = true;
    }
  } else {
    if (Math.abs(angleError) < 0.8) {
      input.forward = true;
    } else if (Math.abs(angleError) > 2.35 && distToEnemy < 160) {
      input.backward = true;
    }
  }

  if (wantsToShoot) {
    const safeBarrel = hasLineOfSight(
      tank.x,
      tank.y,
      tank.x + Math.cos(tank.angle) * 26,
      tank.y + Math.sin(tank.angle) * 26,
      state.maze.walls
    );
    if (safeBarrel) {
      input.fireJustPressed = true;
      input.fireHeld = wantsContinuousFire;
      mem.fireDelay = tank.weapon === 'minigun' ? 0.08 : 0.38;
    }
  }

  return input;
}
