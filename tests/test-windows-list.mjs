// iv windows 契约与负向：
// ①可见且有标题的顶层窗口列表（EnumWindows + IsWindowVisible + GetWindowTextLength>0），
//   字段 hwnd/pid/proc/title，支持 --json；②过滤词无命中必须 0 行、退出码 0、不报错
//   （--json 时为 []，不是 null/报错）；③帮助里有 windows；④PS 片段不得含中文标识符
//   （PS 5.1 按 GBK 解析无 BOM 脚本会把中文标识符拆坏）。
// 注意：本机无可见窗口时列表为空属正常，此时仍断言结构合法并显式打印，不静默跳过。
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
const src = fs.readFileSync(path.join(ROOT, 'src', 'util.js'), 'utf8');

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ── ① 脚本层契约 ──
assert.match(src, /EnumWindows/, '必须用 EnumWindows 枚举顶层窗口');
assert.match(src, /IsWindowVisible/, '必须过滤不可见窗口');
assert.match(src, /GetWindowTextLength/, '必须过滤无标题窗口');
assert.match(src, /GetWindowThreadProcessId/, '必须取 PID 以解析进程名');
{
  const m = src.match(/const PS_WINDOWS_LIST_SCRIPT = \[([\s\S]*?)\]\.join\('\\n'\);/)
    || src.match(/const PS_WINDOW_LIST_CSHA =([\s\S]*?);\n/);
  assert.ok(m, '应能定位窗口枚举脚本常量');
  const body = m[1];
  assert.ok(!/[\u4e00-\u9fff]/.test(body.replace(/\/\/[^\n]*/g, '')), 'PS 脚本正文不得含中文（GBK 解析会拆坏标识符；中文标签放 Node 侧）');
}
ok('脚本层契约：EnumWindows/可见/有标题过滤/PID/无中文标识符');

// ── ② 命令存在且 --json 结构合法 ──
{
  const r = spawnSync(process.execPath, [CLI, 'windows', '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
  assert.strictEqual(r.status, 0, 'iv windows --json 应成功：' + (r.stderr || '').slice(0, 300));
  const arr = JSON.parse(r.stdout);
  assert.ok(Array.isArray(arr), '--json 必须是数组');
  for (const it of arr) {
    for (const k of ['hwnd', 'pid', 'proc', 'title']) assert.ok(k in it, '缺少字段 ' + k);
    assert.ok(typeof it.hwnd === 'number' && it.hwnd > 0, 'hwnd 应为正整数');
    assert.ok(typeof it.pid === 'number' && it.pid > 0, 'pid 应为正整数');
    assert.ok(typeof it.proc === 'string' && it.proc.length > 0, 'proc 应为非空字符串');
    assert.ok(typeof it.title === 'string', 'title 应为字符串');
  }
  console.log(arr.length ? `  （本轮可见窗口 ${arr.length} 条）` : '  - 本轮无可见窗口，仅断言空数组结构合法（非静默跳过）');
}
ok('iv windows --json 输出结构合法');

// ── ③ 负向：过滤无命中必须 0 行且不报错 ──
{
  const r = spawnSync(process.execPath, [CLI, 'windows', 'zzz_no_such_window_zzz'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
  assert.strictEqual(r.status, 0, '无命中不应非零退出');
  const t = String(r.stdout || '').trim();
  // printTable 对空表打印「（空）」是既有约定；关键是没有数据行
  assert.ok(t === '' || t === '（空）', '无命中时不得有数据行（允许「（空）」提示），实际: ' + JSON.stringify(t));
  assert.strictEqual(String(r.stderr || '').trim(), '', '无命中不应向 stderr 报错');
  const j = spawnSync(process.execPath, [CLI, 'windows', 'zzz_no_such_window_zzz', '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
  assert.strictEqual(j.status, 0);
  assert.deepStrictEqual(JSON.parse(j.stdout), [], '无命中时 --json 必须是 []');
}
ok('负向：无命中 0 行 / [] / 退出码 0，不报错');

// ── ④ 帮助与平台守卫 ──
{
  const h = spawnSync(process.execPath, [CLI, 'help'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
  assert.match(h.stdout, /windows/i, '帮助里应有 windows 命令');
  const cliSrc = fs.readFileSync(CLI, 'utf8');
  assert.match(cliSrc, /case 'windows'/, 'cli.js 需有 windows 分支');
  assert.match(src, /仅 Windows 支持/, '非 Windows 必须明确失败，不得静默返回空列表');
}
ok('帮助含 windows，非 Windows 明确失败');

console.log(`\niv windows 契约测试 ${pass} 项通过 ✅`);
