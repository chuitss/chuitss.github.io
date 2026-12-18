import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocket, WebSocketServer } from 'ws';
import { createArenaState, startNextRound, stepArena } from './src/game/engine';
import { ClientMessage, LatchedInput, NetArenaSnapshot, RoomSummary, ServerMessage } from './src/game/netTypes';
import { ArenaState, MapSizePreset, SimEvent, SlotConfig, TANK_PALETTES } from './src/game/types';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface ClientConn {
  ws: WebSocket;
  isAlive: boolean;
  roomCode: string | null;
  slotId: number | null;
  name: string;
  lastSentRound: number;
}

interface GameRoom {
  code: string;
  hostSlotId: number;
  slots: SlotConfig[];
  clients: Map<number, ClientConn>;
  inputs: Record<number, LatchedInput>;
  targetScore: number;
  mapSize: MapSizePreset;
  arena: ArenaState | null;
  roundOverTimer: number;
  eventBuffer: SimEvent[];
  lastTickMs: number;
  broadcastAccumMs: number;
  ignoreFireUntilMs: number;
  snapshotSeq: number;
  lastScorchCount: number;
}

const rooms = new Map<string, GameRoom>();
const connections = new Map<WebSocket, ClientConn>();

function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    if (!rooms.has(code)) return code;
  }
  return Math.random().toString(36).substring(2, 6).toUpperCase();
}

function sendMsg(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Ignore write error on closing socket
    }
  }
}

function toRoomSummary(room: GameRoom): RoomSummary {
  return {
    code: room.code,
    hostSlotId: room.hostSlotId,
    slots: room.slots.map((s) => ({
      ...s,
      connected: s.type === 'human' ? room.clients.has(s.id) : false,
    })),
    targetScore: room.targetScore,
    mapSize: room.mapSize,
    inGame: room.arena !== null,
  };
}

function clearRoomFireInputs(room: GameRoom, lockMs = 180): void {
  for (const key of Object.keys(room.inputs)) {
    const inp = room.inputs[Number(key)];
    inp.fireJustPressed = false;
    inp.fireHeld = false;
  }
  room.ignoreFireUntilMs = Date.now() + lockMs;
}

function buildSnapshot(
  arena: ArenaState,
  events: SimEvent[],
  includeMaze: boolean,
  includeScorch: boolean,
  seq: number
): NetArenaSnapshot {
  return {
    seq,
    phase: arena.phase,
    roundNumber: arena.roundNumber,
    targetScore: arena.targetScore,
    mapSize: arena.mapSize,
    maze: includeMaze ? { ...arena.maze, cells: [] } : undefined,
    tanks: arena.tanks.map(({ botMemory: _bm, ...rest }) => rest),
    projectiles: arena.projectiles,
    powerups: arena.powerups,
    scorchMarks: includeScorch ? arena.scorchMarks : undefined,
    roundTime: arena.roundTime,
    lastRoundWinnerId: arena.lastRoundWinnerId,
    matchWinnerId: arena.matchWinnerId,
    events,
  };
}

function broadcastRoomUpdate(room: GameRoom): void {
  const summary = toRoomSummary(room);
  for (const client of room.clients.values()) {
    sendMsg(client.ws, { type: 'room_updated', room: summary });
  }
}

function leaveCurrentRoom(conn: ClientConn): void {
  if (!conn.roomCode) return;
  const room = rooms.get(conn.roomCode);
  const slotId = conn.slotId;
  conn.roomCode = null;
  conn.slotId = null;
  conn.lastSentRound = -1;

  if (!room || slotId === null) return;
  room.clients.delete(slotId);
  delete room.inputs[slotId];

  if (!room.arena) {
    room.slots[slotId] = {
      id: slotId,
      type: 'empty',
      label: TANK_PALETTES[slotId].name,
      connected: false,
    };
  } else {
    const tank = room.arena.tanks.find((t) => t.id === slotId);
    if (tank) {
      tank.isBot = true;
      tank.label = `Бот ${slotId + 1}`;
    }
  }

  if (room.clients.size === 0) {
    rooms.delete(room.code);
    return;
  }

  if (room.hostSlotId === slotId) {
    const nextHost = room.clients.keys().next().value;
    if (nextHost !== undefined) {
      room.hostSlotId = nextHost;
    }
  }

  broadcastRoomUpdate(room);
}

function createInitialSlots(): SlotConfig[] {
  return [
    { id: 0, type: 'human', label: 'Игрок 1', connected: true },
    { id: 1, type: 'bot', label: 'Бот 2', connected: false },
    { id: 2, type: 'empty', label: 'Игрок 3', connected: false },
    { id: 3, type: 'empty', label: 'Игрок 4', connected: false },
  ];
}

