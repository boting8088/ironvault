// 批D 守卫：Native Messaging 帧大小限制（#45）。
// Chrome 规定宿主→浏览器单帧不得超过 1MB，超出会直接断连且没有错误码；
// 因此出站必须自查并回一个小的固定错误帧，入站也要有明确上限。
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const NM = await import(pathToFileURL(path.join(ROOT, 'src', 'nm-frame.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

const decode = (frame) => JSON.parse(frame.subarray(4).toString('utf8'));

// ── ① 正常帧：4 字节小端长度 + UTF-8 JSON ──
{
  const frame = NM.encodeFrame({ id: 'x1', ok: true });
  assert.strictEqual(frame.readUInt32LE(0), frame.length - 4, '长度前缀必须等于负载长度');
  assert.deepStrictEqual(decode(frame), { id: 'x1', ok: true });
  ok('正常帧格式正确');
}

// ── ② 超大响应必须换成小错误帧（否则 Chrome 直接断连，用户看不到原因）──
{
  const big = {
    id: 'y2',
    ok: true,
    entries: Array.from({ length: 30000 }, (_, i) => ({ id: 'e' + i, note: 'x'.repeat(60) })),
  };
  assert.ok(JSON.stringify(big).length > NM.MAX_OUTBOUND_FRAME_BYTES, '样本必须超过出站上限');
  const frame = NM.encodeFrame(big);
  assert.ok(frame.length <= 4096, '超限响应必须换成小错误帧，实际 ' + frame.length);
  const msg = decode(frame);
  assert.strictEqual(msg.ok, false);
  assert.strictEqual(msg.code, 'TOO_LARGE');
  assert.strictEqual(msg.id, 'y2', '错误帧必须回显关联 id（否则调用方永远等不到回复）');
  ok('超限响应回 TOO_LARGE 小错误帧');
}

// ── ③ 上限常量必须显式（出站 1MB = Chrome 上限，入站更宽但有界）──
{
  assert.strictEqual(NM.MAX_OUTBOUND_FRAME_BYTES, 1024 * 1024);
  assert.ok(NM.MAX_INBOUND_FRAME_BYTES >= NM.MAX_OUTBOUND_FRAME_BYTES);
  assert.ok(NM.MAX_INBOUND_FRAME_BYTES <= 16 * 1024 * 1024, '入站上限必须有界');
  ok('帧上限常量显式且有界');
}

console.log(`\nNM 帧限制测试 ${pass} 项通过 ✅`);