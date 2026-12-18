// Pure diagnostics helpers: rolling RTT average, sequence gap / loss tracking,
// bitrate formatting, and real RTCPeerConnection.getStats() extraction.

export class RollingRtt {
  private readonly samples: number[] = [];
  private lastRtt: number | null = null;

  constructor(private readonly maxSamples = 20) {}

  add(rttMs: number): void {
    if (!Number.isFinite(rttMs) || rttMs < 0 || rttMs > 60_000) return;
    this.lastRtt = Math.round(rttMs);
    this.samples.push(this.lastRtt);
    if (this.samples.length > this.maxSamples) {
      this.samples.shift();
    }
  }

  getLast(): number | null {
    return this.lastRtt;
  }

  getAverage(): number | null {
    if (this.samples.length === 0) return null;
    const sum = this.samples.reduce((acc, v) => acc + v, 0);
    return Math.round(sum / this.samples.length);
  }

  reset(): void {
    this.samples.length = 0;
    this.lastRtt = null;
  }
}

export class SequenceGapTracker {
  private lastSeq: number | null = null;
  private received = 0;
  private skipped = 0;
  private stale = 0;

  record(seq: number, ts?: number, lastTs?: number): { accept: boolean; gap: number } {
    if (!Number.isFinite(seq) || seq < 0) return { accept: true, gap: 0 };

    if (this.lastSeq === null) {
      this.lastSeq = seq;
      this.received += 1;
      return { accept: true, gap: 0 };
    }

    if (seq <= this.lastSeq) {
      this.stale += 1;
      return { accept: false, gap: 0 };
    }

    if (typeof ts === 'number' && typeof lastTs === 'number' && ts < lastTs - 5000) {
      // Clock drifted significantly backwards — ignore stale frame unless seq is far ahead
      if (seq - this.lastSeq < 50) {
        this.stale += 1;
        return { accept: false, gap: 0 };
      }
    }

    const gap = Math.max(0, seq - this.lastSeq - 1);
    this.skipped += gap;
    this.received += 1;
    this.lastSeq = seq;
    return { accept: true, gap };
  }

  getSkipped(): number {
    return this.skipped;
  }

  getStale(): number {
    return this.stale;
  }

  getLossPct(): number | null {
    const expected = this.received + this.skipped;
    if (expected === 0) return null;
    return Math.round((this.skipped / expected) * 1000) / 10;
  }

  reset(): void {
    this.lastSeq = null;
    this.received = 0;
    this.skipped = 0;
    this.stale = 0;
  }
}

export interface WebRtcStatsSnapshot {
  rttMs: number | null;
  connectionType: 'Direct' | 'Relay' | 'N/A';
  iceState: RTCIceConnectionState | 'N/A';
  bytesSent: number | null;
  bytesReceived: number | null;
  packetLossPct: number | null;
}

export async function extractWebRtcStats(
  pc: RTCPeerConnection | null | undefined,
): Promise<WebRtcStatsSnapshot> {
  if (!pc) {
    return {
      rttMs: null,
      connectionType: 'N/A',
      iceState: 'N/A',
      bytesSent: null,
      bytesReceived: null,
      packetLossPct: null,
    };
  }

  const iceState: RTCIceConnectionState | 'N/A' = pc.iceConnectionState || 'N/A';
  let rttMs: number | null = null;
  let connectionType: 'Direct' | 'Relay' | 'N/A' = 'N/A';
  let bytesSent: number | null = null;
  let bytesReceived: number | null = null;
  let packetLossPct: number | null = null;

  try {
    const report = await pc.getStats();
    const candidates = new Map<string, { candidateType?: string }>();
    let selectedPair: Record<string, unknown> | null = null;

    report.forEach((stat) => {
      const s = stat as unknown as Record<string, unknown>;
      if (s.type === 'local-candidate' || s.type === 'remote-candidate') {
        candidates.set(String(s.id), { candidateType: typeof s.candidateType === 'string' ? s.candidateType : undefined });
      } else if (s.type === 'candidate-pair') {
        if (s.selected === true || s.nominated === true || s.state === 'succeeded') {
          if (!selectedPair || s.selected === true) {
            selectedPair = s;
          }
        }
      } else if (s.type === 'transport' && typeof s.selectedCandidatePairId === 'string') {
        const pairStat = report.get(s.selectedCandidatePairId) as unknown as Record<string, unknown> | undefined;
        if (pairStat) selectedPair = pairStat;
      } else if (s.type === 'data-channel') {
        if (typeof s.bytesSent === 'number') bytesSent = (bytesSent ?? 0) + s.bytesSent;
        if (typeof s.bytesReceived === 'number') bytesReceived = (bytesReceived ?? 0) + s.bytesReceived;
      } else if (s.type === 'inbound-rtp' && typeof s.packetsLost === 'number' && typeof s.packetsReceived === 'number') {
        const total = s.packetsLost + s.packetsReceived;
        if (total > 0) packetLossPct = Math.round((Math.max(0, s.packetsLost) / total) * 1000) / 10;
      }
    });

    if (selectedPair) {
      const pair = selectedPair as Record<string, unknown>;
      if (typeof pair.currentRoundTripTime === 'number' && Number.isFinite(pair.currentRoundTripTime)) {
        rttMs = Math.round(pair.currentRoundTripTime * 1000);
      }
      if (bytesSent === null && typeof pair.bytesSent === 'number') bytesSent = pair.bytesSent;
      if (bytesReceived === null && typeof pair.bytesReceived === 'number') bytesReceived = pair.bytesReceived;
      const localCand = typeof pair.localCandidateId === 'string' ? candidates.get(pair.localCandidateId) : undefined;
      const remoteCand = typeof pair.remoteCandidateId === 'string' ? candidates.get(pair.remoteCandidateId) : undefined;
      if (localCand?.candidateType === 'relay' || remoteCand?.candidateType === 'relay') {
        connectionType = 'Relay';
      } else if (localCand?.candidateType || remoteCand?.candidateType) {
        connectionType = 'Direct';
      }
    }
  } catch {
    // getStats() may throw if the peer connection was closed concurrently.
  }

  return { rttMs, connectionType, iceState, bytesSent, bytesReceived, packetLossPct };
}

export function formatSpeedBps(bps: number | null | undefined): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps) || bps < 0) return 'N/A';
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

export function formatBytesCompact(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return 'N/A';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
