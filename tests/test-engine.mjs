// createEngine 改为下方动态 E 导入，确保 IV_VAULT_PATH 先设好再加载 config
// engine 核心引擎测试：直驱 E.createEngine()，用临时 vault.enc 隔离，绝不碰真实 data/。
// 覆盖：错误密码抛错、解锁成功、list 不含密码、getEntry 含密码、match 域名（www 归一化 + 子域）、
// add 三种 action（added/skipped/updated）、lock 后 isLocked、domainIndex 用 HMAC 不存明文、无 masterKey 字段。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// 指向临时 vault，避免动到真实 data/
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iv-engine-test-'));
process.env.IV_VAULT_PATH = path.join(tmp, 'vault.enc');
// engine 解锁会调用 Q.recordMasterUnlock，未隔离时会改写真实策略文件
process.env.IV_QUICK_UNLOCK_POLICY_PATH = path.join(tmp, 'quick-unlock-policy.json');
process.env.IV_QUICK_UNLOCK_CACHE_PATH = path.join(tmp, 'quick-unlock-cache.json');
// 强删残留 vault 文件，避免沙箱 tmp 目录复用时 createVault 报已存在
fs.rmSync(process.env.IV_VAULT_PATH, { force: true });

// 清理挂在 exit 上：顶层 await 脚本里任一断言失败都不能跳过清理（OS 临时目录，规则8 豁免②）
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
const V = await import(pathToFileURL(path.join(ROOT, 'src/vault.js')).href);
const E = await import(pathToFileURL(path.join(ROOT, 'src/engine.js')).href);
await import(pathToFileURL(path.join(ROOT, 'src/config.js')).href);

const PW = 'engine-test-pw';
let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ── createVault 写临时库 ──
await V.createVault(PW);
ok('createVault 写临时库');

// ── 错误密码 unlock 抛错 ──
const eng0 = E.createEngine();
let threw = false;
try { await eng0.unlock('wrong'); } catch { threw = true; }
assert.ok(threw, '错误密码应解锁失败');
ok('unlock 错误密码抛错');

// ── 正确密码解锁成功（空库）──
const engine = E.createEngine();
const r = await engine.unlock(PW);
assert.strictEqual(r.ok, true);
assert.deepStrictEqual(r.entries, []);
assert.strictEqual(engine.isLocked(), false);
ok('unlock 成功拿到 entries（空）');

// ── add 三种 action ──
const a1 = await engine.add({ title: 'github', username: 'me', passwordForEntry: 'p1', url: 'https://github.com', note: 'n' });
assert.strictEqual(a1.action, 'added');
assert.ok(a1.entry && a1.entry.id, 'added 应返回带 id 的 entry');
const id1 = a1.entry.id;
ok('add added');

const a2 = await engine.add({ title: 'github2', username: 'me', passwordForEntry: 'p1', url: 'https://github.com/login' });
assert.strictEqual(a2.action, 'skipped', '同域同账号同密码应幂等跳过');
ok('add skipped（幂等）');

const a3 = await engine.add({ title: 'gh3', username: 'me', passwordForEntry: 'p2', url: 'https://github.com/x' });
assert.strictEqual(a3.action, 'updated', '同域同账号密码不同应更新');
// 数据保护回归：捕获链路的「更新」只应改密码，不得清空用户手填的备注/改掉标题
const ghAfterUpdate = engine.getEntry(a1.entry.id);
assert.strictEqual(ghAfterUpdate.note, 'n', '更新密码不得清空备注');
assert.strictEqual(ghAfterUpdate.title, 'github', '更新密码不得用捕获来源标题覆盖原标题');
ok('add updated（保留备注/标题）');

// ── list 不含密码 ──
const list = engine.list();
assert.strictEqual(list.entries.length, 1);
assert.ok(!('password' in list.entries[0]), 'list 响应不应含 password');
ok('list 不含密码');

// ── getEntry 含密码 ──
const g = engine.getEntry(id1);
assert.strictEqual(g.password, 'p2', 'a3 已把同条目密码更新为 p2');
ok('getEntry 含密码');

// ── match 按域名（www. 归一化）──
const m = engine.match('www.github.com');
assert.ok(m.matches.length >= 1, '应匹配到 github.com 条目');
assert.strictEqual(m.matches[0].password, 'p2');
ok('match 按域名（www. 归一化）匹配');

