// 通用工具：掩码密码输入、剪贴板复制、表格输出、随机密码
import { randomBytes, randomInt, createHash } from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline';
import { spawnSync, spawn } from 'node:child_process';
import { CLIPBOARD_CLEAR_MS } from './config.js';

// 非 TTY（管道/重定向）下，统一一次性读取 fd 0 全部内容，按行缓冲，
// 多次调用依次消费一行。避免每次新建 readline 实例导致后续读取挂起。
let _stdinLines = null;
let _stdinIdx = 0;
function readStdinAll() {
  if (_stdinLines) return;
  try {
    const buf = fs.readFileSync(0, 'utf8');
    _stdinLines = buf.split(/\r?\n/);
  } catch {
    _stdinLines = [];
  }
}

// 掩码输入的字符流解析（纯函数，便于测试）。
// raw 模式下 data 事件可能一次送来多个字符（粘贴），必须逐字符判定，否则回车会被吞进密码。
// 返回 { value, done, cancel, out }：out 是需要回显的字符（'*' 或退格的擦除序列）。
export function feedMaskedInput(value, chunk) {
  let v = value;
  let out = '';
  const chars = [...String(chunk)];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '\r' || ch === '\n') return { value: v, done: true, out };
    // raw 模式下 Ctrl+C / Ctrl+D 不是信号，是普通字节，必须显式识别
    if (ch === '\x03' || ch === '\x04') return { value: v, cancel: true, out };
    if (ch === '\x1b') {
      // ESC 只有在"单独一个"时才算取消：ESC + [ 或 O 是方向键/功能键序列（CSI/SS3），
      // 直接当取消会让用户按一下方向键就把密码提示打掉。整段忽略，不写入值。
      const next = chars[i + 1];
      if (next === '[' || next === 'O') {
        i += 1;
        while (i + 1 < chars.length && !(chars[i + 1] >= '@' && chars[i + 1] <= '~')) i += 1;
        i += 1;
        continue;
      }
      return { value: v, cancel: true, out };
    }
    if (ch === '\x7f' || ch === '\b') {
      if (v.length) { v = v.slice(0, -1); out += '\b \b'; }
      continue;
    }
    if (ch >= ' ' || ch === '\t') { v += ch; out += '*'; }
  }
  return { value: v, done: false, cancel: false, out };
}

// 统一读取一行。silent=true 时不回显（用于主密码），且不打印输入内容。
export function nextLine(question, { silent = false } = {}) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      readStdinAll();
      const line = _stdinLines[_stdinIdx++] ?? '';
      // 消费后立即覆盖已读行，避免明文（主密码）残留在全局缓冲区
      if (_stdinLines.length) _stdinLines[_stdinIdx - 1] = '';
      if (!silent) process.stdout.write(question + line + '\n');
      else process.stdout.write(question);
      resolve(line);
      return;
    }
    if (silent) {
      // TTY 掩码读取：raw-mode 逐字符，手动打印 '*'。结束不 pause（由 cli.js 进程退出兜底）。
      process.stdout.write(question);
      process.stdin.resume();
      process.stdin.setRawMode(true);
      let val = '';
      const onData = (chunk) => {
        const r = feedMaskedInput(val, chunk);
        val = r.value;
        if (r.out) process.stdout.write(r.out);
        if (r.done) { cleanup(); resolve(val); return; }
        if (r.cancel) { cleanup(); process.exit(1); }
      };
      const cleanup = () => {
        process.stdin.removeListener('data', onData);
        process.stdin.removeListener('end', onEnd);
        process.stdin.removeListener('error', onError);
        process.stdin.setRawMode(false);
        process.stdout.write('\n');
      };
      // EOF/流错误必须落定 Promise 并恢复终端，否则 raw 模式残留且调用方永久挂起
      const onEnd = () => { cleanup(); resolve(val); };
      const onError = (e) => { cleanup(); reject(e); };
      process.stdin.on('data', onData);
      process.stdin.on('end', onEnd);
      process.stdin.on('error', onError);
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.question(question, (a) => { rl.close(); resolve(a); });
  });
}

// 终端掩码读取主密码（非 TTY 时退化为静默读取一行）
export function promptPassword(question = '主密码: ') {
  return nextLine(question, { silent: true });
}

// 自动清空的判定：只有当前剪贴板文本确实是我们复制的那段才清。
// 剪贴板里是图片/文件列表时 Get-Clipboard 返回空串——旧逻辑把空串当"内容未变"，
// 会误清用户后来复制的图片。
export function shouldClearClipboard(currentText, copiedText) {
  return String(currentText) === String(copiedText).trim();
}

