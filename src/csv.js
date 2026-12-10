// CSV 读写（零依赖）。import（cli.js）与 export（cli.js）及测试共用同一对函数，
// 保证「导出的文件一定能被 import 读回」这一往返性质。
// 解析支持引号包裹、引号内逗号、CRLF/LF/裸 CR 行尾。
// 关键：引号内的 \r / \r\n 属于字段数据，必须原样保留——否则导出再导入会被静默改写。

// 字段含引号/逗号/换行时加引号包裹（内部引号翻倍转义），其余原样。
export function csvField(v) {
  const s = String(v == null ? '' : v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// 行数组 → CSV 文本（CRLF 行尾，Excel 友好）
export function toCsv(rows) {
  return (rows || []).map((r) => (r || []).map(csvField).join(',')).join('\r\n');
}

// 简易 CSV 解析：支持引号包裹、引号内逗号、CRLF/LF/裸 CR 换行（自 cli.js 抽出共用）
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let rowStarted = false; // 本行是否已经出现过内容（区分「空行」与「只有空字段的行」）
  const s = String(text == null ? '' : text);

  const endRow = () => {
    // 完全空行（没有任何内容）跳过：否则会多出一个单空字段行，
    // 与「只有空字段的真实行」形状相同，导入时无法区分
    if (!rowStarted && field === '' && row.length === 0) {
      row = [];
      field = '';
      return;
    }
    row.push(field);
    rows.push(row);
    row = [];
    field = '';
    rowStarted = false;
  };

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      // 引号内一律作为数据：\r 与 \r\n 原样保留
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
      continue;
    }
    // 只有字段开头的引号才开启引用模式；字段中途的裸引号是数据
    if (c === '"' && field === '') { inQuotes = true; rowStarted = true; continue; }
    if (c === ',') { row.push(field); field = ''; rowStarted = true; continue; }
    if (c === '\r') {
      if (s[i + 1] === '\n') i++;
      endRow();
      continue;
    }
    if (c === '\n') { endRow(); continue; }
    field += c;
    rowStarted = true;
  }
  if (rowStarted || field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}
