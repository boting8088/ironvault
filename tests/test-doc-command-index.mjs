import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const pkgText = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
const pkg = JSON.parse(pkgText);
const failures = [];

const check = (name, fn) => {
  try {
    fn();
    console.log('  ✓', name);
  } catch (error) {
    failures.push(`${name}: ${error.message}`);
    console.error('  ✗', name);
  }
};

check('CLI 帮助索引覆盖 export --force 和 type --target-hwnd', () => {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'help'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /export <文件> \[--json\] \[--force\]/);
  assert.match(result.stdout, /type <关键词\/ID> \[--dry-run\] \[--target-hwnd N\] \[--seq 序列\] \[--backend keys\|paste\]/);
});

check('package.json scripts 没有重复键', () => {
  const start = pkgText.indexOf('"scripts": {');
  assert.ok(start >= 0, '未找到 scripts 对象');
  const end = pkgText.indexOf('\n  },', start);
  assert.ok(end > start, '未找到 scripts 对象结束位置');
  const scriptsText = pkgText.slice(start, end);
  const keys = [...scriptsText.matchAll(/^\s*"([^"]+)"\s*:/gm)].map((match) => match[1]);
  const duplicates = [...new Set(keys.filter((key, index) => keys.indexOf(key) !== index))].sort();
  assert.deepStrictEqual(duplicates, [], `重复脚本键: ${duplicates.join(', ')}`);
});

check('README 测试命令索引与 package.json test:* 完全一致', () => {
  const start = readme.indexOf('## 测试');
  const end = readme.indexOf('\n## ', start + 1);
  assert.ok(start >= 0 && end > start, '未找到 README 测试章节');
  const section = readme.slice(start, end);
  const documented = [...section.matchAll(/npm run (test:[a-z0-9-]+)/g)].map((match) => match[1]);
  const actual = Object.keys(pkg.scripts).filter((name) => name.startsWith('test:'));
  assert.deepStrictEqual([...new Set(documented)].sort(), actual.sort());
});

check('README 的 npm test 套件数量与命令链一致', () => {
  const count = pkg.scripts.test.split('&&').filter((command) => command.trim().startsWith('node tests/')).length;
  const match = readme.match(/npm test\s+# 运行全部 (\d+) 个套件/);
  assert.ok(match, 'README 未声明 npm test 套件数量');
  assert.strictEqual(Number(match[1]), count);
});

check('README 目录树的 src 文件清单与实际一致', () => {
  const start = readme.indexOf('## 目录结构');
  const end = readme.indexOf('\n---', start + 1);
  assert.ok(start >= 0 && end > start, '未找到 README 目录结构章节');
  const section = readme.slice(start, end);
  const srcStart = section.indexOf('├── src/');
  const srcEnd = section.indexOf('├── extension/');
  assert.ok(srcStart >= 0 && srcEnd > srcStart, '未找到 README src 目录块');
  const srcBlock = section.slice(srcStart, srcEnd);
  const documented = [...srcBlock.matchAll(/[├└]──\s+([\w-]+\.js)\s+#/g)].map((match) => match[1]);
  const actual = fs.readdirSync(path.join(ROOT, 'src')).filter((name) => name.endsWith('.js'));
  assert.deepStrictEqual(documented.sort(), actual.sort());
});

if (failures.length > 0) {
  console.error(`\n文档与命令索引检查 ${failures.length} 项失败：`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exitCode = 1;
} else {
  console.log('\n文档与命令索引检查全部通过');
}
