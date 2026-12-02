/**
 * Read the text of a QR code in an image: the `otpauth://` URI a site shows
 * when it turns on two-factor authentication. The image is a screenshot or a
 * saved PNG, JPEG, WebP or GIF, given as base64 (a data URL works too).
 */
import type { OutputInfo } from 'sharp';

/** Larger images are refused: a QR screenshot is far smaller. */
export const QR_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** Longest side the decoder scans; a full-page screenshot is scaled down to it. */
const MAX_SIDE = 2048;

export class QrImageError extends Error {}

function bytesOf(image: string): Buffer {
  const base64 = image.trim().replace(/^data:[^;,]*(;[^,]*)?,/, '').replace(/\s/g, '');
  if (!base64 || !/^[A-Za-z0-9+/_-]+=*$/.test(base64)) throw new QrImageError('qr_image must be the image as base64 or a data: URL');
  if ((base64.length * 3) / 4 > QR_IMAGE_MAX_BYTES) throw new QrImageError(`qr_image is larger than ${QR_IMAGE_MAX_BYTES / 1024 / 1024} MB`);
  return Buffer.from(base64, 'base64');
}

/** The text the QR code in `image` holds. Throws {@link QrImageError} when there is none. */
export async function decodeQrImage(image: string): Promise<string> {
  // Loaded on first use: the sync sweep imports this module's tool list, never the decoder.
  const [{ default: sharp }, { default: jsQR }] = await Promise.all([import('sharp'), import('jsqr')]);
  let raw: { data: Buffer; info: OutputInfo };
  try {
    raw = await sharp(bytesOf(image))
      .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch (error) {
    if (error instanceof QrImageError) throw error;
    throw new QrImageError('qr_image is not a PNG, JPEG, WebP or GIF image');
  }
  const pixels = new Uint8ClampedArray(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength);
  const found = jsQR(pixels, raw.info.width, raw.info.height, { inversionAttempts: 'attemptBoth' });
  if (!found?.data) throw new QrImageError('no QR code found in qr_image; crop the screenshot to the code, or use the setup key the site shows as text');
  return found.data;
}
