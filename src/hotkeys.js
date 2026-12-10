// 热键查询：解析 AutoHotkey 脚本，定位当前运行的 AHK 实例。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEFAULT_FILE = path.join(ROOT, 'assets', 'hotkey.ahk');
const MOD_NAMES = { '^': 'Ctrl', '!': 'Alt', '+': 'Shift', '#': 'Win' };

export function parseAhkHotkeys(text) {
  const out = [];
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith(';')) return;
    const m = raw.match(/^[ \t]*([^;\s][^:]*?)::(.*)$/);
    if (!m) return;
    const hotkey = m[1].trim();
    if (!hotkey || /\s/.test(hotkey)) return;
    out.push({ line: i + 1, hotkey, action: m[2].trim() });
  });
  return out;
}

// `^!g` -> Ctrl+Alt+G；未知修饰符/组合原样返回，避免给出错误按键名。
export function formatAhkHotkey(hotkey) {
  const original = String(hotkey);
  let rest = original;
  const mods = [];
  for (;;) {
    const m = rest.match(/^(<|>)?([\^!+#])/);
    if (!m) break;
    const side = m[1] === '<' ? '左' : m[1] === '>' ? '右' : '';
    mods.push(side + MOD_NAMES[m[2]]);
    rest = rest.slice(m[0].length);
  }
  if (!mods.length) return original;
  const key = rest.length === 1 ? rest.toUpperCase() : rest.replace(/^\{([^}]+)\}$/, '$1');
  return [...mods, key].join('+');
}

export function defaultHotkeyFile() {
  return DEFAULT_FILE;
}

export function findAhkFiles(root = ROOT) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === '.git') continue;
        walk(path.join(dir, ent.name));
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.ahk')) {
        out.push(path.join(dir, ent.name));
      }
    }
  };
  walk(root);
  return out.sort();
}

export function loadHotkeyFile(file, source = 'file') {
  const abs = path.resolve(file);
  try {
    const hotkeys = parseAhkHotkeys(fs.readFileSync(abs, 'utf8')).map((h) => ({
      ...h,
      human: formatAhkHotkey(h.hotkey),
    }));
    return { path: abs, source, hotkeys };
  } catch (e) {
    return {
      path: abs,
      source,
      hotkeys: [],
      error: e && e.code === 'ENOENT' ? '文件不存在' : (e && e.message) || '读取失败',
    };
  }
}

// 查实际加载的脚本：AutoHotkey 进程的命令行里包含 .ahk 路径。
// PowerShell 的 -Command - stdin 模式会丢多行 if 块，所有语句保持单行。
export function listRunningAhkScripts() {
  if (process.platform !== 'win32') {
    return { ok: false, reason: '仅 Windows 支持查询运行中的 AutoHotkey', scripts: [] };
  }
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    "$procs = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'AutoHotkey*' })",
    'if ($procs.Count -eq 0) { Write-Output "[]"; exit 0 }',
    '$rows = @($procs | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; name = $_.Name; commandLine = $_.CommandLine } })',
    '$rows | ConvertTo-Json -Compress',
  ].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
    input: script,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 15000,
  });
  if (r.error || r.status !== 0) {
    const reason = r.error ? r.error.message : ((r.stderr || '').trim() || ('PowerShell 退出码 ' + r.status));
    return { ok: false, reason, scripts: [] };
  }
  let data;
  try {
    data = JSON.parse((r.stdout || '[]').replace(/^\uFEFF/, '').trim());
  } catch {
    return { ok: false, reason: '无法解析 PowerShell 输出', scripts: [] };
  }
  const rows = Array.isArray(data) ? data : [data];
  const scripts = rows.map((row) => {
    const commandLine = String(row.commandLine || '');
    const m = commandLine.match(/"([^"]+\.ahk)"|(\S+\.ahk)/i);
    return {
      pid: Number(row.pid) || 0,
      name: String(row.name || ''),
      script: m ? (m[1] || m[2]) : '',
      commandLine,
    };
  });
  return { ok: true, scripts };
}
