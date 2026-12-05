import { UpstreamError } from './errors.js';

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const invalid = () => new UpstreamError('IMAGE_UNAVAILABLE', '服务商未返回有效图片。', { retryable: true });

function jpegSize(bytes) {
  if (bytes.length < 4 || bytes.readUInt16BE() !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return null;
  for (let cursor = 2; cursor + 7 < bytes.length;) {
    if (bytes[cursor++] !== 0xff) return null;
    while (bytes[cursor] === 0xff) cursor++;
    const marker = bytes[cursor++];
    if (marker === 0xda || cursor + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(cursor);
    if (length < 2 || cursor + length > bytes.length) break;
    if (length >= 8 && [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { width: bytes.readUInt16BE(cursor + 5), height: bytes.readUInt16BE(cursor + 3) };
    }
    cursor += length;
  }
  return null;
}

function webpSize(bytes) {
  if (bytes.length < 26 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP' || bytes.readUInt32LE(4) + 8 !== bytes.length) return null;
  const chunk = bytes.toString('ascii', 12, 16);
  if (bytes.readUInt32LE(16) > bytes.length - 20) return null;
  if (chunk === 'VP8X' && bytes.length >= 30 && bytes.readUInt32LE(16) >= 10) return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
  if (chunk === 'VP8L' && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8 ' && bytes.length >= 30 && bytes.subarray(23, 26).equals(Buffer.from([0x9d, 0x01, 0x2a]))) {
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

export function imageInfo(bytes, byteLimit) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 26 || bytes.length > byteLimit) throw invalid();
  let dimensions;
  let format;
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(png) && bytes.readUInt32BE(8) === 13 &&
      bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.toString('ascii', bytes.length - 8, bytes.length - 4) === 'IEND' &&
      bytes.readUInt32BE(bytes.length - 12) === 0) {
    dimensions = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    format = 'png';
  } else if ((dimensions = jpegSize(bytes))) {
    format = 'jpeg';
  } else if ((dimensions = webpSize(bytes))) {
    format = 'webp';
  }
  if (!dimensions || dimensions.width < 1 || dimensions.height < 1 || dimensions.width > 8192 || dimensions.height > 8192 || dimensions.width * dimensions.height > 40_000_000) throw invalid();
  return { ...dimensions, format, mime: `image/${format}` };
}

export function decodeImage(value, limit) {
  if (typeof value !== 'string' || value.length > Math.ceil(limit / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 === 1) throw invalid();
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64').replace(/=+$/, '') !== value.replace(/=+$/, '')) throw invalid();
  return bytes;
}
