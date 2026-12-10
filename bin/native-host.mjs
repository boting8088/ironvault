// Native Messaging 主机启动器：在拉起真正的 native-host.js 之前，
// 从 config/server.json 读取 vaultPath 并按条件注入 IV_VAULT_PATH。
//
// 背景：Chrome 启动时若环境里带着指向已不存在测试库的 IV_VAULT_PATH，
// 该 env 优先级高于 server.json，会导致主机报「保险库不存在」。
// 但无条件覆盖又会破坏「env > config」的优先级链（CLI 与 Native Host
// 静默操作两个不同的保险库），因此按条件覆盖：
// 仅当父进程值为空、或其指向的文件不存在时才用 server.json 的 vaultPath。
//
// 提示一律写 stderr：stdout 是 Native Messaging 的帧协议通道，不能污染。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripJsonComments } from '../src/jsonc.js';
import { resolveLauncherVaultPath } from '../src/launcher-env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cfgPath = process.env.IV_CONFIG_PATH
  ? path.resolve(process.env.IV_CONFIG_PATH)
  : path.resolve(__dirname, '..', 'config', 'server.json');

const note = (msg) => process.stderr.write('[native-host-launcher] ' + msg + '\n');

let cfg = null;
try {
  cfg = JSON.parse(stripJsonComments(fs.readFileSync(cfgPath, 'utf8')));
} catch (e) {
  if (e.code === 'ENOENT') {
    // 没有 server.json：属正常回退（保持父进程 env），不算错误
  } else {
    note('读取 config/server.json 失败：' + e.message);
    note('将沿用父进程 IV_VAULT_PATH；若 Chrome 继承了过期值，宿主会报「保险库不存在」');
  }
}

// env 里的相对路径按项目根解析（与 src/config.js 的口径一致）
const envRaw = process.env.IV_VAULT_PATH;
const decision = resolveLauncherVaultPath({
  envValue: envRaw,
  cfgVaultPath: cfg ? cfg.vaultPath : undefined,
  fileExists: (p) => fs.existsSync(path.isAbsolute(p) ? p : path.resolve(__dirname, '..', p)),
});
if (decision.action === 'use-config') {
  process.env.IV_VAULT_PATH = decision.value;
  note(decision.notice);
} else if (decision.notice) {
  note(decision.notice);
}

// 审计：启动器决策记一行 host.launch，与宿主共用 logs/host-*.log。
// 这里刻意不 import config.js：它对损坏的 server.json 是 fail-closed 抛错，
// 而启动器必须容忍损坏配置并回退（上面已处理），所以日志参数就地按 env > cfg > 默认取。
try {
  const { createLogger, maskId } = await import(pathToFileURL(path.resolve(__dirname, '..', 'src', 'logger.js')).href);
  const { setAudit, audit } = await import(pathToFileURL(path.resolve(__dirname, '..', 'src', 'audit-log.js')).href);
  const logDirRaw = process.env.IV_LOG_DIR
    || (cfg && typeof cfg.logDir === 'string' && cfg.logDir.trim()) || 'logs';
  const logDir = path.isAbsolute(logDirRaw) ? logDirRaw : path.resolve(__dirname, '..', logDirRaw);
  const levelRaw = process.env.IV_LOG_LEVEL || (cfg && cfg.logLevel);
  const level = ['debug', 'info', 'warn', 'error'].includes(levelRaw) ? levelRaw : 'info';
  const maxRaw = Number(process.env.IV_LOG_MAX_FILES || (cfg && cfg.logMaxFiles));
  const maxFiles = Number.isInteger(maxRaw) && maxRaw > 0 ? maxRaw : 30;
  const launcherLogger = createLogger('host', { dir: logDir, level, maxFiles });
  setAudit((e) => launcherLogger.log.audit(e.event, e), 'host');
  audit('host.launch', { decision: decision.action, vault: maskId(process.env.IV_VAULT_PATH || '') });
} catch { /* 审计初始化失败不影响宿主启动 */ }

await import(pathToFileURL(path.resolve(__dirname, '..', 'src', 'native-host.js')).href);
