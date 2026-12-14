import Peer, { DataConnection } from 'peerjs';
import {
  decodeMqttPackets,
  encodeConnect,
  encodePingreq,
  encodePublish,
  encodeSubscribe,
} from '../utils/mqttLite';
import { FileDescriptor, PeerDevice } from '../utils/p2pProtocol';

export type SignalPayload =
  | {
      type: 'who-is-here';
      fromId: string;
    }
  | {
      type: 'presence';
      fromId: string;
      name: string;
      platform: string;
      shortCode?: string;
      ts: number;
    }
  | {
      type: 'leave';
      fromId: string;
    }
  | {
      type: 'code-knock';
      fromId: string;
      name: string;
      platform: string;
      shortCode: string;
      peerJsId?: string;
      targetCode: string;
    }
  | {
      type: 'code-ack';
      fromId: string;
      toId: string;
      name: string;
      platform: string;
      shortCode: string;
      peerJsId?: string;
    }
  | {
      type: 'transfer-request';
      transferId: string;
      fromId: string;
      fromName: string;
      fromShortCode?: string;
      toId: string;
      files: FileDescriptor[];
      totalSize: number;
    }
  | {
      type: 'transfer-accept';
      transferId: string;
      fromId: string;
      toId: string;
    }
  | {
      type: 'transfer-decline';
      transferId: string;
      fromId: string;
      toId: string;
    }
  | {
      type: 'transfer-cancel';
      transferId: string;
      fromId: string;
      toId: string;
    }
  | {
      type: 'rtc-offer';
      transferId: string;
      fromId: string;
      toId: string;
      sdp: RTCSessionDescriptionInit;
    }
  | {
      type: 'rtc-answer';
      transferId: string;
      fromId: string;
      toId: string;
      sdp: RTCSessionDescriptionInit;
    }
  | {
      type: 'rtc-ice';
      transferId: string;
      fromId: string;
      toId: string;
      candidate: RTCIceCandidateInit;
    }
  | {
      type: 'bc-frame';
      transferId: string;
      fromId: string;
      toId: string;
      frame: string;
    }
  | {
      type: 'bc-chunk';
      transferId: string;
      fromId: string;
      toId: string;
      data: ArrayBuffer;
    }
  | {
      type: 'ws-frame';
      transferId: string;
      fromId: string;
      toId: string;
      frame: string;
    }
  | {
      type: 'ws-chunk';
      transferId: string;
      fromId: string;
      toId: string;
      dataB64: string;
    };

export type SignalEnvelope = SignalPayload & { msgId?: string };

export type BrokerStatus = 'connecting' | 'connected' | 'local-only';

const MQTT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

interface BrokerSlot {
  url: string;
  ws: WebSocket | null;
  connected: boolean;
  buffer: Uint8Array<ArrayBuffer>;
  pingTimer: number | null;
  reconnectTimer: number | null;
}

export class P2PSignalingClient {
  private roomCode: string;
  private deviceId: string;
  private deviceName: string;
  private platform: string;
  private shortCode: string;

  private bc: BroadcastChannel | null = null;
  private brokers: BrokerSlot[] = [];
  private presenceTimer: number | null = null;
  private closed = false;
  private seenMsgIds = new Set<string>();
  private subPacketId = 1;

  // PeerJS Room Relay (port 443 fallback when MQTT is blocked on mobile/LAN)
  private roomPeer: Peer | null = null;
  private roomPeerReady = false;
  private hubPeer: Peer | null = null;
  private hubMembers = new Set<DataConnection>();
  private hubClientConn: DataConnection | null = null;
  private hubRetryTimer: number | null = null;

  private onSignal: (msg: SignalEnvelope, source: 'local-tab' | 'network') => void;
  private onStatusChange: (status: BrokerStatus) => void;

  private handleWakeBound: () => void;

