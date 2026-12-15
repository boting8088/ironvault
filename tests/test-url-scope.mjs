// 端口作用域（方案 B）单测：默认端口省略、显式端口保留、页面/条目方向与端口一致性。
// 只测纯函数，不接触真实 vault。
import assert from 'node:assert';
import { scopeFromUrl, normalizeScope, splitScope, scopeWithin, domainFromUrl } from '../src/url.js';

let pass = 0;
const ok = (name) => { console.log('  ✓', name); pass++; };

// ── ① scopeFromUrl：默认端口省略、非默认端口保留 ──
{
  assert.strictEqual(scopeFromUrl('https://example.com/login'), 'example.com', 'https 默认端口省略');
  assert.strictEqual(scopeFromUrl('https://example.com:443/login'), 'example.com', '显式 443 视为默认端口');
  assert.strictEqual(scopeFromUrl('http://example.com:80/x'), 'example.com', '显式 80 视为默认端口');
  assert.strictEqual(scopeFromUrl('http://example.com'), 'example.com', 'http 默认端口省略');
  assert.strictEqual(scopeFromUrl('https://host:11443/index.php'), 'host:11443', '非默认端口保留');
  assert.strictEqual(scopeFromUrl('https://app.example:11443'), 'app.example:11443', '非默认端口 + 域名');
  assert.strictEqual(scopeFromUrl('www.Example.com:8443'), 'example.com:8443', '无 scheme：补 https 且去 www');
  assert.strictEqual(scopeFromUrl('github.com/login'), 'github.com', '无 scheme 带路径');
  assert.strictEqual(scopeFromUrl('example.com:8443/path'), 'example.com:8443', '无 scheme 带端口与路径（旧解析坑）');
  assert.strictEqual(scopeFromUrl(''), '', '空串返回空');
  assert.strictEqual(scopeFromUrl('ftp://example.com'), 'example.com', '其余协议仍可解析出作用域');
  ok('scopeFromUrl：默认端口省略 / 非默认端口保留 / 无 scheme 兼容');
}

// ── ② normalizeScope / splitScope ──
{
  assert.strictEqual(normalizeScope('Host:11443'), 'host:11443', '小写归一');
  assert.strictEqual(normalizeScope('www.host'), 'host', '去 www');
  assert.strictEqual(normalizeScope('https://host:8443/a'), 'host:8443', '含协议走 URL 解析');
  assert.deepStrictEqual(splitScope('host:11443'), { host: 'host', port: '11443' });
  assert.deepStrictEqual(splitScope('host'), { host: 'host', port: '' });
  assert.deepStrictEqual(splitScope(''), { host: '', port: '' });
  ok('normalizeScope / splitScope');
}

// ── ③ scopeWithin：严格端口口径 ──
{
  assert.strictEqual(scopeWithin('host', 'host'), true, '同主机同默认端口命中');
  assert.strictEqual(scopeWithin('host:11443', 'host:11443'), true, '同主机同非默认端口命中');
  assert.strictEqual(scopeWithin('host:11443', 'host'), false, '页面非默认端口不得命中无端口条目');
  assert.strictEqual(scopeWithin('host', 'host:11443'), false, '页面默认端口不得命中非默认端口条目');
  assert.strictEqual(scopeWithin('a.host', 'host'), true, '子域页面命中父域条目（同端口）');
  assert.strictEqual(scopeWithin('a.host:11443', 'host:11443'), true, '子域页面命中父域条目（同非默认端口）');
  assert.strictEqual(scopeWithin('a.host:8443', 'host:11443'), false, '子域但异端口不命中');
  assert.strictEqual(scopeWithin('host', 'a.host'), false, '父域页面不得命中子域条目（方向）');
  assert.strictEqual(scopeWithin('notevil.com', 'evil.com'), false, '后缀包含不得误匹配');
  assert.strictEqual(scopeWithin('host:11443', 'host:11443', { lenientPort: true }), true, '宽松模式仍要求同端口');
  assert.strictEqual(scopeWithin('host:11443', 'host', { lenientPort: true }), true, '宽松模式：历史无端口条目按通配');
  assert.strictEqual(scopeWithin('host', 'host:11443', { lenientPort: true }), false, '宽松模式不放宽反向端口');
  ok('scopeWithin：方向 + 端口一致性（含锁定态宽松口径）');
}

// ── ④ 真实场景：同主机两套系统不再互串 ──
{
  const ifcos = scopeFromUrl('https://app.example:11443/login.php');
  const inforcube = scopeFromUrl('https://app.example');
  assert.strictEqual(scopeWithin(ifcos, inforcube), false, '带端口页面不得命中无端口条目');
  assert.strictEqual(scopeWithin(inforcube, inforcube), true, '默认端口页面命中自身条目');
  assert.strictEqual(scopeWithin(ifcos, ifcos), true, '带端口页面命中自身条目');
  assert.strictEqual(domainFromUrl('https://app.example:11443/login.php'), 'app.example', 'domainFromUrl 仍是纯 host（审计/兼容用）');
  ok('真实场景：同主机不同端口不再互串');
}

console.log(`\n端口作用域（方案 B）${pass} 组通过`);
