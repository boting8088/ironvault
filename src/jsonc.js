// JSONC 注释剥离（零依赖）：// 行注释、/* */ 块注释、字符串内的符号与转义保持不变，
// 并去除 UTF-8 BOM。config.js / host.js / native-host / E2E 脚本共用同一实现，
// 避免各入口对同一份 server.json 解析口径不一致。
export function stripJsonComments(text) {
  if (text == null) return '';
  let s = String(text);
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1); // UTF-8 BOM
  let res = '';
  let inStr = false;
  let strCh = '';
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const next = i + 1 < s.length ? s[i + 1] : '';
    if (inLine) {
      if (c === '\n' || c === '\r') { res += c; inLine = false; }
      continue;
    }
    if (inBlock) {
      if (c === '*' && next === '/') { inBlock = false; i++; }
      continue;
    }
    if (inStr) {
      res += c;
      if (c === '\\') { res += s[i + 1] || ''; i++; continue; }
      if (c === strCh) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") { inStr = true; strCh = c; res += c; continue; }
    if (c === '/' && next === '/') { inLine = true; i++; continue; }
    if (c === '/' && next === '*') { inBlock = true; i++; continue; }
    res += c;
  }
  return res;
}
