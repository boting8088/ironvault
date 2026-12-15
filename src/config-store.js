// iv config 的配置存储层：schema、读取有效值/来源、原子写 server.json、ACL 收紧。
import fs from 'node:fs';
import path from 'node:path';
import {
  PROJECT_ROOT,
  SERVER_CONFIG_PATH,
  SECOND_FACTOR_PATH,
  QUICK_UNLOCK_POLICY_PATH,
  QUICK_UNLOCK_CACHE_PATH,
} from './config.js';
import { stripJsonComments } from './jsonc.js';
import * as Q from './quick-unlock.js';
import { restrictFilesAcl, restrictFileAcl } from './win-acl.js';
import { writeFileAtomicSync } from './atomic-write.js';

const SERVER_BACKUP_PATH = SERVER_CONFIG_PATH + '.bak';
// 配置文件读改写的互斥锁：CLI 与 Native Host 可能同时改 server.json，
// 无锁时后写者会整文档覆盖前写者的修改（静默丢更新）。
const SERVER_LOCK_PATH = SERVER_CONFIG_PATH + '.lock';
const LOCK_TIMEOUT_MS = Number(process.env.IV_CONFIG_LOCK_TIMEOUT_MS) > 0
  ? Number(process.env.IV_CONFIG_LOCK_TIMEOUT_MS)
  : 5000;
const LOCK_STALE_MS = 30000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// 崩溃残留的锁必须可接管，否则用户将永远改不了配置。
// 判据：持锁进程已死，或持锁进程仍活着但已超时（写配置不该超过 30 秒）。
function lockIsStale() {
  let info = null;
  try {
    info = JSON.parse(fs.readFileSync(SERVER_LOCK_PATH, 'utf8'));
  } catch {
    info = null;
  }
  if (info && Number.isInteger(info.pid)) {
    if (info.pid === process.pid) return false;
    if (pidAlive(info.pid)) return Date.now() - Number(info.at || 0) > LOCK_STALE_MS;
    return true;
  }
  // 锁文件内容不可解析（刚创建还没写完 / 半截）：按 mtime 给宽限期
  try {
    return Date.now() - fs.statSync(SERVER_LOCK_PATH).mtimeMs > 5000;
  } catch {
    return true;
  }
}

// 排他锁串行化 server.json 的读改写；超时则 fail-closed（不写入）。
function withServerLock(fn) {
  fs.mkdirSync(path.dirname(SERVER_CONFIG_PATH), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(SERVER_LOCK_PATH, 'wx');
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (lockIsStale()) {
        try { fs.unlinkSync(SERVER_LOCK_PATH); } catch { /* 可能已被别人接管 */ }
        continue;
      }
      if (Date.now() >= deadline) {
        const err = new Error('配置锁获取超时（另一个进程正在写配置），本次未写入');
        err.code = 'CONFIG_LOCK_TIMEOUT';
        throw err;
      }
      sleepSync(50);
    }
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
  } catch { /* 锁内容写不进去不影响互斥本身 */ }
  try { fs.closeSync(fd); } catch { /* 忽略清理失败 */ }
  try {
    return fn();
  } finally {
    try { fs.unlinkSync(SERVER_LOCK_PATH); } catch { /* 忽略清理失败 */ }
  }
}

