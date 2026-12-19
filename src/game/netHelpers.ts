import { LatchedInput } from './netTypes';
import { TANK_PALETTES, type ArenaState, type SlotConfig } from './types';

// A finalized departure releases the lobby seat immediately. The current match
// keeps its own tank until it ends, without registering a bot for future games.
export function releaseDepartedSlot(slots: SlotConfig[], arena: ArenaState | null, id: number): void {
  slots[id] = { id, type: 'empty', label: TANK_PALETTES[id].name, connected: false };
  const tank = arena?.tanks.find((t) => t.id === id);
  if (tank) {
    tank.isBot = true;
    tank.label = `Бот ${id + 1}`;
  }
}

export const INPUT_TIMEOUT_MS = 600;
export const WS_BUFFERED_LIMIT_BYTES = 64 * 1024;
export const VALID_MAP_SIZES = ['small', 'medium', 'large'] as const;

/**
 * Clears held movement/fire inputs for any slot that hasn't sent a packet
 * within `timeoutMs`, preventing stuck keys after packet loss.
 */
export function expireStaleInputs(
  inputs: Record<number, LatchedInput>,
  lastInputMs: Record<number, number>,
  nowMs: number,
  timeoutMs = INPUT_TIMEOUT_MS
): number[] {
  const expired: number[] = [];
  for (const key of Object.keys(inputs)) {
    const slotId = Number(key);
    const last = lastInputMs[slotId];
    if (last !== undefined && nowMs - last > timeoutMs) {
      const inp = inputs[slotId];
      if (inp.forward || inp.backward || inp.left || inp.right || inp.fireHeld || inp.fireJustPressed) {
        inp.forward = false;
        inp.backward = false;
        inp.left = false;
        inp.right = false;
        inp.fireHeld = false;
        inp.fireJustPressed = false;
        expired.push(slotId);
      }
    }
  }
  return expired;
}

export function clampTargetScore(raw: unknown): number {
  const n = typeof raw === 'number' ? Math.round(raw) : 5;
  if (!Number.isFinite(n)) return 5;
  return Math.max(1, Math.min(25, n));
}

export function sanitizeMapSize(raw: unknown): 'small' | 'medium' | 'large' {
  if (raw === 'small' || raw === 'medium' || raw === 'large') return raw;
  return 'medium';
}

export function sanitizePlayerName(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 20);
  return cleaned || fallback;
}

export function sanitizeRoomCodeInput(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

/**
 * Checks whether a WebSocket or RTCDataChannel send buffer is safe for a
 * non-critical snapshot. Critical messages (maze, round change, events) can bypass.
 */
export function canSendNonCriticalSnapshot(
  bufferedAmountBytes: number,
  limitBytes = WS_BUFFERED_LIMIT_BYTES
): boolean {
  return !Number.isFinite(bufferedAmountBytes) || bufferedAmountBytes <= limitBytes;
}