function handleMessage(conn: ClientConn, raw: string): void {
  let msg: ClientMessage;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return;
    msg = parsed as ClientMessage;
  } catch {
    return;
  }

  if (msg.type === 'create_room') {
    leaveCurrentRoom(conn);
    const code = generateRoomCode();
    const slots = createInitialSlots();
    const playerName =
      typeof msg.playerName === 'string' && msg.playerName.trim()
        ? msg.playerName.trim().slice(0, 20)
        : 'Игрок 1';
    slots[0].label = playerName;

    const room: GameRoom = {
      code,
      hostSlotId: 0,
      slots,
      clients: new Map(),
      inputs: {},
      targetScore: msg.targetScore || 5,
      mapSize: msg.mapSize || 'medium',
      arena: null,
      roundOverTimer: 0,
      eventBuffer: [],
      lastTickMs: Date.now(),
      broadcastAccumMs: 0,
      ignoreFireUntilMs: 0,
      snapshotSeq: 0,
      lastScorchCount: -1,
    };
    room.clients.set(0, conn);
    conn.roomCode = code;
    conn.slotId = 0;
    conn.name = playerName;
    conn.lastSentRound = -1;
    rooms.set(code, room);

    sendMsg(conn.ws, {
      type: 'room_joined',
      code,
      playerSlotId: 0,
      room: toRoomSummary(room),
    });
    return;
  }

  if (msg.type === 'join_room') {
    if (typeof msg.code !== 'string') {
      sendMsg(conn.ws, { type: 'error', message: 'Неверный код комнаты' });
      return;
    }
    const code = msg.code.trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) {
      sendMsg(conn.ws, { type: 'error', message: 'Комната с таким кодом не найдена' });
      return;
    }
    if (room.arena) {
      sendMsg(conn.ws, { type: 'error', message: 'Матч в этой комнате уже идёт' });
      return;
    }

    let targetIdx = room.slots.findIndex((s) => s.type === 'empty');
    if (targetIdx === -1) {
      targetIdx = room.slots.findIndex((s) => s.type === 'bot');
    }
    if (targetIdx === -1) {
      sendMsg(conn.ws, { type: 'error', message: 'В комнате нет свободных мест (макс. 4)' });
      return;
    }

    leaveCurrentRoom(conn);
    const playerName =
      typeof msg.playerName === 'string' && msg.playerName.trim()
        ? msg.playerName.trim().slice(0, 20)
        : `Игрок ${targetIdx + 1}`;
    room.slots[targetIdx] = {
      id: targetIdx,
      type: 'human',
      label: playerName,
      connected: true,
    };
    room.clients.set(targetIdx, conn);
    conn.roomCode = code;
    conn.slotId = targetIdx;
    conn.name = playerName;
    conn.lastSentRound = -1;

    sendMsg(conn.ws, {
      type: 'room_joined',
      code,
      playerSlotId: targetIdx,
      room: toRoomSummary(room),
    });
    broadcastRoomUpdate(room);
    return;
  }

  if (msg.type === 'leave_room') {
    leaveCurrentRoom(conn);
    return;
  }

  const room = conn.roomCode ? rooms.get(conn.roomCode) : undefined;
  if (!room || conn.slotId === null) return;

  if (msg.type === 'set_slot') {
    if (conn.slotId !== room.hostSlotId || room.arena) return;
    const idx = msg.slotIndex;
    if (idx < 0 || idx >= 4) return;
    if (room.slots[idx].type === 'human' && room.clients.has(idx)) return;
    room.slots[idx] = {
      id: idx,
      type: msg.mode,
      label: msg.mode === 'bot' ? `Бот ${idx + 1}` : TANK_PALETTES[idx].name,
      connected: false,
    };
    broadcastRoomUpdate(room);
    return;
  }

  if (msg.type === 'update_config') {
    if (conn.slotId !== room.hostSlotId || room.arena) return;
    room.targetScore = msg.targetScore;
    room.mapSize = msg.mapSize;
    broadcastRoomUpdate(room);
    return;
  }

  if (msg.type === 'start_match') {
    if (conn.slotId !== room.hostSlotId) return;
    const activeCount = room.slots.filter((s) => s.type !== 'empty').length;
    if (activeCount < 2) {
      sendMsg(conn.ws, { type: 'error', message: 'Добавьте хотя бы 2 участников (игрока или бота)' });
      return;
    }
    room.arena = createArenaState(
      {
        slots: room.slots,
        targetScore: room.targetScore,
        mapSize: room.mapSize,
      },
      undefined,
      'playing'
    );
    room.roundOverTimer = 0;
    room.eventBuffer = [];
    room.lastTickMs = Date.now();
    room.broadcastAccumMs = 33; // Send first snapshot right away
    clearRoomFireInputs(room, 180);
    for (const c of room.clients.values()) c.lastSentRound = -1;
    broadcastRoomUpdate(room);
    return;
  }

  if (msg.type === 'restart_match') {
    if (conn.slotId !== room.hostSlotId || !room.arena) return;
    startNextRound(room.arena, undefined, true);
    room.roundOverTimer = 0;
    room.eventBuffer = [];
    room.broadcastAccumMs = 33;
    clearRoomFireInputs(room, 180);
    for (const c of room.clients.values()) c.lastSentRound = -1;
    return;
  }

  if (msg.type === 'return_lobby') {
    if (conn.slotId !== room.hostSlotId) return;
    room.arena = null;
    room.eventBuffer = [];
    room.lastScorchCount = -1;
    broadcastRoomUpdate(room);
    return;
  }

  if (msg.type === 'request_sync') {
    if (room.arena) {
      conn.lastSentRound = -1;
      room.broadcastAccumMs = 33;
    }
    return;
  }

  if (msg.type === 'input') {
    const prev = room.inputs[conn.slotId];
    const allowFire = Date.now() >= room.ignoreFireUntilMs;
    room.inputs[conn.slotId] = {
      forward: msg.forward,
      backward: msg.backward,
      left: msg.left,
      right: msg.right,
      fireJustPressed: allowFire ? Boolean(prev?.fireJustPressed || msg.fireJustPressed) : false,
      fireHeld: allowFire ? msg.fireHeld : false,
    };
  }
}