// 复制到剪贴板（Windows 用 clip；macOS 用 pbcopy；Linux 用 xclip）。
// 返回 Promise：在自动清空执行完毕后 resolve。CLI 调用方必须 await 它保持进程存活——
// 否则 process.exit 会杀掉清空定时器，密码将无限期留在剪贴板（自动清空形同虚设）。
export function copyToClipboard(text) {
  try {
    if (process.platform === 'win32') {
      // 与 popup 复制同源：带「排除剪贴板历史 / 排除云同步」标记写入，
      // 否则密码会进 Win+V 历史与云剪贴板（clip.exe 不支持该标记）。
      const w = copyClipboardSensitive(text);
      if (!w.ok) throw new Error(w.reason || '未知原因');
    } else if (process.platform === 'darwin') {
      spawnSync('pbcopy', [], { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
    } else {
      spawnSync('xclip', ['-selection', 'c'], {
        input: text,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    }
    // 定时清空剪贴板（尽力而为）：清除前先读当前内容，
    // 若已被用户复制其他内容则跳过，避免覆盖用户后续操作
    return new Promise((resolve) => {
      setTimeout(() => {
        try {
          if (process.platform === 'win32') {
            const cur = spawnSync('powershell.exe', [
              '-NoProfile', '-NonInteractive', '-Command',
              'Get-Clipboard',
            ], { encoding: 'utf8' }).stdout?.trim() ?? '';
            if (shouldClearClipboard(cur, text)) {
              // 真空置空（EmptyClipboard），而非写空格占位——
              // clip.exe 无法写空剪贴板的历史限制，改用 WinForms Clear
              spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
                'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::Clear()'], {
                stdio: ['pipe', 'ignore', 'ignore'],
                timeout: 15000,
              });
            }
          }
        } catch {}
        resolve();
      }, CLIPBOARD_CLEAR_MS);
    });
  } catch (e) {
    throw new Error('复制到剪贴板失败: ' + e.message);
  }
}

// 终端显示宽度：中日韩全角/emoji 按 2 列，其余按 1 列
function charWidth(cp) {
  if (cp >= 0x1100 && cp <= 0x115f) return 2;
  if (cp >= 0x2e80 && cp <= 0xa4cf) return 2;
  if (cp >= 0xac00 && cp <= 0xd7a3) return 2;
  if (cp >= 0xf900 && cp <= 0xfaff) return 2;
  if (cp >= 0xfe30 && cp <= 0xfe4f) return 2;
  if (cp >= 0xff00 && cp <= 0xff60) return 2;
  if (cp >= 0xffe0 && cp <= 0xffe6) return 2;
  if (cp >= 0x1f300 && cp <= 0x1faff) return 2;
  if (cp >= 0x20000 && cp <= 0x3fffd) return 2;
  return 1;
}
export function displayWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += charWidth(ch.codePointAt(0));
  return w;
}
function padDisplay(s, width) {
  const str = String(s);
  return str + ' '.repeat(Math.max(0, width - displayWidth(str)));
}

// 简单表格输出（不打印密码等敏感字段）
export function printTable(rows, columns) {
  if (!rows.length) {
    console.log('（空）');
    return;
  }
  const headers = columns.map((c) => c.label);
  const widths = headers.map((h, i) =>
    Math.max(displayWidth(h), ...rows.map((r) => displayWidth(r[columns[i].key] ?? '')))
  );
  const fmt = (cells) =>
    '  ' + cells.map((c, i) => padDisplay(c, widths[i])).join('  ');
  console.log(fmt(headers));
  console.log('  ' + widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) console.log(fmt(columns.map((c) => r[c.key] ?? '')));
}

// 无偏随机整数 [0, max)：对 CSPRNG 字节做「拒绝采样」，消除 `% max` 的模数偏差。
// 逐字节取随机源，落在最大整数倍区间外的字节丢弃重取，保证每个取值等概率。
function randomIntBelow(max) {
  if (max <= 0) throw new Error('max 必须为正');
  if (max === 1) return 0;
  // 单字节拒绝采样只覆盖 max<=256；更大范围（长密码的 Fisher-Yates）
  // 用 crypto.randomInt，否则 limit=0 会导致 while(b>=0) 死循环
  if (max > 256) return randomInt(max);
  const limit = Math.floor(256 / max) * max; // 最大的 256 整数倍上界
  let b;
  do {
    b = randomBytes(1)[0];
  } while (b >= limit); // 落在偏差区间则重取
  return b % max;
}

// 生成随机密码：保证含大小写/数字/符号，长度 len。
// 全程用拒绝采样取随机索引，无模数偏差（消除 CAND-001）。
export function genPassword(len = 20, useSymbols = true) {
  const lower = 'abcdefghijklmnopqrstuvwxyz';
  const upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const digits = '0123456789';
  const sym = '!@#$%^&*()-_=+[]{};:,.?';
  const pools = [lower, upper, digits, ...(useSymbols ? [sym] : [])];
  const all = pools.join('');
  const out = [];
  // 基础填充：每位无偏地从全字符池取
  for (let i = 0; i < len; i++) out.push(all[randomIntBelow(all.length)]);
  // 保证每类至少一位（前若干位强制为各池的无偏取字符）
  pools.forEach((p, i) => {
    if (i < len) out[i] = p[randomIntBelow(p.length)];
  });
  // 无偏 Fisher-Yates 洗牌，打散「每类至少一位」的固定位置
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomIntBelow(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.join('');
}

// 把凭据键入目标窗口（全局热键填充的核心）。
// Windows 默认后端 keys：PowerShell 内 SendInput + KEYEVENTF_UNICODE 逐码元注入，
// 不经 Shift/键盘布局/IME；控制键 {TAB}/{ENTER} 走 scan code。
// 显式回退 backend='paste'：整段经剪贴板 Ctrl+V 插入（占剪贴板，故非默认）。
// 两个后端都消费 buildAutotype（src/autotype.js）产出的结构化 parts
// （{kind:'text',value:原始未转义文本} / {kind:'key',value:'TAB'|'ENTER'}）。
// 第一参数 text 仍是已转义的 SendKeys 序列，只用于空值判定与 dry-run 掩码展示，
// 不再参与实际注入——不得在本函数内再次转义（历史 bug：二次转义使整个序列失效）。
// requireTitle 非空时：键入前在同一 PowerShell 进程内校验前台窗口标题包含该子串，
// 且键入过程中每字符复查（Guard），漂移即中止；不匹配以退出码 42 结束并回传实际标题。
// dryRun=true 时不实际发送。
//
// 安全实现说明：PowerShell 脚本是**完全静态**的常量（无任何字符串拼接进脚本），
// 待键入内容与校验目标经 base64 + 环境变量传入（spawnSync 的 env 只对该子进程生效）。
// 环境变量可被同用户进程读取——但模拟输入本身对同用户键盘钩子天然可见，
// 威胁面相同，不构成额外暴露；相比之下密码不进 argv（WMI 进程列表可见）与脚本文本。

// C# 窗口标题探测（GetForegroundWindow + GetWindowText）+ 静态键入脚本。
// 注意两点：① PowerShell -Command - 的 stdin 读取不支持跨行字符串——C# 片段必须
// 压成单行（实测多行单引号字符串整段静默丢失且退出码 0）；② 脚本全程无插值，
// 待键入内容与校验目标经 base64 + 环境变量传入。
const PS_CSHA =
  'using System; using System.Runtime.InteropServices; using System.Text; ' +
  'public class PVWin { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); ' +
  '[DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count); ' +
  '[DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h); ' +
  '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); ' +
  '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n); ' +
  '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid); ' +
  '[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach); ' +
  '[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra); ' +
  '[DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool altTab); }';
// SendInput 后端（2026-11-18 方案 C）：字面字符走 KEYEVENTF_UNICODE，不经 Shift/
// 键盘布局/IME，直接投递 WM_CHAR——KeePass 2.x、KeePassXC、Bitwarden 桌面、bw-picker
// 的一致做法。可靠性不靠原语本身，而靠配套纪律：激活轮询确认真成前台 → LMENU 退
// Alt 菜单态 → 等用户松开热键修饰键 → 释放卡住的修饰键 → 每字符前 Guard（前台句柄＋
// 标题子串）→ 固定节拍。任一环失败即中止，绝不把密码打进别的窗口。
// INPUT 联合必须含 MOUSEINPUT：只声明 KEYBDINPUT 会让 cbSize 偏小，SendInput 静默返回 0。
const PS_KEYS_CSHA =
  'using System; using System.Runtime.InteropServices; using System.Text; using System.Threading; ' +
  'public class PVKeys { ' +
  '[StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; } ' +
  '[StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; } ' +
  '[StructLayout(LayoutKind.Sequential)] public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; } ' +
  '[StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public HARDWAREINPUT hi; } ' +
  '[StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion U; } ' +
  '[StructLayout(LayoutKind.Sequential)] public struct RECT { public int left; public int top; public int right; public int bottom; } ' +
  '[StructLayout(LayoutKind.Sequential)] public struct GUITHREADINFO { public int cbSize; public int flags; public IntPtr hwndActive; public IntPtr hwndFocus; public IntPtr hwndCapture; public IntPtr hwndMenuOwner; public IntPtr hwndMoveSize; public IntPtr hwndCaret; public RECT rcCaret; } ' +
  '[DllImport("user32.dll")] public static extern uint SendInput(uint n, INPUT[] inputs, int cb); ' +
  '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); ' +
  '[DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n); ' +
  '[DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h); ' +
  '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); ' +
  '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n); ' +
  '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid); ' +
  '[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach); ' +
  '[DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool altTab); ' +
  '[DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint tid, ref GUITHREADINFO info); ' +
  '[DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags); ' +
  '[DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vk); ' +
  '[DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint type); ' +
  'const uint INPUT_KEYBOARD = 1; const uint KEYEVENTF_KEYUP = 0x0002; const uint KEYEVENTF_UNICODE = 0x0004; const uint KEYEVENTF_SCANCODE = 0x0008; const uint GA_ROOT = 2; ' +
  'public static int InputSize() { return Marshal.SizeOf(typeof(INPUT)); } ' +
  'static INPUT Key(ushort vk, ushort scan, uint flags) { INPUT i = new INPUT(); i.type = INPUT_KEYBOARD; i.U.ki.wVk = vk; i.U.ki.wScan = scan; i.U.ki.dwFlags = flags; i.U.ki.time = 0; i.U.ki.dwExtraInfo = IntPtr.Zero; return i; } ' +
  'static int Send(params INPUT[] ev) { return (int)SendInput((uint)ev.Length, ev, InputSize()); } ' +
  // ALT 抬起会让目标进入菜单激活态、吞掉首个真实按键。KeePass 的解法是补一次
  // LMENU down/up 退出菜单态（AutoTypeReleaseAltWithKeyPress），不是送牺牲键。
  'public static void EscapeAltMenu() { Send(Key(0xA4, 0, 0), Key(0xA4, 0, KEYEVENTF_KEYUP)); Thread.Sleep(30); } ' +
  'public static void ReleaseModifiers() { ushort[] mods = new ushort[] { 0x10, 0x11, 0x12, 0x5B, 0x5C, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5 }; foreach (ushort m in mods) Send(Key(m, 0, KEYEVENTF_KEYUP)); } ' +
  'public static bool WaitModifiersReleased(int timeoutMs) { int[] mods = new int[] { 0x10, 0x11, 0x12, 0x5B, 0x5C }; int waited = 0; while (waited < timeoutMs) { bool held = false; foreach (int m in mods) if ((GetAsyncKeyState(m) & 0x8000) != 0) held = true; if (!held) return true; Thread.Sleep(20); waited += 20; } return false; } ' +
  // SetForegroundWindow 只置前顶层窗口，不保证键盘焦点落在它的子控件上；
  // CEF/WebView2 还会把焦点放到子窗口。判据是「焦点的 GA_ROOT 等于目标」而非某个精确子控件。
  // 焦点必须落在目标顶层窗口内（含 WPF/WinUI 这类单 HWND 应用：hwndFocus 就是顶层窗口自身，
  // 真机取证 wpf-diag focusEqualsRoot=True，拒绝它会把整类应用误判为不可键入）。
  // 不用 hwndActive 兜底：前台窗口不等于键盘焦点。
  'public static bool FocusInside(IntPtr root) { GUITHREADINFO g = new GUITHREADINFO(); g.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO)); if (!GetGUIThreadInfo(0, ref g)) return false; IntPtr f = g.hwndFocus; if (f == IntPtr.Zero) return false; return GetAncestor(f, GA_ROOT) == root; } ' +
  'public static bool WaitForeground(IntPtr h, int timeoutMs) { int waited = 0; while (waited < timeoutMs) { if (GetForegroundWindow() == h) return true; Thread.Sleep(25); waited += 25; } return GetForegroundWindow() == h; } ' +
  // WinUI3 应用（Win11 记事本）激活后前台会在主窗与同进程『主机弹出窗口』间振荡约 2s，
  // 真正的编辑框（RichEditD2DPT）最后才拿到焦点。必须等前台与焦点归属连续多次采样都
  // 落在目标上再键入，否则会把应用自身的 settling 误判成用户切走（真机 fg-trace2 取证）。
  'public static bool WaitReady(IntPtr h, int timeoutMs) { int waited = 0; int stable = 0; while (waited < timeoutMs) { if (GetForegroundWindow() == h && FocusInside(h)) { stable++; if (stable >= 3) return true; } else { stable = 0; } Thread.Sleep(50); waited += 50; } return false; } ' +
  // 软激活（首选）：只置前，不发任何按键。Chromium 里 ALT/LMENU/修饰键 KEYUP 会把
  // 页面文档焦点打掉（真机 CDP V3 vs V4 对照），所以能不发键就不发。
  'public static bool ActivateSoft(IntPtr h) { if (!IsWindow(h)) return false; ShowWindow(h, 9); IntPtr fg = GetForegroundWindow(); uint p1 = 0; uint p2 = 0; uint t1 = GetWindowThreadProcessId(fg, out p1); uint t2 = GetWindowThreadProcessId(h, out p2); bool attached = t1 != t2; if (attached) AttachThreadInput(t1, t2, true); SetForegroundWindow(h); if (attached) AttachThreadInput(t1, t2, false); return WaitForeground(h, 800); } ' +
  'public static bool Activate(IntPtr h) { if (!IsWindow(h)) return false; ShowWindow(h, 9); IntPtr fg = GetForegroundWindow(); uint p1 = 0; uint p2 = 0; uint t1 = GetWindowThreadProcessId(fg, out p1); uint t2 = GetWindowThreadProcessId(h, out p2); bool attached = t1 != t2; if (attached) AttachThreadInput(t1, t2, true); Send(Key(0x12, 0, 0)); SetForegroundWindow(h); Send(Key(0x12, 0, KEYEVENTF_KEYUP)); if (attached) AttachThreadInput(t1, t2, false); bool ok = WaitForeground(h, 1000); EscapeAltMenu(); WaitModifiersReleased(3000); ReleaseModifiers(); return ok; } ' +
  // 失配不立即判死：WinUI3 应用激活后会短暂把前台交给同进程的输入位窗口，
  // 给 1200ms 宽限等它回到目标；宽限内不注入任何按键，超时仍不在目标才中止。
  'static bool Guard(IntPtr hwnd, string expect) { if (GetForegroundWindow() != hwnd) { int waited = 0; while (waited < 1200 && GetForegroundWindow() != hwnd) { Thread.Sleep(25); waited += 25; } if (GetForegroundWindow() != hwnd) return false; } if (expect != null && expect.Length > 0) { StringBuilder sb = new StringBuilder(512); GetWindowText(hwnd, sb, 512); if (sb.ToString().ToLower().IndexOf(expect.ToLower()) < 0) return false; } return true; } ' +
  'public static int TypeText(IntPtr hwnd, string text, int cadenceMs) { return TypeText(hwnd, text, cadenceMs, ""); } ' +
  'public static int TypeText(IntPtr hwnd, string text, int cadenceMs, string expect) { if (text == null) return 0; for (int i = 0; i < text.Length; i++) { if (!Guard(hwnd, expect)) return -1; ushort c = text[i]; int n = Send(Key(0, c, KEYEVENTF_UNICODE), Key(0, c, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)); if (n != 2) return -2; if (cadenceMs > 0) Thread.Sleep(cadenceMs); } return text.Length; } ' +
  'public static int TypeKey(IntPtr hwnd, ushort vk, int afterMs, string expect) { if (!Guard(hwnd, expect)) return -1; ushort scan = (ushort)MapVirtualKey(vk, 0); int n = Send(Key(vk, scan, KEYEVENTF_SCANCODE), Key(vk, scan, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP)); if (n != 2) return -2; if (afterMs > 0) Thread.Sleep(afterMs); return 1; } ' +
  // 修饰键+主键的和弦：TypeKey 每次都是 down+up 成对发送，连用两次只会得到
  // 「Ctrl 按下立刻抬起，再打一个字面 v」（真机 probe-paste-backend 取证）。
  // 必须一次 Send 四个事件，修饰键在事件序列内保持按下。
  'public static int Chord(IntPtr hwnd, ushort mod, ushort key, int afterMs, string expect) { if (!Guard(hwnd, expect)) return -1; ushort ms = (ushort)MapVirtualKey(mod, 0); ushort ks = (ushort)MapVirtualKey(key, 0); int n = Send(Key(mod, ms, KEYEVENTF_SCANCODE), Key(key, ks, KEYEVENTF_SCANCODE), Key(key, ks, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP), Key(mod, ms, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP)); if (n != 4) return -2; if (afterMs > 0) Thread.Sleep(afterMs); return 1; } ' +
  // UIPI：低完整性进程向高完整性窗口注入时，SendInput 仍返回成功但按键在投递层被丢弃
  // （真机 probe-uipi：exit 0、报已键入、目标零字符）。只能在注入前比令牌完整性级别。
  '[DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid); ' +
  '[DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess(); ' +
  '[DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h); ' +
  '[DllImport("advapi32.dll", SetLastError=true)] public static extern bool OpenProcessToken(IntPtr proc, uint access, out IntPtr token); ' +
  '[DllImport("advapi32.dll", SetLastError=true)] public static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr buf, int len, out int ret); ' +
  '[DllImport("advapi32.dll")] public static extern IntPtr GetSidSubAuthority(IntPtr sid, uint idx); ' +
  'static int ILOfToken(IntPtr tok) { int len = 0; GetTokenInformation(tok, 25, IntPtr.Zero, 0, out len); if (len <= 0) return -1; IntPtr buf = Marshal.AllocHGlobal(len); int lvl = -1; if (GetTokenInformation(tok, 25, buf, len, out len)) { IntPtr sid = Marshal.ReadIntPtr(buf); byte cnt = Marshal.ReadByte(sid, 1); lvl = Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(cnt - 1))); } Marshal.FreeHGlobal(buf); return lvl; } ' +
  'public static int CurrentIntegrity() { IntPtr tok; int v = -1; if (OpenProcessToken(GetCurrentProcess(), 0x0008, out tok)) { v = ILOfToken(tok); CloseHandle(tok); } return v; } ' +
  'public static int WindowIntegrity(IntPtr h) { uint pid = 0; GetWindowThreadProcessId(h, out pid); if (pid == 0) return -1; IntPtr proc = OpenProcess(0x1000, false, pid); if (proc == IntPtr.Zero) return -1; IntPtr tok; int v = -1; if (OpenProcessToken(proc, 0x0008, out tok)) { v = ILOfToken(tok); CloseHandle(tok); } CloseHandle(proc); return v; } ' +
  'public static bool TargetHigherIntegrity(IntPtr h) { int t = WindowIntegrity(h); int m = CurrentIntegrity(); return t > 0 && m > 0 && t > m; } }';
// 剪贴板敏感写入（排除历史/云同步）：只在显式 --backend paste 时用作回退。
const PS_TYPECLIP_CSHA =
  'using System; using System.Windows.Forms; ' +
  'public class PVTypeClp { public static int Copy(string t) { DataObject d = new DataObject(); d.SetData(DataFormats.UnicodeText, true, t); d.SetData("ExcludeClipboardContentFromMonitorProcessing", new byte[0]); d.SetData("CanIncludeInClipboardHistory", 0); d.SetData("CanUploadToCloudClipboard", 0); Clipboard.SetDataObject(d, true, 10, 100); return 0; } }';
const PS_TYPE_SCRIPT = [
  // powershell.exe 默认按系统代码页（中文系统 GBK）输出，Node 侧按 UTF-8 解码会乱码，
  // 中文窗口标题将无法匹配——强制 PS 侧输出 UTF-8
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  "Add-Type -TypeDefinition '" + PS_KEYS_CSHA + "';",
  // PowerShell -Command - 会静默丢弃多行 if 块，因此每条逻辑必须压成单行语句。
  '$target = [string]$env:IV_TYPE_TARGET_HWND',
  // 空环境变量在 PowerShell 里读成 $null，`$null -ne ''` 为真会让 .ToLower() 抛
  // InvokeMethodOnNull（真机取证）。四处 env 读取一律强制转字符串。
  '$expect = [string]$env:IV_TYPE_EXPECT',
  // 顺序：先判目标存在(43) → 再判标题(42) → 最后才激活。激活会发 ALT/LMENU/修饰键
  // KEYUP，拒绝路径必须零注入，否则会往用户正在用的窗口里打进按键（测试套件同理）。
  // 给了目标句柄就校验目标窗口自身的标题，而不是当前前台。
  'if ($target -ne "") { $th = [IntPtr][long]$target; if (-not [PVKeys]::IsWindow($th)) { Write-Output "T=NO_TARGET"; exit 43 } }',
  '$pre = [PVKeys]::GetForegroundWindow()',
  'if ($target -ne "") { $pre = $th }',
  '$sb = New-Object System.Text.StringBuilder 512',
  '[void][PVKeys]::GetWindowText($pre, $sb, 512)',
  '$t = $sb.ToString()',
  "if ($expect -ne '' -and -not $t.ToLower().Contains($expect.ToLower())) { Write-Output ('T=' + $t); exit 42 }",
  // UIPI 必须在激活/注入之前判：高完整性目标下 SendInput 会「成功」但按键被静默丢弃。
  // 排在这里（标题校验之后），拒绝路径完全零注入。
  'if ($target -ne "") { if ([PVKeys]::TargetHigherIntegrity($th)) { Write-Output "T=HIGHER_IL"; exit 49 } }',
  // --target-hwnd：解锁后把原窗口拉回前台；激活与键入同进程，避免焦点漂移。
  // Activate 内含 AttachThreadInput + ALT 抢前台 + 轮询 + LMENU 退菜单态 + 释放修饰键；
  // 失败再走 AppActivate / SwitchToThisWindow 兜底，仍不成则 exit 44 拒绝键入。
  // 激活纪律（三步，真机取证逐条支撑）：
  // ①目标已在前台 → 整段跳过（对已在最前的 Chromium 再激活会打掉页面焦点，CDP V1）；
  // ②否则先软激活（只 SetForegroundWindow，不发键，CDP V4 证明焦点不被破坏）；
  // ③软激活失败才用硬激活（ALT trick，经典菜单类应用需要），再 AppActivate 兜底，仍失败 exit 44。
  // AppActivate 一律按【目标窗口标题】——按进程 ID 会挑中同进程的浮层宿主（如记事本）。
  'if ($target -ne "" -and [PVKeys]::GetForegroundWindow() -ne $th) { [void][PVKeys]::ActivateSoft($th); try { $wsA = New-Object -ComObject WScript.Shell; [void]$wsA.AppActivate($t) } catch {}; [void][PVKeys]::WaitForeground($th, 400); if ([PVKeys]::GetForegroundWindow() -ne $th -or -not [PVKeys]::FocusInside($th)) { [void][PVKeys]::Activate($th); try { $wsA2 = New-Object -ComObject WScript.Shell; [void]$wsA2.AppActivate($t) } catch {}; [void][PVKeys]::WaitForeground($th, 400) }; if ([PVKeys]::GetForegroundWindow() -ne $th) { try { $ws0 = New-Object -ComObject WScript.Shell; [void]$ws0.AppActivate($t) } catch {}; [PVKeys]::SwitchToThisWindow($th, $true); [void][PVKeys]::WaitForeground($th, 500) }; if ([PVKeys]::GetForegroundWindow() -ne $th) { Write-Output "T=NO_FOREGROUND"; exit 44 } }',
  // 键入目标一律用事前记录的句柄（AHK 在热键触发瞬间捕获），绝不激活后重取前台：
  // 重取会把同进程的浮层宿主当成目标，字符打进浮层还报漂移。
  '$h = [PVKeys]::GetForegroundWindow()',
  'if ($target -ne "") { $h = $th }',
  // 等前台与焦点归属连续 3 次采样（150ms）都落在目标上再键入：Win11 记事本这类
  // WinUI3 应用激活后会振荡约 2s，抢打会把字符送进输入位窗口或触发误中止。
  'if (-not [PVKeys]::WaitReady($h, 3000)) { Write-Output "T=NO_FOCUS"; exit 45 }',
  '$partsB64 = [string]$env:IV_TYPE_PARTS_B64',
  '$backend = [string]$env:IV_TYPE_BACKEND',
  // 默认 keys：字面文本按 UTF-16 码元逐个 UNICODE 注入，每字符前 Guard；
  // 控制键走 scan code。焦点不在目标窗口内 → 45；中途漂移 → 46；SendInput 失败 → 47
  //（常见于目标以更高完整性级别运行，UIPI 拦截注入）。
  'if ($backend -ne "paste") { if ($partsB64 -eq "") { Write-Output "T=NO_PARTS"; exit 48 }; if (-not [PVKeys]::FocusInside($h)) { Write-Output "T=NO_FOCUS"; exit 45 }; $parts = ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($partsB64))) | ConvertFrom-Json; foreach ($p in $parts) { if ($p.kind -eq "text") { $n = [PVKeys]::TypeText($h, [string]$p.value, 12, $expect) } elseif ($p.kind -eq "key") { $vk = 0x09; if ($p.value -eq "ENTER") { $vk = 0x0D }; $n = [PVKeys]::TypeKey($h, [uint16]$vk, 30, $expect) } else { continue }; if ($n -eq -1) { Write-Output "T=DRIFT"; exit 46 }; if ($n -eq -2) { Write-Output "T=SENDFAIL"; exit 47 } } }',
  // 显式回退 paste：整段经剪贴板 Ctrl+V 插入（占剪贴板，故非默认）。
  'if ($backend -eq "paste") { if ($partsB64 -eq "") { Write-Output "T=NO_PARTS"; exit 48 }; Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition \'' + PS_TYPECLIP_CSHA + '\'; $parts = ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($partsB64))) | ConvertFrom-Json; foreach ($p in $parts) { if ($p.kind -eq "text") { [void][PVTypeClp]::Copy($p.value); $n = [PVKeys]::Chord($h, 0x11, 0x56, 150, $expect); if ($n -eq -1) { Write-Output "T=DRIFT"; exit 46 }; if ($n -eq -2) { Write-Output "T=SENDFAIL"; exit 47 }; [PVKeys]::ReleaseModifiers() } elseif ($p.kind -eq "key") { $vk = 0x09; if ($p.value -eq "ENTER") { $vk = 0x0D }; [void][PVKeys]::TypeKey($h, [uint16]$vk, 30, $expect) } } }',
].join('\n');

const PS_WINDOW_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  "Add-Type -TypeDefinition '" + PS_CSHA + "';",
  '$h = [PVWin]::GetForegroundWindow()',
  '$sb = New-Object System.Text.StringBuilder 512',
  '[void][PVWin]::GetWindowText($h, $sb, 512)',
  'Write-Output $sb.ToString()',
].join('\n');

const PS_HANDLE_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  "Add-Type -TypeDefinition '" + PS_CSHA + "';",
  '$h = [PVWin]::GetForegroundWindow()',
  "Write-Output ('H=' + $h.ToInt64())",
].join('\n');

