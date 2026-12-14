// 批C 守卫：落盘耐久与 ACL 窗口（#20/#26/#27）。
// ①原子写：rename 失败也必须清理临时文件（临时文件里是完整密文）；
// ②原子写：rename 之前必须能给临时文件收紧 ACL（创建即收紧，不留窗口）；
// ③恢复包：写失败不得留下半截文件（否则每次重试都报"已存在"）；
// ④恢复包：拒绝覆盖已存在文件（正对照）；
// ⑤恢复包：写成功即收紧 ACL（等同第二因素的明文秘密）。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-durable-'));

const { writeFileAtomicSync } = await import(pathToFileURL(path.join(ROOT, 'src', 'atomic-write.js')).href);
const SF = await import(pathToFileURL(path.join(ROOT, 'src', 'second-factor.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ── ① rename 失败必须清理临时文件 ──
{
  let opened = '';
  const unlinked = [];
  const fakeFs = {
    openSync(p) { opened = p; return 7; },
    writeFileSync() {},
    fsyncSync() {},
    closeSync() {},
    renameSync() { throw Object.assign(new Error('EPERM: 目标被占用'), { code: 'EPERM' }); },
    unlinkSync(p) { unlinked.push(p); },
  };
  assert.throws(
    () => writeFileAtomicSync(path.join(tmp, 'x.json'), 'secret', { fsImpl: fakeFs }),
    /EPERM/
  );
  assert.deepStrictEqual(unlinked, [opened], 'rename 失败必须清理临时文件（否则残留完整密文）');
  ok('原子写 rename 失败清理临时文件');
}

// ── ② rename 之前可对临时文件收紧 ACL ──
{
  const calls = [];
  let opened = '';
  const fakeFs = {
    openSync(p) { opened = p; calls.push('open'); return 7; },
    writeFileSync() { calls.push('write'); },
    fsyncSync() { calls.push('fsync'); },
    closeSync() { calls.push('close'); },
    renameSync() { calls.push('rename'); },
    unlinkSync() { calls.push('unlink'); },
  };
  writeFileAtomicSync(path.join(tmp, 'y.json'), 'v', {
    fsImpl: fakeFs,
    beforeRename: (p) => { calls.push('acl'); assert.strictEqual(p, opened, 'ACL 必须作用于临时文件'); },
  });
  assert.ok(calls.includes('acl'), '必须提供 rename 前的 ACL 钩子');
  assert.ok(
    calls.indexOf('acl') < calls.indexOf('rename'),
    'ACL 必须先于 rename 生效（创建即收紧，不留窗口）'
  );
  ok('原子写支持 rename 前收紧临时文件 ACL');
}

// ── ③ 恢复包写失败不得留下半截文件 ──
{
  const target = path.join(tmp, 'kit.txt');
  const failingFs = {
    mkdirSync() {},
    openSync() { return 5; },
    writeFileSync() { throw new Error('ENOSPC: 磁盘空间不足'); },
    fsyncSync() {},
    closeSync() {},
    unlinkSync(p) { try { fs.unlinkSync(p); } catch { /* 不存在 */ } },
  };
  assert.throws(() => SF.writeRecoveryKit(target, Buffer.alloc(32), { fsImpl: failingFs }), /ENOSPC/);
  assert.strictEqual(fs.existsSync(target), false, '写失败不得留下半截恢复包（否则重试永远报已存在）');
  ok('恢复包写失败不留半截文件');
}

// ── ④ 恢复包拒绝覆盖已存在文件（正对照）──
{
  const target = path.join(tmp, 'kit2.txt');
  SF.writeRecoveryKit(target, Buffer.alloc(32, 7));
  const before = fs.readFileSync(target, 'utf8');
  assert.throws(() => SF.writeRecoveryKit(target, Buffer.alloc(32, 8)), /已存在/);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), before, '已存在的恢复包不得被覆盖');
  ok('恢复包拒绝覆盖已存在文件');
}

// ── ⑤ 恢复包写成功即收紧 ACL ──
{
  const target = path.join(tmp, 'kit3.txt');
  const aclCalls = [];
  SF.writeRecoveryKit(target, Buffer.alloc(32, 3), {
    acl: (p) => { aclCalls.push(p); return { ok: true, skipped: false, error: '' }; },
  });
  assert.deepStrictEqual(aclCalls, [target], '恢复包（等同第二因素明文）必须在返回前收紧 ACL');
  ok('恢复包写成功收紧 ACL');
}

// ── ⑥ config-store 的备份文件不得用 copyFileSync（非原子，中断即毁唯一备份）──
{
  const src = fs.readFileSync(path.join(ROOT, 'src', 'config-store.js'), 'utf8');
  assert.doesNotMatch(src, /copyFileSync\(/, '备份文件必须走原子写（writeFileAtomicSync）');
  ok('config-store 备份走原子写');
}

console.log(`\n落盘耐久守卫测试 ${pass} 项通过 ✅`);