const KEY_DEFS = [
  {
    key: 'vaultPath',
    description: '保险库文件路径',
    file: 'server',
    type: 'string',
    env: 'IV_VAULT_PATH',
    default: path.join(PROJECT_ROOT, 'data', 'vault.enc'),
    resolvePath: true,
    storeAbsolute: true,
    restart: true,
    confirm: true,
    effect: '下一条 iv 命令 / 扩展重载后',
  },
  {
    key: 'logLevel',
    description: '日志级别',
    file: 'server',
    type: 'enum',
    values: ['debug', 'info', 'warn', 'error'],
    env: 'IV_LOG_LEVEL',
    default: 'info',
    restart: true,
    effect: '下一条 iv 命令 / 扩展重载后',
  },
  {
    key: 'logDir',
    description: '日志目录',
    file: 'server',
    type: 'string',
    env: 'IV_LOG_DIR',
    default: 'logs',
    resolvePath: true,
    restart: true,
    effect: '下一条 iv 命令 / 扩展重载后',
  },
  {
    key: 'logMaxFiles',
    description: '每个日志前缀保留最近 N 个按日文件（日常约 N 天；审计事件与普通日志同文件，追溯窗口即此值）',
    file: 'server',
    type: 'int',
    min: 1,
    env: 'IV_LOG_MAX_FILES',
    default: 30,
    restart: true,
    effect: '下一条 iv 命令 / 扩展重载后',
  },
  {
    key: 'clipboardClearMs',
    description: '剪贴板自动清空延时（毫秒）',
    file: 'server',
    type: 'int',
    min: 0,
    env: 'IV_CLIPBOARD_CLEAR_MS',
    default: 15000,
    restart: true,
    effect: '下一条 iv 命令 / 扩展重载后',
  },
  {
    key: 'autoFill',
    description: '扩展自动填充开关',
    file: 'server',
    type: 'boolean',
    env: 'IV_AUTO_FILL',
    default: false,
    restart: false,
    effect: '≤1 分钟（扩展后台自动刷新）',
  },
  {
    key: 'autoSubmit',
    description: '填充后自动登录开关',
    file: 'server',
    type: 'boolean',
    env: 'IV_AUTO_SUBMIT',
    default: false,
    restart: false,
    effect: '≤1 分钟（扩展后台自动刷新）',
  },
  {
    key: 'autoLockMinutes',
    description: '空闲自动上锁分钟（0=禁用）',
    file: 'server',
    type: 'int',
    env: 'IV_AUTO_LOCK_MINUTES',
    min: 0,
    max: 240,
    default: 5,
    restart: false,
    effect: '≤1 分钟（扩展后台自动刷新）',
  },
  {
    key: 'defaultExpiryDays',
    description: '新条目默认过期天数（0=不过期）',
    file: 'server',
    type: 'int',
    env: 'IV_DEFAULT_EXPIRY_DAYS',
    min: 0,
    max: 3650,
    default: 0,
    restart: false,
    effect: '下次 iv add / popup 新建或保存',
  },
  {
    key: 'quickUnlock.reauthDays',
    description: '主密码复验周期（天，0=关闭）',
    file: 'policy',
    type: 'int',
    env: 'IV_QUICK_UNLOCK_REAUTH_DAYS',
    min: 0,
    max: 365,
    restart: false,
    effect: '立即（每次解锁/状态查询现读）',
  },
];

function keyDef(key) {
  const def = KEY_DEFS.find((d) => d.key === key);
  if (!def) {
    throw new Error('未知配置键: ' + key + '；可用: ' + KEY_DEFS.map((d) => d.key).join(', '));
  }
  return def;
}

function readServerRaw() {
  if (!fs.existsSync(SERVER_CONFIG_PATH)) return null;
  return fs.readFileSync(SERVER_CONFIG_PATH, 'utf8');
}

function readServerDoc() {
  const raw = readServerRaw();
  if (raw == null) return {};
  let doc;
  try {
    doc = JSON.parse(stripJsonComments(raw));
  } catch (e) {
    throw new Error('config/server.json 解析失败：' + e.message);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('config/server.json 顶层必须是对象');
  }
  return doc;
}

function envValue(def) {
  if (!def.env) return undefined;
  return process.env[def.env];
}

function displayValue(def, raw) {
  if (def.type === 'int') return Number(raw);
  if (def.resolvePath && typeof raw === 'string') return path.resolve(PROJECT_ROOT, raw);
  return raw;
}

// 值校验：env、server.json 与 iv config set 走同一套类型/枚举/范围规则。
// 非法值必须报错（回退默认并提示），不得静默放行（例如 autoLockMinutes='abc'
// 会变成 NaN 并静默关掉自动上锁）。
function validateValue(def, raw) {
  if (def.type === 'string') {
    const s = String(raw);
    if (!s.trim()) throw new Error('不能为空');
    return s;
  }
  if (def.type === 'enum') {
    const s = String(raw);
    if (!def.values.includes(s)) throw new Error('仅支持: ' + def.values.join(', '));
    return s;
  }
  if (def.type === 'int') {
    const n = Number(raw);
    if (!Number.isInteger(n)) throw new Error('需为整数');
    if (def.min !== undefined && n < def.min) throw new Error('最小为 ' + def.min);
    if (def.max !== undefined && n > def.max) throw new Error('最大为 ' + def.max);
    return n;
  }
  if (def.type === 'boolean') {
    const s = String(raw).toLowerCase();
    if (s !== 'true' && s !== 'false' && s !== '1' && s !== '0') {
      throw new Error('需为 true/false');
    }
    return s === 'true' || s === '1';
  }
  throw new Error('未知配置类型: ' + def.type);
}

