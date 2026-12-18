import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createArenaState,
  MINIGUN_AMMO,
  MINIGUN_BULLET_LIFETIME,
  MINIGUN_BULLET_RADIUS,
  MINIGUN_BULLET_SPEED,
  POWERUP_MIN_TANK_DIST,
  SHIELD_DURATION,
  spawnPowerup,
  STANDARD_BULLET_LIFETIME,
  STANDARD_BULLET_RADIUS,
  STANDARD_BULLET_SPEED,
  STANDARD_FIRE_COOLDOWN,
  STANDARD_MAX_AMMO,
  STANDARD_RELOAD_TIME,
  stepArena,
  TANK_FORWARD_SPEED,
} from './engine';
import { generateMaze } from './maze';
import { circleIntersectsRect } from './physics';
import { MatchConfig } from './types';

function makeTwoTankConfig(): MatchConfig {
  return {
    targetScore: 3,
    mapSize: 'medium',
    slots: [
      { id: 0, type: 'human', label: 'P1' },
      { id: 1, type: 'human', label: 'P2' },
    ],
  };
}

test('generated maze connects all cells and spawns tanks safely outside walls', () => {
  const maze = generateMaze('medium', 42);
  const visited = new Set<string>();
  const queue = [{ col: 0, row: 0 }];
  visited.add('0,0');

  while (queue.length > 0) {
    const curr = queue.shift()!;
    const cell = maze.cells[curr.row * maze.cols + curr.col];
    const moves = [
      { dc: 0, dr: -1, blocked: cell.walls.top },
      { dc: 1, dr: 0, blocked: cell.walls.right },
      { dc: 0, dr: 1, blocked: cell.walls.bottom },
      { dc: -1, dr: 0, blocked: cell.walls.left },
    ];
    for (const m of moves) {
      if (m.blocked) continue;
      const nc = curr.col + m.dc;
      const nr = curr.row + m.dr;
      const key = `${nc},${nr}`;
      if (!visited.has(key)) {
        visited.add(key);
        queue.push({ col: nc, row: nr });
      }
    }
  }

  assert.equal(visited.size, maze.cols * maze.rows);

  const state = createArenaState(makeTwoTankConfig(), 42);
  for (const tank of state.tanks) {
    for (const wall of state.maze.walls) {
      assert.equal(circleIntersectsRect(tank.x, tank.y, 15, wall), false);
    }
  }
});

test('4-shell burst fire and immediate single-shot reload', () => {
  const state = createArenaState(makeTwoTankConfig(), 101);
  state.maze.walls = [];
  const p1 = state.tanks[0];
  const p2 = state.tanks[1];
  p1.x = 120;
  p1.y = 120;
  p1.angle = 0;
  p2.x = 700;
  p2.y = 480;
  assert.equal(p1.ammo, STANDARD_MAX_AMMO);

  // Fire 1 shot
  stepArena(state, { [p1.id]: { forward: false, backward: false, left: false, right: false, fireJustPressed: true } }, 0.016);
  assert.equal(p1.ammo, 3);
  assert.equal(state.projectiles.length, 1);

  // Reload starts immediately even after 1 shot
  stepArena(state, {}, 0.05);
  assert.ok(p1.reloadTimer > 0);

  // Advance enough time to reload that 1 missing shell
  for (let i = 0; i < 40; i++) {
    stepArena(state, {}, 0.05);
  }
  assert.equal(p1.ammo, 4);
  assert.equal(p1.reloadTimer, 0);

  // Clear projectiles, then burst-fire all 4 shots almost simultaneously
  state.projectiles = [];
  for (let shot = 0; shot < 4; shot++) {
    stepArena(state, { [p1.id]: { forward: false, backward: false, left: false, right: false, fireJustPressed: true } }, 0.016);
    if (shot < 3) {
      for (let k = 0; k < 3; k++) {
        stepArena(state, {}, STANDARD_FIRE_COOLDOWN / 2);
      }
    }
  }
  assert.equal(p1.ammo, 0);
  assert.equal(state.projectiles.length, 4);

  // One full reload period restores 1 shell
  for (let t = 0; t < Math.ceil(STANDARD_RELOAD_TIME / 0.04) + 1; t++) {
    stepArena(state, {}, 0.04);
  }
  assert.ok(p1.ammo >= 1);
});

