import Peer, { DataConnection } from 'peerjs';
import {
  createEmptyDiagnostics,
  getRtcConfiguration,
  loadIceServers,
  NetworkDiagnostics,
} from '../config/network';
import { MqttClusterId, MqttClusterPool } from '../services/mqttPool';
import { extractWebRtcStats, RollingRtt } from '../utils/diagnostics';
import { createArenaState, startNextRound, stepArena } from './engine';
import {
  canSendNonCriticalSnapshot,
  clampTargetScore,
  expireStaleInputs,
  INPUT_TIMEOUT_MS,
  sanitizeMapSize,
  sanitizePlayerName,
} from './netHelpers';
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
  getDiagnostics?(): Promise<NetworkDiagnostics>;
}

const ROOM_PEER_PREFIX = 'chuits-tanks-';
const HOST_READY_TIMEOUT_MS = 20000;
const GUEST_JOIN_TIMEOUT_MS = 22000;
const GUEST_JOIN_RETRY_MS = 1000;
const HEARTBEAT_INTERVAL_MS = 3000;
const PING_INTERVAL_MS = 2000;
const HOST_GUEST_TIMEOUT_MS = 18000;
const GUEST_HOST_TIMEOUT_MS = 16000;
const MQTT_SNAP_INTERVAL_MS = 80; // ~12.5 Hz (reliable delivery on HiveMQ/EMQX)
const MQTT_INPUT_KEEPALIVE_MS = 220;
const MAX_SEEN_MSG_IDS = 2500;

const CRITICAL_EVENTS = new Set<SimEvent['type']>([
  'shoot',
  'tank_destroyed',
  'round_end',
  'powerup_pickup',
  'shield_pickup',
  'shield_break',
  'missile_explode',
]);

interface WireEnvelope {
  kind: 'c2h' | 'h2c' | 'host-closed' | 'hb' | 'upgrade_link';
  guestId: string;
  msgId?: string;
  peerJsId?: string;
  failedConnectionId?: string;
  payload?: ClientMessage | ServerMessage;
}

