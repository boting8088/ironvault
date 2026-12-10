#!/usr/bin/env node
// CLI 入口：iv <cmd> [args]
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import * as V from './vault.js';
import * as SF from './second-factor.js';
import * as Q from './quick-unlock.js';
import * as CS from './config-store.js';
import * as U from './util.js';
import * as HK from './hotkeys.js';
import * as HM from './hotkey-map.js';
import * as AC from './ahk-control.js';
import * as C from './crypto.js';
import { auditEntries, applyBreachMarks } from './audit.js';
import { checkBreachCount } from './breach.js';
import { buildAutotype } from './autotype.js';
import { generateTOTP } from './totp.js';
import { assessMasterPassword, assessBackupPassword, describePolicyReasons } from './password-policy.js';
import { parseCsv, toCsv } from './csv.js';
import { writeFileAtomicSync } from './atomic-write.js';
import { domainFromUrl } from './url.js';
import { VAULT_PATH, CLIPBOARD_CLEAR_MS, LOG_DIR, LOG_LEVEL, LOG_MAX_FILES, KDF, AEAD, QUICK_UNLOCK_CACHE_PATH, PROJECT_ROOT, HOTKEY_MAP_PATH } from './config.js';
import { createLogger, maskId } from './logger.js';
import { setAudit, audit } from './audit-log.js';

// 命令行执行日志：独立实例，写入 logs/cli-YYYY-MM-DD.log，与系统服务日志分文件存储。
// 仅记录「命令事件」级别（执行了什么命令、成败、报错），绝不记录密码明文或逐条目内容。
const cliLogger = createLogger('cli', { level: LOG_LEVEL, dir: LOG_DIR, maxFiles: LOG_MAX_FILES });
const log = cliLogger.log;
// 审计钩子：CLI 的写库/解锁事件落到 logs/cli-*.log（与宿主 host-*.log 分开）
setAudit((e) => cliLogger.log.audit(e.event, e), 'cli');

const argv = process.argv.slice(2);
const [cmd, ...args] = argv;

function ask(q) {
  return U.nextLine(q, { silent: false });
}

// 命令执行失败的落盘辅助：控制台照常提示，同时写入 cli 日志（error 级别同步落盘，不随 process.exit 丢失）
// 支持多参数（fail('未找到:', key) 这类调用不能只打印第一段，否则用户看不到关键词/原因）
function fail(...msgs) {
  const line = msgs.map((m) => (m instanceof Error ? m.message : String(m))).join(' ');
  console.error(line);
  log.error(line);
  // 错误路径统一非零退出码（脚本/自动化可据此判定失败）
  process.exitCode = 1;
}

async function requireUnlock({ quick = false } = {}) {
  if (!V.vaultExists()) {
    fail('保险库不存在。先运行: iv init');
    process.exit(1);
  }
  const meta = V.readVaultMeta();
  const saltB64 = meta && meta.kdf && typeof meta.kdf.salt === 'string' ? meta.kdf.salt : undefined;
  if (quick && process.env.IV_NO_QUICK_UNLOCK !== '1' && saltB64) {
    try {
      const rawKey = Q.open(saltB64);
      const unlocked = await V.unlockVaultWithRawKey(rawKey);
      return { entries: unlocked.entries, rawKey, aesKey: unlocked.aesKey, salt: unlocked.salt, rev: unlocked.rev, quick: true };
    } catch (e) {
      if (e.code !== 'QUICK_UNLOCK_DISABLED') {
        console.error('快速解锁不可用：' + e.message + '；改用主密码');
      }
    }
  }
  const pw = await U.promptPassword('主密码: ');
  try {
    const secret = meta && meta.sf ? SF.loadBoundSecret() : null;
    const unlocked = await V.unlockVaultWithKey(pw, secret);
    // 记录复验时间只是尽力而为的旁路写入：失败（文件被锁/只读/磁盘满）
    // 不得让整条命令失败——密码已正确、保险库已解密
    try {
      Q.recordMasterUnlock({ saltB64: unlocked.salt.toString('base64') });
    } catch (recErr) {
      console.error('提示: 记录主密码复验时间失败（' + recErr.message + '），不影响本次解锁');
    }
    return { pw, entries: unlocked.entries, secret, rev: unlocked.rev, quick: false };
  } catch (e) {
    fail('错误:', e.message);
    process.exit(1);
  }
}

function mask(s) {
  if (!s) return '';
  return '*'.repeat(Math.min(8, String(s).length));
}

const AHK_EXE_PATH = process.env.IV_AHK_EXE_PATH
  ? path.resolve(process.env.IV_AHK_EXE_PATH)
  : path.join(PROJECT_ROOT, 'bin', 'autohotkey-v1', 'AutoHotkeyU64.exe');
const AHK_SCRIPT_PATH = process.env.IV_AHK_SCRIPT_PATH
  ? path.resolve(process.env.IV_AHK_SCRIPT_PATH)
  : path.join(PROJECT_ROOT, 'assets', 'hotkey.ahk');

function restartAhkMaybe() {
  if (process.env.IV_AHK_NO_RESTART === '1') return { ok: true, skipped: true };
  return AC.restartAhk({ scriptPath: AHK_SCRIPT_PATH, exePath: AHK_EXE_PATH });
}

function warnAhkRestart(r) {
  if (r && !r.ok) {
    console.error('警告: AHK 重启失败: ' + (r.reason || '未知原因') + '；可手动运行 bin\\autohotkey.cmd');
  }
}

function legacyHotkeyRows() {
  const f = HK.loadHotkeyFile(AHK_SCRIPT_PATH, 'legacy');
  return (f.hotkeys || []).map((h) => {
    const m = String(h.action || '').match(/TypeEntry\("([^"]+)"\)/);
    return { combo: h.hotkey, human: h.human, keyword: m ? m[1] : '', legacy: true };
  });
}

function occupiedHotkeyCombos() {
  const set = new Set(HM.readMap().map((r) => r.combo));
  for (const l of legacyHotkeyRows()) set.add(l.combo);
  return set;
}

// 恢复加密备份（`iv export --json` 的产物）：备份口令解密 → 确认整库替换 → 原子写回。
// 与 CSV 导入（合并追加）不同，备份恢复语义是「恢复到导出时刻的完整状态」。
async function restoreBackup(pw, currentEntries, backup, secret = null, rev) {
  const pass = await U.promptPassword('备份口令: ');
  let payload;
  try {
    const salt = Buffer.from(backup.kdf.salt, 'base64');
    const nonce = Buffer.from(backup.nonce, 'base64');
    payload = await C.decryptJSON(Buffer.from(backup.data, 'base64'), pass, salt, nonce, backup.kdf || {});
  } catch {
    return fail('备份口令错误或备份文件损坏');
  }
  if (!payload || payload.magic !== 'PV-EXPORT-1' || !Array.isArray(payload.entries)) {
    return fail('备份文件格式无效（magic 不匹配）');
  }
  const okGo = await ask(
    `将用备份中的 ${payload.entries.length} 条【替换】当前 ${currentEntries.length} 条条目，此操作不可撤销。确认? (y/N): `
  );
  if (okGo.trim().toLowerCase() !== 'y') return console.log('已取消');
  await V.saveEntries(pw, payload.entries, secret, rev);
  audit('vault.op', { action: 'restore', count: payload.entries.length });
  console.log('已从加密备份恢复 ' + payload.entries.length + ' 条');
  log.info('备份恢复', { count: payload.entries.length });
}