// 枚举「可见且有标题」的顶层窗口，供 iv windows 查 windowTitle 用。
// 必须含同进程兄弟窗口：Win11 记事本的主窗与「主机弹出窗口」同属一个进程，
// 后者正是热键把字符打进浮层的坑源，按进程只列主窗会把它藏起来。
// 枚举在 C# 内完成（不经 PowerShell 委托回调，后者在 -Command - 下不稳）；
// 输出制表符分隔，标题放最后一列（允许含制表符）。
const PS_WINDOW_LIST_CSHA =
  'using System; using System.Text; using System.Collections.Generic; using System.Diagnostics; using System.Runtime.InteropServices; ' +
  'public class PVList { ' +
  'public delegate bool Cb(IntPtr h, IntPtr l); ' +
  '[DllImport("user32.dll")] static extern bool EnumWindows(Cb cb, IntPtr l); ' +
  '[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h); ' +
  '[DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h); ' +
  '[DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, StringBuilder s, int n); ' +
  '[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid); ' +
  'static List<string> rows; ' +
  'static bool Collect(IntPtr h, IntPtr l) { if (!IsWindowVisible(h)) return true; int n = GetWindowTextLength(h); if (n <= 0) return true; StringBuilder sb = new StringBuilder(n + 2); GetWindowText(h, sb, sb.Capacity); uint pid = 0; GetWindowThreadProcessId(h, out pid); string pn = "?"; try { pn = Process.GetProcessById((int)pid).ProcessName; } catch {} rows.Add(h.ToInt64().ToString() + "\\t" + pid.ToString() + "\\t" + pn + "\\t" + sb.ToString()); return true; } ' +
  'public static string[] List() { rows = new List<string>(); EnumWindows(Collect, IntPtr.Zero); return rows.ToArray(); } }';
