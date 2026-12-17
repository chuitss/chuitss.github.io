import { PlayerInput } from './types';

export interface KeyMap {
  forward: string[];
  backward: string[];
  left: string[];
  right: string[];
  fire: string[];
}

export const PLAYER_KEY_MAPS: KeyMap[] = [
  {
    forward: ['KeyW'],
    backward: ['KeyS'],
    left: ['KeyA'],
    right: ['KeyD'],
    fire: ['Space', 'KeyQ'],
  },
  {
    forward: ['ArrowUp'],
    backward: ['ArrowDown'],
    left: ['ArrowLeft'],
    right: ['ArrowRight'],
    fire: ['KeyM', 'Enter', 'Slash', 'ShiftRight'],
  },
  {
    forward: ['KeyI'],
    backward: ['KeyK'],
    left: ['KeyJ'],
    right: ['KeyL'],
    fire: ['KeyU', 'KeyO'],
  },
  {
    forward: ['KeyT', 'Numpad8'],
    backward: ['KeyG', 'Numpad5'],
    left: ['KeyF', 'Numpad4'],
    right: ['KeyH', 'Numpad6'],
    fire: ['KeyR', 'Numpad0'],
  },
];

const ALL_FIRE_CODES = new Set(PLAYER_KEY_MAPS.flatMap((m) => m.fire));

export class InputTracker {
  private held = new Set<string>();
  private justPressed = new Set<string>();
  private suppressedFireUntilUp = new Set<string>();

  public handleKeyDown(code: string): void {
    if (this.suppressedFireUntilUp.has(code)) {
      return;
    }
    if (!this.held.has(code)) {
      this.justPressed.add(code);
    }
    this.held.add(code);
  }

  public handleKeyUp(code: string): void {
    this.held.delete(code);
    this.suppressedFireUntilUp.delete(code);
  }

  public clearAll(): void {
    this.held.clear();
    this.justPressed.clear();
    this.suppressedFireUntilUp.clear();
  }

  public clearRoundTransition(): void {
    this.justPressed.clear();
    for (const fireCode of ALL_FIRE_CODES) {
      if (this.held.has(fireCode)) {
        this.held.delete(fireCode);
        this.suppressedFireUntilUp.add(fireCode);
      }
    }
  }

  public consumeFrameEdge(): void {
    this.justPressed.clear();
  }

  public readPlayerInput(keyMapIndex: number): PlayerInput & { fireHeld: boolean } {
    const map = PLAYER_KEY_MAPS[keyMapIndex] ?? PLAYER_KEY_MAPS[0];
    const hasAnyHeld = (codes: string[]) => codes.some((c) => this.held.has(c));
    const hasAnyJust = (codes: string[]) => codes.some((c) => this.justPressed.has(c));

    return {
      forward: hasAnyHeld(map.forward),
      backward: hasAnyHeld(map.backward),
      left: hasAnyHeld(map.left),
      right: hasAnyHeld(map.right),
      fireJustPressed: hasAnyJust(map.fire),
      fireHeld: hasAnyHeld(map.fire),
    };
  }
}
