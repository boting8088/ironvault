// 传输无关的核心引擎：解锁后持有 aesKey，提供 list/getEntry/match/add 等能力
// 不依赖 HTTP / Native Messaging，任何传输层（CLI / NM 主机 / 测试）都可复用。
// 安全约束：解锁后只把 aesKey（及派生出的 rawKey，用于 HMAC domainIndex）存内存，
// 绝不保存主密码明文；日志只记 maskId 短哈希，不记明文域名/URL/标题。
import { createHmac } from 'node:crypto';
import { VAULT_PATH } from './config.js';
import { normalizeDomain, domainFromUrl } from './url.js';
import * as V from './vault.js';
import * as SF from './second-factor.js';
import * as Q from './quick-unlock.js';
import { generateTOTP as totpGenerate, sanitizeTotp } from './totp.js';
import { auditEntries } from './audit.js';
import { maskId, log } from './logger.js';
import { audit as auditEvent, setAudit } from './audit-log.js';

// 去掉密码字段，返回对外安全条目（供 list/unlock 响应）
// 给条目附加「过期相关」派生字段（不影响原始 entry，仅用于展示/提醒）：
// - expiresAt: 绝对到期时间戳（ms）；无该字段视为永不过期。
// - expired: 是否已过期。
// - daysToExpiry: 距到期还有多少天（负数表示已过期天数）。
// - soonExpiring: 是否进入临期窗口（默认 14 天内，含已过期）。
// - breachedAt: 最近一次「泄露检查命中」的时间戳（audit --breach 写入；null = 未命中/未检测）。
const EXPIRY_WARN_DAYS = 14;
function withExpiry(e) {
  // 对外安全条目：不含密码，也不含 TOTP 种子（种子等同第二因素凭据）；
  // 只暴露 hasTotp 标志，种子仅由 getEntry 返回
  const base = { id: e.id, title: e.title, username: e.username, url: e.url, note: e.note, hasTotp: !!e.totpSecret, breachedAt: e.breachedAt || null };
  if (typeof e.expiresAt === 'number') {
    const now = Date.now();
    const diffMs = e.expiresAt - now;
    base.expiresAt = e.expiresAt;
    base.expired = diffMs <= 0;
    base.daysToExpiry = Math.ceil(diffMs / 86400000);
    base.soonExpiring = diffMs <= EXPIRY_WARN_DAYS * 86400000;
  } else {
    base.expiresAt = null;
    base.expired = false;
    base.daysToExpiry = null;
    base.soonExpiring = false;
  }
  return base;
}

