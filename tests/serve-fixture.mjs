// 静态服务器：仅用于 E2E，服务 tests/fixtures 到本地端口（默认 8800）。
// 零依赖（仅 Node 内置模块）。content.js 的自动填充/捕获端到端验证依赖此页。
//
// 用法：
//   node tests/serve-fixture.mjs                       # 默认 8800
//   IV_FIXTURE_PORT=9000 node tests/serve-fixture.mjs  # 自定义端口
import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, relative, isAbsolute } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const FIXTURES = resolve(ROOT, 'tests', 'fixtures');
const PORT = +(process.env.IV_FIXTURE_PORT || 8800);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };

http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/pv-test-login.html';
  const file = resolve(FIXTURES, '.' + p);
  // 归属判定用 relative：startsWith 前缀比较会被同前缀的兄弟目录（如 fixtures-secret）绕过
  const rel = relative(FIXTURES, file);
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  const ext = file.slice(file.lastIndexOf('.') + 1);
  res.writeHead(200, { 'Content-Type': TYPES['.' + ext] || 'application/octet-stream' });
  // statSync 到 open 之间存在 TOCTOU（测试会重建 fixtures）：流错误必须收尾，否则连接悬挂
  const stream = fs.createReadStream(file);
  stream.on('error', () => { try { res.destroy(); } catch {} });
  stream.pipe(res);
}).listen(PORT, '127.0.0.1', () => console.log(`[serve-fixture] fixture server on http://127.0.0.1:${PORT} (root=${FIXTURES})`));
