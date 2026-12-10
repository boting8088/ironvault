// 批D 守卫：AutoType 序列构建（#21/#22）。
// ①token 大小写：CLI 用 /i 校验，模块却大小写敏感 → {password} 被当字面量键入，
//   用户以为已键入凭据；②含 CR/LF/TAB 的文本无法按字面键入（SendKeys 会当控制键），
//   必须显式拒绝而不是静默改变输入流。
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const { buildAutotype } = await import(pathToFileURL(path.join(ROOT, 'src', 'autotype.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ── ① token 大小写不敏感 ──
{
  const r = buildAutotype('{password}{TAB}{totp}', { PASSWORD: 'pw1', TOTP: '123456' });
  assert.strictEqual(r.ok, true, '小写 token 必须被识别（CLI 预检用的是 /i）');
  assert.ok(!r.send.includes('{password}'), '不得把未识别 token 当字面量键入：' + r.send);
  assert.ok(!r.send.includes('{totp}'), '不得把未识别 token 当字面量键入：' + r.send);
  assert.ok(r.send.includes('pw1') && r.send.includes('123456'), '字段值必须被代入：' + r.send);
  assert.ok(r.send.includes('{TAB}'), '控制键必须保留：' + r.send);
  ok('token 大小写不敏感且字段值正确代入');
}

// ── ② 含控制字符必须拒绝 ──
{
  const withNewline = buildAutotype('{PASSWORD}', { PASSWORD: 'a\nb' });
  assert.strictEqual(withNewline.ok, false, '字段值含换行必须拒绝（SendKeys 会当 ENTER 键入）');
  assert.match(withNewline.reason, /换行|制表|控制/);

  const withTab = buildAutotype('{PASSWORD}', { PASSWORD: 'a\tb' });
  assert.strictEqual(withTab.ok, false, '字段值含制表符必须拒绝');

  const literalNl = buildAutotype('user\npass', { PASSWORD: 'x' });
  assert.strictEqual(literalNl.ok, false, '序列字面量含换行必须拒绝');

  const literalCr = buildAutotype('a\rb', {});
  assert.strictEqual(literalCr.ok, false, '序列字面量含回车必须拒绝');
  ok('含 CR/LF/TAB 的文本被拒绝');
}

// ── ③ 正常路径（正对照）：控制键与字面转义不受影响 ──
{
  const r = buildAutotype('{USER}{TAB}{PASSWORD}{ENTER}', { USER: 'bob', PASSWORD: 'p(1)' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.send, 'bob{TAB}p{(}1{)}{ENTER}', '字面特殊字符仍按 SendKeys 规则转义');
  ok('正常序列构建不受影响');
}

console.log(`\nAutoType 守卫测试 ${pass} 项通过 ✅`);