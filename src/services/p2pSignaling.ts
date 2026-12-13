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
      type: 'presence';
      fromId: string;
      name: string;
      platform: string;
      ts: number;
    }
  | {
      type: 'leave';
      fromId: string;
    }
  | {
      type: 'transfer-request';
      transferId: string;
      fromId: string;
      fromName: string;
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
    };

export type SignalEnvelope = SignalPayload & { msgId?: string };

export type BrokerStatus = 'connecting' | 'connected' | 'local-only';

const MQTT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

export class P2PSignalingClient {
  private roomCode: string;
  private deviceId: string;
  private deviceName: string;
  private platform: string;

  private bc: BroadcastChannel | null = null;
  private ws: WebSocket | null = null;
  private mqttBuffer = new Uint8Array(0);
  private brokerIndex = 0;
  private pingTimer: number | null = null;
  private presenceTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private closed = false;
  private mqttConnected = false;
  private seenMsgIds = new Set<string>();

  private onSignal: (msg: SignalEnvelope, source: 'local-tab' | 'network') => void;
  private onStatusChange: (status: BrokerStatus) => void;

  constructor(opts: {
    roomCode: string;
    deviceId: string;
    deviceName: string;
    platform: string;
    onSignal: (msg: SignalEnvelope, source: 'local-tab' | 'network') => void;
    onStatusChange: (status: BrokerStatus) => void;
  }) {
    this.roomCode = opts.roomCode;
    this.deviceId = opts.deviceId;
    this.deviceName = opts.deviceName;
    this.platform = opts.platform;
    this.onSignal = opts.onSignal;
    this.onStatusChange = opts.onStatusChange;

    this.initBroadcastChannel();
    this.connectMqtt();

    // Announce immediately and periodically
    this.broadcastPresence();
    this.presenceTimer = window.setInterval(() => {
      this.broadcastPresence();
    }, 3500);
  }

  private get topic(): string {
    return `nexus-hub/p2p/v1/${this.roomCode}`;
  }

  private handleIncoming(msg: SignalEnvelope, source: 'local-tab' | 'network') {
    if (!msg || msg.fromId === this.deviceId) return;
    if (msg.msgId) {
      if (this.seenMsgIds.has(msg.msgId)) return;
      this.seenMsgIds.add(msg.msgId);
      if (this.seenMsgIds.size > 600) {
        const first = this.seenMsgIds.values().next().value;
        if (first) this.seenMsgIds.delete(first);
      }
    }
    this.onSignal(msg, source);
  }

  private initBroadcastChannel() {
    if (typeof BroadcastChannel === 'undefined') return;
    try {
      this.bc = new BroadcastChannel(`nexus-p2p-${this.roomCode}`);
      this.bc.onmessage = (event) => {
        const data = event.data as SignalEnvelope | undefined;
        if (data) this.handleIncoming(data, 'local-tab');
      };
    } catch {
      this.bc = null;
    }
  }

  private connectMqtt() {
    if (this.closed) return;
    if (typeof WebSocket === 'undefined') {
      this.onStatusChange('local-only');
      return;
    }

    const brokerUrl = MQTT_BROKERS[this.brokerIndex % MQTT_BROKERS.length];
    this.onStatusChange('connecting');

    try {
      const ws = new WebSocket(brokerUrl, 'mqtt');
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.mqttConnected = false;
      this.mqttBuffer = new Uint8Array(0);

      const connectTimeout = window.setTimeout(() => {
        if (!this.mqttConnected && ws.readyState !== WebSocket.CLOSED) {
          ws.close();
        }
      }, 6000);

      ws.onopen = () => {
        if (this.closed) {
          ws.close();
          return;
        }
        const clientId = `nh_${this.deviceId.slice(0, 14)}_${Math.random().toString(36).slice(2, 6)}`;
        ws.send(encodeConnect(clientId, 30));
      };

      ws.onmessage = (ev) => {
        if (!(ev.data instanceof ArrayBuffer)) return;
        const incoming = new Uint8Array(ev.data);
        const merged = new Uint8Array(this.mqttBuffer.length + incoming.length);
        merged.set(this.mqttBuffer, 0);
        merged.set(incoming, this.mqttBuffer.length);

        const { packets, rest } = decodeMqttPackets(merged);
        this.mqttBuffer = rest;

        for (const pkt of packets) {
          if (pkt.type === 'CONNACK') {
            window.clearTimeout(connectTimeout);
            if (pkt.returnCode === 0) {
              this.mqttConnected = true;
              this.onStatusChange('connected');
              ws.send(encodeSubscribe(1, this.topic));
              this.broadcastPresence();
              if (this.pingTimer) window.clearInterval(this.pingTimer);
              this.pingTimer = window.setInterval(() => {
                if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                  this.ws.send(encodePingreq());
                }
              }, 20000);
            }
          } else if (pkt.type === 'PUBLISH') {
            try {
              const parsed = JSON.parse(pkt.payload) as SignalEnvelope;
              this.handleIncoming(parsed, 'network');
            } catch {
              // Ignore malformed messages
            }
          }
        }
      };

      ws.onerror = () => {
        // Handled by onclose
      };

      ws.onclose = () => {
        window.clearTimeout(connectTimeout);
        this.mqttConnected = false;
        if (this.pingTimer) {
          window.clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        if (!this.closed) {
          this.onStatusChange('local-only');
          this.brokerIndex += 1;
          this.reconnectTimer = window.setTimeout(() => {
            this.connectMqtt();
          }, 5000);
        }
      };
    } catch {
      this.onStatusChange('local-only');
    }
  }

  public updateDeviceName(newName: string) {
    this.deviceName = newName;
    this.broadcastPresence();
  }

  public broadcastPresence() {
    this.send({
      type: 'presence',
      fromId: this.deviceId,
      name: this.deviceName,
      platform: this.platform,
      ts: Date.now(),
    });
  }

  public send(msg: SignalPayload) {
    const envelope: SignalEnvelope = {
      ...msg,
      msgId: `${this.deviceId.slice(-4)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    };

    if (this.bc) {
      try {
        this.bc.postMessage(envelope);
      } catch {
        // Ignore
      }
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.mqttConnected) {
      try {
        this.ws.send(encodePublish(this.topic, JSON.stringify(envelope)));
      } catch {
        // Ignore
      }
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
    try {
      this.send({ type: 'leave', fromId: this.deviceId });
    } catch {
      // Ignore
    }
    if (this.presenceTimer) window.clearInterval(this.presenceTimer);
    if (this.pingTimer) window.clearInterval(this.pingTimer);
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    if (this.bc) this.bc.close();
    if (this.ws) this.ws.close();
  }
}

export function mergePeerList(
  prev: PeerDevice[],
  incoming: {
    id: string;
    name: string;
    platform: string;
    source: 'local-tab' | 'network';
  },
  now = Date.now()
): PeerDevice[] {
  const existing = prev.find((p) => p.id === incoming.id);
  const updated: PeerDevice = {
    id: incoming.id,
    name: incoming.name,
    platform: incoming.platform,
    lastSeen: now,
    // Prefer local-tab label if same-browser tab, else network
    source: existing?.source === 'local-tab' ? 'local-tab' : incoming.source,
  };
  if (existing) {
    return prev.map((p) => (p.id === incoming.id ? updated : p));
  }
  return [...prev, updated];
}