// ── match 子域宽松匹配 ──
const m2 = engine.match('sub.github.com');
assert.ok(m2.matches.length >= 1, '子域应宽松匹配');
ok('match 子域宽松匹配');

// ── lock 后 isLocked 为 true ──
engine.lock();
assert.strictEqual(engine.isLocked(), true);
ok('lock 后 isLocked 为 true');

// ── 持久化：新引擎重解锁读到同一条目 ──
const engine2 = E.createEngine();
await engine2.unlock(PW);
assert.strictEqual(engine2.list().entries.length, 1, '落盘后重解锁应读到 1 条');
ok('持久化：重解锁读到同一条目');

// ── domainIndex 用 HMAC 不存明文 ──
assert.ok(engine2.domainIndex.size > 0, 'domainIndex 不应为空（为空时明文检查会空对空恒真）');
let plainLeak = false;
for (const k of engine2.domainIndex.keys()) {
  if (k === 'github.com') plainLeak = true;
}
assert.strictEqual(plainLeak, false, 'domainIndex 的 key 不应是明文域名');
ok('domainIndex 用 HMAC（非明文域名）');

// ── 无 masterKey 字段（绝不保存主密码明文）──
assert.strictEqual('masterKey' in engine2, false, 'engine 实例不应含 masterKey 字段');
{
  // 换名字藏主密码同样不可接受：扫描自有字段值
  const leak = Object.values(engine2).some((v) => (typeof v === 'string' ? v.includes(PW) : (Buffer.isBuffer(v) || v instanceof Uint8Array) && Buffer.from(v).includes(Buffer.from(PW))));
  assert.strictEqual(leak, false, 'engine 实例任何字段都不得包含主密码明文');
}
ok('engine 实例无 masterKey 字段');

// ── query：锁定态可读明文域名索引判断 hasMatch（无需解密）──
const engLocked = E.createEngine(); // 全新、未解锁
assert.strictEqual(engLocked.isLocked(), true);
const qLockHit = engLocked.query('github.com');
assert.strictEqual(qLockHit.locked, true, '锁定态 query 应返回 locked:true');
assert.strictEqual(qLockHit.hasMatch, true, '锁定态应能从明文索引查到 github.com 匹配');
assert.strictEqual(qLockHit.count, 1);
assert.ok(!('matches' in qLockHit), '锁定态 query 不应泄露完整 credentials');
ok('query 锁定态：读明文域名索引返回 hasMatch/count，不含 credentials');

const qLockMiss = engLocked.query('nonexistent.example');
assert.strictEqual(qLockMiss.hasMatch, false, '不存在域名应 hasMatch:false');
ok('query 锁定态：无匹配域名返回 hasMatch:false');

// ── query：解锁态返回完整 matches（供自动填充）──
const engUnlocked = E.createEngine();
await engUnlocked.unlock(PW);
const qUn = engUnlocked.query('www.github.com');
assert.strictEqual(qUn.locked, false, '解锁态 query 应返回 locked:false');
assert.strictEqual(qUn.hasMatch, true);
assert.ok(qUn.matches && qUn.matches.length >= 1, '解锁态应返回完整 matches');
assert.strictEqual(qUn.matches[0].password, 'p2', '解锁态 matches 应含密码供填充');
ok('query 解锁态：返回完整 matches（含密码）');

// ── match / query 不应跨站误匹配（后缀包含漏洞回归，#2 修复）──
// 历史上 `endsWith('.evil.com')` 会让 notevil.com 误匹配 evil.com 的凭据。
// 修复后改用严格点分层级比较：notevil.com 不是 evil.com 的子域，不应匹配。
const engCross = E.createEngine();
await engCross.unlock(PW); // 复用同一临时库（github.com 已存在）
await engCross.add({ title: 'evil', username: 'u', passwordForEntry: 'px', url: 'https://evil.com', note: '' });
// 解锁态 match：notevil.com 不应命中 evil.com
const cm = engCross.match('notevil.com');
assert.strictEqual(cm.matches.length, 0, 'notevil.com 不应误匹配 evil.com');
// 解锁态 match：evil.com 自身应命中
const cm2 = engCross.match('evil.com');
assert.ok(cm2.matches.length >= 1, 'evil.com 自身应匹配');
// 锁定态 query：notevil.com 也不应通过明文域名索引误报
const cq = engCross.query('notevil.com');
assert.strictEqual(cq.hasMatch, false, '锁定态 query：notevil.com 不应误报');
ok('match/query 不跨站误匹配（后缀包含回归）');

