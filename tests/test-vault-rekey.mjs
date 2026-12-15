// 换密（passwd）测试：正确性、旧密码失效、宿主旧密钥落盘守卫、CLI 管道换密。
// 使用临时 vault.enc 隔离，绝不碰真实 data/。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iv-rekey-test-'));
const VAULT_PATH = path.join(tmp, 'vault.enc');
process.env.IV_VAULT_PATH = VAULT_PATH;
process.env.IV_LOG_DIR = path.join(tmp, 'logs');
// 换密会改变盐：未隔离时 engine/Q 会把真实缓存判为 STALE 并删除
process.env.IV_QUICK_UNLOCK_POLICY_PATH = path.join(tmp, 'quick-unlock-policy.json');
process.env.IV_QUICK_UNLOCK_CACHE_PATH = path.join(tmp, 'quick-unlock-cache.json');
fs.rmSync(VAULT_PATH, { force: true });
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const V = await import(pathToFileURL(path.join(ROOT, 'src/vault.js')).href);
const E = await import(pathToFileURL(path.join(ROOT, 'src/engine.js')).href);
const cfg = await import(pathToFileURL(path.join(ROOT, 'src/config.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

const OLD = 'rekey-old-pw';
const NEW = 'rekey-new-pw';
const NEW2 = 'rekey-newer-pw';
const CLI_PW = 'rekey-cli-pw';

function runCli(cmd, input) {
  return spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), cmd], {
    cwd: ROOT,
    input,
    env: { ...process.env, IV_VAULT_PATH: VAULT_PATH, IV_LOG_DIR: path.join(tmp, 'logs') },
    encoding: 'utf8',
    timeout: 120000,
  });
}

// ── 准备隔离测试库（2 条，分属两个域名）──
await V.createVault(OLD);
{
  const eng = E.createEngine();
  await eng.unlock(OLD);
  await eng.add({ title: 'github', username: 'me', passwordForEntry: 'p1', url: 'https://github.com' });
  await eng.add({ title: 'gitlab', username: 'me', passwordForEntry: 'p2', url: 'https://gitlab.com/x' });
  eng.lock();
}
ok('准备隔离测试库（2 条）');

// ── 旧密码错误：拒绝且不得改库 ──
{
  const before = fs.readFileSync(VAULT_PATH, 'utf8');
  let threw = false;
  try { await V.changeMasterPassword('wrong-old', NEW); } catch { threw = true; }
  assert.ok(threw, '旧密码错误应拒绝换密');
  assert.strictEqual(fs.readFileSync(VAULT_PATH, 'utf8'), before, '换密失败不得改动保险库');
  ok('旧密码错误：拒绝且不落盘');
}

// ── 换密成功：salt/KDF 更新、条目与域名索引保留、旧密码失效 ──
{
  const before = JSON.parse(fs.readFileSync(VAULT_PATH, 'utf8'));
  const count = await V.changeMasterPassword(OLD, NEW);
  assert.strictEqual(count, 2, '应返回整体重加密的条目数');

  const after = JSON.parse(fs.readFileSync(VAULT_PATH, 'utf8'));
  assert.notStrictEqual(after.kdf.salt, before.kdf.salt, '换密必须更换 salt');
  assert.strictEqual(after.kdf.N, cfg.KDF.N, '应按当前全局 KDF.N 重加密');
  assert.strictEqual(after.kdf.r, cfg.KDF.r);
  assert.strictEqual(after.kdf.p, cfg.KDF.p);
  assert.deepStrictEqual([...after.domains].sort(), ['github.com', 'gitlab.com'], '明文域名索引应保留');
  // 原子写临时文件名是 `<vault>.<pid>.<rand>.tmp`；只查 `<vault>.tmp` 恒真
  const vdir = path.dirname(VAULT_PATH);
  const vbase = path.basename(VAULT_PATH);
  const tmpLeft = fs.readdirSync(vdir).filter((f) => f.startsWith(vbase + '.') && f.endsWith('.tmp'));
  assert.deepStrictEqual(tmpLeft, [], '原子写不得残留临时文件: ' + tmpLeft.join(', '));

  let oldThrew = false;
  try { await V.unlockVault(OLD); } catch { oldThrew = true; }
  assert.ok(oldThrew, '换密后旧密码必须失效');

  const entries = await V.unlockVault(NEW);
  assert.strictEqual(entries.length, 2);
  assert.strictEqual(entries.find((e) => e.title === 'github').password, 'p1');
  assert.strictEqual(entries.find((e) => e.title === 'gitlab').password, 'p2');
  ok('换密成功：salt/KDF 更新，条目与域名索引保留，旧密码失效');
}

// ── 宿主旧密钥落盘守卫：外部换密后，已解锁引擎不得覆盖新库 ──
{
  const eng = E.createEngine();
  await eng.unlock(NEW);
  await V.changeMasterPassword(NEW, NEW2); // 模拟 CLI 在扩展解锁期间换密

  let guardErr = null;
  try {
    await eng.add({ title: 'stale', username: 'x', passwordForEntry: 'p3', url: 'https://example.com' });
  } catch (e) {
    guardErr = e;
  }
  assert.ok(guardErr, '宿主用旧密钥保存应失败');
  assert.ok(/外部更改/.test(guardErr.message), '错误信息应提示主密码已在外部更改: ' + guardErr.message);
  assert.strictEqual((await V.unlockVault(NEW2)).length, 2, '被拒绝的保存不得改动磁盘库');

  eng.lock();
  await eng.unlock(NEW2);
  const added = await eng.add({ title: 'stale', username: 'x', passwordForEntry: 'p3', url: 'https://example.com' });
  assert.strictEqual(added.action, 'added', '重新解锁后应恢复写入');
  ok('宿主旧密钥落盘被拒绝；重新解锁后恢复写入');
}

// ── CLI 管道换密（passwd）与拒绝分支 ──
{
  const res = runCli('passwd', `${NEW2}\n${CLI_PW}\n${CLI_PW}\n`);
  assert.strictEqual(res.status, 0, 'CLI 换密应成功: ' + res.stderr);
  assert.ok(res.stdout.includes('主密码已更新'), 'CLI 应输出成功提示');
  assert.ok(res.stdout.includes('重新解锁'), 'CLI 应提示扩展重新解锁');
  assert.strictEqual((await V.unlockVault(CLI_PW)).length, 3);
  ok('CLI passwd 管道换密成功（3 条）');

  const same = runCli('passwd', `${CLI_PW}\n${CLI_PW}\n${CLI_PW}\n`);
  assert.notStrictEqual(same.status, 0, '新旧密码相同应失败');
  assert.ok(/不能与当前主密码相同/.test(same.stderr), '应给出相同密码错误: ' + same.stderr);
  await V.unlockVault(CLI_PW); // 原密码仍有效
  ok('CLI 拒绝新旧密码相同');

  const empty = runCli('passwd', `${CLI_PW}\n\n`);
  assert.notStrictEqual(empty.status, 0, '空新密码应失败');
  assert.ok(/不能为空/.test(empty.stderr), '应给出空密码错误: ' + empty.stderr);
  await V.unlockVault(CLI_PW);
  ok('CLI 拒绝空新密码');
}

// ── rekey 别名已移除；passwd 为唯一入口 ──
{
  const res = runCli('rekey', '');
  assert.notStrictEqual(res.status, 0, 'rekey 应作为未知命令失败');
  assert.match(res.stderr + res.stdout, /未知命令: rekey/);
  ok('rekey 别名已移除');
}

console.log(`\nrekey 测试 ${pass} 项通过 ✅`);
