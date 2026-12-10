// CSV 解析边界：RFC 4180 保真（引号内 \r 原样保留）+ 三条已知边界。
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const { toCsv, parseCsv } = await import(pathToFileURL(path.join(ROOT, 'src', 'csv.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ── ① 往返恒等：换行三种形态都要覆盖（\n、\r\n、裸 \r）──
{
  const rows = [
    ['title', 'username', 'password', 'url', 'note'],
    ['LF', 'u', 'p', 'x', 'a\nb'],
    ['CRLF', 'u', 'p', 'x', 'a\r\nb'],
    ['CR', 'u', 'p', 'x', 'a\rb'],
    ['quote', 'u', 'p', 'x', 'he said "hi"'],
    ['comma', 'u', 'p', 'x', 'a,b'],
    ['中文', '用户', '密码', '', ''],
  ];
  assert.deepStrictEqual(parseCsv(toCsv(rows)), rows, 'toCsv → parseCsv 必须恒等（含 \\n/\\r\\n/裸 \\r）');
  ok('往返恒等覆盖 \\n、\\r\\n、裸 \\r');
}

// ── ② 末行只由空字段组成：不能丢 ──
{
  assert.deepStrictEqual(parseCsv('""'), [['']], '单个空引号字段应解析为一行一列空串');
  assert.deepStrictEqual(parseCsv('a,""'), [['a', '']]);
  ok('末行全空字段不被丢弃');
}

// ── ③ 以 CRLF 结尾的文件不应多出空行 ──
{
  assert.deepStrictEqual(parseCsv('a,b\r\n'), [['a', 'b']]);
  assert.deepStrictEqual(parseCsv('a,b\n'), [['a', 'b']]);
  assert.deepStrictEqual(parseCsv('a,b\r'), [['a', 'b']], '裸 CR 也应当作行尾');
  ok('行尾 CRLF / LF / 裸 CR 不多出空行');
}

// ── ④ 未加引号的字段里出现引号：保留，不吞 ──
{
  assert.deepStrictEqual(parseCsv('a"b'), [['a"b']]);
  assert.deepStrictEqual(parseCsv('O"Brien,secret'), [['O"Brien', 'secret']]);
  ok('裸引号保留（不再 a"b → ab）');
}

// ── ⑤ toCsv 守卫行内 null/undefined ──
{
  assert.strictEqual(toCsv([null, undefined]), '\r\n', 'null 行当作空行处理，不应抛错');
  assert.strictEqual(toCsv([['a'], null, ['b']]), 'a\r\n\r\nb');
  // 真正的「行内」null/undefined：应为空字段而不是抛错或变成字符串 'null'
  assert.strictEqual(toCsv([['a', null, undefined, 'b']]), 'a,,,b', '行内 null/undefined 应写成空字段');
  ok('toCsv 不因行内 null 抛错');
}

// ── ⑥ 完全空行必须跳过，但「只有空字段的真实行」必须保留 ──
{
  assert.deepStrictEqual(
    parseCsv('a,b\r\n\r\nc,d'),
    [['a', 'b'], ['c', 'd']],
    '完全空行不得产生单空字段行（与「只有空字段的行」形状相同、无法区分）'
  );
  assert.deepStrictEqual(
    parseCsv('a,b\n\nc,d'),
    [['a', 'b'], ['c', 'd']],
    'LF 空行同样跳过'
  );
  assert.deepStrictEqual(
    parseCsv('a,b\r\n,\r\nc,d'),
    [['a', 'b'], ['', ''], ['c', 'd']],
    '只有空字段的真实行必须保留'
  );
  ok('空行跳过、空字段行保留');
}

console.log(`\nCSV 边界测试 ${pass} 项通过 ✅`);
