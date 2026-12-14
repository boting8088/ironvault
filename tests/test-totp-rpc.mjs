// TOTP RPC 链路集成测试：spawn 真实 `node src/native-host.js` 进程，
// 用 4 字节小端长度帧手工收发，验证 totp action 完整往返
// （native-host case 'totp' -> engine.generateTOTP -> 返回真实码）。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// 隔离测试库（含一条带 totpSecret 的 github.com 条目）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-totp-rpc-'));
const VAULT = path.join(tmp, 'vault.enc');
process.env.IV_VAULT_PATH = VAULT;
// 同 test-native-host：host 解锁会触发 Quick Unlock 自动配置，必须隔离真实策略/缓存。
process.env.IV_QUICK_UNLOCK_POLICY_PATH = path.join(tmp, 'quick-unlock-policy.json');
process.env.IV_QUICK_UNLOCK_CACHE_PATH = path.join(tmp, 'quick-unlock-cache.json');
const V = await import(pathToFileURL(path.join(ROOT, 'src/vault.js')).href);

const PW = 'totp-rpc-pw';
await V.createVault(PW);
const seed = await V.unlockVault(PW);
const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // ASCII '12345678901234567890' base32
seed.push({
  id: V.newId(),
  title: 'github-2fa',
  username: 'me',
  password: 'p1',
  url: 'https://github.com',
  totpSecret: SECRET,
  created: Date.now(),
});
await V.saveEntries(PW, seed);

// 构造一帧：4 字节小端长度 + UTF-8 JSON
function frame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(payload.length, 0);
  return Buffer.concat([head, payload]);
}

const child = spawn(process.execPath, [path.join(ROOT, 'src', 'native-host.js')], {
  env: { ...process.env, IV_VAULT_PATH: VAULT },
  stdio: ['pipe', 'pipe', 'pipe'],
});
// stderr 必须持续排空：否则子进程写满管道会被阻塞（表现为莫名挂死），崩溃时也没有诊断可看
let stderrText = '';
child.stderr.on('data', (c) => { stderrText = (stderrText + c.toString('utf8')).slice(-65536); });
child.stdin.on('error', () => {});
// 任何断言失败都要收尾：杀子进程 + 清理临时库（OS 临时目录，规则8 豁免②）
process.on('exit', () => {
  try { child.kill(); } catch { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

let stdoutBuf = Buffer.alloc(0);
const queue = [];
const waiters = [];
child.stdout.on('data', (c) => {
  stdoutBuf = Buffer.concat([stdoutBuf, c]);
  while (stdoutBuf.length >= 4) {
    const len = stdoutBuf.readUInt32LE(0);
    if (stdoutBuf.length < 4 + len) break;
    const msgBuf = stdoutBuf.subarray(4, 4 + len);
    stdoutBuf = stdoutBuf.subarray(4 + len);
    const msg = JSON.parse(msgBuf.toString('utf8'));
    if (waiters.length) waiters.shift().resolve(msg);
    else queue.push(msg);
  }
});
function readMsg(timeoutMs = 15000) {
  if (queue.length) return Promise.resolve(queue.shift());
  return new Promise((resolve, reject) => {
    const entry = {
      resolve: (m) => { clearTimeout(timer); resolve(m); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    };
    const timer = setTimeout(() => {
      const i = waiters.indexOf(entry);
      if (i >= 0) waiters.splice(i, 1);
      reject(new Error('读取主机消息超时（' + timeoutMs + 'ms）'));
    }, timeoutMs);
    waiters.push(entry);
  });
}
child.on('exit', (c) => {
  for (const w of waiters.splice(0)) {
    w.reject(new Error('主机进程已退出（code=' + c + '）' + (stderrText ? '；stderr: ' + stderrText.slice(-300) : '')));
  }
});
const exitPromise = new Promise((res) => child.on('exit', (code) => res(code)));

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// unlock
child.stdin.write(frame({ id: '1', type: 'unlock', password: PW }));
const r1 = await readMsg();
assert.strictEqual(r1.ok, true, 'unlock 应成功');
ok('unlock 返回 entries');

// totp：正常 secret + at=0，应返回 RFC4226 权威码（counter=0 -> 755224）
const TOTP_ID = 'totp-real';
child.stdin.write(frame({ id: TOTP_ID, type: 'totp', secret: SECRET, at: 0 }));
const rT = await readMsg();
assert.strictEqual(rT.ok, true, 'totp 应成功');
assert.strictEqual(rT.id, TOTP_ID, '响应 id 应回显关联 id');
assert.strictEqual(rT.totp, '755224', 'totp(at=0) 应返回 RFC4226 counter=0 权威码 755224');
ok('totp(at=0) 返回真实码 755224（native-host -> engine 链路通）');

// totp：不传 at，应返回当前时间步的 6 位有效码（实时生成）
child.stdin.write(frame({ id: 'totp-now', type: 'totp', secret: SECRET }));
const rN = await readMsg();
assert.strictEqual(rN.ok, true, 'totp 应成功');
assert.ok(/^\d{6}$/.test(rN.totp), '未传 at 应返回当前 6 位实时码');
ok('totp(无 at) 返回当前 6 位实时码');

// totp：非法 secret，应走 fail 分支返回 BAD_TOTP（验证错误处理分支）
child.stdin.write(frame({ id: 'totp-bad', type: 'totp', secret: '!!!not-base32!!!' }));
const rB = await readMsg();
assert.strictEqual(rB.ok, false, '非法 secret 应失败');
assert.strictEqual(rB.code, 'BAD_TOTP', '应返回 BAD_TOTP 错误码');
ok('totp 非法 secret 返回 BAD_TOTP');

// totp：并发关联 id 互不干扰——两个不同 id 同时请求，各自回显正确
child.stdin.write(frame({ id: 'cid-a', type: 'totp', secret: SECRET, at: 0 }));
child.stdin.write(frame({ id: 'cid-b', type: 'totp', secret: SECRET, at: 30000 }));
const ra = await readMsg();
const rb = await readMsg();
assert.strictEqual(ra.id, 'cid-a', '并发请求 A 回显关联 id 正确');
assert.strictEqual(rb.id, 'cid-b', '并发请求 B 回显关联 id 正确');
assert.strictEqual(ra.totp, '755224', 'A 为 counter=0 码');
assert.strictEqual(rb.totp, '287082', 'B 为 counter=1 码（at=30000）');
ok('并发 totp 请求关联 id 互不干扰且各自码值正确');

// lock
child.stdin.write(frame({ id: 'lock', type: 'lock' }));
const rL = await readMsg();
assert.strictEqual(rL.ok, true);
ok('lock 返回 ok');

child.stdin.end();
const code = await exitPromise;
assert.strictEqual(code, 0, 'stdin EOF 后进程应退出码 0');
ok('关闭 stdin 后子进程退出');

console.log(`\nTOTP RPC 链路测试 ${pass} 项通过 ✅`);