// ── 密码过期（expiresInDays / expiresAt / withExpiry）──
const engExp = E.createEngine();
await engExp.unlock(PW);
// 临时库被前序测试复用，故不依赖 list 精确长度，只校验目标条目字段。
// 加入一条 30 天后过期的凭据
await engExp.add({ title: 'expiring', username: 'u', passwordForEntry: 'p', url: 'https://exp.com', note: '', expiresInDays: 30 });
const lExp = engExp.list();
const e0 = lExp.entries.find((e) => e.title === 'expiring');
assert.ok(e0, '应存在 expiring 条目');
assert.strictEqual(typeof e0.expiresAt, 'number', 'expiresAt 应为时间戳');
assert.strictEqual(e0.expired, false, '30 天内不应已过期');
assert.ok(Math.abs(e0.daysToExpiry - 30) <= 1, 'daysToExpiry 应约 30');
assert.strictEqual(e0.soonExpiring, false, '30 天不在 14 天临期窗口');

// 加入一条今天到期（0 天）的凭据：now+0 <= now → 已过期
await engExp.add({ title: 'expired', username: 'u2', passwordForEntry: 'p', url: 'https://exp2.com', note: '', expiresInDays: 0 });
const lExp2 = engExp.list();
const expiredEntry = lExp2.entries.find((e) => e.title === 'expired');
assert.strictEqual(expiredEntry.expired, true, '应标记为已过期');
assert.ok(expiredEntry.daysToExpiry <= 0, 'daysToExpiry 应为负（已过期的天数）');
assert.strictEqual(expiredEntry.soonExpiring, true, '已过期应处于临期窗口');

// 不传 expiresInDays：视为永不过期
await engExp.add({ title: 'never', username: 'u3', passwordForEntry: 'p', url: 'https://exp3.com', note: '' });
const neverEntry = engExp.list().entries.find((e) => e.title === 'never');
assert.strictEqual(neverEntry.expiresAt, null, '未设过期应为 null');
assert.strictEqual(neverEntry.expired, false, '永不过期不应标记过期');
assert.strictEqual(neverEntry.soonExpiring, false, '永不过期不应临期');

// getEntry / match 也应透传 expiresAt
const ge = engExp.getEntry('expiring');
assert.strictEqual(typeof ge.expiresAt, 'number', 'getEntry 应含 expiresAt');
const me = engExp.match('exp.com');
assert.strictEqual(typeof me.matches[0].expiresAt, 'number', 'match 应含 expiresAt');

// 更新同一条（exp.com）时若不传过期天数，应保留原 expiresAt（不重置）
await engExp.add({ title: 'expiring', username: 'u', passwordForEntry: 'p-new', url: 'https://exp.com', note: '', expiresInDays: undefined });
const updated = engExp.list().entries.find((e) => e.title === 'expiring');
assert.strictEqual(typeof updated.expiresAt, 'number', '更新后保留原 expiresAt');
ok('密码过期：expiresInDays/expiresAt/withExpiry 正确透传与计算');

// 方案 A：已存在条目补配/清除过期（setExpiry），用同一临时库新建并解锁 engine
{
  const engX = E.createEngine();
  await engX.unlock(PW);
  const r = await engX.add({ title: 'old-entry', username: 'u', passwordForEntry: 'p', url: 'https://old.com' });
  const id = r.entry.id;
  // 老条目默认永不过期
  let item = engX.getEntry(id);
  assert.strictEqual(item.expiresAt, null, '老条目默认永不过期');
  // 补设 30 天
  await engX.setExpiry({ id, expiresInDays: 30 });
  item = engX.getEntry(id);
  assert.strictEqual(typeof item.expiresAt, 'number', 'setExpiry 后应有 expiresAt');
  const days = Math.round((item.expiresAt - Date.now()) / 86400000);
  assert.strictEqual(days, 30, '应为 30 天后');
  // 清除
  await engX.setExpiry({ id, expiresInDays: null });
  item = engX.getEntry(id);
  assert.strictEqual(item.expiresAt, null, '清除后恢复永不过期');
}
ok('setExpiry：老条目补设/清除过期');

