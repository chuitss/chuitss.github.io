import { FileDescriptor, FileProtocolMessage, PeerDevice } from '../utils/p2pProtocol';
import { MqttClusterId, MqttClusterPool, MqttPoolDiagnostics } from './mqttPool';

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
      type: 'transfer-ring';
      transferId: string;
      fromId: string;
      toId: string;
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
      type: 'ws-start';
      transferId: string;
      fromId: string;
      fromShortCode?: string;
      toId: string;
      totalChunks: number;
      files: FileDescriptor[];
      totalSize: number;
    }
  | {
      type: 'ws-chunk';
      transferId: string;
      fromId: string;
      toId: string;
      seq: number;
      dataB64: string;
    }
  | {
      type: 'ws-end';
      transferId: string;
      fromId: string;
      toId: string;
      totalChunks: number;
    }
  | {
      type: 'ws-ack';
      transferId: string;
      fromId: string;
      toId: string;
      receivedCount: number;
      missing: number[];
      done: boolean;
      clusterId?: MqttClusterId;
    }
  | {
      type: 'file-proto';
      transferId: string;
      fromId: string;
      fromShortCode?: string;
      toId: string;
      proto: FileProtocolMessage;
      clusterId?: MqttClusterId;
    };

export type SignalEnvelope = SignalPayload & { msgId?: string };

export type BrokerStatus = 'connecting' | 'connected' | 'local-only';

const MAX_SEEN_MSG_IDS = 3000;

export class P2PSignalingClient {
  private roomCode: string;
  private readonly deviceId: string;
  private deviceName: string;
  private readonly platform: string;
  private shortCode: string;

  private bc: BroadcastChannel | null = null;
  private pool: MqttClusterPool;
  private presenceTimer: number | null = null;
  private closed = false;
  private seenMsgIds = new Set<string>();
  private peerClusters = new Map<string, Set<MqttClusterId>>();
  private pairedCodes = new Set<string>();
  private lastStatus: BrokerStatus | null = null;
  private poolStatus: 'connecting' | 'connected' | 'offline' = 'connecting';

  private onSignal: (
    msg: SignalEnvelope,
    source: 'local-tab' | 'network',
    clusterId?: MqttClusterId
  ) => void;
  private onStatusChange: (status: BrokerStatus) => void;
  private onCodeReady?: (clusterId: MqttClusterId) => void;

  private handleWakeBound: () => void;

