// 浮层宽度契约：CSS 里的 !important 会压过 JS 设的内联样式，
// 所以宽度必须走 CSS 自定义属性（JS 设 --pv-minw，CSS 用 var() 消费）。
// 这是源码级契约测试：检查两端确实按这个约定写，防止改动后浮层宽度静默失效。
// 注意：匹配前必须先剥注释——被注释掉的声明同样能命中正则（假绿），
// 而 `style.minWidth === ''` 这类比较又会被过宽的正则误伤（假红）。
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const cssRaw = fs.readFileSync(path.join(ROOT, 'extension', 'overlay.css'), 'utf8');
const jsRaw = fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');

// 剥注释：CSS 只需块注释；JS 的 // 注释要避开 http:// 这类协议冒号
const stripCss = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '');
const stripJs = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const css = stripCss(cssRaw);
const js = stripJs(jsRaw);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// 剥注释本身要自证有效（否则下面的断言仍可能被注释满足）
{
  const probeCss = stripCss('a{/* min-width:1px var(--pv-minw); */}');
  assert.doesNotMatch(probeCss, /--pv-minw/, '剥注释必须真的移除被注释掉的声明');
  const probeJs = stripJs("const u='http://x'; // style.minWidth = 1");
  assert.match(probeJs, /http:\/\/x/, '剥 JS 注释不得吃掉字符串里的 http://');
  assert.doesNotMatch(probeJs, /minWidth/, '剥 JS 注释必须移除被注释掉的赋值');
}
ok('注释剥离器自证（块注释与行注释都真的被移除）');

assert.match(
  css,
  /min-width:[^;]*var\(--pv-minw/,
  'overlay.css 应通过 var(--pv-minw) 消费宽度，否则 !important 会压过 JS 的内联样式'
);
ok('CSS 通过 --pv-minw 消费宽度');

assert.match(
  js,
  /setProperty\(\s*['"]--pv-minw['"]/,
  'content.js 应设置 --pv-minw 自定义属性'
);
ok('content.js 设置 --pv-minw');

// 只禁"赋值"，不误伤 style.minWidth === '' 这类比较；同时禁掉另一种绕过路径
assert.doesNotMatch(
  js,
  /\.style\.minWidth\s*=(?!=)/,
  'content.js 不应再直接写 style.minWidth（会被 !important 覆盖，属于死代码）'
);
assert.doesNotMatch(
  js,
  /setProperty\(\s*['"]min-width['"]/i,
  'content.js 不应通过 setProperty 直接写 min-width（同样会被 !important 覆盖）'
);
ok('content.js 不再直接写 minWidth / min-width');

// 浮层尺寸必须同时夹住下界与上界：min-width 胜过 max-width，
// 只夹 max-width 时宽输入框会让浮层越过视口右缘；max-height 不夹视口高度时
// 矮视口下列表底部够不着。
assert.match(
  css,
  /min-width:min\(var\(--pv-minw[^;]*100vw/,
  'min-width 必须与视口宽度一起夹紧（min-width 优先级高于 max-width）'
);
assert.match(
  css,
  /max-height:min\(280px,calc\(100vh/,
  'max-height 必须夹住视口高度（浮层定位在输入框下方，无翻转）'
);
ok('浮层上下界均按视口夹紧');

console.log(`\n浮层宽度契约测试 ${pass} 项通过 ✅`);
