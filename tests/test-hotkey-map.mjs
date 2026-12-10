// 热键映射：config/hotkeys.txt 读写、组合规范化、默认分配、冲突与清理。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iv-hotkey-map-'));
process.env.IV_HOTKEY_MAP_PATH = path.join(tmp, 'hotkeys.txt');
process.env.IV_LOG_DIR = path.join(tmp, 'logs');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const M = await import(pathToFileURL(path.join(ROOT, 'src', 'hotkey-map.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ① 组合规范化：人类写法与 AHK 写法统一
{
  assert.strictEqual(M.normalizeCombo('Ctrl+Alt+G'), '^!g');
  assert.strictEqual(M.normalizeCombo('^!g'), '^!g');
  assert.strictEqual(M.normalizeCombo('Ctrl+Alt+Shift+G'), '^!+g');
  assert.strictEqual(M.normalizeCombo('Win+G'), '#g');
  assert.strictEqual(M.normalizeCombo('Ctrl+Alt+1'), '^!1');
  assert.throws(() => M.normalizeCombo('G'), /修饰键/);
  assert.throws(() => M.normalizeCombo(''), /组合/);
  ok('组合规范化与非法输入拒绝');
}

// ② 默认分配：标题首字母优先，占用后顺延
{
  assert.strictEqual(M.assignDefaultCombo('GitHub', new Set()), '^!g');
  assert.strictEqual(M.assignDefaultCombo('GitHub', new Set(['^!g'])), '^!1');
  assert.strictEqual(M.assignDefaultCombo('1Password', new Set()), '^!1');
  const full = new Set();
  for (const c of '1234567890abcdefghijklmnopqrstuvwxyz') full.add('^!' + c);
  assert.strictEqual(M.assignDefaultCombo('GitHub', full), null);
  ok('默认组合分配与池耗尽');
}

// ③ 映射读写与清理
{
  assert.deepStrictEqual(M.readMap(), []);
  M.writeMap([
    { combo: '^!g', entryId: 'id-github' },
    { combo: '^!m', entryId: 'id-gmail' },
  ]);
  assert.deepStrictEqual(M.readMap(), [
    { combo: '^!g', entryId: 'id-github' },
    { combo: '^!m', entryId: 'id-gmail' },
  ]);
  const removed = M.prune(new Set(['id-github']));
  assert.strictEqual(removed.length, 1);
  assert.deepStrictEqual(M.readMap(), [{ combo: '^!g', entryId: 'id-github' }]);
  ok('映射读写与 prune');
}

// ④ 条目/组合删除
{
  M.writeMap([
    { combo: '^!g', entryId: 'id-github' },
    { combo: '^!m', entryId: 'id-gmail' },
  ]);
  assert.strictEqual(M.removeByEntry('id-github').length, 1);
  assert.strictEqual(M.removeByCombo('^!m').length, 1);
  assert.deepStrictEqual(M.readMap(), []);
  ok('按条目/组合删除映射');
}

console.log(`\nhotkey-map 测试 ${pass} 项通过 ✅`);
