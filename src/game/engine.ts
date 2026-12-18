import { computeBotInput, createInitialBotMemory } from './bot';
import { findSafePowerupCell, findSpawnPositions, generateMaze } from './maze';
import {
  checkProjectileTankHit,
  hasLineOfSight,
  normalizeAngle,
  resolveCircleWallCollisions,
  stepProjectileMove,
  TANK_BARREL_LENGTH,
  TANK_RADIUS,
} from './physics';
import {
  ArenaState,
  MapSizePreset,
  MatchConfig,
  PlayerInput,
  PowerupType,
  ProjectileState,
  TANK_PALETTES,
  TankState,
} from './types';

export const STANDARD_MAX_AMMO = 4;
export const STANDARD_FIRE_COOLDOWN = 0.12;
export const STANDARD_RELOAD_TIME = 1.75;
export const STANDARD_BULLET_SPEED = 230;
export const STANDARD_BULLET_RADIUS = 4.4;
export const STANDARD_BULLET_LIFETIME = 4.0;

export const MINIGUN_AMMO = 24;
export const MINIGUN_FIRE_COOLDOWN = 0.075;
export const MINIGUN_BULLET_SPEED = 320;
export const MINIGUN_BULLET_RADIUS = 2.5;
export const MINIGUN_BULLET_LIFETIME = 2.2;

export const MISSILE_SPEED = 235;
export const MISSILE_TURN_SPEED = 4.8;
export const MISSILE_RADIUS = 5.5;
export const MISSILE_BLAST_RADIUS = 54;
export const MISSILE_LIFETIME = 6.0;

export const SHIELD_DURATION = 10.0;
export const POWERUP_PICKUP_RADIUS = 16;
export const POWERUP_FIRST_SPAWN_DELAY = 4.5;
export const POWERUP_SPAWN_INTERVAL = 7.5;
export const MAX_ACTIVE_POWERUPS = 3;
export const POWERUP_MIN_TANK_DIST = 220;

export const TANK_FORWARD_SPEED = 158;
export const TANK_BACKWARD_SPEED = 112;
export const TANK_TURN_SPEED = 3.6;

export interface InputMap {
  [tankId: number]: PlayerInput & { fireHeld?: boolean };
}

export function createArenaState(
  config: MatchConfig,
  seed?: number,
  initialPhase: ArenaState['phase'] = 'playing'
): ArenaState {
  const activeSlots = config.slots.filter((s) => s.type !== 'empty');
  const maze = generateMaze(config.mapSize, seed);
  const spawns = findSpawnPositions(maze, activeSlots.length, seed ? seed + 7 : undefined);

  const tanks: TankState[] = activeSlots.map((slot, index) => {
    const sp = spawns[index];
    const palette = TANK_PALETTES[slot.id] ?? TANK_PALETTES[index % TANK_PALETTES.length];
    return {
      id: slot.id,
      label: slot.label || palette.name,
      isBot: slot.type === 'bot',
      x: sp.x,
      y: sp.y,
      angle: sp.angle,
      alive: true,
      score: 0,
      ammo: STANDARD_MAX_AMMO,
      maxAmmo: STANDARD_MAX_AMMO,
      reloadTimer: 0,
      fireCooldown: 0,
      weapon: 'standard',
      weaponAmmo: 0,
      shieldTimer: 0,
      invulnTimer: 0,
      recoil: 0,
      hitFlash: 0,
      activeMissileId: null,
      deathTimer: 0,
      botMemory: slot.type === 'bot' ? createInitialBotMemory(sp.x, sp.y) : undefined,
    };
  });

  return {
    phase: initialPhase,
    roundNumber: 1,
    targetScore: config.targetScore,
    mapSize: config.mapSize,
    maze,
    tanks,
    projectiles: [],
    powerups: [],
    scorchMarks: [],
    nextEntityId: 1,
    roundTime: 0,
    powerupSpawnTimer: POWERUP_FIRST_SPAWN_DELAY,
    roundEndTimer: -1,
    lastRoundWinnerId: null,
    matchWinnerId: null,
    hitstopTimer: 0,
    events: [],
  };
}

