import {
  FileDescriptor,
  FileProtocolMessage,
  ProtocolFileDescriptor,
  ResumeFileState,
  TransferStatus,
  computeTotalChunks,
  sanitizeFileName,
} from './p2pProtocol';

export type FileTransportKind = 'webrtc' | 'peerjs' | 'bc' | 'relay';

export interface OutgoingFilePlan {
  descriptors: ProtocolFileDescriptor[];
  totalSize: number;
  totalChunks: number;
  chunkSize: number;
}

export function buildOutgoingPlan(
  files: FileDescriptor[],
  chunkSize: number
): OutgoingFilePlan {
  const descriptors: ProtocolFileDescriptor[] = files.map((f, fileIndex) => ({
    fileIndex,
    name: sanitizeFileName(f.name),
    size: Math.max(0, f.size),
    type: f.type || 'application/octet-stream',
    chunkSize,
    totalChunks: computeTotalChunks(f.size, chunkSize),
  }));
  const totalSize = descriptors.reduce((sum, d) => sum + d.size, 0);
  const totalChunks = descriptors.reduce((sum, d) => sum + d.totalChunks, 0);
  return { descriptors, totalSize, totalChunks, chunkSize };
}

/**
 * Computes the list of chunk indices still needing to be sent for a file,
 * honoring both already-acknowledged chunks and an optional receiver resume state.
 */
export function computeRemainingChunkIndices(
  totalChunks: number,
  ackedChunks: ReadonlySet<number>,
  resumeState?: ResumeFileState
): number[] {
  if (totalChunks <= 0) return [];
  if (resumeState?.complete) return [];

  const remaining: number[] = [];
  if (resumeState && resumeState.missing.length > 0) {
    // If receiver reported explicit missing indices and no more are unaccounted for, prioritize them
    const missingSet = new Set(resumeState.missing);
    for (let i = 0; i < totalChunks; i++) {
      if (missingSet.has(i) && !ackedChunks.has(i)) {
        remaining.push(i);
      }
    }
    if (remaining.length > 0) return remaining;
  }

  for (let i = 0; i < totalChunks; i++) {
    if (!ackedChunks.has(i)) remaining.push(i);
  }
  return remaining;
}

export interface SenderTransferState {
  transferId: string;
  status: TransferStatus;
  totalChunks: number;
  sentChunks: number;
  ackedChunks: number;
  receivedTransferAck: boolean;
  verifiedBytes: number;
  error: string | null;
}

export function createSenderTransferState(
  transferId: string,
  totalChunks: number
): SenderTransferState {
  return {
    transferId,
    status: 'transferring',
    totalChunks,
    sentChunks: 0,
    ackedChunks: 0,
    receivedTransferAck: false,
    verifiedBytes: 0,
    error: null,
  };
}

/**
 * Pure state reducer guaranteeing the sender NEVER enters `completed`
 * until the receiver explicitly sends `transfer-ack` with `ok: true`.
 */
export function applySenderProtocolEvent(
  state: SenderTransferState,
  event:
    | { kind: 'all-chunks-sent' }
    | { kind: 'chunk-sent'; sentChunks: number }
    | { kind: 'file-ack'; ackedChunks: number }
    | { kind: 'protocol'; msg: FileProtocolMessage }
): SenderTransferState {
  if (state.status === 'cancelled' || state.status === 'declined') {
    return state;
  }

  if (event.kind === 'chunk-sent') {
    return {
      ...state,
      sentChunks: Math.max(state.sentChunks, event.sentChunks),
    };
  }

  if (event.kind === 'file-ack') {
    return {
      ...state,
      ackedChunks: Math.max(state.ackedChunks, Math.min(state.totalChunks, event.ackedChunks)),
    };
  }

  if (event.kind === 'all-chunks-sent') {
    if (state.receivedTransferAck) return state;
    // Stay in 'verifying' — NEVER mark 'completed' before receiver transfer-ack!
    return {
      ...state,
      status: 'verifying',
    };
  }

  const msg = event.msg;
  if (msg.transferId !== state.transferId) return state;

  if (msg.type === 'transfer-ack') {
    if (msg.ok) {
      return {
        ...state,
        status: 'completed',
        receivedTransferAck: true,
        verifiedBytes: msg.verifiedBytes,
        ackedChunks: state.totalChunks,
        error: null,
      };
    }
    return {
      ...state,
      status: 'error',
      receivedTransferAck: false,
      error: msg.error || 'Получатель не смог подтвердить целостность файлов',
    };
  }

  if (msg.type === 'transfer-cancel') {
    return {
      ...state,
      status: 'cancelled',
      error: msg.reason || 'Передача отменена получателем',
    };
  }

  if (msg.type === 'transfer-error' && !msg.recoverable) {
    return {
      ...state,
      status: 'error',
      error: msg.message,
    };
  }

  return state;
}

export function buildTransferStartMessage(
  transferId: string,
  plan: OutgoingFilePlan,
  transport: FileTransportKind
): FileProtocolMessage {
  return {
    type: 'transfer-start',
    transferId,
    files: plan.descriptors,
    totalSize: plan.totalSize,
    chunkSize: plan.chunkSize,
    transport,
  };
}
