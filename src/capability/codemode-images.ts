import { randomBytes } from 'node:crypto';
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';

/** Maximum decoded image size accepted for temporary display or explicit save. */
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);
const TEMP_FILE_PREFIX = 'pi-codemode';
// POSIX mode bits keep the temp file private on Unix; Windows relies on the
// per-user temp directory and exclusive create instead.
const TEMP_FILE_MODE = 0o600;
const WINDOWS_DEVICE_NAMES = /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])(?: *\.| *$)/i;

export interface DecodedImage {
  readonly bytes: Buffer;
  readonly mimeType: string;
  readonly extension: string;
}

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

function imageFormat(bytes: Buffer): [string, string] {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return ['image/png', '.png'];
  // Exclude JPEG-LS just as Pi does for inline images.
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      && (bytes[3]! & 0xfc) !== 0xf4) return ['image/jpeg', '.jpg'];
  const header = bytes.toString('latin1', 0, 12);
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return ['image/gif', '.gif'];
  if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') return ['image/webp', '.webp'];
  throw new TypeError('Image data is not a supported PNG, JPEG, GIF, or WebP image.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Decode and validate one image block. Format detection uses the decoded bytes;
 * the declared mime type must agree and a supplied target path must carry the
 * matching extension. No file is written or transcoded here.
 */
export function decodeImage(value: unknown, path?: string): DecodedImage {
  if (!isRecord(value)) throw new TypeError('Image block must be an object.');
  if (value['type'] !== 'image') throw new TypeError('Image block must have type "image".');
  const data = value['data'];
  const declaredMimeType = value['mimeType'];
  if (typeof data !== 'string' || data.length === 0) {
    throw new TypeError('Image block data must be a non-empty base64 string.');
  }
  if (typeof declaredMimeType !== 'string' || declaredMimeType.trim() === '') {
    throw new TypeError('Image block mimeType must be a non-empty string.');
  }
  if (data.length > MAX_BASE64_LENGTH * 2) {
    throw new RangeError(`Image data exceeds the maximum decoded size of ${MAX_IMAGE_BYTES} bytes.`);
  }
  const base64 = /\s/.test(data) ? data.replace(/\s+/g, '') : data;
  if (base64.length > MAX_BASE64_LENGTH) {
    throw new RangeError(`Image data exceeds the maximum decoded size of ${MAX_IMAGE_BYTES} bytes.`);
  }
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new TypeError('Image data is not valid base64.');
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new RangeError(`Image data exceeds the maximum decoded size of ${MAX_IMAGE_BYTES} bytes.`);
  }
  const [mimeType, extension] = imageFormat(bytes);
  if (declaredMimeType.trim().toLowerCase() !== mimeType) {
    throw new TypeError(`Image mimeType "${declaredMimeType}" does not match the detected ${mimeType} data.`);
  }
  if (path !== undefined) {
    const accepted = extension === '.jpg' ? ['.jpg', '.jpeg'] : [extension];
    if (!accepted.includes(extname(path).toLowerCase())) {
      throw new Error(`Image target path "${path}" must end with ${accepted.join(' or ')} for ${mimeType} data.`);
    }
  }
  return { bytes, mimeType, extension };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortReason(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason.message;
  return reason === undefined ? 'aborted' : String(reason);
}

function assertSafeImagePath(path: string, target: string): void {
  if (process.platform !== 'win32') return;
  for (const candidate of [path, target]) {
    const normalized = candidate.replaceAll('\\', '/');
    if (normalized.startsWith('//?/') || normalized.startsWith('//./') || normalized.startsWith('/??/')) {
      throw new Error('Image target path must not use a Windows device namespace.');
    }
    let rest = normalized;
    if (/^[A-Za-z]:\//.test(rest)) rest = rest.slice(2);
    if (rest.includes(':')) throw new Error('Image target path must not contain an NTFS stream.');
    for (const segment of rest.split('/')) {
      if (segment !== '' && WINDOWS_DEVICE_NAMES.test(segment)) {
        throw new Error('Image target path must not use a Windows device name.');
      }
    }
  }
}

async function discardOwnedFile(filePath: string, handle: FileHandle): Promise<void> {
  try {
    const opened = await handle.stat({ bigint: true });
    const current = await lstat(filePath, { bigint: true });
    // Keep the file open through unlink so its inode cannot be recycled.
    if (opened.dev === current.dev && opened.ino === current.ino) await unlink(filePath);
  } catch {
    // Cleanup is best-effort. Preserve the original write failure.
  } finally {
    await handle.close().catch(() => {});
  }
}

async function writeExclusiveFile(
  filePath: string,
  bytes: Buffer,
  signal: AbortSignal,
  mode?: number,
): Promise<void> {
  signal.throwIfAborted();
  const handle = await open(filePath, 'wx', mode);
  try {
    await handle.writeFile(bytes, { signal });
    signal.throwIfAborted();
    await handle.close();
  } catch (error) {
    await discardOwnedFile(filePath, handle);
    throw error;
  }
}

/**
 * Save an image block to an explicit path, resolving relative targets against
 * the session working directory. The target's parent must already exist and
 * the file is created exclusively so an existing entry is never overwritten.
 */
export async function saveImage(
  cwd: string,
  path: unknown,
  block: unknown,
  signal: AbortSignal,
): Promise<{ path: string; mimeType: string; bytes: number }> {
  if (typeof path !== 'string' || path.trim() === '') {
    throw new TypeError('Image target path must be a non-empty string.');
  }
  if (path.includes('\0')) throw new TypeError('Image target path must not contain NUL bytes.');
  const target = resolve(cwd, path);
  assertSafeImagePath(path, target);
  signal.throwIfAborted();
  const decoded = decodeImage(block, target);
  await writeExclusiveFile(target, decoded.bytes, signal);
  return { path: target, mimeType: decoded.mimeType, bytes: decoded.bytes.length };
}

async function saveTemporaryImage(item: ImageContent, signal: AbortSignal): Promise<string> {
  let decoded: DecodedImage;
  try {
    decoded = decodeImage(item);
  } catch (error) {
    return `[Image could not be saved: ${errorMessage(error)}]`;
  }
  const kind = `${decoded.mimeType}, ${formatSize(decoded.bytes.length)}`;
  if (signal.aborted) {
    return `[Image (${kind}) could not be saved: ${abortReason(signal)}]`;
  }
  try {
    const filePath = join(tmpdir(), `${TEMP_FILE_PREFIX}-${randomBytes(8).toString('hex')}${decoded.extension}`);
    await writeExclusiveFile(filePath, decoded.bytes, signal, TEMP_FILE_MODE);
    return `[Image saved to ${filePath} (${kind})]`;
  } catch (error) {
    return `[Image (${kind}) could not be saved: ${errorMessage(error)}]`;
  }
}

/**
 * Materialize each displayed image into a private temporary file and return a
 * label before the original image block. Identical image data is written once
 * per result; a failed save still preserves the image for display.
 */
export async function displayImages(
  items: readonly ImageContent[],
  signal: AbortSignal,
): Promise<(TextContent | ImageContent)[]> {
  const output: (TextContent | ImageContent)[] = [];
  // Pi has already normalized base64 and inferred MIME from the signature.
  // Serialize writes so only one decoded buffer and file handle are live.
  const labels = new Map<string, string>();
  for (const item of items) {
    let text = labels.get(item.data);
    if (text === undefined) {
      text = await saveTemporaryImage(item, signal);
      labels.set(item.data, text);
    }
    output.push({ type: 'text', text }, item);
  }
  return output;
}
