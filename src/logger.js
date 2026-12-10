// 零依赖文件日志：多实例 + 级别 + 北京时间中文时间戳 + 按日轮转 + 跨实例文件隔离
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// 日志里对敏感标识（如条目标题）做不可逆短哈希，既保留审计可比性又不泄露明文
export function maskId(s) {
  if (s === undefined || s === null || s === '') return '';
  return createHash('sha256').update(String(s)).digest('hex').slice(0, 10);
}

// 日志级别数值
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

// 取得北京时区（UTC+8）的 Date 对象：在 now 上加 8 小时，再用 UTC 方法读取即得到北京时间
function beijingNow() {
  return new Date(Date.now() + 8 * 3600 * 1000);
}

// 日志文件名用的日期：北京时间 YYYY-MM-DD（保持可排序、正则友好，便于按日轮转/清理）
function todayStr() {
  const d = beijingNow();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

// 日志行时间戳：北京时间 + 中文日期格式（YYYY年MM月DD日 HH:mm:ss.SSS）
function timestamp() {
  const d = beijingNow();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}年${p(d.getUTCMonth() + 1)}月${p(d.getUTCDate())}日 ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.${p(d.getUTCMilliseconds(), 3)}`;
}

// 创建一个独立 logger 实例。name 用于文件名前缀区分（如 'cli' / 'service'），
// 实现「命令行执行日志」与「系统服务日志」分文件存储，互不干扰、各按日轮转清理。
export function createLogger(name = '', opts = {}) {
  let _level = opts.level || 'info';
  let _dir = null;
  let _maxFiles = opts.maxFiles || 30;
  let _currentDay = '';
  const _name = name ? String(name) : '';
  const _prefix = _name ? _name + '-' : '';
  // 清理时只匹配同前缀文件，避免 CLI 清理掉 service 日志（反之亦然）
  const _re = new RegExp(
    '^' + (_name ? _name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '\\d{4}') + '-\\d{4}-\\d{2}-\\d{2}\\.log$'
  );

  function logFile() {
    return path.join(_dir, `${_prefix}${todayStr()}.log`);
  }

  // 全部级别同步落盘（2026-11-19 拍板）：原实现 info/debug/warn 走 createWriteStream
  // 异步缓冲，进程紧随其后 exit 会丢掉最后一行（真机实证：多天日志里成功行计数为 0）。
  // CLI 退出路径极多无法逐条 flush，process.on('exit') 内也不能做异步 IO，故统一同步写。
  function rotateIfNeeded() {
    if (!_dir) return;
    const day = todayStr();
    if (day !== _currentDay) {
      _currentDay = day;
      // 跨天轮转时同步清理过期日志（修复：旧实现只在 initLogger 跑一次）
      cleanupOldLogs();
    }
  }

  function cleanupOldLogs() {
    if (!_dir || _maxFiles <= 0) return;
    try {
      const files = fs.readdirSync(_dir).filter((f) => _re.test(f));
      files.sort();
      while (files.length > _maxFiles) {
        fs.rmSync(path.join(_dir, files.shift()), { force: true });
      }
    } catch { /* 清理失败不阻塞 */ }
  }

  function setDir(dir) {
    _dir = dir || null;
    if (_dir) {
      fs.mkdirSync(_dir, { recursive: true });
      rotateIfNeeded();
      cleanupOldLogs();
    }
  }

  // 未知级别回退 info：LEVELS[未知值] 为 undefined，比较恒 false 会放行所有 debug 行
  function setLevel(l) { _level = LEVELS[l] !== undefined ? l : 'info'; }
  function setMaxFiles(n) { _maxFiles = n || 30; }

  function formatLine(level, msg, extra) {
    const ts = timestamp();
    let line = `[${ts}] ${level.toUpperCase()} ${msg}`;
    if (extra !== undefined) {
      try {
        line += ' ' + (typeof extra === 'string' ? extra : JSON.stringify(extra));
      } catch {
        line += ' ' + String(extra);
      }
    }
    return line;
  }

  // 同步落盘：所有级别一致（error/audit 原本就是同步，现在 info/debug/warn 也同步），
  // 保证紧随其后的 process.exit 不丢行。写盘失败回退 stderr，绝不写 stdout ——
  // Native Messaging 主机的 stdout 是帧协议通道，不是日志通道。
  // force=true 时跳过级别过滤：审计事件（执行命令/配置变更/vault.op/vault.write/host.*）
  // 是溯源证据，不能因用户调高 logLevel 降噪而被静默丢弃。
  function write(level, msg, extra, { force = false } = {}) {
    if (!force && LEVELS[level] < LEVELS[_level]) return;
    const line = formatLine(level, msg, extra);
    if (_dir) {
      rotateIfNeeded();
      try { fs.appendFileSync(logFile(), line + '\n'); }
      catch { process.stderr.write(line + '\n'); }
      return;
    }
    process.stderr.write(line + '\n');
  }
  const writeSync = write;

  const log = {
    debug: (m, e) => write('debug', m, e),
    info: (m, e) => write('info', m, e),
    warn: (m, e) => write('warn', m, e),
    error: (m, e) => write('error', m, e),
    audit: (m, e) => writeSync('info', m, e, { force: true }),
  };

  if (opts.dir) setDir(opts.dir);
  if (opts.level) setLevel(opts.level);
  if (opts.maxFiles) setMaxFiles(opts.maxFiles);

  return {
    log,
    setDir,
    setLevel,
    setMaxFiles,
    rotateIfNeeded,
    cleanupOldLogs,
    get level() { return _level; },
    get dir() { return _dir; },
  };
}

// 默认实例（向后兼容 / 未 createLogger 时的 stdout 兜底）
const _default = createLogger('', {});
export const log = _default.log;

export function initLogger(opts = {}) {
  if (opts.dir) _default.setDir(opts.dir);
  if (opts.level) _default.setLevel(opts.level);
  if (opts.maxFiles) _default.setMaxFiles(opts.maxFiles);
}
