// win-acl：whoami 查询失败不得被当成"当前用户为空"永久缓存，否则同进程后续
// 所有 ACL 收紧都会静默跳过（假绿）。判据：失败后下次调用必须重试；成功后应缓存。
import assert from 'node:assert';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const W = await import(pathToFileURL(path.join(ROOT, 'src', 'win-acl.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

let calls = 0;
const failWhoami = () => { calls++; return ''; };
const okWhoami = () => { calls++; return 'CONTOSO\\tester'; };

// ── ① 失败不缓存：下一次调用必须真的重试 ──
{
  calls = 0;
  assert.strictEqual(W.currentUserPrincipal({ runWhoami: failWhoami, platform: 'win32' }), '');
  assert.strictEqual(calls, 1);
  assert.strictEqual(
    W.currentUserPrincipal({ runWhoami: okWhoami, platform: 'win32' }),
    'CONTOSO\\tester',
    '上次失败不应被缓存，必须重试'
  );
  assert.strictEqual(calls, 2, '失败后必须重新调用 whoami');
  ok('whoami 失败不缓存，下次重试');
}

// ── ② 成功结果要缓存：不再重复调用（在子进程里跑，避免复用 ① 的模块级缓存）──
{
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { pathToFileURL } from 'node:url';
    const W = await import(pathToFileURL(${JSON.stringify(path.join(ROOT, 'src', 'win-acl.js'))}).href);
    let calls = 0;
    const okWhoami = () => { calls++; return 'CONTOSO\\\\tester'; };
    const a = W.currentUserPrincipal({ runWhoami: okWhoami, platform: 'win32' });
    const b = W.currentUserPrincipal({ runWhoami: okWhoami, platform: 'win32' });
    console.log(JSON.stringify({ a, b, calls }));
  `], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.strictEqual(out.a, 'CONTOSO\\tester');
  assert.strictEqual(out.b, out.a);
  assert.strictEqual(out.calls, 1, '成功结果应已缓存，第二次不应再调用 whoami');
  ok('成功结果被缓存（子进程隔离验证）');
}

// ── ④ whoami 抛错不得逃逸：按失败处理且不缓存 ──
{
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { pathToFileURL } from 'node:url';
    const W = await import(pathToFileURL(${JSON.stringify(path.join(ROOT, 'src', 'win-acl.js'))}).href);
    let calls = 0;
    const boom = () => { calls++; throw new Error('spawn failed'); };
    const okWhoami = () => { calls++; return 'CONTOSO\\\\tester'; };
    const a = W.currentUserPrincipal({ runWhoami: boom, platform: 'win32' });
    const b = W.currentUserPrincipal({ runWhoami: okWhoami, platform: 'win32' });
    console.log(JSON.stringify({ a, b, calls }));
  `], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(r.status, 0, 'whoami 抛错不得让进程异常退出：' + r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.strictEqual(out.a, '', '抛错应按"拿不到主体"处理');
  assert.strictEqual(out.b, 'CONTOSO\\tester', '抛错后不得缓存，下次必须重试并成功');
  assert.strictEqual(out.calls, 2, '抛错与重试各调用一次');
  ok('whoami 抛错不逃逸、不缓存、下次重试');
}

// ── ③ ACL 失败要告警，不再静默 ──
{
  const warns = [];
  const r = W.enforceFileAcl('x', {
    acl: () => ({ ok: false, skipped: false, error: 'boom' }),
    logger: { warn: (...a) => warns.push(a) },
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(warns.length, 1, 'ACL 失败必须记一条 warn');
  assert.match(String(warns[0][0]), /ACL/);
  ok('ACL 收紧失败会告警');
}

// ── ④ skipped（非 Windows / 文件不存在）不算失败，不告警 ──
{
  const warns = [];
  W.enforceFileAcl('x', {
    acl: () => ({ ok: false, skipped: true, error: '非 Windows，跳过 ACL' }),
    logger: { warn: (...a) => warns.push(a) },
  });
  assert.strictEqual(warns.length, 0, 'skipped 不应产生噪音告警');
  ok('skipped 不告警');
}

// ── ⑤ 无法确定主体 = 收紧失败（不是良性跳过），必须可被告警 ──
{
  const fs = await import('node:fs');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-acl-whoami-'));
  const file = path.join(dir, 'secret.json');
  fs.writeFileSync(file, 'x');
  const r = W.restrictFileAcl(file, { principal: '', platform: 'win32' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.skipped, false, '无法确定主体属收紧失败，不能当良性跳过');
  assert.match(r.error, /whoami/);
  const warns = [];
  W.enforceFileAcl(file, { acl: () => r, logger: { warn: (...a) => warns.push(a) } });
  assert.strictEqual(warns.length, 1, '收紧失败必须告警（否则敏感文件带继承权限留存盘上）');
  ok('whoami 失败算收紧失败并告警');
}

// ── ⑥ icacls 自身调用失败：错误里必须带 error.code/message ──
{
  const fs = await import('node:fs');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-acl-icacls-'));
  const file = path.join(dir, 'secret.json');
  fs.writeFileSync(file, 'x');
  const r = W.restrictFileAcl(file, {
    principal: 'DOM\\user',
    platform: 'win32',
    runIcacls: () => ({ status: null, error: { code: 'ETIMEDOUT', message: 'spawn icacls ETIMEDOUT' } }),
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.skipped, false);
  assert.match(r.error, /ETIMEDOUT/, '必须带 spawn 失败原因，不能只写"退出码 null"');
  assert.doesNotMatch(r.error, /退出码 null/);
  ok('icacls 调用失败带真实原因');
}

// ── ⑦ 批量入口只解析一次主体（whoami 超时最坏 75 秒 → 必须收敛到 1 次）──
{
  const { spawnSync } = await import('node:child_process');
  const WIN_ACL = pathToFileURL(path.join(ROOT, 'src', 'win-acl.js')).href;
  const child = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    const W = await import(${JSON.stringify(WIN_ACL)});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-acl-batch-'));
    const files = [0, 1, 2].map((i) => {
      const p = path.join(dir, 'f' + i + '.txt');
      fs.writeFileSync(p, 'x');
      return p;
    });
    let calls = 0;
    const r = W.restrictFilesAcl(files, {
      runWhoami: () => { calls++; return 'DOM\\\\user'; },
      runIcacls: () => ({ status: 0, stdout: '', stderr: '' }),
      platform: 'win32',
    });
    console.log(JSON.stringify({ calls, n: r.length }));
    `,
  ], { encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(child.status, 0, child.stderr);
  const out = JSON.parse(String(child.stdout).trim().split('\n').pop());
  assert.strictEqual(out.calls, 1, '批量入口只应解析一次主体（逐文件解析最坏卡 75 秒）');
  assert.strictEqual(out.n, 3, '三个文件都应被收紧');
  ok('批量 ACL 只解析一次主体');
}

console.log(`\nwin-acl 测试 ${pass} 项通过 ✅`);