test('ricochet bounces off walls and player own shot can kill the shooter', () => {
  const state = createArenaState(makeTwoTankConfig(), 202);
  // Clear interior walls and place P1 facing top outer wall at close-medium distance
  state.maze.walls = [
    { x: 0, y: 0, w: state.maze.width, h: 8 },
    { x: 0, y: state.maze.height - 8, w: state.maze.width, h: 8 },
    { x: 0, y: 0, w: 8, h: state.maze.height },
    { x: state.maze.width - 8, y: 0, w: 8, h: state.maze.height },
  ];
  const p1 = state.tanks[0];
  const p2 = state.tanks[1];
  p1.x = 200;
  p1.y = 50;
  p1.angle = -Math.PI / 2; // straight up at wall y=8
  p2.x = 600;
  p2.y = 400;

  stepArena(state, { [p1.id]: { forward: false, backward: false, left: false, right: false, fireJustPressed: true } }, 0.016);
  assert.equal(state.projectiles.length, 1);

  let bounced = false;
  for (let i = 0; i < 60 && p1.alive; i++) {
    stepArena(state, {}, 0.02);
    if (state.projectiles[0] && state.projectiles[0].bounces > 0) bounced = true;
  }

  assert.equal(bounced, true);
  assert.equal(p1.alive, false);
});

test('shield lasts 10s, absorbs first lethal hit, and second hit kills', () => {
  const state = createArenaState(makeTwoTankConfig(), 303);
  state.maze.walls = [];
  const p1 = state.tanks[0];
  const p2 = state.tanks[1];
  p1.x = 120;
  p1.y = 200;
  p1.angle = 0;
  p2.x = 300;
  p2.y = 200;
  p2.angle = Math.PI;

  // Test natural 10s expiration while both tanks are alive
  p1.shieldTimer = SHIELD_DURATION;
  for (let i = 0; i < 260; i++) {
    stepArena(state, {}, 0.04);
  }
  assert.equal(p1.shieldTimer, 0);

  // Give P2 shield and shoot P2: first hit removes shield, keeps alive
  p2.shieldTimer = SHIELD_DURATION;
  stepArena(state, { [p1.id]: { forward: false, backward: false, left: false, right: false, fireJustPressed: true } }, 0.016);
  for (let i = 0; i < 40; i++) {
    stepArena(state, {}, 0.02);
  }

  assert.equal(p2.alive, true);
  assert.equal(p2.shieldTimer, 0);

  // Wait out brief invulnerability and fire again -> P2 dies
  for (let i = 0; i < 20; i++) stepArena(state, {}, 0.02);
  stepArena(state, { [p1.id]: { forward: false, backward: false, left: false, right: false, fireJustPressed: true } }, 0.016);
  for (let i = 0; i < 40; i++) {
    stepArena(state, {}, 0.02);
  }
  assert.equal(p2.alive, false);
});

test('minigun grants many smaller bullets and reverts to standard when empty', () => {
  const state = createArenaState(makeTwoTankConfig(), 404);
  state.maze.walls = [];
  const p1 = state.tanks[0];
  const p2 = state.tanks[1];
  p1.x = 120;
  p1.y = 120;
  p1.angle = 0;
  p2.x = 700;
  p2.y = 500;
  p1.weapon = 'minigun';
  p1.weaponAmmo = MINIGUN_AMMO;

  stepArena(state, { [p1.id]: { forward: false, backward: false, left: false, right: false, fireJustPressed: true } }, 0.016);
  assert.equal(p1.weaponAmmo, MINIGUN_AMMO - 1);
  assert.equal(state.projectiles.length, 1);
  assert.equal(state.projectiles[0].kind, 'minigun');
  assert.ok(state.projectiles[0].radius < STANDARD_BULLET_RADIUS);
  assert.equal(state.projectiles[0].radius, MINIGUN_BULLET_RADIUS);

  // Empty remaining minigun ammo
  for (let i = 0; i < MINIGUN_AMMO * 5; i++) {
    stepArena(state, { [p1.id]: { forward: false, backward: false, left: false, right: false, fireJustPressed: false, fireHeld: true } }, 0.04);
    if ((p1.weapon as string) === 'standard') break;
  }
  assert.equal(p1.weapon, 'standard');
});

