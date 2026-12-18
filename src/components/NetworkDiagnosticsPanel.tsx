import React, { useState } from 'react';
import { Activity, ChevronDown, ChevronUp } from 'lucide-react';
import { getTurnStatus, NetworkDiagnostics } from '../config/network';
import { formatBytesCompact, formatSpeedBps } from '../utils/diagnostics';

interface NetworkDiagnosticsPanelProps {
  diagnostics: NetworkDiagnostics;
  title?: string;
  compact?: boolean;
  defaultOpen?: boolean;
  showTransferFields?: boolean;
}

const TURN_STATUS_LABELS: Record<ReturnType<typeof getTurnStatus>, string> = {
  loaded: 'OK',
  configured: 'Ожидание',
  error: 'Ошибка',
  none: 'Не задан',
};

export const NetworkDiagnosticsPanel: React.FC<NetworkDiagnosticsPanelProps> = ({
  diagnostics,
  title = 'Диагностика сети',
  compact = false,
  defaultOpen = false,
  showTransferFields = false,
}) => {
  const [open, setOpen] = useState(defaultOpen);

  const rttLabel = diagnostics.rttMs !== null ? `${diagnostics.rttMs} мс` : 'N/A';
  const avgRttLabel = diagnostics.avgRttMs !== null ? `${diagnostics.avgRttMs} мс` : 'N/A';
  const lossLabel =
    diagnostics.packetLossPct !== null
      ? `${diagnostics.packetLossPct}%`
      : diagnostics.skippedFrames !== null
      ? `${diagnostics.skippedFrames}`
      : 'N/A';
  const skippedLabel =
    diagnostics.skippedFrames !== null ? String(diagnostics.skippedFrames) : 'N/A';
  const bufferLabel =
    diagnostics.bufferedAmountBytes !== null
      ? formatBytesCompact(diagnostics.bufferedAmountBytes)
      : 'N/A';
  const chunksLabel =
    diagnostics.chunksTotal !== null && diagnostics.chunksTotal >= 0
      ? `${diagnostics.chunksSent ?? 0} / ${diagnostics.chunksAcked ?? 0} / ${diagnostics.chunksTotal}`
      : 'N/A';
  const turnLabel = TURN_STATUS_LABELS[getTurnStatus()];

  return (
    <div
      data-testid="network-diagnostics"
      className={`rounded-lg border border-zinc-800/90 bg-zinc-950/90 text-zinc-200 ${
        compact ? 'text-[11px] min-w-[290px]' : 'text-xs'
      }`}
    >
      <button
        type="button"
        data-testid="network-diagnostics-toggle"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-zinc-900/80 transition-colors rounded-lg"
      >
        <span className="flex items-center gap-1.5 text-zinc-300 font-medium">
          <Activity className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span>{title}</span>
        </span>
        <span className="flex items-center gap-2 text-zinc-400 font-mono">
          <span>{diagnostics.transport}</span>
          <span>{rttLabel}</span>
          {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </span>
      </button>

      {open && (
        <div
          data-testid="network-diagnostics-body"
          className="border-t border-zinc-800/80 px-3 py-2 grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1.5 font-mono"
        >
          <DiagRow label="Канал" value={diagnostics.transport} />
          <DiagRow label="Тип" value={diagnostics.connectionType} />
          <DiagRow label="ICE" value={diagnostics.iceState} />
          <DiagRow label="RTT" value={rttLabel} />
          <DiagRow label="Средн." value={avgRttLabel} />
          <DiagRow label="Потери" value={lossLabel} />
          <DiagRow label="Пропуски" value={skippedLabel} />
          <DiagRow label="Буфер" value={bufferLabel} />
          <DiagRow label="Повторы" value={String(diagnostics.reconnectCount)} />
          <DiagRow label="TURN" value={turnLabel} />
          {showTransferFields && (
            <>
              <DiagRow label="Отправка" value={formatSpeedBps(diagnostics.sendSpeedBps)} />
              <DiagRow label="Приём" value={formatSpeedBps(diagnostics.recvSpeedBps)} />
              <DiagRow label="Статус" value={diagnostics.transferStatus ?? 'N/A'} />
              <DiagRow label="Чанки (отпр/подтв/всего)" value={chunksLabel} className="col-span-2 sm:col-span-3" />
            </>
          )}
          {diagnostics.note && (
            <div className="col-span-2 sm:col-span-3 text-[10px] text-zinc-500 pt-0.5 font-sans">
              {diagnostics.note}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

const DiagRow: React.FC<{ label: string; value: string; className?: string }> = ({
  label,
  value,
  className = '',
}) => (
  <div className={`flex items-baseline justify-between gap-2 min-w-0 ${className}`}>
    <span className="text-zinc-500 font-sans whitespace-nowrap">{label}</span>
    <span className="text-zinc-100 shrink-0">{value}</span>
  </div>
);
