// 守卫：配置文件必须走 writeFileAtomicSync（写临时文件 → fsync → rename）。
// 直接 fs.writeFileSync(tmp) + rename 少了 fsync，断电可能留下"大小对、内容全零"的文件。
// 恢复包例外：它用 flag:'wx' 拒绝覆盖，语义不同，不在此守卫范围。
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const FILES = [
  'src/second-factor.js',
  'src/quick-unlock.js',
  'src/config-store.js',
  'src/host.js',
];

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// 行为级证明：真正走注入的 fsImpl 时必须是 open→write→fsync→close→rename 顺序。
// 只做源码 grep 只能证明"被调用过"，证明不了 fsync 还在（有人删掉 fsync 也照样绿）。
{
  const A = await import(pathToFileURL(path.join(ROOT, 'src', 'atomic-write.js')).href);
  const calls = [];
  const fakeFs = {
    openSync: () => { calls.push('open'); return 7; },
    writeFileSync: () => { calls.push('write'); },
    fsyncSync: () => { calls.push('fsync'); },
    closeSync: () => { calls.push('close'); },
    renameSync: () => { calls.push('rename'); },
    unlinkSync: () => { calls.push('unlink'); },
  };
  A.writeFileAtomicSync(path.join(ROOT, 'tests', 'no-such-file.tmp'), 'x', { fsImpl: fakeFs });
  assert.deepStrictEqual(calls, ['open', 'write', 'fsync', 'close', 'rename'], '原子写顺序必须是 write→fsync→close→rename');
  ok('原子写真实调用 fsync（行为级验证，不靠源码 grep）');
}

// 失败路径：rename 抛错时必须 unlink 临时文件且不静默
{
  const A = await import(pathToFileURL(path.join(ROOT, 'src', 'atomic-write.js')).href);
  const calls = [];
  const fakeFs = {
    openSync: () => 7,
    writeFileSync: () => calls.push('write'),
    fsyncSync: () => calls.push('fsync'),
    closeSync: () => calls.push('close'),
    renameSync: () => { throw new Error('rename boom'); },
    unlinkSync: () => calls.push('unlink'),
  };
  assert.throws(() => A.writeFileAtomicSync(path.join(ROOT, 'tests', 'x.tmp'), 'x', { fsImpl: fakeFs }), /rename boom/);
  assert.deepStrictEqual(calls, ['write', 'fsync', 'close', 'unlink'], '失败时必须清理临时文件后再抛错');
  ok('原子写失败路径会清理临时文件');
}

for (const rel of FILES) {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  // 必须是「调用」而不只是 import 或注释里提到名字
  assert.match(src, /writeFileAtomicSync\(/, `${rel} 应调用 writeFileAtomicSync`);
  // 这几处本来自己拼 .tmp 的写盘已全部收进 helper；再出现 .tmp 就说明有人绕回去了
  assert.doesNotMatch(src, /\.tmp/, `${rel} 不应再自行拼临时文件名`);
  ok(`${rel} 的写盘走原子写`);
}

console.log(`\n配置原子写守卫测试 ${pass} 项通过 ✅`);
