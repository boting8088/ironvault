// AutoType 模板构建（纯函数、零依赖）。
// 模板 token：{USER} {PASSWORD} {TOTP} 取字段值，{TAB} {ENTER} 为控制键；
// 其余文本原样保留，但其中的特殊字符（()+^%{}[]~）在目标层有语法含义，
// 统一由本模块加 {} 包裹转义；合成结果交由 util.js 的静态脚本层发送。

// 字面文本转义：特殊字符加 {} 包裹后按字面键入
function escapeLiteral(s) {
  return String(s).replace(/([()+^%{}[\]~])/g, '{$1}');
}

// SendKeys 无法按字面键入 CR/LF/TAB：换行会被当作 ENTER、TAB 变成 Tab 键，
// 这类字符一旦混进密码就会向目标窗口注入按键（提前提交表单、确认对话框）。
// 无法按字面表达就必须显式拒绝，而不是静默改变输入流。
const CONTROL_CHARS = /[\r\n\t]/;

// 构建最终序列文本。values 缺少某字段值（undefined/null）时报 ok:false；
// 空字符串字段合法（什么都不键入）。返回 { ok:true, send, parts } 或 { ok:false, reason }。
// send 为 SendKeys 转义串（legacy 后端用）；parts 为结构化片段
// （{kind:'text',value} 原始未转义文本 / {kind:'key',value:'TAB'|'ENTER'}），
// 供剪贴板粘贴后端整段插入，避免逐字符模拟 Shift 丢字。
export function buildAutotype(seq, values = {}) {
  const src = String(seq == null ? '' : seq);
  if (!src) return { ok: false, reason: '空序列' };
  const missing = [];
  const parts = [];
  const rawParts = [];
  let controlError = '';
  const chunks = src.split(/(\{[A-Za-z]+\})/g).filter((chunk) => chunk !== '');
  for (const chunk of chunks) {
    if (controlError) break;
    const m = /^\{([A-Za-z]+)\}$/.exec(chunk);
    if (!m) {
      if (CONTROL_CHARS.test(chunk)) {
        controlError = '序列含换行或制表符（无法按字面键入）';
        break;
      }
      parts.push(escapeLiteral(chunk));
      rawParts.push({ kind: 'text', value: chunk });
      continue;
    }
    // token 大小写不敏感：CLI 预检用 /\{PASSWORD\}/i，模块若大小写敏感，
    // {password} 会被当字面量键入，用户却以为凭据已输入
    const token = m[1].toUpperCase();
    if (token === 'TAB') { parts.push('{TAB}'); rawParts.push({ kind: 'key', value: 'TAB' }); continue; }
    if (token === 'ENTER') { parts.push('{ENTER}'); rawParts.push({ kind: 'key', value: 'ENTER' }); continue; }
    if (token === 'USER' || token === 'PASSWORD' || token === 'TOTP') {
      const v = values[token] !== undefined ? values[token] : values[m[1]];
      if (v === undefined || v === null) {
        missing.push(token);
        continue;
      }
      const s = String(v);
      if (CONTROL_CHARS.test(s)) {
        controlError = '字段 ' + token + ' 的值含换行或制表符（无法按字面键入）';
        break;
      }
      parts.push(escapeLiteral(s));
      rawParts.push({ kind: 'text', value: s });
      continue;
    }
    // 未识别 token：按字面文本键入（含花括号）
    parts.push(escapeLiteral(chunk));
    rawParts.push({ kind: 'text', value: chunk });
  }
  if (controlError) return { ok: false, reason: controlError };
  if (missing.length) {
    return { ok: false, reason: '序列缺少字段值: ' + missing.join(', ') };
  }
  return { ok: true, send: parts.join(''), parts: rawParts };
}
