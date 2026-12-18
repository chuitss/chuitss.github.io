import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check,
  Download,
  File as FileIcon,
  Laptop,
  Link2,
  QrCode,
  RefreshCw,
  Send,
  Smartphone,
  Trash2,
  UploadCloud,
  Wifi,
  X,
} from 'lucide-react';
import { MqttClusterId } from '../services/mqttPool';
import {
  BrokerStatus,
  mergePeerList,
  P2PSignalingClient,
} from '../services/p2pSignaling';
import { DirectChannelMessage, PeerDirectClient } from '../services/peerDirect';
import {
  arrayBufferToBase64,
  base64ToArrayBuffer,
  buildConnectUrl,
  CHUNK_SIZE_BYTES,
  ControlFrame,
  detectDevicePlatform,
  FileDescriptor,
  formatBytes,
  formatSpeed,
  generateShortCode,
  IncomingFileAssembler,
  IndexedChunkReceiver,
  PeerDevice,
  ReceivedFileResult,
  RELAY_CHUNK_SIZE_BYTES,
  sanitizeShortCode,
  sliceBufferIntoChunks,
  TransferStatus,
} from '../utils/p2pProtocol';

type ActiveTransport = 'direct' | 'rtc' | 'bc' | 'relay';

interface PendingIncomingRequest {
  transferId: string;
  fromId: string;
  fromName: string;
  fromShortCode?: string;
  files: FileDescriptor[];
  totalSize: number;
  hasDirect: boolean;
}

interface TransferRecord {
  id: string;
  direction: 'send' | 'receive';
  peerName: string;
  files: FileDescriptor[];
  totalSize: number;
  bytesTransferred: number;
  speedBps: number;
  status: TransferStatus;
  routeLabel?: string;
  errorMessage?: string;
  receivedFiles?: ReceivedFileResult[];
}

interface RelaySenderState {
  ackedDone: boolean;
  receivedCount: number;
  missing: number[];
  ackSeq: number;
  clusterId?: MqttClusterId;
  waiters: Array<() => void>;
}

interface RelayReceiverEntry {
  receiver: IndexedChunkReceiver;
  newSinceAck: number;
  startTs: number;
  highestSeq: number;
  ackTimer: number | null;
  fromId: string;
  lastClusterId?: MqttClusterId;
}

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ],
};

function getInitialDeviceId(): string {
  const key = 'chuits_p2p_tab_id';
  const existing = sessionStorage.getItem(key);
  if (existing) return existing;
  const created = `dev-${Math.random().toString(36).slice(2, 8)}-${Date.now().toString(36).slice(-4)}`;
  sessionStorage.setItem(key, created);
  return created;
}

function getInitialShortCode(): string {
  const key = 'chuits_p2p_short_code';
  const existing = sessionStorage.getItem(key);
  if (existing && /^\d{4}$/.test(existing)) return existing;
  const created = generateShortCode();
  sessionStorage.setItem(key, created);
  return created;
}

function getInitialDeviceName(platform: string): string {
  const saved = localStorage.getItem('nexus_p2p_device_name');
  if (saved && saved.trim()) return saved;
  const suffix = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `${platform} · ${suffix}`;
}

const DEFAULT_LAN_CHANNEL = 'chuits-local';

async function fetchPublicIp(url: string, field: 'ip' | 'ipAddress', timeoutMs: number): Promise<string | null> {
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(url, { signal: controller.signal });
    window.clearTimeout(timer);
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, unknown>;
    const raw = data[field];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

async function detectLanChannel(): Promise<string> {
  const cached = sessionStorage.getItem('chuits_lan_channel');
  if (cached) return cached;
  const ip =
    (await fetchPublicIp('https://api.ipify.org?format=json', 'ip', 1200)) ||
    (await fetchPublicIp('https://api.db-ip.com/v2/free/self', 'ipAddress', 1500));
  if (ip) {
    const safe = ip.replace(/[^a-z0-9]/gi, '').slice(0, 24);
    if (safe) {
      const channel = `lan-${safe}`;
      sessionStorage.setItem('chuits_lan_channel', channel);
      return channel;
    }
  }
  return DEFAULT_LAN_CHANNEL;
}

async function packFilesIntoChunks(files: File[], chunkSize: number): Promise<ArrayBuffer[]> {
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (total === 0) return [];
  const merged = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const file of files) {
    const view = new Uint8Array(await file.arrayBuffer());
    merged.set(view, offset);
    offset += view.byteLength;
  }
  const chunks: ArrayBuffer[] = [];
  for (let i = 0; i < total; i += chunkSize) {
    chunks.push(merged.slice(i, Math.min(i + chunkSize, total)).buffer);
  }
  return chunks;
}

function notifyRelayWaiters(state: RelaySenderState): void {
  const waiters = state.waiters.splice(0, state.waiters.length);
  for (const fn of waiters) fn();
}

function waitForRelayAck(
  state: RelaySenderState,
  prevAckSeq: number,
  timeoutMs: number,
  isAborted: () => boolean
): Promise<boolean> {
  if (state.ackedDone || state.ackSeq > prevAckSeq || isAborted()) {
    return Promise.resolve(state.ackedDone || state.ackSeq > prevAckSeq);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      const idx = state.waiters.indexOf(onWake);
      if (idx !== -1) state.waiters.splice(idx, 1);
      resolve(state.ackedDone || state.ackSeq > prevAckSeq);
    };
    const onWake = () => finish();
    const timer = window.setTimeout(finish, timeoutMs);
    state.waiters.push(onWake);
  });
}

function getInitialConnectTarget(): string {
  const params = new URLSearchParams(window.location.search);
  return sanitizeShortCode(params.get('connect') || '');
}