export function createEngine({ audit: auditFn, proc } = {}) {
  // 审计注入（grill 决策 B）：宿主/CLI/测试各自传入落点；不传则 no-op
  if (typeof auditFn === 'function') setAudit(auditFn, proc || 'cli');
  const engine = {
    // 内部状态（按契约：locked/salt/aesKey/entries/domainIndex；rawKey 为派生密钥，非主密码）
    locked: true,
    salt: null,
    aesKey: null,
    rawKey: null,
    rev: null,
    entries: [],
    domainIndex: new Map(),
    secondFactor: false,

    unlock,
    lock,
    isLocked,
    list,
    getEntry,
    match,
    query,
    add,
    setExpiry,
    audit,
    generateTOTP,
    quickUnlock,
    enableQuickUnlock,
    disableQuickUnlock,
    quickUnlockStatus,
    setQuickUnlockReauthDays,
  };

  // HMAC(vaultKey 原始字节, 归一化域名) —— domainIndex 的 key（不存明文域名）
  function hmacDomain(domain) {
    return createHmac('sha256', engine.rawKey).update(domain).digest('hex');
  }

  // 用当前 entries 重建 domainIndex：key=HMAC(原始密钥,归一化域名)，value=[{id,title,username}]
  function buildDomainIndex(entries) {
    const idx = new Map();
    for (const e of entries) {
      const domain = domainFromUrl(e.url);
      if (!domain) continue;
      const h = hmacDomain(domain);
      if (!idx.has(h)) idx.set(h, []);
      idx.get(h).push({ id: e.id, title: e.title, username: e.username });
    }
    return idx;
  }

  function applyUnlocked(result) {
    engine.salt = result.salt;
    engine.rawKey = result.rawKey;
    engine.aesKey = result.aesKey;
    engine.rev = result.rev;
    engine.entries = result.entries;
    engine.domainIndex = buildDomainIndex(engine.entries);
    engine.locked = false;
    engine.secondFactor = !!(result.file && result.file.sf);
  }

  async function unlock(password, { allowQuickUnlockSetup = false, quickUnlockHello } = {}) {
    const meta = V.readVaultMeta();
    let secret = null;
    if (meta && meta.sf) {
      try {
        secret = SF.loadBoundSecret();
      } catch (e) {
        const err = new Error(e.message);
        err.code = 'SECOND_FACTOR_REQUIRED';
        log.debug('unlock 失败：本机第二因素绑定不可用', { vault: maskId(VAULT_PATH) });
        auditEvent('vault.unlock', { ok: false, code: 'SECOND_FACTOR_REQUIRED' });
        throw err;
      }
    }
    let result;
    try {
      result = await V.unlockVaultWithKey(password, secret);
    } catch (e) {
      log.debug('unlock 失败', { vault: maskId(VAULT_PATH) });
      auditEvent('vault.unlock', { ok: false, code: e.code || 'BAD_PASSWORD' });
      throw e;
    }
    applyUnlocked(result);
    // 仅在 NM/扩展解锁路径尝试自动恢复 Quick Unlock；CLI/tests 默认不触发 Hello 弹窗。
    if (allowQuickUnlockSetup && engine.secondFactor && Q.policyEnabled()) {
      const saltB64 = engine.salt.toString('base64');
      if (!Q.cacheInfo({ saltB64 }).cached) {
        try {
          Q.enable(engine.rawKey, saltB64, quickUnlockHello ? { hello: quickUnlockHello } : undefined);
          log.debug('Quick Unlock 自动配置成功');
        } catch (e) {
          // 只清理可能写了一半的缓存；用户已启用的策略不因一次自动配置失败而关闭
          Q.clear({ revoke: false });
          log.debug('Quick Unlock 自动配置失败', { reason: e.code || 'ERROR' });
        }
      }
    }
    // 主密码解锁成功即重置 Quick Unlock 的主密码复验计时（无匹配缓存/策略未启用时 no-op）。
    Q.recordMasterUnlock({ saltB64: engine.salt.toString('base64') });
    // 明文域名索引已在 vault 文件顶层（createVault / saveEntriesAtomic 均写入），
    // 锁定态 query 直接读该字段即可，无需在此回写，避免与 saveEntriesAtomic 竞争同一文件。
    log.debug('unlock 成功', { count: engine.entries.length });
    auditEvent('vault.unlock', { ok: true, count: engine.entries.length });
    return { ok: true, entries: engine.entries.map(withExpiry) };
  }

  // Quick Unlock：只允许 v2；Hello 签名解包密封缓存后直接用 rawKey 解密。
  async function quickUnlock({ hello } = {}) {
    if (!engine.locked) return { ok: true, entries: engine.entries.map(withExpiry) };
    const meta = V.readVaultMeta();
    if (!meta) {
      const e = new Error('保险库不存在或文件损坏');
      e.code = 'NOT_FOUND';
      throw e;
    }
    if (!meta.sf) {
      const e = new Error('Quick Unlock 仅支持已启用第二因素的 v2 保险库');
      e.code = 'QUICK_UNLOCK_V1';
      throw e;
    }
    const rawKey = Q.open(meta.kdf.salt, hello ? { hello } : undefined);
    let result;
    try {
      result = await V.unlockVaultWithRawKey(rawKey);
    } catch (e) {
      // 缓存的密钥与保险库不匹配：删缓存即可；用户取消/超时等瞬时失败不动任何状态
      if (e.code === 'BAD_QUICK_UNLOCK_KEY') Q.clear({ revoke: false });
      throw e;
    }
    applyUnlocked(result);
    log.debug('quickUnlock 成功', { count: engine.entries.length });
    auditEvent('vault.unlock', { ok: true, quick: true, count: engine.entries.length });
    return { ok: true, entries: engine.entries.map(withExpiry) };
  }

  async function enableQuickUnlock(opts = {}) {
    if (engine.locked) throw new Error('保险库已锁定，请先 unlock');
    const meta = V.readVaultMeta();
    if (!meta || !meta.sf) {
      const e = new Error('Quick Unlock 仅支持已启用第二因素的 v2 保险库');
      e.code = 'QUICK_UNLOCK_V1';
      throw e;
    }
    return Q.enable(engine.rawKey, engine.salt.toString('base64'), opts);
  }

  function disableQuickUnlock() {
    Q.clear({ revoke: true });
    return { ok: true, ...Q.cacheInfo(), policyEnabled: false };
  }

  function quickUnlockStatus(opts = {}) {
    const meta = V.readVaultMeta();
    const saltB64 = meta && meta.kdf && typeof meta.kdf.salt === 'string' ? meta.kdf.salt : undefined;
    return { ...Q.status({ ...opts, saltB64 }), vaultExists: !!meta, vaultV2: !!(meta && meta.sf) };
  }

  function setQuickUnlockReauthDays(days) {
    Q.setMasterReauthDays(days);
    return quickUnlockStatus();
  }

  function lock() {
    engine.aesKey = null;
    engine.rawKey = null;
    engine.rev = null;
    engine.entries = [];
    engine.domainIndex = new Map();
    engine.locked = true;
    log.debug('lock 完成');
    auditEvent('vault.lock', {});
  }

  function isLocked() {
    return engine.locked;
  }

  function list() {
    if (engine.locked) throw new Error('保险库已锁定，请先 unlock');
    return { entries: engine.entries.map(withExpiry) };
  }

  function getEntry(key) {
    if (engine.locked) throw new Error('保险库已锁定，请先 unlock');
    const e = V.findEntry(engine.entries, key);
    if (!e) return null;
    // 返回完整条目（含密码），仅本方法对持有 aesKey 的调用方可见
    return {
      id: e.id,
      title: e.title,
      username: e.username,
      password: e.password,
      url: e.url,
      note: e.note,
      totpSecret: e.totpSecret || null,
      expiresAt: typeof e.expiresAt === 'number' ? e.expiresAt : null,
      // AutoType（桌面软件键入）：序列模板与前台窗口校验提示（均可选）
      autotype: e.autotype || null,
      windowTitle: e.windowTitle || null,
      // 密码历史（改密路径追加，旧→新），供回滚查询
      history: Array.isArray(e.history) ? e.history : [],
    };
  }

  // 严格点分层级比较：判断 a 是否为 b 的（直接或间接）父域，且每一级都是完整标签。
  // 用字符串 endsWith 会误判：notevil.com 以 .evil.com 结尾却是不同站点。
  // 这里按 '.' 切分后比较末尾段，要求多出的前缀必须是完整标签（a 段数 > b 段数）。
  function isSubdomainOf(a, b) {
    const sa = a.split('.');
    const sb = b.split('.');
    if (sa.length <= sb.length) return false; // a 段数不多于 b，不可能是 b 的子域
    // 取 a 末尾与 b 等长的一段，逐段比较
    const tail = sa.slice(sa.length - sb.length);
    return tail.every((seg, i) => seg === sb[i]);
  }

  function match(domain) {
    if (engine.locked) throw new Error('保险库已锁定，请先 unlock');
    const d = normalizeDomain(domain);
    const matchedIds = new Map(); // id -> true，去重
    // 1) 精确匹配：用 HMAC(domain) 查 domainIndex
    const h = hmacDomain(d);
    const exact = engine.domainIndex.get(h) || [];
    for (const ref of exact) matchedIds.set(ref.id, true);
    // 2) 宽松后缀匹配：仅允许「当前页面是条目域的本身或子域」。
    //    反方向（条目在更深子域、当前页面是父域）不匹配：否则 admin.example.com
    //    的凭据会被 example.com 页面取得。必须用严格点分层级比较，避免 notevil.com
    //    误匹配 evil.com 之类跨站漏洞。
    for (const e of engine.entries) {
      const host = domainFromUrl(e.url);
      if (!host) continue;
      if (host === d || isSubdomainOf(d, host)) {
        matchedIds.set(e.id, true);
      }
    }
    const matches = [];
    for (const id of matchedIds.keys()) {
      const e = engine.entries.find((x) => x.id === id);
      if (e) {
        matches.push({
          id: e.id,
          title: e.title,
          username: e.username,
          password: e.password,
          url: e.url,
          note: e.note,
          totpSecret: e.totpSecret || null,
          expiresAt: typeof e.expiresAt === 'number' ? e.expiresAt : null,
        });
      }
    }
    log.debug('match', { domain: maskId(d), count: matches.length });
    return { matches };
  }

  // 查询某域名是否有保存的凭据：锁定/解锁态均可调用。
  // - 解锁态：返回完整 matches（供自动填充），与 match 等价。
  // - 锁定态：仅读 vault 文件顶层的明文域名索引（不解密），返回 { hasMatch, count }，
  //   不泄露用户名/密码。用于「先查凭证，再提醒用户解锁填充」的 UX。
  function query(domain) {
    const d = normalizeDomain(domain);
    if (engine.locked) {
      const domains = V.readDomains();
      let count = 0;
      for (const sd of domains) {
        // 与 match 一致：精确 / 当前页面是条目域的子域；反向不计数
        if (sd === d || isSubdomainOf(d, sd)) count++;
      }
      log.debug('query(locked)', { domain: maskId(d), count });
      return { locked: true, hasMatch: count > 0, count };
    }
    const r = match(d);
    return { locked: false, hasMatch: r.matches.length > 0, count: r.matches.length, matches: r.matches };
  }

  async function add({ title, username, passwordForEntry, url, note, expiresInDays, totpSecret }) {
    if (engine.locked) throw new Error('保险库已锁定，请先 unlock');
    // 保存失败（含 rev 冲突）时要把内存回滚，否则界面看到的与磁盘不一致
    const rollback = structuredClone(engine.entries);
    const password = passwordForEntry;
    const domain = domainFromUrl(url);
    // 去重键语义（明确约定）：同「归一化 domain + username」视为同一条凭据。
    // 这是产品级决策——同一网站同一账号只保留一条记录，新提交会更新旧记录的
    // 密码（保留原 id 与创建时间），而非新增重复条目。
    // 无 url 的提交不参与去重：否则所有空 url 条目会共享空 domain 互相覆盖。
    const existing = domain
      ? engine.entries.find(
        (e) => domainFromUrl(e.url) === domain && (e.username || '') === (username || '')
      )
      : null;
    let action;
    let entry;
    if (!existing) {
      // 过期时间：传入天数则换算为绝对到期戳；不传视为永不过期。
      const expiresAt = (typeof expiresInDays === 'number' && expiresInDays >= 0)
        ? Date.now() + expiresInDays * 86400000
        : null;
      entry = {
        id: V.newId(),
        title,
        username: username || '',
        password,
        url: url || '',
        note: note || '',
        totpSecret: sanitizeTotp(totpSecret),
        created: Date.now(),
        expiresAt,
      };
      engine.entries.push(entry);
      action = 'added';
    } else if (existing.password === password) {
      // 幂等：同域同账号且密码相同，不写盘
      action = 'skipped';
      entry = existing;
    } else {
      // 同域同账号但密码不同：更新原条目（保留 id 与创建时间）。
      // 改密时把旧密码压入历史（GPM 式密码历史，供回滚），再覆盖。
      // 数据保护：title/url 保留原值（捕获链路传的是页面标题与 sender.origin，
      // 不得覆盖用户自定义的标题/具体路径）；note/totpSecret 仅在显式传入时更新
      // ——扩展「捕获→更新」只传密码，绝不能把用户手填的备注与 TOTP 密钥清空。
      V.pushPasswordHistory(existing, existing.password);
      if (!existing.title && title) existing.title = title;
      if (!existing.url && url) existing.url = url;
      if (note !== undefined) existing.note = note || '';
      if (totpSecret !== undefined) existing.totpSecret = sanitizeTotp(totpSecret);
      existing.username = username || '';
      existing.password = password;
      existing.updated = Date.now();
      // 显式传了过期天数才覆盖；否则保留条目原有 expiresAt（不重置）。
      if (typeof expiresInDays === 'number' && expiresInDays >= 0) {
        existing.expiresAt = Date.now() + expiresInDays * 86400000;
      }
      action = 'updated';
      entry = existing;
    }
    // 仅 added / updated 需要落盘；skipped 不写盘
    if (action !== 'skipped') {
      engine.domainIndex = buildDomainIndex(engine.entries);
      try {
        engine.rev = await V.saveEntriesAtomic(engine.salt, engine.aesKey, engine.entries, engine.rev);
      } catch (e) {
        engine.entries = rollback;
        engine.domainIndex = buildDomainIndex(engine.entries);
        throw e;
      }
    }
    log.debug('add', { action, domain: maskId(domain) });
    auditEvent('vault.op', { action, entryId: entry.id, domainHash: maskId(domain) });
    return {
      ok: true,
      action,
      entry: {
        id: entry.id,
        title: entry.title,
        username: entry.username,
        password: entry.password,
        url: entry.url,
        note: entry.note,
        totpSecret: entry.totpSecret || null,
        expiresAt: typeof entry.expiresAt === 'number' ? entry.expiresAt : null,
      },
    };
  }

  // 为已存在的条目设置/清除过期时间（方案 A：老凭证补配过期）
  // expiresInDays: 数字(>=0) 设绝对到期戳；null/undefined 表示清除(永不过期)
  async function setExpiry({ id, expiresInDays }) {
    if (engine.locked) throw new Error('保险库已锁定，请先 unlock');
    const e = engine.entries.find((x) => x.id === id);
    if (!e) throw new Error('条目不存在：' + id);
    const rollback = structuredClone(engine.entries);
    if (expiresInDays == null) {
      // 清除过期设置，恢复永不过期
      delete e.expiresAt;
    } else if (typeof expiresInDays === 'number' && expiresInDays >= 0) {
      e.expiresAt = Date.now() + expiresInDays * 86400000;
    } else {
      throw new Error('过期天数必须是 >=0 的数字或 null');
    }
    e.updated = Date.now();
    engine.domainIndex = buildDomainIndex(engine.entries);
    try {
      engine.rev = await V.saveEntriesAtomic(engine.salt, engine.aesKey, engine.entries, engine.rev);
    } catch (err) {
      engine.entries = rollback;
      engine.domainIndex = buildDomainIndex(engine.entries);
      throw err;
    }
    auditEvent('vault.op', { action: 'set-expiry', entryId: id });
    return { ok: true, id, expiresAt: typeof e.expiresAt === 'number' ? e.expiresAt : null };
  }

  // 标准 TOTP (RFC 6238)：实现抽至 src/totp.js 纯函数模块（CLI type 序列复用同一口径），
  // engine 方法仅作委托，保持既有 API 不变。
  function generateTOTP(secret, at = Date.now()) {
    return totpGenerate(secret, at);
  }

  // 密码健康检查（纯本地、零网络）：弱密码 / 重复密码 / 过期条目。
  // 判定口径在 src/audit.js（engine 与 CLI audit 共用）；返回结构化报告供 popup/CLI 展示。
  function audit() {
    if (engine.locked) throw new Error('保险库已锁定，请先 unlock');
    return auditEntries(engine.entries, { now: Date.now() });
  }

  return engine;
}