export function startNextRound(state: ArenaState, seed?: number, resetScores = false): ArenaState {
  const maze = generateMaze(state.mapSize, seed);
  const spawns = findSpawnPositions(maze, state.tanks.length, seed ? seed + 13 : undefined);

  state.phase = 'playing';
  state.roundNumber = resetScores ? 1 : state.roundNumber + 1;
  state.maze = maze;
  state.projectiles = [];
  state.powerups = [];
  state.scorchMarks = [];
  state.roundTime = 0;
  state.powerupSpawnTimer = POWERUP_FIRST_SPAWN_DELAY;
  state.roundEndTimer = -1;
  state.lastRoundWinnerId = null;
  if (resetScores) {
    state.matchWinnerId = null;
  }
  state.hitstopTimer = 0;
  state.events = [];

  state.tanks.forEach((tank, idx) => {
    const sp = spawns[idx];
    tank.x = sp.x;
    tank.y = sp.y;
    tank.angle = sp.angle;
    tank.alive = true;
    if (resetScores) tank.score = 0;
    tank.ammo = STANDARD_MAX_AMMO;
    tank.maxAmmo = STANDARD_MAX_AMMO;
    tank.reloadTimer = 0;
    tank.fireCooldown = 0;
    tank.weapon = 'standard';
    tank.weaponAmmo = 0;
    tank.shieldTimer = 0;
    tank.invulnTimer = 0;
    tank.recoil = 0;
    tank.hitFlash = 0;
    tank.activeMissileId = null;
    tank.deathTimer = 0;
    if (tank.isBot) {
      tank.botMemory = createInitialBotMemory(sp.x, sp.y);
    }
  });

  return state;
}

export function spawnPowerup(
  state: ArenaState,
  forcedType?: PowerupType,
  rng: () => number = Math.random
): boolean {
  if (state.powerups.length >= MAX_ACTIVE_POWERUPS) return false;
  const spot = findSafePowerupCell(
    state.maze,
    state.tanks,
    state.powerups,
    POWERUP_MIN_TANK_DIST,
    rng
  );
  if (!spot) return false;

  const types: PowerupType[] = ['shield', 'minigun', 'missile'];
  const type = forcedType ?? types[Math.floor(rng() * types.length)];

  state.powerups.push({
    id: state.nextEntityId++,
    type,
    x: spot.x,
    y: spot.y,
    col: spot.col,
    row: spot.row,
    age: 0,
  });
  return true;
}

function applyTankHit(state: ArenaState, tank: TankState): void {
  if (!tank.alive || tank.invulnTimer > 0) return;

  if (tank.shieldTimer > 0) {
    tank.shieldTimer = 0;
    tank.invulnTimer = 0.28;
    tank.hitFlash = 0.12;
    state.events.push({ type: 'shield_break', x: tank.x, y: tank.y, tankId: tank.id });
    return;
  }

  tank.alive = false;
  tank.hitFlash = 0.16;
  tank.deathTimer = 0.45;
  state.hitstopTimer = Math.max(state.hitstopTimer, 0.045);
  state.scorchMarks.push({ x: tank.x, y: tank.y, radius: 22, alpha: 0.75 });
  state.events.push({ type: 'tank_destroyed', x: tank.x, y: tank.y, tankId: tank.id });

  // If the destroyed tank was piloting a guided missile, detonate it immediately
  if (tank.activeMissileId !== null) {
    const idx = state.projectiles.findIndex((p) => p.id === tank.activeMissileId);
    tank.activeMissileId = null;
    if (idx !== -1) {
      const missile = state.projectiles[idx];
      state.projectiles.splice(idx, 1);
      detonateMissile(state, missile);
    }
  }
}

export function detonateMissile(state: ArenaState, missile: ProjectileState): void {
  const owner = state.tanks.find((t) => t.id === missile.ownerId);
  if (owner && owner.activeMissileId === missile.id) {
    owner.activeMissileId = null;
  }

  state.hitstopTimer = Math.max(state.hitstopTimer, 0.04);
  state.scorchMarks.push({ x: missile.x, y: missile.y, radius: missile.blastRadius * 0.65, alpha: 0.65 });
  state.events.push({
    type: 'missile_explode',
    x: missile.x,
    y: missile.y,
    radius: missile.blastRadius,
  });

  for (const tank of state.tanks) {
    if (!tank.alive) continue;
    const dist = Math.hypot(tank.x - missile.x, tank.y - missile.y);
    if (dist <= missile.blastRadius + TANK_RADIUS * 0.7) {
      // Allow direct contact hits even at wall edge, otherwise require blast LOS from impact point
      if (
        dist <= TANK_RADIUS + missile.radius + 6 ||
        hasLineOfSight(missile.x, missile.y, tank.x, tank.y, state.maze.walls)
      ) {
        applyTankHit(state, tank);
      }
    }
  }
}

