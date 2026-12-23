import React, { useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import { renderQrPreview, type PreviewRequest } from '../utils/qrPreview';
import { Check, Copy, Download, QrCode } from 'lucide-react';
import {
  buildQrPayload,
  contrastRatioHex,
  QrDataType,
  QrErrorLevel,
  QrPayloadFields,
} from '../utils/qr';

const MODE_LABELS: Array<{ id: QrDataType; label: string }> = [
  { id: 'url', label: 'Ссылка' },
  { id: 'text', label: 'Текст' },
  { id: 'wifi', label: 'Wi-Fi' },
  { id: 'email', label: 'E-mail' },
];

const COLOR_PRESETS = [
  { name: 'Классика', fg: '#090A0F', bg: '#FFFFFF' },
  { name: 'Тёмный', fg: '#F8FAFC', bg: '#12151C' },
  { name: 'Индиго', fg: '#312E81', bg: '#F8FAFC' },
];

export const QrGeneratorSection: React.FC = () => {
  const [mode, setMode] = useState<QrDataType>('url');
  const [fields, setFields] = useState<QrPayloadFields>({
    url: 'https://github.com',
    text: '',
    wifiSsid: '',
    wifiPassword: '',
    wifiEncryption: 'WPA',
    wifiHidden: false,
    emailAddress: '',
    emailSubject: '',
    emailBody: '',
  });

  const [size, setSize] = useState<number>(280);
  const [errorLevel, setErrorLevel] = useState<QrErrorLevel>('M');
  const [fgColor, setFgColor] = useState<string>('#090A0F');
  const [bgColor, setBgColor] = useState<string>('#FFFFFF');
  const [margin, setMargin] = useState<number>(2);

  const [preview, setPreview] = useState<{ request: PreviewRequest; svg: string; error: string } | null>(null);
  const [failedPng, setFailedPng] = useState<{ request: PreviewRequest; size: number } | null>(null);
  const [copiedText, setCopiedText] = useState(false);

  const { payload, error: inputError } = useMemo(
    () => buildQrPayload(mode, fields),
    [mode, fields]
  );

  const contrastRatio = useMemo(
    () => contrastRatioHex(fgColor, bgColor),
    [fgColor, bgColor]
  );

  const request = useMemo<PreviewRequest>(() => ({
    payload, errorCorrectionLevel: errorLevel, margin, color: { dark: fgColor, light: bgColor },
  }), [payload, errorLevel, margin, fgColor, bgColor]);
  const current = preview?.request === request ? preview : null;
  const svgMarkup = current?.svg || '';
  const error = inputError || current?.error;

  useEffect(() => {
    if (!request.payload) return;
    let active = true;
    renderQrPreview(request).then(result => {
      if (active) setPreview({ request, ...result });
    });
    return () => { active = false; };
  }, [request]);

  const handleDownloadSvg = () => {
    if (!svgMarkup) return;
    const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'qrcode.svg';
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadPng = async () => {
    if (!svgMarkup) return;
    try {
      const canvas = document.createElement('canvas');
      await QRCode.toCanvas(canvas, payload, {
        width: size,
        errorCorrectionLevel: errorLevel,
        margin,
        color: {
          dark: fgColor,
          light: bgColor,
        },
      });
      const url = canvas.toDataURL('image/png');
      const link = document.createElement('a');
      link.href = url;
      link.download = `qrcode-${size}px.png`;
      link.click();
      setFailedPng(null);
    } catch {
      setFailedPng({request, size});
    }
  };

  const handleCopyPayload = async () => {
    if (!payload) return;
    try {
      await navigator.clipboard.writeText(payload);
      setCopiedText(true);
      window.setTimeout(() => setCopiedText(false), 1800);
    } catch {
      // Ignore
    }
  };

  return (
    <section aria-labelledby="qr-heading" className="space-y-6">
      <div className="border-b border-white/[0.08] pb-5">
        <h1
          id="qr-heading"
          className="text-2xl font-semibold text-[#F3F4F3] sm:text-3xl"
          style={{ textWrap: 'balance' }}
        >
          Генератор QR-кодов
        </h1>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Data & Customization */}
        <div className="space-y-6 rounded-xl border border-white/[0.11] bg-[#181B1E] p-5 sm:p-6 lg:col-span-7">
          <div>
            <span className="mb-2 block text-xs font-medium text-[#A7ADB3]">
              Тип данных
            </span>
            <div
              className="inline-flex flex-wrap gap-1 rounded-lg border border-white/[0.08] bg-[#101214] p-1"
              role="tablist"
              aria-label="Тип содержимого QR-кода"
            >
              {MODE_LABELS.map((item) => {
                const active = mode === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setMode(item.id)}
                    className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                      active
                        ? 'bg-[#A7C3FF] text-[#172131]'
                        : 'text-[#A7ADB3] hover:text-[#F3F4F3]'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>

          {mode === 'url' && (
            <div>
              <label htmlFor="qr-url-input" className="mb-1.5 block text-sm font-medium text-[#E5E8E8]">
                URL-адрес
              </label>
              <input
                id="qr-url-input"
                type="url"
                value={fields.url}
                onChange={(e) => setFields((f) => ({ ...f, url: e.target.value }))}
                placeholder="https://example.com"
                className="w-full rounded-lg border border-white/[0.14] bg-[#101214] px-3.5 py-2.5 font-mono text-sm text-[#F3F4F3] placeholder:text-[#858E97] focus:border-[#A7C3FF] focus:outline-none"
              />
            </div>
          )}

          {mode === 'text' && (
            <div>
              <label htmlFor="qr-text-input" className="mb-1.5 block text-sm font-medium text-[#E5E8E8]">
                Произвольный текст
              </label>
              <textarea
                id="qr-text-input"
                rows={4}
                value={fields.text}
                onChange={(e) => setFields((f) => ({ ...f, text: e.target.value }))}
                placeholder="Введите любой текст, ключ, заметку или JSON..."
                className="w-full rounded-lg border border-white/[0.14] bg-[#101214] px-3.5 py-2.5 text-sm text-[#F3F4F3] placeholder:text-[#858E97] focus:border-[#A7C3FF] focus:outline-none"
              />
            </div>
          )}

          {mode === 'wifi' && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label htmlFor="qr-wifi-ssid" className="mb-1.5 block text-sm font-medium text-[#E5E8E8]">
                  Имя сети (SSID)
                </label>
                <input
                  id="qr-wifi-ssid"
                  type="text"
                  value={fields.wifiSsid}
                  onChange={(e) => setFields((f) => ({ ...f, wifiSsid: e.target.value }))}
                  placeholder="MyHomeWiFi"
                  className="w-full rounded-lg border border-white/[0.14] bg-[#101214] px-3.5 py-2.5 text-sm text-[#F3F4F3] placeholder:text-[#858E97] focus:border-[#A7C3FF] focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="qr-wifi-enc" className="mb-1.5 block text-sm font-medium text-[#E5E8E8]">
                  Шифрование
                </label>
                <select
                  id="qr-wifi-enc"
                  value={fields.wifiEncryption}
                  onChange={(e) =>
                    setFields((f) => ({
                      ...f,
                      wifiEncryption: e.target.value as 'WPA' | 'WEP' | 'nopass',
                    }))
                  }
                  className="w-full rounded-lg border border-white/[0.14] bg-[#101214] px-3.5 py-2.5 text-sm text-[#F3F4F3] focus:border-[#A7C3FF] focus:outline-none"
                >
                  <option value="WPA">WPA / WPA2 / WPA3</option>
                  <option value="WEP">WEP</option>
                  <option value="nopass">Без пароля</option>
                </select>
              </div>
              <div>
                <label htmlFor="qr-wifi-pass" className="mb-1.5 block text-sm font-medium text-[#E5E8E8]">
                  Пароль
                </label>
                <input
                  id="qr-wifi-pass"
                  type="text"
                  disabled={fields.wifiEncryption === 'nopass'}
                  value={fields.wifiPassword}
                  onChange={(e) => setFields((f) => ({ ...f, wifiPassword: e.target.value }))}
                  placeholder="Пароль от сети"
                  className="w-full rounded-lg border border-white/[0.14] bg-[#101214] px-3.5 py-2.5 text-sm text-[#F3F4F3] placeholder:text-[#858E97] focus:border-[#A7C3FF] focus:outline-none disabled:opacity-40"
                />
              </div>
            </div>
          )}

          {mode === 'email' && (
            <div className="space-y-4">
              <div>
                <label htmlFor="qr-email-addr" className="mb-1.5 block text-sm font-medium text-[#E5E8E8]">
                  Адрес получателя
                </label>
                <input
                  id="qr-email-addr"
                  type="email"
                  value={fields.emailAddress}
                  onChange={(e) => setFields((f) => ({ ...f, emailAddress: e.target.value }))}
                  placeholder="name@example.com"
                  className="w-full rounded-lg border border-white/[0.14] bg-[#101214] px-3.5 py-2.5 text-sm text-[#F3F4F3] placeholder:text-[#858E97] focus:border-[#A7C3FF] focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="qr-email-subj" className="mb-1.5 block text-sm font-medium text-[#E5E8E8]">
                  Тема (необязательно)
                </label>
                <input
                  id="qr-email-subj"
                  type="text"
                  value={fields.emailSubject}
                  onChange={(e) => setFields((f) => ({ ...f, emailSubject: e.target.value }))}
                  className="w-full rounded-lg border border-white/[0.14] bg-[#101214] px-3.5 py-2.5 text-sm text-[#F3F4F3] focus:border-[#A7C3FF] focus:outline-none"
                />
              </div>
            </div>
          )}

          {/* Styling & Technical Options */}
          <div className="space-y-4 border-t border-white/[0.08] pt-5">
            <h2 className="text-sm font-semibold text-[#F3F4F3]">Параметры генерации</h2>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div>
                <label htmlFor="qr-size" className="mb-1.5 block text-xs font-medium text-[#A7ADB3]">
                  Размер PNG
                </label>
                <select
                  id="qr-size"
                  value={size}
                  onChange={(e) => setSize(Number(e.target.value))}
                  className="w-full rounded-lg border border-white/[0.14] bg-[#101214] px-3 py-2 text-sm text-[#F3F4F3] tabular-nums focus:border-[#A7C3FF] focus:outline-none"
                >
                  <option value={200}>200 × 200 px</option>
                  <option value={280}>280 × 280 px</option>
                  <option value={400}>400 × 400 px</option>
                  <option value={640}>640 × 640 px</option>
                </select>
              </div>

              <div>
                <label htmlFor="qr-ecl" className="mb-1.5 block text-xs font-medium text-[#A7ADB3]">
                  Коррекция ошибок
                </label>
                <select
                  id="qr-ecl"
                  value={errorLevel}
                  onChange={(e) => setErrorLevel(e.target.value as QrErrorLevel)}
                  className="w-full rounded-lg border border-white/[0.14] bg-[#101214] px-3 py-2 text-sm text-[#F3F4F3] focus:border-[#A7C3FF] focus:outline-none"
                >
                  <option value="L">L (7%)</option>
                  <option value="M">M (15%)</option>
                  <option value="Q">Q (25%)</option>
                  <option value="H">H (30%)</option>
                </select>
              </div>

              <div>
                <label htmlFor="qr-margin" className="mb-1.5 block text-xs font-medium text-[#A7ADB3]">
                  Отступ (рамка)
                </label>
                <select
                  id="qr-margin"
                  value={margin}
                  onChange={(e) => setMargin(Number(e.target.value))}
                  className="w-full rounded-lg border border-white/[0.14] bg-[#101214] px-3 py-2 text-sm text-[#F3F4F3] tabular-nums focus:border-[#A7C3FF] focus:outline-none"
                >
                  <option value={1}>1 модуль</option>
                  <option value={2}>2 модуля</option>
                  <option value={4}>4 модуля</option>
                </select>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-4">
                <label className="flex items-center gap-2 text-xs text-[#BCC4C9]">
                  <span>Цвет кода</span>
                  <input
                    type="color"
                    value={fgColor}
                    onChange={(e) => setFgColor(e.target.value)}
                    aria-label="Цвет QR-кода"
                    className="h-8 w-10 cursor-pointer rounded border border-white/[0.12] bg-transparent p-0.5"
                  />
                </label>
                <label className="flex items-center gap-2 text-xs text-[#BCC4C9]">
                  <span>Фон</span>
                  <input
                    type="color"
                    value={bgColor}
                    onChange={(e) => setBgColor(e.target.value)}
                    aria-label="Цвет фона QR-кода"
                    className="h-8 w-10 cursor-pointer rounded border border-white/[0.12] bg-transparent p-0.5"
                  />
                </label>
              </div>

              <div className="flex items-center gap-1.5">
                {COLOR_PRESETS.map((preset) => (
                  <button
                    key={preset.name}
                    type="button"
                    onClick={() => {
                      setFgColor(preset.fg);
                      setBgColor(preset.bg);
                    }}
                    className="rounded-md border border-white/[0.08] bg-[#101214] px-2.5 py-1.5 text-xs text-[#BCC4C9] transition-colors hover:border-white/[0.2] hover:text-white"
                  >
                    {preset.name}
                  </button>
                ))}
              </div>
            </div>

            {contrastRatio < 3.0 && (
              <p className="text-xs text-amber-400" role="status">
                Низкий контраст между кодом и фоном ({contrastRatio.toFixed(1)}:1) — камера может плохо считывать код.
              </p>
            )}
          </div>
        </div>

        {/* Right: Preview & Export */}
        <div className="flex flex-col justify-between rounded-xl border border-white/[0.11] bg-[#181B1E] p-5 sm:p-6 lg:col-span-5">
          <div>
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-base font-semibold text-[#F3F4F3]">Предпросмотр</h2>
              {payload && (
                <span className="font-mono text-xs text-[#A7ADB3]">
                  {payload.length} симв.
                </span>
              )}
            </div>

            <div
              className="flex min-h-[280px] items-center justify-center rounded-xl border border-white/[0.11] bg-[#101214] p-6"
              data-testid="qr-preview-box"
            >
              {svgMarkup && !error ? (
                <div
                  className="h-56 w-56 overflow-hidden rounded-lg"
                  dangerouslySetInnerHTML={{ __html: svgMarkup }}
                />
              ) : (
                <div className="flex flex-col items-center gap-2 text-center text-[#858E97]">
                  <QrCode className="h-10 w-10" aria-hidden="true" />
                  <p className="text-sm" role="status">{error || (payload ? 'Создаём QR-код…' : 'Заполните данные слева')}</p>
                </div>
              )}
            </div>

            {payload && (
              <div className="mt-4 flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-[#101214] px-3 py-2">
                <span className="truncate font-mono text-xs text-[#A7ADB3]">
                  {payload}
                </span>
                <button
                  type="button"
                  onClick={handleCopyPayload}
                  aria-label="Скопировать закодированные данные"
                  className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-[#BCC4C9] hover:text-white"
                >
                  {copiedText ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                      Скопировано
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      Копировать
                    </>
                  )}
                </button>
              </div>
            )}
          </div>

          {failedPng?.request === request && failedPng.size === size && (
            <p role="alert" className="mt-3 text-sm text-amber-400">Не удалось сохранить PNG. Попробуйте ещё раз или скачайте SVG.</p>
          )}
          <div className="mt-5 grid grid-cols-2 gap-3 border-t border-white/[0.06] pt-4">
            <button
              type="button"
              disabled={!svgMarkup}
              onClick={handleDownloadPng}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#A7C3FF] px-4 py-2.5 text-xs font-semibold text-[#172131] transition-colors hover:bg-[#D3E1FF] disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" />
              Скачать PNG
            </button>
            <button
              type="button"
              disabled={!svgMarkup}
              onClick={handleDownloadSvg}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-white/[0.14] bg-[#101214] px-4 py-2.5 text-xs font-medium text-[#E5E8E8] transition-colors hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" />
              Скачать SVG
            </button>
          </div>
        </div>
      </div>
    </section>
  );
};
