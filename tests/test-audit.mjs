// 审计与导出/AutoType 纯函数测试：
// - auditEntries（弱口令原因 / 重复分组 / 过期）
// - breach（HIBP range 响应解析 + k-匿名查询，fetch 注入 mock，不真实联网）
// - buildAutotype（token 展开 / 转义 / 缺值报错）
// - pushPasswordHistory（追加 / 去重 / 上限截断）
// - CSV 往返（toCsv → parseCsv 恒等，含引号/逗号/换行/中文）
import assert from 'node:assert';
import { auditEntries, weakReasons, applyBreachMarks } from '../src/audit.js';
import { sha1Hex, parseRangeResponse, checkBreachCount } from '../src/breach.js';
import { buildAutotype } from '../src/autotype.js';
import { pushPasswordHistory, HISTORY_MAX } from '../src/vault.js';
import { toCsv, parseCsv } from '../src/csv.js';
import { domainFromUrl } from '../src/url.js';
import { stripJsonComments } from '../src/config.js';
import * as U from '../src/util.js';

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ── weakReasons / auditEntries ──
{
  const now = Date.now();
  const entries = [
    { id: 'a', title: 'A', username: 'alice', password: 'alicePass123!', expiresAt: now - 1000 }, // 含用户名 + 已过期
    { id: 'b', title: 'B', username: 'bob', password: 'alicePass123!' },                          // 与 A 重复
    { id: 'c', title: 'C', username: 'c', password: 'P@ssw0rd' },                                 // 常见弱密码 + 过短
    { id: 'd', title: 'D', username: 'd', password: 'Str0ng#Pass$w0rd' },                         // 健康
    { id: 'e', title: 'E', username: 'e', password: 'abcdefghijkl' },                             // 12 位但全小写
    { id: 'f', title: 'F', username: 'f', password: '' },                                         // 空密码：弱但不算重复
    { id: 'g', title: 'G', username: 'g', password: '' },
  ];
  const rep = auditEntries(entries, { now });

  assert.strictEqual(rep.total, 7);
  const byId = Object.fromEntries(rep.weak.map((w) => [w.id, w]));
  assert.ok(byId.a.reasons.includes('contains-username'), 'A 应命中 contains-username');
  assert.ok(byId.c.reasons.includes('common-password') && byId.c.reasons.includes('too-short'), 'C 应命中常见弱密码+过短');
  assert.ok(byId.e.reasons.includes('low-variety'), 'E（全小写 12 位）应命中 low-variety');
  assert.ok(byId.e.reasons.includes('too-short') === false, 'E 长度达标不应命中 too-short');
  assert.ok(!byId.d, 'D（强密码）不应被判弱');
  assert.strictEqual(rep.duplicated.length, 1, '重复只应有一组（A/B）');
  assert.deepStrictEqual(rep.duplicated[0].ids, ['a', 'b'], '重复组应为 A/B');
  assert.strictEqual(rep.expired.length, 1, '过期只应有 A');
  assert.strictEqual(rep.expired[0].id, 'a');
  ok('auditEntries：弱口令原因/重复分组/过期检测（空密码不入重复组）');

  // 短用户名（<3）不做包含判定，避免误报
  assert.deepStrictEqual(weakReasons('alice123!', 'al').filter((r) => r === 'contains-username'), [], '短用户名不做包含判定');
  ok('weakReasons：短用户名（<3 字符）跳过包含判定');
}

// ── breach：range 响应解析 ──
{
  assert.strictEqual(parseRangeResponse('ABC12:345\nDEF67:0\n', 'abc12'), 345, '后缀匹配大小写不敏感');
  assert.strictEqual(parseRangeResponse('ABC12:345', 'ZZZZZ'), 0, '未命中返回 0');
  assert.strictEqual(parseRangeResponse('', 'ABC12'), 0, '空响应返回 0');
  assert.strictEqual(parseRangeResponse('ABC12:garbage', 'ABC12'), 0, '非数字计数按 0 处理');
  assert.strictEqual(parseRangeResponse('bad line\n:5\n', 'ABC12'), 0, '畸形行跳过');
  ok('parseRangeResponse：命中/未命中/畸形行');
}

