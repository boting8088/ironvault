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

console.log(`\n仓库/工具守卫测试 ${pass} 项通过 ✅`);