  constructor(opts: {
    roomCode: string;
    deviceId: string;
    deviceName: string;
    platform: string;
    shortCode: string;
    onSignal: (msg: SignalEnvelope, source: 'local-tab' | 'network') => void;
    onStatusChange: (status: BrokerStatus) => void;
  }) {
    this.roomCode = opts.roomCode;
    this.deviceId = opts.deviceId;
    this.deviceName = opts.deviceName;
    this.platform = opts.platform;
    this.shortCode = opts.shortCode;
    this.onSignal = opts.onSignal;
    this.onStatusChange = opts.onStatusChange;

    this.handleWakeBound = () => {
      if (this.closed) return;
      if (document.visibilityState === 'hidden') return;
      this.ensureConnected();
      this.broadcastWhoIsHere();
      this.broadcastPresence();
    };

    this.initBroadcastChannel();
    this.initAllMqttBrokers();
    this.initPeerJsRoomRelay();

    document.addEventListener('visibilitychange', this.handleWakeBound);
    window.addEventListener('online', this.handleWakeBound);
    window.addEventListener('focus', this.handleWakeBound);

    this.broadcastWhoIsHere();
    this.broadcastPresence();
    this.presenceTimer = window.setInterval(() => {
      this.broadcastPresence();
    }, 3000);
  }

  private get topic(): string {
    return `chuits-hub/p2p/v1/${this.roomCode}`;
  }

  private get codeTopic(): string {
    return `chuits-hub/code/v1/${this.shortCode}`;
  }

  private topicForCode(code: string): string {
    return `chuits-hub/code/v1/${code}`;
  }

  private get hubId(): string {
    const safeRoom = this.roomCode.replace(/[^a-z0-9_-]/gi, '').slice(0, 20) || 'lan';
    return `chuits-dir-${safeRoom}`;
  }

  private recomputeStatus() {
    if (this.closed) return;
    const anyMqtt = this.brokers.some((b) => b.connected);
    const anyPeerRelay =
      (this.hubClientConn && this.hubClientConn.open) ||
      (this.hubPeer !== null && !this.hubPeer.destroyed);
    if (anyMqtt || anyPeerRelay) {
      this.onStatusChange('connected');
    } else if (
      this.brokers.some((b) => b.ws?.readyState === WebSocket.CONNECTING) ||
      this.roomPeerReady
    ) {
      this.onStatusChange('connecting');
    } else {
      this.onStatusChange('local-only');
    }
  }

  private handleIncoming(msg: SignalEnvelope, source: 'local-tab' | 'network') {
    if (!msg || msg.fromId === this.deviceId) return;
    if (msg.msgId) {
      if (this.seenMsgIds.has(msg.msgId)) return;
      this.seenMsgIds.add(msg.msgId);
      if (this.seenMsgIds.size > 1200) {
        const first = this.seenMsgIds.values().next().value;
        if (first) this.seenMsgIds.delete(first);
      }
    }

    if (msg.type === 'who-is-here') {
      this.broadcastPresence();
      return;
    }

    this.onSignal(msg, source);
  }

  private initBroadcastChannel() {
    if (typeof BroadcastChannel === 'undefined') return;
    try {
      // Fixed channel name so tabs in the same browser always discover each other
      this.bc = new BroadcastChannel('chuits-p2p-bc');
      this.bc.onmessage = (event) => {
        const data = event.data as SignalEnvelope | undefined;
        if (data) this.handleIncoming(data, 'local-tab');
      };
    } catch {
      this.bc = null;
    }
  }

  private initAllMqttBrokers() {
    this.onStatusChange('connecting');
    this.brokers = MQTT_BROKERS.map((url) => ({
      url,
      ws: null,
      connected: false,
      buffer: new Uint8Array(new ArrayBuffer(0)),
      pingTimer: null,
      reconnectTimer: null,
    }));
    this.brokers.forEach((slot) => this.connectBrokerSlot(slot));
  }

  private subscribeSlot(slot: BrokerSlot) {
    if (!slot.ws || slot.ws.readyState !== WebSocket.OPEN || !slot.connected) return;
    slot.ws.send(encodeSubscribe(this.subPacketId++, this.topic));
    if (this.shortCode) {
      slot.ws.send(encodeSubscribe(this.subPacketId++, this.codeTopic));
    }
  }

