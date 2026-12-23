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
import { NetworkDiagnosticsPanel } from './NetworkDiagnosticsPanel';
import {
  createEmptyDiagnostics,
  hashLanKey,
  loadRtcConfiguration,
  NetworkDiagnostics,
} from '../config/network';
import { MqttClusterId } from '../services/mqttPool';
import {
  BrokerStatus,
  mergePeerList,
  P2PSignalingClient,
} from '../services/p2pSignaling';
import { DirectChannelMessage, PeerDirectClient } from '../services/peerDirect';
import { extractWebRtcStats } from '../utils/diagnostics';
import {
  buildOutgoingPlan,
  buildTransferStartMessage,
  computeRemainingChunkIndices,
  FileTransportKind,
} from '../utils/fileTransferEngine';
import {
  arrayBufferToBase64,
  base64ToArrayBuffer,
  buildConnectUrl,
  CHUNK_SIZE_BYTES,
  decodeBinaryChunkFrame,
  detectDevicePlatform,
  encodeBinaryChunkFrame,
  FileDescriptor,
  FileProtocolMessage,
  formatBytes,
  formatSpeed,
  generateShortCode,
  PeerDevice,
  readFileChunk,
  ReceivedFileResult,
  RELAY_CHUNK_SIZE_BYTES,
  ResumeFileState,
  sanitizeShortCode,
  TransferStatus,
  UnifiedFileReceiver,
  validateTransferMetadata,
  waitForBufferedAmountLow,
} from '../utils/p2pProtocol';
import { Sha256Hasher } from '../utils/sha256';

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

interface UnifiedSenderAckState {
  ackedByFile: Map<number, Set<number>>;
  fileComplete: Set<number>;
  resumeStates: ResumeFileState[] | null;
  transferAckReceived: boolean;
  transferAckOk: boolean;
  transferAckError?: string;
  verifiedBytes: number;
  ackSeq: number;
  clusterId?: MqttClusterId;
  waiters: Array<() => void>;
}

interface UnifiedReceiverEntry {
  receiver: UnifiedFileReceiver;
  newSinceAck: number;
  startTs: number;
  ackTimer: number | null;
  fromId: string;
  lastClusterId?: MqttClusterId;
  transport: ActiveTransport;
  finalized: boolean;
}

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
  const cached = sessionStorage.getItem('chuits_lan_channel_v2');
  if (cached) return cached;
  const ip =
    (await fetchPublicIp('https://api.ipify.org?format=json', 'ip', 1200)) ||
    (await fetchPublicIp('https://api.db-ip.com/v2/free/self', 'ipAddress', 1500));
  if (ip) {
    // Hash the public IP so the raw IP is never exposed in a public MQTT topic name
    const channel = await hashLanKey(ip);
    sessionStorage.setItem('chuits_lan_channel_v2', channel);
    return channel;
  }
  return DEFAULT_LAN_CHANNEL;
}

function notifySenderWaiters(state: UnifiedSenderAckState): void {
  const waiters = state.waiters.splice(0, state.waiters.length);
  for (const fn of waiters) fn();
}

function waitForSenderAck(
  state: UnifiedSenderAckState,
  prevAckSeq: number,
  timeoutMs: number,
  isAborted: () => boolean
): Promise<boolean> {
  if (state.transferAckReceived || state.ackSeq > prevAckSeq || isAborted()) {
    return Promise.resolve(state.transferAckReceived || state.ackSeq > prevAckSeq);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      const idx = state.waiters.indexOf(onWake);
      if (idx !== -1) state.waiters.splice(idx, 1);
      resolve(state.transferAckReceived || state.ackSeq > prevAckSeq);
    };
    const onWake = () => finish();
    const timer = window.setTimeout(finish, timeoutMs);
    state.waiters.push(onWake);
  });
}

function getOrCreateSenderAckState(
  map: Map<string, UnifiedSenderAckState>,
  transferId: string
): UnifiedSenderAckState {
  let state = map.get(transferId);
  if (!state) {
    state = {
      ackedByFile: new Map(),
      fileComplete: new Set(),
      resumeStates: null,
      transferAckReceived: false,
      transferAckOk: false,
      verifiedBytes: 0,
      ackSeq: 0,
      waiters: [],
    };
    map.set(transferId, state);
  }
  return state;
}

function countAckedChunks(state: UnifiedSenderAckState): number {
  let total = 0;
  state.ackedByFile.forEach((set) => {
    total += set.size;
  });
  return total;
}

