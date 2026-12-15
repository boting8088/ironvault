// AHK 进程重启与 HKCU Run 自启动：只动本库脚本，失败尝试恢复。
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const C = await import(pathToFileURL(path.join(ROOT, 'src', 'ahk-control.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

const SCRIPT = path.join(ROOT, 'assets', 'hotkey.ahk');
const EXE = path.join(ROOT, 'bin', 'autohotkey-v1', 'AutoHotkeyU64.exe');
const OLD_CMD = `"${EXE}" "${SCRIPT}"`;

// ① 重启只结束加载本库脚本的实例
{
  const stopped = [];
  const started = [];
  const r = C.restartAhk({
    scriptPath: SCRIPT,
    exePath: EXE,
    listRunning: () => ({ ok: true, scripts: [
      { pid: 11, name: 'AutoHotkeyU64.exe', script: SCRIPT, commandLine: OLD_CMD },
      { pid: 22, name: 'AutoHotkeyU64.exe', script: 'C:\\other\\script.ahk', commandLine: '"C:\\other\\ahk.exe" "C:\\other\\script.ahk"' },
    ] }),
    stopProcess: (pid) => { stopped.push(pid); return true; },
    startProcess: (exe, script) => { started.push([exe, script]); return { ok: true, pid: 33 }; },
  });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(stopped, [11]);
  assert.strictEqual(started.length, 1);
  assert.strictEqual(started[0][1], SCRIPT);
  ok('重启只针对本库脚本实例');
}

// ② 新实例启动失败时尝试恢复旧实例
{
  const started = [];
  const r = C.restartAhk({
    scriptPath: SCRIPT,
    exePath: EXE,
    listRunning: () => ({ ok: true, scripts: [
      { pid: 11, name: 'AutoHotkeyU64.exe', script: SCRIPT, commandLine: OLD_CMD },
    ] }),
    stopProcess: () => true,
    startProcess: (exe, script) => {
      started.push([exe, script]);
      return started.length === 1 ? { ok: false, reason: 'start failed' } : { ok: true, pid: 44 };
    },
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.restored, true);
  assert.strictEqual(started.length, 2);
  ok('启动失败恢复旧实例');
}

// ③ 自启动 enable 写入 Run 键命令
{
  let captured = null;
  const r = C.enableAutostart({
    exePath: EXE,
    scriptPath: SCRIPT,
    runPs: (script, env) => { captured = { script, env }; return { ok: true, stdout: 'ok=1' }; },
    startProcess: () => ({ ok: true, pid: 55 }),
    listRunning: () => ({ ok: true, scripts: [] }),
  });
  assert.strictEqual(r.ok, true);
  assert.ok(captured.script.includes('New-ItemProperty'));
  assert.strictEqual(captured.env.IV_AHK_EXE, EXE);
  assert.strictEqual(captured.env.IV_AHK_SCRIPT, SCRIPT);
  ok('enable 写入 HKCU Run');
}

// ④ 自启动 status/disable
{
  const st = C.autostartStatus({ runPs: () => ({ ok: true, stdout: 'enabled=1\ncommand="x" "y"' }) });
  assert.strictEqual(st.enabled, true);
  assert.strictEqual(st.command, '"x" "y"');
  let disabled = false;
  const d = C.disableAutostart({ runPs: (script) => { disabled = script.includes('Remove-ItemProperty'); return { ok: true, stdout: 'ok=1' }; } });
  assert.strictEqual(d.ok, true);
  assert.ok(disabled);
  ok('status/disable 自启动');
}

console.log(`\nahk-control 测试 ${pass} 项通过 ✅`);
