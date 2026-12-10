// Chrome Native Messaging 主机：stdin/stdout 用「4 字节小端长度前缀 + UTF-8 JSON」帧协议
// 每条消息 -> 解析为 request -> 调用 engine 对应方法 -> 把响应以同格式写回 stdout。
// Chrome 关闭连接（stdin EOF）-> lock 后退出。零端口、无 token。
import { createEngine } from './engine.js';
import * as CS from './config-store.js';
import { createLogger, maskId } from './logger.js';
import { createHash } from 'node:crypto';
import { copyClipboardSensitive, clearClipboardIfMatches } from './util.js';
import { encodeFrame, MAX_INBOUND_FRAME_BYTES } from './nm-frame.js';
import { setAudit, hasAudit, audit } from './audit-log.js';
import { LOG_DIR, LOG_LEVEL, LOG_MAX_FILES, VAULT_PATH } from './config.js';

// 审计落点：宿主独立文件 logs/host-*.log（与 cli-*.log 分开，零跨进程 append 竞争）。
// 启动器（bin/native-host.mjs）先跑并可能已设置钩子，此时不重复建 logger。
if (!hasAudit()) {
  const hostLogger = createLogger('host', { dir: LOG_DIR, level: LOG_LEVEL, maxFiles: LOG_MAX_FILES });
  setAudit((e) => hostLogger.log.audit(e.event, e), 'host');
}
audit('host.start', { vault: maskId(VAULT_PATH) });

const engine = createEngine();

// 剪贴板清空延时与退出等待的取值范围（提取为常量，避免散落的魔法数）
const CLIPBOARD_CLEAR_DEFAULT_MS = 15000;
const CLIPBOARD_CLEAR_MIN_MS = 1000;
const CLIPBOARD_CLEAR_MAX_MS = 60000;
const QUEUE_DRAIN_TIMEOUT_MS = 30000;
const SHUTDOWN_GRACE_MS = 65000;

// 接收缓冲：pipe 可能分片，需累积到凑齐「4 字节长度 + N 字节 JSON」再解析
let buf = Buffer.alloc(0);
let needLen = true;
let msgLen = 0;

// 发送一帧：4 字节小端长度 + JSON；native-host 输出必须严格按此帧格式。
// 超过 Chrome 的 1MB 出站上限时改发小的 TOO_LARGE 错误帧（大帧会被直接断连）。
function send(obj) {
  process.stdout.write(encodeFrame(obj));
}

// 串行处理队列：Native Messaging 主机与 engine 共享可变状态（unlock/lock/add 等），
// 若并发处理多条请求，可能出现「add 写入时另一条 lock 清空 entries」导致丢数据/写空库。
// 用一条 promise 链把请求串起来，保证任意时刻只有一个 handle 在跑，且响应顺序与请求一致。
let queue = Promise.resolve();
function enqueue(task) {
  const run = queue.then(() => task(), () => task()); // 上一条失败也继续处理下一条
  // 吞掉 task 内的未捕获拒绝，避免污染队列链（错误已在 handle 内通过 send 回传）
  queue = run.catch(() => {});
  return run;
}