const PS_WINDOWS_LIST_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  "Add-Type -TypeDefinition '" + PS_WINDOW_LIST_CSHA + "';",
  '[PVList]::List() | ForEach-Object { Write-Output $_ }',
].join('\n');

// 列出可见且有标题的顶层窗口。返回 { ok, windows: [{hwnd,pid,proc,title}] } 或 { ok:false, reason }。
// 非 Windows 明确失败：返回空列表会被误读成「没有窗口」。
export function listWindows() {
  if (process.platform !== 'win32') {
    return { ok: false, reason: 'iv windows 仅 Windows 支持（列窗口依赖 Win32 API）' };
  }
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
      input: PS_WINDOWS_LIST_SCRIPT,
      stdio: ['pipe', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 30000,
    });
    if (r.status !== 0) {
      return { ok: false, reason: (r.stderr || '').trim().slice(0, 200) || ('PowerShell 退出码 ' + r.status) };
    }
    const windows = String(r.stdout || '')
      .split(/\r?\n/)
      .filter((line) => line.includes('\t'))
      .map((line) => {
        const [hwnd, pid, proc, ...rest] = line.split('\t');
        return { hwnd: Number(hwnd), pid: Number(pid), proc: String(proc || ''), title: rest.join('\t') };
      })
      .filter((w) => Number.isSafeInteger(w.hwnd) && w.hwnd > 0 && Number.isSafeInteger(w.pid) && w.pid > 0);
    return { ok: true, windows };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

