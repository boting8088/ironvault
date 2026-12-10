// 掩码输入的字符流解析：必须是逐字符处理，才能正确处理「粘贴」这种一次到达多字符的场景。
// 判据：①粘贴 "secret\r" 应当提交 secret 且结束；②退格只删一个字符；③Ctrl+C 取消；
// ④Tab 属于可输入字符；⑤一次到达的控制键也能被识别。
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const U = await import(pathToFileURL(path.join(ROOT, 'src', 'util.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ── ① 粘贴：多字符 chunk 里的回车必须结束输入，且不能进密码 ──
{
  let st = { value: '', done: false, cancel: false };
  st = { ...st, ...U.feedMaskedInput(st.value, 'secret\r') };
  assert.strictEqual(st.value, 'secret', '粘贴时回车不得被吞进密码');
  assert.strictEqual(st.done, true, '粘贴末尾的回车应立即结束输入');
  ok('粘贴 "secret\\r" → 值为 secret 且结束');
}

// ── ② 回车与换行都算结束；空回车得到空值 ──
{
  assert.deepStrictEqual(
    (({ value, done }) => ({ value, done }))(U.feedMaskedInput('', '\r')),
    { value: '', done: true }
  );
  assert.strictEqual(U.feedMaskedInput('abc', '\n').done, true);
  ok('回车/换行都结束输入，空回车得空值');
}

// ── ③ 退格逐字符删除，并回显擦除 ──
{
  let st = U.feedMaskedInput('ab', 'c');
  assert.strictEqual(st.value, 'abc');
  st = U.feedMaskedInput(st.value, '\x7f');
  assert.strictEqual(st.value, 'ab');
  assert.strictEqual(st.out, '\b \b');
  st = U.feedMaskedInput(st.value, '\b');
  assert.strictEqual(st.value, 'a');
  assert.strictEqual(U.feedMaskedInput('', '\x7f').value, '', '空值退格不得出错');
  ok('退格逐字符删除');
}

// ── ④ Ctrl+C 取消（raw 模式下它不是信号，是 0x03 字节）──
{
  const st = U.feedMaskedInput('abc', '\x03');
  assert.strictEqual(st.cancel, true, 'raw 模式下 Ctrl+C 必须被显式识别为取消');
  ok('Ctrl+C 取消');
}

// ── ⑤ 一次到达的控制键、以及可打印字符（含 Tab）──
{
  assert.strictEqual(U.feedMaskedInput('x', '\x04').cancel, true, 'Ctrl+D 取消');
  assert.strictEqual(U.feedMaskedInput('x', '\x1b').cancel, true, '单独 ESC 取消');
  // raw 模式下 ESC 是几乎所有功能键序列的前缀：方向键/功能键不能把密码提示打掉
  for (const seq of ['\x1b[A', '\x1b[B', '\x1bOP', '\x1b[3~']) {
    const r = U.feedMaskedInput('x', seq);
    assert.strictEqual(r.cancel, false, '功能键序列不得被当成取消: ' + JSON.stringify(seq));
    assert.strictEqual(r.value, 'x', '功能键序列不得写入密码值: ' + JSON.stringify(seq));
  }
  const tab = U.feedMaskedInput('a', '\t');
  assert.strictEqual(tab.value, 'a\t', 'Tab 属于可输入字符');
  assert.strictEqual(tab.out, '*');
  const multi = U.feedMaskedInput('', 'päss');
  assert.strictEqual(multi.value, 'päss', '多字节字符应完整保留');
  assert.strictEqual(multi.out, '****');
  ok('控制键与多字节字符处理正确');
}

// ── #55 掩码读取必须处理 stdin 的 end/error：否则终端停在 raw 模式且 Promise 永不落定 ──
// Windows 无 pty，用子进程内替换 process.stdin 为假 TTY 流（isTTY + setRawMode 记录）
// 驱动真实 nextLine 代码路径。修复前无 end/error 监听 → 子进程挂死 → 超时被杀即红。
{
  const { spawnSync } = await import('node:child_process');
  const UTIL = pathToFileURL(path.join(ROOT, 'src', 'util.js')).href;
  for (const event of ['end', 'error']) {
  const child = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import { PassThrough } from 'node:stream';
    const fake = new PassThrough();
    fake.isTTY = true;
    const rawCalls = [];
    fake.setRawMode = (v) => { rawCalls.push(v); return fake; };
    Object.defineProperty(process, 'stdin', { value: fake, configurable: true });
    const U = await import(${JSON.stringify(UTIL)});
    const p = U.nextLine('q: ', { silent: true });
    setTimeout(() => {
      if (${JSON.stringify(event)} === 'end') fake.emit('end');
      else fake.emit('error', new Error('stdin boom'));
    }, 50);
    try {
      const v = await p;
      console.log('RESOLVED:' + JSON.stringify(v) + ':RAW=' + JSON.stringify(rawCalls));
    } catch (e) {
      console.log('REJECTED:' + e.message + ':RAW=' + JSON.stringify(rawCalls));
    }
    `,
  ], { encoding: 'utf8', timeout: 20000 });
  assert.strictEqual(child.status, 0, `stdin ${event} 后子进程应正常结束（挂死=未处理 ${event}）: ${child.stderr}`);
  const out = String(child.stdout);
  if (event === 'end') {
    assert.ok(out.includes('RESOLVED:""'), `EOF 应以空值落定，实际: ${out}`);
  } else {
    assert.ok(out.includes('REJECTED:stdin boom'), `stdin error 应 reject，实际: ${out}`);
  }
  assert.ok(out.includes('RAW=[true,false]'), `raw 模式必须恢复（true→false），实际: ${out}`);
  }
}
ok('stdin end/error 落定且恢复 raw 模式');

console.log(`\n掩码输入测试 ${pass} 项通过 ✅`);
