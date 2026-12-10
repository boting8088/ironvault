// Native Messaging 帧协议：4 字节小端长度 + UTF-8 JSON。
// Chrome 规定「宿主→浏览器」单帧不得超过 1MB，超出会直接断连且没有错误码；
// 因此出站必须自查并回一个小的固定错误帧，入站也要有明确上限，
// 否则恶意/异常 stdin 能让主机无限累积 Buffer。
export const MAX_OUTBOUND_FRAME_BYTES = 1024 * 1024;
export const MAX_INBOUND_FRAME_BYTES = 8 * 1024 * 1024;

function withLength(payload) {
  const head = Buffer.alloc(4);
  head.writeUInt32LE(payload.length, 0);
  return Buffer.concat([head, payload]);
}

// 把响应对象编码成一帧；超出出站上限时改为返回小的 TOO_LARGE 错误帧
// （保留关联 id，调用方才能把失败对上号）
export function encodeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  if (payload.length > MAX_OUTBOUND_FRAME_BYTES) {
    const err = Buffer.from(JSON.stringify({
      id: obj && obj.id,
      ok: false,
      error: '响应过大（超过 1MB 帧上限）',
      code: 'TOO_LARGE',
    }), 'utf8');
    return withLength(err);
  }
  return withLength(payload);
}