// ── breach：k-匿名查询（fetch 注入 mock，零真实网络）──
{
  const pw = 'example-password-1';
  const h = sha1Hex(pw);
  let calledUrl = null;
  const mockFetch = async (url) => {
    calledUrl = url;
    return { ok: true, status: 200, text: async () => h.slice(5) + ':42\nABCDE:1' };
  };
  const n = await checkBreachCount(pw, { fetchImpl: mockFetch, apiBase: 'https://mock.range/' });
  assert.strictEqual(n, 42, '命中后缀应返回计数 42');
  assert.strictEqual(calledUrl, 'https://mock.range/' + h.slice(0, 5), '应只发送 SHA-1 前 5 位（k-匿名）');

  const miss = await checkBreachCount(pw, {
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'FFFFF:7' }),
    apiBase: 'https://mock.range/',
  });
  assert.strictEqual(miss, 0, '后缀不在响应中应为 0');

  let threw = false;
  try {
    await checkBreachCount(pw, {
      fetchImpl: async () => ({ ok: false, status: 500, text: async () => '' }),
      apiBase: 'https://mock.range/',
    });
  } catch { threw = true; }
  assert.ok(threw, 'HTTP 错误应抛出（由调用方决定呈现）');

  // 响应体读取必须同样受超时约束：fetch 在响应头到达时就 resolve，
  // 若超时计时器在读 body 前就被清掉，服务端只发头不发体时本调用会永久挂起
  const hangingBody = await Promise.race([
    checkBreachCount(pw, {
      timeoutMs: 200,
      fetchImpl: async (url, opts) => ({
        ok: true,
        status: 200,
        text: () => new Promise((_, reject) => {
          if (opts && opts.signal) opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      }),
      apiBase: 'https://mock.range/',
    }).then(() => 'resolved', (e) => 'rejected:' + e.message),
    new Promise((r) => setTimeout(() => r('timeout'), 3000)),
  ]);
  assert.ok(String(hangingBody).startsWith('rejected:'), 'body 挂起必须被超时打断，实际: ' + hangingBody);

  const empty = await checkBreachCount('', { fetchImpl: async () => { throw new Error('不应发起请求'); } });
  assert.strictEqual(empty, 0, '空密码直接返回 0，不发起请求');
  ok('checkBreachCount：k-匿名前缀请求/未命中/HTTP 错误抛出/空密码短路');
}

// ── buildAutotype ──
{
  const r1 = buildAutotype('{USER}{TAB}{PASSWORD}{ENTER}', { USER: 'a b', PASSWORD: 'p^1' });
  assert.ok(r1.ok);
  assert.strictEqual(r1.send, 'a b{TAB}p{^}1{ENTER}', '字段值转义 + 控制 token 展开');

  const r2 = buildAutotype('login{ENTER}', { PASSWORD: 'x' });
  assert.strictEqual(r2.send, 'login{ENTER}', '字面文本原样保留');

  const r3 = buildAutotype('{FOO}{PASSWORD}', { PASSWORD: 'x' });
  assert.strictEqual(r3.send, '{{}FOO{}}x', '未识别 token 按字面键入（花括号转义）');

  const r4 = buildAutotype('{PASSWORD}{TAB}{TOTP}', { PASSWORD: 'x' });
  assert.strictEqual(r4.ok, false, '缺 TOTP 值应报错');

  const r5 = buildAutotype('{USER}{TAB}{PASSWORD}', { USER: '', PASSWORD: 'x' });
  assert.ok(r5.ok && r5.send === '{TAB}x', '空用户名合法（什么都不键入）');

  const r6 = buildAutotype('', {});
  assert.strictEqual(r6.ok, false, '空序列报错');
  ok('buildAutotype：token 展开/字面转义/未知 token/缺值报错/空字段');
}

// ── pushPasswordHistory ──
{
  const e = { title: 't', password: 'new' };
  pushPasswordHistory(e, 'old1');
  pushPasswordHistory(e, 'old1'); // 连续相同不重复记
  pushPasswordHistory(e, 'old2');
  assert.strictEqual(e.history.length, 2, '连续相同旧密码去重');
  assert.deepStrictEqual(e.history.map((h) => h.password), ['old1', 'old2'], '历史按旧→新排列');
  assert.strictEqual(typeof e.history[0].changedAt, 'number');

  const e2 = {};
  for (let i = 0; i < 15; i++) pushPasswordHistory(e2, 'o' + i);
  assert.strictEqual(e2.history.length, HISTORY_MAX, '历史截断至上限');
  assert.strictEqual(e2.history[0].password, 'o' + (15 - HISTORY_MAX), '截断后最早一条正确');
  assert.strictEqual(e2.history[HISTORY_MAX - 1].password, 'o14');

  const e3 = {};
  pushPasswordHistory(e3, '');
  assert.ok(!e3.history, '空旧密码不入史');
  ok('pushPasswordHistory：追加/去重/上限截断/空值短路');
}

// ── CSV 往返 ──
{
  const rows = [
    ['title', 'username', 'password', 'url', 'note'],
    ['站点,一', 'u"1', 'p,a\nss', 'https://x.com?a=1&b=2', '备注"引"号'],
    ['crlf', 'u', 'p', '', 'a\r\nb'],
    ['cr', 'u', 'p', '', 'a\rb'],
    ['plain', '', 'plain-pw', '', ''],
  ];
  const csv = toCsv(rows);
  const back = parseCsv(csv);
  assert.deepStrictEqual(back, rows, 'toCsv → parseCsv 应恒等（含引号/逗号/\\n/\\r\\n/裸 \\r/中文）');
  ok('CSV 往返：toCsv → parseCsv 恒等');
}

// ── typeIntoActiveWindow dry-run（不触发 PowerShell）──
{
  const r = U.typeIntoActiveWindow('secret-password', { dryRun: true });
  assert.ok(r.ok && r.dryRun);
  assert.strictEqual(r.masked, '*'.repeat(12));
  const empty = U.typeIntoActiveWindow('', {});
  assert.strictEqual(empty.ok, false, '空文本拒绝');
  ok('typeIntoActiveWindow：dry-run 掩码 / 空文本拒绝');
}

// ── applyBreachMarks：查询失败不得误清历史标记 ──
{
  const entries = [
    { id: 'a', password: 'pw-leaked', breachedAt: 111 },
    { id: 'b', password: 'pw-clean' },
    { id: 'c', password: 'pw-network-fail', breachedAt: 222 },
  ];
  const leakCounts = new Map([['pw-leaked', 5], ['pw-clean', 0]]);
  const failed = new Set(['pw-network-fail']);
  const dirty = applyBreachMarks(entries, leakCounts, failed, 333);
  assert.strictEqual(dirty, false, '三项均无变化时不应标脏');
  assert.strictEqual(entries[0].breachedAt, 111, '已命中且已有标记不应刷新时间戳');
  assert.strictEqual(entries[1].breachedAt, undefined, '未命中不应标记');
  assert.strictEqual(entries[2].breachedAt, 222, '查询失败的密码必须保留历史标记');
  // 命中且此前未标记 → 写时间戳
  const e2 = { id: 'd', password: 'pw-leaked' };
  assert.strictEqual(applyBreachMarks([e2], leakCounts, failed, 444), true);
  assert.strictEqual(e2.breachedAt, 444, '新命中应写入检测时间');
  // 未命中且此前有标记（密码已改）→ 清除
  const e3 = { id: 'e', password: 'pw-clean', breachedAt: 555 };
  const clearedDirty = applyBreachMarks([e3], leakCounts, failed, 666);
  assert.strictEqual(e3.breachedAt, undefined, '密码已改未命中才清除旧标记');
  // 清除也是"有变化"：dirty 必须为 true，否则调用方不会落盘，旧标记下次又回来
  assert.strictEqual(clearedDirty, true, '清除旧标记必须回报 dirty=true');
  ok('applyBreachMarks：命中/未命中/查询失败保留历史标记');
}

// ── domainFromUrl：无 scheme / 端口 / 路径归一化 ──
{
  assert.strictEqual(domainFromUrl('https://www.Example.com/login'), 'example.com');
  assert.strictEqual(domainFromUrl('github.com/login'), 'github.com', '无 scheme 带路径不得污染域名');
  assert.strictEqual(domainFromUrl('example.com:8443/path'), 'example.com', '裸域名带端口应取 host');
  assert.strictEqual(domainFromUrl('www.Example.com'), 'example.com');
  assert.strictEqual(domainFromUrl(''), '');
  ok('domainFromUrl：无 scheme/带端口/带路径均正确归一');
}

// ── stripJsonComments：与 install.ps1 / native-host / E2E 同一口径 ──
{
  const jsonc = '{\n // 行注释\n "vaultPath": "E:/x", /* 块注释 */\n "logLevel": "info"\n}';
  assert.deepStrictEqual(JSON.parse(stripJsonComments(jsonc)), { vaultPath: 'E:/x', logLevel: 'info' });

  // 字符串内的 // 与 /* */ 不得被误删
  const s1 = '{"note":"keep /* not-comment */ and // slash","vaultPath":"D:/v//x"}';
  assert.deepStrictEqual(JSON.parse(stripJsonComments(s1)), {
    note: 'keep /* not-comment */ and // slash',
    vaultPath: 'D:/v//x',
  });

  // 跨行块注释 + UTF-8 BOM
  const s2 = '\uFEFF{\n/* a\nb */\n"vaultPath":"E:/x"\n}';
  assert.deepStrictEqual(JSON.parse(stripJsonComments(s2)), { vaultPath: 'E:/x' });

  // 转义引号后的 // 仍属于字符串
  const s3 = '{"note":"a\\"//b"}';
  assert.deepStrictEqual(JSON.parse(stripJsonComments(s3)), { note: 'a"//b' });

  ok('stripJsonComments：行/块注释、字符串内符号、BOM、转义');
}

console.log(`\naudit/export/autotype 测试 ${pass} 项通过 ✅`);