// 解析一条请求并构造响应
async function handle(req) {
  // 关联 id：从独立字段 req.id 取（业务参数禁止用 id 键，防覆盖关联 id）
  const id = req && req.id;
  // 统一错误响应：绝不泄露明文敏感信息
  const fail = (error, code) => send({ id, ok: false, error, code });
  try {
    switch (req && req.type) {
      case 'unlock': {
        const r = await engine.unlock(req.password, { allowQuickUnlockSetup: true });
        send({ id, ok: true, entries: r.entries });
        break;
      }
      case 'quick-unlock': {
        const r = await engine.quickUnlock();
        send({ id, ok: true, entries: r.entries });
        break;
      }
      case 'quick-unlock-status': {
        send({ id, ok: true, ...engine.quickUnlockStatus() });
        break;
      }
      case 'quick-unlock-enable': {
        send({ id, ok: true, ...(await engine.enableQuickUnlock()) });
        break;
      }
      case 'quick-unlock-disable': {
        send({ id, ok: true, ...engine.disableQuickUnlock() });
        break;
      }
      case 'quick-unlock-set-reauth': {
        send({ id, ok: true, ...engine.setQuickUnlockReauthDays(req.days) });
        break;
      }
      case 'app-settings-get': {
        send({ id, ok: true, ...CS.getAppSettings() });
        break;
      }
      case 'app-settings-set': {
        send({ id, ok: true, ...CS.setAppSettings(req.patch) });
        break;
      }
      case 'lock': {
        engine.lock();
        send({ id, ok: true });
        break;
      }
      case 'list': {
        send({ id, ok: true, ...engine.list() });
        break;
      }
      case 'entry': {
        // 契约：entry 用独立 key 字段查找（id 或标题子串），关联 id 仅用于回显
        const e = engine.getEntry(req.key);
        if (!e) { fail('条目不存在', 'NOT_FOUND'); break; }
        send({ id, ok: true, entry: e });
        break;
      }
      case 'match': {
        const r = engine.match(req.domain);
        send({ id, ok: true, ...r });
        break;
      }
      case 'query': {
        // 锁定/解锁态均可：锁定态只读明文域名索引，返回 {hasMatch,count}
        const r = engine.query(req.domain);
        send({ id, ok: true, ...r });
        break;
      }
      case 'add': {
        if (!req.entry || typeof req.entry !== 'object' || Array.isArray(req.entry)) {
          fail('缺少 entry 对象', 'BAD_PARAM');
          break;
        }
        const r = await engine.add(req.entry);
        send({ id, ok: true, action: r.action, entry: r.entry });
        break;
      }
      case 'setExpiry': {
        const r = await engine.setExpiry({ id: req.entryId, expiresInDays: req.expiresInDays });
        send({ id, ok: true, ...r });
        break;
      }
      case 'audit': {
        // 密码健康审计（纯本地：弱口令/重复/过期）。绝不触网——
        // 泄露库检查仅存在于 CLI `vault audit --breach`（显式 opt-in）。
        send({ id, ok: true, ...engine.audit() });
        break;
      }
      case 'clipcopy': {
        // popup 复制的可靠实现：主机从已解锁引擎直接取凭据（密码不再经过
        // popup→background 的消息链），经 Win32 写入剪贴板并挂上「排除剪贴板
        // 历史 / 排除云同步」标记（防 Win+V 历史与云剪贴板泄露），再调度 15 秒
        // 哈希比对清空。kind='auto'：条目配了 TOTP 则复制 TOTP，否则复制密码。
        const kind = ['auto', 'password', 'totp'].includes(req.kind) ? req.kind : 'auto';
        const e = engine.getEntry(String(req.key || ''));
        if (!e) { fail('条目不存在', 'NOT_FOUND'); break; }
        if (kind === 'totp' && !e.totpSecret) { fail('条目未配置 TOTP', 'NO_TOTP'); break; }
        let text;
        let usedKind;
        if (kind !== 'password' && e.totpSecret) {
          text = engine.generateTOTP(e.totpSecret);
          usedKind = 'totp';
        } else {
          text = e.password || '';
          if (!text) { fail('条目无密码', 'EMPTY'); break; }
          usedKind = 'password';
        }
        const w = copyClipboardSensitive(text);
        if (!w.ok) { fail('剪贴板写入失败: ' + (w.reason || '未知'), 'CLIP_FAIL'); break; }
        const sha = createHash('sha256').update(text, 'utf8').digest('hex');
        const clearDelay = Math.max(CLIPBOARD_CLEAR_MIN_MS, Math.min(Number(req.clearDelayMs) || CLIPBOARD_CLEAR_DEFAULT_MS, CLIPBOARD_CLEAR_MAX_MS));
        pendingClears++;
        // 清空定时器必须保持 ref：stdin EOF 后它是唯一让进程存活到清空完成的句柄。
        // （历史 bug：timer.unref() + cap.unref() 导致 EOF 后进程立即退出，清空从未执行）
        setTimeout(() => {
          try { clearClipboardIfMatches(sha); } catch { /* 清空失败不阻塞退出 */ }
          pendingClears--;
          if (shuttingDown && pendingClears === 0) process.exit(0);
        }, clearDelay);
        send({ id, ok: true, copied: true, kind: usedKind });
        break;
      }
      case 'totp': {
        // 实时生成 TOTP 码（RFC6238，零依赖）。secret 由扩展侧传入，绝不落盘。
        // at 可选：透传时间戳用于确定性校验（不传则用当前时间实时生成）
        try {
          const totp = engine.generateTOTP(req.secret, req.at);
          send({ id, ok: true, totp });
        } catch (e) {
          fail(e.message, 'BAD_TOTP');
        }
        break;
      }
      default:
        fail('未知请求类型', 'BAD_TYPE');
    }
  } catch (e) {
    // 错误码原样透传给扩展（我们自己定义的稳定标识）；格式不合规才退回 ERROR。
    // 扩展侧按 code 分支，不再匹配中文文案。
    const code = typeof e.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(e.code) ? e.code : 'ERROR';
    fail(e.message, code);
  }
}