function markFileAckProgress(
  state: UnifiedSenderAckState,
  fileIndex: number,
  totalChunks: number,
  receivedCount: number,
  missing: number[],
  complete: boolean
): void {
  let set = state.ackedByFile.get(fileIndex);
  if (!set) {
    set = new Set<number>();
    state.ackedByFile.set(fileIndex, set);
  }
  if (complete) {
    for (let i = 0; i < totalChunks; i++) set.add(i);
    state.fileComplete.add(fileIndex);
    return;
  }
  if (missing.length === 0 && receivedCount >= totalChunks) {
    for (let i = 0; i < totalChunks; i++) set.add(i);
    return;
  }
  const missingSet = new Set(missing);
  const highestMissing = missing.length > 0 ? Math.max(...missing) : totalChunks;
  // Every chunk index below highestMissing not in missingSet is confirmed present on receiver
  for (let i = 0; i < Math.min(totalChunks, Math.max(receivedCount, highestMissing)); i++) {
    if (!missingSet.has(i) && set.size < receivedCount) {
      set.add(i);
    }
  }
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
  const [diagnostics, setDiagnostics] = useState<NetworkDiagnostics>(createEmptyDiagnostics);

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
  const iceBufferRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const seenTransferIdsRef = useRef<Set<string>>(new Set());
  const activeTransportRef = useRef<Map<string, ActiveTransport>>(new Map());
  const cancelledTransfersRef = useRef<Set<string>>(new Set());
  const completedTransfersRef = useRef<Set<string>>(new Set());
  const requestRetryTimersRef = useRef<Map<string, number[]>>(new Map());
  const acceptRetryTimersRef = useRef<Map<string, number[]>>(new Map());
  const directAcceptFallbackRef = useRef<Map<string, number>>(new Map());
  const senderAckStateRef = useRef<Map<string, UnifiedSenderAckState>>(new Map());
  const receiverStateRef = useRef<Map<string, UnifiedReceiverEntry>>(new Map());
  const diagTransferRef = useRef<{
    transferId: string | null;
    transport: ActiveTransport | null;
    sendSpeedBps: number | null;
    recvSpeedBps: number | null;
    chunksSent: number | null;
    chunksAcked: number | null;
    chunksTotal: number | null;
    status: string | null;
  }>({
    transferId: null,
    transport: null,
    sendSpeedBps: null,
    recvSpeedBps: null,
    chunksSent: null,
    chunksAcked: null,
    chunksTotal: null,
    status: null,
  });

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

  const clearUnifiedReceiver = useCallback((transferId: string) => {
    const entry = receiverStateRef.current.get(transferId);
    if (entry) {
      if (entry.ackTimer !== null) window.clearTimeout(entry.ackTimer);
      receiverStateRef.current.delete(transferId);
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

  const cleanupPeerConnection = useCallback((transferId: string) => {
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

  const sendProto = useCallback(
    (
      transport: ActiveTransport,
      transferId: string,
      toId: string,
      proto: FileProtocolMessage,
      options?: { reliableAllClusters?: boolean; preferredCluster?: MqttClusterId }
    ): boolean => {
      if (transport === 'rtc') {
        const dc = dcMapRef.current.get(transferId);
        if (dc && dc.readyState === 'open') {
          try {
            dc.send(JSON.stringify(proto));
            return true;
          } catch {
            return false;
          }
        }
        return false;
      }
      if (transport === 'direct') {
        return Boolean(
          directClientRef.current?.sendMessage(toId, {
            kind: 'direct-file-proto',
            transferId,
            proto,
          })
        );
      }
      if (transport === 'bc') {
        signalingRef.current?.sendLocalOnly({
          type: 'file-proto',
          transferId,
          fromId: deviceId,
          fromShortCode: shortCodeRef.current,
          toId,
          proto,
        });
        return true;
      }
      const targetCode =
        transferTargetRef.current.get(transferId)?.shortCode ||
        peerShortCodeMapRef.current.get(toId);
      const preferred = options?.reliableAllClusters
        ? undefined
        : options?.preferredCluster ?? signalingRef.current?.getPreferredCluster(toId);
      const sent =
        signalingRef.current?.sendRelay(targetCode, preferred, {
          type: 'file-proto',
          transferId,
          fromId: deviceId,
          fromShortCode: shortCodeRef.current,
          toId,
          proto,
          clusterId: preferred,
        }) ?? 0;
      return sent > 0;
    },
    [deviceId]
  );

  const handleIncomingSenderProto = useCallback(
    (transferId: string, proto: FileProtocolMessage, clusterId?: MqttClusterId) => {
      const state = getOrCreateSenderAckState(senderAckStateRef.current, transferId);
      if (clusterId && !state.clusterId) {
        state.clusterId = clusterId;
      }

      if (proto.type === 'file-ack') {
        const totalGuess = Math.max(proto.receivedCount, ...proto.missing, 0) + (proto.missing.length === 0 && proto.complete ? 0 : 0);
        const existingSize = state.ackedByFile.get(proto.fileIndex)?.size ?? 0;
        if (proto.complete) {
          markFileAckProgress(state, proto.fileIndex, Math.max(totalGuess, existingSize, proto.receivedCount), proto.receivedCount, [], true);
        } else {
          markFileAckProgress(state, proto.fileIndex, Math.max(totalGuess, proto.receivedCount, existingSize), proto.receivedCount, proto.missing, false);
        }
        diagTransferRef.current.chunksAcked = countAckedChunks(state);
        state.ackSeq += 1;
        notifySenderWaiters(state);
        return;
      }

      if (proto.type === 'transfer-resume') {
        state.resumeStates = proto.fileStates;
        for (const fs of proto.fileStates) {
          if (fs.complete) state.fileComplete.add(fs.fileIndex);
        }
        state.ackSeq += 1;
        notifySenderWaiters(state);
        return;
      }

      if (proto.type === 'transfer-ack') {
        state.transferAckReceived = true;
        state.transferAckOk = proto.ok;
        state.verifiedBytes = proto.verifiedBytes;
        state.transferAckError = proto.error;
        state.ackSeq += 1;
        if (proto.ok) {
          completedTransfersRef.current.add(transferId);
          pendingSendFilesRef.current.delete(transferId);
          diagTransferRef.current.status = 'completed';
          updateTransfer(transferId, (t) => ({
            ...t,
            status: 'completed',
            bytesTransferred: t.totalSize,
          }));
        } else {
          diagTransferRef.current.status = 'error';
          updateTransfer(transferId, (t) => ({
            ...t,
            status: 'error',
            errorMessage: proto.error || 'Проверка целостности не пройдена',
          }));
        }
        notifySenderWaiters(state);
        return;
      }

      if (proto.type === 'transfer-cancel') {
        cancelledTransfersRef.current.add(transferId);
        pendingSendFilesRef.current.delete(transferId);
        notifySenderWaiters(state);
        updateTransfer(transferId, (t) =>
          t.status === 'completed' ? t : { ...t, status: 'cancelled' }
        );
        return;
      }

      if (proto.type === 'transfer-error' && !proto.recoverable) {
        state.transferAckReceived = true;
        state.transferAckOk = false;
        state.transferAckError = proto.message;
        notifySenderWaiters(state);
        failTransferIfActive(transferId, 'any', proto.message);
      }
    },
    [failTransferIfActive, updateTransfer]
  );

  const finalizeUnifiedReceive = useCallback(
    (transferId: string, entry: UnifiedReceiverEntry) => {
      if (entry.finalized) return;
      const result = entry.receiver.verifyAllAndBuild();

      const targetTransport = entry.transport;
      const ackMsg: FileProtocolMessage = {
        type: 'transfer-ack',
        transferId,
        ok: result.ok,
        verifiedBytes: result.verifiedBytes,
        files: result.fileResults,
        error: result.error,
      };

      // Always send transfer-ack (twice on relay for reliability)
      const dispatchAck = () => {
        sendProto(targetTransport, transferId, entry.fromId, ackMsg, {
          reliableAllClusters: true,
        });
        // Also mirror final ack via signaling if the active transport was direct/rtc
        if (targetTransport !== 'relay') {
          sendProto('relay', transferId, entry.fromId, ackMsg, { reliableAllClusters: true });
        }
      };

      if (!result.ok) {
        dispatchAck();
        updateTransfer(transferId, (t) => ({
          ...t,
          status: 'error',
          errorMessage: result.error || 'Не удалось проверить целостность файлов',
        }));
        return;
      }

      entry.finalized = true;
      completedTransfersRef.current.add(transferId);
      clearAcceptRetries(transferId);
      clearDirectFallback(transferId);
      if (entry.ackTimer !== null) {
        window.clearTimeout(entry.ackTimer);
        entry.ackTimer = null;
      }

      const receivedFiles: ReceivedFileResult[] = result.files.map((f) => ({
        name: f.name,
        size: f.size,
        type: f.type,
        sha256: f.sha256,
        verified: f.verified,
        url: URL.createObjectURL(new Blob(f.parts as BlobPart[], { type: f.type })),
      }));

      const routeLabel =
        targetTransport === 'relay'
          ? 'Релейный канал'
          : targetTransport === 'bc'
          ? 'Локальный канал (браузер)'
          : targetTransport === 'direct'
          ? 'Прямой канал'
          : 'WebRTC';

      diagTransferRef.current.status = 'completed';
      diagTransferRef.current.chunksAcked = entry.receiver.receivedChunks;
      diagTransferRef.current.chunksTotal = entry.receiver.totalChunks;

      updateTransfer(transferId, (t) => ({
        ...t,
        status: 'completed',
        bytesTransferred: t.totalSize,
        routeLabel,
        receivedFiles,
      }));

      dispatchAck();
      window.setTimeout(() => {
        if (!unmountedRef.current) dispatchAck();
        if (targetTransport === 'rtc') cleanupPeerConnection(transferId);
      }, 300);
    },
    [cleanupPeerConnection, clearAcceptRetries, clearDirectFallback, sendProto, updateTransfer]
  );

  const handleIncomingReceiverProto = useCallback(
    (
      transferId: string,
      fromId: string,
      transport: ActiveTransport,
      proto: FileProtocolMessage,
      clusterId?: MqttClusterId
    ) => {
      if (cancelledTransfersRef.current.has(transferId)) return;

      if (proto.type === 'transfer-start') {
        const check = validateTransferMetadata(proto.files, proto.totalSize);
        if (!check.ok) {
          sendProto(transport, transferId, fromId, {
            type: 'transfer-error',
            transferId,
            message: check.error,
            recoverable: false,
          });
          updateTransfer(transferId, (t) => ({ ...t, status: 'error', errorMessage: check.error }));
          return;
        }

        // If already finalized (duplicate start after completion), resend transfer-ack
        const existing = receiverStateRef.current.get(transferId);
        if (existing?.finalized) {
          const checkAll = existing.receiver.verifyAllAndBuild();
          sendProto(
            transport,
            transferId,
            fromId,
            {
              type: 'transfer-ack',
              transferId,
              ok: checkAll.ok,
              verifiedBytes: checkAll.verifiedBytes,
              files: checkAll.fileResults,
              error: checkAll.error,
            },
            { reliableAllClusters: true }
          );
          return;
        }

        activeTransportRef.current.set(transferId, transport);
        clearAcceptRetries(transferId);
        clearDirectFallback(transferId);
        if (transport !== 'rtc') cleanupPeerConnection(transferId);

        let entry = existing;
        if (!entry) {
          entry = {
            receiver: new UnifiedFileReceiver(transferId, proto.files),
            newSinceAck: 0,
            startTs: Date.now(),
            ackTimer: null,
            fromId,
            lastClusterId: clusterId,
            transport,
            finalized: false,
          };
          receiverStateRef.current.set(transferId, entry);
        } else {
          entry.transport = transport;
          if (clusterId) entry.lastClusterId = clusterId;
        }

        diagTransferRef.current.transferId = transferId;
        diagTransferRef.current.transport = transport;
        diagTransferRef.current.chunksTotal = entry.receiver.totalChunks;
        diagTransferRef.current.chunksAcked = entry.receiver.receivedChunks;
        diagTransferRef.current.status = 'transferring';

        const routeLabel =
          transport === 'relay'
            ? 'Релейный канал'
            : transport === 'bc'
            ? 'Локальный канал (браузер)'
            : transport === 'direct'
            ? 'Прямой канал'
            : 'WebRTC';

        updateTransfer(transferId, (t) =>
          t.status === 'completed'
            ? t
            : { ...t, status: 'transferring', routeLabel, bytesTransferred: entry!.receiver.bytesReceived }
        );

        // Send transfer-resume state so a mid-transfer transport switch skips already-received chunks
        sendProto(
          transport,
          transferId,
          fromId,
          {
            type: 'transfer-resume',
            transferId,
            chunkSize: proto.chunkSize,
            fileStates: entry.receiver.getResumeState(),
          },
          { reliableAllClusters: true }
        );
        return;
      }

      const entry = receiverStateRef.current.get(transferId);
      if (!entry) return;
      if (clusterId) entry.lastClusterId = clusterId;
      entry.transport = transport;

      if (proto.type === 'file-start') {
        updateTransfer(transferId, (t) =>
          t.status === 'connecting' ? { ...t, status: 'transferring' } : t
        );
        return;
      }

      if (proto.type === 'file-chunk') {
        if (!proto.dataB64) return;
        let raw: ArrayBuffer;
        try {
          raw = base64ToArrayBuffer(proto.dataB64);
        } catch {
          return;
        }
        const added = entry.receiver.addChunk(proto.fileIndex, proto.chunkIndex, raw);
        if (added) {
          entry.newSinceAck += 1;
          const bytes = entry.receiver.bytesReceived;
          const dt = Math.max(0.05, (Date.now() - entry.startTs) / 1000);
          const speed = bytes / dt;
          diagTransferRef.current.recvSpeedBps = speed;
          diagTransferRef.current.chunksAcked = entry.receiver.receivedChunks;
          updateTransfer(transferId, (t) =>
            t.status === 'transferring' || t.status === 'connecting'
              ? { ...t, status: 'transferring', bytesTransferred: bytes, speedBps: speed }
              : t
          );
        }

        const ackNow = () => {
          const ack = entry.receiver.getFileAck(proto.fileIndex);
          sendProto(
            entry.transport,
            transferId,
            entry.fromId,
            {
              type: 'file-ack',
              transferId,
              fileIndex: proto.fileIndex,
              receivedCount: ack.receivedCount,
              missing: ack.missing,
              complete: ack.complete,
              verified: ack.verified,
              sha256: ack.sha256,
            },
            { preferredCluster: entry.lastClusterId }
          );
        };

        if (entry.newSinceAck >= 4 || entry.receiver.isFileComplete(proto.fileIndex)) {
          entry.newSinceAck = 0;
          if (entry.ackTimer !== null) {
            window.clearTimeout(entry.ackTimer);
            entry.ackTimer = null;
          }
          ackNow();
        } else if (entry.ackTimer === null) {
          entry.ackTimer = window.setTimeout(() => {
            entry.ackTimer = null;
            if (receiverStateRef.current.get(transferId) !== entry || entry.finalized) return;
            entry.newSinceAck = 0;
            ackNow();
          }, 350);
        }
        return;
      }

      if (proto.type === 'file-end') {
        entry.receiver.setExpectedFileSha256(proto.fileIndex, proto.sha256);
        const ack = entry.receiver.getFileAck(proto.fileIndex);
        sendProto(
          entry.transport,
          transferId,
          entry.fromId,
          {
            type: 'file-ack',
            transferId,
            fileIndex: proto.fileIndex,
            receivedCount: ack.receivedCount,
            missing: ack.missing,
            complete: ack.complete,
            verified: ack.verified,
            sha256: ack.sha256,
          },
          { reliableAllClusters: true }
        );
        return;
      }

      if (proto.type === 'transfer-complete') {
        if (entry.finalized) {
          finalizeUnifiedReceive(transferId, entry);
          return;
        }
        const states = entry.receiver.getResumeState();
        const allComplete = states.every((s) => s.complete);
        if (allComplete) {
          finalizeUnifiedReceive(transferId, entry);
        } else {
          sendProto(
            entry.transport,
            transferId,
            entry.fromId,
            {
              type: 'transfer-resume',
              transferId,
              chunkSize: entry.transport === 'relay' ? RELAY_CHUNK_SIZE_BYTES : CHUNK_SIZE_BYTES,
              fileStates: states,
            },
            { reliableAllClusters: true }
          );
        }
        return;
      }

      if (proto.type === 'transfer-cancel') {
        cancelledTransfersRef.current.add(transferId);
        clearUnifiedReceiver(transferId);
        cleanupPeerConnection(transferId);
        updateTransfer(transferId, (t) =>
          t.status === 'completed' ? t : { ...t, status: 'cancelled' }
        );
      }
    },
    [
      cleanupPeerConnection,
      clearAcceptRetries,
      clearDirectFallback,
      clearUnifiedReceiver,
      finalizeUnifiedReceive,
      sendProto,
      updateTransfer,
    ]
  );

  const handleIncomingBinaryChunk = useCallback(
    (fromId: string, transport: ActiveTransport, rawFrame: ArrayBuffer) => {
      const decoded = decodeBinaryChunkFrame(rawFrame);
      if (!decoded) return;
      const { transferId, fileIndex, chunkIndex, payload } = decoded;
      if (cancelledTransfersRef.current.has(transferId)) return;
      const entry = receiverStateRef.current.get(transferId);
      if (!entry) return;
      entry.transport = transport;
      const added = entry.receiver.addChunk(fileIndex, chunkIndex, payload);
      if (added) {
        const bytes = entry.receiver.bytesReceived;
        const dt = Math.max(0.05, (Date.now() - entry.startTs) / 1000);
        const speed = bytes / dt;
        diagTransferRef.current.recvSpeedBps = speed;
        diagTransferRef.current.chunksAcked = entry.receiver.receivedChunks;
        updateTransfer(transferId, (t) =>
          t.status === 'transferring' || t.status === 'connecting'
            ? { ...t, status: 'transferring', bytesTransferred: bytes, speedBps: speed }
            : t
        );
      }
      if (entry.receiver.isFileComplete(fileIndex)) {
        const ack = entry.receiver.getFileAck(fileIndex);
        sendProto(transport, transferId, fromId, {
          type: 'file-ack',
          transferId,
          fileIndex,
          receivedCount: ack.receivedCount,
          missing: ack.missing,
          complete: true,
        });
      }
    },
    [sendProto, updateTransfer]
  );

  /**
   * Unified streaming sender across all 4 transports (webrtc, peerjs/direct, bc, relay).
   * - Streams lazily via File.slice() (never loads entire files into RAM)
   * - Computes incremental SHA-256 while streaming
   * - Honors bounded backpressure via waitForBufferedAmountLow()
   * - Resumes from receiver-reported missing chunks on transport switch
   * - Transitions to 'verifying' after sending and NEVER marks 'completed' until receiver sends transfer-ack { ok: true }
   */
  const streamFilesUnified = useCallback(
    async (
      transferId: string,
      toId: string,
      files: File[],
      transport: ActiveTransport,
      pc?: RTCPeerConnection
    ) => {
      if (cancelledTransfersRef.current.has(transferId) || unmountedRef.current) return;
      if (completedTransfersRef.current.has(transferId)) return;

      activeTransportRef.current.set(transferId, transport);
      clearRequestRetries(transferId);

      const protoTransport: FileTransportKind =
        transport === 'rtc' ? 'webrtc' : transport === 'direct' ? 'peerjs' : transport;
      const chunkSize = transport === 'relay' ? RELAY_CHUNK_SIZE_BYTES : CHUNK_SIZE_BYTES;
      const plan = buildOutgoingPlan(
        files.map((f) => ({ name: f.name, size: f.size, type: f.type || 'application/octet-stream' })),
        chunkSize
      );

      let routeLabel = 'Релейный канал';
      if (transport === 'bc') routeLabel = 'Локальный канал (браузер)';
      else if (transport === 'direct') routeLabel = 'Прямой канал';
      else if (transport === 'rtc' && pc) routeLabel = await detectRouteLabel(pc);

      const state = getOrCreateSenderAckState(senderAckStateRef.current, transferId);
      diagTransferRef.current = {
        transferId,
        transport,
        sendSpeedBps: 0,
        recvSpeedBps: null,
        chunksSent: 0,
        chunksAcked: countAckedChunks(state),
        chunksTotal: plan.totalChunks,
        status: 'transferring',
      };

      const isAborted = () =>
        unmountedRef.current ||
        cancelledTransfersRef.current.has(transferId) ||
        activeTransportRef.current.get(transferId) !== transport;

      const waitForBroker = async (maxMs: number): Promise<boolean> => {
        if (transport !== 'relay') return true;
        const deadline = Date.now() + maxMs;
        while (!isAborted() && Date.now() < deadline) {
          if (signalingRef.current?.hasAnyBrokerConnected()) return true;
          signalingRef.current?.ensureConnected();
          await new Promise((r) => window.setTimeout(r, 250));
        }
        return Boolean(!isAborted() && signalingRef.current?.hasAnyBrokerConnected());
      };

      updateTransfer(transferId, (t) => ({
        ...t,
        status: 'transferring',
        routeLabel,
      }));

      const startTs = Date.now();
      let sentBytes = 0;
      let sentChunks = 0;

      const sendBinaryPayload = async (
        fileIndex: number,
        chunkIndex: number,
        data: ArrayBuffer
      ): Promise<boolean> => {
        if (transport === 'rtc') {
          const dc = dcMapRef.current.get(transferId);
          if (!dc || dc.readyState !== 'open') return false;
          if (dc.bufferedAmount > 512 * 1024) {
            const drained = await waitForBufferedAmountLow(dc, 256 * 1024, 15_000, isAborted);
            if (!drained) return false;
          }
          try {
            dc.send(encodeBinaryChunkFrame(transferId, fileIndex, chunkIndex, data));
            return true;
          } catch {
            return false;
          }
        }
        if (transport === 'direct') {
          const client = directClientRef.current;
          if (!client || !client.hasDirectConnection(toId)) return false;
          const dc = client.getDataChannel(toId);
          if (dc && dc.bufferedAmount > 512 * 1024) {
            const drained = await waitForBufferedAmountLow(dc, 256 * 1024, 15_000, isAborted);
            if (!drained) return false;
          }
          return client.sendRawBinary(toId, encodeBinaryChunkFrame(transferId, fileIndex, chunkIndex, data));
        }
        if (transport === 'bc') {
          signalingRef.current?.sendLocalOnly({
            type: 'bc-chunk',
            transferId,
            fromId: deviceId,
            toId,
            data: encodeBinaryChunkFrame(transferId, fileIndex, chunkIndex, data),
          });
          return true;
        }
        // MQTT Relay JSON base64 chunk
        const ok = sendProto(
          'relay',
          transferId,
          toId,
          {
            type: 'file-chunk',
            transferId,
            fileIndex,
            chunkIndex,
            offset: chunkIndex * chunkSize,
            size: data.byteLength,
            totalChunks: plan.descriptors[fileIndex].totalChunks,
            dataB64: arrayBufferToBase64(data),
          },
          { preferredCluster: state.clusterId }
        );
        return ok;
      };

      const switchToFallback = () => {
        if (isAborted() || state.transferAckReceived) return;
        const peerSource = transferPeerSourceRef.current.get(transferId) || 'network';
        cleanupPeerConnection(transferId);
        if (peerSource === 'local-tab' && transport !== 'bc') {
          void streamFilesUnified(transferId, toId, files, 'bc');
        } else if (transport !== 'relay') {
          void streamFilesUnified(transferId, toId, files, 'relay');
        }
      };

      try {
        if (!(await waitForBroker(12_000))) {
          throw new Error('Нет подключения к сети для передачи');
        }
        if (isAborted()) return;

        // 1. Handshake transfer-start and wait for transfer-resume
        const startMsg = buildTransferStartMessage(transferId, plan, protoTransport);
        if (transport === 'relay') {
          let acked = false;
          for (let attempt = 0; attempt < 6 && !isAborted(); attempt++) {
            const prevAck = state.ackSeq;
            sendProto('relay', transferId, toId, startMsg, { reliableAllClusters: true });
            const got = await waitForSenderAck(state, prevAck, 2000, isAborted);
            if (got || state.transferAckReceived) {
              acked = true;
              break;
            }
          }
          if (!acked && !state.transferAckReceived && !isAborted()) {
            throw new Error('Получатель не отвечает');
          }
        } else {
          if (!sendProto(transport, transferId, toId, startMsg)) {
            switchToFallback();
            return;
          }
        }

        // 2. Stream each file lazily via File.slice()
        for (let fIdx = 0; fIdx < files.length; fIdx++) {
          if (isAborted() || state.transferAckReceived) return;
          const file = files[fIdx];
          const desc = plan.descriptors[fIdx];

          sendProto(transport, transferId, toId, {
            type: 'file-start',
            transferId,
            fileIndex: fIdx,
            name: desc.name,
            size: desc.size,
            mime: desc.type,
            chunkSize: desc.chunkSize,
            totalChunks: desc.totalChunks,
          });

          const hasher = new Sha256Hasher();
          const resumeForFile = state.resumeStates?.find((s) => s.fileIndex === fIdx);
          const ackedSet = state.ackedByFile.get(fIdx) ?? new Set<number>();
          const indicesToSend = computeRemainingChunkIndices(
            desc.totalChunks,
            ackedSet,
            resumeForFile
          );
          const needsSet = new Set(indicesToSend);

          // Hash full file incrementally in slices while sending needed chunks (constant memory!)
          if (transport === 'relay') {
            let pacingMs = 35;
            const WINDOW = 4;
            let inWindow = 0;
            let windowAck = state.ackSeq;

            for (let cIdx = 0; cIdx < desc.totalChunks; cIdx++) {
              if (isAborted() || state.transferAckReceived) return;
              const buf = await readFileChunk(file, cIdx * chunkSize, chunkSize);
              hasher.update(buf);
              if (!needsSet.has(cIdx)) {
                sentBytes += buf.byteLength;
                continue;
              }
              const ok = await sendBinaryPayload(fIdx, cIdx, buf);
              if (!ok) {
                if (!(await waitForBroker(10_000))) throw new Error('Соединение с сетью потеряно');
                await sendBinaryPayload(fIdx, cIdx, buf);
              }
              sentBytes += buf.byteLength;
              sentChunks += 1;
              inWindow += 1;
              const dt = Math.max(0.05, (Date.now() - startTs) / 1000);
              const speed = sentBytes / dt;
              diagTransferRef.current.sendSpeedBps = speed;
              diagTransferRef.current.chunksSent = sentChunks;
              updateTransfer(transferId, (t) =>
                t.status === 'transferring'
                  ? { ...t, bytesTransferred: Math.min(t.totalSize - 1, sentBytes), speedBps: speed }
                  : t
              );
              await new Promise((r) => window.setTimeout(r, pacingMs));

              if (inWindow >= WINDOW) {
                inWindow = 0;
                // The ACK may arrive while pacing the last chunk.
                const woke = state.ackSeq !== windowAck || await waitForSenderAck(state, windowAck, 1800, isAborted);
                windowAck = state.ackSeq;
                if (!woke) pacingMs = Math.min(110, pacingMs + 20);
                else pacingMs = Math.max(25, pacingMs - 5);
              }
            }
          } else {
            for (let cIdx = 0; cIdx < desc.totalChunks; cIdx++) {
              if (isAborted() || state.transferAckReceived) return;
              const buf = await readFileChunk(file, cIdx * chunkSize, chunkSize);
              hasher.update(buf);
              if (!needsSet.has(cIdx)) {
                sentBytes += buf.byteLength;
                continue;
              }
              const ok = await sendBinaryPayload(fIdx, cIdx, buf);
              if (!ok) {
                switchToFallback();
                return;
              }
              sentBytes += buf.byteLength;
              sentChunks += 1;
              const dt = Math.max(0.05, (Date.now() - startTs) / 1000);
              const speed = sentBytes / dt;
              diagTransferRef.current.sendSpeedBps = speed;
              diagTransferRef.current.chunksSent = sentChunks;
              updateTransfer(transferId, (t) =>
                t.status === 'transferring'
                  ? { ...t, bytesTransferred: Math.min(Math.max(0, t.totalSize - 1), sentBytes), speedBps: speed }
                  : t
              );
            }
          }

          const sha256 = hasher.digestHex();
          sendProto(
            transport,
            transferId,
            toId,
            {
              type: 'file-end',
              transferId,
              fileIndex: fIdx,
              size: desc.size,
              totalChunks: desc.totalChunks,
              sha256,
            },
            { reliableAllClusters: transport === 'relay' }
          );
        }

        // 3. Move to 'verifying' and wait for receiver transfer-ack (with selective missing-chunk retransmit on relay)
        if (isAborted() || state.transferAckReceived) return;
        diagTransferRef.current.status = 'verifying';
        updateTransfer(transferId, (t) =>
          t.status === 'completed' ? t : { ...t, status: 'verifying' }
        );

        const maxVerifyAttempts = transport === 'relay' ? 8 : 5;
        for (let attempt = 0; attempt < maxVerifyAttempts && !state.transferAckReceived && !isAborted(); attempt++) {
          state.resumeStates = null;
          const prevAck = state.ackSeq;
          sendProto(
            transport,
            transferId,
            toId,
            {
              type: 'transfer-complete',
              transferId,
              totalFiles: files.length,
              totalBytes: plan.totalSize,
            },
            { reliableAllClusters: true }
          );

          await waitForSenderAck(state, prevAck, 2200, isAborted);
          if (state.transferAckReceived || isAborted()) break;

          // If receiver replied with transfer-resume listing missing chunks, retransmit ONLY missing ones
          const report = (state as UnifiedSenderAckState).resumeStates;
          if (report) {
            for (const fs of report) {
              if (fs.complete || fs.missing.length === 0) continue;
              const file = files[fs.fileIndex];
              if (!file) continue;
              for (const missingIdx of fs.missing.slice(0, 16)) {
                if (isAborted() || state.transferAckReceived) break;
                const buf = await readFileChunk(file, missingIdx * chunkSize, chunkSize);
                if (transport === 'relay') {
                  sendProto(
                    'relay',
                    transferId,
                    toId,
                    {
                      type: 'file-chunk',
                      transferId,
                      fileIndex: fs.fileIndex,
                      chunkIndex: missingIdx,
                      offset: missingIdx * chunkSize,
                      size: buf.byteLength,
                      totalChunks: plan.descriptors[fs.fileIndex].totalChunks,
                      dataB64: arrayBufferToBase64(buf),
                    },
                    { reliableAllClusters: true }
                  );
                  await new Promise((r) => window.setTimeout(r, 45));
                } else {
                  await sendBinaryPayload(fs.fileIndex, missingIdx, buf);
                }
              }
            }
          }
        }

        if (!state.transferAckReceived && !isAborted()) {
          // If direct/rtc timed out awaiting ack, allow seamless relay resume before failing
          if (transport === 'rtc' || transport === 'direct') {
            switchToFallback();
            return;
          }
          throw new Error('Получатель не подтвердил целостность файлов');
        }
      } catch (err) {
        if (!isAborted()) {
          failTransferIfActive(
            transferId,
            transport,
            err instanceof Error ? err.message : 'Ошибка передачи'
          );
          pendingSendFilesRef.current.delete(transferId);
        }
      } finally {
        if (state.transferAckReceived || cancelledTransfersRef.current.has(transferId)) {
          senderAckStateRef.current.delete(transferId);
        }
      }
    },
    [
      cleanupPeerConnection,
      clearRequestRetries,
      detectRouteLabel,
      deviceId,
      failTransferIfActive,
      sendProto,
      updateTransfer,
    ]
  );

  const setupReceiverDataChannel = useCallback(
    (transferId: string, dc: RTCDataChannel, pc: RTCPeerConnection, fromId: string) => {
      dc.binaryType = 'arraybuffer';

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
        if (typeof ev.data === 'string') {
          try {
            const proto = JSON.parse(ev.data) as FileProtocolMessage;
            handleIncomingReceiverProto(transferId, fromId, 'rtc', proto);
          } catch {
            // Ignore malformed protocol message
          }
          return;
        }
        if (ev.data instanceof ArrayBuffer) {
          handleIncomingBinaryChunk(fromId, 'rtc', ev.data);
        }
      };

      dc.onerror = () => {
        failTransferIfActive(transferId, 'rtc', 'Соединение прервано');
      };
    },
    [
      clearAcceptRetries,
      clearDirectFallback,
      detectRouteLabel,
      failTransferIfActive,
      handleIncomingBinaryChunk,
      handleIncomingReceiverProto,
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
          void streamFilesUnified(transferId, toId, files, 'bc');
        } else {
          void streamFilesUnified(transferId, toId, files, 'relay');
        }
      };

      const rtcConfig = await loadRtcConfiguration();
      if (cancelledTransfersRef.current.has(transferId) || unmountedRef.current) return;

      let pc: RTCPeerConnection;
      try {
        pc = new RTCPeerConnection(rtcConfig);
      } catch {
        triggerFallback();
        return;
      }
      pcMapRef.current.set(transferId, pc);

      // Longer ICE timeout (12s) on real mobile/NAT networks; fast (2.5s) on same-browser tabs
      fallbackTimer = window.setTimeout(
        triggerFallback,
        peerSource === 'local-tab' ? 2500 : 12_000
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
        } else if (
          opened &&
          (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') &&
          !completedTransfersRef.current.has(transferId) &&
          !cancelledTransfersRef.current.has(transferId)
        ) {
          // Mid-transfer drop: automatically resume over MQTT relay
          cleanupPeerConnection(transferId);
          void streamFilesUnified(transferId, toId, files, 'relay');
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
          void streamFilesUnified(transferId, toId, files, 'rtc', pc);
        };

        dc.onmessage = (ev) => {
          if (typeof ev.data === 'string') {
            try {
              const proto = JSON.parse(ev.data) as FileProtocolMessage;
              handleIncomingSenderProto(transferId, proto);
            } catch {
              // Ignore
            }
          }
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
    [cleanupPeerConnection, deviceId, handleIncomingSenderProto, sendToTarget, streamFilesUnified]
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
    async (req: PendingIncomingRequest) => {
      if (
        cancelledTransfersRef.current.has(req.transferId) ||
        completedTransfersRef.current.has(req.transferId)
      ) {
        return;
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

      if (!pcMapRef.current.has(req.transferId)) {
        try {
          const rtcConfig = await loadRtcConfiguration();
          if (
            unmountedRef.current ||
            cancelledTransfersRef.current.has(req.transferId) ||
            completedTransfersRef.current.has(req.transferId) ||
            activeTransportRef.current.has(req.transferId)
          ) {
            return;
          }
          if (!pcMapRef.current.has(req.transferId)) {
            const pc = new RTCPeerConnection(rtcConfig);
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
              setupReceiverDataChannel(req.transferId, ev.channel, pc, req.fromId);
            };
          }
        } catch {
          // WebRTC unavailable — relay/BroadcastChannel will still deliver
        }
      }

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
      receiverStateRef.current.forEach((entry) => {
        if (entry.ackTimer !== null) window.clearTimeout(entry.ackTimer);
      });
      receiverStateRef.current.clear();
      senderAckStateRef.current.forEach((st) => notifySenderWaiters(st));
      senderAckStateRef.current.clear();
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
          clearUnifiedReceiver(msg.transferId);
          cancelledTransfersRef.current.add(msg.transferId);
          const st = senderAckStateRef.current.get(msg.transferId);
          if (st) notifySenderWaiters(st);
          setIncomingRequest((curr) =>
            curr?.transferId === msg.transferId ? null : curr
          );
          updateTransfer(msg.transferId, (t) =>
            t.status === 'completed' ? t : { ...t, status: 'cancelled' }
          );
          cleanupPeerConnection(msg.transferId);
          return;
        }

        if (msg.kind === 'direct-transfer-accept') {
          clearRequestRetries(msg.transferId);
          if (activeTransportRef.current.has(msg.transferId)) return;
          const files = pendingSendFilesRef.current.get(msg.transferId);
          if (files) {
            void streamFilesUnified(msg.transferId, fromDeviceId, files, 'direct');
          }
          return;
        }

        if (msg.kind === 'direct-file-proto') {
          const { proto } = msg;
          if (
            proto.type === 'file-ack' ||
            proto.type === 'transfer-resume' ||
            proto.type === 'transfer-ack' ||
            proto.type === 'transfer-error'
          ) {
            handleIncomingSenderProto(msg.transferId, proto);
          } else {
            handleIncomingReceiverProto(msg.transferId, fromDeviceId, 'direct', proto);
          }
        }
      },
      onBinary: () => {
        // Legacy direct binary frames ignored — unified framing arrives on onRawBinary
      },
      onRawBinary: (fromDeviceId, data) => {
        handleIncomingBinaryChunk(fromDeviceId, 'direct', data);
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
    clearRequestRetries,
    clearUnifiedReceiver,
    deviceId,
    handleIncomingBinaryChunk,
    handleIncomingReceiverProto,
    handleIncomingSenderProto,
    platform,
    registerIncomingRequest,
    streamFilesUnified,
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
          clearUnifiedReceiver(msg.transferId);
          cancelledTransfersRef.current.add(msg.transferId);
          const st = senderAckStateRef.current.get(msg.transferId);
          if (st) notifySenderWaiters(st);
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

        if (msg.type === 'bc-chunk') {
          handleIncomingBinaryChunk(msg.fromId, 'bc', msg.data);
          return;
        }

        if (msg.type === 'file-proto') {
          if (msg.fromShortCode) {
            peerShortCodeMapRef.current.set(msg.fromId, msg.fromShortCode);
          }
          const { proto } = msg;
          if (
            proto.type === 'file-ack' ||
            proto.type === 'transfer-resume' ||
            proto.type === 'transfer-ack' ||
            proto.type === 'transfer-error'
          ) {
            handleIncomingSenderProto(msg.transferId, proto, clusterId);
          } else {
            const protoTransport: ActiveTransport =
              source === 'local-tab' ? 'bc' : 'relay';
            handleIncomingReceiverProto(
              msg.transferId,
              msg.fromId,
              protoTransport,
              proto,
              clusterId
            );
          }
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
    clearRequestRetries,
    clearUnifiedReceiver,
    deviceId,
    handleIncomingBinaryChunk,
    handleIncomingReceiverProto,
    handleIncomingSenderProto,
    platform,
    registerIncomingRequest,
    sendToTarget,
    startSenderWebRTC,
    updateTransfer,
  ]);

  // Poll real network diagnostics for the active peer / transfer / MQTT pool
  useEffect(() => {
    const timer = window.setInterval(async () => {
      if (unmountedRef.current) return;
      const sigDiag = signalingRef.current?.getDiagnostics();
      const peerId = selectedPeerIdRef.current;
      const directStats = peerId
        ? await directClientRef.current?.getConnectionStats(peerId)
        : null;
      const directReconnects = directClientRef.current?.getReconnectCount() ?? 0;

      // Active WebRTC DataChannel (transfer-scoped)
      let rtcStats: Awaited<ReturnType<typeof extractWebRtcStats>> | null = null;
      let dcBuffered: number | null = null;
      const firstPc = pcMapRef.current.values().next().value as RTCPeerConnection | undefined;
      if (firstPc) {
        rtcStats = await extractWebRtcStats(firstPc);
      }
      const firstDc = dcMapRef.current.values().next().value as RTCDataChannel | undefined;
      if (firstDc) {
        dcBuffered = firstDc.bufferedAmount;
      }

      const bestStats = rtcStats ?? directStats ?? null;
      const td = diagTransferRef.current;

      const transportLabel: NetworkDiagnostics['transport'] = td.transport
        ? td.transport === 'rtc'
          ? 'WebRTC'
          : td.transport === 'direct'
            ? 'PeerJS'
            : td.transport === 'bc'
              ? 'BroadcastChannel'
              : 'MQTT'
        : peerId && directClientRef.current?.hasDirectConnection(peerId)
          ? 'PeerJS'
          : sigDiag && sigDiag.connectedClusters.length > 0
            ? 'MQTT'
            : 'None';

      const connectionType: NetworkDiagnostics['connectionType'] =
        td.transport === 'bc'
          ? 'Local'
          : bestStats?.connectionType ?? 'N/A';

      setDiagnostics({
        transport: transportLabel,
        connectionType,
        iceState: firstPc?.iceConnectionState ?? bestStats?.iceState ?? 'N/A',
        rttMs: bestStats?.rttMs ?? sigDiag?.rttMs ?? null,
        avgRttMs: sigDiag?.avgRttMs ?? bestStats?.rttMs ?? null,
        packetLossPct: bestStats?.packetLossPct ?? null,
        skippedFrames: 0,
        bufferedAmountBytes: dcBuffered,
        reconnectCount: (sigDiag?.reconnectCount ?? 0) + directReconnects,
        sendSpeedBps: td.sendSpeedBps,
        recvSpeedBps: td.recvSpeedBps,
        chunksSent: td.chunksSent,
        chunksAcked: td.chunksAcked,
        chunksTotal: td.chunksTotal,
        transferStatus: td.status,
      });
    }, 1000);

    return () => window.clearInterval(timer);
  }, []);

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
    clearUnifiedReceiver(transferId);
    cleanupPeerConnection(transferId);
    pendingSendFilesRef.current.delete(transferId);
    const st = senderAckStateRef.current.get(transferId);
    if (st) notifySenderWaiters(st);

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
          className="text-2xl font-semibold text-[#F3F4F3] sm:text-3xl"
          style={{ textWrap: 'balance' }}
        >
          Передача файлов
        </h1>

        <div className="flex items-center gap-2 text-xs text-[#A7ADB3]">
          <Wifi
            className={`h-4 w-4 ${
              networkConnected
                ? 'text-emerald-400'
                : brokerStatus === 'connecting'
                ? 'text-amber-400'
                : 'text-[#858E97]'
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
          className="rounded-xl border border-[#A7C3FF]/50 bg-[#212830] p-5"
        >
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <p id="incoming-title" className="text-base font-semibold text-[#F3F4F3]">
                Входящий запрос передачи от «{incomingRequest.fromName}»
              </p>
              <p id="incoming-desc" className="text-sm text-[#BCC4C9] tabular-nums">
                Файлов: {incomingRequest.files.length} · Общий размер:{' '}
                {formatBytes(incomingRequest.totalSize)}
              </p>
              <p className="text-xs text-[#A7ADB3]">
                {incomingRequest.files.map((f) => f.name).join(', ')}
              </p>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={handleDeclineIncoming}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-[#101214] px-4 py-2 text-xs font-medium text-[#E5E8E8] transition-colors hover:bg-white/[0.08] whitespace-nowrap shrink-0"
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
      <div className="grid grid-cols-1 gap-4 rounded-xl border border-white/[0.11] bg-[#181B1E] p-5 lg:grid-cols-12">
        <div className="lg:col-span-6">
          <label
            htmlFor="p2p-device-name"
            className="mb-1.5 block text-xs font-medium text-[#A7ADB3]"
          >
            Имя этого устройства ({platform})
          </label>
          <input
            id="p2p-device-name"
            type="text"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            maxLength={32}
            className="w-full rounded-lg border border-white/[0.14] bg-[#101214] px-3.5 py-2 text-sm text-[#F3F4F3] focus:border-[#A7C3FF] focus:outline-none"
          />
        </div>

        {/* 1-Step Direct Connect by 4-digit code or QR */}
        <form onSubmit={handleConnectByCode} className="flex items-end gap-2 lg:col-span-6">
          <div className="flex-1">
            <label
              htmlFor="p2p-direct-code"
              className="mb-1.5 block text-xs font-medium text-[#A7ADB3]"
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
              className="w-full rounded-lg border border-white/[0.14] bg-[#101214] px-3.5 py-2 font-mono text-sm text-[#F3F4F3] placeholder:font-sans placeholder:text-[#858E97] focus:border-[#A7C3FF] focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={connectCodeInput.length < 4}
            className="rounded-lg bg-[#A7C3FF] px-4 py-2 text-sm font-medium text-[#172131] transition-colors hover:bg-[#D3E1FF] disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            Подключить
          </button>
        </form>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.06] pt-3 lg:col-span-12">
          <div className="flex flex-wrap items-center gap-3 text-xs text-[#A7ADB3]">
            <span>
              Код этого устройства: <strong className="font-mono text-sm text-[#F3F4F3]">{shortCode}</strong>
            </span>
            <button
              type="button"
              onClick={() => setShowQrBox((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.14] bg-[#101214] px-2.5 py-1.5 text-xs font-medium text-[#E5E8E8] transition-colors hover:bg-white/[0.06]"
            >
              <QrCode className="h-3.5 w-3.5" />
              {showQrBox ? 'Скрыть QR' : 'QR для телефона'}
            </button>
            <button
              type="button"
              onClick={handleCopyConnectLink}
              className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.14] bg-[#101214] px-2.5 py-1.5 text-xs font-medium text-[#E5E8E8] transition-colors hover:bg-white/[0.06]"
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
                  : 'text-[#A7ADB3]'
              }`}
            >
              {connectFeedback.text}
            </p>
          )}
        </div>

        {showQrBox && connectQrSvg && (
          <div className="flex flex-col items-center gap-4 rounded-lg border border-white/[0.08] bg-[#101214] p-4 sm:flex-row lg:col-span-12">
            <div
              className="h-32 w-32 shrink-0 overflow-hidden rounded-lg bg-white p-1"
              dangerouslySetInnerHTML={{ __html: connectQrSvg }}
            />
            <p className="text-center text-sm font-medium text-[#F3F4F3] sm:text-left">
              Отсканируйте камерой телефона для подключения в 1 шаг
            </p>
          </div>
        )}
      </div>

      {/* Main 2-column Workspace: Device List + File Dropzone */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Devices */}
        <div className="rounded-xl border border-white/[0.11] bg-[#181B1E] p-5 lg:col-span-5">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="text-base font-semibold text-[#F3F4F3] tabular-nums">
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
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/[0.08] text-[#A7ADB3] transition-colors hover:bg-white/[0.06] hover:text-white"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          </div>

          {peers.length === 0 ? (
            <div className="rounded-lg border border-dashed border-white/[0.14] bg-[#101214]/60 px-4 py-10 text-center">
              <p className="text-sm font-medium text-[#BCC4C9]">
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
                        ? 'border-[#A7C3FF] bg-[#A7C3FF]/10'
                        : 'border-white/[0.08] bg-[#101214] hover:border-white/[0.18]'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      {isMobile ? (
                        <Smartphone className="h-4 w-4 shrink-0 text-[#A7ADB3]" aria-hidden="true" />
                      ) : (
                        <Laptop className="h-4 w-4 shrink-0 text-[#A7ADB3]" aria-hidden="true" />
                      )}
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-[#F3F4F3]">
                          {peer.name}
                        </p>
                        <p className="text-xs text-[#A7ADB3]">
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
                    <span className="ml-2 text-xs font-medium text-[#A7C3FF] shrink-0">
                      {isSelected ? 'Выбрано' : 'Выбрать'}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: File Picker & Send Action */}
        <div className="flex flex-col justify-between rounded-xl border border-white/[0.11] bg-[#181B1E] p-5 lg:col-span-7">
          <div>
            <h2 className="mb-3 text-base font-semibold text-[#F3F4F3]">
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
                  ? 'border-[#A7C3FF] bg-[#A7C3FF]/10'
                  : 'border-white/[0.14] bg-[#101214]/60'
              }`}
            >
              <UploadCloud className="mb-2.5 h-7 w-7 text-[#858E97]" aria-hidden="true" />
              <p className="text-sm text-[#E5E8E8]">
                Перетащите файлы сюда или выберите с устройства
              </p>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="mt-3 rounded-lg border border-white/[0.12] bg-[#181B1E] px-4 py-2 text-xs font-medium text-[#F3F4F3] transition-colors hover:bg-white/[0.06]"
              >
                Выбрать файлы
              </button>
            </div>

            {selectedFiles.length > 0 && (
              <ul className="mt-4 max-h-48 space-y-2 overflow-y-auto pr-1">
                {selectedFiles.map((file, idx) => (
                  <li
                    key={`${file.name}-${idx}`}
                    className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-[#101214] px-3 py-2 text-sm"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <FileIcon className="h-4 w-4 shrink-0 text-[#858E97]" aria-hidden="true" />
                      <span className="truncate text-[#E5E8E8]">{file.name}</span>
                      <span className="shrink-0 font-mono text-xs text-[#858E97]">
                        {formatBytes(file.size)}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedFiles((prev) => prev.filter((_, i) => i !== idx))
                      }
                      aria-label={`Убрать файл '${file.name}'`}
                      className="ml-2 inline-flex h-7 w-7 items-center justify-center rounded text-[#858E97] hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.06] pt-4">
            <p className="text-xs text-[#A7ADB3] tabular-nums">
              {selectedFiles.length > 0
                ? `Выбрано файлов: ${selectedFiles.length} · ${formatBytes(totalSelectedBytes)}`
                : 'Сначала выберите файлы и получателя слева'}
            </p>
            <button
              type="button"
              disabled={!selectedPeerId || selectedFiles.length === 0}
              onClick={handleSendTransferRequest}
              className="inline-flex items-center gap-2 rounded-lg bg-[#A7C3FF] px-5 py-2.5 text-xs font-semibold text-[#172131] transition-colors hover:bg-[#D3E1FF] disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Send className="h-3.5 w-3.5" />
              Отправить запрос
            </button>
          </div>
        </div>
      </div>

      {/* Transfers History & Progress */}
      {transfers.length > 0 && (
        <div className="space-y-3 rounded-xl border border-white/[0.11] bg-[#181B1E] p-5">
          <h2 className="text-base font-semibold text-[#F3F4F3]">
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
                  className="rounded-lg border border-white/[0.08] bg-[#101214] p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-sm font-medium text-[#F3F4F3]">
                        {tr.direction === 'send' ? 'Отправка → ' : 'Приём ← '}
                        {tr.peerName}
                      </p>
                      <p className="text-xs text-[#A7ADB3] tabular-nums">
                        {tr.files.map((f) => f.name).join(', ')} · {formatBytes(tr.totalSize)}
                        {tr.routeLabel ? ` · ${tr.routeLabel}` : ''}
                      </p>
                    </div>

                    <div className="text-right text-xs tabular-nums">
                      {tr.status === 'awaiting-confirmation' && (
                        <span className="text-amber-400">Ожидание подтверждения...</span>
                      )}
                      {tr.status === 'connecting' && (
                        <span className="text-[#A7C3FF]">Установка канала...</span>
                      )}
                      {tr.status === 'transferring' && (
                        <span className="font-mono text-[#E5E8E8]">
                          {pct}% · {formatSpeed(tr.speedBps)}
                        </span>
                      )}
                      {tr.status === 'verifying' && (
                        <span className="text-amber-400">Проверка целостности...</span>
                      )}
                      {tr.status === 'completed' && (
                        <span className="text-emerald-400">Завершено (100%)</span>
                      )}
                      {tr.status === 'declined' && (
                        <span className="text-rose-400">Отклонено получателем</span>
                      )}
                      {tr.status === 'cancelled' && (
                        <span className="text-[#A7ADB3]">Отменено</span>
                      )}
                      {tr.status === 'error' && (
                        <span className="text-rose-400">{tr.errorMessage || 'Ошибка'}</span>
                      )}
                    </div>
                  </div>

                  {(tr.status === 'transferring' ||
                    tr.status === 'verifying' ||
                    tr.status === 'completed') && (
                    <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
                      <div
                        className={`h-full transition-all ${
                          tr.status === 'completed'
                            ? 'bg-emerald-500'
                            : tr.status === 'verifying'
                              ? 'bg-amber-400'
                              : 'bg-[#A7C3FF]'
                        }`}
                        style={{ width: `${tr.status === 'verifying' ? 100 : pct}%` }}
                      />
                    </div>
                  )}

                  {(tr.status === 'awaiting-confirmation' ||
                    tr.status === 'connecting' ||
                    tr.status === 'transferring' ||
                    tr.status === 'verifying') &&
                    tr.direction === 'send' && (
                      <div className="mt-3 flex justify-end">
                        <button
                          type="button"
                          onClick={() => handleCancelTransfer(tr.id)}
                          className="text-xs text-[#A7ADB3] hover:text-white"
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

      <div className="mt-6 flex justify-end">
        <NetworkDiagnosticsPanel diagnostics={diagnostics} showTransferFields />
      </div>
    </section>
  );
};
