// 守卫：受版本控制的文件里不得出现内网地址。
// 这条测试的用途不是"跑一次就完"，而是防止以后又把内网 IP 写回代码。
// 需要真实靶站地址时走 tests/local/targets.local.json（已 gitignore）。
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
// git ls-files 一律输出正斜杠路径；SELF 必须同样用正斜杠，否则 Windows 上自排除失效
const SELF = 'tests/test-no-secrets-in-repo.mjs';

// 构造 pattern 时拆开写，避免本文件命中自己。
// 覆盖 RFC1918 三段：10/8、192.168/16、172.16/12。
const PRIVATE_IP = new RegExp(
  '\\b(?:10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}'
  + '|192\\.168\\.\\d{1,3}\\.\\d{1,3}'
  + '|172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3})\\b'
);

// 默认 core.quotePath=true 会把非 ASCII 路径 C-quote 成 "\346\265\213..."，
// 那样 readFileSync 找不到文件、catch 里静默跳过——中文文件名就漏扫了。
const files = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-files'], { cwd: ROOT, encoding: 'utf8' })
  .split(/\r?\n/)
  .filter(Boolean)
  .filter((f) => f !== SELF)
  .filter((f) => !/\.(png|jpg|exe|zip|lock)$/i.test(f));

const hits = [];
let skippedMissing = 0;
let skippedBinary = 0;
for (const rel of files) {
  const abs = path.join(ROOT, rel);
  let buf;
  try {
    buf = fs.readFileSync(abs);
  } catch (e) {
    // 只容忍"文件已不存在"；其余读失败必须暴露，不能静默漏扫
    if (e.code === 'ENOENT') { skippedMissing++; continue; }
    throw e;
  }
  // 二进制按 utf8 读不会抛错、只会替换成 U+FFFD：显式识别并计为跳过，而不是被 catch 吞掉
  const text = buf.toString('utf8');
  if (text.includes('\uFFFD')) { skippedBinary++; continue; }
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    const ip = line.match(PRIVATE_IP);
    if (ip) hits.push(`${rel}:${i + 1} 内网地址 ${ip[0]}`);
  });
}

assert.deepStrictEqual(
  hits,
  [],
  '受版本控制的文件里仍残留内网地址：\n  ' + hits.join('\n  ')
);

console.log(`  已扫描 ${files.length} 个受控文件（跳过 不存在 ${skippedMissing} / 二进制 ${skippedBinary}），无内网地址 ✅`);

// 忽略规则守卫：涉密残留（整库备份/原子写 tmp/配置时间戳备份）必须真的被 git 忽略。
{
  const ignored = (p) => {
    try {
      execFileSync('git', ['check-ignore', '-q', '--no-index', p], { cwd: ROOT });
      return true;
    } catch {
      return false;
    }
  };
  const probes = [
    'data/vault.enc.bak-20261113180000',
    'data/vault.enc.1234.ab12cd34ef.tmp',
    'config/server.json.bak-20261113180000',
    'config/server.json.1234.ab12cd34ef.tmp',
    'config/server.json.lock',
    '.env.production',
    '.env.development',
  ];
  const notIgnored = probes.filter((p) => !ignored(p));
  assert.deepStrictEqual(notIgnored, [], '以下涉密残留路径未被 .gitignore 忽略：' + notIgnored.join(', '));
  assert.strictEqual(ignored('.env.example'), false, '.env.example 是模板，必须保留可入库');
  console.log('  ✓ 忽略规则守卫：涉密残留被 git 忽略');
}

console.log('\n无涉密残留测试 2 项通过 ✅');
