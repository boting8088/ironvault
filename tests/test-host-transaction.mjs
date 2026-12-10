// host.js 安装/卸载必须是"全做完再汇总"：卸载时不能因为 Chrome 键失败就跳过 Edge；
// 安装失败不回滚（避免毁掉本来可用的注册），但必须返回 ok:false 并列出已写入/失败明细。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-host-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const H = await import(pathToFileURL(path.join(ROOT, 'src', 'host.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };
const CHROME_KEY = 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.ironvault.host';
const EDGE_KEY = 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.ironvault.host';
const ID = 'abcdefghijklmnopabcdefghijklmnop';

function deps(overrides = {}) {
  return {
    manifestPath: path.join(tmp, 'host.json'),
    serverConfigPath: path.join(tmp, 'server.json'),
    ...overrides,
  };
}

// ── ① 卸载：Chrome 删除失败不得跳过 Edge ──
{
  const attempted = [];
  const runReg = (args) => {
    attempted.push(args);
    if (args[0] === 'query') return; // 两个键都存在
    if (args[0] === 'delete' && args[1] === CHROME_KEY) throw new Error('boom-chrome');
  };
  const r = H.uninstall(deps({ runReg }));
  assert.strictEqual(r.ok, false, '任一键删除失败应返回 ok:false');
  assert.ok(
    attempted.some((a) => a[0] === 'delete' && a[1] === EDGE_KEY),
    'Chrome 失败后仍必须尝试删除 Edge'
  );
  assert.strictEqual(r.failed.length, 1);
  // 只数条数不够：记错浏览器（把 Edge 记为失败）同样能过
  assert.match(String(r.failed[0]), /Chrome/i, '失败明细必须指向真正失败的浏览器 Chrome');
  ok('卸载：两个键都尝试，失败汇总为 ok:false');
}

// ── ② 卸载：delete 报"找不到"视为成功（键本就不存在）──
{
  const attempted = [];
  const runReg = (args) => {
    attempted.push(args);
    if (args[0] === 'delete') {
      const e = new Error('reg failed');
      e.stderr = '错误: 系统找不到指定的注册表项或值。';
      throw e;
    }
  };
  const r = H.uninstall(deps({ runReg }));
  assert.strictEqual(r.ok, true, '键本就不存在不应算失败');
  assert.ok(attempted.some((a) => a[0] === 'delete'), '应直接尝试删除，不靠 query 预判');
  ok('卸载：键不存在不算失败');
}

// ── ③ 安装：Edge 写入失败不回滚，返回 ok:false 并列出明细 ──
{
  const d = deps({
    runReg: (args) => {
      if (args[0] === 'add' && args[1] === EDGE_KEY) throw new Error('boom-edge');
    },
  });
  const r = H.install(ID, d);
  assert.strictEqual(r.ok, false, 'Edge 注册失败应返回 ok:false');
  assert.ok(fs.existsSync(d.manifestPath), 'manifest 不得被回滚删除');
  assert.ok(r.written.some((x) => /Chrome/.test(x)), '已写入的 Chrome 应被列出');
  assert.ok(r.failed.some((x) => /Edge/.test(x)), '失败的 Edge 应被列出');
  ok('安装：失败不回滚，明细完整');
}

// ── ③b 安装：config/server.json 写失败也必须进 failed 明细（不只注册表分支有明细）──
{
  const badServer = path.join(tmp, 'server-bad.json');
  fs.writeFileSync(badServer, '{ not valid json');
  const d = deps({ serverConfigPath: badServer, runReg: () => {} });
  const r = H.install(ID, d);
  assert.strictEqual(r.ok, false, 'server.json 写失败应返回 ok:false');
  assert.ok(
    r.failed.some((x) => /server\.json|配置|config/i.test(String(x))),
    '失败明细必须包含 server.json 一项: ' + JSON.stringify(r.failed)
  );
  ok('安装：server.json 失败也进明细');
}

// ── ④ 安装：全成功 → ok:true，manifest 内容正确 ──
{
  const d = deps({ runReg: () => {} });
  const r = H.install(ID, d);
  assert.strictEqual(r.ok, true, r.message);
  const doc = JSON.parse(fs.readFileSync(d.manifestPath, 'utf8'));
  assert.deepStrictEqual(doc.allowed_origins, [`chrome-extension://${ID}/`]);
  assert.strictEqual(doc.type, 'stdio');
  assert.match(r.message, /JSONC/, '成功消息应提示 server.json 会被重写、JSONC 注释会丢失');
  ok('安装：全成功，manifest 正确且提示注释会丢');
}

// ── ⑤ 拿不到扩展 ID 时不得改写已有 manifest ──
{
  const d = { ...deps({ runReg: () => {} }), fallbackId: '' };
  fs.writeFileSync(d.manifestPath, JSON.stringify({ allowed_origins: ['chrome-extension://keepme/'] }));
  const before = fs.readFileSync(d.manifestPath, 'utf8');
  const r = H.install('', d);
  assert.strictEqual(r.ok, false, '无扩展 ID 应返回失败');
  assert.strictEqual(
    fs.readFileSync(d.manifestPath, 'utf8'),
    before,
    'origins 为空时必须先守卫、不得把已有 manifest 覆盖成空数组'
  );
  ok('无扩展 ID 时不覆盖已有 manifest');
}

// ── ⑥ 权限不足必须报失败，且仍要尝试删除 ──
{
  const attempted = [];
  const runReg = (args) => {
    attempted.push(args);
    const e = new Error('reg failed');
    e.stderr = '拒绝访问。';
    throw e;
  };
  const r = H.uninstall(deps({ runReg }));
  assert.strictEqual(r.ok, false, '权限不足时不能报成功');
  assert.ok(
    attempted.some((a) => a[0] === 'delete'),
    'query 失败不等于键不存在，仍应尝试删除'
  );
  ok('权限不足时报失败且仍尝试删除');
}

console.log(`\nhost 事务性测试 ${pass} 项通过 ✅`);
