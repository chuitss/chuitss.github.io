import {
  GamePhase,
  MapSizePreset,
  MazeData,
  PlayerInput,
  PowerupItem,
  ProjectileState,
  ScorchMark,
  SimEvent,
  SlotConfig,
  TankState,
} from './types';

export interface RoomSummary {
  code: string;
  hostSlotId: number;
  slots: SlotConfig[];
  targetScore: number;
  mapSize: MapSizePreset;
  inGame: boolean;
}

export interface NetArenaSnapshot {
  seq?: number;
  phase: GamePhase;
  roundNumber: number;
  targetScore: number;
  mapSize: MapSizePreset;
  maze?: MazeData;
  tanks: Omit<TankState, 'botMemory'>[];
  projectiles: ProjectileState[];
  powerups: PowerupItem[];
  scorchMarks?: ScorchMark[];
  roundTime: number;
  lastRoundWinnerId: number | null;
  matchWinnerId: number | null;
  events: SimEvent[];
}

export type ClientMessage =
  | { type: 'create_room'; targetScore: number; mapSize: MapSizePreset; playerName?: string }
  | { type: 'join_room'; code: string; playerName?: string }
  | { type: 'leave_room' }
  | { type: 'set_slot'; slotIndex: number; mode: 'bot' | 'empty' }
  | { type: 'update_config'; targetScore: number; mapSize: MapSizePreset }
  | { type: 'start_match' }
  | { type: 'restart_match' }
  | { type: 'return_lobby' }
  | { type: 'request_sync' }
  | {
      type: 'input';
      forward: boolean;
      backward: boolean;
      left: boolean;
      right: boolean;
      fireJustPressed: boolean;
      fireHeld: boolean;
    };

export type ServerMessage =
  | { type: 'room_joined'; code: string; playerSlotId: number; room: RoomSummary; peerJsId?: string }
  | { type: 'room_updated'; room: RoomSummary }
  | { type: 'arena_snapshot'; state: NetArenaSnapshot }
  | { type: 'error'; message: string };

export interface LatchedInput extends PlayerInput {
  fireHeld: boolean;
}
