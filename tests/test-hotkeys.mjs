// iv hotkeys：查询 AutoHotkey 实际加载的脚本与已配置热键。
// 解析器用内联样本；CLI 用仓库内 assets/hotkey.ahk，不触碰保险库。
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
const REPO_HOTKEY = path.join(ROOT, 'assets', 'hotkey.ahk');

const HK = await import(pathToFileURL(path.join(ROOT, 'src', 'hotkeys.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], {
  cwd: ROOT,
  encoding: 'utf8',
  timeout: 30000,
});

// ① 解析：只收热键行，跳过注释/指令/空行，保留行号与动作
{
  const sample = [
    '\uFEFF; ^!x::NotAHotkey()',
    '',
    '^!g::TypeEntry("github")',
    '^!m::TypeEntry("gmail")  ; 行尾注释',
    'var := "a::b"',
    'Send, foo::bar',
    '#IfWinActive ahk_exe chrome.exe',
    '~*^a::MsgBox, hi',
  ].join('\n');
  const got = HK.parseAhkHotkeys(sample);
  assert.deepStrictEqual(got.map((h) => h.hotkey), ['^!g', '^!m', '~*^a']);
  assert.strictEqual(got[0].line, 3);
  assert.strictEqual(got[0].action, 'TypeEntry("github")');
  assert.match(got[1].action, /TypeEntry\("gmail"\)/);
  ok('解析热键行并跳过注释/指令');
}

// ② 按键格式化：AHK 修饰符转人类可读
{
  assert.strictEqual(HK.formatAhkHotkey('^!g'), 'Ctrl+Alt+G');
  assert.strictEqual(HK.formatAhkHotkey('#+s'), 'Win+Shift+S');
  assert.strictEqual(HK.formatAhkHotkey('g'), 'g');
  ok('AHK 热键写法转按键名');
}

// ③ 仓库 hotkey.ahk 能解析出 github/gmail 两条映射
{
  const parsed = HK.parseAhkHotkeys(fs.readFileSync(REPO_HOTKEY, 'utf8'));
  assert.ok(parsed.length >= 2);
  assert.ok(parsed.some((h) => h.hotkey === '^!g' && /github/.test(h.action)));
  assert.ok(parsed.some((h) => h.hotkey === '^!m' && /gmail/.test(h.action)));
  ok('仓库 hotkey.ahk 解析出 github/gmail');
}

// ④ 项目扫描包含 assets/hotkey.ahk
{
  const files = HK.findAhkFiles(ROOT).map((f) => path.resolve(f));
  assert.ok(files.includes(path.resolve(REPO_HOTKEY)), '扫描结果应包含 assets/hotkey.ahk');
  ok('项目 .ahk 扫描包含 hotkey.ahk');
}

// ⑤ CLI --file --json：输出文件路径与热键，且不要求解锁
{
  const r = runCli(['hotkeys', '--file', REPO_HOTKEY, '--json']);
  assert.strictEqual(r.status, 0, r.stderr || r.stdout);
  const data = JSON.parse(r.stdout);
  assert.ok(Array.isArray(data.files));
  const file = data.files.find((f) => path.resolve(f.path) === path.resolve(REPO_HOTKEY));
  assert.ok(file, '应返回指定文件');
  assert.ok(file.hotkeys.some((h) => h.hotkey === '^!g' && /github/.test(h.action)));
  assert.ok(file.hotkeys.some((h) => h.human === 'Ctrl+Alt+G'));
  ok('CLI --file --json 返回热键');
}

// ⑥ 不存在的文件：非零退出且给出明确错误
{
  const missing = path.join(ROOT, 'assets', '__no_such_hotkey__.ahk');
  const r = runCli(['hotkeys', '--file', missing, '--json']);
  assert.notStrictEqual(r.status, 0, '缺失文件必须非零退出');
  assert.match((r.stderr || '') + (r.stdout || ''), /不存在|读取热键文件失败/);
  ok('CLI 缺失文件非零退出');
}

// ⑦ help 列出 hotkeys
{
  const r = runCli(['help']);
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /hotkeys/);
  ok('help 包含 hotkeys');
}