async function startServer() {
  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  server.on('upgrade', (request, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(request.url || '/', 'http://localhost').pathname;
    } catch {
      return;
    }
    if (pathname === '/ws') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    }
  });

  wss.on('connection', (ws) => {
    const conn: ClientConn = {
      ws,
      isAlive: true,
      roomCode: null,
      slotId: null,
      name: 'Игрок',
      lastSentRound: -1,
    };
    connections.set(ws, conn);

    ws.on('pong', () => {
      conn.isAlive = true;
    });

    ws.on('message', (data) => {
      conn.isAlive = true;
      handleMessage(conn, data.toString());
    });

    ws.on('error', () => {
      // Handled safely by close event; prevents unhandled error crash
    });

    ws.on('close', () => {
      leaveCurrentRoom(conn);
      connections.delete(ws);
    });
  });

  // 20s ping/pong heartbeat to keep idle lobby sockets alive behind proxies/NAT
  // and terminate dead connections cleanly.
  setInterval(() => {
    for (const conn of connections.values()) {
      if (!conn.isAlive) {
        try {
          conn.ws.terminate();
        } catch {
          // Ignore
        }
        continue;
      }
      conn.isAlive = false;
      try {
        conn.ws.ping();
      } catch {
        try {
          conn.ws.terminate();
        } catch {
          // Ignore
        }
      }
    }
  }, 20000);

  // Server-authoritative 60Hz simulation tick, ~33Hz lightweight snapshot broadcast
  setInterval(() => {
    const now = Date.now();
    for (const room of rooms.values()) {
      if (!room.arena) continue;
      const elapsedMs = Math.max(1, now - room.lastTickMs);
      const dt = Math.min(0.05, elapsedMs / 1000);
      room.lastTickMs = now;
      room.broadcastAccumMs += elapsedMs;

      if (room.arena.phase === 'playing') {
        stepArena(room.arena, room.inputs, dt);
        for (const key of Object.keys(room.inputs)) {
          room.inputs[Number(key)].fireJustPressed = false;
        }
        if (room.arena.events.length > 0) {
          room.eventBuffer.push(...room.arena.events);
        }
      } else if (room.arena.phase === 'round_over') {
        room.roundOverTimer += dt;
        if (room.roundOverTimer >= 1.8) {
          room.roundOverTimer = 0;
          startNextRound(room.arena, undefined, false);
          clearRoomFireInputs(room, 180);
          for (const c of room.clients.values()) c.lastSentRound = -1;
          room.broadcastAccumMs = 33;
        }
      }

      if (room.broadcastAccumMs >= 30 || room.eventBuffer.length > 0) {
        room.broadcastAccumMs = 0;
        const seq = ++room.snapshotSeq;
        const scorchChanged = room.arena.scorchMarks.length !== room.lastScorchCount;
        let fullSnap: NetArenaSnapshot | null = null;
        let deltaSnap: NetArenaSnapshot | null = null;

        for (const client of room.clients.values()) {
          const needsMaze = client.lastSentRound !== room.arena.roundNumber;
          if (needsMaze) {
            if (!fullSnap) {
              fullSnap = buildSnapshot(room.arena, room.eventBuffer, true, true, seq);
            }
            sendMsg(client.ws, { type: 'arena_snapshot', state: fullSnap });
            client.lastSentRound = room.arena.roundNumber;
          } else {
            if (!deltaSnap) {
              deltaSnap = buildSnapshot(room.arena, room.eventBuffer, false, scorchChanged, seq);
            }
            sendMsg(client.ws, { type: 'arena_snapshot', state: deltaSnap });
          }
        }
        room.lastScorchCount = room.arena.scorchMarks.length;
        room.eventBuffer = [];
      }
    }
  }, 16);

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  server.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${port}`);
  });
}

startServer();