// env 值按配置类型转换；格式非法时回退文件/默认值并给出提示
function parseEnvValue(def, raw) {
  return validateValue(def, raw);
}

function effectiveServerRow(def, serverDoc) {
  const env = envValue(def);
  const fileHas = !!(serverDoc && Object.prototype.hasOwnProperty.call(serverDoc, def.key));
  let raw;
  let source;
  let note = def.note || '';
  const notes = [];
  // 文件值也要过同一套校验：非法即回退默认并提示
  const fileValue = () => {
    if (!fileHas) return { value: def.default, ok: false };
    try {
      return { value: validateValue(def, serverDoc[def.key]), ok: true };
    } catch (e) {
      return { value: def.default, ok: false, error: e.message };
    }
  };
  if (env !== undefined) {
    try {
      raw = parseEnvValue(def, env);
      source = 'env ' + def.env;
    } catch (e) {
      notes.push(`环境变量 ${def.env} 值非法（${e.message}），已忽略`);
      const fv = fileValue();
      if (fv.ok) {
        raw = fv.value;
        source = 'config/server.json';
      } else {
        raw = def.default;
        source = 'default';
        if (fv.error) {
          notes.push(`config/server.json 的 ${def.key} 值非法（${fv.error}），已回退默认`);
        }
      }
    }
  } else if (fileHas) {
    const fv = fileValue();
    if (fv.ok) {
      raw = fv.value;
      source = 'config/server.json';
    } else {
      raw = def.default;
      source = 'default';
      notes.push(`config/server.json 的 ${def.key} 值非法（${fv.error}），已回退默认`);
    }
  } else {
    raw = def.default;
    source = 'default';
  }
  if (notes.length) note = notes.join('；') + (note ? '；' + note : '');
  return {
    key: def.key,
    description: def.description || '',
    value: displayValue(def, raw),
    source,
    restartRequired: !!def.restart,
    effect: def.effect || (def.restart ? '下次启动进程时' : '立即'),
    readOnly: !!def.readOnly,
    note,
  };
}

function policyRows() {
  const def = keyDef('quickUnlock.reauthDays');
  const info = Q.reauthInfo();
  const notes = [];
  if (!info.policyEnabled) notes.push('Quick Unlock 未启用，天数将在启用后生效');
  if (info.masterReauthDaysEnvInvalid) {
    notes.push(`环境变量 ${def.env} 值非法（需为 0-365 的整数），已忽略`);
  }
  return [
    {
      key: def.key,
      description: def.description || '',
      value: info.masterReauthDays,
      source: info.masterReauthDaysSource,
      restartRequired: false,
      effect: def.effect,
      readOnly: false,
      note: notes.join('；'),
    },
  ];
}

export function listConfig() {
  const serverDoc = readServerDoc();
  const rows = [];
  for (const def of KEY_DEFS) {
    if (def.file === 'policy') continue;
    rows.push(effectiveServerRow(def, serverDoc));
  }
  rows.push(...policyRows());
  return rows;
}

export function getConfig(key) {
  keyDef(key);
  return listConfig().find((r) => r.key === key);
}

function parseSetValue(def, rawValue) {
  try {
    return validateValue(def, rawValue);
  } catch (e) {
    throw new Error(def.key + ' ' + e.message);
  }
}

function vaultPathWarning(target) {
  if (!fs.existsSync(target)) return '目标文件不存在；设置后 status 会显示不存在';
  try {
    const doc = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!doc || !doc.kdf || !doc.nonce || !doc.data) return '目标文件不像 IronVault 保险库（缺少 kdf/nonce/data）';
  } catch {
    return '目标文件无法解析为 JSON';
  }
  return '';
}

// 写配置文件：临时文件先收紧 ACL 再改名（创建即收紧，不留继承权限窗口）
function writeServerDoc(doc) {
  fs.mkdirSync(path.dirname(SERVER_CONFIG_PATH), { recursive: true });
  writeFileAtomicSync(SERVER_CONFIG_PATH, JSON.stringify(doc, null, 2) + '\n', {
    beforeRename: (tmp) => restrictFileAcl(tmp),
  });
}