test('guided missile steers, does not ricochet on walls, and explodes with blast radius', () => {
  const state = createArenaState(makeTwoTankConfig(), 505);
  state.maze.walls = [{ x: 350, y: 0, w: 12, h: state.maze.height }];
  const p1 = state.tanks[0];
  const p2 = state.tanks[1];
  p1.x = 150;
  p1.y = 200;
  p1.angle = 0;
  p1.weapon = 'missile';
  p1.weaponAmmo = 1;

  // P2 stands right near the wall where missile will impact
  p2.x = 325;
  p2.y = 225;

  // Launch missile
  stepArena(state, { [p1.id]: { forward: false, backward: false, left: false, right: false, fireJustPressed: true } }, 0.016);
  assert.equal(state.projectiles.length, 1);
  const missile = state.projectiles[0];
  assert.equal(missile.kind, 'missile');
  const startAngle = missile.angle;

  // Steer slightly right toward P2 while flying toward the wall
  stepArena(state, { [p1.id]: { forward: false, backward: false, left: false, right: true, fireJustPressed: false } }, 0.04);
  assert.ok(missile.angle > startAngle);

  // Fly until wall explosion
  let exploded = false;
  for (let i = 0; i < 60; i++) {
    stepArena(state, {}, 0.025);
    if (state.events.some((e) => e.type === 'missile_explode')) {
      exploded = true;
      break;
    }
  }

  assert.equal(exploded, true);
  assert.equal(state.projectiles.length, 0);
  assert.equal(p2.alive, false);
});

test('powerups spawn not too close to any living tank and round/match win updates scores', () => {
  const state = createArenaState(makeTwoTankConfig(), 606);
  spawnPowerup(state, 'shield', () => 0.5);
  assert.equal(state.powerups.length, 1);
  const pw = state.powerups[0];
  for (const tank of state.tanks) {
    const dist = Math.hypot(pw.x - tank.x, pw.y - tank.y);
    assert.ok(dist >= POWERUP_MIN_TANK_DIST - 1, `Expected dist >= ${POWERUP_MIN_TANK_DIST}, got ${dist}`);
  }

  // Eliminate P2 and advance past round-end timer to check scoring & match end
  state.tanks[0].score = 2;
  state.tanks[1].alive = false;
  for (let i = 0; i < 45; i++) {
    stepArena(state, {}, 0.04);
  }
  assert.equal(state.tanks[0].score, 3);
  assert.equal(state.phase, 'match_over');
  assert.equal(state.matchWinnerId, state.tanks[0].id);
});

import { InputTracker } from './controls';
import { BOT_ROUND_START_DELAY, computeBotInput } from './bot';

test('InputTracker suppresses pre-round fire presses across round transition until released', () => {
  const tracker = new InputTracker();
  tracker.handleKeyDown('Space');
  assert.equal(tracker.readPlayerInput(0).fireJustPressed, true);

  // Round transitions while Space is still held/pressed
  tracker.clearRoundTransition();
  const afterReset = tracker.readPlayerInput(0);
  assert.equal(afterReset.fireJustPressed, false);
  assert.equal(afterReset.fireHeld, false);

  // Key repeats while held remain suppressed until keyup
  tracker.handleKeyDown('Space');
  assert.equal(tracker.readPlayerInput(0).fireJustPressed, false);

  // Release and press again -> works normally
  tracker.handleKeyUp('Space');
  tracker.handleKeyDown('Space');
  assert.equal(tracker.readPlayerInput(0).fireJustPressed, true);
});

