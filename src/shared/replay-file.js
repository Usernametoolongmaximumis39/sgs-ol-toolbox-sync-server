export const MAX_FILE_BYTES = 12 * 1024 * 1024;
export const MAX_EVENT_BYTES = 1024 * 1024;
export const MAX_EVENTS = 20000;
const decodeText = bytes => new TextDecoder().decode(bytes);
export const SERVER_TAG = 'SanGuoShaServer';

export class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.position = 0;
  }
  get remaining() { return this.bytes.length - this.position; }
  take(size) {
    if (!Number.isSafeInteger(size) || size < 0 || size > this.remaining) throw new Error('录像数据在读取完成前结束');
    const offset = this.position;
    this.position += size;
    return this.bytes.subarray(offset, this.position);
  }
  uint32() {
    const offset = this.position;
    this.take(4);
    return this.view.getUint32(offset, true);
  }
  uint16() {
    const offset = this.position;
    this.take(2);
    return this.view.getUint16(offset, true);
  }
  varint() {
    let result = 0n;
    for (let shift = 0n; shift <= 63n; shift += 7n) {
      const byte = this.take(1)[0];
      if (shift === 63n && byte > 1) break;
      result |= BigInt(byte & 127) << shift;
      if (byte < 128) return result;
    }
    throw new Error('录像中的可变长整数无效');
  }
  string() { return decodeText(this.take(Number(this.varint()))); }
}

export function fields(bytes) {
  const result = new Map();
  const reader = new Reader(bytes);
  while (reader.remaining) {
    const tag = Number(reader.varint());
    const field = tag >>> 3;
    const wire = tag & 7;
    if (tag > 0xffffffff || !field) throw new Error('录像消息字段编号无效');
    let value;
    switch (wire) {
      case 0: value = reader.varint(); break;
      case 1: reader.take(8); continue;
      case 2: value = reader.take(Number(reader.varint())); break;
      case 5: reader.take(4); continue;
      default: throw new Error('录像消息含有未知编码');
    }
    if (!result.has(field)) result.set(field, []);
    result.get(field).push(value);
  }
  return result;
}

export function number(message, field, fallback = 0) {
  const value = message?.get(field)?.at(-1);
  return typeof value === 'bigint' ? Number(BigInt.asUintN(32, value)) : fallback;
}

export function signed(message, field) {
  return number(message, field) | 0;
}

export function messages(message, field) {
  return (message?.get(field) || []).filter(value => value instanceof Uint8Array).map(fields);
}

export function numbers(message, field) {
  const result = [];
  for (const value of message.get(field) || []) {
    if (typeof value === 'bigint') result.push(Number(BigInt.asUintN(32, value)));
    else {
      const reader = new Reader(value);
      while (reader.remaining) result.push(Number(BigInt.asUintN(32, reader.varint())));
    }
  }
  return result;
}

export function string(message, field) {
  const value = message.get(field)?.at(-1);
  return value instanceof Uint8Array ? decodeText(value) : '';
}

export async function expand(bytes, format, limit) {
  let stream;
  try { stream = new DecompressionStream(format); }
  catch { throw new Error('当前浏览器不支持这份录像使用的压缩格式'); }
  const reader = new Blob([bytes]).stream().pipeThrough(stream).getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) throw new Error('录像解压后超过读取上限');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

// The official .sip export wraps exactly one server recording in a ZIP.
function isZip(bytes) {
  return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4;
}

export function isReplayCandidate(bytes) {
  return isZip(bytes) || decodeText(bytes.subarray(0, 48)).includes(SERVER_TAG);
}

export async function unwrap(bytes) {
  const reader = new Reader(bytes);
  const { view } = reader;
  if (!isZip(bytes)) return bytes;
  let end = bytes.length - 22;
  const lowerBound = Math.max(0, bytes.length - 65557);
  while (end >= lowerBound) {
    if (view.getUint32(end, true) === 0x06054b50 && end + 22 + view.getUint16(end + 20, true) === bytes.length) break;
    end--;
  }
  if (end < lowerBound || view.getUint32(end + 4, true) || view.getUint16(end + 8, true) !== 1
      || view.getUint16(end + 10, true) !== 1) throw new Error('请选择只包含一局录像的官方 .sip 文件');
  const entry = view.getUint32(end + 16, true);
  const directorySize = view.getUint32(end + 12, true);
  if (directorySize < 46 || entry + directorySize !== end || view.getUint32(entry, true) !== 0x02014b50) {
    throw new Error('录像压缩包目录无效');
  }
  const flags = view.getUint16(entry + 8, true);
  const method = view.getUint16(entry + 10, true);
  const packed = view.getUint32(entry + 20, true);
  const size = view.getUint32(entry + 24, true);
  const nameLength = view.getUint16(entry + 28, true);
  const local = view.getUint32(entry + 42, true);
  const name = decodeText(bytes.subarray(entry + 46, entry + 46 + nameLength));
  if ((flags & 1) || size > MAX_FILE_BYTES || 46 + nameLength > directorySize || !/\.sgs$/i.test(name)
      || local + 30 > entry || view.getUint32(local, true) !== 0x04034b50
      || view.getUint16(local + 8, true) !== method) throw new Error('不支持这份录像压缩包的条目格式');
  const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
  if (start > entry || start + packed > entry) throw new Error('录像压缩包中的文件范围无效');
  const raw = bytes.subarray(start, start + packed);
  const payload = method === 0 ? raw : method === 8 ? await expand(raw, 'deflate-raw', size) : null;
  if (!payload || payload.length !== size) throw new Error('录像解压后的长度与目录不符');
  return payload;
}