export const P2PTransferSection: React.FC = () => {
  const platform = useMemo(() => detectDevicePlatform(), []);
  const deviceId = useMemo(() => getInitialDeviceId(), []);
  const initialConnectTarget = useMemo(() => getInitialConnectTarget(), []);

  const [shortCode] = useState<string>(() => getInitialShortCode());
  const [peerDirectReady, setPeerDirectReady] = useState(false);
  const [connectCodeInput, setConnectCodeInput] = useState(initialConnectTarget);
  const [connectFeedback, setConnectFeedback] = useState<{
    type: 'info' | 'error' | 'success';
    text: string;
  } | null>(null);
  const [showQrBox, setShowQrBox] = useState(false);
  const [connectQrSvg, setConnectQrSvg] = useState('');

  const [deviceName, setDeviceName] = useState<string>(() =>
    getInitialDeviceName(platform)
  );
  const [brokerStatus, setBrokerStatus] = useState<BrokerStatus>('connecting');
  const [roomPeers, setRoomPeers] = useState<PeerDevice[]>([]);
  const [codePeers, setCodePeers] = useState<PeerDevice[]>([]);
  const [directPeers, setDirectPeers] = useState<PeerDevice[]>([]);
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const [incomingRequest, setIncomingRequest] =
    useState<PendingIncomingRequest | null>(null);
  const [transfers, setTransfers] = useState<TransferRecord[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const signalingRef = useRef<P2PSignalingClient | null>(null);
  const directClientRef = useRef<PeerDirectClient | null>(null);
  const autoConnectDoneRef = useRef(false);
  const unmountedRef = useRef(false);
  const lastVisibleAtRef = useRef<number>(Date.now());
  const peerShortCodeMapRef = useRef<Map<string, string>>(new Map());
  const deviceNameRef = useRef(deviceName);
  deviceNameRef.current = deviceName;
  const selectedPeerIdRef = useRef(selectedPeerId);
  selectedPeerIdRef.current = selectedPeerId;

  const pendingPairingRef = useRef<{
    targetCode: string;
    timeoutId: number;
    retryIds: number[];
  } | null>(null);

  const shortCodeRef = useRef(shortCode);
  shortCodeRef.current = shortCode;

  const peers = useMemo(() => {
    const map = new Map<string, PeerDevice>();
    for (const p of roomPeers) {
      if (p.id !== deviceId) map.set(p.id, p);
    }
    for (const cp of codePeers) {
      if (cp.id !== deviceId) map.set(cp.id, cp);
    }
    for (const dp of directPeers) {
      if (dp.id !== deviceId) map.set(dp.id, dp);
    }
    return Array.from(map.values());
  }, [roomPeers, codePeers, directPeers, deviceId]);

  const peersRef = useRef<PeerDevice[]>([]);
  peersRef.current = peers;

  // Refs for active transfers & lifecycle guards
  const pcMapRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const dcMapRef = useRef<Map<string, RTCDataChannel>>(new Map());
  const pendingSendFilesRef = useRef<Map<string, File[]>>(new Map());
  const transferPeerSourceRef = useRef<Map<string, 'local-tab' | 'network'>>(new Map());
  const transferTargetRef = useRef<Map<string, { id: string; shortCode?: string }>>(new Map());
  const assemblersRef = useRef<Map<string, IncomingFileAssembler>>(new Map());
  const iceBufferRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const seenTransferIdsRef = useRef<Set<string>>(new Set());
  const activeTransportRef = useRef<Map<string, ActiveTransport>>(new Map());
  const cancelledTransfersRef = useRef<Set<string>>(new Set());
  const completedTransfersRef = useRef<Set<string>>(new Set());
  const completedRelayIdsRef = useRef<Set<string>>(new Set());
  const requestRetryTimersRef = useRef<Map<string, number[]>>(new Map());
  const acceptRetryTimersRef = useRef<Map<string, number[]>>(new Map());
  const directAcceptFallbackRef = useRef<Map<string, number>>(new Map());
  const relaySenderStateRef = useRef<Map<string, RelaySenderState>>(new Map());
  const relayReceiversRef = useRef<Map<string, RelayReceiverEntry>>(new Map());

  const clearPendingPairing = useCallback(() => {
    const curr = pendingPairingRef.current;
    if (!curr) return;
    window.clearTimeout(curr.timeoutId);
    curr.retryIds.forEach((id) => window.clearTimeout(id));
    pendingPairingRef.current = null;
  }, []);

  const clearRequestRetries = useCallback((transferId: string) => {
    const timers = requestRetryTimersRef.current.get(transferId);
    if (timers) {
      timers.forEach((id) => window.clearTimeout(id));
      requestRetryTimersRef.current.delete(transferId);
    }
  }, []);

  const clearAcceptRetries = useCallback((transferId: string) => {
    const timers = acceptRetryTimersRef.current.get(transferId);
    if (timers) {
      timers.forEach((id) => window.clearTimeout(id));
      acceptRetryTimersRef.current.delete(transferId);
    }
  }, []);

  const clearDirectFallback = useCallback((transferId: string) => {
    const timer = directAcceptFallbackRef.current.get(transferId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      directAcceptFallbackRef.current.delete(transferId);
    }
  }, []);

  const clearRelayReceiver = useCallback((transferId: string) => {
    const entry = relayReceiversRef.current.get(transferId);
    if (entry) {
      if (entry.ackTimer !== null) window.clearTimeout(entry.ackTimer);
      relayReceiversRef.current.delete(transferId);
    }
  }, []);

  const updateTransfer = useCallback(
    (id: string, updater: (prev: TransferRecord) => TransferRecord) => {
      if (unmountedRef.current) return;
      setTransfers((prev) => prev.map((t) => (t.id === id ? updater(t) : t)));
    },
    []
  );

  const failTransferIfActive = useCallback(
    (transferId: string, expectedTransport: ActiveTransport | 'any', message: string) => {
      if (
        cancelledTransfersRef.current.has(transferId) ||
        completedTransfersRef.current.has(transferId)
      ) {
        return;
      }
      if (
        expectedTransport !== 'any' &&
        activeTransportRef.current.get(transferId) !== expectedTransport
      ) {
        return;
      }
      updateTransfer(transferId, (t) => {
        if (
          t.status === 'completed' ||
          t.status === 'cancelled' ||
          t.status === 'declined' ||
          t.status === 'error'
        ) {
          return t;
        }
        return { ...t, status: 'error', errorMessage: message };
      });
    },
    [updateTransfer]
  );

  const cleanupPeerConnection = useCallback((transferId: string, keepAssemblers = false) => {
    const dc = dcMapRef.current.get(transferId);
    if (dc) {
      dc.onopen = null;
      dc.onmessage = null;
      dc.onerror = null;
      dc.onclose = null;
      try {
        dc.close();
      } catch {
        // Ignore
      }
      dcMapRef.current.delete(transferId);
    }
    const pc = pcMapRef.current.get(transferId);
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      pc.ondatachannel = null;
      try {
        pc.close();
      } catch {
        // Ignore
      }
      pcMapRef.current.delete(transferId);
    }
    iceBufferRef.current.delete(transferId);
    if (!keepAssemblers) {
      assemblersRef.current.delete(transferId);
    }
  }, []);

  const detectRouteLabel = useCallback(async (pc: RTCPeerConnection): Promise<string> => {
    try {
      const stats = await pc.getStats();
      let selectedPairId: string | null = null;
      stats.forEach((report) => {
        if (report.type === 'transport' && report.selectedCandidatePairId) {
          selectedPairId = report.selectedCandidatePairId;
        }
      });
      let localCandidateId: string | undefined;
      stats.forEach((report) => {
        if (
          report.type === 'candidate-pair' &&
          (report.id === selectedPairId || report.nominated || report.state === 'succeeded')
        ) {
          const candPair = report as RTCStats & { localCandidateId?: string };
          if (candPair.localCandidateId) {
            localCandidateId = candPair.localCandidateId;
          }
        }
      });
      if (localCandidateId) {
        const localCand = stats.get(localCandidateId) as
          | { candidateType?: string }
          | undefined;
        if (localCand?.candidateType === 'host') {
          return 'Локальная сеть';
        }
        if (localCand?.candidateType === 'relay') {
          return 'Релейный канал';
        }
      }
    } catch {
      // Ignore stats failure
    }
    return 'Прямой канал';
  }, []);

  const sendToTarget = useCallback(
    (toId: string, msg: Parameters<P2PSignalingClient['send']>[0]) => {
      const targetCode = peerShortCodeMapRef.current.get(toId);
      signalingRef.current?.sendToPeer(targetCode, msg);
    },
    []
  );

  const sendRelayAck = useCallback(
    (
      transferId: string,
      toId: string,
      receivedCount: number,
      missing: number[],
      done: boolean,
      clusterId?: MqttClusterId
    ) => {
      const targetCode = peerShortCodeMapRef.current.get(toId);
      signalingRef.current?.sendRelay(targetCode, undefined, {
        type: 'ws-ack',
        transferId,
        fromId: deviceId,
        toId,
        receivedCount,
        missing,
        done,
        clusterId,
      });
    },
    [deviceId]
  );

  const finalizeRelayReceive = useCallback(
    (transferId: string, entry: RelayReceiverEntry) => {
      if (completedTransfersRef.current.has(transferId)) return;
      completedTransfersRef.current.add(transferId);
      completedRelayIdsRef.current.add(transferId);
      clearAcceptRetries(transferId);
      clearDirectFallback(transferId);
      cleanupPeerConnection(transferId);

      const results: ReceivedFileResult[] = entry.receiver.buildFileParts().map((f) => ({
        name: f.name,
        size: f.size,
        type: f.type,
        url: URL.createObjectURL(new Blob(f.parts, { type: f.type })),
      }));

      const totalChunks = entry.receiver.totalChunks;
      const fromId = entry.fromId;
      const clusterId = entry.lastClusterId;
      clearRelayReceiver(transferId);

      updateTransfer(transferId, (t) => ({
        ...t,
        status: 'completed',
        bytesTransferred: t.totalSize,
        routeLabel: 'Релейный канал',
        receivedFiles: results,
      }));

      // Send completion ACK twice across all connected clusters in case one frame drops
      sendRelayAck(transferId, fromId, totalChunks, [], true, clusterId);
      window.setTimeout(() => {
        if (!unmountedRef.current) {
          sendRelayAck(transferId, fromId, totalChunks, [], true, clusterId);
        }
      }, 300);
    },
    [cleanupPeerConnection, clearAcceptRetries, clearDirectFallback, clearRelayReceiver, sendRelayAck, updateTransfer]
  );

  const streamFilesViaMqttRelay = useCallback(
    async (transferId: string, toId: string, files: File[]) => {
      if (cancelledTransfersRef.current.has(transferId) || unmountedRef.current) return;
      activeTransportRef.current.set(transferId, 'relay');
      clearRequestRetries(transferId);

      updateTransfer(transferId, (t) => ({
        ...t,
        status: 'transferring',
        routeLabel: 'Релейный канал',
        bytesTransferred: 0,
      }));

      const isAborted = () =>
        unmountedRef.current ||
        cancelledTransfersRef.current.has(transferId) ||
        activeTransportRef.current.get(transferId) !== 'relay';

      const waitForBroker = async (maxMs: number): Promise<boolean> => {
        const deadline = Date.now() + maxMs;
        while (!isAborted() && Date.now() < deadline) {
          if (signalingRef.current?.hasAnyBrokerConnected()) return true;
          signalingRef.current?.ensureConnected();
          await new Promise((r) => window.setTimeout(r, 250));
        }
        return Boolean(!isAborted() && signalingRef.current?.hasAnyBrokerConnected());
      };

      const targetCode =
        transferTargetRef.current.get(transferId)?.shortCode ||
        peerShortCodeMapRef.current.get(toId);

      const descriptors: FileDescriptor[] = files.map((f) => ({
        name: f.name,
        size: f.size,
        type: f.type || 'application/octet-stream',
      }));
      const totalSize = descriptors.reduce((sum, f) => sum + f.size, 0);

      const state: RelaySenderState = {
        ackedDone: false,
        receivedCount: 0,
        missing: [],
        ackSeq: 0,
        waiters: [],
      };
      relaySenderStateRef.current.set(transferId, state);

      const startTs = Date.now();

      try {
        if (!(await waitForBroker(10000))) {
          throw new Error('Нет подключения к сети для передачи');
        }
        if (isAborted()) return;

        const chunks = await packFilesIntoChunks(files, RELAY_CHUNK_SIZE_BYTES);
        if (isAborted()) return;
        const totalChunks = chunks.length;

        // 1. Handshake ws-start across all connected clusters until receiver ACKs
        let startAcked = false;
        for (let attempt = 0; attempt < 6 && !isAborted(); attempt++) {
          if (!(await waitForBroker(10000))) {
            throw new Error('Соединение с сетью потеряно');
          }
          const prevAck = state.ackSeq;
          signalingRef.current?.sendRelay(targetCode, undefined, {
            type: 'ws-start',
            transferId,
            fromId: deviceId,
            fromShortCode: shortCodeRef.current,
            toId,
            totalChunks,
            files: descriptors,
            totalSize,
          });
          const gotAck = await waitForRelayAck(state, prevAck, 1800, isAborted);
          if (gotAck || state.ackedDone) {
            startAcked = true;
            break;
          }
        }
        if (isAborted()) return;
        if (!startAcked && !state.ackedDone) {
          throw new Error('Получатель не отвечает');
        }

        const sendChunk = (seq: number, broadcastAll: boolean) => {
          if (seq < 0 || seq >= totalChunks || isAborted()) return;
          const preferred = broadcastAll
            ? undefined
            : signalingRef.current?.getPreferredCluster(toId) || state.clusterId;
          signalingRef.current?.sendRelay(targetCode, preferred, {
            type: 'ws-chunk',
            transferId,
            fromId: deviceId,
            toId,
            seq,
            dataB64: arrayBufferToBase64(chunks[seq]),
          });
        };

        const sendEnd = () => {
          signalingRef.current?.sendRelay(targetCode, undefined, {
            type: 'ws-end',
            transferId,
            fromId: deviceId,
            toId,
            totalChunks,
          });
        };

        const updateProgressFromAck = () => {
          const ackedBytes = state.ackedDone
            ? totalSize
            : Math.min(Math.max(0, totalSize - 1), state.receivedCount * RELAY_CHUNK_SIZE_BYTES);
          const dt = Math.max(0.05, (Date.now() - startTs) / 1000);
          updateTransfer(transferId, (t) =>
            t.status === 'transferring'
              ? { ...t, bytesTransferred: ackedBytes, speedBps: ackedBytes / dt }
              : t
          );
        };

        // 2. Sliding-window indexed transfer with adaptive pacing & selective retransmit
        const WINDOW_SIZE = 4;
        let pacingMs = 35;
        let nextSeq = 0;
        let stallRetries = 0;
        let lastReceivedCount = state.receivedCount;

        while (!state.ackedDone && !isAborted()) {
          if (!(await waitForBroker(10000))) {
            throw new Error('Соединение с сетью потеряно');
          }
          if (isAborted()) return;

          const missingKnown = state.missing.filter((m) => m < nextSeq);
          const prevAck = state.ackSeq;
          const sentWindow: number[] = [];

          if (missingKnown.length > 0) {
            pacingMs = Math.min(120, pacingMs + 25);
            const batch = missingKnown.slice(0, WINDOW_SIZE);
            for (const seq of batch) {
              if (isAborted() || state.ackedDone) break;
              sendChunk(seq, true); // Retransmit missing across all clusters
              sentWindow.push(seq);
              await new Promise((r) => window.setTimeout(r, pacingMs));
            }
            if (nextSeq >= totalChunks && !state.ackedDone && !isAborted()) {
              sendEnd();
            }
          } else if (nextSeq < totalChunks) {
            const endSeq = Math.min(totalChunks, nextSeq + WINDOW_SIZE);
            for (let seq = nextSeq; seq < endSeq; seq++) {
              if (isAborted() || state.ackedDone) break;
              sendChunk(seq, false);
              sentWindow.push(seq);
              await new Promise((r) => window.setTimeout(r, pacingMs));
            }
            nextSeq = endSeq;
            if (nextSeq >= totalChunks && !state.ackedDone && !isAborted()) {
              sendEnd();
            }
          } else {
            // All chunks dispatched once; request status from receiver
            sendEnd();
          }

          if (state.ackedDone || isAborted()) break;

          // Wait up to 2200ms for receiver ACK covering this batch or reporting gaps
          const deadline = Date.now() + 2200;
          let waitAckSeq = prevAck;
          let gotAnyAck = false;
          while (!state.ackedDone && !isAborted()) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            const woke = await waitForRelayAck(state, waitAckSeq, remaining, isAborted);
            if (!woke) break;
            gotAnyAck = true;
            waitAckSeq = state.ackSeq;
            updateProgressFromAck();
            if (state.ackedDone) break;
            const hasGap = state.missing.some((m) => m < nextSeq);
            if (hasGap || state.receivedCount >= nextSeq) {
              break;
            }
          }

          if (state.ackedDone || isAborted()) break;

          if (state.receivedCount > lastReceivedCount) {
            lastReceivedCount = state.receivedCount;
            stallRetries = 0;
            if (!state.missing.some((m) => m < nextSeq)) {
              pacingMs = Math.max(30, pacingMs - 5);
            }
            updateProgressFromAck();
          } else if (!gotAnyAck) {
            stallRetries++;
            pacingMs = Math.min(120, pacingMs + 25);
            if (stallRetries >= 6) {
              throw new Error('Передача прервалась — нет ответа от получателя');
            }
            // Re-send last dispatched window across all clusters on silent timeout
            const resendList =
              sentWindow.length > 0
                ? sentWindow
                : nextSeq > 0
                ? Array.from(
                    { length: Math.min(WINDOW_SIZE, nextSeq) },
                    (_, i) => nextSeq - Math.min(WINDOW_SIZE, nextSeq) + i
                  )
                : [];
            for (const seq of resendList) {
              if (isAborted() || state.ackedDone) break;
              sendChunk(seq, true);
              await new Promise((r) => window.setTimeout(r, pacingMs));
            }
          } else {
            // ACK arrived with no progress (still waiting on missing chunks)
            stallRetries++;
            if (stallRetries >= 6) {
              throw new Error('Не удалось доставить все фрагменты файла');
            }
          }
        }

        if (isAborted()) return;

        if (state.ackedDone) {
          completedTransfersRef.current.add(transferId);
          updateTransfer(transferId, (t) => ({
            ...t,
            status: 'completed',
            bytesTransferred: t.totalSize,
          }));
          pendingSendFilesRef.current.delete(transferId);
        }
      } catch (err) {
        if (!isAborted()) {
          failTransferIfActive(
            transferId,
            'relay',
            err instanceof Error ? err.message : 'Ошибка передачи'
          );
          pendingSendFilesRef.current.delete(transferId);
        }
      } finally {
        relaySenderStateRef.current.delete(transferId);
      }
    },
    [clearRequestRetries, deviceId, failTransferIfActive, updateTransfer]
  );

  const streamFilesViaBroadcast = useCallback(
    async (transferId: string, toId: string, files: File[]) => {
      if (cancelledTransfersRef.current.has(transferId) || unmountedRef.current) return;
      activeTransportRef.current.set(transferId, 'bc');
      clearRequestRetries(transferId);

      updateTransfer(transferId, (t) => ({
        ...t,
        status: 'transferring',
        routeLabel: 'Локальный канал (браузер)',
      }));

      let totalSent = 0;
      const startTs = Date.now();
      try {
        for (let i = 0; i < files.length; i++) {
          if (cancelledTransfersRef.current.has(transferId) || unmountedRef.current) return;
          const file = files[i];
          const startFrame: ControlFrame = {
            kind: 'file-start',
            fileIndex: i,
            name: file.name,
            size: file.size,
            mime: file.type || 'application/octet-stream',
          };
          signalingRef.current?.sendLocalOnly({
            type: 'bc-frame',
            transferId,
            fromId: deviceId,
            toId,
            frame: JSON.stringify(startFrame),
          });

          const buffer = await file.arrayBuffer();
          const chunks = sliceBufferIntoChunks(buffer, CHUNK_SIZE_BYTES);
          for (const chunk of chunks) {
            if (cancelledTransfersRef.current.has(transferId) || unmountedRef.current) return;
            signalingRef.current?.sendLocalOnly({
              type: 'bc-chunk',
              transferId,
              fromId: deviceId,
              toId,
              data: chunk,
            });
            totalSent += chunk.byteLength;
            const dt = Math.max(0.05, (Date.now() - startTs) / 1000);
            updateTransfer(transferId, (t) => ({
              ...t,
              bytesTransferred: totalSent,
              speedBps: totalSent / dt,
            }));
          }

          signalingRef.current?.sendLocalOnly({
            type: 'bc-frame',
            transferId,
            fromId: deviceId,
            toId,
            frame: JSON.stringify({ kind: 'file-end', fileIndex: i } satisfies ControlFrame),
          });
        }

        signalingRef.current?.sendLocalOnly({
          type: 'bc-frame',
          transferId,
          fromId: deviceId,
          toId,
          frame: JSON.stringify({ kind: 'transfer-complete' } satisfies ControlFrame),
        });

        completedTransfersRef.current.add(transferId);
        updateTransfer(transferId, (t) => ({
          ...t,
          status: 'completed',
          bytesTransferred: t.totalSize,
        }));
        pendingSendFilesRef.current.delete(transferId);
      } catch (err) {
        failTransferIfActive(
          transferId,
          'bc',
          err instanceof Error ? err.message : 'Ошибка локальной передачи'
        );
      }
    },
    [clearRequestRetries, deviceId, failTransferIfActive, updateTransfer]
  );

  const streamFilesViaDirectClient = useCallback(
    async (transferId: string, toDeviceId: string, files: File[]) => {
      if (cancelledTransfersRef.current.has(transferId) || unmountedRef.current) return;
      const client = directClientRef.current;
      const peerSource = transferPeerSourceRef.current.get(transferId) || 'network';

      if (!client || !client.hasDirectConnection(toDeviceId)) {
        // Direct link is gone before first byte — switch cleanly to relay or BC
        if (peerSource === 'local-tab') {
          void streamFilesViaBroadcast(transferId, toDeviceId, files);
        } else {
          void streamFilesViaMqttRelay(transferId, toDeviceId, files);
        }
        return;
      }

      activeTransportRef.current.set(transferId, 'direct');
      clearRequestRetries(transferId);

      updateTransfer(transferId, (t) => ({
        ...t,
        status: 'transferring',
        routeLabel: 'Прямой канал',
      }));

      let totalSent = 0;
      const startTs = Date.now();
      try {
        for (let i = 0; i < files.length; i++) {
          if (
            cancelledTransfersRef.current.has(transferId) ||
            unmountedRef.current ||
            activeTransportRef.current.get(transferId) !== 'direct'
          ) {
            return;
          }
          const file = files[i];
          const startFrame: ControlFrame = {
            kind: 'file-start',
            fileIndex: i,
            name: file.name,
            size: file.size,
            mime: file.type || 'application/octet-stream',
          };
          const startOk = client.sendMessage(toDeviceId, {
            kind: 'direct-control-frame',
            transferId,
            frame: JSON.stringify(startFrame),
          });
          if (!startOk) {
            throw new Error('Соединение закрыто во время передачи');
          }

          const buffer = await file.arrayBuffer();
          const chunks = sliceBufferIntoChunks(buffer, CHUNK_SIZE_BYTES);
          for (const chunk of chunks) {
            if (
              cancelledTransfersRef.current.has(transferId) ||
              unmountedRef.current ||
              activeTransportRef.current.get(transferId) !== 'direct'
            ) {
              return;
            }
            let guard = 0;
            while (client.getBufferedAmount(toDeviceId) > 512 * 1024 && guard < 120) {
              await new Promise((r) => window.setTimeout(r, 25));
              guard++;
            }
            const ok = client.sendBinary(toDeviceId, transferId, chunk);
            if (!ok) {
              throw new Error('Соединение закрыто во время передачи');
            }
            totalSent += chunk.byteLength;
            const dt = Math.max(0.05, (Date.now() - startTs) / 1000);
            updateTransfer(transferId, (t) => ({
              ...t,
              bytesTransferred: totalSent,
              speedBps: totalSent / dt,
            }));
          }

          client.sendMessage(toDeviceId, {
            kind: 'direct-control-frame',
            transferId,
            frame: JSON.stringify({ kind: 'file-end', fileIndex: i } satisfies ControlFrame),
          });
        }

        const endOk = client.sendMessage(toDeviceId, {
          kind: 'direct-control-frame',
          transferId,
          frame: JSON.stringify({ kind: 'transfer-complete' } satisfies ControlFrame),
        });
        if (!endOk) {
          throw new Error('Соединение закрыто перед завершением');
        }

        completedTransfersRef.current.add(transferId);
        updateTransfer(transferId, (t) => ({
          ...t,
          status: 'completed',
          bytesTransferred: t.totalSize,
        }));
        pendingSendFilesRef.current.delete(transferId);
      } catch (err) {
        if (
          totalSent === 0 &&
          !cancelledTransfersRef.current.has(transferId) &&
          !unmountedRef.current
        ) {
          if (peerSource === 'local-tab') {
            void streamFilesViaBroadcast(transferId, toDeviceId, files);
          } else {
            void streamFilesViaMqttRelay(transferId, toDeviceId, files);
          }
          return;
        }
        failTransferIfActive(
          transferId,
          'direct',
          err instanceof Error ? err.message : 'Ошибка передачи'
        );
      }
    },
    [
      clearRequestRetries,
      failTransferIfActive,
      streamFilesViaBroadcast,
      streamFilesViaMqttRelay,
      updateTransfer,
    ]
  );

  const streamFilesOverChannel = useCallback(
    async (transferId: string, dc: RTCDataChannel, files: File[], pc: RTCPeerConnection) => {
      if (
        cancelledTransfersRef.current.has(transferId) ||
        unmountedRef.current ||
        activeTransportRef.current.get(transferId) !== 'rtc'
      ) {
        return;
      }
      const route = await detectRouteLabel(pc);
      if (activeTransportRef.current.get(transferId) !== 'rtc') return;

      updateTransfer(transferId, (t) => ({
        ...t,
        status: 'transferring',
        routeLabel: route,
      }));

      let totalSent = 0;
      const startTs = Date.now();
      dc.bufferedAmountLowThreshold = 256 * 1024;

      const waitBufferDrain = () =>
        new Promise<void>((resolve) => {
          if (dc.bufferedAmount <= 512 * 1024 || dc.readyState !== 'open') {
            resolve();
            return;
          }
          const onLow = () => {
            dc.removeEventListener('bufferedamountlow', onLow);
            resolve();
          };
          dc.addEventListener('bufferedamountlow', onLow);
        });

      try {
        for (let i = 0; i < files.length; i++) {
          if (
            cancelledTransfersRef.current.has(transferId) ||
            unmountedRef.current ||
            activeTransportRef.current.get(transferId) !== 'rtc'
          ) {
            return;
          }
          const file = files[i];
          const startFrame: ControlFrame = {
            kind: 'file-start',
            fileIndex: i,
            name: file.name,
            size: file.size,
            mime: file.type || 'application/octet-stream',
          };
          dc.send(JSON.stringify(startFrame));

          const buffer = await file.arrayBuffer();
          const chunks = sliceBufferIntoChunks(buffer, CHUNK_SIZE_BYTES);
          for (const chunk of chunks) {
            if (
              cancelledTransfersRef.current.has(transferId) ||
              unmountedRef.current ||
              activeTransportRef.current.get(transferId) !== 'rtc'
            ) {
              return;
            }
            if (dc.readyState !== 'open') {
              throw new Error('Канал передачи закрыт');
            }
            if (dc.bufferedAmount > 512 * 1024) {
              await waitBufferDrain();
            }
            dc.send(chunk);
            totalSent += chunk.byteLength;

            const dt = Math.max(0.05, (Date.now() - startTs) / 1000);
            updateTransfer(transferId, (t) => ({
              ...t,
              bytesTransferred: totalSent,
              speedBps: totalSent / dt,
            }));
          }

          dc.send(JSON.stringify({ kind: 'file-end', fileIndex: i } satisfies ControlFrame));
        }

        dc.send(JSON.stringify({ kind: 'transfer-complete' } satisfies ControlFrame));
        completedTransfersRef.current.add(transferId);
        updateTransfer(transferId, (t) => ({
          ...t,
          status: 'completed',
          bytesTransferred: t.totalSize,
        }));
        pendingSendFilesRef.current.delete(transferId);
      } catch (err) {
        failTransferIfActive(
          transferId,
          'rtc',
          err instanceof Error ? err.message : 'Ошибка передачи'
        );
      }
    },
    [detectRouteLabel, failTransferIfActive, updateTransfer]
  );

  const setupReceiverDataChannel = useCallback(
    (transferId: string, dc: RTCDataChannel, pc: RTCPeerConnection, totalSize: number) => {
      dc.binaryType = 'arraybuffer';
      const assembler = new IncomingFileAssembler(totalSize);
      assemblersRef.current.set(transferId, assembler);
      const startTs = Date.now();

      dc.onopen = async () => {
        if (
          completedTransfersRef.current.has(transferId) ||
          cancelledTransfersRef.current.has(transferId) ||
          activeTransportRef.current.get(transferId) === 'relay' ||
          activeTransportRef.current.get(transferId) === 'bc'
        ) {
          return;
        }
        activeTransportRef.current.set(transferId, 'rtc');
        clearAcceptRetries(transferId);
        clearDirectFallback(transferId);
        const route = await detectRouteLabel(pc);
        if (activeTransportRef.current.get(transferId) !== 'rtc') return;
        updateTransfer(transferId, (t) => ({
          ...t,
          status: 'transferring',
          routeLabel: route,
        }));
      };

      dc.onmessage = (ev) => {
        if (activeTransportRef.current.get(transferId) !== 'rtc') {
          const cur = activeTransportRef.current.get(transferId);
          if (cur && cur !== 'rtc') return;
          activeTransportRef.current.set(transferId, 'rtc');
        }
        if (typeof ev.data === 'string') {
          try {
            const frame = JSON.parse(ev.data) as ControlFrame;
            const allDone = assembler.handleControlFrame(frame);
            if (allDone) {
              completedTransfersRef.current.add(transferId);
              const results: ReceivedFileResult[] = assembler.completedFiles.map((f) => ({
                name: f.name,
                size: f.size,
                type: f.type,
                url: URL.createObjectURL(new Blob(f.parts as BlobPart[], { type: f.type })),
              }));
              updateTransfer(transferId, (t) => ({
                ...t,
                status: 'completed',
                bytesTransferred: t.totalSize,
                receivedFiles: results,
              }));
              window.setTimeout(() => cleanupPeerConnection(transferId), 1000);
            }
          } catch {
            // Ignore
          }
          return;
        }

        if (ev.data instanceof ArrayBuffer) {
          const received = assembler.pushBinaryChunk(ev.data);
          const dt = Math.max(0.05, (Date.now() - startTs) / 1000);
          updateTransfer(transferId, (t) => ({
            ...t,
            status: 'transferring',
            bytesTransferred: received,
            speedBps: received / dt,
          }));
        }
      };

      dc.onerror = () => {
        // Only surface an error if WebRTC is actually the active, unfinished transport
        failTransferIfActive(transferId, 'rtc', 'Соединение прервано');
      };
    },
    [
      cleanupPeerConnection,
      clearAcceptRetries,
      clearDirectFallback,
      detectRouteLabel,
      failTransferIfActive,
      updateTransfer,
    ]
  );

  const startSenderWebRTC = useCallback(
    async (transferId: string, toId: string) => {
      if (pcMapRef.current.has(transferId)) return;
      if (cancelledTransfersRef.current.has(transferId) || completedTransfersRef.current.has(transferId)) {
        return;
      }
      const files = pendingSendFilesRef.current.get(transferId);
      if (!files || files.length === 0) return;

      activeTransportRef.current.set(transferId, 'rtc');
      const peerSource = transferPeerSourceRef.current.get(transferId) || 'network';

      let opened = false;
      let fallbackTriggered = false;
      let fallbackTimer: number | null = null;

      const triggerFallback = () => {
        if (
          opened ||
          fallbackTriggered ||
          cancelledTransfersRef.current.has(transferId) ||
          unmountedRef.current
        ) {
          return;
        }
        fallbackTriggered = true;
        if (fallbackTimer !== null) {
          window.clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        cleanupPeerConnection(transferId);
        if (peerSource === 'local-tab') {
          void streamFilesViaBroadcast(transferId, toId, files);
        } else {
          void streamFilesViaMqttRelay(transferId, toId, files);
        }
      };

      let pc: RTCPeerConnection;
      try {
        pc = new RTCPeerConnection(RTC_CONFIG);
      } catch {
        triggerFallback();
        return;
      }
      pcMapRef.current.set(transferId, pc);

      fallbackTimer = window.setTimeout(
        triggerFallback,
        peerSource === 'local-tab' ? 2000 : 4500
      );

      pc.onicecandidate = (e) => {
        if (e.candidate && !fallbackTriggered) {
          sendToTarget(toId, {
            type: 'rtc-ice',
            transferId,
            fromId: deviceId,
            toId,
            candidate: e.candidate.toJSON(),
          });
        }
      };

      const checkFailed = () => {
        if (
          (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') &&
          !opened
        ) {
          triggerFallback();
        }
      };
      pc.onconnectionstatechange = checkFailed;
      pc.oniceconnectionstatechange = checkFailed;

      try {
        const dc = pc.createDataChannel('files', { ordered: true });
        dc.binaryType = 'arraybuffer';
        dcMapRef.current.set(transferId, dc);

        dc.onopen = () => {
          if (
            fallbackTriggered ||
            cancelledTransfersRef.current.has(transferId) ||
            activeTransportRef.current.get(transferId) !== 'rtc'
          ) {
            return;
          }
          opened = true;
          if (fallbackTimer !== null) {
            window.clearTimeout(fallbackTimer);
            fallbackTimer = null;
          }
          void streamFilesOverChannel(transferId, dc, files, pc);
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        sendToTarget(toId, {
          type: 'rtc-offer',
          transferId,
          fromId: deviceId,
          toId,
          sdp: offer,
        });
      } catch {
        triggerFallback();
      }
    },
    [
      cleanupPeerConnection,
      deviceId,
      sendToTarget,
      streamFilesOverChannel,
      streamFilesViaBroadcast,
      streamFilesViaMqttRelay,
    ]
  );

  const startPairingWithCode = useCallback(
    (rawCode: string) => {
      const clean = sanitizeShortCode(rawCode);
      if (clean.length < 4) {
        setConnectFeedback({
          type: 'error',
          text: 'Введите 4-значный код второго устройства',
        });
        return;
      }
      if (clean === shortCodeRef.current) {
        setConnectFeedback({
          type: 'error',
          text: 'Нельзя подключиться к этому же устройству',
        });
        return;
      }

      clearPendingPairing();

      // If already discovered in list, select immediately while also establishing direct link
      const existingPeer = peersRef.current.find((p) => p.shortCode === clean);
      if (existingPeer) {
        setSelectedPeerId(existingPeer.id);
        setConnectFeedback({
          type: 'success',
          text: `Устройство «${existingPeer.name}» выбрано`,
        });
        directClientRef.current?.connectToCode(clean);
        return;
      }

      setConnectFeedback({
        type: 'info',
        text: `Поиск устройства ${clean}...`,
      });

      const sendKnock = () => {
        if (unmountedRef.current) return;
        signalingRef.current?.ensureConnected();
        signalingRef.current?.knockCode(clean, directClientRef.current?.getPeerJsId());
        directClientRef.current?.connectToCode(clean);
      };

      sendKnock();

      const retryDelays = [700, 1600, 2800, 4500, 6500, 9000];
      const retryIds = retryDelays.map((ms) => window.setTimeout(sendKnock, ms));

      const timeoutId = window.setTimeout(() => {
        pendingPairingRef.current = null;
        if (!unmountedRef.current) {
          setConnectFeedback({
            type: 'error',
            text: `Устройство с кодом ${clean} не найдено. Проверьте код и убедитесь, что вкладка открыта на втором устройстве.`,
          });
        }
      }, 12000);

      pendingPairingRef.current = {
        targetCode: clean,
        timeoutId,
        retryIds,
      };
    },
    [clearPendingPairing]
  );

  const registerIncomingRequest = useCallback(
    (req: PendingIncomingRequest) => {
      if (req.fromShortCode) {
        peerShortCodeMapRef.current.set(req.fromId, req.fromShortCode);
      }

      // Immediately acknowledge receipt (ring) across all available channels
      sendToTarget(req.fromId, {
        type: 'transfer-ring',
        transferId: req.transferId,
        fromId: deviceId,
        toId: req.fromId,
      });
      if (directClientRef.current?.hasDirectConnection(req.fromId)) {
        directClientRef.current.sendMessage(req.fromId, {
          kind: 'direct-transfer-ring',
          transferId: req.transferId,
        });
      }

      if (seenTransferIdsRef.current.has(req.transferId)) {
        // Already shown; update hasDirect flag if direct became available while waiting
        if (req.hasDirect) {
          setIncomingRequest((curr) =>
            curr && curr.transferId === req.transferId
              ? { ...curr, hasDirect: true, fromShortCode: curr.fromShortCode || req.fromShortCode }
              : curr
          );
        }
        return;
      }

      seenTransferIdsRef.current.add(req.transferId);
      setIncomingRequest(req);
    },
    [deviceId, sendToTarget]
  );

  const startSignalingAccept = useCallback(
    (req: PendingIncomingRequest) => {
      if (
        cancelledTransfersRef.current.has(req.transferId) ||
        completedTransfersRef.current.has(req.transferId)
      ) {
        return;
      }

      if (!pcMapRef.current.has(req.transferId)) {
        try {
          const pc = new RTCPeerConnection(RTC_CONFIG);
          pcMapRef.current.set(req.transferId, pc);

          pc.onicecandidate = (e) => {
            if (e.candidate) {
              sendToTarget(req.fromId, {
                type: 'rtc-ice',
                transferId: req.transferId,
                fromId: deviceId,
                toId: req.fromId,
                candidate: e.candidate.toJSON(),
              });
            }
          };

          pc.ondatachannel = (ev) => {
            dcMapRef.current.set(req.transferId, ev.channel);
            setupReceiverDataChannel(req.transferId, ev.channel, pc, req.totalSize);
          };
        } catch {
          // WebRTC unavailable — relay/BroadcastChannel will still deliver
        }
      }

      const sendAccept = () => {
        if (
          unmountedRef.current ||
          cancelledTransfersRef.current.has(req.transferId) ||
          completedTransfersRef.current.has(req.transferId) ||
          activeTransportRef.current.has(req.transferId)
        ) {
          return;
        }
        sendToTarget(req.fromId, {
          type: 'transfer-accept',
          transferId: req.transferId,
          fromId: deviceId,
          toId: req.fromId,
        });
      };

      clearAcceptRetries(req.transferId);
      sendAccept();
      const timers = [900, 2000].map((ms) => window.setTimeout(sendAccept, ms));
      acceptRetryTimersRef.current.set(req.transferId, timers);
    },
    [clearAcceptRetries, deviceId, sendToTarget, setupReceiverDataChannel]
  );

  // Track mount/unmount & clean up all pending transfer timers/connections
  useEffect(() => {
    unmountedRef.current = false;
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        lastVisibleAtRef.current = Date.now();
      }
    };
    document.addEventListener('visibilitychange', onVis);

    return () => {
      unmountedRef.current = true;
      document.removeEventListener('visibilitychange', onVis);
      requestRetryTimersRef.current.forEach((arr) => arr.forEach((id) => window.clearTimeout(id)));
      requestRetryTimersRef.current.clear();
      acceptRetryTimersRef.current.forEach((arr) => arr.forEach((id) => window.clearTimeout(id)));
      acceptRetryTimersRef.current.clear();
      directAcceptFallbackRef.current.forEach((id) => window.clearTimeout(id));
      directAcceptFallbackRef.current.clear();
      relayReceiversRef.current.forEach((entry) => {
        if (entry.ackTimer !== null) window.clearTimeout(entry.ackTimer);
      });
      relayReceiversRef.current.clear();
      relaySenderStateRef.current.forEach((st) => notifyRelayWaiters(st));
      relaySenderStateRef.current.clear();
      Array.from(pcMapRef.current.keys()).forEach((id) => cleanupPeerConnection(id));
    };
  }, [cleanupPeerConnection]);

  // Initialize PeerJS 1-step direct connection client
  useEffect(() => {
    const direct = new PeerDirectClient({
      shortCode: shortCodeRef.current,
      deviceId,
      deviceName: deviceNameRef.current,
      platform,
      onReady: () => {
        if (!unmountedRef.current) setPeerDirectReady(true);
      },
      onStatusChange: (ready) => {
        if (!unmountedRef.current) setPeerDirectReady(ready);
      },
      onPeerConnected: (peer) => {
        if (unmountedRef.current) return;
        if (peer.shortCode) {
          peerShortCodeMapRef.current.set(peer.id, peer.shortCode);
        }
        if (
          pendingPairingRef.current &&
          peer.shortCode === pendingPairingRef.current.targetCode
        ) {
          clearPendingPairing();
        }
        setDirectPeers((prev) =>
          mergePeerList(prev, {
            id: peer.id,
            name: peer.name,
            platform: peer.platform,
            shortCode: peer.shortCode,
            source: 'network',
          })
        );
        setSelectedPeerId((curr) => curr || peer.id);
        setConnectFeedback({
          type: 'success',
          text: `Устройство «${peer.name}» подключено`,
        });
      },
      onPeerDisconnected: (remoteId) => {
        if (!unmountedRef.current) {
          setDirectPeers((prev) => prev.filter((p) => p.id !== remoteId));
        }
      },
      onConnectIssue: () => {
        // Unified timeout inside pendingPairingRef reports an error only if MQTT also failed
      },
      onMessage: (fromDeviceId, msg: DirectChannelMessage) => {
        if (unmountedRef.current) return;

        if (msg.kind === 'direct-transfer-request') {
          registerIncomingRequest({
            transferId: msg.transferId,
            fromId: fromDeviceId,
            fromName: msg.fromName,
            fromShortCode: msg.fromShortCode || peerShortCodeMapRef.current.get(fromDeviceId),
            files: msg.files,
            totalSize: msg.totalSize,
            hasDirect: true,
          });
          return;
        }

        if (msg.kind === 'direct-transfer-ring') {
          clearRequestRetries(msg.transferId);
          return;
        }

        if (msg.kind === 'direct-transfer-decline') {
          clearRequestRetries(msg.transferId);
          cancelledTransfersRef.current.add(msg.transferId);
          updateTransfer(msg.transferId, (t) => ({ ...t, status: 'declined' }));
          pendingSendFilesRef.current.delete(msg.transferId);
          return;
        }

        if (msg.kind === 'direct-transfer-cancel') {
          clearAcceptRetries(msg.transferId);
          clearDirectFallback(msg.transferId);
          clearRelayReceiver(msg.transferId);
          cancelledTransfersRef.current.add(msg.transferId);
          const st = relaySenderStateRef.current.get(msg.transferId);
          if (st) notifyRelayWaiters(st);
          setIncomingRequest((curr) =>
            curr?.transferId === msg.transferId ? null : curr
          );
          updateTransfer(msg.transferId, (t) =>
            t.status === 'completed' ? t : { ...t, status: 'cancelled' }
          );
          assemblersRef.current.delete(msg.transferId);
          cleanupPeerConnection(msg.transferId);
          return;
        }

        if (msg.kind === 'direct-transfer-accept') {
          clearRequestRetries(msg.transferId);
          if (activeTransportRef.current.has(msg.transferId)) return;
          const files = pendingSendFilesRef.current.get(msg.transferId);
          if (files) {
            void streamFilesViaDirectClient(msg.transferId, fromDeviceId, files);
          }
          return;
        }

        if (msg.kind === 'direct-control-frame') {
          if (
            cancelledTransfersRef.current.has(msg.transferId) ||
            completedTransfersRef.current.has(msg.transferId)
          ) {
            return;
          }
          const cur = activeTransportRef.current.get(msg.transferId);
          if (cur && cur !== 'direct') return;
          activeTransportRef.current.set(msg.transferId, 'direct');
          clearDirectFallback(msg.transferId);
          clearAcceptRetries(msg.transferId);
          cleanupPeerConnection(msg.transferId, true);

          let assembler = assemblersRef.current.get(msg.transferId);
          if (!assembler) {
            assembler = new IncomingFileAssembler(0);
            assemblersRef.current.set(msg.transferId, assembler);
          }
          try {
            const frame = JSON.parse(msg.frame) as ControlFrame;
            const allDone = assembler.handleControlFrame(frame);
            if (allDone) {
              completedTransfersRef.current.add(msg.transferId);
              const results: ReceivedFileResult[] = assembler.completedFiles.map((f) => ({
                name: f.name,
                size: f.size,
                type: f.type,
                url: URL.createObjectURL(new Blob(f.parts as BlobPart[], { type: f.type })),
              }));
              updateTransfer(msg.transferId, (t) => ({
                ...t,
                status: 'completed',
                bytesTransferred: t.totalSize,
                routeLabel: 'Прямой канал',
                receivedFiles: results,
              }));
              assemblersRef.current.delete(msg.transferId);
            }
          } catch {
            // Ignore
          }
        }
      },
      onBinary: (_fromDeviceId, transferId, data) => {
        if (activeTransportRef.current.get(transferId) !== 'direct') return;
        const assembler = assemblersRef.current.get(transferId);
        if (assembler) {
          const bytes = assembler.pushBinaryChunk(data);
          updateTransfer(transferId, (t) => ({
            ...t,
            status: 'transferring',
            routeLabel: 'Прямой канал',
            bytesTransferred: bytes,
          }));
        }
      },
    });

    directClientRef.current = direct;

    const handleWake = () => {
      if (document.visibilityState !== 'hidden') {
        direct.ensureConnected();
      }
    };
    document.addEventListener('visibilitychange', handleWake);
    window.addEventListener('online', handleWake);

    return () => {
      clearPendingPairing();
      document.removeEventListener('visibilitychange', handleWake);
      window.removeEventListener('online', handleWake);
      direct.destroy();
      directClientRef.current = null;
    };
  }, [
    cleanupPeerConnection,
    clearAcceptRetries,
    clearDirectFallback,
    clearPendingPairing,
    clearRelayReceiver,
    clearRequestRetries,
    deviceId,
    platform,
    registerIncomingRequest,
    streamFilesViaDirectClient,
    updateTransfer,
  ]);

  // Generate QR SVG for 1-step direct connection
  const connectUrl = useMemo(
    () => buildConnectUrl(window.location.href, shortCode),
    [shortCode]
  );

  useEffect(() => {
    if (!showQrBox) return;
    QRCode.toString(connectUrl, {
      type: 'svg',
      margin: 2,
      color: { dark: '#090A0F', light: '#FFFFFF' },
    })
      .then((svg) => {
        if (!unmountedRef.current) setConnectQrSvg(svg);
      })
      .catch(() => {});
  }, [connectUrl, showQrBox]);

  // Initialize discovery signaling client immediately on mount
  useEffect(() => {
    const initialChannel =
      sessionStorage.getItem('chuits_lan_channel') || DEFAULT_LAN_CHANNEL;

    const client = new P2PSignalingClient({
      roomCode: initialChannel,
      deviceId,
      deviceName: deviceNameRef.current,
      platform,
      shortCode: shortCodeRef.current,
      onStatusChange: (status) => {
        if (!unmountedRef.current) setBrokerStatus(status);
      },
      onCodeReady: () => {
        // Immediately knock as soon as a new MQTT cluster confirms SUBACK on our code topic
        const pending = pendingPairingRef.current;
        if (pending && !unmountedRef.current) {
          client.knockCode(pending.targetCode, directClientRef.current?.getPeerJsId());
        }
      },
      onSignal: async (msg, source, clusterId) => {
        if (unmountedRef.current) return;

        if (msg.type === 'presence') {
          if (msg.shortCode) {
            peerShortCodeMapRef.current.set(msg.fromId, msg.shortCode);
          }
          setRoomPeers((prev) =>
            mergePeerList(prev, {
              id: msg.fromId,
              name: msg.name,
              platform: msg.platform,
              shortCode: msg.shortCode,
              source,
            })
          );
          if (
            pendingPairingRef.current &&
            msg.shortCode === pendingPairingRef.current.targetCode
          ) {
            clearPendingPairing();
            setSelectedPeerId(msg.fromId);
            setConnectFeedback({
              type: 'success',
              text: `Устройство «${msg.name}» подключено`,
            });
          }
          return;
        }

        if (msg.type === 'code-knock') {
          if (msg.targetCode !== shortCodeRef.current) return;
          if (msg.shortCode) {
            peerShortCodeMapRef.current.set(msg.fromId, msg.shortCode);
          }
          setCodePeers((prev) =>
            mergePeerList(prev, {
              id: msg.fromId,
              name: msg.name,
              platform: msg.platform,
              shortCode: msg.shortCode,
              source,
            })
          );
          client.sendToPeer(msg.shortCode, {
            type: 'code-ack',
            fromId: deviceId,
            toId: msg.fromId,
            name: deviceNameRef.current.trim() || platform,
            platform,
            shortCode: shortCodeRef.current,
            peerJsId: directClientRef.current?.getPeerJsId(),
          });
          return;
        }

        if (msg.type === 'code-ack') {
          if (msg.toId !== deviceId) return;
          if (msg.shortCode) {
            peerShortCodeMapRef.current.set(msg.fromId, msg.shortCode);
          }
          if (
            pendingPairingRef.current &&
            msg.shortCode === pendingPairingRef.current.targetCode
          ) {
            clearPendingPairing();
          }
          setCodePeers((prev) =>
            mergePeerList(prev, {
              id: msg.fromId,
              name: msg.name,
              platform: msg.platform,
              shortCode: msg.shortCode,
              source,
            })
          );
          setSelectedPeerId(msg.fromId);
          setConnectFeedback({
            type: 'success',
            text: `Устройство «${msg.name}» подключено`,
          });
          if (
            msg.peerJsId &&
            !directClientRef.current?.hasDirectConnection(msg.fromId)
          ) {
            directClientRef.current?.connectToPeerId(msg.peerJsId);
          }
          return;
        }

        if (msg.type === 'leave') {
          setRoomPeers((prev) => prev.filter((p) => p.id !== msg.fromId));
          setCodePeers((prev) => prev.filter((p) => p.id !== msg.fromId));
          return;
        }

        if ('toId' in msg && msg.toId !== deviceId) return;

        if (msg.type === 'transfer-request') {
          registerIncomingRequest({
            transferId: msg.transferId,
            fromId: msg.fromId,
            fromName: msg.fromName,
            fromShortCode: msg.fromShortCode,
            files: msg.files,
            totalSize: msg.totalSize,
            hasDirect: Boolean(directClientRef.current?.hasDirectConnection(msg.fromId)),
          });
          return;
        }

        if (msg.type === 'transfer-ring') {
          clearRequestRetries(msg.transferId);
          return;
        }

        if (msg.type === 'transfer-decline') {
          clearRequestRetries(msg.transferId);
          cancelledTransfersRef.current.add(msg.transferId);
          updateTransfer(msg.transferId, (t) => ({
            ...t,
            status: 'declined',
          }));
          pendingSendFilesRef.current.delete(msg.transferId);
          return;
        }

        if (msg.type === 'transfer-cancel') {
          clearRequestRetries(msg.transferId);
          clearAcceptRetries(msg.transferId);
          clearDirectFallback(msg.transferId);
          clearRelayReceiver(msg.transferId);
          cancelledTransfersRef.current.add(msg.transferId);
          const st = relaySenderStateRef.current.get(msg.transferId);
          if (st) notifyRelayWaiters(st);
          setIncomingRequest((curr) =>
            curr?.transferId === msg.transferId ? null : curr
          );
          updateTransfer(msg.transferId, (t) =>
            t.status === 'completed' ? t : { ...t, status: 'cancelled' }
          );
          cleanupPeerConnection(msg.transferId);
          pendingSendFilesRef.current.delete(msg.transferId);
          return;
        }

        if (msg.type === 'transfer-accept') {
          clearRequestRetries(msg.transferId);
          if (
            cancelledTransfersRef.current.has(msg.transferId) ||
            completedTransfersRef.current.has(msg.transferId)
          ) {
            return;
          }
          const cur = activeTransportRef.current.get(msg.transferId);
          if (cur && !(cur === 'direct' && !directClientRef.current?.hasDirectConnection(msg.fromId))) {
            return;
          }
          updateTransfer(msg.transferId, (t) =>
            t.status === 'awaiting-confirmation' ? { ...t, status: 'connecting' } : t
          );
          await startSenderWebRTC(msg.transferId, msg.fromId);
          return;
        }

        if (msg.type === 'rtc-offer') {
          if (activeTransportRef.current.get(msg.transferId) === 'relay') return;
          clearAcceptRetries(msg.transferId);
          clearDirectFallback(msg.transferId);
          const pc = pcMapRef.current.get(msg.transferId);
          if (!pc || pc.signalingState !== 'stable') return;
          try {
            await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
            const buffered = iceBufferRef.current.get(msg.transferId) || [];
            for (const cand of buffered) {
              await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
            }
            iceBufferRef.current.delete(msg.transferId);

            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            sendToTarget(msg.fromId, {
              type: 'rtc-answer',
              transferId: msg.transferId,
              fromId: deviceId,
              toId: msg.fromId,
              sdp: answer,
            });
          } catch {
            // Sender will fall back to relay automatically
          }
          return;
        }

        if (msg.type === 'rtc-answer') {
          const pc = pcMapRef.current.get(msg.transferId);
          if (!pc || pc.signalingState !== 'have-local-offer') return;
          try {
            await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
            const buffered = iceBufferRef.current.get(msg.transferId) || [];
            for (const cand of buffered) {
              await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
            }
            iceBufferRef.current.delete(msg.transferId);
          } catch {
            // Sender fallback timer handles recovery
          }
          return;
        }

        if (msg.type === 'rtc-ice') {
          const pc = pcMapRef.current.get(msg.transferId);
          if (pc && pc.remoteDescription) {
            await pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
          } else if (pc) {
            const existing = iceBufferRef.current.get(msg.transferId) || [];
            existing.push(msg.candidate);
            iceBufferRef.current.set(msg.transferId, existing);
          }
          return;
        }

        if (msg.type === 'bc-frame') {
          if (
            cancelledTransfersRef.current.has(msg.transferId) ||
            completedTransfersRef.current.has(msg.transferId)
          ) {
            return;
          }
          activeTransportRef.current.set(msg.transferId, 'bc');
          clearAcceptRetries(msg.transferId);
          clearDirectFallback(msg.transferId);
          cleanupPeerConnection(msg.transferId, true);

          const routeLabel = 'Локальный канал (браузер)';
          let assembler = assemblersRef.current.get(msg.transferId);
          if (!assembler) {
            assembler = new IncomingFileAssembler(0);
            assemblersRef.current.set(msg.transferId, assembler);
          }
          updateTransfer(msg.transferId, (t) =>
            t.status === 'connecting'
              ? { ...t, status: 'transferring', routeLabel }
              : t
          );
          try {
            const frame = JSON.parse(msg.frame) as ControlFrame;
            const allDone = assembler.handleControlFrame(frame);
            if (allDone) {
              completedTransfersRef.current.add(msg.transferId);
              const results: ReceivedFileResult[] = assembler.completedFiles.map((f) => ({
                name: f.name,
                size: f.size,
                type: f.type,
                url: URL.createObjectURL(new Blob(f.parts as BlobPart[], { type: f.type })),
              }));
              updateTransfer(msg.transferId, (t) => ({
                ...t,
                status: 'completed',
                bytesTransferred: t.totalSize,
                routeLabel,
                receivedFiles: results,
              }));
              assemblersRef.current.delete(msg.transferId);
            }
          } catch {
            // Ignore
          }
          return;
        }

        if (msg.type === 'bc-chunk') {
          if (activeTransportRef.current.get(msg.transferId) !== 'bc') return;
          const assembler = assemblersRef.current.get(msg.transferId);
          if (assembler) {
            const bytes = assembler.pushBinaryChunk(msg.data);
            updateTransfer(msg.transferId, (t) => ({
              ...t,
              status: 'transferring',
              bytesTransferred: bytes,
            }));
          }
          return;
        }

        if (msg.type === 'ws-start') {
          if (msg.fromShortCode) {
            peerShortCodeMapRef.current.set(msg.fromId, msg.fromShortCode);
          }
          if (cancelledTransfersRef.current.has(msg.transferId)) return;
          if (completedRelayIdsRef.current.has(msg.transferId)) {
            sendRelayAck(msg.transferId, msg.fromId, msg.totalChunks, [], true, clusterId);
            return;
          }
          if (completedTransfersRef.current.has(msg.transferId)) return;

          // Switch cleanly to relay and close any unused RTCPeerConnection
          activeTransportRef.current.set(msg.transferId, 'relay');
          clearAcceptRetries(msg.transferId);
          clearDirectFallback(msg.transferId);
          cleanupPeerConnection(msg.transferId);

          let entry = relayReceiversRef.current.get(msg.transferId);
          if (!entry) {
            entry = {
              receiver: new IndexedChunkReceiver(msg.totalChunks, msg.files),
              newSinceAck: 0,
              startTs: Date.now(),
              highestSeq: 0,
              ackTimer: null,
              fromId: msg.fromId,
              lastClusterId: clusterId,
            };
            relayReceiversRef.current.set(msg.transferId, entry);
            updateTransfer(msg.transferId, (t) => ({
              ...t,
              status: 'transferring',
              routeLabel: 'Релейный канал',
              bytesTransferred: 0,
            }));
          } else if (clusterId) {
            entry.lastClusterId = clusterId;
          }

          if (entry.receiver.isComplete()) {
            finalizeRelayReceive(msg.transferId, entry);
          } else {
            sendRelayAck(
              msg.transferId,
              msg.fromId,
              entry.receiver.receivedCount,
              entry.receiver.getMissing(entry.highestSeq).slice(0, 64),
              false,
              entry.lastClusterId
            );
          }
          return;
        }

        if (msg.type === 'ws-chunk') {
          if (cancelledTransfersRef.current.has(msg.transferId)) return;
          const entry = relayReceiversRef.current.get(msg.transferId);
          if (!entry) {
            if (completedRelayIdsRef.current.has(msg.transferId)) {
              sendRelayAck(msg.transferId, msg.fromId, msg.seq + 1, [], true, clusterId);
            }
            return;
          }
          if (clusterId) entry.lastClusterId = clusterId;

          let rawBuf: ArrayBuffer;
          try {
            rawBuf = base64ToArrayBuffer(msg.dataB64);
          } catch {
            return;
          }

          const added = entry.receiver.addChunk(msg.seq, new Uint8Array(rawBuf));
          if (msg.seq + 1 > entry.highestSeq) {
            entry.highestSeq = msg.seq + 1;
          }

          if (entry.receiver.isComplete()) {
            finalizeRelayReceive(msg.transferId, entry);
            return;
          }

          if (added) {
            entry.newSinceAck++;
            const received = Math.min(entry.receiver.expectedTotalBytes, entry.receiver.bytesReceived);
            const dt = Math.max(0.05, (Date.now() - entry.startTs) / 1000);
            updateTransfer(msg.transferId, (t) =>
              t.status === 'transferring' || t.status === 'connecting'
                ? {
                    ...t,
                    status: 'transferring',
                    routeLabel: 'Релейный канал',
                    bytesTransferred: received,
                    speedBps: received / dt,
                  }
                : t
            );

            if (entry.newSinceAck >= 4) {
              entry.newSinceAck = 0;
              if (entry.ackTimer !== null) {
                window.clearTimeout(entry.ackTimer);
                entry.ackTimer = null;
              }
              sendRelayAck(
                msg.transferId,
                entry.fromId,
                entry.receiver.receivedCount,
                entry.receiver.getMissing(entry.highestSeq).slice(0, 64),
                false,
                entry.lastClusterId
              );
            } else if (entry.ackTimer === null) {
              entry.ackTimer = window.setTimeout(() => {
                entry.ackTimer = null;
                if (relayReceiversRef.current.get(msg.transferId) !== entry) return;
                entry.newSinceAck = 0;
                sendRelayAck(
                  msg.transferId,
                  entry.fromId,
                  entry.receiver.receivedCount,
                  entry.receiver.getMissing(entry.highestSeq).slice(0, 64),
                  false,
                  entry.lastClusterId
                );
              }, 450);
            }
          } else if (entry.ackTimer === null) {
            // Duplicate chunk indicates sender likely missed our previous ACK
            entry.ackTimer = window.setTimeout(() => {
              entry.ackTimer = null;
              if (relayReceiversRef.current.get(msg.transferId) !== entry) return;
              sendRelayAck(
                msg.transferId,
                entry.fromId,
                entry.receiver.receivedCount,
                entry.receiver.getMissing(entry.highestSeq).slice(0, 64),
                false,
                entry.lastClusterId
              );
            }, 250);
          }
          return;
        }

        if (msg.type === 'ws-end') {
          if (cancelledTransfersRef.current.has(msg.transferId)) return;
          if (completedRelayIdsRef.current.has(msg.transferId)) {
            sendRelayAck(msg.transferId, msg.fromId, msg.totalChunks, [], true, clusterId);
            return;
          }
          const entry = relayReceiversRef.current.get(msg.transferId);
          if (!entry) return;
          if (clusterId) entry.lastClusterId = clusterId;
          if (entry.receiver.isComplete()) {
            finalizeRelayReceive(msg.transferId, entry);
          } else {
            if (entry.ackTimer !== null) {
              window.clearTimeout(entry.ackTimer);
              entry.ackTimer = null;
            }
            entry.newSinceAck = 0;
            sendRelayAck(
              msg.transferId,
              entry.fromId,
              entry.receiver.receivedCount,
              entry.receiver.getMissing(msg.totalChunks).slice(0, 64),
              false,
              entry.lastClusterId
            );
          }
          return;
        }

        if (msg.type === 'ws-ack') {
          const state = relaySenderStateRef.current.get(msg.transferId);
          if (!state) return;
          if (msg.receivedCount >= state.receivedCount) {
            state.receivedCount = msg.receivedCount;
            state.missing = Array.isArray(msg.missing) ? msg.missing : [];
          }
          if (msg.done) {
            state.ackedDone = true;
            state.missing = [];
          }
          if (msg.clusterId) {
            state.clusterId = msg.clusterId;
          } else if (clusterId && !state.clusterId) {
            state.clusterId = clusterId;
          }
          state.ackSeq++;
          notifyRelayWaiters(state);
        }
      },
    });

    signalingRef.current = client;

    // Resolve LAN IP channel in background without blocking initial connection
    detectLanChannel().then((ch) => {
      if (!unmountedRef.current && ch !== initialChannel) {
        client.setLanRoom(ch);
      }
    });

    const pruneTimer = window.setInterval(() => {
      // Skip pruning while hidden or shortly after returning (e.g. mobile OS file picker)
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - lastVisibleAtRef.current < 6000) return;
      const cutoff = Date.now() - 20000;
      const pinnedId = selectedPeerIdRef.current;
      setRoomPeers((prev) => prev.filter((p) => p.lastSeen >= cutoff || p.id === pinnedId));
    }, 3000);

    const handleUnload = () => client.destroy();
    window.addEventListener('beforeunload', handleUnload);
    window.addEventListener('pagehide', handleUnload);

    return () => {
      window.removeEventListener('beforeunload', handleUnload);
      window.removeEventListener('pagehide', handleUnload);
      window.clearInterval(pruneTimer);
      client.destroy();
      signalingRef.current = null;
    };
  }, [
    cleanupPeerConnection,
    clearAcceptRetries,
    clearDirectFallback,
    clearPendingPairing,
    clearRelayReceiver,
    clearRequestRetries,
    deviceId,
    finalizeRelayReceive,
    platform,
    registerIncomingRequest,
    sendRelayAck,
    sendToTarget,
    startSenderWebRTC,
    updateTransfer,
  ]);

  // Trigger 1-step auto-connect from QR / ?connect= link once either engine is ready (or offline local)
  useEffect(() => {
    if (!initialConnectTarget || autoConnectDoneRef.current) return;
    if (!peerDirectReady && brokerStatus === 'connecting') return;
    autoConnectDoneRef.current = true;
    startPairingWithCode(initialConnectTarget);
  }, [brokerStatus, initialConnectTarget, peerDirectReady, startPairingWithCode]);

  // Keep device name synced
  useEffect(() => {
    const cleanName = deviceName.trim() || `${platform} · Устройство`;
    localStorage.setItem('nexus_p2p_device_name', deviceName);
    signalingRef.current?.updateDeviceName(cleanName);
    directClientRef.current?.updateName(cleanName);
  }, [deviceName, platform]);

  const handleConnectByCode = (e: React.FormEvent) => {
    e.preventDefault();
    startPairingWithCode(connectCodeInput);
  };

  const handleCopyConnectLink = async () => {
    try {
      await navigator.clipboard.writeText(connectUrl);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2000);
    } catch {
      // Ignore
    }
  };

  const handleFilesAdded = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const added = Array.from(fileList);
    setSelectedFiles((prev) => [...prev, ...added]);
  };

  const handleSendTransferRequest = () => {
    if (!selectedPeerId || selectedFiles.length === 0) return;
    const targetPeer = peers.find((p) => p.id === selectedPeerId);
    if (!targetPeer) return;

    const transferId = `tr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const descriptors: FileDescriptor[] = selectedFiles.map((f) => ({
      name: f.name,
      size: f.size,
      type: f.type || 'application/octet-stream',
    }));
    const totalSize = descriptors.reduce((sum, f) => sum + f.size, 0);
    const senderName = deviceName.trim() || platform;

    if (targetPeer.shortCode) {
      peerShortCodeMapRef.current.set(targetPeer.id, targetPeer.shortCode);
    }
    pendingSendFilesRef.current.set(transferId, selectedFiles);
    transferPeerSourceRef.current.set(transferId, targetPeer.source);
    transferTargetRef.current.set(transferId, {
      id: targetPeer.id,
      shortCode: targetPeer.shortCode,
    });

    setTransfers((prev) => [
      {
        id: transferId,
        direction: 'send',
        peerName: targetPeer.name,
        files: descriptors,
        totalSize,
        bytesTransferred: 0,
        speedBps: 0,
        status: 'awaiting-confirmation',
      },
      ...prev,
    ]);

    const dispatchRequest = () => {
      if (
        unmountedRef.current ||
        cancelledTransfersRef.current.has(transferId) ||
        completedTransfersRef.current.has(transferId) ||
        activeTransportRef.current.has(transferId)
      ) {
        return;
      }
      // Send across BOTH direct channel (if usable) and signaling so a stale
      // half-open DataChannel can never stall the request silently.
      if (directClientRef.current?.hasDirectConnection(targetPeer.id)) {
        directClientRef.current.sendMessage(targetPeer.id, {
          kind: 'direct-transfer-request',
          transferId,
          fromId: deviceId,
          fromName: senderName,
          fromShortCode: shortCodeRef.current,
          files: descriptors,
          totalSize,
        });
      }
      sendToTarget(targetPeer.id, {
        type: 'transfer-request',
        transferId,
        fromId: deviceId,
        fromName: senderName,
        fromShortCode: shortCodeRef.current,
        toId: targetPeer.id,
        files: descriptors,
        totalSize,
      });
    };

    dispatchRequest();
    const retryTimers = [1000, 2400, 4200].map((ms) => window.setTimeout(dispatchRequest, ms));
    requestRetryTimersRef.current.set(transferId, retryTimers);

    setSelectedFiles([]);
  };

  const handleCancelTransfer = (transferId: string) => {
    cancelledTransfersRef.current.add(transferId);
    clearRequestRetries(transferId);
    clearAcceptRetries(transferId);
    clearDirectFallback(transferId);
    clearRelayReceiver(transferId);
    cleanupPeerConnection(transferId);
    pendingSendFilesRef.current.delete(transferId);
    const st = relaySenderStateRef.current.get(transferId);
    if (st) notifyRelayWaiters(st);

    const target = transferTargetRef.current.get(transferId);
    if (target) {
      if (directClientRef.current?.hasDirectConnection(target.id)) {
        directClientRef.current.sendMessage(target.id, {
          kind: 'direct-transfer-cancel',
          transferId,
        });
      }
      sendToTarget(target.id, {
        type: 'transfer-cancel',
        transferId,
        fromId: deviceId,
        toId: target.id,
      });
    }

    updateTransfer(transferId, (prev) =>
      prev.status === 'completed' ? prev : { ...prev, status: 'cancelled' }
    );
  };

  const handleAcceptIncoming = () => {
    if (!incomingRequest) return;
    const req = incomingRequest;
    setIncomingRequest(null);

    if (req.fromShortCode) {
      peerShortCodeMapRef.current.set(req.fromId, req.fromShortCode);
    }
    transferTargetRef.current.set(req.transferId, {
      id: req.fromId,
      shortCode: req.fromShortCode,
    });

    setTransfers((prev) => [
      {
        id: req.transferId,
        direction: 'receive',
        peerName: req.fromName,
        files: req.files,
        totalSize: req.totalSize,
        bytesTransferred: 0,
        speedBps: 0,
        status: 'connecting',
      },
      ...prev,
    ]);

    const canUseDirect =
      req.hasDirect && Boolean(directClientRef.current?.hasDirectConnection(req.fromId));

    if (canUseDirect) {
      assemblersRef.current.set(req.transferId, new IncomingFileAssembler(req.totalSize));
      const sent = directClientRef.current!.sendMessage(req.fromId, {
        kind: 'direct-transfer-accept',
        transferId: req.transferId,
      });
      if (sent) {
        // Fall back to signaling (WebRTC / MQTT relay) if the direct link stalls
        const timer = window.setTimeout(() => {
          directAcceptFallbackRef.current.delete(req.transferId);
          if (
            unmountedRef.current ||
            cancelledTransfersRef.current.has(req.transferId) ||
            completedTransfersRef.current.has(req.transferId) ||
            activeTransportRef.current.has(req.transferId)
          ) {
            return;
          }
          startSignalingAccept(req);
        }, 2200);
        directAcceptFallbackRef.current.set(req.transferId, timer);
        return;
      }
    }

    startSignalingAccept(req);
  };

  const handleDeclineIncoming = () => {
    if (!incomingRequest) return;
    const req = incomingRequest;
    setIncomingRequest(null);
    cancelledTransfersRef.current.add(req.transferId);

    if (directClientRef.current?.hasDirectConnection(req.fromId)) {
      directClientRef.current.sendMessage(req.fromId, {
        kind: 'direct-transfer-decline',
        transferId: req.transferId,
      });
    }
    sendToTarget(req.fromId, {
      type: 'transfer-decline',
      transferId: req.transferId,
      fromId: deviceId,
      toId: req.fromId,
    });
  };

  const networkConnected = brokerStatus === 'connected' || peerDirectReady;
  const totalSelectedBytes = selectedFiles.reduce((sum, f) => sum + f.size, 0);

  return (
    <section aria-labelledby="p2p-heading" className="space-y-6">
      <div className="flex flex-col gap-3 border-b border-white/[0.08] pb-5 sm:flex-row sm:items-center sm:justify-between">
        <h1
          id="p2p-heading"
          className="text-2xl font-semibold text-[#F8FAFC] sm:text-3xl"
          style={{ textWrap: 'balance' }}
        >
          Передача файлов
        </h1>

        <div className="flex items-center gap-2 text-xs text-[#94A3B8]">
          <Wifi
            className={`h-4 w-4 ${
              networkConnected
                ? 'text-emerald-400'
                : brokerStatus === 'connecting'
                ? 'text-amber-400'
                : 'text-[#64748B]'
            }`}
            aria-hidden="true"
          />
          <span>
            {networkConnected
              ? 'Подключено к сети'
              : brokerStatus === 'connecting'
              ? 'Подключение к сети...'
              : 'Локальный режим (вкладки)'}
          </span>
        </div>
      </div>

      {/* Incoming Transfer Confirmation Alert */}
      {incomingRequest && (
        <div
          role="alertdialog"
          aria-labelledby="incoming-title"
          aria-describedby="incoming-desc"
          className="rounded-xl border border-[#4F7DF3]/50 bg-[#161B28] p-5"
        >
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <p id="incoming-title" className="text-base font-semibold text-[#F8FAFC]">
                Входящий запрос передачи от «{incomingRequest.fromName}»
              </p>
              <p id="incoming-desc" className="text-sm text-[#CBD5E1] tabular-nums">
                Файлов: {incomingRequest.files.length} · Общий размер:{' '}
                {formatBytes(incomingRequest.totalSize)}
              </p>
              <p className="text-xs text-[#94A3B8]">
                {incomingRequest.files.map((f) => f.name).join(', ')}
              </p>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={handleDeclineIncoming}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-[#090A0F] px-4 py-2 text-xs font-medium text-[#E2E8F0] transition-colors hover:bg-white/[0.08] whitespace-nowrap shrink-0"
              >
                <X className="h-3.5 w-3.5" />
                Отклонить
              </button>
              <button
                type="button"
                onClick={handleAcceptIncoming}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 whitespace-nowrap shrink-0"
              >
                <Check className="h-3.5 w-3.5" />
                Принять файлы
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Identity & 1-Step Direct Pairing */}
      <div className="grid grid-cols-1 gap-4 rounded-xl border border-white/[0.08] bg-[#12151C] p-5 lg:grid-cols-12">
        <div className="lg:col-span-6">
          <label
            htmlFor="p2p-device-name"
            className="mb-1.5 block text-xs font-medium text-[#94A3B8]"
          >
            Имя этого устройства ({platform})
          </label>
          <input
            id="p2p-device-name"
            type="text"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            maxLength={32}
            className="w-full rounded-lg border border-white/[0.1] bg-[#090A0F] px-3.5 py-2 text-sm text-[#F8FAFC] focus:border-[#4F7DF3] focus:outline-none"
          />
        </div>

        {/* 1-Step Direct Connect by 4-digit code or QR */}
        <form onSubmit={handleConnectByCode} className="flex items-end gap-2 lg:col-span-6">
          <div className="flex-1">
            <label
              htmlFor="p2p-direct-code"
              className="mb-1.5 block text-xs font-medium text-[#94A3B8]"
            >
              Подключиться по коду
            </label>
            <input
              id="p2p-direct-code"
              type="text"
              inputMode="numeric"
              value={connectCodeInput}
              onChange={(e) => setConnectCodeInput(sanitizeShortCode(e.target.value))}
              placeholder="4-значный код"
              className="w-full rounded-lg border border-white/[0.1] bg-[#090A0F] px-3.5 py-2 font-mono text-sm text-[#F8FAFC] placeholder:font-sans placeholder:text-[#64748B] focus:border-[#4F7DF3] focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={connectCodeInput.length < 4}
            className="rounded-lg bg-[#4F7DF3] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[#3D6AE0] disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            Подключить
          </button>
        </form>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.06] pt-3 lg:col-span-12">
          <div className="flex flex-wrap items-center gap-3 text-xs text-[#94A3B8]">
            <span>
              Код этого устройства: <strong className="font-mono text-sm text-[#F8FAFC]">{shortCode}</strong>
            </span>
            <button
              type="button"
              onClick={() => setShowQrBox((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.1] bg-[#090A0F] px-2.5 py-1.5 text-xs font-medium text-[#E2E8F0] transition-colors hover:bg-white/[0.06]"
            >
              <QrCode className="h-3.5 w-3.5" />
              {showQrBox ? 'Скрыть QR' : 'QR для телефона'}
            </button>
            <button
              type="button"
              onClick={handleCopyConnectLink}
              className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.1] bg-[#090A0F] px-2.5 py-1.5 text-xs font-medium text-[#E2E8F0] transition-colors hover:bg-white/[0.06]"
            >
              {copiedLink ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                  Ссылка скопирована
                </>
              ) : (
                <>
                  <Link2 className="h-3.5 w-3.5" />
                  Ссылка подключения
                </>
              )}
            </button>
          </div>

          {connectFeedback && (
            <p
              role="status"
              className={`text-xs ${
                connectFeedback.type === 'error'
                  ? 'text-rose-400'
                  : connectFeedback.type === 'success'
                  ? 'text-emerald-400'
                  : 'text-[#94A3B8]'
              }`}
            >
              {connectFeedback.text}
            </p>
          )}
        </div>

        {showQrBox && connectQrSvg && (
          <div className="flex flex-col items-center gap-4 rounded-lg border border-white/[0.08] bg-[#090A0F] p-4 sm:flex-row lg:col-span-12">
            <div
              className="h-32 w-32 shrink-0 overflow-hidden rounded-lg bg-white p-1"
              dangerouslySetInnerHTML={{ __html: connectQrSvg }}
            />
            <p className="text-center text-sm font-medium text-[#F8FAFC] sm:text-left">
              Отсканируйте камерой телефона для подключения в 1 шаг
            </p>
          </div>
        )}
      </div>

      {/* Main 2-column Workspace: Device List + File Dropzone */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Devices */}
        <div className="rounded-xl border border-white/[0.08] bg-[#12151C] p-5 lg:col-span-5">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="text-base font-semibold text-[#F8FAFC] tabular-nums">
              Доступные устройства ({peers.length})
            </h2>
            <button
              type="button"
              onClick={() => {
                signalingRef.current?.ensureConnected();
                signalingRef.current?.broadcastWhoIsHere();
                signalingRef.current?.broadcastPresence();
                directClientRef.current?.ensureConnected();
              }}
              aria-label="Обновить список устройств"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/[0.08] text-[#94A3B8] transition-colors hover:bg-white/[0.06] hover:text-white"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          </div>

          {peers.length === 0 ? (
            <div className="rounded-lg border border-dashed border-white/[0.1] bg-[#090A0F]/60 px-4 py-10 text-center">
              <p className="text-sm font-medium text-[#CBD5E1]">
                Устройства пока не обнаружены
              </p>
            </div>
          ) : (
            <div className="space-y-2" role="listbox" aria-label="Выберите устройство для отправки">
              {peers.map((peer) => {
                const isSelected = selectedPeerId === peer.id;
                const isMobile = /iOS|Android/i.test(peer.platform);
                const isDirect = directClientRef.current?.hasDirectConnection(peer.id);
                return (
                  <button
                    key={peer.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onClick={() => setSelectedPeerId(peer.id)}
                    className={`flex w-full items-center justify-between rounded-lg border px-3.5 py-3 text-left transition-colors ${
                      isSelected
                        ? 'border-[#4F7DF3] bg-[#4F7DF3]/10'
                        : 'border-white/[0.08] bg-[#090A0F] hover:border-white/[0.18]'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      {isMobile ? (
                        <Smartphone className="h-4 w-4 shrink-0 text-[#94A3B8]" aria-hidden="true" />
                      ) : (
                        <Laptop className="h-4 w-4 shrink-0 text-[#94A3B8]" aria-hidden="true" />
                      )}
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-[#F8FAFC]">
                          {peer.name}
                        </p>
                        <p className="text-xs text-[#94A3B8]">
                          {peer.platform}
                          {peer.shortCode ? ` · #${peer.shortCode}` : ''} ·{' '}
                          {isDirect
                            ? 'Прямое подключение'
                            : peer.source === 'local-tab'
                            ? 'Этот браузер'
                            : 'Сеть / Wi-Fi'}
                        </p>
                      </div>
                    </div>
                    <span className="ml-2 text-xs font-medium text-[#4F7DF3] shrink-0">
                      {isSelected ? 'Выбрано' : 'Выбрать'}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: File Picker & Send Action */}
        <div className="flex flex-col justify-between rounded-xl border border-white/[0.08] bg-[#12151C] p-5 lg:col-span-7">
          <div>
            <h2 className="mb-3 text-base font-semibold text-[#F8FAFC]">
              Файлы к отправке
            </h2>

            <input
              ref={fileInputRef}
              type="file"
              multiple
              onChange={(e) => {
                handleFilesAdded(e.target.files);
                e.target.value = '';
              }}
              className="hidden"
              aria-label="Выбрать файлы для передачи"
            />

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                handleFilesAdded(e.dataTransfer.files);
              }}
              className={`flex flex-col items-center justify-center rounded-lg border border-dashed px-4 py-8 text-center transition-colors ${
                isDragging
                  ? 'border-[#4F7DF3] bg-[#4F7DF3]/10'
                  : 'border-white/[0.14] bg-[#090A0F]/60'
              }`}
            >
              <UploadCloud className="mb-2.5 h-7 w-7 text-[#64748B]" aria-hidden="true" />
              <p className="text-sm text-[#E2E8F0]">
                Перетащите файлы сюда или выберите с устройства
              </p>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="mt-3 rounded-lg border border-white/[0.12] bg-[#12151C] px-4 py-2 text-xs font-medium text-[#F8FAFC] transition-colors hover:bg-white/[0.06]"
              >
                Выбрать файлы
              </button>
            </div>

            {selectedFiles.length > 0 && (
              <ul className="mt-4 max-h-48 space-y-2 overflow-y-auto pr-1">
                {selectedFiles.map((file, idx) => (
                  <li
                    key={`${file.name}-${idx}`}
                    className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-[#090A0F] px-3 py-2 text-sm"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <FileIcon className="h-4 w-4 shrink-0 text-[#64748B]" aria-hidden="true" />
                      <span className="truncate text-[#E2E8F0]">{file.name}</span>
                      <span className="shrink-0 font-mono text-xs text-[#64748B]">
                        {formatBytes(file.size)}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedFiles((prev) => prev.filter((_, i) => i !== idx))
                      }
                      aria-label={`Убрать файл '${file.name}'`}
                      className="ml-2 inline-flex h-7 w-7 items-center justify-center rounded text-[#64748B] hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.06] pt-4">
            <p className="text-xs text-[#94A3B8] tabular-nums">
              {selectedFiles.length > 0
                ? `Выбрано файлов: ${selectedFiles.length} · ${formatBytes(totalSelectedBytes)}`
                : 'Сначала выберите файлы и получателя слева'}
            </p>
            <button
              type="button"
              disabled={!selectedPeerId || selectedFiles.length === 0}
              onClick={handleSendTransferRequest}
              className="inline-flex items-center gap-2 rounded-lg bg-[#4F7DF3] px-5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#3D6AE0] disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Send className="h-3.5 w-3.5" />
              Отправить запрос
            </button>
          </div>
        </div>
      </div>

      {/* Transfers History & Progress */}
      {transfers.length > 0 && (
        <div className="space-y-3 rounded-xl border border-white/[0.08] bg-[#12151C] p-5">
          <h2 className="text-base font-semibold text-[#F8FAFC]">
            Активные и завершённые передачи
          </h2>
          <div className="space-y-3">
            {transfers.map((tr) => {
              const pct =
                tr.status === 'completed'
                  ? 100
                  : tr.totalSize > 0
                  ? Math.min(100, Math.round((tr.bytesTransferred / tr.totalSize) * 100))
                  : 0;
              return (
                <div
                  key={tr.id}
                  className="rounded-lg border border-white/[0.08] bg-[#090A0F] p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-sm font-medium text-[#F8FAFC]">
                        {tr.direction === 'send' ? 'Отправка → ' : 'Приём ← '}
                        {tr.peerName}
                      </p>
                      <p className="text-xs text-[#94A3B8] tabular-nums">
                        {tr.files.map((f) => f.name).join(', ')} · {formatBytes(tr.totalSize)}
                        {tr.routeLabel ? ` · ${tr.routeLabel}` : ''}
                      </p>
                    </div>

                    <div className="text-right text-xs tabular-nums">
                      {tr.status === 'awaiting-confirmation' && (
                        <span className="text-amber-400">Ожидание подтверждения...</span>
                      )}
                      {tr.status === 'connecting' && (
                        <span className="text-[#4F7DF3]">Установка канала...</span>
                      )}
                      {tr.status === 'transferring' && (
                        <span className="font-mono text-[#E2E8F0]">
                          {pct}% · {formatSpeed(tr.speedBps)}
                        </span>
                      )}
                      {tr.status === 'completed' && (
                        <span className="text-emerald-400">Завершено (100%)</span>
                      )}
                      {tr.status === 'declined' && (
                        <span className="text-rose-400">Отклонено получателем</span>
                      )}
                      {tr.status === 'cancelled' && (
                        <span className="text-[#94A3B8]">Отменено</span>
                      )}
                      {tr.status === 'error' && (
                        <span className="text-rose-400">{tr.errorMessage || 'Ошибка'}</span>
                      )}
                    </div>
                  </div>

                  {(tr.status === 'transferring' || tr.status === 'completed') && (
                    <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
                      <div
                        className={`h-full transition-all ${
                          tr.status === 'completed' ? 'bg-emerald-500' : 'bg-[#4F7DF3]'
                        }`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  )}

                  {(tr.status === 'awaiting-confirmation' ||
                    tr.status === 'connecting' ||
                    tr.status === 'transferring') &&
                    tr.direction === 'send' && (
                      <div className="mt-3 flex justify-end">
                        <button
                          type="button"
                          onClick={() => handleCancelTransfer(tr.id)}
                          className="text-xs text-[#94A3B8] hover:text-white"
                        >
                          {tr.status === 'awaiting-confirmation'
                            ? 'Отменить запрос'
                            : 'Отменить передачу'}
                        </button>
                      </div>
                    )}

                  {tr.receivedFiles && tr.receivedFiles.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-2 border-t border-white/[0.06] pt-3">
                      {tr.receivedFiles.map((rf, idx) => (
                        <a
                          key={`${rf.name}-${idx}`}
                          href={rf.url}
                          download={rf.name}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600/20 px-3 py-1.5 text-xs font-medium text-emerald-300 transition-colors hover:bg-emerald-600/30"
                        >
                          <Download className="h-3.5 w-3.5" />
                          Скачать {rf.name} ({formatBytes(rf.size)})
                        </a>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
};