const HELP_GROUPS = [
  {
    title: '保险库',
    rows: [
      ['init', '创建新保险库（设置主密码）'],
      ['passwd', '更换主密码（整体重加密；扩展需重新解锁）'],
    ],
  },
  {
    title: '条目',
    rows: [
      ['list', '列出所有条目（含过期状态）'],
      ['add [标题] [--expires-days N] [--no-expiry] [--window-title T] [--hotkey C] [--no-hotkey]', '新增条目（密码空则自动生成；默认按标题分配热键）', [
        ['[标题]', '可省略，运行时交互输入'],
        ['--expires-days N', 'N 天后过期'],
        ['--no-expiry', '覆盖默认值，不设过期'],
        ['--window-title T', '窗口标题校验子串（填稳定子串如 Notepad，别填整串标题——文档改动后标题会加 *）；空则不生成热键'],
        ['--hotkey C', '指定热键组合（Ctrl+Alt+G 或 ^!g）'],
        ['--no-hotkey', '不自动生成热键'],
      ]],
      ['get <关键词/ID> [--history]', '查看条目完整内容', [
        ['<关键词/ID>', '标题关键词或条目 ID'],
        ['--history', '追加显示密码历史'],
      ]],
      ['copy <关键词/ID>', '复制密码到剪贴板（自动清空）', [
        ['<关键词/ID>', '标题关键词或条目 ID'],
      ]],
      ['edit <关键词/ID>', '编辑条目（过期/自动键入/窗口校验）', [
        ['<关键词/ID>', '标题关键词或条目 ID'],
      ]],
      ['del <关键词/ID>', '删除条目（需确认）', [
        ['<关键词/ID>', '标题关键词或条目 ID'],
      ]],
      ['gen [长度] [--no-symbols]', '生成随机密码', [
        ['[长度]', '密码长度，默认 20'],
        ['--no-symbols', '不含符号'],
      ]],
      ['type <关键词/ID> [--dry-run] [--target-hwnd N] [--seq 序列] [--backend keys|paste]', '把凭据键入当前前台窗口', [
        ['<关键词/ID>', '标题关键词或条目 ID'],
        ['--dry-run', '只打印将键入的掩码序列，不发送'],
        ['--target-hwnd N', '解锁后激活指定窗口句柄（十进制或 0x 十六进制）'],
        ['--seq 序列', '覆盖条目 autotype；token: {USER} {PASSWORD} {TOTP} {TAB} {ENTER}'],
        ['--backend keys|paste', '键入后端：keys=SendInput 逐字符注入（默认）；paste=剪贴板整段粘贴（显式回退，占剪贴板）'],
      ]],
      ['windows [过滤词] [--json]', '列出可见且有标题的顶层窗口，用于查 windowTitle', [
        ['[过滤词]', '按进程名或标题做不区分大小写的子串过滤'],
        ['--json', '输出机器可读 JSON（[{hwnd,pid,proc,title}]）'],
      ]],
      ['audit [--breach] [--json]', '密码健康审计（弱口令/重复/过期）', [
        ['--breach', '追加 HIBP 泄露检查（联网）'],
        ['--json', '输出机器可读 JSON'],
      ]],
    ],
  },
  {
    title: '导入导出',
    rows: [
      ['import <文件>', '导入 CSV 或加密备份（自动识别；加密备份整库恢复）', [
        ['<文件>', 'CSV 或 pv-export 加密备份路径'],
      ]],
      ['export <文件> [--json] [--force]', '导出 CSV（明文，需确认）或加密备份', [
        ['<文件>', '输出文件路径'],
        ['--json', '导出加密备份而非明文 CSV'],
        ['--force', '允许覆盖已存在的目标文件'],
      ]],
    ],
  },
  {
    title: '安全解锁',
    rows: [
      ['2fa enable [文件] [--yes]', '启用第二因素（生成恢复包 + 本机绑定）', [
        ['[文件]', '恢复包路径，默认 ironvault-recovery-kit.txt'],
        ['--yes', '跳过 SAVED 确认（脚本用）'],
      ]],
      ['2fa rebind <恢复包> [--force]', '用恢复包重新绑定本机', [
        ['<恢复包>', '离线恢复包路径'],
        ['--force', '覆盖已有绑定'],
      ]],
      ['2fa disable', '关闭第二因素并降回 v1'],
      ['quick-unlock enable', '创建/验证 Hello 并写入密封缓存（需主密码）'],
      ['quick-unlock disable', '撤销策略并删除密封缓存'],
    ],
  },
  {
    title: '状态与配置',
    rows: [
      ['status [--json]', '汇总保险库/2FA/Quick Unlock/主机', [
        ['--json', '输出机器可读 JSON'],
      ]],
      ['config list [--json]', '列出配置（值/来源/生效方式）', [
        ['--json', '输出机器可读 JSON'],
      ]],
      ['config set <key> <value> [--yes]', '修改配置（备份 + ACL）', [
        ['<key>', '配置键'],
        ['<value>', '新值'],
        ['--yes', '跳过 vaultPath 修改确认'],
      ]],
      ['hotkeys [list|set|remove|prune|autostart]', '管理 AutoHotkey 全局热键映射与登录自启动', [
        ['list [--json] [--titles|--verify]', '默认列出映射（组合+条目 ID）；--titles/--verify 解锁解析标题'],
        ['set <entry> <combo>', '绑定热键；要求条目有 windowTitle，冲突拒绝'],
        ['remove <entry> | --combo <combo>', '删除条目或指定组合的映射'],
        ['prune', '清理已不存在条目的失效映射'],
        ['autostart [enable|disable|status]', '管理 HKCU Run 登录自启动'],
        ['--file <路径> / --all', '兼容查询：解析指定/项目内 .ahk 脚本'],
      ]],
      ['host install [--ext-id <ID>]', '注册 Native Messaging 主机', [
        ['--ext-id <ID>', '指定扩展 ID；缺省读取配置/环境变量'],
      ]],
      ['host uninstall', '注销 Native Messaging 主机'],
    ],
  },
];

// 命令名按终端显示宽度补空格；参数说明与命令说明从同一列开始
function printHelp() {
  const rows = HELP_GROUPS.flatMap((g) => g.rows);
  const width = Math.max(...rows.map(([usage]) => U.displayWidth(usage)));
  const pad = (s, w) => s + ' '.repeat(Math.max(0, w - U.displayWidth(s)));
  console.log('IronVault CLI（iv）');
  console.log('');
  console.log('用法: iv <命令> [参数]');
  for (const group of HELP_GROUPS) {
    console.log('');
    console.log(group.title);
    for (const [usage, desc, params = []] of group.rows) {
      console.log('  ' + pad(usage, width) + '  ' + desc);
      for (const [param, text] of params) {
        console.log(' '.repeat(width + 4) + param + ': ' + text);
      }
    }
  }
}

// 状态分区：标签按显示宽度对齐，值与标签间距固定
function printStatusSection(title, rows) {
  const width = Math.max(...rows.map(([label]) => U.displayWidth(label)));
  console.log(title);
  for (const [label, value] of rows) {
    console.log('  ' + label + ' '.repeat(width - U.displayWidth(label)) + '  ' + value);
  }
}

