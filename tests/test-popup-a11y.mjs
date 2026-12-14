// popup 无障碍契约：
// ① 「待保存」标签必须指向自己的 tabpanel，不能和「安全概况」共用同一个；
// ② 不存在的 .ivp / data-scheme 样式不应留着（死代码，且将来被启用会与暗色变量打架）；
// ③ tablist 用 roving tabindex，就必须支持左右方向键切换。
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'extension', 'popup.html'), 'utf8');
const js = fs.readFileSync(path.join(ROOT, 'extension', 'popup.js'), 'utf8');

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ① 每个标签的 aria-controls 必须指向 labelledby 自己的 tabpanel
{
  const m = html.match(/id="tab-pending"[^>]*aria-controls="([^"]+)"/);
  assert.ok(m, '未找到 #tab-pending 的 aria-controls');
  const panelId = m[1];
  assert.notStrictEqual(panelId, 'overview-panel', '待保存标签不得复用安全概况的面板');
  const panel = new RegExp(`id="${panelId}"[^>]*role="tabpanel"[^>]*aria-labelledby="tab-pending"`);
  assert.match(html, panel, `#${panelId} 应是 aria-labelledby="tab-pending" 的 tabpanel`);
  ok('待保存标签有独立 tabpanel');
}

// ② 死代码样式已移除
{
  assert.doesNotMatch(html, /body\.ivp/, 'body.ivp 是死代码，应删除');
  assert.doesNotMatch(html, /data-scheme=/, 'data-scheme 是死代码，应删除');
  ok('死代码样式已移除');
}

// ③ tablist 支持左右方向键
{
  // 只查"文件里出现过 ArrowLeft"会被注释/无关字符串满足：必须落在 keydown 处理块内
  const kd = (js.match(/addEventListener\(\s*['"]keydown['"][\s\S]{0,1500}/) || [''])[0];
  assert.ok(kd.includes('ArrowLeft'), 'popup.js 的 keydown 处理函数内应处理 ArrowLeft');
  assert.ok(kd.includes('ArrowRight'), 'popup.js 的 keydown 处理函数内应处理 ArrowRight');
  ok('tablist 支持左右方向键（keydown 处理块内）');
}

// ④ 三个数字设置项必须有可编程标签（label[for]）：它们是安全关键项，
//    读屏软件会念成未命名数字框，点说明文字也不会聚焦输入框
for (const id of ['quick-unlock-reauth', 'auto-lock', 'default-expiry']) {
  const labelRe = new RegExp(`<label[^>]*for="${id}"[^>]*>[^<]+</label>`);
  assert.match(html, labelRe, `#${id} 必须有 label[for] 关联`);
}
ok('三个数字设置项有关联标签');

console.log(`\npopup 无障碍契约测试 ${pass} 项通过 ✅`);
