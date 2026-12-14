// 自动填充偶发失败压力测试（chrome-devtools-protocol CDP 驱动）
// 用法：node tests/stress-test-fill.mjs [轮数] [等待毫秒]
// 默认：100 轮，每轮 3000ms
//
// 说明：本脚本经 CDP 直接驱动真实 Chrome 加载登录页，验证扩展新 fillForm
// （基于 content.js findLoginFields 的字段检测）的填充成功率。FILL 消息接口不变。
// 需真实 Chrome + 已加载本扩展 + 已解锁保险库；纯 Node 端无法自动跑，标记手动验证。
import { loadTargets } from './local-targets.mjs';

const T = loadTargets();
const TARGET = T.stress.target;
// 期望值来自本地配置；没配就退化为「只检查非空」，不再硬编码真实口令
const EXPECT_USER = T.stress.username || '';
const EXPECT_PW = T.stress.password || '';
const MAX = parseInt(process.argv[2]) || 100;
const WAIT = parseInt(process.argv[3]) || 3000;

let ws, sessionId, msgId = 0;
const pend = new Map();

function send(m, p = {}) {
  const id = ++msgId;
  return new Promise((res, rej) => {
    const msg = { id, method: m, params: p };
    if (sessionId && !m.startsWith('Target.')) msg.sessionId = sessionId;
    ws.send(JSON.stringify(msg));
    const timer = setTimeout(() => { if (pend.has(id)) { pend.delete(id); rej(new Error('CDP 超时（15s）: ' + m)); } }, 15000);
    pend.set(id, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
  });
}

async function connect() {
  const r = await fetch('http://127.0.0.1:18922/json/version');
  const bws = (await r.json()).webSocketDebuggerUrl;
  ws = new WebSocket(bws);
  await new Promise((res) => {
    const c = () => ws.readyState === WebSocket.OPEN ? res() : setTimeout(c, 20);
    c();
  });
  ws.addEventListener('message', (e) => {
    const d = JSON.parse(e.data);
    const p = pend.get(d.id);
    if (p && !d.method) {
      pend.delete(d.id);
      // CDP 错误响应也带 id 且没有 method；不 reject 的话调用方会把失败当成功
      if (d.error) p.rej(new Error('CDP ' + (d.error.code ?? '') + ': ' + d.error.message));
      else p.res(d);
    }
  });
  const page = await send('Target.createTarget', { url: 'about:blank' });
  const tid = page.result.targetId;
  const att = await send('Target.attachToTarget', { targetId: tid, flatten: true });
  sessionId = att.result.sessionId;
  // 启用必要的事件
  await send('Page.enable');
  await send('Runtime.enable');
  console.log('Session:', sessionId);
}

async function navigateAndEval() {
  let lastErr = null;
  // 导航
  await send('Page.navigate', { url: TARGET });
  // 等页面加载完成：Page.loadEventFired 是 CDP 事件不是命令，send 它只会拿到
  // method not found；改为轮询 document.readyState。
  for (let i = 0; i < 60; i++) {
    const st = await send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
    if (st && st.result && st.result.result && st.result.result.value === 'complete') break;
    await new Promise((r) => setTimeout(r, 200));
  }
  // 额外等待 Angular 初始化
  await new Promise(r => setTimeout(r, WAIT));

  // 读取填充结果，最多重试 3 次
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await send('Runtime.evaluate', {
        expression: 'JSON.stringify({user:(document.querySelector(\'input[autocomplete="username"]\')||{}).value||"",pw:(document.querySelector(\'input[type="password"]\')||{}).value||""})',
        returnByValue: false,
        awaitPromise: true,
      });
      if (r?.result?.result?.value) {
        return JSON.parse(r.result.result.value);
      }
      if (r?.result?.exceptionDetails) {
        // 执行异常，等一帧重试
      }
    } catch (e) { lastErr = e; }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('CDP 求值连续 3 次失败: ' + (lastErr ? lastErr.message : '无异常但取不到值'));
}

async function run() {
  // 不打印真实地址：它来自本地配置，属"明文域名/URL 不落日志"的范围
  console.log(`自动填充压力测试\n目标: 已从 tests/local/targets.local.json 加载（不输出地址）\n轮数: ${MAX}，每轮 ${WAIT}ms\n`);
  await connect();
  console.log('轮次 | 用户名 | 密码 | 结果\n--- | --- | --- | ---');

  let ok = 0, failUser = 0, failBoth = 0, failPw = 0, errRounds = 0;
  const start = Date.now();

  for (let i = 1; i <= MAX; i++) {
    try {
      const v = await navigateAndEval();
      const uo = EXPECT_USER ? v.user === EXPECT_USER : !!v.user;
      const po = EXPECT_PW ? v.pw === EXPECT_PW : !!v.pw;
      let s;
      if (uo && po) { s = '✅'; ok++; }
      else if (uo && !po) { s = '⚠️ 无密码'; failPw++; }
      else if (!uo && po) { s = '⚠️ 无用户名'; failUser++; }
      else { s = '❌ 全空'; failBoth++; }

      if (i <= 8 || i % 8 === 0 || s !== '✅') {
        const e = Math.round((Date.now() - start) / 1000);
        console.log(`${String(i).padStart(4)} | user=${v.user ? 'ok' : 'empty'} | pw=${v.pw ? 'ok' : 'empty'} | ${s} (${e}s)`);
      }
    } catch (e) {
      errRounds++;
      console.log(`${String(i).padStart(4)} | ERROR: ${e.message}`);
      // 重建连接
      try { ws.close(); } catch {}
      await new Promise(r => setTimeout(r, 1000));
      await connect();
    }
  }

  const elapsed = Math.round((Date.now() - start) / 1000);
  const rate = Math.round(ok / MAX * 100);
  console.log(`\n结果 (${elapsed}s, ${MAX} 轮)`);
  console.log(`成功: ${ok} (${rate}%)`);
  console.log(`仅用户名空: ${failUser} | 仅密码空: ${failPw} | 全空: ${failBoth} | 错误轮次: ${errRounds}`);
  // 账目必须闭合：否则故障轮次会被静默吞掉，汇总自相矛盾
  const sum = ok + failUser + failPw + failBoth + errRounds;
  if (sum !== MAX) { console.error(`[FATAL] 轮次账目不闭合: ${sum} != ${MAX}`); process.exitCode = 1; }
  console.log(`结论: ${rate >= 95 ? '✅ 稳定' : rate >= 80 ? '⚠️ 偶发' : '❌ 不稳定'}`);
  // 不稳定/有错误轮次时必须以非零退出，否则接进脚本/CI 的调用方看到的是成功
  if (rate < 95 || errRounds > 0) process.exitCode = 1;
  ws.close();
}

run().catch(e => { console.error('FATAL:', e); process.exit(1); });