interface RemoteClient {
  guestId: string;
  slotId: number;
  link: 'bc' | 'peer' | 'mqtt';
  mqttSeen: boolean;
  clusters: Set<MqttClusterId>;
  lastSeenMs: number;
  lastSentRound: number;
  peerConn?: DataConnection;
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

function topicC2H(code: string): string {
  return `chuits-hub/tanks/v1/${code}/c2h`;
}

function topicH2C(code: string): string {
  return `chuits-hub/tanks/v1/${code}/h2c`;
}

const r1 = (n: number): number => Math.round(n * 10) / 10;
const r2 = (n: number): number => Math.round(n * 100) / 100;

function buildSnapshot(
  arena: ArenaState,
  events: SimEvent[],
  includeMaze: boolean,
  includeScorch: boolean,
  seq: number
): NetArenaSnapshot {
  return {
    seq,
    ts: Date.now(),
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

function buildCompactSnapshot(
  arena: ArenaState,
  events: SimEvent[],
  includeMaze: boolean,
  includeScorch: boolean,
  seq: number
): NetArenaSnapshot {
  return {
    seq,
    ts: Date.now(),
    phase: arena.phase,
    roundNumber: arena.roundNumber,
    targetScore: arena.targetScore,
    mapSize: arena.mapSize,
    maze: includeMaze ? { ...arena.maze, cells: [] } : undefined,
    tanks: arena.tanks.map(({ botMemory: _bm, ...t }) => ({
      ...t,
      x: r1(t.x),
      y: r1(t.y),
      angle: r2(t.angle),
      reloadTimer: r1(t.reloadTimer),
      fireCooldown: r1(t.fireCooldown),
      shieldTimer: r1(t.shieldTimer),
      invulnTimer: r1(t.invulnTimer),
      recoil: r1(t.recoil),
      hitFlash: r1(t.hitFlash),
      deathTimer: r1(t.deathTimer),
    })),
    projectiles: arena.projectiles.map((p) => ({
      ...p,
      x: r1(p.x),
      y: r1(p.y),
      vx: r1(p.vx),
      vy: r1(p.vy),
      angle: r2(p.angle),
      age: r1(p.age),
      trail: [],
    })),
    powerups: arena.powerups.map((pw) => ({
      ...pw,
      age: r1(pw.age),
    })),
    scorchMarks: includeScorch ? arena.scorchMarks : undefined,
    roundTime: r1(arena.roundTime),
    lastRoundWinnerId: arena.lastRoundWinnerId,
    matchWinnerId: arena.matchWinnerId,
    events,
  };
}

/**
 * Host-authoritative room transport backed by BroadcastChannel (same browser),
 * PeerJS WebRTC (direct port-443 signaling), and MqttClusterPool (public MQTT
 * relay for strict NAT / static hosting such as GitHub Pages).
 */
export class StaticP2pRoomTransport implements RoomTransport {
  private readonly onMessage: (msg: ServerMessage) => void;
  private readonly onClose: () => void;
  private readonly onConnectingChange: (connecting: boolean) => void;
  private readonly onBackgroundWarning?: (hidden: boolean) => void;

  private closed = false;
  private role: 'idle' | 'host' | 'guest' = 'idle';
  private peer: Peer | null = null;
  private pool: MqttClusterPool | null = null;
  private bc: BroadcastChannel | null = null;
  private seenMsgIds = new Set<string>();
  private heartbeatTimer: number | null = null;
  private pingTimer: number | null = null;
  private iceServers: RTCIceServer[] = [];
  private rttTracker = new RollingRtt(20);
  private reconnectCount = 0;

  // Host state
  private roomCode = '';
  private hostPeerJsId = '';
  private hostReadyEmitted = false;
  private hostMqttReady = false;
  private hostPeerReady = false;
  private hostReadyTimer: number | null = null;
  private slots: SlotConfig[] = [];
  private targetScore = 5;
  private mapSize: MapSizePreset = 'medium';
  private clientsBySlot = new Map<number, RemoteClient>();
  private clientsByGuestId = new Map<string, RemoteClient>();
  private pendingGuestClusters = new Map<string, Set<MqttClusterId>>();
  private inputs: Record<number, LatchedInput> = {};
  private lastInputMs: Record<number, number> = {};
  private arena: ArenaState | null = null;
  private roundOverTimer = 0;
  private eventBuffer: SimEvent[] = [];
  private mqttEventBuffer: SimEvent[] = [];
  private lastTickMs = 0;
  private broadcastAccumMs = 0;
  private lastMqttSnapMs = 0;
  private forceMqttSync = false;
  private ignoreFireUntilMs = 0;
  private tickTimer: number | null = null;
  private tickWorker: Worker | null = null;
  private tickWorkerUrl: string | null = null;
  private wakeLock: { release: () => Promise<void> } | null = null;
  private hostVisHandler: (() => void) | null = null;
  private hostLastSentRound = -1;
  private snapshotSeq = 0;
  private snapshotSource?: RemoteClient['link'];
  private snapshotOffset = 0;
  private lastGuestSeq = 0;
  private mqttSnapshotSeq = 0;
  private lastScorchCount = -1;
  private lastMqttScorchCount = -1;

  // Guest state
  private guestId = `g-${Math.random().toString(36).slice(2, 8)}-${Date.now().toString(36).slice(-3)}`;
  private guestLink: 'none' | 'peer' | 'bc' | 'mqtt' = 'none';
  private guestJoined = false;
  private guestMqttReady = false;
  private failedConnectionId?: string;
  private guestConn: DataConnection | null = null;
  private guestJoinPayload: ClientMessage | null = null;
  private joinTimer: number | null = null;
  private joinRetryTimer: number | null = null;
  private hostLastSeenMs = 0;
  private hostClusters = new Set<MqttClusterId>();
  private targetHostPeerJsId = '';
  private guestPeerDialing = false;
  private guestPeerAttempts = 0;
  private guestPeerDialTimer: number | null = null;
  private guestPeerRetryTimer: number | null = null;
  private lastMqttInputKey = '';
  private lastMqttInputMs = 0;

  constructor(opts: {
    onMessage: (msg: ServerMessage) => void;
    onClose: () => void;
    onConnectingChange: (connecting: boolean) => void;
    onBackgroundWarning?: (hidden: boolean) => void;
  }) {
    this.onMessage = opts.onMessage;
    this.onClose = opts.onClose;
    this.onConnectingChange = opts.onConnectingChange;
    this.onBackgroundWarning = opts.onBackgroundWarning;
  }

  public isOpen(): boolean {
    return !this.closed;
  }

  private makeMsgId(): string {
    return `${this.guestId.slice(-4)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  private isDuplicateMsg(msgId?: string): boolean {
    if (!msgId) return false;
    if (this.seenMsgIds.has(msgId)) return true;
    this.seenMsgIds.add(msgId);
    if (this.seenMsgIds.size > MAX_SEEN_MSG_IDS) {
      const first = this.seenMsgIds.values().next().value;
      if (first) this.seenMsgIds.delete(first);
    }
    return false;
  }

  public async getDiagnostics(): Promise<NetworkDiagnostics> {
    const diag = createEmptyDiagnostics();
    const mqttDiag = this.pool?.getDiagnostics();
    diag.reconnectCount = this.reconnectCount + (mqttDiag?.reconnectCount ?? 0);

    if (this.role === 'host') {
      const firstRemote = Array.from(this.clientsBySlot.values())[0];
      if (!firstRemote) {
        diag.transport = this.pool?.hasAnyConnected() ? 'MQTT' : this.peer ? 'PeerJS' : 'None';
        diag.connectionType = 'N/A';
        diag.rttMs = mqttDiag?.rttMs ?? null;
        diag.avgRttMs = mqttDiag?.avgRttMs ?? null;
        diag.note = 'Хост-сессия (ожидание подключения игроков)';
        return diag;
      }
      if (firstRemote.link === 'bc') {
        diag.transport = 'BroadcastChannel';
        diag.connectionType = 'Local';
        diag.rttMs = 0;
        diag.avgRttMs = 0;
        return diag;
      }
      if (firstRemote.link === 'peer' && firstRemote.peerConn) {
        const dc = (firstRemote.peerConn as DataConnection & { dataChannel?: RTCDataChannel }).dataChannel;
        const pc = (firstRemote.peerConn as DataConnection & { peerConnection?: RTCPeerConnection }).peerConnection;
        const rtc = await extractWebRtcStats(pc);
        diag.transport = 'PeerJS';
        diag.connectionType = rtc.connectionType;
        diag.iceState = rtc.iceState;
        diag.rttMs = rtc.rttMs;
        diag.avgRttMs = rtc.rttMs;
        diag.packetLossPct = rtc.packetLossPct;
        diag.bufferedAmountBytes = dc?.bufferedAmount ?? null;
        return diag;
      }
      diag.transport = 'MQTT';
      diag.connectionType = 'Relay';
      diag.rttMs = mqttDiag?.rttMs ?? null;
      diag.avgRttMs = mqttDiag?.avgRttMs ?? null;
      return diag;
    }

    if (this.role === 'guest') {
      if (this.guestLink === 'bc') {
        diag.transport = 'BroadcastChannel';
        diag.connectionType = 'Local';
        diag.rttMs = this.rttTracker.getLast();
        diag.avgRttMs = this.rttTracker.getAverage();
        return diag;
      }
      if (this.guestLink === 'peer' && this.guestConn) {
        const dc = (this.guestConn as DataConnection & { dataChannel?: RTCDataChannel }).dataChannel;
        const pc = (this.guestConn as DataConnection & { peerConnection?: RTCPeerConnection }).peerConnection;
        const rtc = await extractWebRtcStats(pc);
        diag.transport = 'PeerJS';
        diag.connectionType = rtc.connectionType;
        diag.iceState = rtc.iceState;
        diag.rttMs = this.rttTracker.getLast() ?? rtc.rttMs;
        diag.avgRttMs = this.rttTracker.getAverage() ?? rtc.rttMs;
        diag.packetLossPct = rtc.packetLossPct;
        diag.bufferedAmountBytes = dc?.bufferedAmount ?? null;
        return diag;
      }
      diag.transport = 'MQTT';
      diag.connectionType = 'Relay';
      diag.rttMs = this.rttTracker.getLast() ?? mqttDiag?.rttMs ?? null;
      diag.avgRttMs = this.rttTracker.getAverage() ?? mqttDiag?.avgRttMs ?? null;
      return diag;
    }

    return diag;
  }

  private stopHostTickLoop(): void {
    if (this.tickTimer !== null) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.tickWorker) {
      try {
        this.tickWorker.postMessage('stop');
        this.tickWorker.terminate();
      } catch {
        // Ignore
      }
      this.tickWorker = null;
    }
    if (this.tickWorkerUrl) {
      try {
        URL.revokeObjectURL(this.tickWorkerUrl);
      } catch {
        // Ignore
      }
      this.tickWorkerUrl = null;
    }
  }

  private acquireWakeLock(): void {
    if (typeof navigator === 'undefined') return;
    const wl = (navigator as Navigator & { wakeLock?: { request: (type: string) => Promise<{ release: () => Promise<void> }> } }).wakeLock;
    if (!wl || this.wakeLock) return;
    wl.request('screen')
      .then((lock) => {
        if (this.closed || this.role !== 'host') {
          void lock.release().catch(() => {});
          return;
        }
        this.wakeLock = lock;
      })
      .catch(() => {
        // Wake Lock may be denied by browser policy; ignore gracefully
      });
  }

  private releaseWakeLock(): void {
    if (this.wakeLock) {
      const lock = this.wakeLock;
      this.wakeLock = null;
      void lock.release().catch(() => {});
    }
  }

  public send(msg: ClientMessage): void {
    if (this.closed) return;

    if (msg.type === 'create_room') {
      this.resetSession(false);
      void this.startHost(clampTargetScore(msg.targetScore), sanitizeMapSize(msg.mapSize), msg.playerName);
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
    if (this.role === 'host') {
      this.notifyHostClosed();
    } else if (this.role === 'guest') {
      this.sendToHost({ type: 'leave_room' });
    }
    this.closed = true;
    this.resetSession(false);
  }

  private resetSession(emitClose: boolean): void {
    this.stopHostTickLoop();
    this.releaseWakeLock();
    if (this.hostVisHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.hostVisHandler);
      this.hostVisHandler = null;
      this.onBackgroundWarning?.(false);
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.hostReadyTimer !== null) {
      window.clearTimeout(this.hostReadyTimer);
      this.hostReadyTimer = null;
    }
    if (this.joinTimer !== null) {
      window.clearTimeout(this.joinTimer);
      this.joinTimer = null;
    }
    if (this.joinRetryTimer !== null) {
      window.clearInterval(this.joinRetryTimer);
      this.joinRetryTimer = null;
    }

    this.clientsBySlot.forEach((c) => {
      if (c.peerConn) {
        try {
          c.peerConn.close();
        } catch {
          // Ignore
        }
      }
    });
    this.clientsBySlot.clear();
    this.clientsByGuestId.clear();
    this.pendingGuestClusters.clear();
    this.inputs = {};
    this.lastInputMs = {};
    this.arena = null;
    this.eventBuffer = [];
    this.mqttEventBuffer = [];
    this.roomCode = '';
    this.hostPeerJsId = '';
    this.hostReadyEmitted = false;
    this.hostMqttReady = false;
    this.hostPeerReady = false;
    this.hostLastSentRound = -1;
    this.snapshotSeq = 0;
    this.snapshotSource = undefined;
    this.snapshotOffset = this.lastGuestSeq = 0;
    this.mqttSnapshotSeq = 0;
    this.lastScorchCount = -1;
    this.lastMqttScorchCount = -1;
    this.forceMqttSync = false;

    if (this.guestConn) {
      try {
        this.guestConn.close();
      } catch {
        // Ignore
      }
      this.guestConn = null;
    }
    this.guestLink = 'none';
    this.guestJoined = false;
    this.guestMqttReady = false;
    this.guestJoinPayload = null;
    this.hostLastSeenMs = 0;
    this.failedConnectionId = undefined;
    this.hostClusters.clear();
    this.targetHostPeerJsId = '';
    this.guestPeerDialing = false;
    this.guestPeerAttempts = 0;
    if (this.guestPeerDialTimer !== null) {
      window.clearTimeout(this.guestPeerDialTimer);
      this.guestPeerDialTimer = null;
    }
    if (this.guestPeerRetryTimer !== null) {
      window.clearTimeout(this.guestPeerRetryTimer);
      this.guestPeerRetryTimer = null;
    }
    this.lastMqttInputKey = '';
    this.lastMqttInputMs = 0;
    this.seenMsgIds.clear();

    if (this.bc) {
      try {
        this.bc.close();
      } catch {
        // Ignore
      }
      this.bc = null;
    }
    if (this.pool) {
      this.pool.destroy();
      this.pool = null;
    }
    if (this.peer) {
      const p = this.peer;
      this.peer = null;
      try {
        p.destroy();
      } catch {
        // Ignore
      }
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
        connected: s.type === 'human' ? s.id === 0 || this.clientsBySlot.has(s.id) : false,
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

  private pickPreferredCluster(peerClusters: Set<MqttClusterId>): MqttClusterId | undefined {
    const connected = this.pool?.getConnectedClusters() || [];
    if (connected.length === 0) return undefined;
    for (const cid of connected) {
      if (peerClusters.has(cid)) return cid;
    }
    return connected[0];
  }

  private sendToRemoteClient(
    client: RemoteClient,
    msg: ServerMessage,
    reliableAllClusters = false
  ): void {
    const env: WireEnvelope = {
      kind: 'h2c',
      guestId: client.guestId,
      msgId: this.makeMsgId(),
      payload: msg,
    };

    if (client.link === 'bc' && this.bc) {
      try {
        this.bc.postMessage(env);
      } catch {
        // Ignore
      }
      return;
    }

    if (client.link === 'peer' && client.peerConn?.open) {
      const dc = (client.peerConn as DataConnection & { dataChannel?: RTCDataChannel }).dataChannel;
      // Skip non-critical arena snapshots when WebRTC DataChannel send buffer is congested
      if (
        !reliableAllClusters &&
        msg.type === 'arena_snapshot' &&
        !msg.state.maze &&
        (!msg.state.events || msg.state.events.length === 0) &&
        dc &&
        !canSendNonCriticalSnapshot(dc.bufferedAmount)
      ) {
        return;
      }
      try {
        client.peerConn.send(JSON.stringify(env));
        return;
      } catch {
        // Fall through to MQTT if available
      }
    }

    if (this.pool && this.roomCode) {
      const serialized = JSON.stringify(env);
      const topic = topicH2C(this.roomCode);
      if (reliableAllClusters) {
        this.pool.publishAll(topic, serialized);
      } else {
        const preferred = this.pickPreferredCluster(client.clusters);
        if (!preferred || !this.pool.publishToCluster(preferred, topic, serialized)) {
          this.pool.publishAll(topic, serialized);
        }
      }
    }
  }

  private sendDirectEnvelope(
    via: 'bc' | 'peer' | 'mqtt',
    guestId: string,
    msg: ServerMessage,
    peerConn?: DataConnection
  ): void {
    const env: WireEnvelope = {
      kind: 'h2c',
      guestId,
      msgId: this.makeMsgId(),
      payload: msg,
    };
    if (via === 'bc' && this.bc) {
      try {
        this.bc.postMessage(env);
      } catch {
        // Ignore
      }
      return;
    }
    if (via === 'peer' && peerConn?.open) {
      try {
        peerConn.send(JSON.stringify(env));
      } catch {
        // Ignore
      }
      return;
    }
    if (this.pool && this.roomCode) {
      this.pool.publishAll(topicH2C(this.roomCode), JSON.stringify(env));
    }
  }

  private broadcastRoomUpdate(): void {
    const summary = this.toRoomSummary();
    const msg: ServerMessage = { type: 'room_updated', room: summary };
    this.onMessage(msg);

    let hasMqtt = false;
    for (const client of this.clientsBySlot.values()) {
      if (client.link === 'mqtt') {
        hasMqtt = true;
      } else {
        this.sendToRemoteClient(client, msg, true);
      }
    }
    if (hasMqtt && this.pool && this.roomCode) {
      const env: WireEnvelope = {
        kind: 'h2c',
        guestId: '*',
        msgId: this.makeMsgId(),
        payload: msg,
      };
      this.pool.publishAll(topicH2C(this.roomCode), JSON.stringify(env));
    }
  }

  private notifyHostClosed(): void {
    const env: WireEnvelope = { kind: 'host-closed', guestId: '*', msgId: this.makeMsgId() };
    if (this.bc) {
      try {
        this.bc.postMessage(env);
      } catch {
        // Ignore
      }
    }
    const serialized = JSON.stringify(env);
    for (const client of this.clientsBySlot.values()) {
      if (client.peerConn?.open) {
        try {
          client.peerConn.send(serialized);
        } catch {
          // Ignore
        }
      }
    }
    if (this.pool && this.roomCode) {
      this.pool.publishAll(topicH2C(this.roomCode), serialized);
    }
  }

  private initHostPeer(requestedPeerId: string, attempt: number): void {
    if (this.closed || this.role !== 'host') return;
    try {
      const peer = new Peer(requestedPeerId, {
        config: getRtcConfiguration(this.iceServers),
        debug: 0,
      });
      this.peer = peer;

      peer.on('open', (assignedId) => {
        if (this.closed || this.peer !== peer) {
          try {
            peer.destroy();
          } catch {
            // Ignore
          }
          return;
        }
        this.hostPeerJsId = assignedId;
        this.hostPeerReady = true;
        this.maybeFinishHostReady();
        // Advertise PeerJS ID immediately to any guests already connected via MQTT
        if (this.hostReadyEmitted && this.pool && this.roomCode && this.clientsByGuestId.size > 0) {
          const hbEnv: WireEnvelope = {
            kind: 'hb',
            guestId: '*',
            msgId: this.makeMsgId(),
            peerJsId: assignedId,
          };
          this.pool.publishAll(topicH2C(this.roomCode), JSON.stringify(hbEnv));
        }
      });

      peer.on('connection', (conn) => {
        if (this.closed || this.peer !== peer) {
          try {
            conn.close();
          } catch {
            // Ignore
          }
          return;
        }
        conn.on('data', (raw) => {
          if (typeof raw !== 'string') return;
          let env: WireEnvelope;
          try {
            env = JSON.parse(raw) as WireEnvelope;
          } catch {
            return;
          }
          if (!env || typeof env !== 'object' || !env.guestId) return;
          if (this.isDuplicateMsg(env.msgId)) return;

          if (env.kind === 'upgrade_link') {
            const existing = this.clientsByGuestId.get(env.guestId);
            if (existing) {
              existing.link = 'peer';
              existing.peerConn = conn;
              existing.lastSeenMs = Date.now();
              if (this.arena) {
                existing.lastSentRound = -1;
              }
              this.sendToRemoteClient(existing, {
                type: 'room_updated',
                room: this.toRoomSummary(),
              }, true);
            }
            return;
          }

          if (env.kind === 'hb') {
            const existing = this.clientsByGuestId.get(env.guestId);
            if (existing) existing.lastSeenMs = Date.now();
            return;
          }

          if (env.kind === 'c2h' && env.payload) {
            this.handleRemoteClientPayload(
              env.guestId,
              env.payload as ClientMessage,
              'peer',
              undefined,
              conn
            );
          }
        });

        const handleConnDrop = () => {
          for (const client of this.clientsByGuestId.values()) {
            if (client.peerConn === conn) {
              client.peerConn = undefined;
              if (this.pool?.hasAnyConnected()) {
                // Seamless downgrade back to MQTT relay without dropping the player
                client.link = 'mqtt';
                client.lastSentRound = -1;
                this.forceMqttSync = true;
                client.lastSeenMs = Date.now();
              } else {
                this.removeRemoteClient(client.guestId);
              }
              break;
            }
          }
        };

        conn.on('close', handleConnDrop);
        conn.on('error', handleConnDrop);
      });

      peer.on('error', (err) => {
        if (this.closed || this.peer !== peer) return;
        if (err.type === 'unavailable-id') {
          this.peer = null;
          try {
            peer.destroy();
          } catch {
            // Ignore
          }
          if (!this.hostReadyEmitted && !this.hostMqttReady && attempt < 3) {
            const ts = this.targetScore;
            const ms = this.mapSize;
            const name = this.slots[0]?.label;
            this.resetSession(false);
            this.startHost(ts, ms, name, attempt + 1);
            return;
          }
          // Room code is already live on MQTT — register a bounded auxiliary PeerJS ID
          if (attempt < 6) {
            const auxId = `${ROOM_PEER_PREFIX}${this.roomCode}-${Math.random().toString(36).slice(2, 6)}`;
            this.initHostPeer(auxId, attempt + 1);
          }
          return;
        }
        // Other PeerJS errors are non-fatal if MQTT relay is available;
        // hostReadyTimer handles total failure cleanly.
      });
    } catch {
      // WebRTC/PeerJS unavailable — MQTT relay remains active
    }
  }

  private async startHost(
    targetScore: number,
    mapSize: MapSizePreset,
    playerNameRaw?: string,
    attempt = 0
  ): Promise<void> {
    if (this.closed) return;
    this.role = 'host';
    this.targetScore = clampTargetScore(targetScore);
    this.mapSize = sanitizeMapSize(mapSize);
    this.slots = createInitialSlots();
    this.slots[0].label = sanitizePlayerName(playerNameRaw, 'Игрок 1');
    this.onConnectingChange(true);

    const code = generateRoomCode();
    this.roomCode = code;
    this.hostReadyEmitted = false;
    this.hostMqttReady = false;
    this.hostPeerReady = false;

    const c2h = topicC2H(code);

    this.hostReadyTimer = window.setTimeout(() => {
      this.hostReadyTimer = null;
      if (!this.hostReadyEmitted && this.role === 'host' && !this.closed) {
        this.resetSession(false);
        this.onMessage({
          type: 'error',
          message: 'Не удалось создать онлайн-комнату. Проверьте подключение к сети.',
        });
      }
    }, HOST_READY_TIMEOUT_MS);

    // 1. MQTT relay pool (works across strict NAT & static hosting)
    const pool = new MqttClusterPool({
      clientPrefix: 'cht',
      onMessage: (_topic, payload, clusterId) => {
        if (this.closed || this.role !== 'host') return;
        let env: WireEnvelope;
        try {
          env = JSON.parse(payload) as WireEnvelope;
        } catch {
          return;
        }
        if (!env || typeof env !== 'object' || !env.guestId) return;

        // Track reachable clusters & liveness BEFORE msgId deduplication
        const existing = this.clientsByGuestId.get(env.guestId);
        if (existing) {
          existing.clusters.add(clusterId);
          existing.mqttSeen = true;
          existing.lastSeenMs = Date.now();
        } else {
          let set = this.pendingGuestClusters.get(env.guestId);
          if (!set) {
            set = new Set<MqttClusterId>();
            this.pendingGuestClusters.set(env.guestId, set);
          }
          set.add(clusterId);
        }

        if (this.isDuplicateMsg(env.msgId)) return;
        // A half-open data channel can stay open on the host. Only retire
        // the connection identified by the guest, never a later upgrade.
        if (existing?.link === 'peer' && env.failedConnectionId &&
            existing.peerConn?.connectionId === env.failedConnectionId) {
          const stale = existing.peerConn;
          existing.peerConn = undefined;
          existing.link = 'mqtt';
          existing.lastSentRound = -1;
          this.forceMqttSync = true;
          stale.close();
        }
        if (env.kind === 'hb') return;
        if (env.kind === 'c2h' && env.payload) {
          this.handleRemoteClientPayload(
            env.guestId,
            env.payload as ClientMessage,
            'mqtt',
            clusterId
          );
        }
      },
      onTopicSubscribed: (_clusterId, topic) => {
        if (this.closed || this.pool !== pool || topic !== c2h) return;
        this.hostMqttReady = true;
        this.maybeFinishHostReady();
      },
    });
    this.pool = pool;
    pool.subscribe(c2h);

    // 2. Load TURN/ICE configuration and open PeerJS direct link (optional low-latency upgrade)
    this.iceServers = await loadIceServers();
    if (this.closed || this.role !== 'host' || this.roomCode !== code) return;
    this.initHostPeer(`${ROOM_PEER_PREFIX}${code}`, attempt);
  }

  private maybeFinishHostReady(): void {
    if (this.closed || this.role !== 'host' || this.hostReadyEmitted) return;
    if (!this.hostMqttReady && !this.hostPeerReady) return;
    this.hostReadyEmitted = true;
    if (this.hostReadyTimer !== null) {
      window.clearTimeout(this.hostReadyTimer);
      this.hostReadyTimer = null;
    }

    const code = this.roomCode;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const bc = new BroadcastChannel(`${ROOM_PEER_PREFIX}${code}`);
        this.bc = bc;
        bc.onmessage = (ev) => {
          const env = ev.data as WireEnvelope | undefined;
          if (!env || env.kind !== 'c2h' || !env.guestId || !env.payload) return;
          if (this.isDuplicateMsg(env.msgId)) return;
          this.handleRemoteClientPayload(env.guestId, env.payload as ClientMessage, 'bc');
        };
      } catch {
        this.bc = null;
      }
    }

    // Periodic heartbeat to keep guests informed host is alive & drop silent MQTT guests
    this.heartbeatTimer = window.setInterval(() => {
      if (this.closed || this.role !== 'host') return;
      const now = Date.now();
      const hbEnv: WireEnvelope = {
        kind: 'hb',
        guestId: '*',
        msgId: this.makeMsgId(),
        peerJsId: this.hostPeerJsId || undefined,
      };
      if (this.bc) {
        try {
          this.bc.postMessage(hbEnv);
        } catch {
          // Ignore
        }
      }
      if (this.pool && this.roomCode) {
        const hasMqttGuest = Array.from(this.clientsBySlot.values()).some((c) => c.link === 'mqtt');
        if (hasMqttGuest) {
          this.pool.publishAll(topicH2C(this.roomCode), JSON.stringify(hbEnv));
        }
      }
      for (const client of Array.from(this.clientsBySlot.values())) {
        if (client.link === 'mqtt' && now - client.lastSeenMs > HOST_GUEST_TIMEOUT_MS) {
          this.removeRemoteClient(client.guestId);
        }
      }
    }, HEARTBEAT_INTERVAL_MS);

    this.acquireWakeLock();
    if (typeof document !== 'undefined') {
      this.hostVisHandler = () => {
        if (this.role !== 'host') return;
        const hidden = document.visibilityState === 'hidden';
        this.onBackgroundWarning?.(hidden && this.arena !== null);
        if (!hidden) this.acquireWakeLock();
      };
      document.addEventListener('visibilitychange', this.hostVisHandler);
    }

    this.onConnectingChange(false);
    this.onMessage({
      type: 'room_joined',
      code,
      playerSlotId: 0,
      room: this.toRoomSummary(),
      peerJsId: this.hostPeerJsId || undefined,
    });
  }

  private handleRemoteClientPayload(
    guestId: string,
    msg: ClientMessage,
    via: 'bc' | 'peer' | 'mqtt',
    clusterId?: MqttClusterId,
    peerConn?: DataConnection
  ): void {
    if (this.role !== 'host') return;

    if (msg.type === 'join_room') {
      const existing = this.clientsByGuestId.get(guestId);
      if (existing) {
        existing.lastSeenMs = Date.now();
        if (clusterId) existing.clusters.add(clusterId);
        if (via === 'mqtt') existing.mqttSeen = true;
        if (via === 'peer' && peerConn) {
          existing.link = 'peer';
          existing.peerConn = peerConn;
        } else if (via === 'bc') {
          existing.link = 'bc';
        }
        this.sendToRemoteClient(
          existing,
          {
            type: 'room_joined',
            code: this.roomCode,
            playerSlotId: existing.slotId,
            room: this.toRoomSummary(),
            peerJsId: this.hostPeerJsId || undefined,
          },
          true
        );
        return;
      }

      if (this.arena) {
        this.sendDirectEnvelope(via, guestId, { type: 'error', message: 'Матч в этой комнате уже идёт' }, peerConn);
        return;
      }

      let targetIdx = this.slots.findIndex((s) => s.type === 'empty');
      if (targetIdx === -1) {
        targetIdx = this.slots.findIndex((s) => s.type === 'bot');
      }
      if (targetIdx === -1) {
        this.sendDirectEnvelope(via, guestId, { type: 'error', message: 'В комнате нет свободных мест (макс. 4)' }, peerConn);
        return;
      }

      const name =
        typeof msg.playerName === 'string' && msg.playerName.trim()
          ? msg.playerName.trim().slice(0, 20)
          : `Игрок ${targetIdx + 1}`;
      this.slots[targetIdx] = {
        id: targetIdx,
        type: 'human',
        label: name,
        connected: true,
      };

      const clusters = this.pendingGuestClusters.get(guestId) || new Set<MqttClusterId>();
      if (clusterId) clusters.add(clusterId);
      this.pendingGuestClusters.delete(guestId);

      const client: RemoteClient = {
        guestId,
        slotId: targetIdx,
        link: via,
        mqttSeen: via === 'mqtt' || clusters.size > 0,
        clusters,
        lastSeenMs: Date.now(),
        lastSentRound: -1,
        peerConn,
      };
      this.clientsBySlot.set(targetIdx, client);
      this.clientsByGuestId.set(guestId, client);

      this.sendToRemoteClient(
        client,
        {
          type: 'room_joined',
          code: this.roomCode,
          playerSlotId: targetIdx,
          room: this.toRoomSummary(),
          peerJsId: this.hostPeerJsId || undefined,
        },
        true
      );
      this.broadcastRoomUpdate();
      return;
    }

    const client = this.clientsByGuestId.get(guestId);
    if (!client) return;
    client.lastSeenMs = Date.now();
    if (clusterId) client.clusters.add(clusterId);

    if (msg.type === 'ping') {
      const clientTs = typeof msg.clientTs === 'number' && Number.isFinite(msg.clientTs) ? msg.clientTs : Date.now();
      this.sendToRemoteClient(client, { type: 'pong', clientTs, serverTs: Date.now() }, false);
      return;
    }

    if (msg.type === 'leave_room') {
      this.removeRemoteClient(guestId);
      return;
    }

    this.handleHostMessage(client.slotId, msg);
  }

  private removeRemoteClient(guestId: string): void {
    const client = this.clientsByGuestId.get(guestId);
    if (!client) return;
    this.clientsByGuestId.delete(guestId);
    this.clientsBySlot.delete(client.slotId);
    delete this.inputs[client.slotId];
    delete this.lastInputMs[client.slotId];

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
      if (this.slots[idx].type === 'human' && (idx === 0 || this.clientsBySlot.has(idx))) return;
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
      this.mqttEventBuffer = [];
      this.lastTickMs = Date.now();
      this.broadcastAccumMs = 33;
      this.lastMqttSnapMs = 0;
      this.forceMqttSync = true;
      this.lastScorchCount = -1;
      this.lastMqttScorchCount = -1;
      this.hostLastSentRound = -1;
      for (const c of this.clientsBySlot.values()) c.lastSentRound = -1;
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
      this.mqttEventBuffer = [];
      this.broadcastAccumMs = 33;
      this.forceMqttSync = true;
      this.lastScorchCount = -1;
      this.lastMqttScorchCount = -1;
      this.hostLastSentRound = -1;
      for (const c of this.clientsBySlot.values()) c.lastSentRound = -1;
      this.clearFireInputs(180);
      return;
    }

    if (msg.type === 'return_lobby') {
      if (slotId !== 0) return;
      this.arena = null;
      this.eventBuffer = [];
      this.mqttEventBuffer = [];
      this.inputs = {};
      this.lastInputMs = {};
      this.onBackgroundWarning?.(false);
      this.stopHostTickLoop();
      this.broadcastRoomUpdate();
      return;
    }

    if (msg.type === 'request_sync') {
      if (!this.arena) return;
      const client = this.clientsBySlot.get(slotId);
      if (client) {
        client.lastSentRound = -1;
        this.broadcastAccumMs = 33;
        if (client.link === 'mqtt') this.forceMqttSync = true;
      }
      return;
    }

    if (msg.type === 'input') {
      const prev = this.inputs[slotId];
      const now = Date.now();
      const allowFire = now >= this.ignoreFireUntilMs;
      this.lastInputMs[slotId] = now;
      this.inputs[slotId] = {
        forward: Boolean(msg.forward),
        backward: Boolean(msg.backward),
        left: Boolean(msg.left),
        right: Boolean(msg.right),
        fireJustPressed: allowFire ? Boolean(prev?.fireJustPressed || msg.fireJustPressed) : false,
        fireHeld: allowFire ? Boolean(msg.fireHeld) : false,
      };
    }
  }

  private ensureHostTickLoop(): void {
    if (this.tickTimer !== null || this.tickWorker !== null) return;

    const runTick = () => {
      if (!this.arena || this.role !== 'host') return;
      const now = Date.now();
      const elapsedMs = Math.max(1, now - this.lastTickMs);
      const dt = Math.min(0.05, elapsedMs / 1000);
      this.lastTickMs = now;
      this.broadcastAccumMs += elapsedMs;

      expireStaleInputs(this.inputs, this.lastInputMs, now, INPUT_TIMEOUT_MS);

      if (this.arena.phase === 'playing') {
        stepArena(this.arena, this.inputs, dt);
        for (const key of Object.keys(this.inputs)) {
          this.inputs[Number(key)].fireJustPressed = false;
        }
        if (this.arena.events.length > 0) {
          this.eventBuffer.push(...this.arena.events);
          this.mqttEventBuffer.push(...this.arena.events);
        }
      } else if (this.arena.phase === 'round_over') {
        this.roundOverTimer += dt;
        if (this.roundOverTimer >= 1.8) {
          this.roundOverTimer = 0;
          startNextRound(this.arena, undefined, false);
          this.clearFireInputs(180);
          this.hostLastSentRound = -1;
          for (const c of this.clientsBySlot.values()) c.lastSentRound = -1;
          this.broadcastAccumMs = 33;
          this.forceMqttSync = true;
          this.lastScorchCount = -1;
          this.lastMqttScorchCount = -1;
        }
      }

      if (this.broadcastAccumMs >= 30 || this.eventBuffer.length > 0) {
        this.broadcastAccumMs = 0;
        const seq = ++this.snapshotSeq;
        const scorchChanged = this.arena.scorchMarks.length !== this.lastScorchCount;
        let fullSnap: NetArenaSnapshot | null = null;
        let deltaSnap: NetArenaSnapshot | null = null;

        const getSnap = (needsMaze: boolean) => {
          if (needsMaze) {
            if (!fullSnap) {
              fullSnap = buildSnapshot(this.arena!, this.eventBuffer, true, true, seq);
            }
            return fullSnap;
          }
          if (!deltaSnap) {
            deltaSnap = buildSnapshot(this.arena!, this.eventBuffer, false, scorchChanged, seq);
          }
          return deltaSnap;
        };

        const hostNeedsMaze = this.hostLastSentRound !== this.arena.roundNumber;
        this.onMessage({ type: 'arena_snapshot', state: getSnap(hostNeedsMaze) });
        this.hostLastSentRound = this.arena.roundNumber;

        for (const client of this.clientsBySlot.values()) {
          if (client.link === 'mqtt') continue;
          const needsMaze = client.lastSentRound !== this.arena.roundNumber;
          this.sendToRemoteClient(client, { type: 'arena_snapshot', state: getSnap(needsMaze) });
          client.lastSentRound = this.arena.roundNumber;
        }
        this.lastScorchCount = this.arena.scorchMarks.length;
        this.eventBuffer = [];
      }

      // Broadcast compact ~12 Hz snapshot to MQTT relay guests (single shared frame)
      if (this.pool && this.roomCode) {
        const mqttClients: RemoteClient[] = [];
        let anyNeedsMaze = false;
        for (const client of this.clientsBySlot.values()) {
          if (client.link === 'mqtt') {
            mqttClients.push(client);
            if (client.lastSentRound !== this.arena.roundNumber) {
              anyNeedsMaze = true;
            }
          }
        }

        if (mqttClients.length > 0) {
          const hasCritical = this.mqttEventBuffer.some((e) => CRITICAL_EVENTS.has(e.type));
          if (
            anyNeedsMaze ||
            hasCritical ||
            this.forceMqttSync ||
            now - this.lastMqttSnapMs >= MQTT_SNAP_INTERVAL_MS
          ) {
            this.lastMqttSnapMs = now;
            this.forceMqttSync = false;
            const mqttScorchChanged = this.arena.scorchMarks.length !== this.lastMqttScorchCount;
            const compact = buildCompactSnapshot(
              this.arena,
              this.mqttEventBuffer,
              anyNeedsMaze,
              anyNeedsMaze || mqttScorchChanged,
              ++this.mqttSnapshotSeq
            );
            this.lastMqttScorchCount = this.arena.scorchMarks.length;
            this.mqttEventBuffer = [];

            const env: WireEnvelope = {
              kind: 'h2c',
              guestId: '*',
              msgId: this.makeMsgId(),
              payload: { type: 'arena_snapshot', state: compact },
            };
            const serialized = JSON.stringify(env);
            const topic = topicH2C(this.roomCode);

            if (anyNeedsMaze || hasCritical) {
              // Flush critical events & round mazes across all connected clusters
              this.pool.publishAll(topic, serialized);
            } else {
              const targetClusters = new Set<MqttClusterId>();
              for (const client of mqttClients) {
                const pref = this.pickPreferredCluster(client.clusters);
                if (pref) targetClusters.add(pref);
              }
              if (targetClusters.size === 0) {
                this.pool.publishAll(topic, serialized);
              } else {
                targetClusters.forEach((cid) => this.pool?.publishToCluster(cid, topic, serialized));
              }
            }

            for (const client of mqttClients) {
              client.lastSentRound = this.arena.roundNumber;
            }
          }
        } else if (this.mqttEventBuffer.length > 0) {
          this.mqttEventBuffer = [];
        }
      }
    };

    // Use a dedicated Blob Web Worker timer so background browser tabs don't throttle physics to 1 Hz
    if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
      try {
        const src = `
          let id = null;
          self.onmessage = function(e) {
            if (e.data === 'start') {
              if (id !== null) clearInterval(id);
              id = setInterval(function() { self.postMessage(1); }, 16);
            } else if (e.data === 'stop') {
              if (id !== null) { clearInterval(id); id = null; }
            }
          };
        `;
        const blob = new Blob([src], { type: 'application/javascript' });
        const url = URL.createObjectURL(blob);
        const worker = new Worker(url);
        worker.onmessage = runTick;
        worker.postMessage('start');
        this.tickWorker = worker;
        this.tickWorkerUrl = url;
        return;
      } catch {
        // Fall through to window.setInterval fallback
      }
    }

    this.tickTimer = window.setInterval(runTick, 16);
  }

  private scheduleGuestPeerRetry(targetPeerJsId: string): void {
    if (this.closed || this.role !== 'guest') return;
    if (this.guestLink === 'bc' || this.guestLink === 'peer') return;
    if (this.guestPeerAttempts >= 4) return;
    if (this.guestPeerRetryTimer !== null) return;
    this.guestPeerRetryTimer = window.setTimeout(() => {
      this.guestPeerRetryTimer = null;
      this.tryConnectGuestPeer(this.targetHostPeerJsId || targetPeerJsId);
    }, 5000);
  }

  private tryConnectGuestPeer(targetPeerJsId: string): void {
    if (this.closed || this.role !== 'guest' || !targetPeerJsId) return;
    if (this.guestLink === 'bc' || this.guestLink === 'peer') return;
    if (!this.peer || this.peer.destroyed || this.peer.disconnected) return;
    if (this.guestPeerDialing || this.guestConn?.open) return;
    if (this.guestPeerAttempts >= 4) return;

    this.guestPeerDialing = true;
    this.guestPeerAttempts += 1;

    const owner = this.peer;
    let retired = false;
    let conn: DataConnection;
    try {
      conn = this.peer.connect(targetPeerJsId, { reliable: true });
    } catch {
      this.guestPeerDialing = false;
      this.scheduleGuestPeerRetry(targetPeerJsId);
      return;
    }

    if (this.guestPeerDialTimer !== null) {
      window.clearTimeout(this.guestPeerDialTimer);
    }
    this.guestPeerDialTimer = window.setTimeout(() => {
      this.guestPeerDialTimer = null;
      if (!conn.open) {
        retired = true;
        this.guestPeerDialing = false;
        try {
          conn.close();
        } catch {
          // Ignore
        }
        this.scheduleGuestPeerRetry(targetPeerJsId);
      }
    }, 8000);

    conn.on('open', () => {
      if (retired || owner !== this.peer) {
        conn.close();
        return;
      }
      if (this.guestPeerDialTimer !== null) {
        window.clearTimeout(this.guestPeerDialTimer);
        this.guestPeerDialTimer = null;
      }
      if (this.guestPeerRetryTimer !== null) {
        window.clearTimeout(this.guestPeerRetryTimer);
        this.guestPeerRetryTimer = null;
      }
      this.guestPeerDialing = false;
      if (this.closed || this.role !== 'guest' || this.guestLink === 'bc') {
        try {
          conn.close();
        } catch {
          // Ignore
        }
        return;
      }
      this.guestConn = conn;
      this.failedConnectionId = undefined;
      this.hostLastSeenMs = Date.now();
      this.guestPeerAttempts = 0;
      if (this.guestJoined) {
        // Seamless background upgrade from MQTT to direct PeerJS
        this.guestLink = 'peer';
        try {
          conn.send(
            JSON.stringify({
              kind: 'upgrade_link',
              guestId: this.guestId,
              msgId: this.makeMsgId(),
            } satisfies WireEnvelope)
          );
        } catch {
          // Ignore
        }
      } else if (this.guestJoinPayload) {
        try {
          conn.send(
            JSON.stringify({
              kind: 'c2h',
              guestId: this.guestId,
              msgId: this.makeMsgId(),
              payload: this.guestJoinPayload,
            } satisfies WireEnvelope)
          );
        } catch {
          // Ignore
        }
      }
    });

    conn.on('data', (raw) => {
      if (typeof raw !== 'string') return;
      let env: WireEnvelope;
      try {
        env = JSON.parse(raw) as WireEnvelope;
      } catch {
        return;
      }
      if (this.guestConn === conn) this.handleGuestEnvelope(env, 'peer');
    });

    const handleDrop = () => {
      if (retired || owner !== this.peer || (this.guestConn && this.guestConn !== conn)) return;
      retired = true;
      if (this.guestPeerDialTimer !== null) {
        window.clearTimeout(this.guestPeerDialTimer);
        this.guestPeerDialTimer = null;
      }
      this.guestPeerDialing = false;
      if (this.guestConn === conn) {
        this.failedConnectionId = conn.connectionId;
        this.guestConn = null;
      }
      if (this.role === 'guest' && this.guestLink === 'peer') {
        if (this.guestMqttReady && this.pool?.hasAnyConnected()) {
          // Seamless downgrade to MQTT relay and allow future P2P re-upgrade
          this.guestLink = 'mqtt';
          this.hostLastSeenMs = Date.now();
          this.sendToHost({ type: 'request_sync' });
          this.scheduleGuestPeerRetry(targetPeerJsId);
        } else {
          this.resetSession(true);
        }
      } else if (this.role === 'guest' && this.guestLink === 'mqtt') {
        this.scheduleGuestPeerRetry(targetPeerJsId);
      }
    };

    conn.on('close', handleDrop);
    conn.on('error', handleDrop);
  }

  private handleGuestEnvelope(
    env: WireEnvelope | undefined,
    via: 'bc' | 'peer' | 'mqtt',
    clusterId?: MqttClusterId
  ): void {
    if (!env || typeof env !== 'object' || this.closed || this.role !== 'guest') return;
    if (env.guestId !== this.guestId && env.guestId !== '*') return;

    if (clusterId) {
      this.hostClusters.add(clusterId);
    }
    // MQTT broadcasts for other players must not mask a dead peer.
    if (this.guestLink !== 'peer' || via === 'peer') this.hostLastSeenMs = Date.now();

    if (this.isDuplicateMsg(env.msgId)) return;

    if (env.kind === 'host-closed') {
      if (this.guestJoined) {
        this.resetSession(true);
      }
      return;
    }

    if (env.kind === 'hb') {
      if (env.peerJsId && via !== 'bc' && this.guestLink !== 'peer') {
        this.targetHostPeerJsId = env.peerJsId;
        this.tryConnectGuestPeer(env.peerJsId);
      }
      return;
    }
    if (env.kind !== 'h2c' || !env.payload) return;

    const msg = env.payload as ServerMessage;

    if (msg.type === 'pong') {
      if (typeof msg.clientTs === 'number' && Number.isFinite(msg.clientTs)) {
        this.rttTracker.add(Date.now() - msg.clientTs);
      }
      this.onMessage(msg);
      return;
    }

    if (msg.type === 'room_joined') {
      if (!this.guestJoined) {
        this.guestJoined = true;
        this.guestLink = via === 'mqtt' && this.guestConn?.open ? 'peer' : via;
        this.hostLastSeenMs = Date.now();
        if (this.joinTimer !== null) {
          window.clearTimeout(this.joinTimer);
          this.joinTimer = null;
        }
        if (this.joinRetryTimer !== null) {
          window.clearInterval(this.joinRetryTimer);
          this.joinRetryTimer = null;
        }
        if (via === 'bc') {
          if (this.pool) {
            this.pool.destroy();
            this.pool = null;
          }
          if (this.peer) {
            try {
              this.peer.destroy();
            } catch {
              // Ignore
            }
            this.peer = null;
          }
        } else {
          this.heartbeatTimer = window.setInterval(() => {
            if (this.closed || this.role !== 'guest' || !this.guestJoined) return;
            if (this.guestLink === 'mqtt') {
              if (this.pool && this.roomCode) {
                const hb: WireEnvelope = { kind: 'hb', failedConnectionId: this.failedConnectionId, guestId: this.guestId, msgId: this.makeMsgId() };
                this.pool.publishAll(topicC2H(this.roomCode), JSON.stringify(hb));
              }
              if (Date.now() - this.hostLastSeenMs > GUEST_HOST_TIMEOUT_MS) {
                this.resetSession(true);
              }
            } else if (this.guestLink === 'peer') {
              if (Date.now() - this.hostLastSeenMs > GUEST_HOST_TIMEOUT_MS) {
                if (this.guestMqttReady && this.pool?.hasAnyConnected()) {
                  const stale = this.guestConn;
                  this.failedConnectionId = stale?.connectionId;
                  this.guestConn = null;
                  this.guestLink = 'mqtt';
                  stale?.close();
                  this.hostLastSeenMs = Date.now();
                  this.sendToHost({ type: 'request_sync' });
                  if (this.targetHostPeerJsId) {
                    this.scheduleGuestPeerRetry(this.targetHostPeerJsId);
                  }
                } else {
                  this.resetSession(true);
                }
              }
            }
          }, HEARTBEAT_INTERVAL_MS);
        }
        if (this.pingTimer === null) {
          this.sendToHost({ type: 'ping', clientTs: Date.now() });
          this.pingTimer = window.setInterval(() => {
            if (!this.closed && this.role === 'guest' && this.guestJoined) {
              this.sendToHost({ type: 'ping', clientTs: Date.now() });
            }
          }, PING_INTERVAL_MS);
        }
        this.onConnectingChange(false);
        this.onMessage(msg);
      }

      if (msg.peerJsId && via !== 'bc' && this.guestLink !== 'peer') {
        this.targetHostPeerJsId = msg.peerJsId;
        this.tryConnectGuestPeer(msg.peerJsId);
      }
      return;
    }

    if (msg.type === 'error' && !this.guestJoined) {
      this.resetSession(false);
      this.onMessage(msg);
      return;
    }

    if (this.guestJoined) {
      if (msg.type === 'arena_snapshot') {
        // Peers and relay guests share a room but receive different frame rates.
        // Ignore broadcasts for other routes and rebase once per handover.
        if (via !== this.guestLink) return;
        const seq = msg.state.seq;
        if (seq !== undefined) {
          if (this.snapshotSource !== via) {
            this.snapshotOffset = this.lastGuestSeq + 1 - seq;
            this.snapshotSource = via;
          }
          msg.state.seq = seq + this.snapshotOffset;
          this.lastGuestSeq = Math.max(this.lastGuestSeq, msg.state.seq);
        }
      }
      this.onMessage(msg);
    }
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
    this.guestJoined = false;
    this.guestMqttReady = false;
    this.onConnectingChange(true);

    const joinPayload: ClientMessage = { type: 'join_room', code, playerName };
    this.guestJoinPayload = joinPayload;

    const c2h = topicC2H(code);
    const h2c = topicH2C(code);

    const sendJoinAttempt = (onlyCluster?: MqttClusterId) => {
      if (this.closed || this.role !== 'guest' || this.guestJoined) return;
      const env: WireEnvelope = {
        kind: 'c2h',
        guestId: this.guestId,
        msgId: this.makeMsgId(),
        payload: joinPayload,
      };
      if (!onlyCluster && this.bc) {
        try {
          this.bc.postMessage(env);
        } catch {
          // Ignore
        }
      }
      const serialized = JSON.stringify(env);
      if (!onlyCluster && this.guestConn?.open) {
        try {
          this.guestConn.send(serialized);
        } catch {
          // Ignore
        }
      }
      if (this.pool) {
        if (onlyCluster) {
          this.pool.publishToCluster(onlyCluster, c2h, serialized);
        } else {
          this.pool.publishAll(c2h, serialized);
        }
      }
    };

    this.joinTimer = window.setTimeout(() => {
      this.joinTimer = null;
      if (!this.guestJoined && this.role === 'guest' && !this.closed) {
        this.resetSession(false);
        this.onMessage({
          type: 'error',
          message: 'Комната не найдена. Проверьте код и подключение к сети.',
        });
      }
    }, GUEST_JOIN_TIMEOUT_MS);

    // 1. Same-browser instant link via BroadcastChannel
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const bc = new BroadcastChannel(`${ROOM_PEER_PREFIX}${code}`);
        this.bc = bc;
        bc.onmessage = (ev) => {
          this.handleGuestEnvelope(ev.data as WireEnvelope | undefined, 'bc');
        };
      } catch {
        this.bc = null;
      }
    }

    // 2. Cross-network MQTT relay link
    const pool = new MqttClusterPool({
      clientPrefix: 'chg',
      onMessage: (_topic, payload, clusterId) => {
        let env: WireEnvelope;
        try {
          env = JSON.parse(payload) as WireEnvelope;
        } catch {
          return;
        }
        this.handleGuestEnvelope(env, 'mqtt', clusterId);
      },
      onTopicSubscribed: (clusterId, topic) => {
        if (this.closed || this.pool !== pool || topic !== h2c) return;
        this.guestMqttReady = true;
        if (!this.guestJoined) {
          sendJoinAttempt(clusterId);
        }
      },
    });
    this.pool = pool;
    pool.subscribe(h2c);

    // 3. Cross-device PeerJS direct link (races alongside MQTT, upgrades in background)
    void loadIceServers().then((servers) => {
      if (this.closed || this.role !== 'guest' || this.guestLink === 'bc') return;
      this.iceServers = servers;
      try {
        const peer = new Peer({
          config: getRtcConfiguration(servers),
          debug: 0,
        });
        this.peer = peer;
        peer.on('open', () => {
          if (this.closed || this.peer !== peer) return;
          this.tryConnectGuestPeer(this.targetHostPeerJsId || `${ROOM_PEER_PREFIX}${code}`);
        });
        peer.on('error', () => {
          // Unified joinTimer reports failure only if BC and MQTT also fail
        });
      } catch {
        // PeerJS unavailable — BC/MQTT handle joining
      }
    });

    sendJoinAttempt();
    this.joinRetryTimer = window.setInterval(() => sendJoinAttempt(), GUEST_JOIN_RETRY_MS);
  }

  private sendToHost(msg: ClientMessage): void {
    const env: WireEnvelope = {
      failedConnectionId: this.failedConnectionId,
      kind: 'c2h',
      guestId: this.guestId,
      msgId: this.makeMsgId(),
      payload: msg,
    };

    if (this.guestLink === 'bc' && this.bc) {
      try {
        this.bc.postMessage(env);
      } catch {
        // Ignore
      }
      return;
    }

    if (this.guestLink === 'peer' && this.guestConn?.open) {
      try {
        this.guestConn.send(JSON.stringify(env));
        if (
          (msg.type === 'leave_room' || msg.type === 'request_sync') &&
          this.pool &&
          this.roomCode
        ) {
          this.pool.publishAll(topicC2H(this.roomCode), JSON.stringify(env));
        }
        return;
      } catch {
        // Fall through to MQTT
      }
    }

    if (!this.pool || !this.roomCode) return;
    const topic = topicC2H(this.roomCode);

    if (msg.type === 'input') {
      const key = `${msg.forward ? 1 : 0}${msg.backward ? 1 : 0}${msg.left ? 1 : 0}${msg.right ? 1 : 0}${msg.fireHeld ? 1 : 0}`;
      const now = Date.now();
      if (
        !msg.fireJustPressed &&
        key === this.lastMqttInputKey &&
        now - this.lastMqttInputMs < MQTT_INPUT_KEEPALIVE_MS
      ) {
        return;
      }
      this.lastMqttInputKey = key;
      this.lastMqttInputMs = now;
      const serialized = JSON.stringify(env);
      const pref = this.pickPreferredCluster(this.hostClusters);
      if (!pref || !this.pool.publishToCluster(pref, topic, serialized)) {
        this.pool.publishAll(topic, serialized);
      }
      return;
    }

    this.pool.publishAll(topic, JSON.stringify(env));
  }
}