const b64Of = (s) => Buffer.from(String(s), 'utf8').toString('base64');

// 粘贴式键入会把密码留在剪贴板：派一个 detached 后台进程延时做哈希比对清空，
// 不阻塞 CLI 主流程（进程退出不会杀 detached 子进程）。只清「仍是我们写入的那段」。
function scheduleClipboardClear(sha256hex, delayMs = CLIPBOARD_CLEAR_MS) {
  try {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      env: { ...process.env, IV_CLIP_HASH: String(sha256hex).toLowerCase() },
    });
    child.stdin.end('Start-Sleep -Milliseconds ' + Math.max(0, delayMs) + '\n' + PS_CLIPCLEAR_SCRIPT);
    child.unref();
  } catch { /* 清空失败不阻塞键入结果 */ }
}

export function typeIntoActiveWindow(text, { dryRun = false, requireTitle = '', targetHwnd = 0, parts = null, backend = 'keys' } = {}) {
  if (!text) return { ok: false, reason: '空文本' };
  if (dryRun) {
    return { ok: true, dryRun: true, masked: '*'.repeat(Math.min(12, text.length)) };
  }
  if (process.platform !== 'win32') {
    return { ok: false, reason: '仅 Windows 支持键入，其他平台请用 copy 命令' };
  }
  const usePaste = backend === 'paste';
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
      input: PS_TYPE_SCRIPT,
      env: {
        ...process.env,
        IV_TYPE_B64: b64Of(text),
        IV_TYPE_PARTS_B64: Array.isArray(parts) && parts.length ? b64Of(JSON.stringify(parts)) : '',
        IV_TYPE_EXPECT: String(requireTitle || ''),
        IV_TYPE_TARGET_HWND: targetHwnd ? String(targetHwnd) : '',
        IV_TYPE_BACKEND: usePaste ? 'paste' : 'keys',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 30000,
    });
    // 超时：spawnSync 会杀掉子进程并返回 error（status 为 null），不能按普通失败处理
    if (r.error && r.error.code === 'ETIMEDOUT') {
      return { ok: false, reason: '键入超时（30 秒内 PowerShell 未返回）' };
    }
    // 43/44 = --target-hwnd 的目标窗口不存在 / 无法激活（fail-closed，不键入）
    if (r.status === 43) return { ok: false, targetError: 'NO_TARGET', reason: '目标窗口不存在或已关闭' };
    if (r.status === 44) return { ok: false, targetError: 'NO_FOREGROUND', reason: '无法将目标窗口激活到前台' };
    // 45 = 键盘焦点不在目标窗口内（SetForegroundWindow 只置前顶层窗口，不恢复子控件焦点）
    if (r.status === 45) return { ok: false, targetError: 'NO_FOCUS', reason: '焦点不在目标窗口内，已取消键入（请先点进目标输入框）' };
    // 46 = 键入过程中前台窗口/标题漂移，Guard 已中止（可能只键入了一部分）
    if (r.status === 46) return { ok: false, targetError: 'DRIFT', reason: '键入过程中前台窗口漂移，已中止（内容可能不完整，请检查目标窗口）' };
    // 47 = SendInput 未注入成功，常见于目标以更高完整性级别运行（UIPI 拦截）
    if (r.status === 47) return { ok: false, targetError: 'SENDFAIL', reason: 'SendInput 注入失败（可能被安全软件或输入法拦截；可改用 --backend paste 回退）' };
    // 49 = 目标完整性级别高于本进程：UIPI 会让 SendInput 假成功但按键被丢弃，必须注入前拒绝
    if (r.status === 49) return { ok: false, targetError: 'ELEVATED', reason: '目标窗口以更高权限运行（管理员），系统会拦截键盘注入；请以相同权限运行 iv（或手工输入）' };
    if (r.status === 48) return { ok: false, reason: '缺少结构化片段，无法键入（内部错误：parts 未传入）' };
    // 退出码 42 = 前台窗口校验不匹配（安全拒绝，非故障）
    if (r.status === 42) {
      const actual = String(r.stdout || '').replace(/^T=/, '').trim();
      return {
        ok: false,
        mismatch: true,
        actualTitle: actual,
        reason: `前台窗口标题不含 "${requireTitle}"（当前: ${actual || '未知'}），已取消键入`,
      };
    }
    // 检查退出码：旧实现不看结果，PowerShell 失败也报成功
    if (r.status !== 0) {
      const errText = (r.stderr || '').trim().slice(0, 200);
      return { ok: false, reason: errText || ('PowerShell 退出码 ' + r.status) };
    }
    // 只有 paste 回退会把密码留在剪贴板：延时哈希比对清空，避免密码滞留
    if (usePaste && Array.isArray(parts) && parts.length) {
      const lastText = [...parts].reverse().find((p) => p.kind === 'text');
      if (lastText && lastText.value) {
        scheduleClipboardClear(createHash('sha256').update(String(lastText.value), 'utf8').digest('hex'));
      }
    }
    return { ok: true, backend: usePaste ? 'paste' : 'keys' };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

