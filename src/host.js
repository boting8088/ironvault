// Native Messaging 主机注册（install/uninstall/status）
// 写入 manifest JSON 到 config/，并在 HKCU 注册表登记 Chrome/Edge 的 NativeMessagingHosts 键。
// HKCU 无需管理员权限。
//
// 事务性约定：
// - 卸载：两个浏览器键各自处理，全部尝试完再汇总；任一失败返回 ok:false。
// - 安装：失败**不回滚**（回滚会把本来可用的注册也毁掉），但返回 ok:false 并列出
//   已写入/失败的明细，让调用方能准确描述当前处于什么状态。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CONFIG_DIR, HOST_NAME, HOST_CMD_PATH, EXTENSION_ID, stripJsonComments } from './config.js';
import { writeFileAtomicSync } from './atomic-write.js';

const JSONC_NOTICE =
  '  注意: config/server.json 已被重写，JSONC 注释会丢失（字段说明见 config/server.example.json）';

const MANIFEST_PATH = path.join(CONFIG_DIR, `${HOST_NAME}.json`);
const SERVER_CONFIG_PATH = path.join(CONFIG_DIR, 'server.json');

const BROWSERS = [
  ['Chrome', 'Google\\Chrome'],
  ['Edge', 'Microsoft\\Edge'],
];