async function main() {
  // 命令审计只记「命令 + 已知子命令」：参数里可能是路径、标题、配置值，
  // 依次白名单/正则脱敏总会漏（例如 config set 的键与值）。
  const KNOWN_SUBCOMMANDS = new Set([
    'list', 'get', 'set', 'enable', 'disable', 'rebind', 'install', 'uninstall', 'status',
  ]);
  const auditCmd = [String(cmd || ''), KNOWN_SUBCOMMANDS.has(args[0]) ? args[0] : '']
    .filter(Boolean)
    .join(' ');
  // 用同步写（audit）：CLI 结尾的 process.exit 会丢掉还在流缓冲里的 info 行
  log.audit('执行命令', { cmd: auditCmd });

  switch (cmd) {
    case 'init': {
      if (V.vaultExists()) {
        fail('保险库已存在:', VAULT_PATH);
        return;
      }
      const pw = await U.promptPassword('设置主密码: ');
      if (!pw) {
        fail('主密码不能为空');
        process.exit(1);
      }
      const mp = assessMasterPassword(pw);
      if (!mp.ok) {
        fail('主密码强度不足（至少 8 位，且不得是常见弱密码或重复字符）:', describePolicyReasons(mp.reasons));
        process.exit(1);
      }
      if (mp.warning) console.warn(`警告：主密码仅 ${pw.length} 位，建议至少 ${mp.warnLen} 位。`);
      const pw2 = await U.promptPassword('确认主密码: ');
      if (pw !== pw2) {
        fail('两次输入不一致');
        process.exit(1);
      }
      await V.createVault(pw);
      console.log('保险库已创建:', VAULT_PATH);
      console.log('提示：此文件加密，丢失主密码将无法恢复。');
      log.info('保险库已创建', { path: VAULT_PATH });
      break;
    }
    case 'passwd': {
      // 更换主密码：旧密码验证后整体重加密，避免留下「明文重导出再恢复」的中间产物。
      const { pw, entries, secret, rev } = await requireUnlock();
      const np1 = await U.promptPassword('新主密码: ');
      if (!np1) {
        fail('新主密码不能为空');
        process.exit(1);
      }
      if (np1 === pw) {
        fail('新主密码不能与当前主密码相同');
        process.exit(1);
      }
      const mp = assessMasterPassword(np1);
      if (!mp.ok) {
        fail('新主密码强度不足（至少 8 位，且不得是常见弱密码或重复字符）:', describePolicyReasons(mp.reasons));
        process.exit(1);
      }
      if (mp.warning) console.warn(`警告：新主密码仅 ${np1.length} 位，建议至少 ${mp.warnLen} 位。`);
      const np2 = await U.promptPassword('确认新主密码: ');
      if (np1 !== np2) {
        fail('两次输入不一致');
        process.exit(1);
      }
      await V.changeMasterPassword(pw, np1, secret, rev);
      audit('vault.op', { action: 'passwd', count: entries.length });
      console.log(`主密码已更新（${entries.length} 条凭据已整体重加密）。`);
      console.log('若浏览器扩展当前处于解锁状态，请立即锁定并重新解锁；否则其保存操作会被拒绝。');
      log.info('主密码已更新', { count: entries.length });
      break;
    }
    case '2fa': {
      const sub = args[0];
      if (sub === 'enable') {
        const enableArgs = args.slice(1).filter((a) => a !== '--yes');
        const autoYes = args.includes('--yes');
        const meta = V.readVaultMeta();
        if (!meta) return fail('保险库不存在或文件损坏:', VAULT_PATH);
        if (meta.sf) return fail('第二因素已启用；如需重置，请先 disable 再 enable');
        const kitPath = path.resolve(enableArgs[0] || 'ironvault-recovery-kit.txt');
        if (fs.existsSync(kitPath)) return fail('恢复包已存在，拒绝覆盖:', kitPath);
        const { pw, entries, rev } = await requireUnlock();
        const secret = SF.generateSecret();
        let abs;
        try {
          abs = SF.writeRecoveryKit(kitPath, secret);
        } catch (e) {
          return fail('写恢复包失败:', e.message);
        }
        console.log('恢复包已写入:', abs);
        try {
          if (!SF.readRecoveryKit(abs).equals(secret)) throw new Error('回读内容不一致');
        } catch (e) {
          fs.rmSync(abs, { force: true });
          return fail('恢复包校验失败，已中止:', e.message);
        }
        console.log('警告：恢复包等同第二因素，请立即移到离线位置；不要与 vault.enc 备份放在一起。');
        if (autoYes) {
          console.log('已按 --yes 跳过确认；请立即到上方路径取包并离线保存。');
        } else {
          const confirm = (await ask('确认已离线保存恢复包? 输入 SAVED 继续: ')).trim();
          if (confirm !== 'SAVED') {
            fs.rmSync(abs, { force: true });
            return fail('未确认保存，已删除刚生成的恢复包并取消启用');
          }
        }
        try {
          SF.saveBoundSecret(secret);
          await V.enableSecondFactor(pw, secret, rev);
          audit('vault.op', { action: '2fa-enable' });
        } catch (e) {
          SF.removeBoundSecret();
          fs.rmSync(abs, { force: true });
          return fail('启用失败，已回滚:', e.message);
        }
        console.log(`第二因素已启用（${entries.length} 条凭据已升级为 v2）。`);
        console.log('若浏览器扩展当前处于解锁状态，请立即锁定并重新解锁。');
        log.info('启用第二因素', { count: entries.length });
        break;
      }
      if (sub === 'rebind') {
        const kitFile = args[1];
        if (!kitFile || kitFile.startsWith('--')) return fail('用法: iv 2fa rebind <恢复包> [--force]');
        const meta = V.readVaultMeta();
        if (!meta || !meta.sf) return fail('保险库未启用第二因素，无需 rebind');
        let secret;
        try {
          secret = SF.readRecoveryKit(kitFile);
        } catch (e) {
          return fail('读取恢复包失败:', e.message);
        }
        if (SF.isBound() && !args.includes('--force')) {
          return fail('本机已存在第二因素绑定；如确认替换，加 --force');
        }
        const pw = await U.promptPassword('主密码: ');
        try {
          const count = await V.verifySecondFactor(pw, secret);
          SF.saveBoundSecret(secret);
          console.log(`本机第二因素绑定已恢复（验证 ${count} 条凭据）。`);
          log.info('重新绑定第二因素', { count });
        } catch (e) {
          return fail('重新绑定失败:', e.message);
        }
        break;
      }
      if (sub === 'disable') {
        const meta = V.readVaultMeta();
        if (!meta || !meta.sf) return fail('第二因素未启用');
        const { pw, secret, entries, rev } = await requireUnlock();
        try {
          await V.disableSecondFactor(pw, secret, rev);
          audit('vault.op', { action: '2fa-disable' });
        } catch (e) {
          return fail('关闭第二因素失败:', e.message);
        }
        try {
          SF.removeBoundSecret();
        } catch (e) {
          console.error('警告：本机绑定文件清理失败，请手动删除:', e.message);
        }
        console.log(`第二因素已关闭，保险库已降回 v1（${entries.length} 条）。`);
        console.log('恢复包从此失效，可自行销毁；若扩展已解锁，请锁定后重新解锁。');
        log.info('关闭第二因素', { count: entries.length });
        break;
      }
      return fail('用法: iv 2fa <enable|rebind|disable>');
    }
    case 'quick-unlock': {
      const sub = args[0];
      if (sub === 'disable') {
        Q.clear({ revoke: true });
        console.log('已撤销 Quick Unlock 策略并删除密封缓存；如需立即生效，请重启浏览器/重载扩展。');
        log.info('撤销 Quick Unlock 策略');
        break;
      }
      if (sub === 'enable') {
        if (args.length > 1) {
          return fail('未知参数: ' + args.slice(1).join(' ') + '；用法: iv quick-unlock enable');
        }
        const meta = V.readVaultMeta();
        if (!meta) return fail('保险库不存在或文件损坏');
        if (!meta.sf) return fail('Quick Unlock 仅支持已启用第二因素的 v2 保险库；请先运行 iv 2fa enable');
        const pw = await U.promptPassword('主密码: ');
        if (!pw) return fail('未输入主密码');
        let secret;
        try {
          secret = SF.loadBoundSecret();
        } catch (e) {
          return fail('第二因素本机绑定不可用：' + e.message);
        }
        let unlocked;
        try {
          unlocked = await V.unlockVaultWithKey(pw, secret);
        } catch (e) {
          return fail('主密码错误或保险库无法解锁：' + e.message);
        }
        const saltB64 = unlocked.salt.toString('base64');
        if (Q.cacheInfo({ saltB64 }).cached) console.log('现有密封缓存将被覆盖。');
        console.log('即将创建/验证 Windows Hello 凭据并写入密封缓存；请完成系统验证...');
        try {
          const info = Q.enable(unlocked.rawKey, saltB64);
          const reauth = Q.reauthInfo();
          console.log('Quick Unlock 已启用；密封缓存已写入 ' + QUICK_UNLOCK_CACHE_PATH);
          console.log('浏览器/扩展下次打开即可用 Hello 解锁；每次解锁仍需 Hello 验证。');
          console.log('主密码复验: ' + (reauth.masterReauthDays === 0 ? '关闭' : `每 ${reauth.masterReauthDays} 天`));
          log.info('CLI 启用 Quick Unlock', { cached: info.cached, reauthDays: reauth.masterReauthDays });
        } catch (e) {
          return fail('启用失败：' + e.message);
        }
        break;
      }
      return fail('用法: iv quick-unlock <enable|disable>');
    }
    case 'config': {
      const sub = args[0];
      const rest = args.slice(1);
      if (sub === 'list') {
        const rows = CS.listConfig();
        if (rest.includes('--json')) {
          console.log(JSON.stringify(rows, null, 2));
        } else {
          U.printTable(
            rows.map((r) => ({
              key: r.key,
              description: r.description || '',
              value: String(r.value),
              source: r.source,
              effect: r.effect || (r.restartRequired ? '下次启动进程时' : '立即'),
            })),
            [
              { key: 'key', label: '键' },
              { key: 'description', label: '字段说明' },
              { key: 'value', label: '有效值' },
              { key: 'source', label: '来源' },
              { key: 'effect', label: '生效方式' },
            ]
          );
          for (const r of rows.filter((x) => x.note)) console.log('  * ' + r.key + ': ' + r.note);
        }
        break;
      }
      if (sub === 'set') {
        const key = rest[0];
        const rawValue = rest[1];
        const yes = rest.includes('--yes');
        if (!key || rawValue === undefined) return fail('用法: iv config set <key> <value> [--yes]');
        if (key === 'vaultPath' && !yes) {
          const answer = await U.nextLine(`将 vaultPath 改为 ${rawValue}，确认? (y/N): `);
          if (answer.trim().toLowerCase() !== 'y') {
            console.log('已取消');
            break;
          }
        }
        let r;
        try { r = CS.setConfig(key, rawValue); } catch (e) { return fail(e.message); }
        // vaultPath 的值是本机路径，不落日志；用不可逆短哈希保留「改没改」的可比性，
        // 其余键的值（枚举/整数/布尔）保留，便于事后追溯
        const redact = (v) => (r.key === 'vaultPath' ? maskId(v) : v);
        log.audit('配置变更', { key: r.key, from: redact(r.oldValue), to: redact(r.newValue), file: r.file });
        console.log(`${r.key}: ${r.oldValue} -> ${r.newValue}`);
        if (r.backupPath) console.log('备份: ' + r.backupPath);
        if (r.envOverride) console.log(`注意: 环境变量 ${r.envOverride} 覆盖此值，新进程仍以环境变量为准`);
        if (r.warning) console.log('注意: ' + r.warning);
        const aclFail = (r.acl || []).filter((a) => !a.ok && !a.skipped);
        const aclSkipped = (r.acl || []).filter((a) => a.skipped);
        if (aclFail.length) {
          for (const a of aclFail) console.log('ACL 失败: ' + a.file + ' -> ' + a.error);
          // ACL 未收紧 = 配置仍可能被其他本机账号读取，不能当成功
          process.exitCode = 1;
        } else if (aclSkipped.length) {
          console.log('ACL: ' + aclSkipped[0].error);
        } else if ((r.acl || []).length) {
          console.log('ACL: 已收紧到当前用户（' + r.acl.length + ' 个文件）');
        }
        if (r.effect) console.log('生效方式: ' + r.effect);
        break;
      }
      return fail('用法: iv config <list [--json] | set <key> <value> [--yes]>');
    }
    case 'list': {
      const { entries } = await requireUnlock({ quick: true });
      const now = Date.now();
      U.printTable(
        entries.map((e) => ({
          id: e.id,
          title: e.title,
          username: e.username || '',
          expiry: typeof e.expiresAt === 'number'
            ? (e.expiresAt <= now ? '已过期' : Math.ceil((e.expiresAt - now) / 86400000) + ' 天')
            : '—',
          url: e.url || '',
          note: (e.note || '').slice(0, 12),
        })),
        [
          { key: 'id', label: 'ID' },
          { key: 'title', label: '标题' },
          { key: 'username', label: '用户名' },
          { key: 'expiry', label: '过期' },
          { key: 'url', label: '网址' },
          { key: 'note', label: '备注' },
        ]
      );
      break;
    }
    case 'import': {
      // 批量导入：读 CSV（Excel 可另存为 CSV）一次性新增多条
      const { pw, entries, secret, rev } = await requireUnlock();
      const file = args[0] || (await ask('导入文件路径: '));
      const fsImp = await import('node:fs');
      if (!fsImp.existsSync(file)) return fail('文件不存在:', file);
      const text = fsImp.readFileSync(file, 'utf8');
      // 加密备份识别（`iv export --json` 产物）：走整库替换恢复，而非 CSV 合并
      let backup = null;
      try { backup = JSON.parse(text); } catch { /* 非 JSON → 按 CSV 处理 */ }
      if (backup && backup.format === 'pv-export') {
        return await restoreBackup(pw, entries, backup, secret, rev);
      }
      const rows = parseCsv(text);
      if (rows.length < 2) return fail('CSV 至少需表头 + 1 行数据');
      const header = rows[0].map((h) => String(h).trim());
      // 列名自适应（中文/英文表头均可）
      const col = (names) => header.findIndex((h) => names.includes(h.toLowerCase()));
      const iTitle = col(['title', '标题', '名称', '站点']);
      const iUser = col(['username', '用户名', '账号', '用户']);
      const iPass = col(['password', '密码', '口令']);
      const iUrl = col(['url', '网址', '网站', '链接']);
      const iNote = col(['note', '备注', '注释', '说明']);
      if (iTitle < 0 || iPass < 0) return fail('CSV 需含 title/标题 与 password/密码 两列');
      let added = 0;
      let skipped = 0;
      // 去重键与 engine.add 一致：归一化 domain + username（domain 为空时退回 title，
      // 避免所有「只填标题不填网址」的条目互相判重）。
      const dupKey = (domain, username, title) => (domain || 'title:' + (title || '')) + '\u0000' + (username || '');
      const seenKeys = new Set(entries.map((e) => dupKey(domainFromUrl(e.url), e.username, e.title)));
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i];
        if (!r || r.every((c) => !c || !String(c).trim())) continue; // 跳过空行
        const title = (r[iTitle] || '').trim();
        // 密码是凭据本体：不做 trim（首尾空格可能是密码的合法组成部分）
        const password = r[iPass] == null ? '' : String(r[iPass]);
        if (!title || !password) continue;
        const username = iUser >= 0 ? (r[iUser] || '').trim() : '';
        const url = iUrl >= 0 ? (r[iUrl] || '').trim() : '';
        const key = dupKey(domainFromUrl(url), username, title);
        if (seenKeys.has(key)) { skipped++; continue; }
        seenKeys.add(key);
        entries.push({
          id: V.newId(),
          title,
          username,
          password,
          url,
          note: iNote >= 0 ? (r[iNote] || '').trim() : '',
          created: Date.now(),
        });
        added++;
      }
      if (!added) {
        return fail(skipped ? '没有可导入的新行（' + skipped + ' 条均为重复条目）' : '没有可导入的有效行');
      }
      await V.saveEntries(pw, entries, secret, rev);
      audit('vault.op', { action: 'import', count: added });
      console.log('已批量导入 ' + added + ' 条' + (skipped ? '（跳过 ' + skipped + ' 条重复）' : ''));
      log.info('批量导入完成', { added, skipped, source: file });
      break;
    }
    case 'add': {
      let expiresDays = null;
      let expireOverride = false;
      let windowTitleFlag;
      let hotkeyFlag;
      let noHotkey = false;
      const rest = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--expires-days') {
          const raw = args[i + 1];
          if (raw === undefined || !/^\d+$/.test(raw)) return fail('--expires-days 需为非负整数');
          expiresDays = Number(raw);
          expireOverride = true;
          i++;
        } else if (args[i] === '--no-expiry') {
          expiresDays = null;
          expireOverride = true;
        } else if (args[i] === '--window-title') {
          const v = args[++i];
          if (v === undefined) return fail('--window-title 需要一个值');
          windowTitleFlag = v;
        } else if (args[i] === '--hotkey') {
          const v = args[++i];
          if (!v) return fail('--hotkey 需要一个热键组合');
          hotkeyFlag = v;
        } else if (args[i] === '--no-hotkey') {
          noHotkey = true;
        } else {
          rest.push(args[i]);
        }
      }
      const { pw, entries, secret, rev } = await requireUnlock();
      if (!expireOverride) {
        try {
          const def = CS.getAppSettings().values.defaultExpiryDays;
          if (typeof def === 'number' && def > 0) expiresDays = def;
        } catch { /* 配置不可读时按永不过期 */ }
      }
      const title = rest[0] || (await ask('标题: '));
      const username = await ask('用户名(可空): ');
      // 空密码会静默生成随机密码：提示语与结果都要说清，避免用户以为存了空密码
      const typedPassword = await U.promptPassword('密码(可空；直接回车将生成 20 位随机密码): ');
      const passwordGenerated = !typedPassword;
      const entry = {
        id: V.newId(),
        title,
        username,
        password: typedPassword || U.genPassword(),
        url: await ask('网址(可空): '),
        note: await ask('备注(可空): '),
        created: Date.now(),
      };
      const wantsHotkey = !noHotkey;
      let windowTitle = windowTitleFlag;
      if (wantsHotkey && windowTitle === undefined) {
        const ans = await ask(`窗口标题包含(默认: ${title}, 空=不生成热键；建议填稳定子串如 Notepad，iv windows 可查): `);
        windowTitle = ans.trim();
      }
      if (windowTitle) entry.windowTitle = windowTitle;
      if (typeof expiresDays === 'number' && expiresDays >= 0) {
        entry.expiresAt = Date.now() + expiresDays * 86400000;
      }
      entries.push(entry);
      await V.saveEntries(pw, entries, secret, rev);
      audit('vault.op', { action: 'add', entryId: entry.id, domainHash: maskId(domainFromUrl(entry.url)) });
      console.log('已添加:', entry.id, entry.title);
      if (passwordGenerated) console.log('密码为空，已生成 20 位随机密码（用 iv get 查看）');
      if (entry.expiresAt) console.log('过期:', new Date(entry.expiresAt).toLocaleDateString());

      let hotkeyMsg = '';
      if (wantsHotkey && entry.windowTitle) {
        let combo = null;
        if (hotkeyFlag) {
          try { combo = HM.normalizeCombo(hotkeyFlag); } catch (e) { hotkeyMsg = '热键组合非法: ' + e.message; }
        } else {
          combo = HM.assignDefaultCombo(title, occupiedHotkeyCombos());
          if (!combo) hotkeyMsg = '无可用默认热键组合，已跳过；可用 iv hotkeys set 手动绑定';
        }
        if (combo) {
          const legacy = legacyHotkeyRows().find((l) => l.combo === combo);
          if (legacy) {
            hotkeyMsg = '热键组合被静态热键占用: ' + combo + '；可用 iv hotkeys set 手动绑定';
          } else {
            try {
              HM.upsert(entry.id, combo);
              warnAhkRestart(restartAhkMaybe());
              hotkeyMsg = '热键: ' + HM.comboHuman(combo);
            } catch (e) {
              hotkeyMsg = '热键映射写入失败: ' + e.message + '；可用 iv hotkeys set 补救';
            }
          }
        }
      } else if (wantsHotkey && !entry.windowTitle) {
        hotkeyMsg = '未设置 windowTitle，未生成热键；可用 iv edit 后 iv hotkeys set';
      }
      if (hotkeyMsg) console.log(hotkeyMsg);
      log.info('新增条目', { id: maskId(entry.id), titleHash: maskId(entry.title) });
      break;
    }
    case 'get': {
      const { entries } = await requireUnlock({ quick: true });
      const key = args[0];
      const e = V.findEntry(entries, key);
      if (!e) return fail('未找到:', key);
      console.log('标题:', e.title);
      console.log('用户名:', e.username || '(空)');
      console.log('密码:', e.password || '(空)');
      console.log('网址:', e.url || '(空)');
      console.log('备注:', e.note || '(空)');
      if (e.autotype) console.log('自动键入序列:', e.autotype);
      if (e.windowTitle) console.log('窗口标题包含:', e.windowTitle);
      if (typeof e.expiresAt === 'number') {
        const days = Math.ceil((e.expiresAt - Date.now()) / 86400000);
        console.log('过期:', new Date(e.expiresAt).toLocaleDateString() + (days <= 0 ? `（已过期 ${-days} 天）` : `（${days} 天后）`));
      } else {
        console.log('过期: 永不过期');
      }
      // 密码历史（改密路径追加，旧→新）。明文展示属预期行为：能解锁库的用户本就持有全部密码。
      const hist = Array.isArray(e.history) ? e.history : [];
      if (args.includes('--history')) {
        if (!hist.length) {
          console.log('密码历史: (无)');
        } else {
          console.log('密码历史（' + hist.length + ' 条，旧→新）:');
          hist.forEach((h, i) =>
            console.log(`  ${i + 1}. ${h.password}  (变更于 ${new Date(h.changedAt).toLocaleString()})`)
          );
        }
      } else if (hist.length) {
        console.log(`（有 ${hist.length} 条密码历史，加 --history 查看）`);
      }
      break;
    }
    case 'copy': {
      const { entries } = await requireUnlock({ quick: true });
      const key = args[0];
      const e = V.findEntry(entries, key);
      if (!e || !e.password) return fail('未找到或无可复制密码:', key);
      const clearDone = U.copyToClipboard(e.password);
      console.log('密码已复制到剪贴板（' + CLIPBOARD_CLEAR_MS / 1000 + '秒后自动清空）:', e.title);
      // 必须等清空定时器执行完再退出：否则 process.exit 直接杀掉定时器，
      // 密码无限期留在剪贴板，「自动清空」从未生效（修复）
      await clearDone;
      console.log('剪贴板已清空。');
      break;
    }
    case 'edit': {
      const { pw, entries, secret, rev } = await requireUnlock();
      const key = args[0];
      const e = V.findEntry(entries, key);
      if (!e) return fail('未找到:', key);
      const nv = await ask(`标题(${e.title}): `);
      const nu = await ask(`用户名(${e.username || ''}): `);
      const np = await U.promptPassword(`密码(回车不变): `);
      const nurl = await ask(`网址(${e.url || ''}): `);
      const nn = await ask(`备注(${e.note || ''}): `);
      const nAuto = await ask(`自动键入序列(${e.autotype || '如 {USER}{TAB}{PASSWORD}{ENTER}'}): `);
      const nWin = await ask(`窗口标题包含(${e.windowTitle || '可空，键入前校验前台窗口'}；建议填稳定子串，别填整串标题): `);
      const curExpiry = typeof e.expiresAt === 'number'
        ? `${new Date(e.expiresAt).toLocaleDateString()}${e.expiresAt <= Date.now() ? '（已过期）' : `（${Math.ceil((e.expiresAt - Date.now()) / 86400000)} 天后）`}`
        : '永不过期';
      const nExp = await ask(`过期(现有: ${curExpiry}; 回车不变, - 清除, 数字=N天后): `);
      const oldPw = e.password;
      e.title = nv || e.title;
      // 可选文本字段：输入 - 清除为空，回车保留原值（与 autotype/windowTitle/过期 同口径）
      e.username = nu === '-' ? '' : (nu || e.username);
      e.password = np || e.password;
      e.url = nurl === '-' ? '' : (nurl || e.url);
      e.note = nn === '-' ? '' : (nn || e.note);
      // 可选 AutoType 字段：输入 - 清除，回车保留原值
      e.autotype = nAuto === '-' ? undefined : (nAuto || e.autotype);
      e.windowTitle = nWin === '-' ? undefined : (nWin || e.windowTitle);
      if (nExp === '-') {
        delete e.expiresAt;
      } else if (nExp.trim()) {
        if (!/^\d+$/.test(nExp.trim())) {
          console.error('过期输入非法，保留原值');
        } else {
          e.expiresAt = Date.now() + Number(nExp.trim()) * 86400000;
        }
      }
      // 改密留史：密码变化时把旧密码压入历史（供回滚），再落盘
      if (np && np !== oldPw) V.pushPasswordHistory(e, oldPw);
      e.updated = Date.now();
      await V.saveEntries(pw, entries, secret, rev);
      audit('vault.op', { action: 'edit', entryId: e.id });
      if (!e.windowTitle) {
        try {
          const removed = HM.removeByEntry(e.id);
          if (removed.length) {
            warnAhkRestart(restartAhkMaybe());
            console.log('已移除热键映射（windowTitle 已清除）');
          }
        } catch (err) {
          console.error('警告: 热键映射清理失败: ' + err.message + '；可用 iv hotkeys prune 补救');
        }
      }
      console.log('已更新:', e.id);
      log.info('编辑条目', { id: maskId(e.id), titleHash: maskId(e.title) });
      break;
    }
    case 'del': {
      // 删除条目（需确认）
      const { pw, entries, secret, rev } = await requireUnlock();
      const key = args[0];
      const e = V.findEntry(entries, key);
      if (!e) return fail('未找到:', key);
      const confirm = await ask(`确认删除 "${e.title}"? (y/N): `);
      if (confirm.toLowerCase() !== 'y') return console.log('已取消');
      const next = entries.filter((x) => x.id !== e.id);
      await V.saveEntries(pw, next, secret, rev);
      audit('vault.op', { action: 'del', entryId: e.id });
      try {
        const removed = HM.removeByEntry(e.id);
        if (removed.length) warnAhkRestart(restartAhkMaybe());
      } catch (err) {
        console.error('警告: 热键映射清理失败: ' + err.message + '；可用 iv hotkeys prune 补救');
      }
      console.log('已删除:', e.title);
      log.info('删除条目', { id: maskId(e.id), titleHash: maskId(e.title) });
      break;
    }
    case 'gen': {
      const lenArg = args.find((a) => /^\d+$/.test(a));
      const len = lenArg ? parseInt(lenArg, 10) : 20;
      if (!Number.isFinite(len) || len < 1 || len > 256) {
        return fail('长度需为 1-256 的整数');
      }
      const noSym = args.includes('--no-symbols');
      console.log(U.genPassword(len, !noSym));
      break;
    }
    case 'type': {
      // 把凭据键入当前前台窗口。序列取值优先级：--seq 一次性参数 > 条目 autotype > 默认 {PASSWORD}。
      // 可用 token：{USER} {PASSWORD} {TOTP} {TAB} {ENTER}；其余文本原样键入。
      // 条目配 windowTitle 时，键入前先校验前台窗口标题包含该子串（不匹配拒绝键入，
      // 防焦点漂移把密码打进别的窗口）；--target-hwnd 时解锁后先激活该窗口。
      const hwndIdx = args.indexOf('--target-hwnd');
      let targetHwnd = 0;
      if (hwndIdx >= 0) {
        const raw = args[hwndIdx + 1];
        if (!raw || !/^(0x[0-9a-f]+|\d+)$/i.test(raw)) return fail('--target-hwnd 需要有效的窗口句柄');
        targetHwnd = Number(raw);
        if (!Number.isSafeInteger(targetHwnd) || targetHwnd <= 0) {
          return fail('--target-hwnd 需要有效的窗口句柄');
        }
      }
      const backendIdx = args.indexOf('--backend');
      let backend = 'keys';
      if (backendIdx >= 0) {
        backend = String(args[backendIdx + 1] || '');
        if (backend !== 'keys' && backend !== 'paste') return fail('--backend 只支持 keys（默认）或 paste');
      }
      const { entries } = await requireUnlock({ quick: true });
      const key = args[0];
      const e = V.findEntry(entries, key);
      if (!e) return fail('未找到:', key);
      const dryRun = args.includes('--dry-run');
      const seqIdx = args.indexOf('--seq');
      if (seqIdx >= 0 && !args[seqIdx + 1]) return fail('--seq 需要一个序列值，如 "{USER}{TAB}{PASSWORD}{ENTER}"');
      const seq = seqIdx >= 0 ? args[seqIdx + 1] : (e.autotype || '{PASSWORD}');
      if (!e.password && /\{PASSWORD\}/i.test(seq)) return fail('条目无密码可键入:', key);
      const values = { USER: e.username || '', PASSWORD: e.password || '' };
      if (/\{TOTP\}/i.test(seq)) {
        if (!e.totpSecret) return fail('条目未配置 TOTP secret，无法使用 {TOTP}');
        values.TOTP = generateTOTP(e.totpSecret);
      }
      const built = buildAutotype(seq, values);
      if (!built.ok) return fail('序列构建失败:', built.reason);
      const requireTitle = e.windowTitle || '';
      const res = U.typeIntoActiveWindow(built.send, { dryRun, requireTitle, targetHwnd, parts: built.parts, backend });
      if (dryRun) {
        console.log('[dry-run] 序列:', seq);
        console.log('[dry-run] 将键入(掩码):', res.masked, '(实际未发送)');
        if (requireTitle) console.log('[dry-run] 将校验窗口标题包含:', requireTitle);
        else if (process.platform === 'win32') console.log('[dry-run] 提示: 条目未配置 windowTitle，正式键入不做窗口校验（可用 edit 设置）');
        if (process.platform === 'win32') {
          if (targetHwnd) {
            // 要校验的是目标句柄的标题；当前前台通常是你敲命令的终端，只作对照
            const tt = U.getWindowTitle(targetHwnd);
            if (tt === null) {
              console.log('[dry-run] 目标窗口:', '(' + targetHwnd + ')', '⚠ 句柄不存在或已关闭');
            } else {
              const hit = !requireTitle || tt.toLowerCase().includes(requireTitle.toLowerCase());
              const mark = requireTitle ? (hit ? '✓ 匹配校验目标' : '⚠ 与校验目标不匹配') : '（未配置 windowTitle）';
              console.log('[dry-run] 目标窗口:', '(' + targetHwnd + ')', tt, mark);
            }
            const cur = U.getForegroundWindowTitle();
            console.log('[dry-run] 当前前台:', cur || '(未知)', '（运行命令的窗口，不是键入目标）');
          } else {
            const cur = U.getForegroundWindowTitle();
            if (cur) {
              const hit = !requireTitle || cur.toLowerCase().includes(requireTitle.toLowerCase());
              console.log('[dry-run] 当前前台（即键入目标）:', cur, requireTitle && !hit ? ' ⚠ 与校验目标不匹配' : '');
            }
          }
        }
        break;
      }
      if (!res.ok) return fail('键入失败:', res.reason);
      console.log('已键入到前台窗口:', e.title, requireTitle ? `(已校验窗口标题含 "${requireTitle}")` : '');
      log.info('键入前台窗口', { id: maskId(e.id), checked: !!requireTitle });
      break;
    }
    case 'windows': {
      // 列出可见且有标题的顶层窗口（含同进程兄弟窗口），用于查 windowTitle 该填什么子串。
      // 不需要解锁：窗口标题本就可被同用户进程读到；非 Windows 明确失败，不返回空列表。
      const asJson = args.includes('--json');
      const filter = args.filter((a) => !a.startsWith('--')).join(' ').trim().toLowerCase();
      const r = U.listWindows();
      if (!r.ok) return fail(r.reason);
      let rows = r.windows;
      if (filter) {
        rows = rows.filter((w) => w.proc.toLowerCase().includes(filter) || w.title.toLowerCase().includes(filter));
      }
      rows = rows.slice().sort((a, b) => a.proc.localeCompare(b.proc) || a.hwnd - b.hwnd);
      if (asJson) {
        console.log(JSON.stringify(rows, null, 2));
        break;
      }
      U.printTable(rows.map((w) => ({ hwnd: String(w.hwnd), pid: String(w.pid), proc: w.proc, title: w.title })), [
        { key: 'hwnd', label: 'HWND' },
        { key: 'pid', label: 'PID' },
        { key: 'proc', label: '进程' },
        { key: 'title', label: '标题' },
      ]);
      break;
    }
    case 'audit': {
      // 密码健康审计：弱口令/重复/过期（纯本地，与 engine.audit 同口径）。
      // --breach 额外做泄露库检查（显式 opt-in 联网，k-匿名），命中标记持久化到条目，
      // 供 popup 概览与条目告警展示（扩展链路永不触网）。
      const doBreach = args.includes('--breach');
      const asJson = args.includes('--json');
      const { pw, entries, secret, rev } = await requireUnlock({ quick: !doBreach });
      const rep = auditEntries(entries);
      let leakCounts = null; // password -> 命中次数
      if (doBreach) {
        console.log('泄露检查：把每个密码 SHA-1 的前 5 位发送到 api.pwnedpasswords.com');
        console.log('（k-匿名查询：密码本体与完整哈希都不出本机）');
        const distinct = [...new Set(entries.map((e) => String(e.password || '')).filter(Boolean))];
        leakCounts = new Map();
        const failedPw = new Set();
        let failed = 0;
        for (const p of distinct) {
          try {
            leakCounts.set(p, await checkBreachCount(p));
          } catch (err) {
            failed++;
            failedPw.add(p);
            console.error('  查询失败（该密码未计入）:', err.message);
          }
          if (distinct.length > 1) await new Promise((r) => setTimeout(r, 200)); // 轻微限速
        }
        // 持久化命中标记：命中记时间戳；未命中清除旧标记（密码已改后旧标记自动失效）。
        // 查询失败的密码跳过（历史标记不动）——不能把网络故障当成「未命中」。
        const dirty = applyBreachMarks(entries, leakCounts, failedPw, Date.now());
        if (dirty) {
          await V.saveEntries(pw, entries, secret, rev);
          audit('vault.op', { action: 'breach-marks', count: entries.length });
        }
        if (failed) console.log(`（${failed} 个密码查询失败，未计入也未改动其标记）`);
      }
      const leaked = leakCounts ? entries.filter((e) => e.breachedAt) : null;
      if (asJson) {
        console.log(JSON.stringify({ ...rep, leaked: leaked ? leaked.map((e) => ({ id: e.id, title: e.title, username: e.username })) : null }, null, 2));
        break;
      }
      console.log(`\n密码健康审计（共 ${rep.total} 条）`);
      console.log(`  弱口令   ${rep.weak.length} 条`);
      console.log(`  重复密码 ${rep.duplicated.length} 组`);
      console.log(`  已过期   ${rep.expired.length} 条`);
      if (leaked) console.log(`  已泄露   ${leaked.length} 条`);
      const idMap = new Map(entries.map((e) => [e.id, e]));
      const REASON_LABEL = {
        'too-short': '长度<12',
        'low-variety': '字符种类不足',
        'contains-username': '包含用户名',
        'common-password': '常见弱密码',
      };
      if (rep.weak.length) {
        console.log('\n[弱口令]');
        for (const w of rep.weak) {
          console.log(`  - ${w.title} (${w.username || '无用户名'}) — ${w.reasons.map((r) => REASON_LABEL[r] || r).join(', ')}`);
        }
      }
      if (rep.duplicated.length) {
        console.log('\n[重复密码]');
        for (const g of rep.duplicated) {
          const names = g.ids.map((id) => (idMap.get(id) && idMap.get(id).title) || id).join(' / ');
          console.log(`  - ${g.count} 条共用同一密码: ${names}`);
        }
      }
      if (rep.expired.length) {
        console.log('\n[已过期]');
        for (const x of rep.expired) console.log(`  - ${x.title} (${x.username || '无用户名'})`);
      }
      if (leaked && leaked.length) {
        console.log('\n[已泄露] —— 强烈建议立即修改以下站点密码');
        for (const e of leaked) console.log(`  - ${e.title} (${e.username || '无用户名'})`);
      }
      if (!rep.weak.length && !rep.duplicated.length && !rep.expired.length && !(leaked && leaked.length)) {
        console.log('\n未发现问题。');
      }
      log.info('健康审计', { total: rep.total, weak: rep.weak.length, dup: rep.duplicated.length, expired: rep.expired.length, breach: doBreach });
      break;
    }
    case 'export': {
      // 导出：默认 CSV（明文，高摩擦确认，借 GPM 的导出设计）；--json 产出加密备份
      //（可经 `iv import <file>` 识别并整库恢复）。
      const { entries } = await requireUnlock({ quick: true });
      const force = args.includes('--force');
      const file = args.find((a) => !a.startsWith('--')) || (await ask('导出文件路径: '));
      if (fs.existsSync(file) && !force) {
        return fail('目标文件已存在，拒绝覆盖（确认覆盖请加 --force）:', file);
      }
      if (args.includes('--json')) {
        const pass1 = await U.promptPassword('备份口令(可与主密码不同): ');
        const pass2 = await U.promptPassword('确认备份口令: ');
        if (!pass1 || pass1 !== pass2) return fail('两次输入不一致或为空');
        const bp = assessBackupPassword(pass1);
        if (!bp.ok) {
          return fail('备份口令强度不足（至少 12 位，且不得是常见弱密码或重复字符）:', describePolicyReasons(bp.reasons));
        }
        const salt = randomBytes(KDF.saltlen);
        const nonce = randomBytes(AEAD.nonceLen);
        const payload = { magic: 'PV-EXPORT-1', exportedAt: Date.now(), entries };
        const ct = await C.encryptJSON(payload, pass1, salt, nonce);
        const out = {
          v: 1,
          format: 'pv-export',
          kdf: { salt: salt.toString('base64'), N: KDF.N, r: KDF.r, p: KDF.p },
          nonce: nonce.toString('base64'),
          data: ct.toString('base64'),
        };
        writeFileAtomicSync(file, JSON.stringify(out, null, 2), 'utf8');
        console.log('已导出加密备份到:', file, `（${entries.length} 条）`);
        console.log('恢复方法: iv import <该文件>');
        log.info('加密导出', { count: entries.length });
      } else {
        console.log(`警告：CSV 导出为【明文】文件，任何能读到它的程序/人都能拿到全部 ${entries.length} 条密码。`);
        console.log('导出后请立即妥善保管，用完即删。');
        // CSV 是通用的五列互通格式，不含本项目的扩展字段；明确提示，避免被当成完整备份
        console.log('注意：CSV 仅含 title/username/password/url/note 五列，不含 TOTP、过期时间、密码历史、自动键入序列与窗口标题；完整备份请用: iv export <文件> --json');
        const okGo = (await ask('确认明文导出? 输入 yes 继续: ')).trim().toLowerCase();
        if (okGo !== 'yes') return console.log('已取消');
        const rows = [['title', 'username', 'password', 'url', 'note']];
        for (const e of entries) rows.push([e.title, e.username || '', e.password || '', e.url || '', e.note || '']);
        // UTF-8 BOM：中文 Windows 的 Excel 双击打开不乱码
        writeFileAtomicSync(file, '\ufeff' + toCsv(rows), 'utf8');
        console.log('已导出 ' + entries.length + ' 条到:', file);
        log.info('明文导出 CSV', { count: entries.length });
      }
      break;
    }
    case 'host': {
      // Native Messaging 主机管理（替代原 HTTP 服务 / WinSW）
      const sub = args[0];
      if (!sub) {
        fail('用法: iv host <install|uninstall>');
        break;
      }
      const HOST = await import('./host.js');
      if (sub === 'install') {
        // 支持可选 --ext-id <id> 指定扩展来源；缺省则从配置/环境变量读取
        const extIdx = args.indexOf('--ext-id');
        const extId = extIdx >= 0 ? args[extIdx + 1] : undefined;
        const r = HOST.install(extId);
        console.log(r.message);
        if (!r.ok) process.exitCode = 1;
        log.info('Native Messaging 主机安装', { ok: r.ok, extId: extId ? '(cli)' : '(config)' });
      } else if (sub === 'uninstall') {
        const r = HOST.uninstall();
        console.log(r.message);
        if (!r.ok) process.exitCode = 1;
        log.info('Native Messaging 主机卸载', { ok: r.ok });
      } else {
        fail('未知 host 子命令: ' + sub + ' (install/uninstall)');
      }
      break;
    }
    case 'hotkeys': {
      const sub = args[0];
      const rest = args.slice(1);

      if (sub === 'set') {
        const key = rest[0];
        const comboInput = rest[1];
        if (!key || !comboInput) return fail('用法: iv hotkeys set <entry> <combo>');
        const { entries } = await requireUnlock({ quick: true });
        const e = V.findEntry(entries, key);
        if (!e) return fail('未找到:', key);
        if (!e.windowTitle) return fail('条目未配置 windowTitle；请先 iv edit ' + key + ' 设置窗口标题');
        let combo;
        try { combo = HM.normalizeCombo(comboInput); } catch (err) { return fail(err.message); }
        const map = HM.readMap();
        if (map.some((r) => r.combo === combo && r.entryId !== e.id)) {
          return fail('热键组合已被其他条目占用: ' + combo);
        }
        const legacy = legacyHotkeyRows().find((l) => l.combo === combo);
        if (legacy) {
          const le = V.findEntry(entries, legacy.keyword);
          if (!le || le.id !== e.id) return fail('热键组合被静态热键占用: ' + combo);
        }
        try { HM.upsert(e.id, combo); } catch (err) { return fail(err.message); }
        warnAhkRestart(restartAhkMaybe());
        console.log('已绑定: ' + e.title + ' -> ' + HM.comboHuman(combo));
        log.info('绑定热键', { id: maskId(e.id), combo });
        break;
      }

      if (sub === 'remove') {
        const comboIdx = rest.indexOf('--combo');
        let removed = [];
        if (comboIdx >= 0) {
          const c = rest[comboIdx + 1];
          if (!c) return fail('--combo 需要一个热键组合');
          try { removed = HM.removeByCombo(c); } catch (err) { return fail(err.message); }
        } else {
          const key = rest[0];
          if (!key) return fail('用法: iv hotkeys remove <entry> | --combo <combo>');
          const { entries } = await requireUnlock({ quick: true });
          const e = V.findEntry(entries, key);
          if (!e) return fail('未找到:', key);
          removed = HM.removeByEntry(e.id);
        }
        if (removed.length) warnAhkRestart(restartAhkMaybe());
        console.log(removed.length ? '已删除热键映射 ' + removed.length + ' 条' : '无匹配热键映射');
        break;
      }

      if (sub === 'prune') {
        const { entries } = await requireUnlock({ quick: true });
        const removed = HM.prune(new Set(entries.map((e) => e.id)));
        if (removed.length) warnAhkRestart(restartAhkMaybe());
        console.log('已清理失效热键映射 ' + removed.length + ' 条');
        break;
      }

      if (sub === 'autostart') {
        const action = rest[0];
        const json = rest.includes('--json');
        if (action === 'status') {
          const st = AC.autostartStatus();
          if (!st.ok) return fail(st.reason);
          if (json) console.log(JSON.stringify({ enabled: st.enabled, command: st.command }, null, 2));
          else console.log('自启动: ' + (st.enabled ? '已启用' : '未启用') + (st.command ? '\n命令: ' + st.command : ''));
          break;
        }
        if (action === 'enable') {
          const r = AC.enableAutostart({ exePath: AHK_EXE_PATH, scriptPath: AHK_SCRIPT_PATH });
          if (!r.ok) return fail(r.reason);
          console.log('已启用 AutoHotkey 登录自启动' + (r.started ? '，并已启动当前实例' : ''));
          if (r.reason) console.error('警告: ' + r.reason);
          break;
        }
        if (action === 'disable') {
          const r = AC.disableAutostart();
          if (!r.ok) return fail(r.reason);
          console.log('已禁用 AutoHotkey 登录自启动（当前运行实例不受影响）');
          break;
        }
        return fail('用法: iv hotkeys autostart <enable|disable|status> [--json]');
      }

      const listArgs = sub === 'list' ? rest : args;
      if (listArgs.includes('--file') || listArgs.includes('--all')) {
        let json = false;
        let all = false;
        let file = null;
        for (let i = 0; i < listArgs.length; i++) {
          const a = listArgs[i];
          if (a === '--json') json = true;
          else if (a === '--all') all = true;
          else if (a === '--file') {
            const v = listArgs[++i];
            if (!v || v.startsWith('--')) return fail('--file 需要一个 .ahk 路径');
            file = v;
          } else {
            return fail('未知参数: ' + a + '；用法: iv hotkeys [list] [--file <路径>] [--all] [--json]');
          }
        }
        if (file && all) return fail('--file 与 --all 不能同时使用');

        const runningRes = HK.listRunningAhkScripts();
        const running = runningRes.scripts || [];
        let paths;
        let source;
        if (file) {
          paths = [file];
          source = 'file';
        } else if (all) {
          paths = HK.findAhkFiles();
          source = 'all';
        } else {
          const scripts = [...new Set(running.map((s) => s.script).filter(Boolean))];
          if (scripts.length) {
            paths = scripts;
            source = 'running';
          } else {
            paths = [HK.defaultHotkeyFile()];
            source = 'default';
          }
        }

        const files = paths.map((p) => HK.loadHotkeyFile(p, source));
        const hasError = files.some((f) => f.error);
        if (json) {
          console.log(JSON.stringify({
            running,
            runningError: runningRes.ok ? '' : (runningRes.reason || ''),
            files,
          }, null, 2));
        } else {
          if (!runningRes.ok) {
            console.log('运行中的 AutoHotkey: 查询失败（' + runningRes.reason + '）');
          } else if (!running.length) {
            console.log('运行中的 AutoHotkey: 未发现');
          } else {
            console.log('运行中的 AutoHotkey:');
            for (const s of running) {
              console.log(`  PID ${s.pid}  ${s.name}  ${s.script || '(未识别脚本)'}`);
            }
          }
          if (!paths.length) console.log('\n未发现 .ahk 文件');
          const labels = { running: '运行中脚本', default: '默认脚本', file: '指定脚本', all: '项目脚本' };
          for (const f of files) {
            console.log('');
            console.log(`热键（${labels[f.source] || f.source}）: ${f.path}`);
            if (f.error) {
              console.log('  读取失败: ' + f.error);
              continue;
            }
            if (!f.hotkeys.length) {
              console.log('  （未发现热键）');
              continue;
            }
            U.printTable(
              f.hotkeys.map((h) => ({ line: h.line, hotkey: h.hotkey, human: h.human, action: h.action })),
              [
                { key: 'line', label: '行' },
                { key: 'hotkey', label: 'AHK 写法' },
                { key: 'human', label: '按键' },
                { key: 'action', label: '动作' },
              ]
            );
          }
          if (hasError) console.error('读取热键文件失败: ' + files.filter((f) => f.error).map((f) => f.path).join(', '));
        }
        if (hasError) process.exitCode = 1;
        log.info('查询热键脚本', { files: files.length, running: running.length });
        break;
      }

      const json = listArgs.includes('--json');
      const wantTitles = listArgs.includes('--titles') || listArgs.includes('--verify');
      const verify = listArgs.includes('--verify');
      let entries = null;
      if (wantTitles) entries = (await requireUnlock({ quick: true })).entries;
      const mapRows = HM.readMap();
      const legacy = legacyHotkeyRows().filter((l) => !mapRows.some((r) => r.combo === l.combo));
      const rows = mapRows.map((r) => {
        const e = entries ? V.findEntry(entries, r.entryId) : null;
        const row = { combo: r.combo, human: HM.comboHuman(r.combo), entryId: r.entryId, title: e ? e.title : '', source: 'map' };
        if (verify) row.stale = !e;
        return row;
      });
      for (const l of legacy) {
        rows.push({ combo: l.combo, human: l.human, entryId: '', title: l.keyword, source: 'legacy' });
      }
      if (json) {
        console.log(JSON.stringify({ path: HOTKEY_MAP_PATH, rows }, null, 2));
      } else if (!rows.length) {
        console.log('（空）');
      } else {
        U.printTable(
          rows.map((r) => ({
            combo: r.combo,
            human: r.human,
            entryId: r.entryId,
            title: r.title,
            source: r.source,
            stale: r.stale ? '失效' : '',
          })),
          [
            { key: 'combo', label: 'AHK 写法' },
            { key: 'human', label: '按键' },
            { key: 'entryId', label: '条目 ID' },
            { key: 'title', label: '标题/关键词' },
            { key: 'source', label: '来源' },
            { key: 'stale', label: '状态' },
          ]
        );
      }
      log.info('查询热键映射', { count: rows.length });
      break;
    }
    case 'status': {
      const exists = V.vaultExists();
      const meta = V.readVaultMeta();
      const valid = !!meta;
      const sfEnabled = !!(meta && meta.sf);
      const bound = sfEnabled && SF.isBound();
      let boundOk = false;
      if (bound) {
        try {
          SF.loadBoundSecret();
          boundOk = true;
        } catch {
          /* 绑定文件存在但不可用 */
        }
      }
      const saltB64 = meta && meta.kdf && typeof meta.kdf.salt === 'string' ? meta.kdf.salt : undefined;
      const q = Q.status({ saltB64 });
      const HOST = await import('./host.js');
      const h = HOST.status();

      if (args.includes('--json')) {
        console.log(JSON.stringify({
          vault: { path: VAULT_PATH, exists, valid, version: meta ? meta.v : null },
          secondFactor: { enabled: sfEnabled, bound, boundOk },
          quickUnlock: {
            available: q.available,
            policyEnabled: q.policyEnabled,
            cached: !!q.cached,
            stale: !!q.stale,
            persisted: !!q.persisted,
            reauthDays: q.masterReauthDays,
            reauthRequired: q.masterReauthRequired,
            reauthDueAt: q.masterReauthDueAt,
          },
          host: {
            installed: h.installed,
            chrome: h.chrome,
            edge: h.edge,
            manifestPath: h.manifestPath,
            manifestExists: h.manifestExists,
            allowedOrigins: h.allowedOrigins,
          },
        }, null, 2));
        break;
      }

      const vaultFormat = !valid
        ? (exists ? '损坏/不可读' : '不存在')
        : (meta.v >= 2 ? `v${meta.v}（主密码 + 第二因素）` : `v${meta.v}（仅主密码）`);
      const sfState = !valid ? '未知（保险库不可读）' : (sfEnabled ? '已启用' : '未启用');
      const boundText = !sfEnabled
        ? '—'
        : (!bound
          ? '缺失（请运行 iv 2fa rebind）'
          : (boundOk ? '已绑定（可用）' : '绑定损坏（请运行 iv 2fa rebind --force）'));
      const cacheText = q.cached
        ? '已持久化（Hello PRF 加密，需每次 Hello 解封）'
        : (q.stale ? '已失效（保险库密钥已变化，需主密码解锁一次重建）' : '无');
      const reauthText = q.masterReauthDays === 0
        ? '关闭'
        : (q.masterReauthRequired
          ? `每 ${q.masterReauthDays} 天（已到期，需主密码解锁一次）`
          : (q.masterReauthDueAt > 0 ? `每 ${q.masterReauthDays} 天（下次 ${new Date(q.masterReauthDueAt).toLocaleString()}）` : `每 ${q.masterReauthDays} 天（等待主密码解锁记录）`));
      const origins = h.allowedOrigins || [];
      const sections = [
        ['保险库', [
          ['路径', VAULT_PATH],
          ['存在', String(exists)],
          ['格式', vaultFormat],
        ]],
        ['第二因素', [
          ['状态', sfState],
          ['本机绑定', boundText],
        ]],
        ['Quick Unlock', [
          ['Windows Hello', q.available],
          ['策略', q.policyEnabled ? '已启用' : '未启用'],
          ['缓存', cacheText],
          ['主密码复验', reauthText],
        ]],
        ['主机', [
          ['注册', h.installed ? '是（Chrome/Edge 任一）' : '否'],
          ['Chrome 注册表', h.chrome ? '存在' : '缺失'],
          ['Edge 注册表', h.edge ? '存在' : '缺失'],
          ['manifest', h.manifestPath + (h.manifestExists ? '（存在）' : '（缺失）')],
          ['allowed_origins', origins.length ? origins.join(', ') : '(空 → connectNative 会被拒绝!)'],
        ]],
      ];
      sections.forEach(([title, rows], i) => {
        if (i) console.log('');
        printStatusSection(title, rows);
      });
      log.info('查询状态', { exists, valid, v: meta ? meta.v : null, sf: sfEnabled, bound, host: h.installed });
      break;
    }
    case 'help':
    case undefined: {
      printHelp();
      break;
    }
    default: {
      console.error('未知命令: ' + cmd + '\n');
      printHelp();
      process.exitCode = 1;
    }
  }
}

main()
  .then(() => {
    // 所有 CLI 命令均为一次性进程，执行完正常退出（保留 fail() 设置的错误码）
    process.exit(process.exitCode || 0);
  })
  .catch((e) => {
    log.error('CLI 致命错误', { error: e.message });
    // 必须同时打印：只写日志会让用户只看到退出码 1（并发写冲突即如此）
    console.error('错误:', e.message);
    process.exit(1);
  });