function tryFireTank(
  state: ArenaState,
  tank: TankState,
  fireJustPressed: boolean,
  fireHeld: boolean,
  rng: () => number
): void {
  if (!tank.alive || tank.fireCooldown > 0) return;

  // If guiding a missile, pressing fire again detonates it manually
  if (tank.activeMissileId !== null) {
    if (fireJustPressed) {
      const idx = state.projectiles.findIndex((p) => p.id === tank.activeMissileId);
      if (idx !== -1 && state.projectiles[idx].age > 0.16) {
        const missile = state.projectiles[idx];
        state.projectiles.splice(idx, 1);
        detonateMissile(state, missile);
      }
    }
    return;
  }

  const muzzleX = tank.x + Math.cos(tank.angle) * TANK_BARREL_LENGTH;
  const muzzleY = tank.y + Math.sin(tank.angle) * TANK_BARREL_LENGTH;

  if (tank.weapon === 'missile') {
    if (!fireJustPressed) return;
    const projId = state.nextEntityId++;
    const missile: ProjectileState = {
      id: projId,
      ownerId: tank.id,
      kind: 'missile',
      x: muzzleX,
      y: muzzleY,
      vx: Math.cos(tank.angle) * MISSILE_SPEED,
      vy: Math.sin(tank.angle) * MISSILE_SPEED,
      angle: tank.angle,
      radius: MISSILE_RADIUS,
      age: 0,
      maxLifetime: MISSILE_LIFETIME,
      bounces: 0,
      blastRadius: MISSILE_BLAST_RADIUS,
      trail: [{ x: muzzleX, y: muzzleY }],
    };
    state.projectiles.push(missile);
    tank.activeMissileId = projId;
    tank.weaponAmmo -= 1;
    if (tank.weaponAmmo <= 0) {
      tank.weapon = 'standard';
      tank.weaponAmmo = 0;
    }
    tank.fireCooldown = 0.2;
    tank.recoil = 5;
    state.events.push({ type: 'shoot', weapon: 'missile', x: muzzleX, y: muzzleY, angle: tank.angle, tankId: tank.id });
    return;
  }

  if (tank.weapon === 'minigun') {
    if (!fireJustPressed && !fireHeld) return;
    if (tank.weaponAmmo <= 0) {
      tank.weapon = 'standard';
      return;
    }
    const spread = (rng() - 0.5) * 0.12;
    const shotAngle = tank.angle + spread;
    state.projectiles.push({
      id: state.nextEntityId++,
      ownerId: tank.id,
      kind: 'minigun',
      x: muzzleX,
      y: muzzleY,
      vx: Math.cos(shotAngle) * MINIGUN_BULLET_SPEED,
      vy: Math.sin(shotAngle) * MINIGUN_BULLET_SPEED,
      angle: shotAngle,
      radius: MINIGUN_BULLET_RADIUS,
      age: 0,
      maxLifetime: MINIGUN_BULLET_LIFETIME,
      bounces: 0,
      blastRadius: 0,
      trail: [],
    });
    tank.weaponAmmo -= 1;
    if (tank.weaponAmmo <= 0) {
      tank.weapon = 'standard';
      tank.weaponAmmo = 0;
    }
    tank.fireCooldown = MINIGUN_FIRE_COOLDOWN;
    tank.recoil = 2.2;
    state.events.push({ type: 'shoot', weapon: 'minigun', x: muzzleX, y: muzzleY, angle: shotAngle, tankId: tank.id });
    return;
  }

  // Standard 4-shell ricochet cannon
  if (!fireJustPressed) return;
  if (tank.ammo <= 0) return;

  state.projectiles.push({
    id: state.nextEntityId++,
    ownerId: tank.id,
    kind: 'standard',
    x: muzzleX,
    y: muzzleY,
    vx: Math.cos(tank.angle) * STANDARD_BULLET_SPEED,
    vy: Math.sin(tank.angle) * STANDARD_BULLET_SPEED,
    angle: tank.angle,
    radius: STANDARD_BULLET_RADIUS,
    age: 0,
    maxLifetime: STANDARD_BULLET_LIFETIME,
    bounces: 0,
    blastRadius: 0,
    trail: [],
  });
  tank.ammo -= 1;
  tank.fireCooldown = STANDARD_FIRE_COOLDOWN;
  tank.recoil = 4;
  state.events.push({ type: 'shoot', weapon: 'standard', x: muzzleX, y: muzzleY, angle: tank.angle, tankId: tank.id });
}