  private connectBrokerSlot(slot: BrokerSlot) {
    if (this.closed || typeof WebSocket === 'undefined') return;
    if (
      slot.ws &&
      (slot.ws.readyState === WebSocket.OPEN || slot.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    try {
      const ws = new WebSocket(slot.url, 'mqtt');
      ws.binaryType = 'arraybuffer';
      slot.ws = ws;
      slot.connected = false;
      slot.buffer = new Uint8Array(new ArrayBuffer(0));

      const connectTimeout = window.setTimeout(() => {
        if (!slot.connected && ws.readyState !== WebSocket.CLOSED) {
          ws.close();
        }
      }, 6000);

      ws.onopen = () => {
        if (this.closed) {
          ws.close();
          return;
        }
        const clientId = `ch_${this.deviceId.slice(-8)}_${Math.random().toString(36).slice(2, 6)}`;
        ws.send(encodeConnect(clientId, 30));
      };

      ws.onmessage = (ev) => {
        if (!(ev.data instanceof ArrayBuffer)) return;
        const incoming = new Uint8Array(ev.data);
        const merged = new Uint8Array(new ArrayBuffer(slot.buffer.length + incoming.length));
        merged.set(slot.buffer, 0);
        merged.set(incoming, slot.buffer.length);

        const { packets, rest } = decodeMqttPackets(merged);
        slot.buffer = rest;

        for (const pkt of packets) {
          if (pkt.type === 'CONNACK') {
            window.clearTimeout(connectTimeout);
            if (pkt.returnCode === 0) {
              slot.connected = true;
              this.recomputeStatus();
              this.subscribeSlot(slot);
              this.broadcastWhoIsHere();
              this.broadcastPresence();
              if (slot.pingTimer) window.clearInterval(slot.pingTimer);
              slot.pingTimer = window.setInterval(() => {
                if (slot.ws && slot.ws.readyState === WebSocket.OPEN) {
                  slot.ws.send(encodePingreq());
                }
              }, 20000);
            }
          } else if (pkt.type === 'PUBLISH') {
            try {
              const parsed = JSON.parse(pkt.payload) as SignalEnvelope;
              this.handleIncoming(parsed, 'network');
            } catch {
              // Ignore malformed JSON
            }
          }
        }
      };

      ws.onerror = () => {
        // Handled by onclose
      };

      ws.onclose = () => {
        window.clearTimeout(connectTimeout);
        slot.connected = false;
        if (slot.pingTimer) {
          window.clearInterval(slot.pingTimer);
          slot.pingTimer = null;
        }
        this.recomputeStatus();
        if (!this.closed) {
          if (slot.reconnectTimer) window.clearTimeout(slot.reconnectTimer);
          slot.reconnectTimer = window.setTimeout(() => {
            this.connectBrokerSlot(slot);
          }, 3000);
        }
      };
    } catch {
      this.recomputeStatus();
    }
  }

  private initPeerJsRoomRelay() {
    if (this.closed) return;
    try {
      const memberPeer = new Peer({
        config: { iceServers: ICE_SERVERS },
        debug: 0,
      });
      this.roomPeer = memberPeer;

      memberPeer.on('open', () => {
        if (this.closed) return;
        this.roomPeerReady = true;
        this.connectToRoomHub();
      });

      memberPeer.on('error', (err) => {
        if (this.closed) return;
        if (err.type === 'peer-unavailable') {
          this.tryBecomeRoomHub();
        }
      });

      memberPeer.on('disconnected', () => {
        if (!this.closed && !memberPeer.destroyed) {
          window.setTimeout(() => {
            if (!this.closed && !memberPeer.destroyed) {
              try {
                memberPeer.reconnect();
              } catch {
                // Ignore
              }
            }
          }, 1500);
        }
      });
    } catch {
      // Ignore
    }
  }

  private connectToRoomHub() {
    if (this.closed || !this.roomPeer || this.roomPeer.destroyed) return;
    if (this.hubPeer && !this.hubPeer.destroyed) return;
    if (this.hubClientConn && this.hubClientConn.open) return;

    const conn = this.roomPeer.connect(this.hubId, { reliable: true });
    this.hubClientConn = conn;

    conn.on('open', () => {
      if (this.closed) {
        conn.close();
        return;
      }
      this.recomputeStatus();
      this.broadcastWhoIsHere();
      this.broadcastPresence();
    });

    conn.on('data', (raw) => {
      if (typeof raw === 'string') {
        try {
          const parsed = JSON.parse(raw) as SignalEnvelope;
          this.handleIncoming(parsed, 'network');
        } catch {
          // Ignore
        }
      }
    });

    conn.on('close', () => {
      this.hubClientConn = null;
      this.recomputeStatus();
      if (!this.closed) {
        const jitter = 400 + Math.floor(Math.random() * 900);
        if (this.hubRetryTimer) window.clearTimeout(this.hubRetryTimer);
        this.hubRetryTimer = window.setTimeout(() => {
          this.connectToRoomHub();
        }, jitter);
      }
    });

    conn.on('error', () => {
      // Handled by peer error / close
    });
  }

  private tryBecomeRoomHub() {
    if (this.closed || this.hubPeer) return;
    try {
      const hub = new Peer(this.hubId, {
        config: { iceServers: ICE_SERVERS },
        debug: 0,
      });
      this.hubPeer = hub;

      hub.on('open', () => {
        if (this.closed) {
          hub.destroy();
          return;
        }
        this.recomputeStatus();
      });

      hub.on('connection', (memberConn) => {
        this.hubMembers.add(memberConn);
        memberConn.on('data', (raw) => {
          if (typeof raw !== 'string') return;
          this.hubMembers.forEach((other) => {
            if (other !== memberConn && other.open) {
              try {
                other.send(raw);
              } catch {
                // Ignore
              }
            }
          });
          try {
            const parsed = JSON.parse(raw) as SignalEnvelope;
            this.handleIncoming(parsed, 'network');
          } catch {
            // Ignore
          }
        });
        memberConn.on('close', () => {
          this.hubMembers.delete(memberConn);
        });
      });

      hub.on('error', (err) => {
        if (err.type === 'unavailable-id') {
          hub.destroy();
          this.hubPeer = null;
          window.setTimeout(() => this.connectToRoomHub(), 250);
        }
      });
    } catch {
      this.hubPeer = null;
    }
  }

  public setLanRoom(newRoom: string) {
    if (!newRoom || newRoom === this.roomCode) return;
    this.roomCode = newRoom;
    for (const slot of this.brokers) {
      this.subscribeSlot(slot);
    }
    this.broadcastWhoIsHere();
    this.broadcastPresence();
  }

  public ensureConnected() {
    this.brokers.forEach((slot) => this.connectBrokerSlot(slot));
    if (this.roomPeer && this.roomPeer.disconnected && !this.roomPeer.destroyed) {
      try {
        this.roomPeer.reconnect();
      } catch {
        // Ignore
      }
    }
    if (!this.hubPeer && (!this.hubClientConn || !this.hubClientConn.open)) {
      this.connectToRoomHub();
    }
  }

  public updateDeviceName(newName: string) {
    this.deviceName = newName;
    this.broadcastPresence();
  }

  public updateShortCode(newCode: string) {
    if (this.shortCode === newCode) return;
    this.shortCode = newCode;
    for (const slot of this.brokers) {
      this.subscribeSlot(slot);
    }
    this.broadcastPresence();
  }

  public broadcastWhoIsHere() {
    this.send({
      type: 'who-is-here',
      fromId: this.deviceId,
    });
  }

  public broadcastPresence() {
    this.send({
      type: 'presence',
      fromId: this.deviceId,
      name: this.deviceName,
      platform: this.platform,
      shortCode: this.shortCode,
      ts: Date.now(),
    });
  }

  public knockCode(targetCode: string, peerJsId?: string) {
    const clean = targetCode.replace(/\D/g, '');
    if (clean.length < 4) return;
    this.sendToTopics([this.topic, this.topicForCode(clean)], {
      type: 'code-knock',
      fromId: this.deviceId,
      name: this.deviceName,
      platform: this.platform,
      shortCode: this.shortCode,
      peerJsId,
      targetCode: clean,
    });
  }

  public sendToPeer(targetShortCode: string | undefined, msg: SignalPayload) {
    const topics = targetShortCode
      ? [this.topicForCode(targetShortCode)]
      : [this.topic];
    this.sendToTopics(topics, msg);
  }

  public send(msg: SignalPayload) {
    this.sendToTopics([this.topic], msg);
  }

  private sendToTopics(topics: string[], msg: SignalPayload) {
    const envelope: SignalEnvelope = {
      ...msg,
      msgId: `${this.deviceId.slice(-4)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    };
    const serialized = JSON.stringify(envelope);

    if (this.bc) {
      try {
        this.bc.postMessage(envelope);
      } catch {
        // Ignore
      }
    }

    for (const slot of this.brokers) {
      if (slot.ws && slot.ws.readyState === WebSocket.OPEN && slot.connected) {
        for (const t of topics) {
          try {
            slot.ws.send(encodePublish(t, serialized));
          } catch {
            // Ignore
          }
        }
      }
    }

    if (this.hubClientConn && this.hubClientConn.open) {
      try {
        this.hubClientConn.send(serialized);
      } catch {
        // Ignore
      }
    }

    if (this.hubPeer && !this.hubPeer.destroyed) {
      this.hubMembers.forEach((memberConn) => {
        if (memberConn.open) {
          try {
            memberConn.send(serialized);
          } catch {
            // Ignore
          }
        }
      });
    }
  }

  public sendLocalOnly(msg: SignalPayload) {
    if (!this.bc) return;
    try {
      this.bc.postMessage({
        ...msg,
        msgId: `${this.deviceId.slice(-4)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      });
    } catch {
      // Ignore
    }
  }

  public destroy() {
    this.closed = true;
    document.removeEventListener('visibilitychange', this.handleWakeBound);
    window.removeEventListener('online', this.handleWakeBound);
    window.removeEventListener('focus', this.handleWakeBound);
    try {
      this.send({ type: 'leave', fromId: this.deviceId });
    } catch {
      // Ignore
    }
    if (this.presenceTimer) window.clearInterval(this.presenceTimer);
    if (this.hubRetryTimer) window.clearTimeout(this.hubRetryTimer);
    if (this.bc) this.bc.close();
    for (const slot of this.brokers) {
      if (slot.pingTimer) window.clearInterval(slot.pingTimer);
      if (slot.reconnectTimer) window.clearTimeout(slot.reconnectTimer);
      if (slot.ws) slot.ws.close();
    }
    this.hubMembers.forEach((c) => c.close());
    this.hubMembers.clear();
    if (this.hubClientConn) this.hubClientConn.close();
    if (this.roomPeer) this.roomPeer.destroy();
    if (this.hubPeer) this.hubPeer.destroy();
  }
}

export function mergePeerList(
  prev: PeerDevice[],
  incoming: {
    id: string;
    name: string;
    platform: string;
    shortCode?: string;
    source: 'local-tab' | 'network';
  },
  now = Date.now()
): PeerDevice[] {
  const existing = prev.find((p) => p.id === incoming.id);
  const updated: PeerDevice = {
    id: incoming.id,
    name: incoming.name,
    platform: incoming.platform,
    shortCode: incoming.shortCode || existing?.shortCode,
    lastSeen: now,
    source: existing?.source === 'local-tab' ? 'local-tab' : incoming.source,
  };
  if (existing) {
    return prev.map((p) => (p.id === incoming.id ? updated : p));
  }
  return [...prev, updated];
}
