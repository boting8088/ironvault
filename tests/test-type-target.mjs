// 目标窗口激活（--target-hwnd）：解决热键解锁后焦点漂移。
// 真实窗口用当前前台窗口做正例；负例覆盖无效句柄、标题不匹配、CLI 快速拒绝。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-type-target-'));
const VAULT = path.join(tmp, 'vault.enc');
const ENV = {
  ...process.env,
  IV_VAULT_PATH: VAULT,
  IV_LOG_DIR: path.join(tmp, 'logs'),
  IV_NO_QUICK_UNLOCK: '1',
  IV_QUICK_UNLOCK_POLICY_PATH: path.join(tmp, 'policy.json'),
  IV_QUICK_UNLOCK_CACHE_PATH: path.join(tmp, 'cache.json'),
  IV_SECOND_FACTOR_PATH: path.join(tmp, 'sf.json'),
};
process.env.IV_VAULT_PATH = VAULT;
process.env.IV_LOG_DIR = path.join(tmp, 'logs');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const V = await import(pathToFileURL(path.join(ROOT, 'src', 'vault.js')).href);
const U = await import(pathToFileURL(path.join(ROOT, 'src', 'util.js')).href);
const PW = 'type-target-pw';
await V.createVault(PW);
await V.saveEntries(PW, [{ id: 'e1', title: 'target-entry', username: 'u', password: 'p', url: 'https://example.com', note: '', created: Date.now() }]);

let pass = 0;
let skip = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };
const skipped = (n) => { console.log('  ⚠ SKIP ' + n + ' — 前台窗口不可用（锁屏/无交互桌面）'); skip++; };
const cli = path.join(ROOT, 'src', 'cli.js');
const runType = (args, input) => spawnSync(process.execPath, [cli, 'type', ...args], {
  cwd: ROOT, env: ENV, encoding: 'utf8', input, timeout: 30000,
});

// 依赖真实前台窗口的断言（①/②/⑧）在锁屏或非交互桌面下无法成立：
// GetForegroundWindow 返回 0。此时显式跳过而非判失败；可用 IV_TEST_NO_DESKTOP=1 强制走跳过分支自测。
const fgStart = U.getForegroundWindowHandle();
const hasDesktop = process.env.IV_TEST_NO_DESKTOP !== '1' && Number.isInteger(fgStart) && fgStart > 0;
if (!hasDesktop) console.log('  ⚠ 前台窗口不可用（锁屏/无交互桌面），依赖真实窗口的断言将跳过');

// ① 当前前台窗口句柄可读（--target-hwnd 的来源）
{
  if (!hasDesktop) skipped('前台窗口句柄可读');
  else {
    const hwnd = U.getForegroundWindowHandle();
    assert.ok(Number.isInteger(hwnd) && hwnd > 0, '应能读到当前前台窗口句柄');
    ok('前台窗口句柄可读');
  }
}

// ② 标题不匹配：不键入、fail-closed
{
  if (!hasDesktop) skipped('目标窗口标题不匹配 → 拒绝键入');
  else {
    const hwnd = U.getForegroundWindowHandle();
    const r = U.typeIntoActiveWindow('probe', { targetHwnd: hwnd, requireTitle: '__no_such_window_title__' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.mismatch, true);
    ok('目标窗口标题不匹配 → 拒绝键入');
  }
}

// ③ 无效句柄：拒绝，不键入
{
  const r = U.typeIntoActiveWindow('probe', { targetHwnd: 999999999 });
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /不存在|无效/);
  ok('无效窗口句柄 → 拒绝键入');
}

// ④ CLI 参数非法：不要求解锁，立即失败
{
  const r = runType(['target-entry', '--target-hwnd', 'abc'], '');
  assert.notStrictEqual(r.status, 0, '非法 --target-hwnd 必须非零退出');
  assert.match((r.stdout || '') + (r.stderr || ''), /target-hwnd/);
  ok('CLI 非法 --target-hwnd 快速失败');
}

// ⑤ CLI 有效参数但句柄不存在：解锁后激活失败，不键入
{
  const r = runType(['target-entry', '--target-hwnd', '999999999'], `${PW}\n`);
  assert.notStrictEqual(r.status, 0, '不存在的窗口句柄必须导致失败');
  assert.match((r.stdout || '') + (r.stderr || ''), /目标窗口|窗口/);
  ok('CLI 目标窗口激活失败 → 不键入并失败');
}

// ⑥ hotkey.ahk 契约：拉起 CLI 前捕获前台窗口并传 --target-hwnd
{
  const hk = fs.readFileSync(path.join(ROOT, 'assets', 'hotkey.ahk'), 'utf8');
  assert.match(hk, /WinGet,\s*targetId,\s*ID,\s*A/, 'hotkey 必须先捕获前台窗口 ID');
  assert.match(hk, /--target-hwnd\s+%targetId%/, 'hotkey 必须把窗口句柄传给 iv type');
  ok('hotkey.ahk 捕获前台窗口并传 --target-hwnd');
}

// ⑦ dry-run 必须围绕「目标句柄」说话：句柄不存在要明确报错
//   （旧实现的「当前前台」读的是运行命令的终端，查不到目标应用的标题）
{
  const r = runType(['target-entry', '--dry-run', '--target-hwnd', '999999999'], `${PW}\n`);
  assert.strictEqual(r.status, 0, String(r.stderr || '').slice(0, 200));
  assert.match(r.stdout, /目标窗口/, 'dry-run 应显示目标窗口标题行');
  assert.match(r.stdout, /句柄不存在/, '不存在的句柄必须明确报错，不得静默显示空标题');
  ok('dry-run 对不存在的目标句柄明确报错');
}

// ⑧ dry-run 有有效句柄时同时显示目标标题与当前前台（含各自匹配标注）
{
  if (!hasDesktop) skipped('dry-run 同时显示目标标题与当前前台');
  else {
    const hwnd = U.getForegroundWindowHandle();
    const r = runType(['target-entry', '--dry-run', '--target-hwnd', String(hwnd)], `${PW}\n`);
    assert.strictEqual(r.status, 0, String(r.stderr || '').slice(0, 200));
    assert.match(r.stdout, /目标窗口/, '应显示目标窗口标题');
    assert.match(r.stdout, /当前前台/, '应同时显示当前前台供对照');
    ok('dry-run 同时显示目标标题与当前前台');
  }
}

console.log(`\ntype 目标窗口测试 ${pass} 项通过${skip ? `，${skip} 项跳过` : ''} ${skip ? '⚠' : '✅'}`);
