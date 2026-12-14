// 批A 守卫：仓库发布卫生（private/prepare）+ genPassword 大长度不挂死
// #57 误发布防线；#58 --omit=dev 安装不得被 husky 缺失打断；#54 randomIntBelow(max>256) 死循环
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
assert.strictEqual(pkg.private, true, '密码库仓库必须 private:true，防误 npm publish');
ok('package.json private:true');

assert.ok(!/^husky$/.test(pkg.scripts.prepare || ''), 'prepare 不得裸调 husky（--omit=dev 时缺失会打断安装）');
assert.match(pkg.scripts.prepare || '', /husky/, 'prepare 仍应安装 husky 钩子');
ok('prepare 对 husky 缺失容错');

const U = await import(pathToFileURL(path.join(ROOT, 'src', 'util.js')).href);
// len>256 时 Fisher-Yates 的 randomIntBelow(i+1) 会超过单字节拒绝采样上界；
// 修复前 limit=0 → while(b>=0) 恒真 → 进程挂死。timeout 杀掉即红。
const long = U.genPassword(300);
assert.strictEqual(long.length, 300);
assert.match(long, /[a-z]/);
assert.match(long, /[A-Z]/);
assert.match(long, /[0-9]/);
assert.match(long, /[!@#$%^&*()\-_=+\[\]{};:,.?]/);
const noSym = U.genPassword(260, false);
assert.strictEqual(noSym.length, 260);
assert.doesNotMatch(noSym, /[!@#$%^&*()\-_=+\[\]{};:,.?]/);
ok('genPassword len>256 不挂死且复杂度保持');

// 测试隔离守卫：引用 CLI/host/engine/quick-unlock 的测试必须隔离 Quick Unlock 路径。
// 否则解锁路径会读写真实 config/quick-unlock-*.json：host 的 unlock 走
// allowQuickUnlockSetup，会用测试库密钥覆盖真实缓存，真实库随后按盐不匹配删缓存
// （2026-12-12 实测：策略被打回 enabled=false、密封缓存消失）。
{
  const testsDir = path.join(ROOT, 'tests');
  const offenders = [];
  for (const f of fs.readdirSync(testsDir)) {
    if (!f.endsWith('.mjs')) continue;
    const src = fs.readFileSync(path.join(testsDir, f), 'utf8');
    const usesQ = /pathToFileURL\(path\.join\(ROOT,[^)]*(cli|native-host|engine|quick-unlock)\.js/.test(src)
      || /spawn(?:Sync)?\(process\.execPath,\s*\[path\.join\(ROOT,[^\]]*(cli|native-host)\.js/.test(src);
    if (!usesQ) continue;
    // 两种合规写法：env 重定向（子进程）或 e2e 的"临时挪走真实文件"
    const isolated = /IV_QUICK_UNLOCK_POLICY_PATH/.test(src) || /\.e2e-stash/.test(src);
    if (!isolated) offenders.push(f);
  }
  assert.deepStrictEqual(offenders, [], '以下测试未隔离 Quick Unlock 路径：' + offenders.join(', '));
  ok('测试隔离守卫：引用 CLI/host/engine 的测试都隔离了 Quick Unlock 路径');
}

console.log(`\n仓库/工具守卫测试 ${pass} 项通过 ✅`);