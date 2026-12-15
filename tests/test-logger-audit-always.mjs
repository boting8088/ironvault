// 审计事件不受 logLevel 过滤（D-02 回归）
// 设计：执行命令 / 配置变更 / vault.op / vault.write / host.* 是溯源证据，
// 用户把 logLevel 调到 warn/error 降噪时也必须落盘；普通 info/warn 仍按级别过滤。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const LOGGER = path.join(ROOT, 'src', 'logger.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iv-logger-audit-'));
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const { createLogger } = await import(pathToFileURL(LOGGER).href);

let passed = 0;
function check(name, fn) {
  try { fn(); console.log('  ✓', name); passed += 1; }
  catch (e) { console.error('  ✗', name, '-', e.message); process.exitCode = 1; }
}

function readLog(dir) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.log'));
  assert.strictEqual(files.length, 1, '应只有一个日志文件，实际: ' + files.join(','));
  return fs.readFileSync(path.join(dir, files[0]), 'utf8');
}

// ── level=warn：info 被过滤，warn/error/audit 保留 ──
{
  const dir = fs.mkdtempSync(path.join(tmp, 'warn-'));
  const lg = createLogger('lw', { dir, level: 'warn' });
  lg.log.info('INFO_MARK');
  lg.log.warn('WARN_MARK');
  lg.log.error('ERROR_MARK');
  lg.log.audit('AUDIT_MARK', { cmd: 'list' });
  const text = readLog(dir);

  check('level=warn 时 info 被过滤', () => assert.ok(!text.includes('INFO_MARK')));
  check('level=warn 时 warn 保留', () => assert.ok(text.includes('WARN_MARK')));
  check('level=warn 时 error 保留', () => assert.ok(text.includes('ERROR_MARK')));
  check('level=warn 时 audit 仍落盘', () => assert.ok(text.includes('AUDIT_MARK')));
  check('audit 行标签仍为 INFO（格式不变）', () => assert.match(text, /\] INFO AUDIT_MARK/));
}

// ── level=error：只有 error 与 audit ──
{
  const dir = fs.mkdtempSync(path.join(tmp, 'error-'));
  const lg = createLogger('le', { dir, level: 'error' });
  lg.log.info('INFO_MARK2');
  lg.log.warn('WARN_MARK2');
  lg.log.error('ERROR_MARK2');
  lg.log.audit('AUDIT_MARK2');
  const text = readLog(dir);

  check('level=error 时 info 被过滤', () => assert.ok(!text.includes('INFO_MARK2')));
  check('level=error 时 warn 被过滤', () => assert.ok(!text.includes('WARN_MARK2')));
  check('level=error 时 error 保留', () => assert.ok(text.includes('ERROR_MARK2')));
  check('level=error 时 audit 仍落盘', () => assert.ok(text.includes('AUDIT_MARK2')));
}

// ── level=debug：全部保留 ──
{
  const dir = fs.mkdtempSync(path.join(tmp, 'debug-'));
  const lg = createLogger('ld', { dir, level: 'debug' });
  lg.log.debug('DEBUG_MARK');
  lg.log.info('INFO_MARK3');
  lg.log.audit('AUDIT_MARK3');
  const text = readLog(dir);

  check('level=debug 时 debug 保留', () => assert.ok(text.includes('DEBUG_MARK')));
  check('level=debug 时 info 保留', () => assert.ok(text.includes('INFO_MARK3')));
  check('level=debug 时 audit 保留', () => assert.ok(text.includes('AUDIT_MARK3')));
}

// ── 运行时改级别后审计仍不受影响 ──
{
  const dir = fs.mkdtempSync(path.join(tmp, 'set-'));
  const lg = createLogger('ls', { dir, level: 'info' });
  lg.setLevel('error');
  lg.log.audit('AUDIT_AFTER_SETLEVEL');
  const text = readLog(dir);
  check('setLevel(error) 后 audit 仍落盘', () => assert.ok(text.includes('AUDIT_AFTER_SETLEVEL')));
}

console.log(`\n审计级别穿透测试 ${passed} 项通过 ✅`);
