// AutoType 激活序列守卫。
// 设计（2026-11-18 方案 C，按 KeePass 2.x / bw-picker 的生产纪律）：
// ALT 按下/抬起仍用于让后台进程取得前台权限（去掉它后台激活会 exit 44），
// 但 ALT 抬起会让目标进入菜单激活态吞掉首个按键——解法不再是牺牲键 F13，
// 而是 KeePass AutoTypeReleaseAltWithKeyPress 同款：发一次 LMENU(0xA4) down/up
// 退出菜单态，并释放所有卡住的修饰键。二者必须配套出现。
// 字面文本默认走 SendInput KEYEVENTF_UNICODE；剪贴板粘贴只在显式 --backend paste 时用。
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'src', 'util.js'), 'utf8');

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

const m = src.match(/const PS_TYPE_SCRIPT = \[([\s\S]*?)\]\.join\('\\n'\);/);
assert.ok(m, '未找到 PS_TYPE_SCRIPT');
const script = m[1];
const km = src.match(/const PS_KEYS_CSHA =([\s\S]*?);\n/);
assert.ok(km, '未找到 PS_KEYS_CSHA');
const csha = [...km[1].matchAll(/'((?:[^'\\]|\\.)*)'/g)]
  .map((x) => x[1].replace(/\\(['\\])/g, '$1'))
  .join('');

const hasAlt = /0x12/.test(csha) && /Activate/.test(csha);
if (hasAlt) {
  assert.match(csha, /0xA4/, '用了 ALT 抢前台就必须配套 LMENU(0xA4) down/up 退出菜单激活态');
  assert.ok(!/0x7C/.test(script) && !/0x7C/.test(csha), '不得再用牺牲键 F13(0x7C)（由 LMENU 退菜单态取代）');
  const escIdx = csha.indexOf('0xA4');
  const typeIdx = csha.search(/public static int TypeText/);
  assert.ok(escIdx >= 0 && typeIdx > escIdx, '退菜单态必须定义在键入之前并在激活流程里调用');
  assert.match(csha, /EscapeAltMenu\(\)/, '激活流程必须真的调用 EscapeAltMenu');
}
ok('ALT 抢前台与 LMENU 退菜单态配套（或不用 ALT）');

assert.match(csha, /AttachThreadInput/, '应保留 AttachThreadInput');
assert.match(csha, /SetForegroundWindow/, '应保留 SetForegroundWindow');
assert.match(script, /AppActivate/, '应保留 AppActivate 兜底');
assert.match(csha, /SwitchToThisWindow/, '应保留 SwitchToThisWindow 兜底');
assert.match(script, /exit 43/, '目标窗口不存在必须 fail-closed(43)');
assert.match(script, /exit 44/, '无法激活到前台必须 fail-closed(44)，不得键入');
ok('兜底链与 fail-closed 完整');

assert.match(csha, /SendInput/, '字面文本默认必须走 SendInput');
assert.match(csha, /KEYEVENTF_UNICODE|0x0004/, '字面字符必须用 KEYEVENTF_UNICODE（不逐字符模拟 Shift）');
assert.match(script, /IV_TYPE_BACKEND/, '剪贴板粘贴必须由显式后端开关控制，不得是默认');
ok('默认 SendInput UNICODE，剪贴板仅显式回退');

console.log(`\nAutoType 激活守卫测试 ${pass} 项通过 ✅`);
