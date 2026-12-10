// 路径与参数常量
// 优先级链：环境变量 > config/server.json > 硬编码默认值
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { stripJsonComments } from './jsonc.js';
export { stripJsonComments };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(PROJECT_ROOT, 'data');
export const CONFIG_DIR = path.join(PROJECT_ROOT, 'config');

// server.json 路径（IV_CONFIG_PATH 仅用于测试隔离；正常部署固定 config/server.json）
const _serverConfigPathRaw = process.env.IV_CONFIG_PATH || path.join(CONFIG_DIR, 'server.json');
export const SERVER_CONFIG_PATH = path.isAbsolute(_serverConfigPathRaw)
  ? _serverConfigPathRaw
  : path.resolve(PROJECT_ROOT, _serverConfigPathRaw);

// ── 加载用户 JSON 配置 ──
// 运行参数（日志级别/目录/保留天数、剪贴板清空、保险库路径等）从 config/server.json 读取。
//
// JSONC 注释剥离实现已抽到 src/jsonc.js（config.js / host.js / native-host / E2E 共用）。

// 读取并解析一个「支持注释」的 JSON 文件；解析失败必须 fail-closed。
// 静默回退 {} 会让自定义 vaultPath 的用户被指向默认 data/vault.enc——
// 此时 `iv init` 会新建一个空库，用户会以为自己的保险库丢了。
function loadJsoncFile(absPath, label) {
  if (!fs.existsSync(absPath)) return {};
  try {
    const raw = fs.readFileSync(absPath, 'utf8');
    return JSON.parse(stripJsonComments(raw));
  } catch (e) {
    const err = new Error(
      `${label} 解析失败：${e.message}\n` +
      '  请修复或删除该文件后重试。不会回退到默认配置，以免指向错误的保险库。'
    );
    err.code = 'BAD_CONFIG';
    throw err;
  }
}

function loadUserConfig() {
  return loadJsoncFile(SERVER_CONFIG_PATH, 'config/server.json');
}
const _cfg = loadUserConfig();

// 取值工具：env > config.json > default
function pick(envKey, cfgKey, defaultVal) {
  if (process.env[envKey] !== undefined) return process.env[envKey];
  if (_cfg[cfgKey] !== undefined) return _cfg[cfgKey];
  return defaultVal;
}

// 配置值非法时的提示一律走 stderr：stdout 是 Native Messaging 的帧协议通道
function warnConfig(msg) {
  process.stderr.write('[config] ' + msg + '\n');
}

// 严格整数：拒绝 7abc / 15.9 / 空串（parseInt 会静默截断成 7 / 15）
function parseStrictInt(v) {
  const s = String(v).trim();
  if (!/^[+-]?\d+$/.test(s)) throw new Error('需为整数');
  return Number(s);
}

// 整数型取值：校验范围，非法回退默认并提示（env 与 server.json 同一口径）
function pickIntChecked(envKey, cfgKey, defaultVal, { min, max } = {}) {
  const hasEnv = process.env[envKey] !== undefined;
  const hasFile = _cfg[cfgKey] !== undefined;
  if (!hasEnv && !hasFile) return defaultVal;
  const src = hasEnv ? `环境变量 ${envKey}` : `config/server.json 的 ${cfgKey}`;
  const raw = hasEnv ? process.env[envKey] : _cfg[cfgKey];
  try {
    const n = parseStrictInt(raw);
    if (min !== undefined && n < min) throw new Error(`不得小于 ${min}`);
    if (max !== undefined && n > max) throw new Error(`不得大于 ${max}`);
    return n;
  } catch (e) {
    warnConfig(`${src} 值非法（${e.message}），已回退默认 ${defaultVal}`);
    return defaultVal;
  }
}

// 枚举型取值：非法回退默认并提示
function pickEnumChecked(envKey, cfgKey, defaultVal, values) {
  const hasEnv = process.env[envKey] !== undefined;
  const hasFile = _cfg[cfgKey] !== undefined;
  if (!hasEnv && !hasFile) return defaultVal;
  const src = hasEnv ? `环境变量 ${envKey}` : `config/server.json 的 ${cfgKey}`;
  const raw = hasEnv ? process.env[envKey] : _cfg[cfgKey];
  const s = String(raw);
  if (!values.includes(s)) {
    warnConfig(`${src} 值非法（仅支持: ${values.join(', ')}），已回退默认 ${defaultVal}`);
    return defaultVal;
  }
  return s;
}

// 保险库路径可被测试/多实例通过环境变量覆盖
// 相对路径自动按项目根解析（同 logDir），目录迁移后只需改一处
const _vaultPathRaw = pick('IV_VAULT_PATH', 'vaultPath', path.join(DATA_DIR, 'vault.enc'));
export const VAULT_PATH = path.isAbsolute(_vaultPathRaw)
  ? _vaultPathRaw
  : path.resolve(PROJECT_ROOT, _vaultPathRaw);

