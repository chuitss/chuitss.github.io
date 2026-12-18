import {
  decodeMqttPackets,
  encodeConnect,
  encodePingreq,
  encodePublish,
  encodeSubscribe,
  encodeUnsubscribe,
} from '../utils/mqttLite';
import { RollingRtt } from '../utils/diagnostics';

export type MqttClusterId = 'hivemq' | 'emqx';
export type MqttPoolStatus = 'connecting' | 'connected' | 'offline';

export interface MqttClusterDiagnostics {
  id: MqttClusterId;
  url: string;
  connected: boolean;
  rttMs: number | null;
  avgRttMs: number | null;
  reconnectCount: number;
  lastError: string | null;
}

export interface MqttPoolDiagnostics {
  connectedClusters: MqttClusterId[];
  bestCluster: MqttClusterId | null;
  rttMs: number | null;
  avgRttMs: number | null;
  reconnectCount: number;
  clusters: MqttClusterDiagnostics[];
}

interface ClusterConfig {
  id: MqttClusterId;
  urls: string[];
}

// Two distinct public MQTT clusters with verified mirror failover hostnames.
// Hostnames inside a single slot share the same broker cluster, so we rotate on
// failure instead of duplicating traffic onto the same cluster.
const CLUSTER_CONFIGS: ClusterConfig[] = [
  {
    id: 'hivemq',
    urls: [
      'wss://broker.hivemq.com:8884/mqtt',
      'wss://mqtt-dashboard.com:8884/mqtt',
    ],
  },
  {
    id: 'emqx',
    urls: [
      'wss://broker.emqx.io:8084/mqtt',
      'wss://broker-cn.emqx.io:8084/mqtt',
    ],
  },
];

const RECONNECT_BACKOFF_MS = [250, 1500, 3000, 6000, 10000];
// Leave time for the alternate endpoint within the file handshake deadline.
const CONNECT_TIMEOUT_MS = 6000;
const PING_INTERVAL_MS = 20000;
const PONG_TIMEOUT_MS = 8000;
const WAKE_PONG_TIMEOUT_MS = 5000;

interface ClusterSlot {
  id: MqttClusterId;
  urls: string[];
  urlIndex: number;
  ws: WebSocket | null;
  connAcked: boolean;
  backoffStep: number;
  buffer: Uint8Array<ArrayBuffer>;
  connectTimer: number | null;
  pingTimer: number | null;
  pongTimer: number | null;
  reconnectTimer: number | null;
  pendingSubs: Map<number, string>;
  confirmedTopics: Set<string>;
  pingSentAt: number | null;
  rttTracker: RollingRtt;
  reconnectCount: number;
  everConnected: boolean;
  lastError: string | null;
}

export interface MqttClusterPoolOptions {
  clientPrefix?: string;
  onMessage: (topic: string, payload: string, clusterId: MqttClusterId) => void;
  onTopicSubscribed?: (clusterId: MqttClusterId, topic: string) => void;
  onStatusChange?: (status: MqttPoolStatus) => void;
}

/**
 * Shared MQTT-over-WebSocket connection pool across independent public clusters.
 * Handles mirror failover, exponential backoff, SUBACK tracking, PINGRESP
 * zombie-socket detection, and browser wake-up (visibility/online/focus).
 */
export class MqttClusterPool {
  private readonly clientPrefix: string;
  private readonly onMessage: MqttClusterPoolOptions['onMessage'];
  private readonly onTopicSubscribed?: MqttClusterPoolOptions['onTopicSubscribed'];
  private readonly onStatusChange?: MqttClusterPoolOptions['onStatusChange'];

  private slots: ClusterSlot[] = [];
  private topics = new Set<string>();
  private nextPacketId = 1;
  private lastStatus: MqttPoolStatus | null = null;
  private initializing = true;
  private closed = false;
  private handleWakeBound: () => void;

  constructor(opts: MqttClusterPoolOptions) {
    this.clientPrefix = (opts.clientPrefix || 'ch').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 6) || 'ch';
    this.onMessage = opts.onMessage;
    this.onTopicSubscribed = opts.onTopicSubscribed;
    this.onStatusChange = opts.onStatusChange;

    this.slots = CLUSTER_CONFIGS.map((cfg) => ({
      id: cfg.id,
      urls: cfg.urls,
      urlIndex: 0,
      ws: null,
      connAcked: false,
      backoffStep: 0,
      buffer: new Uint8Array(new ArrayBuffer(0)),
      connectTimer: null,
      pingTimer: null,
      pongTimer: null,
      reconnectTimer: null,
      pendingSubs: new Map(),
      confirmedTopics: new Set(),
      pingSentAt: null,
      rttTracker: new RollingRtt(16),
      reconnectCount: 0,
      everConnected: false,
      lastError: null,
    }));

