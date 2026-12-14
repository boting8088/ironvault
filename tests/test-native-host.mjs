// native-host 端到端测试：spawn `node src/native-host.js`，用 4 字节小端长度帧手工收发。
// 覆盖：unlock 返回 entries、match 返回 matches、add 返回 action、entry 返回完整条目、lock、关闭 stdin 后退出。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// 准备隔离测试库（含一条 github.com 条目）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-nm-test-'));
const VAULT = path.join(tmp, 'vault.enc');
process.env.IV_VAULT_PATH = VAULT;
// Quick Unlock 必须同样隔离：host 的 unlock 走 allowQuickUnlockSetup，
// 未隔离时会读真实 config/quick-unlock-*.json，用测试库密钥覆盖真实缓存
// （真实库随后按盐不匹配把缓存删掉，2026-12-12 实测）。
process.env.IV_QUICK_UNLOCK_POLICY_PATH = path.join(tmp, 'quick-unlock-policy.json');
process.env.IV_QUICK_UNLOCK_CACHE_PATH = path.join(tmp, 'quick-unlock-cache.json');
const V = await import(pathToFileURL(path.join(ROOT, 'src/vault.js')).href);

const PW = 'nm-test-pw';
await V.createVault(PW);
const seed = await V.unlockVault(PW);
seed.push({ id: V.newId(), title: 'github', username: 'me', password: 'p1', url: 'https://github.com', note: 'n', created: Date.now() });
await V.saveEntries(PW, seed);
const ghId = seed[0].id;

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
// 任何断言失败/读取超时都要收尾：杀掉主机子进程并清理临时库（OS 临时目录，规则8 豁免②）
process.on('exit', () => {
  try { child.kill(); } catch { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

// 累积 stdout 缓冲并按帧解析
let stdoutBuf = Buffer.alloc(0);
const queue = [];
let waiter = null;
child.stdout.on('data', (c) => {
  stdoutBuf = Buffer.concat([stdoutBuf, c]);
  while (stdoutBuf.length >= 4) {
    const len = stdoutBuf.readUInt32LE(0);
    if (stdoutBuf.length < 4 + len) break; // 还没收齐整条 JSON
    const msgBuf = stdoutBuf.subarray(4, 4 + len);
    stdoutBuf = stdoutBuf.subarray(4 + len);
    const msg = JSON.parse(msgBuf.toString('utf8'));
    if (waiter) { const w = waiter; waiter = null; w.resolve(msg); }
    else queue.push(msg);
  }
});
function readMsg(timeoutMs = 15000) {
  if (queue.length) return Promise.resolve(queue.shift());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (waiter && waiter.resolve === resolve) waiter = null;
      reject(new Error('读取主机消息超时（' + timeoutMs + 'ms）：主机可能崩溃或未回包'));
    }, timeoutMs);
    waiter = { resolve: (m) => { clearTimeout(timer); resolve(m); } };
  });
}
// 主机退出/崩溃时立刻让等待者失败，而不是永久挂起
child.on('exit', () => {
  if (waiter) { const w = waiter; waiter = null; w.reject ? w.reject(new Error('主机进程已退出')) : w.resolve(null); }
});
// stdin 写失败（EPIPE）不能变成未捕获异常
child.stdin.on('error', () => {});
const exitPromise = new Promise((res) => child.on('exit', (code) => res(code)));

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// unlock
child.stdin.write(frame({ id: '1', type: 'unlock', password: PW }));
const r1 = await readMsg();
assert.strictEqual(r1.ok, true, 'unlock 应成功');
assert.ok(Array.isArray(r1.entries), 'unlock 应返回 entries 数组');
ok('unlock 返回 entries');

// match（www. 归一化）
child.stdin.write(frame({ id: '2', type: 'match', domain: 'www.github.com' }));
const r2 = await readMsg();
assert.strictEqual(r2.ok, true);
assert.ok(r2.matches.length >= 1, '应匹配到 github.com 条目');
assert.strictEqual(r2.matches[0].password, 'p1', 'match 应返回密码');
ok('match 返回 matches（含密码）');