// 默认 runner：数组传参，不经 shell 解析（消除命令注入面）。
// 捕获 stderr：reg 的「键不存在」与「拒绝访问」都返回非零，必须能区分。
function defaultRunReg(args) {
  execFileSync('reg', args, { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
}

// 只有"找不到"能当成功；拒绝访问/reg 缺失等必须报失败
function isRegistryKeyMissing(e) {
  const text = String((e && e.stderr) || (e && e.message) || '');
  return /找不到|unable to find|not find/i.test(text);
}

// 把扩展 ID 持久化到 config/server.json（只写 extensionId 字段，不影响其它配置），
// 这样后续「host install」无需每次重复传 --ext-id 也能带上正确的 allowed_origins。
// 读取必须与 config.js 同一口径（支持 // 与 /* */ 注释）；解析失败时中止，
// 绝不能覆盖式重建——那会把用户的 vaultPath/logLevel 等配置静默清空。
function persistExtensionId(extensionId, serverConfigPath, fsImpl) {
  let conf = {};
  if (fsImpl.existsSync(serverConfigPath)) {
    try {
      conf = JSON.parse(stripJsonComments(fsImpl.readFileSync(serverConfigPath, 'utf8')));
    } catch (e) {
      throw new Error('config/server.json 解析失败，已中止（避免覆盖现有配置）: ' + e.message);
    }
  }
  conf.extensionId = extensionId;
  fsImpl.mkdirSync(path.dirname(serverConfigPath), { recursive: true });
  writeFileAtomicSync(serverConfigPath, JSON.stringify(conf, null, 2) + '\n', { fsImpl });
}

// 写入 manifest：type=stdio。
// Chrome/Edge 对 stdio 主机强制校验 allowed_origins —— 必须包含扩展的
// chrome-extension://<id>/ 来源，否则 connectNative 会被浏览器立即断开（port 瞬间 onDisconnect）。
function writeManifest(extensionId, manifestPath, fsImpl) {
  const origins = extensionId
    ? [`chrome-extension://${extensionId}/`]
    : [];
  const manifest = {
    name: HOST_NAME,
    description: 'IronVault native messaging host',
    path: HOST_CMD_PATH,
    type: 'stdio',
    allowed_origins: origins,
  };
  fsImpl.mkdirSync(path.dirname(manifestPath), { recursive: true });
  writeFileAtomicSync(manifestPath, JSON.stringify(manifest, null, 2), { fsImpl });
  return { manifest, origins };
}

// 注册表键路径（HKCU，当前用户，无需管理员）
function regKey(browser) {
  return `HKCU\\Software\\${browser}\\NativeMessagingHosts\\${HOST_NAME}`;
}

function regExists(key, runReg) {
  try {
    runReg(['query', key, '/ve']);
    return true;
  } catch {
    return false;
  }
}

export function install(extensionId, {
  runReg = defaultRunReg,
  manifestPath = MANIFEST_PATH,
  serverConfigPath = SERVER_CONFIG_PATH,
  fsImpl = fs,
  fallbackId = EXTENSION_ID,
} = {}) {
  // 优先：调用方显式传入（CLI --ext-id）> 环境变量/config 中的 EXTENSION_ID
  const id = extensionId || fallbackId;
  const origins = id ? [`chrome-extension://${id}/`] : [];

  // 守卫必须在写 manifest 之前：否则一次「忘了传 ID」的 install 会把原本可用的
  // manifest 覆盖成 allowed_origins: []，直接把 Native Messaging 弄断。
  if (!origins.length) {
    return {
      ok: false,
      written: [],
      failed: ['allowed_origins 为空'],
      message:
        '注册中止：allowed_origins 为空。\n' +
        '  Chrome 会因此拒绝任何扩展的 connectNative（port 立即断开）。\n' +
        '  请先传入扩展 ID：vault host install --ext-id <扩展ID>\n' +
        '  扩展 ID 见 chrome://extensions 详情页（"ID:" 一行）。',
    };
  }

  const written = [];
  const failed = [];
  try {
    writeManifest(id, manifestPath, fsImpl);
    written.push('host manifest');
  } catch (e) {
    return { ok: false, message: '写 host manifest 失败: ' + e.message, written: [], failed: ['host manifest: ' + e.message] };
  }

  try {
    persistExtensionId(id, serverConfigPath, fsImpl);
    written.push('config/server.json');
  } catch (e) {
    failed.push('config/server.json: ' + e.message);
  }

  for (const [label, browser] of BROWSERS) {
    try {
      runReg(['add', regKey(browser), '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f']);
      written.push(label);
    } catch (e) {
      failed.push(label + ': ' + e.message);
    }
  }

  if (failed.length) {
    return {
      ok: false,
      written,
      failed,
      message:
        '注册未完全成功（已写入：' + written.join('、') + '；失败：' + failed.join('；') + '）。\n' +
        '  未做回滚：已写入的部分保持原样，避免毁掉本来可用的注册。\n' +
        '  修复后重新运行 iv host install 即可。',
    };
  }

  return {
    ok: true,
    written,
    failed,
    message:
      `已注册 Native Messaging 主机（Chrome + Edge）。\n` +
      `  manifest: ${manifestPath}\n` +
      `  入口脚本: ${HOST_CMD_PATH}\n` +
      `  允许来源: ${origins.join(', ')}\n` +
      JSONC_NOTICE,
  };
}

export function uninstall({ runReg = defaultRunReg, manifestPath = MANIFEST_PATH, fsImpl = fs } = {}) {
  const failed = [];
  const removed = [];
  for (const [label, browser] of BROWSERS) {
    const key = regKey(browser);
    // 不做 query 预判：query 失败可能是权限问题，跳过 delete 会把「没卸载」报成成功。
    // delete 本身对不存在的键会报「找不到」，那才是真正的"本来就没有"。
    try {
      runReg(['delete', key, '/f']);
      removed.push(label);
    } catch (e) {
      if (isRegistryKeyMissing(e)) {
        removed.push(label + '（原本不存在）');
      } else {
        const detail = String(e.stderr || e.message || '未知错误').trim();
        failed.push(label + ': ' + detail);
      }
    }
  }
  try {
    fsImpl.rmSync(manifestPath, { force: true });
    removed.push('host manifest');
  } catch (e) {
    failed.push('host manifest: ' + e.message);
  }

  if (failed.length) {
    return {
      ok: false,
      removed,
      failed,
      message: '卸载未完全成功（已移除：' + (removed.join('、') || '无') + '；失败：' + failed.join('；') + '）',
    };
  }
  return {
    ok: true,
    removed,
    failed,
    message: '已卸载 Native Messaging 主机（注册表键 + manifest 已清理）',
  };
}

export function status({ runReg = defaultRunReg, manifestPath = MANIFEST_PATH } = {}) {
  const chrome = regExists(regKey('Google\\Chrome'), runReg);
  const edge = regExists(regKey('Microsoft\\Edge'), runReg);
  const manifestExists = fs.existsSync(manifestPath);
  let allowedOrigins = null;
  if (manifestExists) {
    try {
      allowedOrigins = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).allowed_origins || [];
    } catch { /* 解析失败忽略 */ }
  }
  return {
    installed: chrome || edge,
    chrome,
    edge,
    manifestPath,
    manifestExists,
    allowedOrigins,
  };
}
