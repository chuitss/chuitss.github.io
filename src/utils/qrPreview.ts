import QRCode from 'qrcode';
import type { QrErrorLevel } from './qr';

export interface PreviewRequest {
  payload: string;
  errorCorrectionLevel: QrErrorLevel;
  margin: number;
  color: { dark: string; light: string };
}

export async function renderQrPreview({payload, ...options}: PreviewRequest) {
  const capacityError = 'Слишком много данных для QR-кода. Сократите текст или снизьте уровень коррекции ошибок.';
  // Even an all-numeric QR at the lowest correction level cannot exceed 7089 digits.
  if (payload.length > 7089) return { svg: '', error: capacityError };
  try {
    return { svg: await QRCode.toString(payload, { ...options, type: 'svg' }), error: '' };
  } catch (reason) {
    return { svg: '', error: reason instanceof Error && /too big|cannot contain/i.test(reason.message)
      ? capacityError : 'Не удалось создать QR-код. Проверьте данные и попробуйте ещё раз.' };
  }
}
