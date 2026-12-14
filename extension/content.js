// Content script：接收填充指令，自动找到页面上的输入框并填入用户名和密码。
// 同时捕获登录表单提交，确认登录成功后才把凭据草稿 ONLY 经 chrome.runtime.sendMessage
// 发给 background（失败静默丢弃，不弹保存提示），
// 不再有任何发往 127.0.0.1 的 Image/sendBeacon/fetch（修掉旧的安全 bug）。

// ── 扩展上下文存活守卫：孤儿世界（扩展重载/更新后遗留的旧隔离世界）里任何
// chrome.* 调用都会抛 "Extension context invalidated"——其 DOM 监听器仍随页面
// 事件触发，不守卫会持续刷未捕获错误。统一静默降级；当前实例 getManifest 必成功。
function runtimeAlive() {
  try { chrome.runtime.getManifest(); return true; } catch { return false; }
}

// ── 幂等包装：自愈重放与 document_idle 自动装载可能竞争，本脚本可能在同一
// 隔离世界执行两次——顶层 const 重复声明会抛 SyntaxError 并使整个脚本失效
// （旧版本世界升版重装载时必现）。IIFE + 装载标记保证重放安全。
(() => {
if (globalThis.__pvContentLoaded) return;

// ─────────────────────────────────────────────────────────────
// 取值辅助：兼容 React/Vue 等受控组件
// 受控组件在 onChange 之前原生 input.value 可能为空（或已被清空），
// 因此实时缓存每次 input 事件的值，提取时优先回退到缓存。
// 安全约束：缓存放闭包 WeakMap，绝不写 DOM 属性——content script 与页面共享 DOM，
// 任何页面脚本都能读属性值，密码一旦写入即对页面可见（旧实现 data-pv-val 已移除）。
// ─────────────────────────────────────────────────────────────
const valueCache = new WeakMap();

function getValue(el) {
  if (!el) return '';
  const native = el.value;
  if (native != null && native !== '') return native;
  return valueCache.get(el) || '';
}

// ─────────────────────────────────────────────────────────────
// 字段检测（增强 D）
// ─────────────────────────────────────────────────────────────

// 递归收集文档内所有 <input>，包括 Shadow DOM 内的（all_frames 下 iframe 内也有独立 content script）。
function collectInputs(root, out) {
  if (!root || !root.querySelectorAll) return;
  const inputs = root.querySelectorAll('input');
  for (const el of inputs) out.push(el);
  // 进入 Shadow DOM 继续收集
  const all = root.querySelectorAll('*');
  for (const el of all) {
    if (el.shadowRoot) collectInputs(el.shadowRoot, out);
  }
}

function getAllInputs() {
  const out = [];
  collectInputs(document, out);
  return out;
}

// 可见性判定：区分 disabled / hidden，并对 Shadow DOM 内 offsetParent 恒为 null 的情况
// 用 getBoundingClientRect 兜底（现代浏览器优先 checkVisibility）。
function isVisible(el) {
  if (el.disabled) return false;
  if (el.type === 'hidden') return false;
  if (typeof el.checkVisibility === 'function') {
    // checkVisibilityCSS 检查 display/visibility，不查 opacity（透明但占位的框仍算可见）
    if (!el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
    return true;
  }
  if (el.offsetParent === null) {
    const r = (el.getBoundingClientRect && el.getBoundingClientRect()) || { width: 0, height: 0 };
    if (r.width === 0 && r.height === 0) return false;
  }
  return true;
}

// 是否为「类用户名」文本输入框（排除密码/隐藏/复选等）
function isTextLike(el) {
  const t = (el.type || 'text').toLowerCase();
  return ['text', 'email', 'tel', '', 'search', 'url'].includes(t);
}

// 是否有实际布局体积：0×0 的元素在 checkVisibility 下仍算「可见」（无 display:none），
// 但真实密码框不会是 0×0——那类元素通常是「可见文本框 + 隐藏 password 镜像」里的镜像
// （实测 IFCOS 登录页：可见 input#t_password[type=text] + 0×0 input#password[type=password]）。
function pvHasSize(el) {
  try {
    const r = (el.getBoundingClientRect && el.getBoundingClientRect()) || {};
    return !(r.width === 0 && r.height === 0);
  } catch {
    return true;
  }
}

// 可见文本框是否承担密码输入：id/name/autocomplete 含 pass/pwd 提示。
// 排除 passport/bypass 等非口令语义，避免把普通输入框误判成密码框。
function pvLooksLikePasswordText(el) {
  const hint = `${el.id || ''} ${el.name || ''} ${(el.getAttribute && el.getAttribute('autocomplete')) || ''}`.toLowerCase();
  if (!/pass|pwd/.test(hint)) return false;
  return !/passport|passcode|bypass/.test(hint);
}

// 为「可见文本框密码」找同页隐藏的 password 镜像框（优先同表单、提示词匹配者）
function pvFindPasswordMirror(visiblePw, allPwFields) {
  const form = visiblePw.form || null;
  const others = allPwFields.filter((el) => el !== visiblePw);
  const inForm = form ? others.filter((el) => el.form === form) : [];
  const pool = inForm.length ? inForm : others;
  if (!pool.length) return null;
  const hint = (el) => `${el.id || ''} ${el.name || ''}`.toLowerCase();
  return pool.find((el) => /pass|pwd/.test(hint(el))) || pool[0];
}

// 写密码：可见框走真实输入链路；存在隐藏镜像时同步其值，供站点自己的校验读取。
function setPasswordValue(pEl, mirrorEl, value) {
  setNativeValue(pEl, value);
  if (!mirrorEl) return;
  const v = value != null ? String(value) : '';
  try {
    const nativeSetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(mirrorEl), 'value')?.set;
    if (nativeSetter) nativeSetter.call(mirrorEl, v);
    else mirrorEl.value = v;
    valueCache.set(mirrorEl, v);
    mirrorEl.dispatchEvent(new Event('input', { bubbles: true }));
    mirrorEl.dispatchEvent(new Event('change', { bubbles: true }));
  } catch { /* 镜像同步失败不影响可见框 */ }
}

// 取与密码框垂直距离最近、且在其上方或附近的候选框（视觉邻近度兜底）
function nearestAbove(password, candidates) {
  let best = null;
  let bestDist = Infinity;
  const pr = (password.getBoundingClientRect && password.getBoundingClientRect()) || { top: 0, bottom: 0 };
  const pcy = (pr.top + pr.bottom) / 2;
  // 先选上方（含附近）最近
  for (const c of candidates) {
    const r = (c.getBoundingClientRect && c.getBoundingClientRect()) || { top: 0, bottom: 0 };
    const ccy = (r.top + r.bottom) / 2;
    const dist = Math.abs(ccy - pcy);
    if (ccy <= pcy + 4 && dist < bestDist) { bestDist = dist; best = c; }
  }
  if (best) return best;
  // 退而求其次：整体最近
  for (const c of candidates) {
    const r = (c.getBoundingClientRect && c.getBoundingClientRect()) || { top: 0, bottom: 0 };
    const ccy = (r.top + r.bottom) / 2;
    const dist = Math.abs(ccy - pcy);
    if (dist < bestDist) { bestDist = dist; best = c; }
  }
  return best;
}

// 最近获得焦点的元素：多表单页面里文档序第一个密码框常是「注册/找回密码」，
// 用户真正要填的是他刚点过的那一个
let pvLastFocus = null;
document.addEventListener('focusin', (e) => { pvLastFocus = e.target; }, true);

// 探测登录表单字段，返回 { username, password, passwordMirror }（前两项为 Element 或 null）。
// 用户名框优先级：autocomplete=username → label[for] 关联 → aria-label 关键字
// → name/id 关键字 → type email/text/tel → 视觉邻近度兜底（取密码框上方最近文本框）。
// 密码优先级：有布局体积的 password 框 → 可见的密码类文本框（并返回隐藏镜像框）。
function findLoginFields() {
  const inputs = getAllInputs();
  const pwFields = inputs.filter((el) => el.type === 'password' && isVisible(el));
  // 镜像候选必须包含「不可见」的 password 框：真实站点（IFCOS 实测）用的是
  // display:none，会被 isVisible 判否；但站点校验/提交只读它，漏同步则永远登录失败。
  const allPwFields = inputs.filter((el) => el.type === 'password');
  // 真密码框 = 有布局体积的 password 框。0×0 的 password 往往是镜像框，不能当输入目标。
  const sizedPw = pwFields.filter(pvHasSize);
  // 优先用最近聚焦的密码框；否则取文档序第一个
  let password = (pvLastFocus && sizedPw.includes(pvLastFocus) ? pvLastFocus : null)
    || sizedPw[0] || null;
  let passwordMirror = null;

  // 无可见 password 框：兼容「可见文本框 + 隐藏 password 镜像」的登录页
  // （实测 IFCOS：可见 input#t_password[type=text] 样式遮蔽，input#password[type=password]
  //  为 display:none 的镜像）。只在确实存在可见的密码类文本框时才改判，
  //  否则维持旧行为（取第一个 password 框）。
  if (!password) {
    const textPw = inputs.filter(
      (el) => isVisible(el) && pvHasSize(el) && isTextLike(el) && pvLooksLikePasswordText(el)
    );
    const picked = (pvLastFocus && textPw.includes(pvLastFocus) ? pvLastFocus : null) || textPw[0] || null;
    if (picked) {
      password = picked;
      // 用全部 password 框（含不可见）找镜像，别用可见集合
      passwordMirror = pvFindPasswordMirror(picked, allPwFields);
    } else {
      password = pwFields[0] || null;
    }
  }

  const allCandidates = inputs.filter(
    // 排除已选密码框：密码兜底为可见文本框时，它本身也是 text-like，不能被当成用户名
    (el) => isVisible(el) && isTextLike(el) && el.type !== 'password' && el !== password
  );
  // 用户名必须与密码框同一个表单：跨表单配对会把凭据填进另一个表单
  const scope = password && password.form ? password.form : null;
  const scoped = scope ? allCandidates.filter((el) => el.form === scope) : allCandidates;
  const candidates = scoped.length ? scoped : allCandidates;

  let username = null;

  // 1) autocomplete="username"（W3C 标准，现代登录表单标配）
  {
    const f = candidates.find(
      (el) => (el.getAttribute && el.getAttribute('autocomplete')) === 'username'
    );
    if (f) username = f;
  }

  // 2) <label for="id"> 关联的 input
  if (!username) {
    const f = candidates.find((el) => {
      const id = el.id;
      if (!id) return false;
      const labels = document.querySelectorAll('label[for]');
      for (const l of labels) {
        if (l.getAttribute('for') === id) return true;
      }
      return false;
    });
    if (f) username = f;
  }

  // 3) aria-label 含 user/用户/账号/邮箱
  if (!username) {
    const f = candidates.find((el) => {
      const a = (el.getAttribute && el.getAttribute('aria-label') || '').toLowerCase();
      return /user|用户|账号|邮箱/.test(a);
    });
    if (f) username = f;
  }

  // 4) name/id 含 user/email/account/login
  if (!username) {
    const f = candidates.find((el) => /user|email|account|login/i.test(el.name || el.id || ''));
    if (f) username = f;
  }

  // 5) type 为 email / tel（强信号，区别于普通文本框；普通文本框交给邻近度兜底）
  if (!username) {
    const f = candidates.find((el) => ['email', 'tel'].includes((el.type || '').toLowerCase()));
    if (f) username = f;
  }

  // 6) 视觉邻近度兜底：在剩余文本输入框里取与密码框上方最近者（应对无属性提示的裸文本框）
  if (!username && password) {
    username = nearestAbove(password, candidates);
  }

  return { username, password, passwordMirror };
}

// 模拟真实用户输入，触发框架事件。
// 首选 execCommand('insertText')：产生真实的 beforeinput/input 事件流（等同粘贴/键入），
// 能进入站点的按键级内部状态——部分安全登录框（如 InforCube）只从结构化 input 事件
// 同步内部模型，原生 setter + 合成事件会被判为"空口令"（点击登录只发 getLoginType
// 预检、不发 webLogin 且清空可见输入框）。execCommand 已废弃但 Chrome 稳定支持；
// 失败（返回 false / 值未落）时回退原生 setter + 合成事件（兼容 React16 以下等场景）。
function setNativeValue(el, value) {
  el.focus();
  const v = value != null ? String(value) : '';
  const nativeSetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
  try {
    if (nativeSetter) nativeSetter.call(el, '');
    el.select?.();
    const ok = typeof document.execCommand === 'function'
      && document.execCommand('insertText', false, v);
    if (ok && el.value === v) {
      valueCache.set(el, v);
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
  } catch { /* 回退原生 setter */ }
  if (nativeSetter) nativeSetter.call(el, v);
  else el.value = v;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  valueCache.set(el, v);
}

// 基于 findLoginFields 的结果填表，返回 { password, username } 是否填成功。
// 顺序约束（真机取证 InforCube）：必须先填用户名、最后填密码。该站点用户名框
// on:blur → getLoginType()，且 getLoginType 入口无条件清空 loginForm.userPasswd
// （防重放设计）。若密码先落、用户名框保持焦点，用户点登录瞬间用户名失焦触发
// 预检 → 刚填的密码被清 + 登录校验判"空口令"拒绝（可见症状：点登录密码被清空）。
// 先填用户名、密码最后落，预检在密码落值前完成（清空落在空值上无害），且填充
// 结束时焦点停在密码框——与真实用户输入顺序一致，点登录不再触发用户名失焦预检。
function fillForm(username, password, totp) {
  const { username: uEl, password: pEl, passwordMirror } = findLoginFields();
  let pwOk = false;
  let userOk = false;
  if (username && uEl) {
    setNativeValue(uEl, username);
    userOk = true;
  }
  if (password && pEl) {
    setPasswordValue(pEl, passwordMirror, password);
    pwOk = true;
  }
  // TOTP：优先 autocomplete=one-time-code，其次 otp/2fa/totp 关键字输入框
  if (totp) {
    try {
      const otpEl = [...document.querySelectorAll('input')].find((el) => {
        const ac = (el.getAttribute && el.getAttribute('autocomplete') || '').toLowerCase();
        const ph = (el.getAttribute && el.getAttribute('placeholder') || '').toLowerCase();
        const nm = (el.name || '').toLowerCase();
        return (el.type === 'text' || el.type === 'number' || el.type === '') &&
               (ac === 'one-time-code' || /otp|2fa|totp|verif/i.test(ph + nm));
      });
      if (otpEl) {
        setNativeValue(otpEl, totp);
        otpEl.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } catch {}
  }
  // 安全约束（旧实现已移除）：不再向 iframe postMessage 广播凭据——
  // targetOrigin '*' 会把明文密码投递给页面内所有跨域 iframe（广告/恶意页）。
  // 跨 frame 填充统一由 background 按 frameId 定向投递（DISCOVER/FILL_FRAME 协议）。
  return { password: pwOk, username: userOk };
}

// ── 填充后自动登录（设置开启时）：点击登录按钮 → Enter → 仅 POST 表单 requestSubmit ──
// 只在用户名与密码都填入成功、且字段值仍是我们填入的值时提交；一次填充只提交一次。
// 顺序以「人工操作」为准：站点登录多绑在按钮 click 上，先点按钮才能走站点自己的 JS。
// GET/未声明方法的表单额外挂守卫：站点没处理 submit 时阻止原生提交，否则账号密码
// 会被浏览器拼进 URL（实测 InCloud Rail 整页重载并把凭据写进地址栏与历史）。
function pvFindLoginButton(scopeEl) {
  const all = [...document.querySelectorAll('button, input[type="button"], input[type="submit"], a, [role="button"]')];
  const form = scopeEl && scopeEl.form;
  const inForm = form ? all.filter((el) => el.form === form) : [];
  const pool = inForm.length ? inForm : all;
  for (const el of pool) {
    if (!isVisible(el)) continue;
    const text = ((el.textContent || el.value || (el.getAttribute && el.getAttribute('aria-label')) || '') + '').toLowerCase();
    const looksSubmit =
      (el.type || '') === 'submit' ||
      /登\s*录|登陆|sign\s?in|log\s?in|submit|提交|进入|verify|验证/.test(text) ||
      (typeof el.matches === 'function' && el.matches('.login, .submit, .btn-login, .btn-submit, [data-action*="login" i]'));
    if (looksSubmit) return el;
  }
  return null;
}

function pvDispatchEnter(target) {
  const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, isComposing: false };
  target.dispatchEvent(new KeyboardEvent('keydown', init));
  target.dispatchEvent(new KeyboardEvent('keypress', init));
  target.dispatchEvent(new KeyboardEvent('keyup', init));
}

// 观察站点是否已响应（submit / click），用于判断 Enter 是否生效，避免重复提交
function pvWatchSubmitSignal() {
  let hit = false;
  const onSignal = () => { hit = true; };
  document.addEventListener('submit', onSignal, true);
  document.addEventListener('click', onSignal, true);
  return {
    get hit() { return hit; },
    stop() {
      if (typeof document.removeEventListener === 'function') {
        document.removeEventListener('submit', onSignal, true);
        document.removeEventListener('click', onSignal, true);
      }
    },
  };
}

// 返回 'button' | 'enter' | 'requestSubmit' | null
function pvSubmitAfterFill(username, password) {
  const { username: uEl, password: pEl } = findLoginFields();
  if (!uEl || !pEl) return null;
  // 站点可能在 input 事件里清空或改写字段：值不再是我们填的就不提交
  if (uEl.value !== String(username) || pEl.value !== String(password)) return null;
  const form = pEl.form || uEl.form || null;
  const method = form ? String(form.method || 'get').toLowerCase() : '';
  const isPost = method === 'post';

  // GET 表单守卫：凭据绝不能以查询串形式进 URL
  if (form && !isPost) {
    let guard = (e) => {
      if (!e.defaultPrevented && typeof e.preventDefault === 'function') e.preventDefault();
    };
    form.addEventListener('submit', guard, false);
    setTimeout(() => {
      if (!guard) return;
      try { form.removeEventListener('submit', guard, false); } catch { /* 忽略 */ }
      guard = null;
    }, 2000);
  }

  const btn = pvFindLoginButton(pEl);
  if (btn) {
    try { btn.click(); } catch { /* 忽略 */ }
    return 'button';
  }

  const watch = pvWatchSubmitSignal();
  try { pvDispatchEnter(pEl); } catch { /* 走 requestSubmit 兜底 */ }
  if (!form || !isPost || typeof form.requestSubmit !== 'function') {
    setTimeout(() => watch.stop(), 500);
    return 'enter';
  }
  setTimeout(() => {
    watch.stop();
    if (watch.hit) return; // Enter 已生效，不再重复提交
    const still = findLoginFields();
    if (!still.password) return; // 页面已离开登录态
    try { form.requestSubmit(); } catch { /* 忽略 */ }
  }, 500);
  return 'enter';
}

// 探测页面是否含登录表单
function detectLoginForm() {
  const { username, password } = findLoginFields();
  return { hasForm: !!(username || password), hasPassword: !!password };
}

// ─────────────────────────────────────────────────────────────
// 捕获重构（E）
// ─────────────────────────────────────────────────────────────

// 捕获登录表单提交，提取凭据草稿；提交后先暂存，确认「登录成功」才 ONLY 经
// sendMessage 发给 background 加密入队——失败场景（表单仍在、无导航）静默丢弃，
// 不弹保存提示。成功信号：SPA 路由变化（pushState、replaceState、hashchange、
// popstate，当场确认）/ 登录视图被移除或隐藏（SPA 成功后重渲染掉表单，当场确认）/
// 整页导航（无法当场判断成败——失败后刷新重试很常见，改走 CAPTURE_STASH 暂存 +
// 目的页 pvNavConfirm 确认，见 stashForNav）。
function captureSubmit() {
  // 提交后不立即上报：先暂存，等「登录成功信号」再发。真实依据（泛微 OA
  // 某内网 OA）：回车/点登录无论成败都会走到捕获路径，失败时站点弹错误提示并
  // 保留登录表单，只有成功才会导航或把登录视图重渲染掉。
  let pendingConfirm = null; // 待确认凭据（闭包持有，绝不落 DOM）
  let pendingSubmitScope = null; // SPA：submit 时表单未渲染密码框，待 MutationObserver 补抓
  let lastKnownCreds = null; // 输入时预存凭据，供点击瞬间 OA 已清空/销毁密码框时兜底
  let confirmTicks = 0; // 剩余轮询次数，归零判失败丢弃（用计数不用 Date.now：后台标签页定时器被节流时不会提前误判）
  let goneTicks = 0; // 密码框连续消失次数，达 2 才算成功——防提交动画短暂隐藏表单造成误判
  let pollTimer = null;
  const CONFIRM_TICKS = 30; // 确认窗口 15s（500ms/次）
  const GONE_TICKS_NEEDED = 2;

  // 登录字段缓存：click/input/keydown 是高频事件，若每次都全 DOM 扫描
  // （collectInputs 对 document 与每个 shadowRoot 各做 querySelectorAll('*')），
  // 复杂页面每次点击/按键都会有可感知卡顿。缓存 1 秒，DOM 结构变化时立即失效。
  let fieldsCache = null;
  let fieldsCacheAt = 0;
  function getLoginFieldsCached() {
    const now = Date.now();
    if (fieldsCache && now - fieldsCacheAt < 1000) return fieldsCache;
    fieldsCache = findLoginFields();
    fieldsCacheAt = now;
    return fieldsCache;
  }

  // 全局实时缓存 + 凭据预存：任意输入框的值变化都记入闭包 WeakMap（不写 DOM 属性），
  // 同时预存当前登录表单的 {username,password}（已确认受控组件原生 .value 有效），
  // 供点击登录瞬间 OA 已清空/销毁密码框时兜底取值。
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (!(t && t instanceof HTMLInputElement)) return;
    valueCache.set(t, t.value != null ? t.value : '');
    const { username, password } = getLoginFieldsCached();
    // 任一登录字段变化都重算预存（兼容先填密码后填用户名，或改其中一项）
    if (password && (t === password || t === username)) {
      const pv = password.value != null ? password.value : '';
      const uv = username && username.value != null ? username.value : '';
      if (pv) lastKnownCreds = { username: uv, password: pv };
    }
  }, true);

  // 成功信号 1：整页导航（服务端重定向的登录流程）。离开瞬间无法判断成败——
  // 失败后点浏览器刷新重试是很常见的操作，直接当成功会上报（真机踩坑：OA 输错
  // 密码→刷新→误弹"密码已更改"）。因此改为把凭据加密暂存到 background（按
  // tabId 持有），由目的页的 pvNavConfirm 报告本页是否仍是登录页后再决定
  // 入队还是丢弃。
  window.addEventListener('pagehide', () => {
    if (pendingConfirm) stashForNav(pendingConfirm);
    pendingConfirm = null;
  });

  // 成功信号 2：SPA 站内导航（hashchange/popstate 事件可跨隔离世界送达）。
  // 注意：不要覆盖 history.pushState/replaceState——内容脚本运行在隔离世界，
  // 对隔离世界 history 的赋值影响不到页面主世界的调用（历史实现是无效路径，
  // pushState 类 SPA 成功由下方的登录视图消失轮询兜底）。
  window.addEventListener('hashchange', () => { if (pendingConfirm) sendCaptureNow(); });
  window.addEventListener('popstate', () => { if (pendingConfirm) sendCaptureNow(); });

  function sendCaptureNow() {
    if (!pendingConfirm) return;
    sendCapture(pendingConfirm);
    pendingConfirm = null;
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  }

  // 成功信号 3：轮询确认——登录视图被移除/隐藏（SPA 登录成功后重渲染掉登录表单）
  function armPoll() {
    if (pollTimer) return;
    const tick = () => {
      pollTimer = null;
      if (!pendingConfirm) return;
      const { password } = findLoginFields();
      if (!password || !isVisible(password)) {
        if (++goneTicks >= GONE_TICKS_NEEDED) { sendCaptureNow(); return; }
      } else {
        goneTicks = 0; // 表单又回来了（提交动画结束/失败后重新可见）
        if (--confirmTicks <= 0) { pendingConfirm = null; return; } // 无成功信号 → 判登录失败，丢弃
      }
      pollTimer = setTimeout(tick, 500);
    };
    pollTimer = setTimeout(tick, 500);
  }

  // 从当前文档实时提取凭据（document 级，兼容 form 或 JS 页）
  function extractCreds() {
    const { username, password } = findLoginFields();
    const pwVal = getValue(password);
    if (!password || !pwVal) return null;
    return {
      username: username ? getValue(username).trim() : '',
      password: pwVal,
    };
  }

  function findFormScope(node) {
    // 向上找 form；找不到（JS 页常无 form 包裹）则退回取包含密码框和用户名框的公共容器
    let el = node;
    while (el && el !== document.body) {
      if (el instanceof HTMLFormElement) return el;
      el = el.parentElement;
    }
    const pw = document.querySelector('input[type="password"]');
    if (!pw) return document.body;
    const user = document.querySelector('input[type="email"], input[type="text"], input[type="tel"]');
    if (user && pw) {
      let ancestor = user.parentElement;
      while (ancestor && !ancestor.contains(pw)) ancestor = ancestor.parentElement;
      return ancestor || document.body;
    }
    return pw.form || pw.closest('div, section, fieldset') || document.body;
  }

  function onCaptureTriggered(scope) {
    // 安全约束：不再向 DOM 写任何调试属性（旧实现 data-pv-cred 会把用户名+密码前缀
    // 暴露给页面脚本，data-pv-oncapture 等探针也一并移除——页面可读一切 data-* 属性）
    if (!scope) return;
    let cred = extractCreds();
    // 兜底：点登录瞬间 OA 可能已清空/销毁密码框，extractCreds 当场失败，
    // 用输入阶段实时预存的 lastKnownCreds（存在闭包 WeakMap 中）。
    if (!cred && lastKnownCreds) cred = lastKnownCreds;
    if (!cred) return;
    lastKnownCreds = null;
    // 重复提交（连点/改密重试）总是用最新凭据覆盖暂存——否则旧错误凭据会被成功信号发出
    pendingConfirm = cred;
    confirmTicks = CONFIRM_TICKS;
    goneTicks = 0;
    armPoll();
  }

  // 1) 原生 submit（捕获阶段），若密码框尚未渲染则记下 scope 待补抓
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    const cred = extractCreds();
    if (!cred && !findLoginFields().password) {
      pendingSubmitScope = form; // SPA 懒加载密码框，等 MutationObserver 补抓
      return;
    }
    onCaptureTriggered(form);
  }, true);

  // 2) JS 提交兜底：点疑似提交按钮时抓凭据
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    const { password } = getLoginFieldsCached();
    if (!password) return;
    // 只认落在登录表单范围内的点击。scope 由密码框反推得到，
    // 若不先做这一步，页面上任何文字像"登录"的链接都会被当成提交。
    const scope = findFormScope(t) || password.form || password.closest('form') || document.body;
    if (!scope.contains(t)) return;
    // 增强：OA 等 SPA 的登录按钮是 <div role=null>，closest 匹配不到，
    // 此时用点击元素自身作为触发源，兼容非标准登录按钮。
    const btn = t.closest('button, input[type="button"], input[type="submit"], a, [role="button"]') || t;
    const text = (btn.textContent || btn.value || btn.getAttribute('aria-label') || '').toLowerCase();
    const looksSubmit =
      btn.type === 'submit' ||
      /登\s*录|登陆|sign\s?in|log\s?in|submit|提交|进入|verify|验证/.test(text) ||
      btn.matches('.login, .submit, .btn-login, .btn-submit, [data-action*="login" i]');
    if (!looksSubmit) return;
    onCaptureTriggered(findFormScope(btn));
  }, true);

  // 3) Enter 提交兜底：泛微 OA 等 formless SPA 按回车直接调登录接口——
  //    页面无 <form>（无 submit 事件）、无按钮点击，前两条路径全部漏触发
  //    （真机取证：某内网 OA）。仅在回车落在已识别登录表单的
  //    用户名/密码框上时触发，避免页面其他输入框回车误报；IME 组合中跳过。
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    const t = e.target;
    if (!(t instanceof HTMLInputElement)) return;
    const { username, password } = getLoginFieldsCached();
    if (!password || (t !== username && t !== password)) return;
    onCaptureTriggered(findFormScope(t));
  }, true);

  // SPA 懒加载：监测文档中新插入的 input[type="password"]，补抓之前遗漏的 submit
  let mo = null;
  if (typeof MutationObserver !== 'undefined') {
    mo = new MutationObserver(() => {
      fieldsCacheAt = 0; // DOM 结构变化：字段缓存立即失效
      if (pendingSubmitScope) {
        const cred = extractCreds();
        if (cred) {
          const s = pendingSubmitScope;
          pendingSubmitScope = null;
          onCaptureTriggered(s);
        }
      }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
  }
}

// MV3 的 chrome.runtime.sendMessage 返回 Promise：try/catch 只能抓同步抛出的
// 异常，抓不到「没有接收方」的异步拒绝（后台未监听该类型 / Service Worker 重启 /
// 页面被丢弃）。所有 fire-and-forget 调用统一走 pvSend，失败静默丢弃。
function pvSend(msg) {
  try {
    const p = chrome.runtime.sendMessage(msg);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* 上下文失效（孤儿世界竞态），静默丢弃 */ }
}

// 仅经 sendMessage 把凭据草稿发给 background（绝不直接发网络/写库）
function sendCapture(cred) {
  if (!cred || !runtimeAlive()) return;
  const domain = pvScopeHere();
  // 新的一次登录尝试说明上一次的填充已过期：清掉补种状态，
  // 否则旧密码会被重新注入本页第一个空登录框
  pvClearLastFill();
  pvSend({
    type: 'CAPTURE',
    username: cred.username,
    password: cred.password,
    domain,
    url: location.origin,
    title: document.title || domain,
  });
}

// 整页导航时把待确认凭据暂存给 background（加密后按 tabId 持有），
// 由目的页的 pvNavConfirm 报告决定入队或丢弃。域名/来源由 background
// 按 sender 推导，与 CAPTURE 同一信任口径。
function stashForNav(cred) {
  if (!cred || !runtimeAlive()) return;
  pvClearLastFill();
  pvSend({
    type: 'CAPTURE_STASH',
    username: cred.username,
    password: cred.password,
    title: document.title || '',
  });
}

// 导航确认：本页装载（或 bfcache 恢复）后向 background 报告「本页是否仍是登录页」。
// 判据只看密码框：仅邮箱/搜索框的落地页不是登录页；仍是登录页（刷新重试/失败重渲染）
// → background 丢弃暂存；非登录页（登录成功的目的地）→ background 确认入队。
// 观察窗 5s：SPA 页登录表单可能晚于脚本装载才渲染，窗口内一旦出现密码框立即报告，
// 等满窗口仍无密码框才报告"非登录页"。
// 仅主 frame 报告（iframe 不参与；background 侧另有创建 frame 的 frameId 校验兜底）。
(function pvNavConfirm() {
  if (!runtimeAlive()) return;
  if (typeof window === 'undefined' || window !== window.top) return;
  let reported = false;
  function report(hasPassword) {
    if (reported || !runtimeAlive()) return;
    reported = true;
    pvSend({ type: 'CAPTURE_NAV_RESULT', hasPassword });
  }
  for (const d of [0, 600, 1500, 3000, 5000]) {
    setTimeout(() => {
      try { if (detectLoginForm().hasPassword) report(true); } catch {}
    }, d);
  }
  setTimeout(() => report(false), 5300);
  // bfcache 恢复（如失败登录后按返回键回到登录页）：恢复出的很可能仍是登录页，
  // 若暂存尚未被目的页报告消费，这里重报一次"是登录页"把它丢掉。
  window.addEventListener('pageshow', (e) => {
    if (!(e && e.persisted)) return;
    reported = false;
    try { if (detectLoginForm().hasPassword) report(true); } catch {}
  });
})();

captureSubmit();

// ─────────────────────────────────────────────────────────────
// 多账号浮层下拉：账号输入框聚焦时，查询本域名所有保存的账号，
// 在输入框下方渲染浮层供用户选择；点击即委托 background 填充对应账号+密码。
// 样式由 manifest 的 content_scripts.css 注入（overlay.css）——扩展样式表
// 不受页面 CSP 的 style-src 限制；内联 <style> 在严格 CSP 站点会被拦截。
// ─────────────────────────────────────────────────────────────

let pvOverlayEl = null;
let pvOverlayAnchor = null;

function pvCloseOverlay() {
  if (pvOverlayEl && pvOverlayEl.parentNode) pvOverlayEl.parentNode.removeChild(pvOverlayEl);
  pvOverlayEl = null;
  pvOverlayAnchor = null;
}

function pvPositionOverlay(inputEl) {
  if (!pvOverlayEl || !inputEl) return;
  const r = inputEl.getBoundingClientRect();
  const top = r.bottom + window.scrollY;
  const left = r.left + window.scrollX;
  pvOverlayEl.style.top = top + 'px';
  pvOverlayEl.style.left = left + 'px';
  pvOverlayEl.style.setProperty('--pv-minw', Math.max(r.width, 160) + 'px');
}

function pvShowOverlay(inputEl, matches, locked) {
  pvCloseOverlay();
  // 锁定态不显示浮层：解锁入口交给通知与自动打开扩展（2026-12-10）
  if (locked) return;
  // 网站没有保存账号：不创建浮层，不显示任何提示
  if (!matches || !matches.length) return;
  const el = document.createElement('div');
  el.id = 'pv-acct-overlay';
  for (const m of matches) {
    const item = document.createElement('div');
    item.className = 'pv-item';
    const u = document.createElement('span');
    u.className = 'pv-u';
    u.textContent = m.username || '(无用户名)';
    item.appendChild(u);
    item.addEventListener('mousedown', (ev) => {
      // 只响应真实用户点击：页面脚本可对可预测的浮层节点 dispatchEvent 伪造
      // mousedown，若采信会把凭据填进页面并让脚本读到（isTrusted 为 false）。
      if (!ev.isTrusted) return;
      ev.preventDefault(); // 避免输入框先失焦
      pvCloseOverlay();
      // 凭据不落到 content 世界：委托 background 取条目并走 frame 定向 FILL
      try { pvSend({ type: 'FILL_TAB', key: m.id }); } catch { /* 孤儿世界 */ }
    });
    el.appendChild(item);
  }
  document.body.appendChild(el);
  pvOverlayEl = el;
  pvOverlayAnchor = inputEl;
  pvPositionOverlay(inputEl);
}

// 查询失败（扩展未连接 / Native 宿主刚启动）时短暂退避重试：
// 单次失败就放弃会导致「聚焦账号框后浮层不出现」，用户必须重新聚焦才行。
const PV_QUERY_RETRY_DELAYS = [200, 400, 800];

function pvSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function pvQueryAccounts(domain) {
  for (let i = 0; i <= PV_QUERY_RETRY_DELAYS.length; i++) {
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'CONTENT_QUERY', domain });
      if (resp) return resp;
    } catch {
      // 扩展未就绪/未连接：退避后重试，仍失败则由调用方放弃本次聚焦
    }
    if (i < PV_QUERY_RETRY_DELAYS.length) await pvSleep(PV_QUERY_RETRY_DELAYS[i]);
  }
  return null;
}