    this.handleWakeBound = () => {
      if (this.closed) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      this.ensureConnected(true);
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleWakeBound);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.handleWakeBound);
      window.addEventListener('focus', this.handleWakeBound);
    }

    this.slots.forEach((slot) => this.connectSlot(slot));
    this.initializing = false;
    queueMicrotask(() => this.emitStatus());
  }

  private allocPacketId(): number {
    const id = this.nextPacketId;
    this.nextPacketId = (this.nextPacketId % 65535) + 1;
    return id;
  }

  private clearSlotTimers(slot: ClusterSlot): void {
    if (slot.connectTimer !== null) {
      window.clearTimeout(slot.connectTimer);
      slot.connectTimer = null;
    }
    if (slot.pingTimer !== null) {
      window.clearInterval(slot.pingTimer);
      slot.pingTimer = null;
    }
    if (slot.pongTimer !== null) {
      window.clearTimeout(slot.pongTimer);
      slot.pongTimer = null;
    }
    if (slot.reconnectTimer !== null) {
      window.clearTimeout(slot.reconnectTimer);
      slot.reconnectTimer = null;
    }
  }

  private clearPongTimer(slot: ClusterSlot): void {
    if (slot.pongTimer !== null) {
      window.clearTimeout(slot.pongTimer);
      slot.pongTimer = null;
    }
    slot.pingSentAt = null;
  }

  private sendPing(slot: ClusterSlot, timeoutMs: number): void {
    const ws = slot.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || !slot.connAcked) return;
    if (slot.pongTimer !== null) return;
    try {
      slot.pingSentAt = Date.now();
      ws.send(encodePingreq());
      slot.pongTimer = window.setTimeout(() => {
        slot.pongTimer = null;
        slot.pingSentAt = null;
        slot.lastError = 'PINGRESP timeout';
        if (slot.ws === ws && ws.readyState !== WebSocket.CLOSED) {
          try {
            ws.close();
          } catch {
            // Ignore
          }
        }
      }, timeoutMs);
    } catch {
      slot.pingSentAt = null;
      slot.lastError = 'PINGREQ send failed';
      try {
        ws.close();
      } catch {
        // Ignore
      }
    }
  }

  private emitStatus(): void {
    if (this.closed || this.initializing || !this.onStatusChange) return;
    let next: MqttPoolStatus;
    const anyReady = this.slots.some(
      (s) => s.connAcked && (this.topics.size === 0 || s.confirmedTopics.size > 0)
    );
    if (anyReady) {
      next = 'connected';
    } else if (
      this.slots.some(
        (s) =>
          s.ws?.readyState === WebSocket.CONNECTING ||
          (s.ws?.readyState === WebSocket.OPEN && (!s.connAcked || s.pendingSubs.size > 0))
      )
    ) {
      next = 'connecting';
    } else {
      next = 'offline';
    }

    if (next !== this.lastStatus) {
      this.lastStatus = next;
      this.onStatusChange(next);
    }
  }

  private sendSubscribeOnSlot(slot: ClusterSlot, topic: string): void {
    const ws = slot.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || !slot.connAcked) return;
    if (slot.confirmedTopics.has(topic)) return;
    for (const pending of slot.pendingSubs.values()) {
      if (pending === topic) return;
    }
    const pid = this.allocPacketId();
    slot.pendingSubs.set(pid, topic);
    try {
      ws.send(encodeSubscribe(pid, topic));
    } catch {
      slot.pendingSubs.delete(pid);
    }
  }

  private connectSlot(slot: ClusterSlot): void {
    if (this.closed || typeof WebSocket === 'undefined') return;
    if (
      slot.ws &&
      (slot.ws.readyState === WebSocket.OPEN || slot.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    if (slot.reconnectTimer !== null) {
      window.clearTimeout(slot.reconnectTimer);
      slot.reconnectTimer = null;
    }

    const url = slot.urls[slot.urlIndex % slot.urls.length];
    let ws: WebSocket;
    try {
      ws = new WebSocket(url, 'mqtt');
    } catch {
      slot.urlIndex = (slot.urlIndex + 1) % slot.urls.length;
      this.scheduleReconnect(slot);
      this.emitStatus();
      return;
    }

    ws.binaryType = 'arraybuffer';
    slot.ws = ws;
    slot.connAcked = false;
    slot.buffer = new Uint8Array(new ArrayBuffer(0));
    slot.pendingSubs.clear();
    slot.confirmedTopics.clear();

    slot.connectTimer = window.setTimeout(() => {
      slot.connectTimer = null;
      if (slot.ws === ws && !slot.connAcked && ws.readyState !== WebSocket.CLOSED) {
        slot.lastError = 'Connect timeout';
        try {
          ws.close();
        } catch {
          // Ignore
        }
      }
    }, slot.backoffStep > 0 ? 11000 : CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
      if (this.closed || slot.ws !== ws) {
        try {
          ws.close();
        } catch {
          // Ignore
        }
        return;
      }
      // Keep clientId <= 23 ASCII chars for strict MQTT 3.1.1 compatibility
      const rand = Math.random().toString(36).slice(2, 10);
      const clientId = `${this.clientPrefix}_${Date.now().toString(36).slice(-4)}_${rand}`.slice(0, 23);
      try {
        ws.send(encodeConnect(clientId, 30));
      } catch {
        try {
          ws.close();
        } catch {
          // Ignore
        }
      }
    };

    ws.onmessage = (ev) => {
      if (this.closed || slot.ws !== ws) return;
      if (!(ev.data instanceof ArrayBuffer)) return;

      const incoming = new Uint8Array(ev.data);
      const merged = new Uint8Array(new ArrayBuffer(slot.buffer.length + incoming.length));
      merged.set(slot.buffer, 0);
      merged.set(incoming, slot.buffer.length);

      const { packets, rest } = decodeMqttPackets(merged);
      slot.buffer = rest;

      for (const pkt of packets) {
        if (this.closed || slot.ws !== ws) return;
        if (pkt.type === 'CONNACK') {
          if (slot.connectTimer !== null) {
            window.clearTimeout(slot.connectTimer);
            slot.connectTimer = null;
          }
          if (pkt.returnCode !== 0) {
            slot.lastError = `CONNACK ${pkt.returnCode}`;
            try {
              ws.close();
            } catch {
              // Ignore
            }
            return;
          }
          if (slot.everConnected) {
            slot.reconnectCount += 1;
          }
          slot.everConnected = true;
          slot.connAcked = true;
          slot.backoffStep = 0;
          slot.lastError = null;
          for (const topic of this.topics) {
            this.sendSubscribeOnSlot(slot, topic);
          }
          // Send one immediate keepalive ping to measure initial RTT cleanly
          this.sendPing(slot, PONG_TIMEOUT_MS);
          if (slot.pingTimer !== null) window.clearInterval(slot.pingTimer);
          slot.pingTimer = window.setInterval(() => {
            this.sendPing(slot, PONG_TIMEOUT_MS);
          }, PING_INTERVAL_MS);
          this.emitStatus();
        } else if (pkt.type === 'SUBACK') {
          const topic = slot.pendingSubs.get(pkt.packetId);
          if (topic !== undefined) {
            slot.pendingSubs.delete(pkt.packetId);
            if (pkt.returnCode !== 0x80 && this.topics.has(topic)) {
              slot.confirmedTopics.add(topic);
              this.onTopicSubscribed?.(slot.id, topic);
            }
            this.emitStatus();
          }
        } else if (pkt.type === 'PINGRESP') {
          if (slot.pingSentAt !== null) {
            slot.rttTracker.add(Date.now() - slot.pingSentAt);
          }
          this.clearPongTimer(slot);
        } else if (pkt.type === 'PUBLISH') {
          this.onMessage(pkt.topic, pkt.payload, slot.id);
        }
      }
    };

    ws.onerror = () => {
      slot.lastError = 'WebSocket error';
      // onclose handles cleanup and failover
    };

    ws.onclose = (ev) => {
      if (slot.ws !== ws) return;
      const wasConnected = slot.connAcked;
      slot.ws = null;
      slot.connAcked = false;
      slot.pingSentAt = null;
      slot.pendingSubs.clear();
      slot.confirmedTopics.clear();
      this.clearSlotTimers(slot);
      if (wasConnected) {
        // Retry the last working endpoint first, then rotate on failure.
        if (ev && ev.code && ev.code !== 1000 && !slot.lastError) {
          slot.lastError = `Close ${ev.code}`;
        }
      } else {
        slot.urlIndex = (slot.urlIndex + 1) % slot.urls.length;
        if (!slot.lastError) {
          slot.lastError = ev && ev.code ? `Close ${ev.code}` : 'Closed before CONNACK';
        }
      }
      this.emitStatus();
      if (!this.closed) {
        this.scheduleReconnect(slot);
      }
    };
  }

  private scheduleReconnect(slot: ClusterSlot): void {
    if (this.closed || slot.reconnectTimer !== null) return;
    const delay = RECONNECT_BACKOFF_MS[Math.min(slot.backoffStep, RECONNECT_BACKOFF_MS.length - 1)];
    slot.backoffStep = Math.min(slot.backoffStep + 1, RECONNECT_BACKOFF_MS.length - 1);
    slot.reconnectTimer = window.setTimeout(() => {
      slot.reconnectTimer = null;
      this.connectSlot(slot);
    }, delay);
  }

  public subscribe(topic: string): void {
    if (this.closed || !topic) return;
    this.topics.add(topic);
    for (const slot of this.slots) {
      if (slot.connAcked) {
        this.sendSubscribeOnSlot(slot, topic);
      }
    }
    this.emitStatus();
  }

  public unsubscribe(topic: string): void {
    if (!topic) return;
    this.topics.delete(topic);
    for (const slot of this.slots) {
      slot.confirmedTopics.delete(topic);
      for (const [pid, t] of slot.pendingSubs.entries()) {
        if (t === topic) slot.pendingSubs.delete(pid);
      }
      if (slot.ws && slot.ws.readyState === WebSocket.OPEN && slot.connAcked) {
        try {
          slot.ws.send(encodeUnsubscribe(this.allocPacketId(), topic));
        } catch {
          // Ignore
        }
      }
    }
    this.emitStatus();
  }

  public publishToCluster(clusterId: MqttClusterId, topic: string, payload: string): boolean {
    if (this.closed) return false;
    const slot = this.slots.find((s) => s.id === clusterId);
    if (!slot || !slot.ws || slot.ws.readyState !== WebSocket.OPEN || !slot.connAcked) {
      return false;
    }
    try {
      slot.ws.send(encodePublish(topic, payload));
      return true;
    } catch {
      return false;
    }
  }

  public publishAll(topic: string, payload: string): number {
    if (this.closed) return 0;
    let packet: Uint8Array<ArrayBuffer> | null = null;
    let sent = 0;
    for (const slot of this.slots) {
      if (slot.ws && slot.ws.readyState === WebSocket.OPEN && slot.connAcked) {
        try {
          if (!packet) packet = encodePublish(topic, payload);
          slot.ws.send(packet);
          sent++;
        } catch {
          // Ignore
        }
      }
    }
    return sent;
  }

  public getConnectedClusters(): MqttClusterId[] {
    return this.slots
      .filter((s) => s.connAcked)
      .sort((a, b) => {
        const ra = a.rttTracker.getAverage();
        const rb = b.rttTracker.getAverage();
        if (ra !== null && rb !== null) return ra - rb;
        if (ra !== null) return -1;
        if (rb !== null) return 1;
        return 0;
      })
      .map((s) => s.id);
  }

  public getDiagnostics(): MqttPoolDiagnostics {
    const clusters: MqttClusterDiagnostics[] = this.slots.map((s) => ({
      id: s.id,
      url: s.urls[s.urlIndex % s.urls.length],
      connected: s.connAcked,
      rttMs: s.rttTracker.getLast(),
      avgRttMs: s.rttTracker.getAverage(),
      reconnectCount: s.reconnectCount,
      lastError: s.lastError,
    }));
    const ordered = this.getConnectedClusters();
    const bestSlot = ordered.length > 0 ? this.slots.find((s) => s.id === ordered[0]) : undefined;
    return {
      connectedClusters: ordered,
      bestCluster: ordered[0] ?? null,
      rttMs: bestSlot?.rttTracker.getLast() ?? null,
      avgRttMs: bestSlot?.rttTracker.getAverage() ?? null,
      reconnectCount: this.slots.reduce((acc, s) => acc + s.reconnectCount, 0),
      clusters,
    };
  }

  public isTopicReady(topic: string): boolean {
    return this.slots.some((s) => s.connAcked && s.confirmedTopics.has(topic));
  }

  public hasAnyConnected(): boolean {
    return this.slots.some((s) => s.connAcked);
  }

  public ensureConnected(probeAlive = false): void {
    if (this.closed) return;
    for (const slot of this.slots) {
      if (!slot.ws || slot.ws.readyState === WebSocket.CLOSED || slot.ws.readyState === WebSocket.CLOSING) {
        slot.backoffStep = 0;
        this.connectSlot(slot);
      } else if (probeAlive && slot.connAcked) {
        this.sendPing(slot, WAKE_PONG_TIMEOUT_MS);
      }
    }
    this.emitStatus();
  }

  public destroy(): void {
    if (this.closed) return;
    this.closed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleWakeBound);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.handleWakeBound);
      window.removeEventListener('focus', this.handleWakeBound);
    }
    for (const slot of this.slots) {
      this.clearSlotTimers(slot);
      const ws = slot.ws;
      slot.ws = null;
      slot.connAcked = false;
      slot.pendingSubs.clear();
      slot.confirmedTopics.clear();
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        } catch {
          // Ignore
        }
      }
    }
    this.topics.clear();
  }
}
