// 剪贴板自动清空的判定：只有「当前文本 == 我们复制的那段」才清。
// 关键回归：剪贴板里是图片/文件列表时 Get-Clipboard 返回空串，
// 旧逻辑 `!cur || cur === text` 会把它当成「内容未变」，直接抹掉用户刚复制的图片。
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const U = await import(pathToFileURL(path.join(ROOT, 'src', 'util.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ① 非文本剪贴板（读成空串）不得清空
assert.strictEqual(U.shouldClearClipboard('', 'MySecret!1'), false, '剪贴板无文本（图片/文件）时不应清空');

// ② 仍是我们复制的密码 → 清空
assert.strictEqual(U.shouldClearClipboard('MySecret!1', 'MySecret!1'), true);

// ③ 用户已复制别的内容 → 不清
assert.strictEqual(U.shouldClearClipboard('something else', 'MySecret!1'), false);

// ④ 密码本身含首尾空白时，按 trim 后的值比较
assert.strictEqual(U.shouldClearClipboard('pw', '  pw  '), true);

ok('剪贴板清空判定：非文本不清、相同才清、已改不清');

console.log(`\n剪贴板守卫测试 ${pass} 项通过 ✅`);
