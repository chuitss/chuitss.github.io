import Peer, { DataConnection } from 'peerjs';
import { createArenaState, startNextRound, stepArena } from './engine';
import {
  ClientMessage,
  LatchedInput,
  NetArenaSnapshot,
  RoomSummary,
  ServerMessage,
} from './netTypes';
import { ArenaState, MapSizePreset, SimEvent, SlotConfig, TANK_PALETTES } from './types';

export interface RoomTransport {
  isOpen(): boolean;
  send(msg: ClientMessage): void;
  close(): void;
}

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const ROOM_PEER_PREFIX = 'chuits-tanks-';

interface RemoteClient {
  key: string;
  slotId: number;
  lastSentRound: number;
  send: (msg: ServerMessage) => void;
  close?: () => void;
}

interface BcEnvelope {
  kind: 'c2h' | 'h2c' | 'host-closed';
  guestId: string;
  payload?: ClientMessage | ServerMessage;
}

function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function createInitialSlots(): SlotConfig[] {
  return [
    { id: 0, type: 'human', label: 'Игрок 1', connected: true },
    { id: 1, type: 'bot', label: 'Бот 2', connected: false },
    { id: 2, type: 'empty', label: 'Игрок 3', connected: false },
    { id: 3, type: 'empty', label: 'Игрок 4', connected: false },
  ];
}

function buildSnapshot(
  arena: ArenaState,
  events: SimEvent[],
  includeMaze: boolean
): NetArenaSnapshot {
  return {
    phase: arena.phase,
    roundNumber: arena.roundNumber,
    targetScore: arena.targetScore,
    mapSize: arena.mapSize,
    maze: includeMaze ? arena.maze : undefined,
    tanks: arena.tanks.map(({ botMemory: _bm, ...rest }) => rest),
    projectiles: arena.projectiles,
    powerups: arena.powerups,
    scorchMarks: arena.scorchMarks,
    roundTime: arena.roundTime,
    lastRoundWinnerId: arena.lastRoundWinnerId,
    matchWinnerId: arena.matchWinnerId,
    events,
  };
}

/**
 * Host-authoritative room transport backed by PeerJS + BroadcastChannel.
 * Allows online rooms in «Танки в лабиринте» to run on static hosting
 * (such as GitHub Pages) when no Node WebSocket server is available.
 */
export class StaticP2pRoomTransport implements RoomTransport {
  private onMessage: (msg: ServerMessage) => void;
  private onClose: () => void;
  private onConnectingChange: (connecting: boolean) => void;

  private closed = false;
  private role: 'idle' | 'host' | 'guest' = 'idle';
  private peer: Peer | null = null;
  private bc: BroadcastChannel | null = null;

  // Host state
  private roomCode = '';
  private slots: SlotConfig[] = [];
  private targetScore = 5;
  private mapSize: MapSizePreset = 'medium';
  private clients = new Map<number, RemoteClient>();
  private clientByKey = new Map<string, RemoteClient>();
  private inputs: Record<number, LatchedInput> = {};
  private arena: ArenaState | null = null;
  private roundOverTimer = 0;
  private eventBuffer: SimEvent[] = [];
  private lastTickMs = 0;
  private broadcastAccumMs = 0;
  private ignoreFireUntilMs = 0;
  private tickTimer: number | null = null;
  private hostLastSentRound = -1;

  // Guest state
  private guestId = `g-${Math.random().toString(36).slice(2, 8)}`;
  private guestLink: 'none' | 'peer' | 'bc' = 'none';
  private guestConn: DataConnection | null = null;
  private joinTimer: number | null = null;

  constructor(opts: {
    onMessage: (msg: ServerMessage) => void;
    onClose: () => void;
    onConnectingChange: (connecting: boolean) => void;
  }) {
    this.onMessage = opts.onMessage;
    this.onClose = opts.onClose;
    this.onConnectingChange = opts.onConnectingChange;
  }

  public isOpen(): boolean {
    return !this.closed;
  }