// ⑧ 仓库自带 AHK 运行时、许可证、源码与启动器
{
  const ahkDir = path.join(ROOT, 'bin', 'autohotkey-v1');
  const exe = path.join(ahkDir, 'AutoHotkeyU64.exe');
  const license = path.join(ahkDir, 'license.txt');
  const sourceZip = path.join(ahkDir, 'AutoHotkey_1.1.37.02_Source.zip');
  const sourceMd = path.join(ahkDir, 'SOURCE.md');
  const launcher = path.join(ROOT, 'bin', 'autohotkey.cmd');

  const sha256 = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex').toUpperCase();
  assert.ok(fs.existsSync(exe), '应自带 AutoHotkeyU64.exe');
  assert.strictEqual(fs.readFileSync(exe).subarray(0, 2).toString(), 'MZ');
  assert.strictEqual(sha256(exe), 'EFFDEA83C6B7A1DC2CE9E9D40E91DFD59BED9FCBD580903423648B7CA97D9696');
  assert.match(fs.readFileSync(license, 'utf8'), /GNU GENERAL PUBLIC LICENSE/);
  assert.strictEqual(sha256(license), 'B27C1A7C92686E47F8740850AD24877A50BE23FD3DBD44EDEE50AC1223135E38');
  assert.strictEqual(fs.readFileSync(sourceZip).subarray(0, 2).toString(), 'PK');
  assert.strictEqual(sha256(sourceZip), '2B1D94E5D9B94B6A6DC3A2565BC65E74FEF93AC2C34BB57FE182FFB4AB20FE92');
  assert.ok(fs.statSync(sourceZip).size > 1_000_000, '源码包应完整');
  assert.match(fs.readFileSync(sourceMd, 'utf8'), /1\.1\.37\.02/);
  assert.match(fs.readFileSync(sourceMd, 'utf8'), /AutoHotkey\/AutoHotkey/);

  assert.ok(fs.existsSync(launcher), '应自带 bin\\autohotkey.cmd');
  const cmd = fs.readFileSync(launcher, 'utf8');
  assert.ok(cmd.includes('\r\n'), '启动器必须保持 CRLF');
  assert.match(cmd, /autohotkey-v1\\AutoHotkeyU64\.exe/i);
  assert.match(cmd, /assets\\hotkey\.ahk/i);
  ok('仓库自带 AHK 运行时、许可证、源码与启动器');
}

// ⑨ AHK 脚本内的相对路径必须带前导分隔符，且按 AHK 的「字符串拼接」语义解析后
// 指向真实存在的文件。两个真实缺陷（2026-11-18）：
//  a) 写入时反斜杠被转义吃掉 → "..srccli.js"；
//  b) 只补内部反斜杠仍错：A_ScriptDir 不带尾部分隔符，"..\config\x" 拼出
//     "assets..\config\x" —— 这是名为 assets.. 的字面目录，不是父级跳转，
//     FileExist 判否 → LoadHotkeyMap 直接 return → 热键全不注册。
// 注意：不能用 path.resolve 校验（它对缺失分隔符容错，会假绿），必须模拟拼接。
{
  const src = fs.readFileSync(REPO_HOTKEY, 'utf8');
  assert.strictEqual(src.charCodeAt(0), 0xFEFF, 'hotkey.ahk 必须 UTF-8 with BOM（AHK v1 中文注释）');
  const cmdLit = (src.match(/VAULT_CMD\s*:=\s*A_ScriptDir\s+"([^"]+)"/) || [])[1];
  const mapLit = (src.match(/MAP_FILE\s*:=\s*A_ScriptDir\s+"([^"]+)"/) || [])[1];
  assert.ok(cmdLit, '未找到 VAULT_CMD 赋值');
  assert.ok(mapLit, '未找到 MAP_FILE 赋值');
  const assetsDir = path.dirname(REPO_HOTKEY);
  for (const [name, lit, want] of [
    ['VAULT_CMD', cmdLit, path.join(ROOT, 'src', 'cli.js')],
    ['MAP_FILE', mapLit, path.join(ROOT, 'config', 'hotkeys.txt')],
  ]) {
    assert.match(lit, /^[\\/]/, `${name} 必须以分隔符开头（A_ScriptDir 无尾部分隔符，否则拼出 assets.. 字面目录）`);
    assert.match(lit, /[\\/]src[\\/]|[\\/]config[\\/]/, `${name} 内部目录分隔符不能缺失`);
    // 模拟 AHK 的纯字符串拼接，再规范化；不得依赖 path.resolve 的容错
    const joined = path.normalize(assetsDir + lit);
    assert.strictEqual(joined, want, `${name} 拼接后应等于 ${want}，实际 ${joined}`);
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'src', 'cli.js')), 'VAULT_CMD 目标必须真实存在');
  ok('AHK 相对路径带前导分隔符且按拼接语义解析正确');
}

console.log(`\nhotkeys 查询测试 ${pass} 项通过 ✅`);
