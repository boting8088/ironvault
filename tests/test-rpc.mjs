// rpc.js 真实源码测试：mock chrome.runtime.connectNative，验证
// 1) 关联 id 自增且不被 params.id 覆盖（entry 用独立 key 字段）
// 2) 响应按 id 回显 settle
// 3) 主机断开 → 挂起请求 reject，下次调用自动重连
// 4) 请求超时 reject（不永久挂起）
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let connections = 0;
const ports = [];

function makePort() {
  const listeners = { message: [], disconnect: [] };
  return {
    sent: [],
    onMessage: { addListener: (fn) => listeners.message.push(fn) },
    onDisconnect: { addListener: (fn) => listeners.disconnect.push(fn) },
    postMessage(m) { this.sent.push(m); },
    emit(msg) { for (const fn of listeners.message) fn(msg); },
    disconnectFromHost() { for (const fn of listeners.disconnect) fn(); },
  };
}

globalThis.chrome = {
  runtime: {
    connectNative() {
      connections++;
      const p = makePort();
      ports.push(p);
      return p;
    },
    lastError: null,
  },
};

const { rpc } = await import(pathToFileURL(path.join(ROOT, 'extension', 'rpc.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// 1) 惰性连接 + id 自增，params.id 不覆盖关联 id
{
  const p = rpc('entry', { id: 'abc123', key: 'abc123' });
  assert.strictEqual(connections, 1, '首次 rpc 才建立连接');
  const msg = ports[0].sent[0];
  assert.strictEqual(msg.id, 1, '关联 id 应为自增序号');
  assert.strictEqual(msg.key, 'abc123', 'entry 查找用独立 key 字段');
  ports[0].emit({ id: 1, ok: true, entry: { password: 'p' } });
  const resp = await p;
  assert.strictEqual(resp.entry.password, 'p');
  ok('rpc：惰性连接 + 关联 id 自增（不被 params.id 覆盖）');
}

// 1.5) type 与 id 同为受保护键：业务参数里的 type 不得覆盖 RPC 方法名
{
  const p = rpc('match', { type: 'unlock', domain: 'example.com' });
  const msg = ports[0].sent[ports[0].sent.length - 1];
  assert.strictEqual(msg.type, 'match', 'params.type 不得覆盖方法名');
  assert.strictEqual(msg.domain, 'example.com');
  ports[0].emit({ id: msg.id, ok: true, matches: [] });
  await p;
  ok('rpc：type 与 id 同样受保护（业务参数不得覆盖方法名）');
}

// 2) 主机断开 → 挂起请求 reject；下次 rpc 自动重连
{
  const pendingCall = rpc('list');
  const oldPort = ports[0];
  oldPort.disconnectFromHost();
  let err = null;
  try { await pendingCall; } catch (e) { err = e; }
  assert.ok(err && /断开/.test(err.message), '断开时应 reject 挂起请求');

  const nextCall = rpc('list');
  assert.strictEqual(connections, 2, '断开后下次 rpc 应重新 connectNative');
  const newPort = ports[1];
  assert.strictEqual(newPort.sent[0].id, 4, '重连后 id 继续自增');
  newPort.emit({ id: 4, ok: true, entries: [] });
  const resp = await nextCall;
  assert.ok(Array.isArray(resp.entries));
  ok('rpc：断线 reject 挂起请求 + 自动重连');
}

function lastPortAndId() {
  let best = null, bestId = -1;
  for (const p of ports) { const m = p.sent[p.sent.length - 1]; if (m && m.id > bestId) { bestId = m.id; best = p; } }
  return { port: best, id: bestId };
}

// 3) 请求超时：主机不响应时按时 reject（不会永久挂起）
{
  const start = Date.now();
  let err = null;
  try {
    await rpc('list', {}, { timeoutMs: 40 });
  } catch (e) { err = e; }
  assert.ok(err && /超时/.test(err.message), '应返回超时错误');
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 30, '应等待超时时间');
  // 上界同样必须断言：若 timeoutMs 被忽略而回退到默认 20s，只验下界的用例照样通过（假绿）
  assert.ok(elapsed < 1000, 'timeoutMs 必须真正生效（实际 ' + elapsed + 'ms，疑似回退默认超时）');
  ok('rpc：请求超时 reject');
}

// 4) 错误码透传：msg.code 要挂到 Error 上，供 UI 分支判断
{
  const call = rpc('list');
  const { port: p, id: sentId } = lastPortAndId();
  p.emit({ id: sentId, ok: false, error: '主密码错误', code: 'BAD_PASSWORD' });
  let err = null;
  try { await call; } catch (e) { err = e; }
  assert.strictEqual(err && err.code, 'BAD_PASSWORD', '错误码应挂到 Error 上');
  ok('rpc：错误码挂到 Error');
}

// 5) 断线：除 reject 外还要带上 HOST_DISCONNECTED
{
  const call = rpc('list');
  const { port: p } = lastPortAndId();
  // 断线时必须连定时器一起清掉，否则每个在途请求各挂一个 20s 定时器（泄漏）
  const origClear = globalThis.clearTimeout;
  let cleared = 0;
  globalThis.clearTimeout = (t) => { cleared++; return origClear(t); };
  p.disconnectFromHost();
  globalThis.clearTimeout = origClear;
  assert.ok(cleared >= 1, '断线必须 clearTimeout（否则定时器泄漏）');
  let err = null;
  try { await call; } catch (e) { err = e; }
  assert.strictEqual(err && err.code, 'HOST_DISCONNECTED', '断线应带稳定错误码');
  ok('rpc：断线错误码 HOST_DISCONNECTED');
}

console.log(`\nrpc 测试 ${pass} 项通过 ✅`);