// 账号框聚焦 → 查询并弹浮层
async function pvOnAccountFocus() {
  const { username } = findLoginFields();
  if (!username) return;
  const domain = pvScopeHere();
  const resp = await pvQueryAccounts(domain);
  if (!resp) return;
  // 响应回来时焦点可能已离开账号框（用户快速切换/点击），此时不再弹浮层
  if (document.activeElement !== username) return;
  pvShowOverlay(username, resp.locked ? null : resp.matches, !!resp.locked);
}

function pvInitAccountOverlay() {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
  // 事件委托：账号框在 SPA 中可能晚于脚本注入才出现，用捕获阶段 focus 监听 document。
  document.addEventListener('focus', (e) => {
    const t = e.target;
    if (!(t instanceof HTMLInputElement)) return;
    const { username } = findLoginFields();
    if (t === username) pvOnAccountFocus();
  }, true);
  // 点击页面其他地方关闭浮层
  document.addEventListener('mousedown', (e) => {
    if (pvOverlayEl && !pvOverlayEl.contains(e.target) && e.target !== pvOverlayAnchor) {
      pvCloseOverlay();
    }
  }, true);
  // 滚动/缩放时重定位，避免浮层错位
  window.addEventListener('scroll', () => { if (pvOverlayEl && pvOverlayAnchor) pvPositionOverlay(pvOverlayAnchor); }, true);
  // 适时清理（页面导航）
  window.addEventListener('pagehide', pvCloseOverlay);
}