// 读指定窗口的标题；句柄不存在返回 null（与「标题为空」区分开）。
// dry-run 用它显示「目标窗口」标题——旧实现只读当前前台，读到的永远是运行命令的终端。
const PS_TITLE_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  "Add-Type -TypeDefinition '" + PS_CSHA + "';",
  '$h = [IntPtr][long]$env:IV_WINDOW_HWND',
  'if (-not [PVWin]::IsWindow($h)) { Write-Output "IV_NOT_FOUND"; exit 0 }',
  '$sb = New-Object System.Text.StringBuilder 512',
  '[void][PVWin]::GetWindowText($h, $sb, 512)',
  'Write-Output $sb.ToString()',
].join('\n');

export function getWindowTitle(hwnd) {
  if (process.platform !== 'win32' || !hwnd) return null;
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
      input: PS_TITLE_SCRIPT,
      env: { ...process.env, IV_WINDOW_HWND: String(hwnd) },
      stdio: ['pipe', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: 15000,
    });
    if (r.status !== 0) return null;
    const out = String(r.stdout || '').replace(/\r?\n$/, '');
    return out === 'IV_NOT_FOUND' ? null : out;
  } catch {
    return null;
  }
}

// 读当前前台窗口标题（仅 Windows；失败返回空串）。供 type --dry-run 展示，
// 帮助用户为条目配置 windowTitle 校验目标。
export function getForegroundWindowTitle() {
  if (process.platform !== 'win32') return '';
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
      input: PS_WINDOW_SCRIPT,
      stdio: ['pipe', 'pipe', 'ignore'],
      encoding: 'utf8',
    });
    return String(r.stdout || '').trim();
  } catch {
    return '';
  }
}

