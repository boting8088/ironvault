// 源码契约测试（这两处无法在单测里真跑，只能守住写法）：
// ① typeIntoActiveWindow 的 PowerShell 调用必须带 timeout，否则进程卡住会永久挂起；
// ② install.ps1 解析 status --json 时不得把 stderr 并进 stdout，否则任何警告都会让安装中止。
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const util = fs.readFileSync(path.join(ROOT, 'src', 'util.js'), 'utf8');
const installPs1 = fs.readFileSync(path.join(ROOT, 'bin', 'install.ps1'), 'utf8');

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ① 键入脚本的 spawnSync 必须带 timeout
{
  const idx = util.indexOf('input: PS_TYPE_SCRIPT');
  assert.ok(idx >= 0, '未找到 typeIntoActiveWindow 的 spawnSync 配置');
  // 取该调用后的一段窗口即可（不要用非贪婪 } 截断：env 对象里也有 }）
  const block = util.slice(idx, idx + 600);
  assert.match(block, /timeout:\s*\d+/, 'typeIntoActiveWindow 的 spawnSync 必须设置 timeout');
  ok('typeIntoActiveWindow 带 timeout');
}

// ② install.ps1 不得把 status --json 的 stderr 并进 stdout
{
  // 正对照：先证明确实还有 status --json 调用，否则下面的反证只是空转
  assert.match(installPs1, /status\s+--json/, '正对照失败：install.ps1 应调用 status --json');
  assert.doesNotMatch(
    installPs1,
    /status --json[^\r\n]*2>&1/,
    'install.ps1 解析 status --json 时不应使用 2>&1（stderr 警报会让 JSON 解析失败）'
  );
  ok('install.ps1 不再把 stderr 并进 status JSON');
}