// 从缓冲里尽可能多地解出完整帧并处理（手动拼帧，兼容 TCP/pipe 分片）
function pump() {
  while (true) {
    if (needLen) {
      if (buf.length < 4) break; // 还不够读长度头
      msgLen = buf.readUInt32LE(0);
      // Chrome 侧单条消息上限 1MB；本地异常/恶意 stdin 可声明超大长度，
      // 无上限会让主机无限累积 Buffer。超限直接退出（帧边界已丢失，无法继续）。
      if (msgLen > MAX_INBOUND_FRAME_BYTES) {
        process.stderr.write('[native-host] 帧长度异常（' + msgLen + '），退出\n');
        process.exit(1);
      }
      needLen = false;
      buf = buf.subarray(4);
    }
    if (buf.length < msgLen) break; // 还没收齐整条 JSON
    const msgBuf = buf.subarray(0, msgLen);
    buf = buf.subarray(msgLen);
    needLen = true;
    let req;
    try {
      req = JSON.parse(msgBuf.toString('utf8'));
    } catch {
      // 单帧损坏：跳过该帧，继续读后续（避免整条管道卡死）
      continue;
    }
    // 串行入队：保证共享 engine 状态变更的顺序与线程安全
    enqueue(() => handle(req));
  }
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  pump();
});

// Chrome 关闭 stdin（EOF）：等已入队的请求处理完再锁定退出（不能把已收到的请求
// 连同响应一起吞掉）；清空定时器仍持有进程时继续等它跑完。
let pendingClears = 0;
let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  // 排空队列，最多等 30s（单条请求内部的超时各自兜底）
  let cap;
  await Promise.race([
    queue.catch(() => {}),
    new Promise((r) => { cap = setTimeout(r, QUEUE_DRAIN_TIMEOUT_MS); }),
  ]);
  clearTimeout(cap);
  try { engine.lock(); } catch { /* 忽略 */ }
  audit('host.exit', { code });
  if (pendingClears > 0) {
    // 等待挂起的清空完成后即退（清空定时器持有进程存活；cap 仅兜底防异常挂死）
    setTimeout(() => process.exit(code), SHUTDOWN_GRACE_MS);
    return;
  }
  process.exit(code);
}

process.stdin.on('end', () => { shutdown(0); });
process.stdin.on('close', () => { shutdown(0); });

// 进程异常不应让 Native Messaging 管道挂起；退出码必须非 0，不能把崩溃伪装成成功
process.on('uncaughtException', (e) => {
  process.stderr.write('[native-host] uncaught: ' + (e && e.message) + '\n');
  shutdown(1);
});

// 标记启动（debug 用，不写明文）
process.stderr.write('[native-host] 已启动 (vault=' + maskId(process.env.IV_VAULT_PATH || '') + ')\n');
