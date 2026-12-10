// logger 在没有配置目录时的兜底输出必须走 stderr。
// 原因：engine 用的是默认 logger（_dir 为空）；若它写 stdout，会污染
// Native Messaging 的帧协议（stdout 是协议通道）。
import assert from 'node:assert';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const LOGGER = pathToFileURL(path.join(ROOT, 'src', 'logger.js')).href;

const r = spawnSync(process.execPath, [
  '--input-type=module',
  '-e',
  `const { log } = await import(${JSON.stringify(LOGGER)}); log.info('FALLBACK_MARKER');`,
], { encoding: 'utf8', timeout: 60000 });

// 先区分"子进程没跑起来/被超时杀掉"与"跑起来了但行为不对"：status 为 null 时两者不可辨
assert.ok(!r.error, '子进程启动失败: ' + (r.error && r.error.message));
assert.ok(!r.signal, '子进程被信号终止: ' + r.signal);
assert.strictEqual(r.status, 0, r.stderr);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

assert.ok(
  !String(r.stdout).includes('FALLBACK_MARKER'),
  '默认 logger 不得写 stdout（会污染 Native Messaging 协议帧）'
);
assert.ok(
  String(r.stderr).includes('FALLBACK_MARKER'),
  '默认 logger 应回退到 stderr'
);
ok('无目录时日志走 stderr，不碰 stdout');

// ── #41 非法级别必须回退默认，不得静默放行所有 debug 行 ──
{
  const os = await import('node:os');
  const fs = await import('node:fs');
  const { createLogger } = await import(LOGGER);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-logger-level-'));
  const lg = createLogger('lvl', { dir, level: 'DEBUG' });
  assert.strictEqual(lg.level, 'info', '未知级别应回退 info');
  lg.setLevel('warning');
  assert.strictEqual(lg.level, 'info', 'setLevel 未知值应回退 info');
  lg.log.debug('DEBUG_SHOULD_NOT_APPEAR');
  lg.log.info('INFO_SHOULD_APPEAR');
  // 全部级别同步落盘（2026-11-19 起），写完即可读，无需 close() 与等待
  const files = fs.readdirSync(dir).filter((f) => f.startsWith('lvl-'));
  const text = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  assert.ok(!text.includes('DEBUG_SHOULD_NOT_APPEAR'), '非法级别不得放行 debug');
  assert.ok(text.includes('INFO_SHOULD_APPEAR'));
  fs.rmSync(dir, { recursive: true, force: true });
  ok('非法日志级别回退 info 且过滤生效');
}

// ── #42 error/audit 同步写盘失败必须回退 stderr，不得静默吞掉 ──
{
  const r2 = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    const { createLogger } = await import(${JSON.stringify(LOGGER)});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-logger-err-'));
    const lg = createLogger('err', { dir });
    // 把日志目录换成同名普通文件：appendFileSync 必然失败
    fs.rmSync(dir, { recursive: true, force: true });
    fs.writeFileSync(dir, 'blocker');
    lg.log.error('ERR_FALLBACK_MARKER');
    lg.log.audit('AUDIT_FALLBACK_MARKER');
    `,
  ], { encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(r2.status, 0, r2.stderr);
  assert.ok(String(r2.stderr).includes('ERR_FALLBACK_MARKER'), 'error 写盘失败应回退 stderr');
  assert.ok(String(r2.stderr).includes('AUDIT_FALLBACK_MARKER'), 'audit 写盘失败应回退 stderr');
  assert.ok(!String(r2.stdout).includes('FALLBACK_MARKER'), '回退仍不得写 stdout');
  ok('error/audit 写盘失败回退 stderr');
}

console.log(`\nlogger 兜底测试 ${pass} 项通过 ✅`);