// ③ popup 用错误码判断连接失败，不再靠中文文案正则
{
  const popup = fs.readFileSync(path.join(ROOT, 'extension', 'popup.js'), 'utf8');
  assert.match(popup, /HOST_DISCONNECTED/, 'popup 应用 HOST_DISCONNECTED 判断连接失败');
  assert.doesNotMatch(
    popup,
    /test\((e|err)\.message\)/,
    'popup 不应再用正则匹配错误文案做分支'
  );
  // 只查 .test(message) 太窄：===/includes/startsWith/indexOf 同样是"按文案分支"
  assert.doesNotMatch(
    popup,
    /\.message\s*(===|!==|==|!=|\.includes\(|\.startsWith\(|\.indexOf\()/,
    'popup 不得用错误文案做任何比较/包含判断（应按 code 分支）'
  );
  ok('popup 按错误码分支，不再匹配中文文案');
}

// ③ stress-test-fill 的运行横幅不得打印真实目标地址
{
  const stress = fs.readFileSync(path.join(ROOT, 'tests', 'stress-test-fill.mjs'), 'utf8');
  assert.doesNotMatch(
    stress,
    /目标:\s*\$\{TARGET\}/,
    'stress-test-fill 不应把目标 URL 打到控制台'
  );
  ok('stress-test-fill 不打印目标地址');
}

// ④ 错误码必须穿过 background 与 popup 的 bg()，不能在中途丢
{
  const bg = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
  const popup = fs.readFileSync(path.join(ROOT, 'extension', 'popup.js'), 'utf8');
  assert.doesNotMatch(
    bg,
    /sendResponse\(\{\s*ok:\s*false,\s*error:\s*e\.message\s*\}\)/,
    'background 不应再用不带 code 的错误响应（会丢掉 rpc 传来的错误码）'
  );
  assert.match(bg, /e\.code/, 'background 的错误响应应带上 e.code');
  assert.match(popup, /resp\.code/, 'popup 的 bg() 应把响应里的 code 挂到 Error 上');
  ok('错误码贯穿 background 与 popup');
}

// ⑤ FILL_FRAME 的域名判断必须与 autoFill 一致（只允许目标域及其子域），
//    LOCK 失败不能谎报成功
{
  const bg = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
  assert.doesNotMatch(
    bg,
    /domainsRelated\(host,\s*st\.domain\)/,
    'FILL_FRAME 不应使用对称域名关系（会允许父域 frame 接收子域条目的凭据）'
  );
  assert.match(bg, /hostWithin\(host,\s*st\.domain\)/, 'FILL_FRAME 应使用单向包含判断');
  assert.match(bg, /LOCK_FAILED/, 'LOCK 失败应返回明确的错误码，而不是 ok:true');
  ok('FILL_FRAME 用单向域名判断、LOCK 失败不谎报成功');
}

// ⑥ 捕获/暂存的错误路径必须回响应；CAPTURE_NAV_RESULT 必须在解密成功后才删暂存
{
  const bg = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
  assert.match(
    bg,
    /case 'CAPTURE':[\s\S]{0,500}?\.catch\(\(e\) => sendResponse\?\.\(failResp\(e\)\)\)/,
    'CAPTURE 失败必须 sendResponse(failResp(e))，不能静默拒绝'
  );
  assert.match(
    bg,
    /case 'CAPTURE_STASH':[\s\S]{0,1600}?\.catch\(\(e\) => sendResponse\?\.\(failResp\(e\)\)\)/,
    'CAPTURE_STASH 失败必须回响应'
  );
  const nav = bg.slice(bg.indexOf("case 'CAPTURE_NAV_RESULT'"), bg.indexOf("case 'FILL_FRAME'"));
  assert.match(
    nav,
    /const pw = await decryptCapture\(stash\.encPassword\);[\s\S]{0,500}?await enqueueCapture\([\s\S]{0,500}?delete captureStashes\[tabId\];[\s\S]{0,200}?promoted/,
    '晋升路径必须“解密→入队→再删暂存”：解密失败不得先删掉凭据'
  );
  assert.match(nav, /\.catch\(\(e\) => sendResponse\?\.\(failResp\(e\)\)\)/, 'CAPTURE_NAV_RESULT 失败必须回响应');
  ok('捕获错误路径回响应，暂存删除晚于解密');
}

// ⑦ 部署脚本失败路径：uninstall 不混 stderr/查 manifest；install 防盘根半迁移、
//    按 PID 激活、恢复包预检前置；CLI host uninstall 失败必须非零退出
{
  const cli = fs.readFileSync(path.join(ROOT, 'src', 'cli.js'), 'utf8');
  const uninstall = fs.readFileSync(path.join(ROOT, 'bin', 'uninstall.ps1'), 'utf8');
  assert.doesNotMatch(
    uninstall,
    /status --json[^\r\n]*2>&1/,
    'uninstall 不应把 status --json 的 stderr 并进 JSON（会制造假失败）'
  );
  assert.match(uninstall, /manifestExists/, 'uninstall 自检必须同时检查 host manifest');
  assert.match(installPs1, /if\s*\(\s*\$oldRoot\s+-and/, '迁移分支必须先判空 $oldRoot（盘根库场景）');
  assert.match(installPs1, /AppActivate\(\$win\.Id\)/, 'AppActivate 必须绑定浏览器进程 PID');
  assert.doesNotMatch(installPs1, /AppActivate\('IronVault Setup'\)/, '不得按窗口标题激活后 SendKeys');
  const kitIdx = installPs1.indexOf('恢复包已存在');
  const writeIdx = installPs1.indexOf('[System.IO.File]::WriteAllText($ServerJson');
  assert.ok(kitIdx > 0 && writeIdx > 0 && kitIdx < writeIdx, '恢复包预检必须在写 server.json 之前');
  assert.match(
    installPs1,
    /elseif \(Test-Path \$BackupJson\)[\s\S]{0,200}?\$confSource = \$BackupJson/,
    'server.json 缺失时 install 必须从 .bak 恢复用户设置（uninstall→install 不丢配置）'
  );
  assert.match(installPs1, /ValuePattern/, '打开扩展页必须用 UI Automation 设置地址栏（绕过 IME/命令行限制）');
  assert.doesNotMatch(installPs1, /SendKeys\(\$url\)/, '不得用 SendKeys 逐字输入 URL（中文输入法会插空格）');
  const unStart = cli.indexOf("else if (sub === 'uninstall')");
  const unEnd = cli.indexOf('} else {', unStart);
  assert.ok(unStart > 0 && unEnd > unStart, '未找到 host uninstall 分支');
  assert.match(cli.slice(unStart, unEnd), /process\.exitCode\s*=\s*1/, 'CLI host uninstall 失败必须置非零退出码');
  ok('部署脚本失败路径与 CLI 退出码契约');
}

// ⑧ 早期人工审 2 高：build.cmd 复制 exe 失败必须可见并非零退出；
//    hotkey.ahk 不得隐藏交互式密码提示的控制台（隐藏会永久阻塞）
{
  const buildCmd = fs.readFileSync(path.join(ROOT, 'tools', 'hello-signer', 'build.cmd'), 'utf8');
  const hotkey = fs.readFileSync(path.join(ROOT, 'assets', 'hotkey.ahk'), 'utf8');
  assert.match(
    buildCmd,
    /copy \/Y[\s\S]{0,300}?if errorlevel 1[\s\S]{0,200}?exit \/b 1[\s\S]{0,300}?is ready/,
    'build.cmd 复制 exe 失败必须检查 errorlevel 并非零退出'
  );
  assert.doesNotMatch(
    hotkey,
    /RunWait,[^\r\n]*,\s*Hide/,
    'hotkey.ahk 不得隐藏交互式主密码提示的控制台'
  );
  assert.match(hotkey, /RunWait,[^\r\n]*type/, 'hotkey.ahk 仍应调用 type');
  assert.strictEqual(
    hotkey.charCodeAt(0),
    0xFEFF,
    'hotkey.ahk 含中文注释，AHK v1 Unicode 需要 UTF-8 BOM（无 BOM 会解析异常并报 nonexistent function）'
  );
  assert.match(
    hotkey,
    /TypeEntry\(keyword\)\s*\{[\s\S]{0,300}?global\s+VAULT,\s*VAULT_CMD/,
    'AHK v1 函数内访问脚本级变量必须声明 global（否则 VAULT/VAULT_CMD 为空）'
  );
  assert.doesNotMatch(
    buildCmd,
    /Microsoft Visual Studio\\2022\\BuildTools/,
    'build.cmd 不得写死 VS BuildTools 路径（用 vswhere 定位）'
  );
  assert.match(buildCmd, /vswhere\.exe/, 'build.cmd 应通过 vswhere 定位 Visual Studio');
  assert.match(buildCmd, /installationPath/, 'vswhere 应查询 installationPath');
  assert.match(buildCmd, /VsDevCmd\.bat/, '仍应调用 VsDevCmd 初始化 MSVC 环境');
  for (const line of buildCmd.split(/\r?\n/)) {
    if (/^\s*echo\b/i.test(line) && line.includes('%VS_DIR%')) {
      assert.ok(
        line.includes('"%VS_DIR%"'),
        'echo 中的 %VS_DIR% 必须加引号（路径含 (x86)，裸露的 ) 会提前闭合括号块）'
      );
    }
  }
  ok('人工审 2 高 + 1 中：build 复制失败可见、hotkey 不隐藏密码提示、VS 路径不写死');
}

console.log(`\n加固契约测试 ${pass} 项通过 ✅`);