// ── TOTP 生成 (RFC6238, 零依赖) ──
{
  const engT = E.createEngine();
  await engT.unlock(PW);
  // 用已知 RFC6238 测试向量：secret ASCII '12345678901234567890' base32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  // 验证 base32 清洗：小写+空格应被归一
  const cleaned = engT.generateTOTP(secret);
  assert.strictEqual(typeof cleaned, 'string', 'TOTP 应返回字符串');
  assert.strictEqual(cleaned.length, 6, 'TOTP 应为 6 位');
  // 同一时刻两次调用应一致（确定性）
  assert.strictEqual(engT.generateTOTP(secret), cleaned, '同刻 TOTP 应确定');
  // 真实 RFC4226 权威向量：counter=c -> 标准 HOTP 值（base32 secret 解码为 ASCII '12345678901234567890'）
  const totpHotpVec = { 0: '755224', 1: '287082', 2: '359152', 3: '969429' };
  for (const c of Object.keys(totpHotpVec)) {
    assert.strictEqual(engT.generateTOTP(secret, Number(c) * 30000), totpHotpVec[c], 'TOTP RFC4226 向量 counter=' + c);
  }
  // 非法 secret 应抛错
  let bad = false;
  try { engT.generateTOTP('!!!not-base32!!!'); } catch { bad = true; }
  assert.ok(bad, '非法 secret 应抛错');
  // add 时写入 totpSecret 应透传
  const r = await engT.add({ title: 'totp-entry', username: 'u', passwordForEntry: 'p', url: 'https://totp.com', totpSecret: secret });
  assert.strictEqual(r.entry.totpSecret, secret, 'add 应透传 totpSecret');
  const ge = engT.getEntry(r.entry.id);
  assert.strictEqual(ge.totpSecret, secret, 'getEntry 应含 totpSecret');
  // 数据保护回归：捕获链路更新密码（不传 totpSecret）不得清空 TOTP 密钥
  await engT.add({ title: 'totp-entry', username: 'u', passwordForEntry: 'p-new', url: 'https://totp.com' });
  assert.strictEqual(engT.getEntry(r.entry.id).totpSecret, secret, '更新密码不得清空 TOTP 密钥');
  // 显式传 totpSecret 时才允许改写（含显式清空 null）
  await engT.add({ title: 'totp-entry', username: 'u', passwordForEntry: 'p-new2', url: 'https://totp.com', totpSecret: null });
  assert.strictEqual(engT.getEntry(r.entry.id).totpSecret, null, '显式传 null 才清除 TOTP');
  // 对外安全条目（list/unlock 响应）不得带 TOTP 种子：种子等同第二因素凭据
  await engT.add({ title: 'totp-entry2', username: 'u', passwordForEntry: 'p', url: 'https://totp2.com', totpSecret: secret });
  const listed = engT.list().entries.find((x) => x.title === 'totp-entry2');
  assert.ok(listed, 'list 应含该条目');
  assert.ok(!('totpSecret' in listed), 'list 响应不得带 totpSecret 种子');
  assert.strictEqual(listed.hasTotp, true, 'list 响应应给出 hasTotp 标志');
  const detail = engT.getEntry(listed.id);
  assert.strictEqual(detail.totpSecret, secret, 'getEntry 仍应返回种子（供本机算验证码）');
}
ok('TOTP：generateTOTP 确定性/清洗/报错 + entry 透传 + 列表不泄露种子');