  constructor(opts: {
    roomCode: string;
    deviceId: string;
    deviceName: string;
    platform: string;
    shortCode: string;
    onSignal: (
      msg: SignalEnvelope,
      source: 'local-tab' | 'network',
      clusterId?: MqttClusterId
    ) => void;
    onStatusChange: (status: BrokerStatus) => void;
    onCodeReady?: (clusterId: MqttClusterId) => void;
  }) {
    this.roomCode = opts.roomCode;
    this.deviceId = opts.deviceId;
    this.deviceName = opts.deviceName;
    this.platform = opts.platform;
    this.shortCode = opts.shortCode;
    this.onSignal = opts.onSignal;
    this.onStatusChange = opts.onStatusChange;
    this.onCodeReady = opts.onCodeReady;

    this.initBroadcastChannel();

    this.pool = new MqttClusterPool({
      clientPrefix: 'chp',
      onMessage: (_topic, payload, clusterId) => {
        try {
          const parsed = JSON.parse(payload) as SignalEnvelope;
          this.handleIncoming(parsed, 'network', clusterId);
        } catch {
          // Ignore malformed JSON
        }
      },
      onTopicSubscribed: (clusterId, topic) => {
        if (this.closed) return;
        this.recomputeStatus();
        if (topic === this.topic) {
          this.publishOnCluster(clusterId, this.topic, {
            type: 'who-is-here',
            fromId: this.deviceId,
          });
          this.publishOnCluster(clusterId, this.topic, {
            type: 'presence',
            fromId: this.deviceId,
            name: this.deviceName,
            platform: this.platform,
            shortCode: this.shortCode,
            ts: Date.now(),
          });
        } else if (topic === this.codeTopic) {
          this.onCodeReady?.(clusterId);
        }
      },
      onStatusChange: (status) => {
        this.poolStatus = status;
        this.recomputeStatus();
      },
    });

    this.pool.subscribe(this.topic);
    if (this.shortCode) {
      this.pool.subscribe(this.codeTopic);
    }

    this.handleWakeBound = () => {
      if (this.closed) return;
      if (document.visibilityState === 'hidden') return;
      this.ensureConnected();
      this.broadcastWhoIsHere();
      this.broadcastPresence();
    };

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

  private makeMsgId(): string {
    return `${this.deviceId.slice(-4)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  }

  private recomputeStatus(): void {
    if (this.closed || !this.pool) return;
    const readyTopic = this.shortCode ? this.codeTopic : this.topic;
    let next: BrokerStatus;
    if (this.pool.isTopicReady(readyTopic)) {
      next = 'connected';
    } else if (this.poolStatus === 'connecting' || this.pool.hasAnyConnected()) {
      next = 'connecting';
    } else {
      next = 'local-only';
    }

    if (next !== this.lastStatus) {
      this.lastStatus = next;
      this.onStatusChange(next);
    }
  }

  private handleIncoming(
    msg: SignalEnvelope,
    source: 'local-tab' | 'network',
    clusterId?: MqttClusterId
  ): void {
    if (!msg || typeof msg !== 'object' || msg.fromId === this.deviceId) return;

    // Record reachable MQTT clusters BEFORE msgId deduplication so we know every
    // shared cluster (allowing HiveMQ to be preferred over EMQX for relays).
    if (clusterId && msg.fromId) {
      let set = this.peerClusters.get(msg.fromId);
      if (!set) {
        set = new Set<MqttClusterId>();
        this.peerClusters.set(msg.fromId, set);
      }
      set.add(clusterId);
    }

    if (msg.msgId) {
      if (this.seenMsgIds.has(msg.msgId)) return;
      this.seenMsgIds.add(msg.msgId);
      if (this.seenMsgIds.size > MAX_SEEN_MSG_IDS) {
        const first = this.seenMsgIds.values().next().value;
        if (first) this.seenMsgIds.delete(first);
      }
    }

    if ((msg.type === 'code-knock' || msg.type === 'code-ack') && msg.shortCode) {
      this.pairedCodes.add(msg.shortCode);
    }

    if (msg.type === 'who-is-here') {
      this.broadcastPresence();
      return;
    }

    this.onSignal(msg, source, clusterId);
  }

  private initBroadcastChannel(): void {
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

  private publishOnCluster(clusterId: MqttClusterId, topic: string, msg: SignalPayload): void {
    const envelope: SignalEnvelope = { ...msg, msgId: this.makeMsgId() };
    this.pool.publishToCluster(clusterId, topic, JSON.stringify(envelope));
  }

  public setLanRoom(newRoom: string): void {
    if (!newRoom || newRoom === this.roomCode || this.closed) return;
    const oldTopic = this.topic;
    this.roomCode = newRoom;
    this.pool.unsubscribe(oldTopic);
    this.pool.subscribe(this.topic);
    this.broadcastWhoIsHere();
    this.broadcastPresence();
  }

  public ensureConnected(): void {
    this.pool.ensureConnected(false);
  }

  public hasAnyBrokerConnected(): boolean {
    return this.pool.hasAnyConnected();
  }

  public getPreferredCluster(peerId: string): MqttClusterId | undefined {
    const connected = this.pool.getConnectedClusters(); // Sorted by lowest avg RTT
    if (connected.length === 0) return undefined;
    const peerSet = this.peerClusters.get(peerId);
    if (peerSet) {
      for (const cid of connected) {
        if (peerSet.has(cid)) return cid;
      }
    }
    return connected[0];
  }

  public getDiagnostics(): MqttPoolDiagnostics {
    return this.pool.getDiagnostics();
  }

  public updateDeviceName(newName: string): void {
    this.deviceName = newName;
    this.broadcastPresence();
  }

  public updateShortCode(newCode: string): void {
    if (this.shortCode === newCode || this.closed) return;
    if (this.shortCode) this.pool.unsubscribe(this.codeTopic);
    this.shortCode = newCode;
    if (this.shortCode) this.pool.subscribe(this.codeTopic);
    this.recomputeStatus();
    this.broadcastPresence();
  }

  public broadcastWhoIsHere(): void {
    this.send({
      type: 'who-is-here',
      fromId: this.deviceId,
    });
  }

  public broadcastPresence(): void {
    this.send({
      type: 'presence',
      fromId: this.deviceId,
      name: this.deviceName,
      platform: this.platform,
      shortCode: this.shortCode,
      ts: Date.now(),
    });
  }

  public knockCode(targetCode: string, peerJsId?: string): void {
    const clean = targetCode.replace(/\D/g, '');
    if (clean.length < 4) return;
    this.pairedCodes.add(clean);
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

  public sendToPeer(targetShortCode: string | undefined, msg: SignalPayload): void {
    if (targetShortCode) {
      this.pairedCodes.add(targetShortCode);
      this.sendToTopics([this.topicForCode(targetShortCode)], msg);
    } else {
      this.sendToTopics([this.topic], msg);
    }
  }

  /**
   * Sends an MQTT-only relay frame pinned to `preferredClusterId` when connected,
   * or fans out across all connected clusters if omitted/disconnected.
   * Returns the number of MQTT clusters published to.
   */
  public sendRelay(
    targetShortCode: string | undefined,
    preferredClusterId: MqttClusterId | undefined,
    msg: SignalPayload
  ): number {
    if (this.closed) return 0;
    const envelope: SignalEnvelope = { ...msg, msgId: this.makeMsgId() };
    const serialized = JSON.stringify(envelope);
    const targetTopic = targetShortCode ? this.topicForCode(targetShortCode) : this.topic;

    if (preferredClusterId && this.pool.publishToCluster(preferredClusterId, targetTopic, serialized)) {
      return 1;
    }
    return this.pool.publishAll(targetTopic, serialized);
  }

  public send(msg: SignalPayload): void {
    this.sendToTopics([this.topic], msg);
  }

  private sendToTopics(topics: string[], msg: SignalPayload): void {
    if (this.closed) return;
    const envelope: SignalEnvelope = {
      ...msg,
      msgId: this.makeMsgId(),
    };
    const serialized = JSON.stringify(envelope);

    if (this.bc) {
      try {
        this.bc.postMessage(envelope);
      } catch {
        // Ignore
      }
    }

    for (const t of topics) {
      this.pool.publishAll(t, serialized);
    }
  }

  public sendLocalOnly(msg: SignalPayload): void {
    if (!this.bc || this.closed) return;
    try {
      this.bc.postMessage({
        ...msg,
        msgId: this.makeMsgId(),
      });
    } catch {
      // Ignore
    }
  }

  public destroy(): void {
    if (this.closed) return;
    document.removeEventListener('visibilitychange', this.handleWakeBound);
    window.removeEventListener('online', this.handleWakeBound);
    window.removeEventListener('focus', this.handleWakeBound);
    try {
      const leaveTopics = [this.topic];
      this.pairedCodes.forEach((code) => {
        if (code && code !== this.shortCode) {
          leaveTopics.push(this.topicForCode(code));
        }
      });
      this.sendToTopics(leaveTopics, { type: 'leave', fromId: this.deviceId });
    } catch {
      // Ignore
    }
    this.closed = true;
    if (this.presenceTimer !== null) {
      window.clearInterval(this.presenceTimer);
      this.presenceTimer = null;
    }
    if (this.bc) {
      try {
        this.bc.close();
      } catch {
        // Ignore
      }
      this.bc = null;
    }
    this.pairedCodes.clear();
    this.peerClusters.clear();
    this.pool.destroy();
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