// 第二因素本机密文（DPAPI Blob）路径；可被测试通过环境变量覆盖。
// 默认放 config/（已 gitignore），绝不与 vault.enc 同目录，避免随库备份一起泄露。
const _secondFactorPathRaw = pick(
  'IV_SECOND_FACTOR_PATH',
  'secondFactorPath',
  path.join(CONFIG_DIR, 'second-factor.json')
);
export const SECOND_FACTOR_PATH = path.isAbsolute(_secondFactorPathRaw)
  ? _secondFactorPathRaw
  : path.resolve(PROJECT_ROOT, _secondFactorPathRaw);

// Quick Unlock 策略文件（只记录用户是否启用，不含密钥）
const _quickUnlockPolicyPathRaw = pick(
  'IV_QUICK_UNLOCK_POLICY_PATH',
  'quickUnlockPolicyPath',
  path.join(CONFIG_DIR, 'quick-unlock-policy.json')
);
export const QUICK_UNLOCK_POLICY_PATH = path.isAbsolute(_quickUnlockPolicyPathRaw)
  ? _quickUnlockPolicyPathRaw
  : path.resolve(PROJECT_ROOT, _quickUnlockPolicyPathRaw);

// Quick Unlock 密封缓存（Hello PRF 加密后的最终密钥；只含密文，可跨宿主进程复用）
const _quickUnlockCachePathRaw = pick(
  'IV_QUICK_UNLOCK_CACHE_PATH',
  'quickUnlockCachePath',
  path.join(CONFIG_DIR, 'quick-unlock-cache.json')
);
export const QUICK_UNLOCK_CACHE_PATH = path.isAbsolute(_quickUnlockCachePathRaw)
  ? _quickUnlockCachePathRaw
  : path.resolve(PROJECT_ROOT, _quickUnlockCachePathRaw);

// 全局热键映射（明文：AHK 组合<TAB>条目 ID；不含标题/密码）。
// 测试可用 IV_HOTKEY_MAP_PATH 隔离；正常部署固定 config/hotkeys.txt。
const _hotkeyMapPathRaw = process.env.IV_HOTKEY_MAP_PATH || path.join(CONFIG_DIR, 'hotkeys.txt');
export const HOTKEY_MAP_PATH = path.isAbsolute(_hotkeyMapPathRaw)
  ? _hotkeyMapPathRaw
  : path.resolve(PROJECT_ROOT, _hotkeyMapPathRaw);

// v2 密钥派生：scrypt 结果再与第二秘密做 HKDF
export const SECOND_FACTOR_KDF_INFO = 'ironvault-sf-v1';
export const SECOND_FACTOR_SECRET_LEN = 32;

// 确保 data 目录存在（不创建保险库本身）
fs.mkdirSync(DATA_DIR, { recursive: true });

// KDF 参数（scrypt）。N 为 CPU/内存成本，调高更安全但更慢。
// 旧库按文件内记录的参数解锁（unlock 时以 file.kdf 为准），不受此处上调影响。
export const KDF = {
  N: 32768, // 2^15，约 32MB 内存；N=2^14 低于 OWASP 推荐的下限
  r: 8,
  p: 1,
  keylen: 32,
  saltlen: 16,
  maxmem: 128 * 1024 * 1024,
};

// AEAD 参数（WebCrypto AES-256-GCM）
export const AEAD = {
  name: 'AES-GCM',
  nonceLen: 12,
  tagLen: 16,
};

// 安全策略
export const MAGIC = 'PV1-OK'; // 解锁校验魔数
export const CLIPBOARD_CLEAR_MS = pickIntChecked(
  'IV_CLIPBOARD_CLEAR_MS', 'clipboardClearMs', 15 * 1000, { min: 0, max: 3600 * 1000 }
);

// Native Messaging 主机：替代原 HTTP 服务，零端口、无 token
export const HOST_NAME = 'com.ironvault.host';
export const HOST_CMD_PATH = path.join(PROJECT_ROOT, 'bin', 'native-host.cmd');

// 浏览器扩展 ID（Chrome/Edge 对 stdio 主机强制校验 allowed_origins）。
// 通过环境变量 IV_EXTENSION_ID 或 config/server.json 的 extensionId 注入；
// 留空时 allowed_origins 退化为空数组（此时 connectNative 会被浏览器立即断开）。
export const EXTENSION_ID = process.env.IV_EXTENSION_ID || _cfg.extensionId || '';

// 日志配置
export const LOG_LEVEL = pickEnumChecked(
  'IV_LOG_LEVEL', 'logLevel', 'info', ['debug', 'info', 'warn', 'error']
);
export const LOG_MAX_FILES = pickIntChecked(
  'IV_LOG_MAX_FILES', 'logMaxFiles', 30, { min: 1, max: 365 }
);
// 日志目录可配置：env IV_LOG_DIR > config/server.json 的 logDir > 默认 <根>/logs
// 相对路径以项目根为基准解析，绝对路径直接使用
const _logDirRaw = pick('IV_LOG_DIR', 'logDir', 'logs');
export const LOG_DIR = path.isAbsolute(_logDirRaw)
  ? _logDirRaw
  : path.resolve(PROJECT_ROOT, _logDirRaw);

// 导出原始用户配置（供调试/打印）
export const userConfig = _cfg;