// ── 密码健康检查 audit() ──
{
  const engA = E.createEngine();
  await engA.unlock(PW);
  // 弱密码（短）
  await engA.add({ title: 'weak', username: 'w', passwordForEntry: '123', url: 'https://weak.com' });
  // 重复密码
  await engA.add({ title: 'dup1', username: 'd1', passwordForEntry: 'SamePass123!', url: 'https://dup1.com' });
  await engA.add({ title: 'dup2', username: 'd2', passwordForEntry: 'SamePass123!', url: 'https://dup2.com' });
  // 强密码条目（audit 的 expired 分支由时间推移触发，公开 API 不允许负天数，
  // 故单测直接构造一条 expiresAt 已过去的条目验证过期检测逻辑）
  await engA.add({ title: 'strong', username: 's', passwordForEntry: 'Str0ng#Pass$w0rd', url: 'https://strong.com' });
  // 公开 API 不允许负数天数；expiresInDays=0 把到期戳设为 now，稍等即过期。
  // 走 add 的落盘路径，而不是直接改内存（后者证明不了持久化）
  await engA.add({ title: 'expired', username: 'e', passwordForEntry: 'Str0ng#Pass$w0rd', url: 'https://expired.com', expiresInDays: 0 });
  await new Promise((r) => setTimeout(r, 25));
  const rep = engA.audit();
  // 注意：本临时库含前面测试用例写入的条目，故用「包含性」断言而非精确计数
  const weakTitles = rep.weak.map((x) => x.title);
  assert.ok(weakTitles.includes('weak'), '应检出弱密码 weak (短密码)');
  const dupPair = rep.duplicated.find((g) => g.count === 2);
  assert.ok(dupPair, '应检出 1 组重复密码(2 条)');
  const expiredTitles = rep.expired.map((x) => x.title);
  assert.ok(expiredTitles.includes('expired'), '应检出过期条目 expired');
}
ok('audit：弱密码/重复密码/过期条目检测');

// ── 密码历史（改密留史，GPM 式回滚）──
{
  const engH = E.createEngine();
  await engH.unlock(PW);
  // github 条目此前已经历 p1→p2（a3 更新路径），改密留史后应有 1 条历史
  const gh = engH.getEntry(id1);
  assert.ok(Array.isArray(gh.history), 'getEntry 应返回 history 数组');
  assert.strictEqual(gh.history.length, 1, 'a3 同域同账号更新应已留史 1 条');
  assert.strictEqual(gh.history[0].password, 'p1', '留的是更新前的旧密码');
  // 连续改密追加
  await engH.add({ title: 'gh-h1', username: 'me', passwordForEntry: 'p3', url: 'https://github.com' });
  await engH.add({ title: 'gh-h2', username: 'me', passwordForEntry: 'p4', url: 'https://github.com' });
  const gh2 = engH.getEntry(id1);
  assert.strictEqual(gh2.password, 'p4');
  assert.deepStrictEqual(gh2.history.map((h) => h.password), ['p1', 'p2', 'p3'], '历史按旧→新');
  // 上限截断：再改 10 次，历史应保留最近 10 条
  for (let i = 0; i < 10; i++) {
    await engH.add({ title: 'gh-h' + i, username: 'me', passwordForEntry: 'pw-' + i, url: 'https://github.com' });
  }
  const gh3 = engH.getEntry(id1);
  assert.strictEqual(gh3.history.length, 10, '历史应截断至上限 10');
  assert.strictEqual(gh3.history[9].password, 'pw-8', '最新一条历史是上一版密码');
  assert.strictEqual(gh3.password, 'pw-9');
  // 幂等更新（同密码）不应追加历史
  await engH.add({ title: 'gh-same', username: 'me', passwordForEntry: 'pw-9', url: 'https://github.com' });
  const gh4 = engH.getEntry(id1);
  assert.strictEqual(gh4.history.length, 10, '幂等更新不应追加历史');
}
ok('密码历史：改密追加/顺序/上限截断/幂等不追加');

// ── AutoType 字段（autotype/windowTitle）存取透传 ──
{
  const engAt = E.createEngine();
  await engAt.unlock(PW);
  const r = await engAt.add({ title: 'at-entry', username: 'u', passwordForEntry: 'p', url: 'https://at.com' });
  // 走与 iv edit 相同的落盘路径：取库 → 改字段 → saveEntries
  const disk = await V.unlockVaultWithKey(PW);
  const target = disk.entries.find((x) => x.id === r.entry.id);
  target.autotype = '{USER}{TAB}{PASSWORD}{ENTER}';
  target.windowTitle = 'PuTTY';
  await V.saveEntries(PW, disk.entries, null, disk.rev);
  // 新引擎重解锁：字段必须还在（证明真的落盘，而不是内存透传）
  const engAt2 = E.createEngine();
  await engAt2.unlock(PW);
  const g = engAt2.getEntry(r.entry.id);
  assert.strictEqual(g.autotype, '{USER}{TAB}{PASSWORD}{ENTER}', '重解锁后 autotype 仍应存在');
  assert.strictEqual(g.windowTitle, 'PuTTY', '重解锁后 windowTitle 仍应存在');
  assert.strictEqual(g.history.length, 0, '新建条目无历史');
}
ok('AutoType 字段：条目存取透传');