pvInitAccountOverlay();

// ── 作用域与层级匹配（与 src/url.js 方案 B、background 同一口径）──
// 作用域＝host 或 host:port；http=80 / https=443 视为默认端口省略。
// 凭据只允许落进与目标作用域层级匹配、且端口一致的 frame：跨域 iframe（广告/恶
// 意页）即使收到填充消息也拒绝落值，防止顶级站点凭据被投递进第三方 frame 后被读取。
function normalizeHost(h) {
  if (!h) return '';
  const s = String(h).trim().toLowerCase();
  const m = /^([a-z0-9._-]+)(?::(\d+))?$/.exec(s);
  if (!m) return s.replace(/^www\./, '');
  const host = m[1].replace(/^www\./, '');
  return m[2] ? `${host}:${m[2]}` : host;
}

// 当前页作用域：优先 location.host（含端口，默认端口由浏览器省略，天然与口径一致）；
// 测试沙箱可能只提供 hostname，回退到它。
function pvScopeHere() {
  const raw = typeof location === 'undefined' ? '' : (location.host || location.hostname || '');
  return normalizeHost(raw);
}

function isSubdomainOf(a, b) {
  const sa = String(a).split('.');
  const sb = String(b).split('.');
  if (sa.length <= sb.length) return false;
  const tail = sa.slice(sa.length - sb.length);
  return tail.every((seg, i) => seg === sb[i]);
}

