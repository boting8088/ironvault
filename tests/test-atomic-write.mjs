// 原子写：写临时文件 → fsync → close → rename。
// 判据：①rename 之前必须 fsync（否则断电可得"大小正确、内容全零"的文件）；
// ②写入失败时目标文件保持原样、临时文件被清理；③成功后内容正确且不留 .tmp。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-atomic-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const { writeFileAtomicSync } = await import(pathToFileURL(path.join(ROOT, 'src', 'atomic-write.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ── ① 调用顺序：fsync 必须在 rename 之前 ──
{
  const calls = [];
  let pending = null;
  const fakeFs = {
    openSync(p, flags) { calls.push('openSync'); assert.match(p, /\.tmp$/); assert.strictEqual(flags, 'w'); return 42; },
    writeFileSync(fd, data) { calls.push('writeFileSync'); assert.strictEqual(fd, 42); pending = data; },
    fsyncSync(fd) { calls.push('fsyncSync'); assert.strictEqual(fd, 42); },
    closeSync(fd) { calls.push('closeSync'); assert.strictEqual(fd, 42); },
    renameSync(from, to) { calls.push('renameSync'); assert.match(from, /\.tmp$/); assert.strictEqual(to, path.join(tmp, 'target.txt')); },
    unlinkSync() { calls.push('unlinkSync'); },
  };
  writeFileAtomicSync(path.join(tmp, 'target.txt'), 'hello', { fsImpl: fakeFs });
  assert.ok(calls.includes('fsyncSync'), 'rename 之前必须 fsync（当前实现没有 fsync）');
  assert.ok(
    calls.indexOf('fsyncSync') < calls.indexOf('renameSync'),
    'fsync 必须在 rename 之前'
  );
  assert.strictEqual(pending, 'hello');
  assert.deepStrictEqual(calls, ['openSync', 'writeFileSync', 'fsyncSync', 'closeSync', 'renameSync']);
  ok('写入顺序为 open→write→fsync→close→rename');
}

// ── ② 写入失败：目标文件不变、临时文件清理、异常上抛 ──
{
  const target = path.join(tmp, 'keep.txt');
  fs.writeFileSync(target, 'ORIGINAL');
  const failingFs = new Proxy(fs, {
    get(t, k) {
      if (k === 'writeFileSync') return (fd, data) => {
        if (typeof fd === 'number') throw new Error('disk full');
        return t.writeFileSync(fd, data);
      };
      const v = t[k];
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  assert.throws(() => writeFileAtomicSync(target, 'NEW', { fsImpl: failingFs }), /disk full/);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'ORIGINAL', '失败时目标文件必须保持原样');
  // 真实临时名是 <target>.<pid>.<hex>.tmp，不能拿 target + '.tmp' 去判（那永远不存在，断言恒真）
  const leftover = fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp'));
  assert.deepStrictEqual(leftover, [], '失败时必须清理临时文件');
  ok('写入失败时目标不变、临时文件被清理');
}

// ── ③ 成功路径：内容正确、不留 .tmp ──
{
  const target = path.join(tmp, 'ok.txt');
  writeFileAtomicSync(target, 'NEW-CONTENT');
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'NEW-CONTENT');
  // 同 ②：按扩展名扫目录，别拿 target + '.tmp' 做恒真断言
  const leftover = fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp'));
  assert.deepStrictEqual(leftover, [], '成功后不得残留临时文件');
  ok('成功路径内容正确且无残留');
}

// ── ④ 临时文件名必须唯一：CLI 与 Native Host 可能同时写同一个目标 ──
{
  const seen = [];
  const recorder = {
    openSync(p) { seen.push(p); return 1; },
    writeFileSync() {},
    fsyncSync() {},
    closeSync() {},
    renameSync() {},
    unlinkSync() {},
  };
  const target = path.join(tmp, 'uniq.txt');
  writeFileAtomicSync(target, 'a', { fsImpl: recorder });
  writeFileAtomicSync(target, 'b', { fsImpl: recorder });
  assert.strictEqual(seen.length, 2);
  assert.notStrictEqual(seen[0], seen[1], '两次写入必须使用不同的临时文件名（否则并发会互相截断）');
  assert.match(seen[0], /\.txt\.\d+\.[0-9a-f]+\.tmp$/, '临时名应含进程号与随机段');
  ok('临时文件名唯一（含 pid 与随机段）');
}

// ── ⑤ mode 选项：配置文件需要 0600 时，openSync 必须带上它 ──
{
  const seen = [];
  const recorder = {
    openSync(p, flags, mode) { seen.push(mode); return 1; },
    writeFileSync() {},
    fsyncSync() {},
    closeSync() {},
    renameSync() {},
    unlinkSync() {},
  };
  writeFileAtomicSync(path.join(tmp, 'mode.txt'), 'x', { fsImpl: recorder, mode: 0o600 });
  assert.strictEqual(seen[0], 0o600, '传入 mode 时应交给 openSync');
  ok('支持 mode 选项（配置类文件用 0600）');
}

console.log(`\n原子写测试 ${pass} 项通过 ✅`);
