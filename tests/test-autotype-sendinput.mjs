// AutoType SendInput 后端契约（方案 C：按 KeePass 2.x / KeePassXC / Bitwarden / bw-picker 的生产纪律）。
// 为什么换：WScript.Shell.SendKeys 逐字符在真实 Win11 记事本丢需 Shift 的字符（已逐字确证），
// 剪贴板+Ctrl+V 全链路又受焦点/菜单竞态影响静默落空。行业一致做法是 SendInput：
// 字面字符走 KEYEVENTF_UNICODE（不经 Shift/布局/IME，直接 WM_CHAR），可靠性来自
// 激活轮询 + 每键 Guard + 释放热键卡住的修饰键 + LMENU 退 Alt 菜单态 + 固定节拍。
// 本文件同时含真跑 PowerShell 的行为断言（不向任何真实窗口注入）：
//   ① INPUT 结构体 cbSize 必须正确（联合缺 MOUSEINPUT 会让 SendInput 静默返回 0）
//   ② TypeText 对非前台句柄必须在任何 SendInput 之前 Guard 中止（返回 -1）
//   ③ FocusInside 对无效句柄返回 false（只读探测）
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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
assert.ok(km, '未找到 PS_KEYS_CSHA（SendInput 后端的 C# 定义）');
// 只抽取单引号字符串字面量再拼接（受限解析，不编译代码）
const csha = [...km[1].matchAll(/'((?:[^'\\]|\\.)*)'/g)]
  .map((x) => x[1].replace(/\\(['\\])/g, '$1'))
  .join('');
assert.ok(csha.length > 200, 'C# 片段解析结果过短，抽取失败');
assert.ok(!csha.includes("'"), 'C# 片段不得含单引号（会截断 PowerShell 单引号字符串）');

// 从 JS 数组源码里取出「纯 PowerShell 行」（剥掉 JS 引号与尾逗号；含常量拼接的行不取）
const psLine = (pred) => {
  for (const raw of script.split('\n')) {
    const l = raw.trim();
    const m = l.match(/^'(.*)',$/) || l.match(/^"(.*)",$/);
    if (!m) continue;
    const inner = m[1].replace(/\\(['"\\])/g, '$1');
    if (pred(inner)) return inner;
  }
  return null;
};

// ── ① 注入原语：SendInput + KEYEVENTF_UNICODE ──
assert.match(csha, /SendInput/, '必须用 SendInput，而不是 WScript.Shell.SendKeys');
assert.match(csha, /KEYEVENTF_UNICODE|0x0004/, '字面字符必须走 KEYEVENTF_UNICODE（绕开 Shift/布局/IME）');
assert.match(csha, /KEYBDINPUT/, '必须声明 KEYBDINPUT');
assert.match(csha, /MOUSEINPUT/, 'INPUT 联合必须含 MOUSEINPUT，否则 cbSize 偏小、SendInput 静默失败');
assert.match(csha, /StructLayout\(LayoutKind\.Explicit\)/, '联合必须用 Explicit 布局');
assert.match(csha, /Marshal\.SizeOf/, 'cbSize 必须取 Marshal.SizeOf，不得写死');
ok('SendInput + KEYEVENTF_UNICODE + 正确的 INPUT 联合布局');

// ── ② 每字符 Guard：前台句柄（＋可选标题子串）漂移即中止 ──
assert.match(csha, /GetForegroundWindow\(\)\s*!=\s*hwnd/, 'Guard 必须逐字符比对前台句柄');
// 精确取 TypeText 方法体（到下一个 public static 为止），断言 Guard 在它的循环体内
const ttIdx = csha.indexOf('public static int TypeText(IntPtr hwnd, string text, int cadenceMs, string expect)');
assert.ok(ttIdx >= 0, '必须有带 expect 的 TypeText 重载');
const ttBody = csha.slice(ttIdx, csha.indexOf('public static', ttIdx + 10));
assert.match(ttBody, /for\s*\(/, 'TypeText 必须逐字符循环');
const forIdx = ttBody.search(/for\s*\(/);
const guardIdx = ttBody.indexOf('Guard(', forIdx);
assert.ok(guardIdx > forIdx, 'Guard 调用必须在循环体内（每键前），不是只在开头查一次');
assert.ok(ttBody.indexOf('Send(', forIdx) > guardIdx, 'Guard 必须在 SendInput 之前');
assert.match(ttBody, /return -1/, 'Guard 失败必须返回中止码，不得继续注入');
ok('每字符 Guard 在循环体内且先于注入，漂移即中止');

// ── ③ 修饰键纪律：等用户松手 + 释放卡住的键 + LMENU 退 Alt 菜单态 ──
assert.match(csha, /GetAsyncKeyState/, '必须用 GetAsyncKeyState 等用户释放热键修饰键');
for (const vk of ['0x10', '0x11', '0x12', '0x5B', '0x5C']) {
  assert.ok(csha.includes(vk), '必须释放修饰键 VK ' + vk + '（Shift/Ctrl/Alt/LWin/RWin）');
}
assert.match(csha, /KEYEVENTF_KEYUP|0x0002/, '释放必须是 KEYUP 事件');
assert.match(csha, /0xA4/, '必须发 LMENU(0xA4) down/up 退出 Alt 菜单激活态（KeePass AutoTypeReleaseAltWithKeyPress 同款）');
ok('修饰键等待/释放 + LMENU 退菜单态');

// ── ④ 激活轮询与焦点落点判定 ──
assert.match(csha, /GetGUIThreadInfo/, 'FocusInside 必须用 GetGUIThreadInfo 取真实焦点控件');
assert.match(csha, /GetAncestor/, '必须用 GetAncestor 判焦点是否落在目标顶层窗口内');
assert.match(csha, /GA_ROOT|,\s*2\)/, 'GetAncestor 必须取 GA_ROOT(2)（CEF/WebView2 焦点在子窗口）');
// 真机取证（focus-diag）：SetForegroundWindow/Activate 只置前顶层窗口，子控件焦点要靠
// AppActivate 恢复，故激活成功后也必须 AppActivate 一次。
// 但 FocusInside 不得把「焦点等于顶层窗口」判 false：WPF/WinUI 是单 HWND 应用，
// hwndFocus 就是顶层窗口自身（wpf-diag 实测 focusEqualsRoot=True），严格规则会整类误拒。
const fiIdx = csha.indexOf('public static bool FocusInside');
const fiBody = csha.slice(fiIdx, csha.indexOf('public static', fiIdx + 10));
assert.ok(!/hwndActive/.test(fiBody), 'FocusInside 不得用 hwndActive 兜底（前台窗口≠键盘焦点）');
assert.ok(!/f == root/.test(fiBody), '不得拒绝 focus==root：WPF/WinUI 单 HWND 应用会被整类误拒');
assert.match(fiBody, /f == IntPtr\.Zero/, '无焦点时必须判 false');
assert.ok((script.match(/AppActivate/g) || []).length >= 2, '激活成功后也必须 AppActivate 恢复子控件焦点，不能只在兜底路径用');
assert.match(script, /Activate|WaitForeground/, '激活后必须轮询确认真成前台，而不是发完 SetForegroundWindow 就键入');
assert.match(csha, /Thread\.Sleep\(25\)|Sleep\(25\)/, '激活轮询节拍 25ms（bw-picker ≤40×25ms）');
ok('激活轮询 + FocusInside 焦点落点判定');

// ── ⑤ 节拍：TypeText 内按 cadenceMs 休眠，且脚本传入值落在行业 4–35ms 区间 ──
assert.match(ttBody, /Thread\.Sleep\(cadenceMs\)/, '字符间必须按 cadenceMs 休眠');
const cadCall = script.match(/TypeText\([^)]*?,\s*(\d+)\s*,/);
assert.ok(cadCall, '脚本必须给 TypeText 传字符节拍');
const cadMs = Number(cadCall[1]);
assert.ok(cadMs >= 4 && cadMs <= 35, '字符节拍应在 4–35ms（KeePass ~35ms、bw-picker 4ms），实际 ' + cadMs);
ok('字符间节拍在行业区间内（' + cadMs + 'ms）');

// ── ⑥ 剪贴板只能是显式 opt-in，不得是默认路径 ──
assert.match(script, /IV_TYPE_BACKEND/, '必须有后端选择环境变量');
const clipIdx = script.indexOf('PVTypeClp');
assert.ok(clipIdx > 0, '剪贴板后端仍应保留（显式回退）');
const gateIdx = script.indexOf('IV_TYPE_BACKEND');
assert.ok(gateIdx < clipIdx, '剪贴板分支必须在 backend 判定之后（默认不得走剪贴板）');
assert.match(script, /-eq\s*"paste"|===\s*'paste'/, '只有显式 paste 才走剪贴板');
ok('剪贴板降为显式 opt-in 回退');

// ── ⑦ 旧 hack 必须消失 ──
assert.ok(!/0x7C/.test(script), '不得再用牺牲键 F13(0x7C) 吸收菜单吞键（改由 LMENU 退菜单态解决）');
assert.ok(!/SendKeys/.test(script), '默认路径不得再回退 WScript.Shell.SendKeys');
ok('F13 牺牲键与 SendKeys 回退已移除');

// ── ⑧ fail-closed 退出码齐全且 Node 侧有对应 reason ──
for (const code of [42, 43, 44, 45, 46, 47]) {
  assert.ok(script.includes('exit ' + code), '脚本必须有 exit ' + code);
  assert.ok(src.includes('r.status === ' + code), 'Node 侧必须映射退出码 ' + code);
}
assert.match(src, /焦点不在目标窗口|焦点未落在目标/, '45 应有可读原因（焦点不在目标窗口内）');
assert.match(src, /前台窗口.*漂移|键入过程中.*漂移|已中止/, '46 应有可读原因（键入中途焦点漂移）');
assert.match(src, /SendInput.*失败|完整性级别|UIPI/, '47 应提示 SendInput 失败（常见于 UIPI 完整性级别不足）');
ok('fail-closed 退出码 42–47 与原因映射齐全');

// ── ⑨ 静态脚本：载荷仍走 base64 环境变量，不拼进脚本文本 ──
assert.match(script, /IV_TYPE_PARTS_B64/, '结构化片段必须经 base64 环境变量传入');
assert.ok(!/\+\s*\$payload/.test(script), '不得把载荷拼进脚本/命令行');
ok('载荷不进脚本文本与 argv');

// ── ⑩ 真跑 PowerShell：结构体尺寸 / Guard 先于注入 / FocusInside 只读 ──
if (process.platform === 'win32') {
  const probe = [
    "Add-Type -TypeDefinition '" + csha + "';",
    "Write-Output ('PTR=' + [IntPtr]::Size)",
    "Write-Output ('SIZE=' + [PVKeys]::InputSize())",
    "Write-Output ('GUARD=' + [PVKeys]::TypeText([IntPtr]999999999, 'x', 12))",
    "Write-Output ('FOCUS=' + [PVKeys]::FocusInside([IntPtr]999999999))",
    "Write-Output ('CHORD=' + [PVKeys]::Chord([IntPtr]999999999, 0x11, 0x56, 0, ''))",
  ].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
    input: probe, encoding: 'utf8', timeout: 60000,
  });
  assert.strictEqual(r.status, 0, 'C# 必须能编译并运行：' + (r.stderr || '').slice(0, 400));
  const out = String(r.stdout || '');
  const ptr = Number((out.match(/PTR=(\d+)/) || [])[1]);
  const size = Number((out.match(/SIZE=(\d+)/) || [])[1]);
  assert.ok(ptr === 4 || ptr === 8, '应读到 IntPtr 尺寸');
  assert.strictEqual(size, ptr === 8 ? 40 : 28, 'INPUT cbSize 必须是 x64=40 / x86=28，实际 ' + size);
  assert.match(out, /GUARD=-1/, '非前台句柄必须在任何注入前 Guard 中止（-1）');
  assert.match(out, /FOCUS=False/, '无效句柄的 FocusInside 必须为 false');
  assert.match(out, /CHORD=-1/, '无效句柄的 Chord 必须在任何注入前 Guard 中止（-1）');
  ok('真机：INPUT cbSize 正确 / Guard 先于注入 / FocusInside 只读判定 / Chord 同样先 Guard');
} else {
  console.log('  - 非 Windows，跳过真机 PowerShell 探针');
}

// ── ⑪ 空 requireTitle 不得抛错（真机取证：空环境变量在 PS 里是 $null，
//    `$expect -ne ''` 为真 → `$expect.ToLower()` 抛 InvokeMethodOnNull，污染 stderr）──
{
  const expectLine = psLine((l) => l.includes('IV_TYPE_EXPECT'));
  const guardLine = psLine((l) => l.includes('exit 42'));
  assert.ok(expectLine && guardLine, '应能取出标题校验相关行');
  const probe = [expectLine, '$t = "Some Window Title"', guardLine, 'Write-Output "TITLECHECK-OK"'].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
    input: probe, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, IV_TYPE_EXPECT: '' },
  });
  assert.strictEqual(r.status, 0, '空校验目标不应导致非零退出');
  assert.match(String(r.stdout || ''), /TITLECHECK-OK/, '空校验目标应跳过校验继续执行');
  assert.strictEqual(String(r.stderr || '').trim(), '', '空校验目标不得产生 PowerShell 错误：' + String(r.stderr || '').slice(0, 300));
  ok('空 requireTitle 不抛错（真跑 PowerShell 验证）');
}

// ── ⑫ 空环境变量在 PS 里是 $null：四个读取必须 [string] 强制转换 ──
// 否则不带 --target-hwnd 的普通 iv type 会误入激活分支（$null -ne "" 为真）→ exit 43。
for (const v of ['IV_TYPE_TARGET_HWND', 'IV_TYPE_PARTS_B64', 'IV_TYPE_BACKEND', 'IV_TYPE_EXPECT']) {
  assert.ok(script.includes('[string]$env:' + v), v + ' 必须 [string] 强制转换');
}
{
  const targetLine = psLine((l) => l.includes('[string]$env:IV_TYPE_TARGET_HWND'));
  const actLine = psLine((l) => l.includes('exit 43'));
  assert.ok(targetLine && actLine, '应能取出激活相关行');
  const probe = ["Add-Type -TypeDefinition '" + csha + "';", targetLine, actLine, 'Write-Output "NOTARGET-OK"'].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
    input: probe, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, IV_TYPE_TARGET_HWND: '' },
  });
  assert.strictEqual(r.status, 0, '空句柄不得误判为目标窗口不存在（exit 43）');
  assert.match(String(r.stdout || ''), /NOTARGET-OK/, '空句柄应跳过激活继续执行');
  assert.strictEqual(String(r.stderr || '').trim(), '', '空句柄路径不得产生 PowerShell 错误');
  ok('空环境变量按空串处理（不带 --target-hwnd 的普通键入不被误拒）');
}