export function stepArena(
  state: ArenaState,
  humanInputs: InputMap,
  rawDt: number,
  rng: () => number = Math.random
): void {
  state.events = [];
  if (state.phase !== 'playing') return;

  const dt = Math.min(Math.max(rawDt, 0), 0.05);

  if (state.hitstopTimer > 0) {
    state.hitstopTimer = Math.max(0, state.hitstopTimer - dt);
    return;
  }

  state.roundTime += dt;

  // 1. Power-up spawning
  if (state.powerups.length < MAX_ACTIVE_POWERUPS) {
    state.powerupSpawnTimer -= dt;
    if (state.powerupSpawnTimer <= 0) {
      spawnPowerup(state, undefined, rng);
      state.powerupSpawnTimer = POWERUP_SPAWN_INTERVAL;
    }
  }
  for (const p of state.powerups) {
    p.age += dt;
  }

  // 2. Gather inputs (human + bot) & update tanks
  const resolvedInputs: Record<number, PlayerInput & { fireHeld?: boolean }> = {};
  for (const tank of state.tanks) {
    if (!tank.alive) {
      if (tank.deathTimer > 0) tank.deathTimer = Math.max(0, tank.deathTimer - dt);
      continue;
    }

    const inp = tank.isBot
      ? computeBotInput(tank, state, dt)
      : humanInputs[tank.id] ?? {
          forward: false,
          backward: false,
          left: false,
          right: false,
          fireJustPressed: false,
          fireHeld: false,
        };
    resolvedInputs[tank.id] = inp;

    if (tank.fireCooldown > 0) tank.fireCooldown = Math.max(0, tank.fireCooldown - dt);
    if (tank.invulnTimer > 0) tank.invulnTimer = Math.max(0, tank.invulnTimer - dt);
    if (tank.shieldTimer > 0) tank.shieldTimer = Math.max(0, tank.shieldTimer - dt);
    if (tank.recoil > 0) tank.recoil = Math.max(0, tank.recoil - dt * 18);
    if (tank.hitFlash > 0) tank.hitFlash = Math.max(0, tank.hitFlash - dt);

    // Continuous 4-shell recharge whenever below max capacity
    if (tank.ammo < tank.maxAmmo) {
      tank.reloadTimer += dt;
      while (tank.reloadTimer >= STANDARD_RELOAD_TIME && tank.ammo < tank.maxAmmo) {
        tank.ammo += 1;
        tank.reloadTimer -= STANDARD_RELOAD_TIME;
      }
      if (tank.ammo >= tank.maxAmmo) {
        tank.reloadTimer = 0;
      }
    } else {
      tank.reloadTimer = 0;
    }

    // If not actively guiding a missile, move and steer tank
    if (tank.activeMissileId === null) {
      let turnDir = 0;
      if (inp.left) turnDir -= 1;
      if (inp.right) turnDir += 1;
      tank.angle = normalizeAngle(tank.angle + turnDir * TANK_TURN_SPEED * dt);

      let moveSpeed = 0;
      if (inp.forward && !inp.backward) moveSpeed = TANK_FORWARD_SPEED;
      else if (inp.backward && !inp.forward) moveSpeed = -TANK_BACKWARD_SPEED;

      if (moveSpeed !== 0) {
        const nextX = tank.x + Math.cos(tank.angle) * moveSpeed * dt;
        const nextY = tank.y + Math.sin(tank.angle) * moveSpeed * dt;
        const resolved = resolveCircleWallCollisions(
          nextX,
          nextY,
          TANK_RADIUS,
          state.maze.walls,
          state.maze.width,
          state.maze.height
        );
        tank.x = resolved.x;
        tank.y = resolved.y;
      }
    }

    // Firing / Missile manual detonation
    tryFireTank(state, tank, inp.fireJustPressed, Boolean(inp.fireHeld), rng);

    // Power-up pickups
    for (let i = state.powerups.length - 1; i >= 0; i--) {
      const item = state.powerups[i];
      const dist = Math.hypot(tank.x - item.x, tank.y - item.y);
      if (dist <= TANK_RADIUS + POWERUP_PICKUP_RADIUS) {
        if (item.type === 'shield') {
          tank.shieldTimer = SHIELD_DURATION;
          state.events.push({ type: 'shield_pickup', x: item.x, y: item.y, tankId: tank.id });
        } else if (item.type === 'minigun') {
          tank.weapon = 'minigun';
          tank.weaponAmmo = MINIGUN_AMMO;
          tank.fireCooldown = 0;
          state.events.push({ type: 'powerup_pickup', powerup: 'minigun', x: item.x, y: item.y, tankId: tank.id });
        } else if (item.type === 'missile') {
          tank.weapon = 'missile';
          tank.weaponAmmo = 1;
          tank.fireCooldown = 0;
          state.events.push({ type: 'powerup_pickup', powerup: 'missile', x: item.x, y: item.y, tankId: tank.id });
        }
        state.powerups.splice(i, 1);
      }
    }
  }

  // Tank-vs-tank soft separation so two tanks don't completely overlap
  for (let i = 0; i < state.tanks.length; i++) {
    const a = state.tanks[i];
    if (!a.alive) continue;
    for (let j = i + 1; j < state.tanks.length; j++) {
      const b = state.tanks[j];
      if (!b.alive) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.hypot(dx, dy);
      const minDist = TANK_RADIUS * 2;
      if (dist > 1e-4 && dist < minDist) {
        const push = (minDist - dist) * 0.5;
        const nx = dx / dist;
        const ny = dy / dist;
        const resA = resolveCircleWallCollisions(a.x - nx * push, a.y - ny * push, TANK_RADIUS, state.maze.walls, state.maze.width, state.maze.height);
        const resB = resolveCircleWallCollisions(b.x + nx * push, b.y + ny * push, TANK_RADIUS, state.maze.walls, state.maze.width, state.maze.height);
        a.x = resA.x;
        a.y = resA.y;
        b.x = resB.x;
        b.y = resB.y;
      }
    }
  }

  // 3. Step projectiles & guided missiles
  for (let i = state.projectiles.length - 1; i >= 0; i--) {
    const proj = state.projectiles[i];
    proj.age += dt;

    if (proj.kind === 'missile') {
      const owner = state.tanks.find((t) => t.id === proj.ownerId);
      const ownerInput = owner ? resolvedInputs[owner.id] : undefined;
      if (owner && owner.alive && ownerInput) {
        let turn = 0;
        if (ownerInput.left) turn -= 1;
        if (ownerInput.right) turn += 1;
        if (turn !== 0) {
          proj.angle = normalizeAngle(proj.angle + turn * MISSILE_TURN_SPEED * dt);
          proj.vx = Math.cos(proj.angle) * MISSILE_SPEED;
          proj.vy = Math.sin(proj.angle) * MISSILE_SPEED;
        }
      }
      proj.trail.push({ x: proj.x, y: proj.y });
      if (proj.trail.length > 14) proj.trail.shift();
    }

    const moveRes = stepProjectileMove(
      proj,
      dt,
      state.maze.walls,
      state.maze.width,
      state.maze.height
    );

    if (moveRes.bounced && moveRes.bouncePoint) {
      state.events.push({ type: 'ricochet', x: moveRes.bouncePoint.x, y: moveRes.bouncePoint.y });
    }

    if (moveRes.hitWallAndExplode) {
      state.projectiles.splice(i, 1);
      detonateMissile(state, proj);
      continue;
    }

    if (proj.age >= proj.maxLifetime) {
      state.projectiles.splice(i, 1);
      if (proj.kind === 'missile') {
        detonateMissile(state, proj);
      }
      continue;
    }

    // Check collisions with tanks
    let consumed = false;
    for (const tank of state.tanks) {
      if (checkProjectileTankHit(proj, tank)) {
        state.projectiles.splice(i, 1);
        if (proj.kind === 'missile') {
          detonateMissile(state, proj);
        } else {
          applyTankHit(state, tank);
        }
        consumed = true;
        break;
      }
    }
    if (consumed) continue;
  }

  // 4. Round-end evaluation with brief simultaneous-kill window
  if (state.tanks.length >= 2) {
    const aliveTanks = state.tanks.filter((t) => t.alive);
    if (aliveTanks.length <= 1) {
      if (state.roundEndTimer < 0) {
        state.roundEndTimer = 1.45;
      } else {
        state.roundEndTimer -= dt;
        if (state.roundEndTimer <= 0) {
          const finalAlive = state.tanks.filter((t) => t.alive);
          const winner = finalAlive.length === 1 ? finalAlive[0] : null;
          if (winner) {
            winner.score += 1;
            state.lastRoundWinnerId = winner.id;
            if (state.targetScore > 0 && winner.score >= state.targetScore) {
              state.phase = 'match_over';
              state.matchWinnerId = winner.id;
            } else {
              state.phase = 'round_over';
            }
          } else {
            state.lastRoundWinnerId = null;
            state.phase = 'round_over';
          }
          state.events.push({ type: 'round_end', winnerId: state.lastRoundWinnerId });
        }
      }
    }
  }
}

export function getMapSizeLabel(preset: MapSizePreset): string {
  if (preset === 'small') return 'Малый';
  if (preset === 'large') return 'Большой';
  return 'Средний';
}