// 备份文件：先读成功再原子写，中断不会毁掉唯一一份可用备份
function writeServerBackup() {
  if (!fs.existsSync(SERVER_CONFIG_PATH)) return '';
  const raw = fs.readFileSync(SERVER_CONFIG_PATH, 'utf8');
  writeFileAtomicSync(SERVER_BACKUP_PATH, raw, {
    beforeRename: (tmp) => restrictFileAcl(tmp),
  });
  return SERVER_BACKUP_PATH;
}

export function restrictRuntimeConfigAcl() {
  return restrictFilesAcl([
    SERVER_CONFIG_PATH,
    SERVER_BACKUP_PATH,
    QUICK_UNLOCK_POLICY_PATH,
    QUICK_UNLOCK_CACHE_PATH,
    SECOND_FACTOR_PATH,
  ]);
}

export function setConfig(key, rawValue) {
  const def = keyDef(key);
  if (def.readOnly) throw new Error(key + ' 是只读配置：' + (def.note || '由安装器管理'));

  if (def.file === 'policy') {
    if (key === 'quickUnlock.reauthDays') {
      const before = Q.reauthInfo();
      const days = parseSetValue(def, rawValue);
      Q.setMasterReauthDays(days);
      const acl = restrictRuntimeConfigAcl();
      return {
        key,
        oldValue: before.masterReauthDays,
        newValue: days,
        file: QUICK_UNLOCK_POLICY_PATH,
        backupPath: '',
        restartRequired: false,
        effect: '立即（每次解锁/状态查询现读）',
        envOverride: process.env[def.env] !== undefined ? def.env : '',
        warning: before.policyEnabled ? '' : 'Quick Unlock 未启用，天数将在启用后生效',
        acl,
      };
    }
    throw new Error('不支持的策略配置键: ' + key);
  }

  let stored = parseSetValue(def, rawValue);
  let warning = '';
  if (def.storeAbsolute && typeof stored === 'string') {
    stored = path.resolve(PROJECT_ROOT, stored).replace(/\\/g, '/');
  }
  if (key === 'vaultPath') warning = vaultPathWarning(stored);

  // 读改写整体在锁内：避免与 Native Host 的并发写入互相覆盖
  return withServerLock(() => {
    const doc = readServerDoc();
    const before = effectiveServerRow(def, doc);
    const next = { ...doc, [key]: stored };
    const backupPath = writeServerBackup();
    writeServerDoc(next);
    const acl = restrictRuntimeConfigAcl();
    const envOverride = def.env && process.env[def.env] !== undefined ? def.env : '';
    return {
      key,
      oldValue: before.value,
      newValue: displayValue(def, stored),
      file: SERVER_CONFIG_PATH,
      backupPath,
      restartRequired: !!def.restart,
      effect: def.effect || (def.restart ? '下次启动进程时' : '立即'),
      envOverride,
      warning,
      acl,
    };
  });
}

const APP_SETTING_KEYS = ['autoFill', 'autoSubmit', 'autoLockMinutes', 'defaultExpiryDays'];

export function getAppSettings() {
  const rows = listConfig();
  const values = {};
  const sources = {};
  for (const key of APP_SETTING_KEYS) {
    const row = rows.find((r) => r.key === key);
    values[key] = row.value;
    sources[key] = row.source;
  }
  return { values, sources };
}

export function setAppSettings(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('设置参数必须是对象');
  const keys = Object.keys(patch);
  if (!keys.length) throw new Error('设置参数为空');
  for (const key of keys) {
    if (!APP_SETTING_KEYS.includes(key)) throw new Error('不支持的扩展设置: ' + key);
  }
  // env 覆盖必须回报：否则扩展改文件收到 ok:true，实际生效值仍是 env（静默无效）
  const envOverrides = [];
  const warnings = [];
  for (const key of keys) {
    const def = keyDef(key);
    if (def.env && process.env[def.env] !== undefined) {
      envOverrides.push(def.env);
      warnings.push(
        `${key} 的实际生效值来自环境变量 ${def.env}，本次写入文件的值不生效`
      );
    }
  }
  const result = withServerLock(() => {
    const doc = readServerDoc();
    const next = { ...doc };
    for (const key of keys) next[key] = parseSetValue(keyDef(key), patch[key]);
    const backupPath = writeServerBackup();
    writeServerDoc(next);
    const acl = restrictRuntimeConfigAcl();
    return { file: SERVER_CONFIG_PATH, backupPath, acl };
  });
  return { ...getAppSettings(), ...result, envOverrides, warnings };
}