function splitScope(scope) {
  const s = String(scope || '').trim().toLowerCase();
  if (!s) return { host: '', port: '' };
  const i = s.lastIndexOf(':');
  if (i < 0) return { host: s, port: '' };
  return { host: s.slice(0, i), port: s.slice(i + 1) };
}

// 方向与 background/engine 一致：当前页必须是条目作用域的本身或子域，且端口一致。
// 反向（条目在更深子域、当前页是父域/异端口）不匹配，避免越级投递。
function hostWithin(host, scope) {
  const p = splitScope(host);
  const e = splitScope(scope);
  if (!p.host || !e.host) return false;
  if (p.port !== e.port) return false;
  return p.host === e.host || isSubdomainOf(p.host, e.host);
}

// ── 填充补种：SPA 站点（如 InforCube）会在装载后按 getLoginType 等接口重建认证
// 面板，刚填好的值随节点重建被丢。填充成功后 1.2s/2.8s 两次检查：仅当字段为空
// （被重建/被清）才补填；用户已改填其他值（非空且≠我们所填）时绝不覆盖。
let pvRefillTimers = [];
let pvLastFill = null;

// 清掉上一次的填充状态（捕获到新凭据时调用）：
// 补种会把旧密码重新注入当前页第一个空登录框，登录尝试发生后必须停止补种
function pvClearLastFill() {
  pvLastFill = null;
  for (const t of pvRefillTimers) clearTimeout(t);
  pvRefillTimers = [];
}
function pvArmRefill(delays) {
  if (!pvLastFill) return;
  for (const t of pvRefillTimers) clearTimeout(t);
  pvRefillTimers = delays.map((d) => setTimeout(() => {
    if (!runtimeAlive()) return;
    try {
      const { username: uEl, password: pEl, passwordMirror } = findLoginFields();
      let did = false;
      // 同 fillForm 的顺序约束：先用户名后密码，理由见 fillForm 注释
      if (uEl && uEl.value === '') { setNativeValue(uEl, pvLastFill.username); did = true; }
      if (pEl && pEl.value === '') { setPasswordValue(pEl, passwordMirror, pvLastFill.password); did = true; }
      if (did) console.debug('[pv] 检测到填充值被站点清空，已补填');
    } catch { /* 隔离世界失效，忽略 */ }
  }, d));
}
// SPA 站内导航（换票据 hash 轮换/pushState）后认证面板可能被重建——
// 重新拉起补种校验窗口（600ms/1.8s/3.5s/6s），覆盖导航竞态。
// 注意：不监听点击补种——InforCube 类站点在点击登录时「读取内部状态后主动清空」
// 密码框（反键盘记录设计），点击后补种会把密码塞回已提交的表单，违背站点安全行为。
// 导航后先确认当前页仍是登录页：否则会把旧密码重新注入新页面的第一个空登录框。
function pvOnSpaNav() {
  if (!pvLastFill) return;
  let hasPw = false;
  try { hasPw = !!findLoginFields().password; } catch { hasPw = false; }
  if (!hasPw) { pvClearLastFill(); return; }
  pvArmRefill([600, 1800, 3500, 6000]);
}
window.addEventListener('hashchange', pvOnSpaNav);
window.addEventListener('popstate', pvOnSpaNav);

