export type QrDataType = 'url' | 'text' | 'wifi' | 'email';
export type QrErrorLevel = 'L' | 'M' | 'Q' | 'H';

export interface QrPayloadFields {
  text: string;
  url: string;
  wifiSsid: string;
  wifiPassword: string;
  wifiEncryption: 'WPA' | 'WEP' | 'nopass';
  wifiHidden: boolean;
  emailAddress: string;
  emailSubject: string;
  emailBody: string;
}

function escapeWifiField(val: string): string {
  return val.replace(/([\\;,:"])/g, '\\$1');
}

export function buildQrPayload(
  mode: QrDataType,
  fields: QrPayloadFields
): { payload: string; error?: string } {
  switch (mode) {
    case 'text': {
      const trimmed = fields.text;
      if (!trimmed.trim()) {
        return { payload: '', error: 'Введите текст для кодирования' };
      }
      return { payload: trimmed };
    }
    case 'url': {
      const raw = fields.url.trim();
      if (!raw) {
        return { payload: '', error: 'Введите ссылку (URL)' };
      }
      const withProto =
        raw.startsWith('http://') || raw.startsWith('https://')
          ? raw
          : `https://${raw}`;
      return { payload: withProto };
    }
    case 'wifi': {
      const ssid = fields.wifiSsid.trim();
      if (!ssid) {
        return { payload: '', error: 'Укажите название Wi-Fi сети (SSID)' };
      }
      const enc = fields.wifiEncryption;
      const pass = enc === 'nopass' ? '' : escapeWifiField(fields.wifiPassword);
      const hidden = fields.wifiHidden ? 'H:true;' : '';
      return {
        payload: `WIFI:T:${enc};S:${escapeWifiField(ssid)};P:${pass};${hidden};`,
      };
    }
    case 'email': {
      const addr = fields.emailAddress.trim();
      if (!addr) {
        return { payload: '', error: 'Укажите адрес электронной почты' };
      }
      const params = new URLSearchParams();
      if (fields.emailSubject.trim()) params.set('subject', fields.emailSubject.trim());
      if (fields.emailBody.trim()) params.set('body', fields.emailBody.trim());
      const query = params.toString();
      return {
        payload: query ? `mailto:${addr}?${query}` : `mailto:${addr}`,
      };
    }
  }
}

function hexToRgb(hex: string): [number, number, number] | null {
  const clean = hex.replace('#', '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(rgb: [number, number, number]): number {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatioHex(fg: string, bg: string): number {
  const rgb1 = hexToRgb(fg);
  const rgb2 = hexToRgb(bg);
  if (!rgb1 || !rgb2) return 21;
  const l1 = relativeLuminance(rgb1);
  const l2 = relativeLuminance(rgb2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}