// 读当前前台窗口句柄（仅 Windows；失败返回 0）。供热键在拉起 CLI 前捕获目标。
export function getForegroundWindowHandle() {
  if (process.platform !== 'win32') return 0;
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
      input: PS_HANDLE_SCRIPT,
      stdio: ['pipe', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: 15000,
    });
    const m = String(r.stdout || '').match(/H=(\d+)/);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

// ── 敏感内容写剪贴板（popup 复制路径的可靠写入）──
// navigator.clipboard.writeText 不带排除标记，密码会进入 Win+V 剪贴板历史
// （开了云剪贴板还会跨设备同步）。这里用 WinForms DataObject 一次写入
// CF_UNICODETEXT + 三个排除格式（ExcludeClipboardContentFromMonitorProcessing、
// CanIncludeInClipboardHistory=0、CanUploadToCloudClipboard=0）——OS 即不把该
// 内容收进历史、不上传云剪贴板（与 KeePass/1Password 同款做法）。
// 文本经 base64 环境变量传入，PS 脚本完全静态（无插值、全部单行语句——
// 多行语句块会被 -Command - 的 stdin 模式静默丢弃）；写入/清空均用 WinForms
// 的显式重试重载（剪贴板可能被其他进程短暂占用，单次 SetDataObject 会直接抛
// ExternalException:"所请求的剪贴板操作失败"）。
const PS_CLIPCOPY_CSHARP =
  'using System; using System.Windows.Forms; ' +
  'public class PVClp { public static int Copy(string t) { DataObject d = new DataObject(); d.SetData(DataFormats.UnicodeText, true, t); d.SetData("ExcludeClipboardContentFromMonitorProcessing", new byte[0]); d.SetData("CanIncludeInClipboardHistory", 0); d.SetData("CanUploadToCloudClipboard", 0); Clipboard.SetDataObject(d, true, 10, 100); return 0; } public static int Clear() { for (int i = 0; i < 10; i++) { try { Clipboard.Clear(); return 0; } catch { System.Threading.Thread.Sleep(100); } } return 1; } }';

