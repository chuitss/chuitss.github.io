export type SlotType = 'human' | 'bot' | 'empty';

export type MapSizePreset = 'small' | 'medium' | 'large';

export type PowerupType = 'shield' | 'minigun' | 'missile';

export type WeaponType = 'standard' | 'minigun' | 'missile';

export type GamePhase = 'title' | 'playing' | 'paused' | 'round_over' | 'match_over';

export interface TankPalette {
  id: number;
  name: string;
  hull: string;
  hullDark: string;
  turret: string;
  accent: string;
  track: string;
  controlsHint: string;
}

export const TANK_PALETTES: TankPalette[] = [
  {
    id: 0,
    name: 'Игрок 1',
    hull: '#F59E0B',
    hullDark: '#B45309',
    turret: '#FBBF24',
    accent: '#FEF3C7',
    track: '#451A03',
    controlsHint: 'WASD · Space',
  },
  {
    id: 1,
    name: 'Игрок 2',
    hull: '#0EA5E9',
    hullDark: '#0369A1',
    turret: '#38BDF8',
    accent: '#E0F2FE',
    track: '#082F49',
    controlsHint: 'Стрелки · M / Enter',
  },
  {
    id: 2,
    name: 'Игрок 3',
    hull: '#EF4444',
    hullDark: '#B91C1C',
    turret: '#F87171',
    accent: '#FEE2E2',
    track: '#450A0A',
    controlsHint: 'IJKL · U',
  },
  {
    id: 3,
    name: 'Игрок 4',
    hull: '#10B981',
    hullDark: '#047857',
    turret: '#34D399',
    accent: '#D1FAE5',
    track: '#022C22',
    controlsHint: 'TFGH · R',
  },
];

export interface SlotConfig {
  id: number;
  type: SlotType;
  label: string;
  connected?: boolean;
}

export interface MatchConfig {
  slots: SlotConfig[];
  targetScore: number;
  mapSize: MapSizePreset;
}

export interface WallRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface MazeCell {
  col: number;
  row: number;
  walls: {
    top: boolean;
    right: boolean;
    bottom: boolean;
    left: boolean;
  };
}

export interface MazeData {
  cols: number;
  rows: number;
  cellSize: number;
  wallThickness: number;
  width: number;
  height: number;
  cells: MazeCell[];
  walls: WallRect[];
}

export interface PlayerInput {
  forward: boolean;
  backward: boolean;
  left: boolean;
  right: boolean;
  fireJustPressed: boolean;
  fireHeld?: boolean;
}

export interface BotMemory {
  targetCellCol: number;
  targetCellRow: number;
  repathTimer: number;
  strafeSign: number;
  strafeTimer: number;
  stuckCheckTimer: number;
  lastX: number;
  lastY: number;
  unstuckTimer: number;
  fireDelay: number;
  aimAngle?: number | null;
  aimHoldTimer?: number;
}

export interface TankState {
  id: number;
  label: string;
  isBot: boolean;
  x: number;
  y: number;
  angle: number;
  alive: boolean;
  score: number;
  ammo: number;
  maxAmmo: number;
  reloadTimer: number;
  fireCooldown: number;
  weapon: WeaponType;
  weaponAmmo: number;
  shieldTimer: number;
  invulnTimer: number;
  recoil: number;
  hitFlash: number;
  activeMissileId: number | null;
  deathTimer: number;
  botMemory?: BotMemory;
}

export interface ProjectileState {
  id: number;
  ownerId: number;
  kind: WeaponType;
  x: number;
  y: number;
  vx: number;
  vy: number;
  angle: number;
  radius: number;
  age: number;
  maxLifetime: number;
  bounces: number;
  blastRadius: number;
  trail: Array<{ x: number; y: number }>;
}

export interface PowerupItem {
  id: number;
  type: PowerupType;
  x: number;
  y: number;
  col: number;
  row: number;
  age: number;
}

export interface ScorchMark {
  x: number;
  y: number;
  radius: number;
  alpha: number;
}

export type SimEvent =
  | { type: 'shoot'; weapon: WeaponType; x: number; y: number; angle: number; tankId: number }
  | { type: 'ricochet'; x: number; y: number }
  | { type: 'shield_pickup'; x: number; y: number; tankId: number }
  | { type: 'powerup_pickup'; powerup: PowerupType; x: number; y: number; tankId: number }
  | { type: 'shield_break'; x: number; y: number; tankId: number }
  | { type: 'tank_destroyed'; x: number; y: number; tankId: number }
  | { type: 'missile_explode'; x: number; y: number; radius: number }
  | { type: 'round_end'; winnerId: number | null };

export interface ArenaState {
  phase: GamePhase;
  roundNumber: number;
  targetScore: number;
  mapSize: MapSizePreset;
  maze: MazeData;
  tanks: TankState[];
  projectiles: ProjectileState[];
  powerups: PowerupItem[];
  scorchMarks: ScorchMark[];
  nextEntityId: number;
  roundTime: number;
  powerupSpawnTimer: number;
  roundEndTimer: number;
  lastRoundWinnerId: number | null;
  matchWinnerId: number | null;
  hitstopTimer: number;
  events: SimEvent[];
}