// ── ⑬ 标题不匹配必须在激活之前拒绝（激活会发 ALT/LMENU/修饰键 KEYUP，
//    拒绝路径不该往用户正在用的窗口里注入任何按键；也让测试套件不占桌面）──
{
  const rejectIdx = script.indexOf('exit 42');
  const activateIdx = script.indexOf('::Activate(');
  assert.ok(rejectIdx >= 0 && activateIdx >= 0, '应同时存在标题拒绝与激活调用');
  assert.ok(rejectIdx < activateIdx, '标题校验必须先于激活：不匹配时不得注入任何按键');
  assert.match(script, /\$pre = \$th/, '给了目标句柄时应校验目标窗口自身的标题，而不是当前前台');
  ok('标题不匹配在激活前拒绝（拒绝路径零注入）');
}

// ── ⑭ WinUI3 激活振荡：必须等焦点稳定再键入，且 Guard 给瞬时切换宽限 ──
// 真机取证（fg-trace2）：Win11 记事本的编辑框 RichEditD2DPT 归属主窗，但激活后
// 前台会在主窗与同进程『主机弹出窗口』(InputSiteWindowClass) 间振荡约 2s 才稳定；
// 旧实现在振荡期就判漂移中止（13:51:58.902），而编辑框 13:52:00.300 才拿到焦点。
{
  const wrIdx = csha.indexOf('public static bool WaitReady');
  assert.ok(wrIdx >= 0, '必须有 WaitReady：等前台与焦点归属稳定后再键入');
  const wrBody = csha.slice(wrIdx, csha.indexOf('public static', wrIdx + 10));
  assert.match(wrBody, /GetForegroundWindow\(\) == h/, 'WaitReady 必须要求前台等于目标');
  assert.match(wrBody, /FocusInside\(h\)/, 'WaitReady 必须要求焦点归属目标');
  assert.match(wrBody, /stable|consecutive|hits/, 'WaitReady 必须要求连续多次采样稳定，不能被瞬时状态骗过');
  assert.match(script, /WaitReady\(/, '脚本必须在键入前调用 WaitReady');
  const wrCall = script.indexOf('WaitReady(');
  const typeCall = script.indexOf('::TypeText(');
  assert.ok(wrCall < typeCall, 'WaitReady 必须在 TypeText 之前');
  assert.ok(script.slice(wrCall, typeCall).includes('exit 45'), '稳定超时必须 fail-closed(45)，不得抢打');
  const gIdx = csha.indexOf('static bool Guard');
  const gBody = csha.slice(gIdx, csha.indexOf('public static', gIdx + 10));
  assert.match(gBody, /while|for\s*\(/, 'Guard 失配后必须宽限重试（等前台回到目标），不能立即判死');
  assert.match(gBody, /Thread\.Sleep/, '宽限必须轮询等待而非忙等');
  ok('WinUI3 振荡：稳定后再键入 + Guard 宽限重试');
}

// ── ⑮ 必须用事前记录的目标句柄，不得激活后重取前台当目标 ──
// 真机取证：Win11 记事本同进程有主窗与浮层宿主(PopupWindowSiteBridge)；激活后若浮层
// 在前台，重取前台就会把浮层当目标 → 字符打进浮层并报漂移。用户明确指出应事前记好句柄。
// 另：AppActivate 按进程激活可能挑中同进程的兄弟窗口，必须按目标窗口标题激活。
assert.match(script, /\$h = \$th/, '给了 --target-hwnd 时必须用记录的句柄作为键入目标');
assert.ok(!/AppActivate\(\[int\]\$tp/.test(script), '不得按进程 ID 激活（同进程多窗口会挑中浮层宿主）');
assert.match(script, /AppActivate\(\$t\)/, '必须按目标窗口标题激活');
assert.match(script, /T=NO_FOREGROUND"; exit 44/, '前台不是目标时必须 fail-closed(44)，不得直接开打');
ok('用事前记录的句柄 + 按标题激活 + 失败 fail-closed');

// ── ⑯ 目标已在前台时必须跳过激活 ──
// 真机取证（CDP 三变体）：Chromium 页面上，目标窗口本来就在最前时再走一遍
// Activate()+AppActivate() 会把文档焦点打掉（hasFocus=false、输入框为空、exit 0 假成功）；
// 而「先被别的窗口抢走再激活」与「完全不激活」两条路径都逐字全对。
{
  const actLine = psLine((l) => l.includes('::Activate($th)') && l.includes('exit 44'));
  assert.ok(actLine, '应能取出主激活块');
  assert.match(actLine, /-and \[PVKeys\]::GetForegroundWindow\(\) -ne \$th/, '主激活块必须先判「目标已在前台」（否则会打掉 Chromium 页面焦点）');
  const retryLine = psLine((l) => l.includes('::Activate($th)') && l.includes('exit 44'));
  assert.ok(retryLine, '应能取出合并后的激活块');
  assert.match(retryLine, /-and \[PVKeys\]::GetForegroundWindow\(\) -ne \$th/, '合并块同样先判「目标已在前台」');
  assert.match(retryLine, /AppActivate\(\$t\)/, '恢复子控件焦点必须按目标窗口标题 AppActivate（不是进程 ID）');
  ok('目标已在前台时跳过激活（避免打掉页面焦点）');
}

// ── ⑰ 软激活优先：只 SetForegroundWindow、不发任何按键 ──
// 真机取证（CDP V3/V4）：从后台激活 Chromium 时，Activate() 里的 ALT/LMENU/修饰键 KEYUP
// 会把页面文档焦点打掉（hasFocus=false、输入框空、exit 0）；同条件下改用无按键激活则逐字全对。
{
  const softIdx = csha.indexOf('public static bool ActivateSoft');
  assert.ok(softIdx >= 0, '必须有 ActivateSoft（无按键激活）');
  const softBody = csha.slice(softIdx, csha.indexOf('public static', softIdx + 10));
  assert.match(softBody, /SetForegroundWindow/, 'ActivateSoft 应走 SetForegroundWindow');
  assert.match(softBody, /AttachThreadInput/, 'ActivateSoft 应保留 AttachThreadInput');
  assert.ok(!/Send\(/.test(softBody), 'ActivateSoft 不得发送任何按键（ALT/LMENU 会打掉 Chromium 页面焦点）');
  const hardLine = psLine((l) => l.includes('::Activate($th)') && l.includes('exit 44'));
  assert.ok(hardLine, '应能取出主激活块');
  const softPos = hardLine.indexOf('::ActivateSoft(');
  const hardPos = hardLine.indexOf('::Activate($th)');
  assert.ok(softPos >= 0 && softPos < hardPos, '主激活块必须先软激活，失败才退硬激活');
  ok('软激活优先（无按键），硬激活仅作回退');
}

// ── ⑱ paste 后端必须是按住修饰键的和弦，不得用逐键 TypeKey 拼 Ctrl+V ──
// 真机取证（probe-paste-backend）：TypeKey 每次事件都是 down+up 成对发送，
// 两次调用等于「Ctrl 按下立刻抬起，再打一个 v」——目标窗口只收到字面字符 v。
{
  const chIdx = csha.indexOf('public static int Chord');
  assert.ok(chIdx >= 0, '必须有 Chord（按住修饰键再按主键）');
  const chBody = csha.slice(chIdx, csha.indexOf('public static', chIdx + 10));
  assert.match(chBody, /KEYEVENTF_KEYUP/, 'Chord 必须含抬起事件');
  assert.match(chBody, /n\s*!=\s*4/, 'Chord 必须校验 4 个事件都注入成功（修饰键 down/主键 down+up/修饰键 up）');
  const modDown = chBody.indexOf('KEYEVENTF_SCANCODE)');
  const modUp = chBody.lastIndexOf('KEYEVENTF_KEYUP)');
  assert.ok(modDown > 0 && modUp > modDown, 'Chord 的事件顺序：修饰键 down 在前、修饰键 up 在最后');
  const pasteStart = script.indexOf('$backend -eq "paste"');
  assert.ok(pasteStart > 0, '应能定位 paste 分支');
  const pasteChunk = script.slice(pasteStart, script.indexOf('\n', pasteStart));
  assert.match(pasteChunk, /::Chord\(\$h, 0x11, 0x56/, 'paste 分支必须用 Chord 发送 Ctrl+V');
  assert.doesNotMatch(pasteChunk, /TypeKey\(\$h, 0x11/, 'paste 分支不得用 TypeKey 单独发 Ctrl（会立刻抬起变成字面 v）');
  ok('paste 后端用 Chord 按住 Ctrl 发送 V');
}

// ── ⑲ 高完整性目标必须注入前拒绝（UIPI 在投递层丢弃，SendInput 仍返回成功）──
// 真机取证（probe-uipi）：中完整性 CLI 向管理员窗口键入，exit 0 且报「已键入」，
// 目标文本框零字符；同权限（提权 CLI）则逐字成功。只能在注入前比完整性级别。
{
  assert.match(csha, /GetTokenInformation/, '必须先取令牌完整性级别（TokenIntegrityLevel）再键入');
  assert.match(csha, /public static int CurrentIntegrity/, '必须有当前进程完整性查询');
  assert.match(csha, /public static int WindowIntegrity|public static bool TargetHigherIntegrity/, '必须有目标窗口完整性查询');
  const rej49 = script.indexOf('exit 49');
  assert.ok(rej49 > 0, '目标完整性更高时必须 exit 49（fail-closed）');
  const titleRej = script.indexOf('exit 42');
  const act = script.indexOf('::Activate(');
  assert.ok(rej49 > titleRej, '完整性检查应在标题校验之后（标题不匹配优先报 42）');
  assert.ok(rej49 < act, '完整性检查必须早于激活（拒绝路径零注入）');
  assert.match(src, /r\.status === 49/, 'Node 侧必须映射退出码 49');
  assert.match(src, /管理员|更高权限|完整性/, '49 必须有可读原因（目标以更高权限运行）');
  ok('高完整性目标：注入前按完整性级别拒绝（49）');
}

// ── ⑳ 真跑 PowerShell：完整性级别探测本身可用 ──
if (process.platform === 'win32') {
  const probe = [
    "Add-Type -TypeDefinition '" + csha + "';",
    "Write-Output ('CURIL=' + [PVKeys]::CurrentIntegrity())",
    "Write-Output ('WINIL=' + [PVKeys]::WindowIntegrity([IntPtr]999999999))",
    "Write-Output ('HIGHER=' + [PVKeys]::TargetHigherIntegrity([IntPtr]999999999))",
  ].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { input: probe, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(r.status, 0, '完整性探测必须能编译运行：' + (r.stderr || '').slice(0, 300));
  const out = String(r.stdout || '');
  const cur = Number((out.match(/CURIL=(\d+)/) || [])[1]);
  assert.ok([0x1000, 0x2000, 0x3000].includes(cur), '当前进程完整性应为 medium/high/system，实际 ' + cur);
  assert.match(out, /WINIL=-1/, '无效句柄的目标完整性必须返回 -1（不得误判为更高）');
  assert.match(out, /HIGHER=False/, '无效句柄不得被判为更高完整性');
  ok('真机：当前/目标完整性可查，未知目标不误拒');
}

console.log(`\nAutoType SendInput 后端契约 ${pass} 项通过 ✅`);