  public send(msg: ClientMessage): void {
    if (this.closed) return;

    if (msg.type === 'create_room') {
      this.resetSession(false);
      this.startHost(msg.targetScore || 5, msg.mapSize || 'medium', msg.playerName);
      return;
    }

    if (msg.type === 'join_room') {
      this.resetSession(false);
      this.startGuest(msg.code, msg.playerName);
      return;
    }

    if (msg.type === 'leave_room') {
      if (this.role === 'guest') {
        this.sendToHost(msg);
      } else if (this.role === 'host') {
        this.notifyHostClosed();
      }
      this.resetSession(false);
      return;
    }

    if (this.role === 'host') {
      this.handleHostMessage(0, msg);
    } else if (this.role === 'guest') {
      this.sendToHost(msg);
    }
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.role === 'host') {
      this.notifyHostClosed();
    } else if (this.role === 'guest') {
      this.sendToHost({ type: 'leave_room' });
    }
    this.resetSession(false);
  }

  private resetSession(emitClose: boolean): void {
    if (this.tickTimer !== null) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.joinTimer !== null) {
      window.clearTimeout(this.joinTimer);
      this.joinTimer = null;
    }
    this.clients.forEach((c) => {
      try {
        c.close?.();
      } catch {
        // Ignore
      }
    });
    this.clients.clear();
    this.clientByKey.clear();
    this.inputs = {};
    this.arena = null;
    this.eventBuffer = [];
    this.roomCode = '';
    this.hostLastSentRound = -1;

    if (this.guestConn) {
      try {
        this.guestConn.close();
      } catch {
        // Ignore
      }
      this.guestConn = null;
    }
    this.guestLink = 'none';

    if (this.bc) {
      try {
        this.bc.close();
      } catch {
        // Ignore
      }
      this.bc = null;
    }
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // Ignore
      }
      this.peer = null;
    }

    this.role = 'idle';
    this.onConnectingChange(false);
    if (emitClose && !this.closed) {
      this.onClose();
    }
  }

  private toRoomSummary(): RoomSummary {
    return {
      code: this.roomCode,
      hostSlotId: 0,
      slots: this.slots.map((s) => ({
        ...s,
        connected: s.type === 'human' ? s.id === 0 || this.clients.has(s.id) : false,
      })),
      targetScore: this.targetScore,
      mapSize: this.mapSize,
      inGame: this.arena !== null,
    };
  }

  private clearFireInputs(lockMs = 180): void {
    for (const key of Object.keys(this.inputs)) {
      const inp = this.inputs[Number(key)];
      inp.fireJustPressed = false;
      inp.fireHeld = false;
    }
    this.ignoreFireUntilMs = Date.now() + lockMs;
  }

  private broadcastRoomUpdate(): void {
    const summary = this.toRoomSummary();
    this.onMessage({ type: 'room_updated', room: summary });
    for (const client of this.clients.values()) {
      client.send({ type: 'room_updated', room: summary });
    }
  }

  private notifyHostClosed(): void {
    if (this.bc) {
      try {
        const env: BcEnvelope = { kind: 'host-closed', guestId: '*' };
        this.bc.postMessage(env);
      } catch {
        // Ignore
      }
    }
  }

  private startHost(
    targetScore: number,
    mapSize: MapSizePreset,
    playerNameRaw?: string,
    attempt = 0
  ): void {
    if (this.closed) return;
    this.role = 'host';
    this.targetScore = targetScore;
    this.mapSize = mapSize;
    this.slots = createInitialSlots();
    this.slots[0].label = playerNameRaw?.trim() || 'Игрок 1';
    this.onConnectingChange(true);

    const code = generateRoomCode();
    this.roomCode = code;

    const peer = new Peer(`${ROOM_PEER_PREFIX}${code}`, {
      config: { iceServers: ICE_SERVERS },
      debug: 0,
    });
    this.peer = peer;

    let opened = false;
    const readyTimer = window.setTimeout(() => {
      if (opened || this.closed || this.peer !== peer) return;
      // Still allow same-browser BroadcastChannel rooms if signaling server is slow
      opened = true;
      this.finishHostReady(code);
    }, 3000);

    peer.on('open', () => {
      if (this.closed || this.peer !== peer) {
        peer.destroy();
        return;
      }
      window.clearTimeout(readyTimer);
      if (!opened) {
        opened = true;
        this.finishHostReady(code);
      }
    });

    peer.on('connection', (conn) => {
      const key = `peer:${conn.peer}:${Math.random().toString(36).slice(2, 6)}`;
      conn.on('data', (raw) => {
        if (typeof raw !== 'string') return;
        let msg: ClientMessage;
        try {
          msg = JSON.parse(raw) as ClientMessage;
        } catch {
          return;
        }
        this.handleRemoteClientPayload(
          key,
          msg,
          (out) => {
            if (conn.open) {
              try {
                conn.send(JSON.stringify(out));
              } catch {
                // Ignore
              }
            }
          },
          () => conn.close()
        );
      });
      conn.on('close', () => this.removeRemoteClient(key));
      conn.on('error', () => this.removeRemoteClient(key));
    });

    peer.on('error', (err) => {
      if (this.closed || this.peer !== peer) return;
      if (err.type === 'unavailable-id' && !opened && attempt < 5) {
        window.clearTimeout(readyTimer);
        peer.destroy();
        this.peer = null;
        this.startHost(targetScore, mapSize, playerNameRaw, attempt + 1);
        return;
      }
      if (!opened) {
        window.clearTimeout(readyTimer);
        this.resetSession(false);
        this.onMessage({
          type: 'error',
          message: 'Не удалось создать онлайн-комнату. Проверьте подключение к сети.',
        });
      }
    });
  }

  private finishHostReady(code: string): void {
    if (this.closed || this.role !== 'host') return;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const bc = new BroadcastChannel(`${ROOM_PEER_PREFIX}${code}`);
        this.bc = bc;
        bc.onmessage = (ev) => {
          const env = ev.data as BcEnvelope | undefined;
          if (!env || env.kind !== 'c2h' || !env.payload) return;
          const key = `bc:${env.guestId}`;
          this.handleRemoteClientPayload(key, env.payload as ClientMessage, (out) => {
            try {
              const reply: BcEnvelope = { kind: 'h2c', guestId: env.guestId, payload: out };
              bc.postMessage(reply);
            } catch {
              // Ignore
            }
          });
        };
      } catch {
        this.bc = null;
      }
    }

    this.onConnectingChange(false);
    this.onMessage({
      type: 'room_joined',
      code,
      playerSlotId: 0,
      room: this.toRoomSummary(),
    });
  }

  private handleRemoteClientPayload(
    key: string,
    msg: ClientMessage,
    sendFn: (out: ServerMessage) => void,
    closeFn?: () => void
  ): void {
    if (this.role !== 'host') return;

    if (msg.type === 'join_room') {
      const existing = this.clientByKey.get(key);
      if (existing) {
        sendFn({
          type: 'room_joined',
          code: this.roomCode,
          playerSlotId: existing.slotId,
          room: this.toRoomSummary(),
        });
        return;
      }
      if (this.arena) {
        sendFn({ type: 'error', message: 'Матч в этой комнате уже идёт' });
        return;
      }
      let targetIdx = this.slots.findIndex((s) => s.type === 'empty');
      if (targetIdx === -1) {
        targetIdx = this.slots.findIndex((s) => s.type === 'bot');
      }
      if (targetIdx === -1) {
        sendFn({ type: 'error', message: 'В комнате нет свободных мест (макс. 4)' });
        return;
      }

      const name = msg.playerName?.trim() || `Игрок ${targetIdx + 1}`;
      this.slots[targetIdx] = {
        id: targetIdx,
        type: 'human',
        label: name,
        connected: true,
      };
      const client: RemoteClient = {
        key,
        slotId: targetIdx,
        lastSentRound: -1,
        send: sendFn,
        close: closeFn,
      };
      this.clients.set(targetIdx, client);
      this.clientByKey.set(key, client);

      sendFn({
        type: 'room_joined',
        code: this.roomCode,
        playerSlotId: targetIdx,
        room: this.toRoomSummary(),
      });
      this.broadcastRoomUpdate();
      return;
    }

    const client = this.clientByKey.get(key);
    if (!client) return;

    if (msg.type === 'leave_room') {
      this.removeRemoteClient(key);
      return;
    }

    this.handleHostMessage(client.slotId, msg);
  }

  private removeRemoteClient(key: string): void {
    const client = this.clientByKey.get(key);
    if (!client) return;
    this.clientByKey.delete(key);
    this.clients.delete(client.slotId);
    delete this.inputs[client.slotId];

    if (!this.arena) {
      this.slots[client.slotId] = {
        id: client.slotId,
        type: 'empty',
        label: TANK_PALETTES[client.slotId].name,
        connected: false,
      };
    } else {
      const tank = this.arena.tanks.find((t) => t.id === client.slotId);
      if (tank) {
        tank.isBot = true;
        tank.label = `Бот ${client.slotId + 1}`;
      }
    }
    this.broadcastRoomUpdate();
  }

  private handleHostMessage(slotId: number, msg: ClientMessage): void {
    if (msg.type === 'set_slot') {
      if (slotId !== 0 || this.arena) return;
      const idx = msg.slotIndex;
      if (idx < 0 || idx >= 4) return;
      if (this.slots[idx].type === 'human' && (idx === 0 || this.clients.has(idx))) return;
      this.slots[idx] = {
        id: idx,
        type: msg.mode,
        label: msg.mode === 'bot' ? `Бот ${idx + 1}` : TANK_PALETTES[idx].name,
        connected: false,
      };
      this.broadcastRoomUpdate();
      return;
    }

    if (msg.type === 'update_config') {
      if (slotId !== 0 || this.arena) return;
      this.targetScore = msg.targetScore;
      this.mapSize = msg.mapSize;
      this.broadcastRoomUpdate();
      return;
    }

    if (msg.type === 'start_match') {
      if (slotId !== 0) return;
      const activeCount = this.slots.filter((s) => s.type !== 'empty').length;
      if (activeCount < 2) {
        this.onMessage({
          type: 'error',
          message: 'Добавьте хотя бы 2 участников (игрока или бота)',
        });
        return;
      }
      this.arena = createArenaState(
        { slots: this.slots, targetScore: this.targetScore, mapSize: this.mapSize },
        undefined,
        'playing'
      );
      this.roundOverTimer = 0;
      this.eventBuffer = [];
      this.lastTickMs = Date.now();
      this.broadcastAccumMs = 33;
      this.hostLastSentRound = -1;
      for (const c of this.clients.values()) c.lastSentRound = -1;
      this.clearFireInputs(180);
      this.broadcastRoomUpdate();
      this.ensureHostTickLoop();
      return;
    }

    if (msg.type === 'restart_match') {
      if (slotId !== 0 || !this.arena) return;
      startNextRound(this.arena, undefined, true);
      this.roundOverTimer = 0;
      this.eventBuffer = [];
      this.broadcastAccumMs = 33;
      this.hostLastSentRound = -1;
      for (const c of this.clients.values()) c.lastSentRound = -1;
      this.clearFireInputs(180);
      return;
    }

    if (msg.type === 'return_lobby') {
      if (slotId !== 0) return;
      this.arena = null;
      this.eventBuffer = [];
      if (this.tickTimer !== null) {
        window.clearInterval(this.tickTimer);
        this.tickTimer = null;
      }
      this.broadcastRoomUpdate();
      return;
    }

    if (msg.type === 'input') {
      const prev = this.inputs[slotId];
      const allowFire = Date.now() >= this.ignoreFireUntilMs;
      this.inputs[slotId] = {
        forward: msg.forward,
        backward: msg.backward,
        left: msg.left,
        right: msg.right,
        fireJustPressed: allowFire ? Boolean(prev?.fireJustPressed || msg.fireJustPressed) : false,
        fireHeld: allowFire ? msg.fireHeld : false,
      };
    }
  }

  private ensureHostTickLoop(): void {
    if (this.tickTimer !== null) return;
    this.tickTimer = window.setInterval(() => {
      if (!this.arena || this.role !== 'host') return;
      const now = Date.now();
      const elapsedMs = Math.max(1, now - this.lastTickMs);
      const dt = Math.min(0.05, elapsedMs / 1000);
      this.lastTickMs = now;
      this.broadcastAccumMs += elapsedMs;

      if (this.arena.phase === 'playing') {
        stepArena(this.arena, this.inputs, dt);
        for (const key of Object.keys(this.inputs)) {
          this.inputs[Number(key)].fireJustPressed = false;
        }
        if (this.arena.events.length > 0) {
          this.eventBuffer.push(...this.arena.events);
        }
      } else if (this.arena.phase === 'round_over') {
        this.roundOverTimer += dt;
        if (this.roundOverTimer >= 1.8) {
          this.roundOverTimer = 0;
          startNextRound(this.arena, undefined, false);
          this.clearFireInputs(180);
          this.hostLastSentRound = -1;
          for (const c of this.clients.values()) c.lastSentRound = -1;
          this.broadcastAccumMs = 33;
        }
      }

      if (this.broadcastAccumMs >= 30 || this.eventBuffer.length > 0) {
        this.broadcastAccumMs = 0;
        let fullSnap: NetArenaSnapshot | null = null;
        let deltaSnap: NetArenaSnapshot | null = null;

        const getSnap = (needsMaze: boolean) => {
          if (needsMaze) {
            if (!fullSnap) fullSnap = buildSnapshot(this.arena!, this.eventBuffer, true);
            return fullSnap;
          }
          if (!deltaSnap) deltaSnap = buildSnapshot(this.arena!, this.eventBuffer, false);
          return deltaSnap;
        };

        const hostNeedsMaze = this.hostLastSentRound !== this.arena.roundNumber;
        this.onMessage({ type: 'arena_snapshot', state: getSnap(hostNeedsMaze) });
        this.hostLastSentRound = this.arena.roundNumber;

        for (const client of this.clients.values()) {
          const needsMaze = client.lastSentRound !== this.arena.roundNumber;
          client.send({ type: 'arena_snapshot', state: getSnap(needsMaze) });
          client.lastSentRound = this.arena.roundNumber;
        }
        this.eventBuffer = [];
      }
    }, 16);
  }

  private startGuest(rawCode: string, playerName?: string): void {
    const code = rawCode.trim().toUpperCase();
    if (code.length < 4) {
      this.onMessage({ type: 'error', message: 'Введите 4-значный код комнаты' });
      return;
    }

    this.role = 'guest';
    this.roomCode = code;
    this.guestLink = 'none';
    this.onConnectingChange(true);

    const joinPayload: ClientMessage = { type: 'join_room', code, playerName };

    this.joinTimer = window.setTimeout(() => {
      if (this.guestLink === 'none' && this.role === 'guest') {
        this.resetSession(false);
        this.onMessage({
          type: 'error',
          message: 'Комната не найдена или прямое подключение заблокировано сетью',
        });
      }
    }, 7000);

    // 1. Same-browser instant link via BroadcastChannel
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const bc = new BroadcastChannel(`${ROOM_PEER_PREFIX}${code}`);
        this.bc = bc;
        bc.onmessage = (ev) => {
          const env = ev.data as BcEnvelope | undefined;
          if (!env) return;
          if (env.kind === 'host-closed' && this.guestLink === 'bc') {
            this.resetSession(true);
            return;
          }
          if (env.kind !== 'h2c' || env.guestId !== this.guestId || !env.payload) return;
          const msg = env.payload as ServerMessage;
          if (this.guestLink === 'none' && msg.type === 'room_joined') {
            this.guestLink = 'bc';
            if (this.joinTimer !== null) {
              window.clearTimeout(this.joinTimer);
              this.joinTimer = null;
            }
            if (this.peer) {
              try {
                this.peer.destroy();
              } catch {
                // Ignore
              }
              this.peer = null;
            }
            this.onConnectingChange(false);
          }
          if (this.guestLink === 'bc' || msg.type === 'error') {
            if (msg.type === 'error' && this.guestLink === 'none') {
              this.resetSession(false);
            }
            this.onMessage(msg);
          }
        };
        const out: BcEnvelope = { kind: 'c2h', guestId: this.guestId, payload: joinPayload };
        bc.postMessage(out);
      } catch {
        this.bc = null;
      }
    }

    // 2. Cross-device link via PeerJS
    const peer = new Peer({
      config: { iceServers: ICE_SERVERS },
      debug: 0,
    });
    this.peer = peer;

    peer.on('open', () => {
      if (this.closed || this.peer !== peer || this.guestLink === 'bc') return;
      const conn = peer.connect(`${ROOM_PEER_PREFIX}${code}`, { reliable: true });
      this.guestConn = conn;

      conn.on('open', () => {
        if (this.guestLink === 'bc') {
          conn.close();
          return;
        }
        conn.send(JSON.stringify(joinPayload));
      });

      conn.on('data', (raw) => {
        if (typeof raw !== 'string') return;
        let msg: ServerMessage;
        try {
          msg = JSON.parse(raw) as ServerMessage;
        } catch {
          return;
        }
        if (this.guestLink === 'none' && msg.type === 'room_joined') {
          this.guestLink = 'peer';
          if (this.joinTimer !== null) {
            window.clearTimeout(this.joinTimer);
            this.joinTimer = null;
          }
          if (this.bc) {
            try {
              this.bc.close();
            } catch {
              // Ignore
            }
            this.bc = null;
          }
          this.onConnectingChange(false);
        }
        if (this.guestLink === 'peer' || msg.type === 'error') {
          if (msg.type === 'error' && this.guestLink === 'none') {
            this.resetSession(false);
          }
          this.onMessage(msg);
        }
      });

      conn.on('close', () => {
        if (this.guestLink === 'peer') {
          this.resetSession(true);
        }
      });
    });

    peer.on('error', () => {
      // Unified joinTimer reports error if BroadcastChannel did not connect either
    });
  }

  private sendToHost(msg: ClientMessage): void {
    if (this.guestLink === 'peer' && this.guestConn?.open) {
      try {
        this.guestConn.send(JSON.stringify(msg));
      } catch {
        // Ignore
      }
      return;
    }
    if (this.guestLink === 'bc' && this.bc) {
      try {
        const env: BcEnvelope = { kind: 'c2h', guestId: this.guestId, payload: msg };
        this.bc.postMessage(env);
      } catch {
        // Ignore
      }
    }
  }
}