const PS_CLIPCOPY_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  "Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition '" + PS_CLIPCOPY_CSHARP + "';",
  '$text = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:IV_CLIP_B64))',
  'exit ([PVClp]::Copy($text))',
].join('\n');

export function copyClipboardSensitive(text) {
  if (process.platform !== 'win32') return { ok: false, reason: '仅 Windows 支持排除历史/云同步的写入' };
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
      input: PS_CLIPCOPY_SCRIPT,
      env: { ...process.env, IV_CLIP_B64: Buffer.from(String(text), 'utf8').toString('base64') },
      stdio: ['pipe', 'ignore', 'pipe'],
      encoding: 'utf8',
      timeout: 20000,
    });
    return {
      ok: r.status === 0,
      reason: r.status === 0 ? '' : (r.stderr || '').trim().slice(0, 300) || ('退出码 ' + r.status),
    };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

// ── 剪贴板延迟清空（popup 复制路径的可靠清空）──
// popup 的 setTimeout 会随弹窗关闭而销毁，「15 秒后清空」几乎从不发生；
// 清空调度下沉到 Native Messaging 主机进程（与 CLI copy 的强清空同源思路）。
// 安全设计：只比对当前剪贴板内容的 SHA-256 与预期哈希，一致才清空——
// 用户在窗口期内复制了其他内容则跳过，避免误清；哈希经环境变量传入，
// PS 脚本完全静态（无插值），与 typeIntoActiveWindow 同款安全模式。
// 【平台坑】PowerShell -Command - 的 stdin 模式会静默丢弃多行语句块
// （try { } 整块不执行、无输出、退出码 0），脚本必须全部写成单行语句。
// 清空用 WinForms Clipboard.Clear()（底层 EmptyClipboard）——真空置空，
// 而非旧方案的「写一个空格占位」（clip.exe 无法写空剪贴板的历史限制）。
const PS_CLIPCLEAR_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  "Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition '" + PS_CLIPCOPY_CSHARP + "';",
  '$c = Get-Clipboard -Raw -ErrorAction SilentlyContinue',
  '$h = \'\'',
  'if ($c) { $h = [BitConverter]::ToString([System.Security.Cryptography.SHA256]::Create().ComputeHash([System.Text.Encoding]::UTF8.GetBytes($c))).Replace(\'-\', \'\').ToLower() }',
  'if ($h -eq $env:IV_CLIP_HASH) { exit ([PVClp]::Clear()) }',
  'exit 0',
].join('\n');

export function clearClipboardIfMatches(sha256hex) {
  if (process.platform !== 'win32') return { ok: false, reason: '非 Windows 平台跳过' };
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
      input: PS_CLIPCLEAR_SCRIPT,
      env: { ...process.env, IV_CLIP_HASH: String(sha256hex).toLowerCase() },
      stdio: ['pipe', 'ignore', 'pipe'],
      encoding: 'utf8',
      timeout: 15000,
    });
    return { ok: r.status === 0 };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}
