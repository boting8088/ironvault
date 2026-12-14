// ============================================================================
// 端到端浏览器扩展测试（ironvault MV3 扩展）—— 选择器逻辑断言部分
// ============================================================================
//
// 本文件在 Node 侧用 vm 加载「真实」 extension/content.js，调用其 findLoginFields()，
// 断言用户名框探测优先级（autocomplete > label-for > aria > name > email/tel > 邻近度），
// 并覆盖 Shadow DOM 场景与 Angular Material（offsetParent=null 但仍可见）场景。
//
// 真实浏览器端到端（自动填充/捕获链路）由 tests/e2e-browser.mjs 经 CDP 驱动共享 Chrome 全自动完成；
// 本层只锁定纯选择器逻辑，零依赖、可在 Node 直接跑。
//
// 已验证结论（Agent-E 重构后，Node 端）：
//   ✅ 真实 content.js findLoginFields 的各优先级路径正确
//   ✅ Shadow DOM 内登录框可被探测
//   ✅ Angular Material offsetParent=null 经 checkVisibility 仍命中
// ============================================================================

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const src = readFileSync(resolve(ROOT, 'extension/content.js'), 'utf8');

// ── 极简 DOM 元素（支持 Shadow DOM / checkVisibility / 可见性 / 邻近度 rect）──
class El {
  constructor(tag, opts = {}) {
    this.tagName = (tag || 'div').toUpperCase();
    this.type = opts.type || '';
    this.name = opts.name || '';
    this.id = opts.id || '';
    this.value = opts.value || '';
    this.disabled = !!opts.disabled;
    this._attrs = opts.attrs || {};
    this.children = [];
    this.parentElement = null;
    this.listeners = {};
    this._visible = opts.visible !== undefined ? opts.visible : true;
    this.offsetParent = opts.offsetParent !== undefined ? opts.offsetParent : (this._visible ? {} : null);
    this.shadowRoot = null;
    this.rect = opts.rect || { top: 0, bottom: 0, width: 1, height: 1 };
    this.textContent = opts.textContent || '';
    this.form = opts.form || null;
  }
  get classList() { return { contains: (c) => (this._attrs.class || '').split(/\s+/).includes(c) }; }
  setAttribute(k, v) { this._attrs[k] = v; }
  getAttribute(k) { return this._attrs[k] ?? null; }
  // 模拟真实浏览器 checkVisibility：可见性由 data-visible 决定（默认可见）
  checkVisibility() { return this._visible; }
  // 真实浏览器里部分控件（如老式 DOM）没有 checkVisibility：允许场景显式移除，以覆盖回退分支
  static withoutCheckVisibility(el) { el.checkVisibility = undefined; return el; }
  getBoundingClientRect() { return this.rect; }
  matches(sel) {
    // 最小可用实现：标签、.class、[attr]、[attr="v"] 与逗号列表
    return String(sel).split(',').map((x) => x.trim()).filter(Boolean).some((one) => {
      const tag = one.match(/^([a-z][\w-]*)/i);
      if (tag && this.tagName !== tag[1].toUpperCase()) return false;
      for (const c of (one.match(/\.([\w-]+)/g) || [])) if (!this.classList.contains(c.slice(1))) return false;
      for (const a of (one.match(/\[([\w-]+)(?:="([^"]*)")?\]/g) || [])) {
        const m = a.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
        const v = this.getAttribute(m[1]);
        if (m[2] === undefined ? v === null : v !== m[2]) return false;
      }
      return true;
    });
  }
  closest(sel) { let el = this; while (el) { if (el.matches && el.matches(sel)) return el; el = el.parentElement; } return null; }
  addEventListener() {} dispatchEvent() {} focus() {}
  appendChild(c) { c.parentElement = this; this.children.push(c); return c; }
  querySelector(sel) { return this._qa(sel)[0] || null; }
  querySelectorAll(sel) { return this._qa(sel); }
  _qa(sel) {
    if (sel.includes(',')) {
      const out = []; const seen = new Set();
      for (const s of sel.split(',').map((x) => x.trim())) {
        for (const e of this._qa(s)) if (!seen.has(e)) { seen.add(e); out.push(e); }
      }
      return out;
    }
    const all = [];
    const walk = (n) => { n.children.forEach((c) => { all.push(c); walk(c); }); };
    walk(this);
    if (sel === 'input') return all.filter((e) => e.tagName === 'INPUT');
    if (sel === '*') return all;
    const tm = sel.match(/^input\[type="(.+)"\]$/);
    if (tm) return all.filter((e) => e.tagName === 'INPUT' && e.type === tm[1]);
    const am = sel.match(/^input\[autocomplete="(.+)"\]$/);
    if (am) return all.filter((e) => e.tagName === 'INPUT' && e.getAttribute('autocomplete') === am[1]);
    const lm = sel.match(/^(\w+)\[(\w+)\]$/);
    if (lm) return all.filter((e) => e.tagName === lm[1].toUpperCase() && lm[2] in e._attrs);
    return [];
  }
}

function buildDoc() {
  const root = new El('body');
  return {
    body: root,
    documentElement: root,
    title: 'Login',
    querySelector(sel) { return root.querySelector(sel); },
    querySelectorAll(sel) { return root.querySelectorAll(sel); },
    addEventListener() {},
  };
}

// 给 host 挂一个 Shadow 子树
function withShadow(host, children) {
  const s = new El('shadow');
  children.forEach((c) => s.appendChild(c));
  host.shadowRoot = {
    querySelectorAll: (sel) => s.querySelectorAll(sel),
    querySelector: (sel) => s.querySelector(sel),
  };
}

// 加载 content.js 到共享沙箱（仅一次），之后每场景替换 sandbox.document 再调用 findLoginFields
// 每个场景一个全新沙箱：content.js 用 __pvContentLoaded 守卫只能执行一次，
// 共享沙箱既无法重跑，又会把上一次的模块级缓存/MutationObserver 状态串到下一次
function makeSandbox() {
  const sb = {
    document: buildDoc(), chrome: { runtime: { sendMessage() {}, onMessage: { addListener() {} } } },
    console, location: { hostname: 'x', origin: 'https://x' },
    history: { pushState() {}, replaceState() {} },
    window: { addEventListener() {}, postMessage() {}, parent: null },
    MutationObserver: class { observe() {} disconnect() {} },
    Event: class { constructor(t, o) { this.type = t; this.bubbles = o && o.bubbles; } },
    HTMLFormElement: { [Symbol.hasInstance]: () => false },
    HTMLElement: { [Symbol.hasInstance]: (o) => o instanceof El },
  };
  sb.window.parent = sb.window;
  sb.window.addEventListener = () => {};
  vm.createContext(sb);
  vm.runInContext(src, sb);
  return sb;
}

function find(doc) {
  const sb = makeSandbox();
  sb.document = doc;
  return sb.findLoginFields();
}

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// A1. autocomplete=username 优先命中（含竞争候选：证明是优先级而非"只有一个")
{
  const doc = buildDoc();
  const u = new El('input', { type: 'text', attrs: { autocomplete: 'username' }, id: 'u1' });
  const decoy = new El('input', { type: 'text', name: 'username', id: 'decoy', rect: { top: 90, bottom: 110, width: 1, height: 1 } });
  const p = new El('input', { type: 'password', name: 'password' });
  doc.body.appendChild(u); doc.body.appendChild(decoy); doc.body.appendChild(p);
  const fl = find(doc);
  assert.strictEqual(fl.username, u, '应命中 autocomplete=username');
  assert.strictEqual(fl.password, p);
  ok('findLoginFields：autocomplete=username 优先命中');
}

// A2. label[for] 关联命中
{
  const doc = buildDoc();
  // 故意用不匹配 /user|email|account|login/ 的 id/name：只有 label 关联能命中
  const u = new El('input', { type: 'text', name: '', id: 'authbox' });
  const label = new El('label', { attrs: { for: 'authbox' } });
  const p = new El('input', { type: 'password', name: 'password' });
  doc.body.appendChild(label); doc.body.appendChild(u); doc.body.appendChild(p);
  const fl = find(doc);
  assert.strictEqual(fl.username, u, '应经 label[for] 关联命中');
  assert.strictEqual(fl.password, p);
  ok('findLoginFields：label[for] 关联命中');
}

// A3. aria-label 命中（Angular Material：offsetParent=null 但仍可见）
{
  const doc = buildDoc();
  const u = new El('input', { type: 'text', attrs: { 'aria-label': 'user name' }, offsetParent: null });
  const p = new El('input', { type: 'password', attrs: { 'aria-label': 'password' }, offsetParent: null });
  doc.body.appendChild(u); doc.body.appendChild(p);
  const fl = find(doc);
  assert.strictEqual(fl.username, u, 'offsetParent=null 经 checkVisibility 仍应命中 aria-label');
  assert.strictEqual(fl.password, p);
  ok('findLoginFields：Angular Material aria-label 命中（offsetParent=null 不影响）');
}

// A3b. 无 checkVisibility 的控件走 offsetParent/rect 回退分支（否则该分支永不执行）
{
  const doc = buildDoc();
  const u = El.withoutCheckVisibility(new El('input', { type: 'text', attrs: { 'aria-label': 'user name' }, offsetParent: {} , rect: { top: 0, bottom: 10, width: 1, height: 1 } }));
  const p = El.withoutCheckVisibility(new El('input', { type: 'password', attrs: { 'aria-label': 'password' }, offsetParent: {}, rect: { top: 20, bottom: 30, width: 1, height: 1 } }));
  doc.body.appendChild(u); doc.body.appendChild(p);
  const fl = find(doc);
  assert.strictEqual(fl.username, u, '无 checkVisibility 时经 offsetParent/rect 仍应命中');
  ok('findLoginFields：无 checkVisibility 时回退分支生效');

  const doc2 = buildDoc();
  const hidden = El.withoutCheckVisibility(new El('input', { type: 'text', attrs: { 'aria-label': 'user name' }, offsetParent: null, rect: { top: 0, bottom: 0, width: 0, height: 0 } }));
  const p2 = new El('input', { type: 'password' });
  doc2.body.appendChild(hidden); doc2.body.appendChild(p2);
  const fl2 = find(doc2);
  assert.notStrictEqual(fl2.username, hidden, 'offsetParent=null 且零尺寸应视为不可见');
}

// A4. name 关键字命中
{
  const doc = buildDoc();
  const u = new El('input', { type: 'text', name: 'username' });
  const p = new El('input', { type: 'password', name: 'password' });
  doc.body.appendChild(u); doc.body.appendChild(p);
  const fl = find(doc);
  assert.strictEqual(fl.username, u);
  assert.strictEqual(fl.password, p);
  ok('findLoginFields：name*="user" 命中');
}

// A5. type=email 兜底命中
{
  const doc = buildDoc();
  const u = new El('input', { type: 'email' });
  const p = new El('input', { type: 'password' });
  doc.body.appendChild(u); doc.body.appendChild(p);
  const fl = find(doc);
  assert.strictEqual(fl.username, u, 'email 类型应被兜底命中');
  assert.strictEqual(fl.password, p);
  ok('findLoginFields：type=email 兜底命中');
}

// A6. 视觉邻近度兜底：取密码框上方最近文本框（无属性提示的裸文本框）
{
  const doc = buildDoc();
  const above = new El('input', { type: 'text', rect: { top: 40, bottom: 60, width: 1, height: 1 } });
  const p = new El('input', { type: 'password', rect: { top: 100, bottom: 120, width: 1, height: 1 } });
  const below = new El('input', { type: 'text', rect: { top: 200, bottom: 220, width: 1, height: 1 } });
  doc.body.appendChild(above); doc.body.appendChild(p); doc.body.appendChild(below);
  const fl = find(doc);
  assert.strictEqual(fl.username, above, '邻近度应选中密码框上方最近的文本框，而非下方');
  assert.strictEqual(fl.password, p);
  ok('findLoginFields：邻近度兜底选中密码框上方最近文本框');
}

// A7. Shadow DOM 内登录框被探测
{
  const doc = buildDoc();
  const host = new El('div');
  const su = new El('input', { type: 'text', attrs: { autocomplete: 'username' } });
  const sp = new El('input', { type: 'password' });
  withShadow(host, [su, sp]);
  doc.body.appendChild(host);
  const fl = find(doc);
  assert.strictEqual(fl.username, su, 'Shadow DOM 内用户名框应被找到');
  assert.strictEqual(fl.password, sp, 'Shadow DOM 内密码框应被找到');
  ok('findLoginFields：Shadow DOM 内登录框被递归探测');
}

// A8. 仅密码框（无用户名候选）→ username 为 null
{
  const doc = buildDoc();
  const p = new El('input', { type: 'password' });
  doc.body.appendChild(p);
  const fl = find(doc);
  assert.strictEqual(fl.username, null);
  assert.strictEqual(fl.password, p);
  ok('findLoginFields：仅有密码框 → username 为 null');
}

// A9. 空白页 → 均 null
{
  const doc = buildDoc();
  const fl = find(doc);
  assert.strictEqual(fl.username, null);
  assert.strictEqual(fl.password, null);
  ok('findLoginFields：空白页 → 均 null');
}

console.log(`\n[e2e] 扩展选择器逻辑断言 ${pass} 项通过 ✅`);
console.log('[e2e] 真实浏览器端到端（自动填充/捕获链路）见 tests/e2e-browser.mjs（CDP 全自动）。');
