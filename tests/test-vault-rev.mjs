// vault 乐观锁（rev）：并发写入必须 fail-closed，不能静默覆盖对方刚写的内容。
// 判据：①新建库写 rev=1；②解锁返回 rev；③正常写入 rev 递增且返回新值；
// ④用过期 rev 写入被拒（REV_CONFLICT）且文件不变；⑤老库无 rev 视为 0、写入后变 1。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-vault-rev-'));
const VAULT = path.join(tmp, 'vault.enc');
process.env.IV_VAULT_PATH = VAULT;
process.env.IV_LOG_DIR = path.join(tmp, 'logs');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const V = await import(pathToFileURL(path.join(ROOT, 'src', 'vault.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };
const PW = 'rev-test-master-pw';
const readRev = () => JSON.parse(fs.readFileSync(VAULT, 'utf8')).rev;

// ── ① 新建库带 rev=1 ──
await V.createVault(PW);
assert.strictEqual(readRev(), 1, '新建库应写 rev=1');
ok('新建库写 rev=1');

// ── ② 解锁返回 rev ③ 正常写入递增 ──
{
  const u = await V.unlockVaultWithKey(PW);
  assert.strictEqual(u.rev, 1, '解锁应返回文件里的 rev');
  const nextRev = await V.saveEntriesAtomic(u.salt, u.aesKey, [...u.entries, { id: 'a', title: 'A', password: 'p' }], u.rev);
  assert.strictEqual(readRev(), 2, '写入后 rev 应递增');
  assert.strictEqual(nextRev, 2, '写入应返回新的 rev');
  ok('解锁返回 rev，写入后递增');
}

// ── ④ 过期 rev 写入被拒，且文件不变 ──
{
  const u = await V.unlockVaultWithKey(PW); // rev=2
  assert.strictEqual(u.rev, 2);
  // 模拟另一个进程先写成功
  await V.saveEntriesAtomic(u.salt, u.aesKey, [...u.entries, { id: 'b', title: 'B', password: 'q' }], u.rev);
  assert.strictEqual(readRev(), 3);
  // 拿着旧 rev=2 的调用方再写（模拟 iv edit 用了过期快照）
  await assert.rejects(
    () => V.saveEntriesAtomic(u.salt, u.aesKey, u.entries, 2),
    (e) => e.code === 'REV_CONFLICT',
    '过期 rev 必须被拒绝'
  );
  assert.strictEqual(readRev(), 3, '冲突时不得写盘');
  const onDisk = JSON.parse(fs.readFileSync(VAULT, 'utf8'));
  assert.strictEqual(onDisk.rev, 3);
  ok('过期 rev 被拒且文件不变');
}

// ── ⑤ 老库没有 rev 字段：视为 0，写入后变 1 ──
{
  const doc = JSON.parse(fs.readFileSync(VAULT, 'utf8'));
  delete doc.rev;
  fs.writeFileSync(VAULT, JSON.stringify(doc, null, 2));
  const u = await V.unlockVaultWithKey(PW);
  assert.strictEqual(u.rev, 0, '无 rev 字段的老库应视为 0');
  await V.saveEntriesAtomic(u.salt, u.aesKey, u.entries, 0);
  assert.strictEqual(readRev(), 1, '老库首次写入应写 rev=1');
  ok('老库无 rev 兼容，首次写入写 1');
}

// ── ⑥ 密码路径 saveEntries 也要校验 rev ──
{
  const u = await V.unlockVaultWithKey(PW); // rev=1
  await V.saveEntries(PW, u.entries, null, u.rev); // 成功 → rev=2
  assert.strictEqual(readRev(), 2);
  await assert.rejects(
    () => V.saveEntries(PW, u.entries, null, 1),
    (e) => e.code === 'REV_CONFLICT',
    'saveEntries 同样要拒绝过期 rev'
  );
  ok('saveEntries 校验 rev');
}

// ── ⑦ 破坏性整体重写（换密 / 启用第二因素）也必须校验 expectedRev ──
{
  const u = await V.unlockVaultWithKey(PW);
  await V.saveEntriesAtomic(u.salt, u.aesKey, u.entries, u.rev); // 模拟另一进程先写
  await assert.rejects(
    () => V.changeMasterPassword(PW, 'new-master-pw-2', null, u.rev),
    (e) => e.code === 'REV_CONFLICT',
    '换密必须拒绝过期 rev'
  );
  await V.unlockVaultWithKey(PW); // 换密未生效，旧密码仍可解锁
  ok('换密校验 expectedRev');

  const b = await V.unlockVaultWithKey(PW);
  await V.saveEntriesAtomic(b.salt, b.aesKey, b.entries, b.rev); // 再模拟一次外部写
  await assert.rejects(
    () => V.enableSecondFactor(PW, Buffer.alloc(32, 7), b.rev),
    (e) => e.code === 'REV_CONFLICT',
    '启用第二因素必须拒绝过期 rev'
  );
  ok('启用第二因素校验 expectedRev');
}

// ── ⑧ 库文件被删除后保存必须 fail-closed，不得凭空重建 v1 ──
{
  const u = await V.unlockVaultWithKey(PW);
  fs.rmSync(VAULT);
  await assert.rejects(
    () => V.saveEntriesAtomic(u.salt, u.aesKey, u.entries),
    (e) => e.code === 'VAULT_NOT_FOUND',
    '库文件消失时必须拒绝重建'
  );
  assert.strictEqual(fs.existsSync(VAULT), false, '不得凭空重建库文件');
  ok('库文件消失时保存被拒绝');
}

console.log(`\nvault rev 乐观锁测试 ${pass} 项通过 ✅`);
