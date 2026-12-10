// fixture 静态服务器的路径守卫：
// ①源码必须用 path.relative 归属判定（startsWith 前缀比较会被同前缀兄弟目录绕过）；
// ②真实请求穿越路径必须 404，正常页必须 200；③只绑回环地址。
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'tests', 'serve-fixture.mjs'), 'utf8');

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

assert.match(SRC, /relative\(/, '必须用 path.relative 判定归属，不能用字符串前缀比较');
assert.match(SRC, /startsWith\(['"]\.\.['"]\)|startsWith\('\.\.'\)/, '必须拒绝以 .. 开头的相对路径');
assert.match(SRC, /listen\(PORT,\s*['"]127\.0\.0\.1['"]/, '必须只绑回环地址');
ok('源码守卫：relative 归属判定 + 拒绝 .. + 仅回环');

// ── 真跑：正常页 200，穿越 404 ──
const PORT = 18800 + Math.floor(Math.random() * 100);
const srv = spawn(process.execPath, [path.join(ROOT, 'tests', 'serve-fixture.mjs')], { env: { ...process.env, IV_FIXTURE_PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let up = false;
for (let i = 0; i < 40 && !up; i++) { await sleep(150); try { const r = await fetch(`http://127.0.0.1:${PORT}/pv-test-login.html`); up = r.ok; } catch {} }
assert.ok(up, 'fixture 服务器未启动');
ok('正常页 200');

for (const p of ['/../package.json', '/..%2fpackage.json', '/..%2F..%2Fpackage.json', '/subdir/../../package.json']) {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`);
  assert.strictEqual(r.status, 404, '穿越路径必须 404: ' + p + ' 实际 ' + r.status);
}
ok('穿越路径一律 404');

try { srv.kill(); } catch {}
console.log(`\nfixture 服务器守卫测试 ${pass} 项通过 ✅`);
