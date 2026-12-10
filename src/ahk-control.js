// AutoHotkey 进程控制与 HKCU Run 自启动。
// 只操作加载本库 assets/hotkey.ahk 的实例；重启失败尝试恢复旧命令行。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { listRunningAhkScripts } from './hotkeys.js';

export const RUN_NAME = 'IronVaultHotkey';
const RUN_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

function defaultRunPs(script, env = {}) {
  if (process.platform !== 'win32') return { ok: false, stdout: '', reason: '仅 Windows 支持' };
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
    input: script,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 15000,
  });
  const ok = !r.error && r.status === 0;
  return {
    ok,
    stdout: String(r.stdout || '').trim(),
    reason: ok ? '' : (r.error ? r.error.message : ((r.stderr || '').trim() || ('PowerShell 退出码 ' + r.status))),
  };
}

function defaultStopProcess(pid) {
  const r = defaultRunPs('Stop-Process -Id $env:IV_AHK_PID -Force -ErrorAction Stop', { IV_AHK_PID: String(pid) });
  return r.ok;
}

function defaultStartProcess(exePath, scriptPath) {
  if (!fs.existsSync(exePath)) return { ok: false, reason: 'AutoHotkey 可执行文件不存在: ' + exePath };
  if (!fs.existsSync(scriptPath)) return { ok: false, reason: '热键脚本不存在: ' + scriptPath };
  try {
    const child = spawn(exePath, [scriptPath], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return { ok: true, pid: child.pid };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

function parseAhkCommandLine(commandLine) {
  const m = String(commandLine || '').match(/"([^"]+\.exe)"\s+(?:"([^"]+\.ahk)"|(\S+\.ahk))/i);
  if (!m) return null;
  return { exe: m[1], script: m[2] || m[3] };
}

export function restartAhk({
  scriptPath,
  exePath,
  listRunning = listRunningAhkScripts,
  stopProcess = defaultStopProcess,
  startProcess = defaultStartProcess,
}) {
  const target = path.resolve(scriptPath).toLowerCase();
  const res = listRunning();
  if (!res.ok) return { ok: false, reason: res.reason, stopped: [], started: false, restored: false };
  const matches = (res.scripts || []).filter((s) => s.script && path.resolve(s.script).toLowerCase() === target);
  const old = matches.map((s) => ({ pid: s.pid, commandLine: s.commandLine || '' }));
  const stopped = [];
  for (const m of matches) {
    if (stopProcess(m.pid)) stopped.push(m.pid);
  }
  const start = startProcess(exePath, scriptPath);
  if (start.ok) return { ok: true, stopped, started: true, restored: false };

  let restored = false;
  for (const o of old) {
    const parsed = parseAhkCommandLine(o.commandLine) || { exe: exePath, script: scriptPath };
    const r = startProcess(parsed.exe, parsed.script);
    if (r.ok) restored = true;
  }
  return { ok: restored, stopped, started: false, restored, reason: start.reason || '启动失败' };
}

export function autostartStatus({ runPs = defaultRunPs } = {}) {
  const script = [
    '$p = Get-ItemProperty -Path "' + RUN_KEY + '" -Name $env:IV_RUN_NAME -ErrorAction SilentlyContinue',
    'if ($p) { $v = $p.PSObject.Properties[$env:IV_RUN_NAME].Value; Write-Output "enabled=1"; Write-Output ("command=" + $v) } else { Write-Output "enabled=0" }',
  ].join('\n');
  const r = runPs(script, { IV_RUN_NAME: RUN_NAME });
  if (!r.ok) return { ok: false, enabled: false, command: '', reason: r.reason };
  const lines = String(r.stdout || '').split(/\r?\n/);
  const enabled = lines.some((l) => l.trim() === 'enabled=1');
  const cmdLine = lines.find((l) => l.startsWith('command='));
  return { ok: true, enabled, command: cmdLine ? cmdLine.slice('command='.length) : '' };
}

export function enableAutostart({
  exePath,
  scriptPath,
  runPs = defaultRunPs,
  startProcess = defaultStartProcess,
  listRunning = listRunningAhkScripts,
}) {
  if (!fs.existsSync(exePath)) return { ok: false, reason: 'AutoHotkey 可执行文件不存在: ' + exePath };
  if (!fs.existsSync(scriptPath)) return { ok: false, reason: '热键脚本不存在: ' + scriptPath };
  const script = [
    '$cmd = [char]34 + $env:IV_AHK_EXE + [char]34 + " " + [char]34 + $env:IV_AHK_SCRIPT + [char]34',
    'New-ItemProperty -Path "' + RUN_KEY + '" -Name $env:IV_RUN_NAME -Value $cmd -PropertyType String -Force | Out-Null',
    'Write-Output "ok=1"',
  ].join('\n');
  const r = runPs(script, { IV_RUN_NAME: RUN_NAME, IV_AHK_EXE: exePath, IV_AHK_SCRIPT: scriptPath });
  if (!r.ok) return { ok: false, reason: r.reason };

  const target = path.resolve(scriptPath).toLowerCase();
  const running = listRunning();
  const already = running.ok && (running.scripts || []).some((s) => s.script && path.resolve(s.script).toLowerCase() === target);
  if (!already) {
    const s = startProcess(exePath, scriptPath);
    if (!s.ok) return { ok: true, started: false, reason: 'Run 键已写入，但当前启动失败: ' + s.reason };
  }
  return { ok: true, started: !already };
}

export function disableAutostart({ runPs = defaultRunPs } = {}) {
  const script = [
    'Remove-ItemProperty -Path "' + RUN_KEY + '" -Name $env:IV_RUN_NAME -ErrorAction SilentlyContinue',
    'Write-Output "ok=1"',
  ].join('\n');
  const r = runPs(script, { IV_RUN_NAME: RUN_NAME });
  return { ok: r.ok, reason: r.reason };
}