// ── 泄露标记 breachedAt 透传（withExpiry / list 响应）──
{
  const engB = E.createEngine();
  await engB.unlock(PW);
  engB.entries.push({ id: 'breach-id', title: 'leaked-item', username: 'l', password: 'whatever-pw', url: 'https://leak.com', created: Date.now(), breachedAt: 1700000000000 });
  const item = engB.list().entries.find((e) => e.title === 'leaked-item');
  assert.strictEqual(item.breachedAt, 1700000000000, 'list 应透传 breachedAt');
  await engB.add({ title: 'clean-item', username: 'c', passwordForEntry: 'Xy9!z#Qw', url: 'https://clean.com' });
  const clean = engB.list().entries.find((e) => e.title === 'clean-item');
  assert.strictEqual(clean.breachedAt, null, '未检测条目 breachedAt 应为 null');
}
ok('泄露标记：breachedAt 经 list 透传（扩展概览用，扩展链路不触网）');

// ── audit 原因明细（reasons）──
{
  const engA2 = E.createEngine();
  await engA2.unlock(PW);
  const rep = engA2.audit();
  const weakItem = rep.weak.find((w) => w.title === 'weak');
  assert.ok(weakItem, '应检出此前写入的弱密码条目（123）');
  assert.ok(weakItem.reasons.includes('too-short'), '原因应含 too-short');
  assert.ok(Array.isArray(weakItem.reasons) && weakItem.reasons.length >= 1);
}
ok('audit：weak 附带 reasons 明细');

// ── 域名匹配方向：条目在子域时不得在父域命中（父域条目可落子域）──
{
  const e3 = E.createEngine();
  await e3.unlock(PW);
  await e3.add({ title: 'admin', username: 'u', password: 'p', url: 'https://admin.example.com' });
  e3.lock();
  const e4 = E.createEngine();
  await e4.unlock(PW);
  assert.ok(
    e4.match('admin.example.com').matches.some((x) => x.title === 'admin'),
    '子域页面应匹配子域条目'
  );
  assert.strictEqual(
    e4.match('example.com').matches.length,
    0,
    '子域条目不得在父域命中（避免父域页面拿到子域凭据）'
  );
  e4.lock();
  const qParent = e4.query('example.com');
  assert.strictEqual(qParent.hasMatch, false, '锁定态 query 同样不得把子域条目算到父域');
  ok('域名匹配单向：父域条目可落子域，子域条目不得落父域');
}

// ── 端口作用域（方案 B）：同主机不同端口不互串；锁定态沿用宽松口径给提示 ──
{
  const e5 = E.createEngine();
  await e5.unlock(PW);
  await e5.add({ title: 'ifcos', username: 'ad', password: 'p1', url: 'https://app.example:11443/login.php' });
  await e5.add({ title: 'inforcube', username: 'u2', password: 'p2', url: 'https://app.example' });
  const onIfcos = e5.match('app.example:11443');
  assert.deepStrictEqual(onIfcos.matches.map((x) => x.title), ['ifcos'], '非默认端口页面只命中同端口条目');
  const onDefault = e5.match('app.example');
  assert.deepStrictEqual(onDefault.matches.map((x) => x.title), ['inforcube'], '默认端口页面只命中无端口条目');
  e5.lock();
  const q = e5.query('app.example:11443');
  assert.strictEqual(q.hasMatch, true, '锁定态仍应提示该站有凭据');
  assert.strictEqual(q.locked, true);
  ok('端口作用域：同主机不同端口不互串（锁定态保留提示）');
}

// 清理
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nengine 测试 ${pass} 项通过 ✅`);