// 监听来自 background 的消息（必须同步响应）
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'DISCOVER') {
    // 无敏感信息发现：本 frame 含密码框且域名与目标层级匹配时，上报自身
    // （sender.frameId/sender.url 由 background 侧二次校验后才定向投递凭据）
    try {
      const scope = normalizeHost(msg.domain);
      const here = pvScopeHere();
      const { password } = findLoginFields();
      if (scope && password && hostWithin(here, scope)) {
        pvSend({ type: 'FILL_FRAME', fillId: msg.fillId, domain: here });
      }
    } catch {}
    return; // 无需同步响应
  }
  if (msg.type === 'FILL') {
    try {
      // fail-closed：目标域名缺失或不匹配时拒绝填充
      const scope = normalizeHost(msg.domain);
      const here = pvScopeHere();
      if (!scope || !hostWithin(here, scope)) {
        sendResponse({ success: false, reason: 'domain-mismatch' });
        return; // 同步，不保持通道
      }
      const ok = fillForm(msg.username, msg.password, msg.totp);
      let submitted = null;
      if (ok.password) {
        pvLastFill = { username: msg.username, password: msg.password, totp: msg.totp };
        // 开启自动登录且两字段都填入成功才提交；提交后停止补种
        if (msg.autoSubmit === true && ok.username) {
          submitted = pvSubmitAfterFill(msg.username, msg.password);
        }
        if (submitted) pvClearLastFill();
        else pvArmRefill([1200, 2800]);
      }
      sendResponse({ success: ok.password || ok.username, password: ok.password, username: ok.username, submitted });
    } catch (e) {
      sendResponse({ success: false, error: e.message });
    }
    return; // 同步
  } else if (msg.type === 'SHOW_ACCOUNTS') {
    // 解锁后多号自动弹层：只接收账号摘要（无密码），域名与表单都要校验
    try {
      const scope = normalizeHost(msg.domain);
      const here = pvScopeHere();
      const matches = (Array.isArray(msg.matches) ? msg.matches : [])
        .filter((m) => m && m.id)
        .map((m) => ({ id: String(m.id), title: String(m.title || ''), username: String(m.username || '') }));
      if (!scope || !hostWithin(here, scope) || !matches.length) {
        sendResponse({ shown: false, reason: 'domain-mismatch' });
        return;
      }
      const { username, password } = findLoginFields();
      const anchor = username || password;
      if (!anchor) {
        sendResponse({ shown: false, reason: 'no-form' });
        return;
      }
      pvShowOverlay(anchor, matches, false);
      sendResponse({ shown: true, count: matches.length });
    } catch (e) {
      sendResponse({ shown: false, error: e.message });
    }
    return; // 同步
  } else if (msg.type === 'DETECT') {
    try {
      sendResponse(detectLoginForm());
    } catch (e) {
      sendResponse({ hasForm: false, hasPassword: false, error: e.message });
    }
    return; // 同步
  }
});

// 自愈标记：background 的 onInstalled 探针据此判定本页是否已装载「当前实例」的
// content script（孤儿页可凭此与存活页区分）。标记打在隔离世界 globalThis 上，
// 页面脚本不可见；同页重装载后新世界的此标志为 undefined，从而触发重新装载。
globalThis.__pvContentLoaded = true;

// 诊断/测试入口：暴露到隔离世界（页面脚本不可见），vm 单测与 CDP 取证直接调用
globalThis.findLoginFields = findLoginFields;
globalThis.detectLoginForm = detectLoginForm;
globalThis.pvShowOverlay = pvShowOverlay;
})();