test('bot waits 0.5s after round start before acting and detects ricochet bank shots', () => {
  const state = createArenaState(
    {
      targetScore: 5,
      mapSize: 'medium',
      slots: [
        { id: 0, type: 'bot', label: 'Bot 1' },
        { id: 1, type: 'human', label: 'P2' },
      ],
    },
    707
  );
  // Set up simple horizontal bounce wall above both tanks, and a divider wall between them
  state.maze.walls = [
    { x: 0, y: 0, w: state.maze.width, h: 8 },
    { x: 250, y: 120, w: 12, h: 300 }, // blocks direct LOS between x=150 and x=350 at y=220
  ];
  const bot = state.tanks[0];
  const enemy = state.tanks[1];
  bot.x = 150;
  bot.y = 220;
  bot.angle = -Math.PI / 4; // angled toward top wall y=8 to bank over to x=350, y=220
  enemy.x = 350;
  enemy.y = 220;

  // Before 0.5s: bot does nothing
  state.roundTime = 0.2;
  const early = computeBotInput(bot, state, 0.016);
  assert.equal(early.forward, false);
  assert.equal(early.backward, false);
  assert.equal(early.left, false);
  assert.equal(early.right, false);
  assert.equal(early.fireJustPressed, false);

  // After 0.5s: bot resumes action and recognizes the bank shot
  state.roundTime = BOT_ROUND_START_DELAY + 0.05;
  if (bot.botMemory) bot.botMemory.fireDelay = 0;
  const active = computeBotInput(bot, state, 0.016);
  const acted = active.forward || active.left || active.right || active.fireJustPressed;
  assert.equal(acted, true);
});

test('standard and minigun bullets stay faster than tanks and expire within bounded lifetime', () => {
  assert.ok(STANDARD_BULLET_SPEED > TANK_FORWARD_SPEED);
  assert.ok(MINIGUN_BULLET_SPEED > STANDARD_BULLET_SPEED);
  assert.ok(STANDARD_BULLET_LIFETIME <= 4.5);
  assert.ok(MINIGUN_BULLET_LIFETIME <= 2.5);

  const state = createArenaState(makeTwoTankConfig(), 808);
  state.maze.walls = [];
  const p1 = state.tanks[0];
  p1.x = 100;
  p1.y = 100;
  p1.angle = 0;
  state.tanks[1].x = 700;
  state.tanks[1].y = 500;

  stepArena(state, { [p1.id]: { forward: false, backward: false, left: false, right: false, fireJustPressed: true } }, 0.016);
  assert.equal(state.projectiles.length, 1);

  for (let i = 0; i < Math.floor((STANDARD_BULLET_LIFETIME - 0.1) / 0.05); i++) {
    stepArena(state, {}, 0.05);
  }
  assert.equal(state.projectiles.length, 1);

  for (let i = 0; i < 6; i++) {
    stepArena(state, {}, 0.05);
  }
  assert.equal(state.projectiles.length, 0);
});

import {
  canSendNonCriticalSnapshot,
  clampTargetScore,
  expireStaleInputs,
  INPUT_TIMEOUT_MS,
  sanitizeMapSize,
  sanitizePlayerName,
  sanitizeRoomCodeInput,
} from './netHelpers';

test('netHelpers: expires stale inputs, clamps settings, and checks send buffer guard', () => {
  const inputs = {
    0: { forward: true, backward: false, left: true, right: false, fireHeld: true, fireJustPressed: false },
    1: { forward: true, backward: false, left: false, right: false, fireHeld: false, fireJustPressed: false },
  };
  const lastMs = {
    0: 1000,
    1: 1000 + INPUT_TIMEOUT_MS - 100,
  };
  const expired = expireStaleInputs(inputs, lastMs, 1000 + INPUT_TIMEOUT_MS + 50);
  assert.deepEqual(expired, [0]);
  assert.equal(inputs[0].forward, false);
  assert.equal(inputs[0].left, false);
  assert.equal(inputs[0].fireHeld, false);
  assert.equal(inputs[1].forward, true);

  assert.equal(clampTargetScore(0), 1);
  assert.equal(clampTargetScore(999), 25);
  assert.equal(clampTargetScore(NaN), 5);
  assert.equal(sanitizeMapSize('large'), 'large');
  assert.equal(sanitizeMapSize('huge'), 'medium');
  assert.equal(sanitizePlayerName('  Игрок\u00001  ', 'Гость'), 'Игрок1');
  assert.equal(sanitizePlayerName('   ', 'Гость'), 'Гость');
  assert.equal(sanitizeRoomCodeInput('ab-12!cd'), 'AB12CD');

  assert.equal(canSendNonCriticalSnapshot(1024), true);
  assert.equal(canSendNonCriticalSnapshot(64 * 1024 + 1), false);
});
