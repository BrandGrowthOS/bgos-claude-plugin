import { crc32 } from 'node:zlib';
import { VaultKeyRefusal } from './refusals.mjs';

export const PNG_MAX = 8 * 1024 * 1024;
const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 4: [8, 16], 6: [8, 16] };
const reject = () => { throw new VaultKeyRefusal('charged_image_rejected'); };

export function checkPng(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > PNG_MAX || !bytes.subarray(0, 8).equals(signature)) reject();
  let dataBytes = 0;
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(at);
    const end = at + 8 + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(at + 4, end)) !== bytes.readUInt32BE(end)) reject();
    const type = bytes.toString('latin1', at + 4, at + 8);
    if (at === 8) {
      if (type !== 'IHDR' || length !== 13 || bytes.readUInt32BE(16) !== 1024 || bytes.readUInt32BE(20) !== 1024 ||
          !depths[bytes[25]]?.includes(bytes[24]) || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1) reject();
    } else if (type === 'IDAT') {
      dataBytes += length;
    } else if (type === 'IEND' && dataBytes && length === 0 && end + 4 === bytes.length) {
      return;
    } else {
      reject();
    }
    at = end + 4;
  }
  reject();
}
