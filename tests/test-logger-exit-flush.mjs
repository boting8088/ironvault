// 日志尾行丢失：进程写完 info 立刻退出时，该行必须已落盘。
// 现状：info 走 fs.createWriteStream 异步缓冲，exit 会丢掉最后一行（真机实证：
// 六天 cli-*.log 里『键入前台窗口』成功行计数全为 0，而代码里确有该 log.info）。
// 正对照：error 级别本就是 appendFileSync 同步落盘，必须留下——用它证明
// 『读回能发现行存在』，避免本测试变成恒真假绿。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const LOGGER = pathToFileURL(path.join(ROOT, 'src', 'logger.js')).href;

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

function runAndRead(marker) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-log-exit-'));
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { createLogger } = await import(${JSON.stringify(LOGGER)});
    const lg = createLogger('exit', { dir: ${JSON.stringify(tmp)} });
    lg.log.info('${marker}');
    lg.log.error('${marker}_ERR');
    process.exit(0);
  `], { encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(r.status, 0, r.stderr);
  const files = fs.readdirSync(tmp).filter((f) => f.startsWith('exit-'));
  const text = files.map((f) => fs.readFileSync(path.join(tmp, f), 'utf8')).join('\n');
  fs.rmSync(tmp, { recursive: true, force: true });
  return text;
}

// 正对照：error 行（同步写）必须留下
const text = runAndRead('TAIL_MARKER');
assert.ok(text.includes('TAIL_MARKER_ERR'), 'error 级别同步落盘，必须留下（正对照）');
ok('正对照：error 行在 exit 后仍可读到');

// 被测：info 行（原本异步）在 exit 后也必须留下
assert.ok(
  text.includes('TAIL_MARKER\n') || text.includes('TAIL_MARKER\r\n'),
  'info 行在 process.exit 之后必须已落盘（当前异步流会丢）'
);
ok('info 行写后立即 exit 不丢失');

// 连续多行：一行都不能少（防止只 flush 最后一行之类的假修复）
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-log-multi-'));
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { createLogger } = await import(${JSON.stringify(LOGGER)});
    const lg = createLogger('multi', { dir: ${JSON.stringify(tmp)} });
    for (let i = 0; i < 20; i++) lg.log.info('SEQ_' + i);
    process.exit(0);
  `], { encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(r.status, 0, r.stderr);
  const files = fs.readdirSync(tmp).filter((f) => f.startsWith('multi-'));
  const text = files.map((f) => fs.readFileSync(path.join(tmp, f), 'utf8')).join('\n');
  const missing = [];
  for (let i = 0; i < 20; i++) if (!text.includes('SEQ_' + i)) missing.push(i);
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.deepStrictEqual(missing, [], '连续 20 行不得丢失任何一行，缺: ' + missing.join(','));
  ok('连续 20 行全部落盘');
}

console.log(`\n日志尾行落盘测试 ${pass} 项通过 ✅`);