// add
child.stdin.write(frame({ id: '3', type: 'add', entry: { title: 'example', username: 'u', passwordForEntry: 'p', url: 'https://example.com', note: '' } }));
const r3 = await readMsg();
assert.strictEqual(r3.ok, true);
assert.strictEqual(r3.action, 'added', '新增不同域名应 added');
ok('add 返回 action=added');

// entry（用 key=ghId 作为查找 key，关联 id 独立为 '4'）
child.stdin.write(frame({ id: '4', type: 'entry', key: ghId }));
const r4 = await readMsg();
assert.strictEqual(r4.ok, true);
assert.strictEqual(r4.entry.id, ghId, 'entry 应按 id 命中');
assert.strictEqual(r4.entry.password, 'p1', 'entry 应返回密码');
ok('entry 返回完整条目（含密码）');

// clipcopy：错误路径 + 主机侧可靠写入（Win32 写入 + 排除历史/云同步标记）
// 注意：happy path 会把夹具密码 'p1' 写入真实剪贴板（15 秒主机侧自动清空），
// 测试结束时还原剪贴板原内容，并给主机一个短清空延迟以加速退出。
// 剪贴板是会话级资源：远程会话/被其他进程独占时 OpenClipboard 会被拒绝。
// 此时明确跳过写入/清空断言（打印 ⚠），而不是把环境问题误报成代码回归。
const { spawnSync: psSync } = await import('node:child_process');
const clipProbe = process.platform === 'win32'
  ? psSync('powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { encoding: 'utf8' })
  : null;
const clipAvailable = process.platform === 'win32' && !!clipProbe && clipProbe.status === 0;
const clipBefore = clipAvailable ? (clipProbe.stdout || '').replace(/\r?\n$/, '') : '';
if (process.platform === 'win32' && !clipAvailable) {
  console.log('  ⚠ 当前会话剪贴板不可用（OpenClipboard 被拒），跳过 clipcopy 写入/清空断言');
}

child.stdin.write(frame({ id: '4a', type: 'clipcopy', key: 'no-such-id' }));
const r4a = await readMsg();
assert.strictEqual(r4a.ok, false, '未知条目应拒绝');
assert.strictEqual(r4a.code, 'NOT_FOUND', '未知条目应返回 NOT_FOUND');
ok('clipcopy 未知条目拒绝');

if (clipAvailable) {
  child.stdin.write(frame({ id: '4b', type: 'clipcopy', key: ghId, kind: 'auto', clearDelayMs: 1000 }));
  const r4b = await readMsg();
  assert.strictEqual(r4b.ok, true, '合法 clipcopy 应受理');
  assert.strictEqual(r4b.copied, true, '应返回 copied:true');
  assert.strictEqual(r4b.kind, 'password', '无 TOTP 条目应复制密码');
  ok('clipcopy 主机侧写入（排除历史/云同步标记 + 调度 15 秒哈希清空）');
}

// 错误码透传：非白名单错误码（BAD_REAUTH_DAYS）也必须原样返回，而不是压平成 ERROR
child.stdin.write(frame({ id: '4c', type: 'quick-unlock-set-reauth', days: 999 }));
const r4c = await readMsg();
assert.strictEqual(r4c.ok, false, '非法的复验天数应被拒绝');
assert.strictEqual(r4c.code, 'BAD_REAUTH_DAYS', '非白名单错误码也应原样透传');
ok('错误码原样透传（BAD_REAUTH_DAYS）');

// lock
child.stdin.write(frame({ id: '5', type: 'lock' }));
const r5 = await readMsg();
assert.strictEqual(r5.ok, true);
ok('lock 返回 ok');

// 关闭 stdin -> 主机应 lock 后退出（有挂起清空时延迟到清空完成，约 1-2 秒）
const endAt = Date.now();
child.stdin.end();
const code = await exitPromise;
const elapsed = Date.now() - endAt;
assert.strictEqual(code, 0, 'stdin EOF 后进程应退出码 0');
if (clipAvailable) {
  // 回归：清空定时器必须保持进程存活（历史 bug：unref 导致 EOF 后立即退出、清空从未执行）
  assert.ok(elapsed >= 800, 'stdin EOF 后应等待挂起的剪贴板清空（约 1 秒），实际 ' + elapsed + 'ms');
  ok('关闭 stdin 后等待剪贴板清空完成再退出');
} else {
  console.log('  ⚠ 剪贴板不可用，跳过「等待清空」时序断言');
}

// 清空确实执行：退出后剪贴板不应仍是夹具密码 'p1'
if (clipAvailable) {
  // 事后读剪贴板：若这次读取本身失败（会话锁定/剪贴板被占用），stdout 会是空串，
  // 直接拿 '' !== 'p1' 断言等于白过——必须先看退出码。
  const afterProbe = psSync('powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { encoding: 'utf8' });
  const clipAfter = (afterProbe.stdout || '').trim();
  if (clipBefore !== 'p1') {
    if (afterProbe.status !== 0) {
      console.log('  ⚠ 事后读剪贴板失败（退出码 ' + afterProbe.status + '），跳过清空断言');
    } else {
      assert.notStrictEqual(clipAfter, 'p1', '主机应已按哈希比对清空剪贴板');
      ok('剪贴板清空已真实执行');
    }
  }
  const restore = psSync('cmd.exe', ['/c', 'clip'], { input: clipBefore === '' ? ' ' : clipBefore, stdio: ['pipe', 'ignore', 'ignore'] });
  if (restore.status === 0 && clipBefore !== '') {
    ok('剪贴板已还原测试前内容');
  } else {
    // 原剪贴板为空或非文本（图片/文件列表）时无法按文本还原；还原失败也不能报成功
    console.log('  ⚠ 剪贴板未按文本还原（原内容为空或非文本；clip 退出码 ' + restore.status + '），请自行检查');
  }
}

// EOF 时已入队的请求必须完成并回包后再退出（不能立刻 lock+exit）
{
  const c2 = spawn(process.execPath, [path.join(ROOT, 'src', 'native-host.js')], {
    env: { ...process.env, IV_VAULT_PATH: VAULT },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let b2 = Buffer.alloc(0);
  const msgs = [];
  let wake2 = null;
  c2.stdout.on('data', (c) => {
    b2 = Buffer.concat([b2, c]);
    while (b2.length >= 4) {
      const len = b2.readUInt32LE(0);
      if (b2.length < 4 + len) break;
      const msg = JSON.parse(b2.subarray(4, 4 + len).toString('utf8'));
      b2 = b2.subarray(4 + len);
      if (wake2) { const w = wake2; wake2 = null; w(msg); } else msgs.push(msg);
    }
  });
  const next = (ms = 5000) => (msgs.length
    ? Promise.resolve(msgs.shift())
    : Promise.race([
      new Promise((r) => { wake2 = r; }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('等待响应超时（EOF 未被排空）')), ms)),
    ]));
  c2.stdin.write(frame({ id: 'eof-1', type: 'unlock', password: PW }));
  c2.stdin.end();
  const eofResp = await next();
  assert.strictEqual(eofResp.ok, true, 'EOF 前已入队的 unlock 必须完成并回包');
  const eofCode = await new Promise((res) => c2.on('exit', (code) => res(code)));
  assert.strictEqual(eofCode, 0, '正常 EOF 排空后应以 0 退出');
  c2.kill();
  ok('关闭 stdin 后排空队列再退出');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nnative-host 测试 ${pass} 项通过 ✅`);
