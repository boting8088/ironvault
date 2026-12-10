// Native Messaging RPC 封装：与本机 Chrome Native Messaging 主机通信。
// 主机名固定为 com.ironvault.host，使用长连接 port（连接即鉴权，无需 token）。
// 请求带自增 id 与 type；响应回显同一 id，按 id 找到 pending 的 Promise 并 resolve/reject。
// 仅依赖浏览器原生 API，零外部依赖。
//
// 可靠性约定：
// - 惰性重连：主机进程崩溃/被杀后 port 断开，下次 rpc 会自动重新 connectNative
//   （旧实现只建一次连接，断开后所有请求永久失败直到 SW 重启）。
// - 请求超时：主机卡死时 20 秒后 reject，避免 popup/background 永久挂起。

const HOST_NAME = 'com.ironvault.host';
const DEFAULT_TIMEOUT_MS = 20000;

// id → { resolve, reject, timer }：等待主机响应的 Promise 句柄
const pending = new Map();
let nextId = 1;
let port = null;

// 连接断开/出错：reject 所有挂起的请求，避免 popup/background 永久挂起。
// 带上稳定错误码：UI 按 code 分支，不去匹配中文文案。
function rejectAllPending(reason) {
  for (const [, p] of pending) {
    // 必须清掉超时定时器：否则断线后每个请求的 20s 定时器仍挂着，泄漏且会在之后触发无谓 reject
    try { clearTimeout(p.timer); p.reject(reason); } catch {}
  }
  pending.clear();
}

function attachPort(p) {
  p.onMessage.addListener((msg) => {
    if (!msg || msg.id === undefined) return;
    const entry = pending.get(msg.id);
    if (!entry) return; // 已结算（超时/断开）或未知 id，忽略
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok === false) {
      // 后端统一错误响应：{ id, ok:false, error, code }
      const err = new Error(msg.error || '未知错误');
      if (typeof msg.code === 'string' && msg.code) err.code = msg.code;
      entry.reject(err);
    } else {
      entry.resolve(msg);
    }
  });

  p.onDisconnect.addListener(() => {
    // lastError 在连接失败时携带来自 Chrome 的真实原因
    const err = chrome.runtime.lastError;
    if (port === p) port = null; // 下次 rpc 惰性重连
    const e = new Error(err ? err.message : '本机主机连接已断开');
    e.code = 'HOST_DISCONNECTED';
    rejectAllPending(e);
  });
}

function getPort() {
  if (!port) {
    port = chrome.runtime.connectNative(HOST_NAME);
    attachPort(port);
  }
  return port;
}

// 发起一次 RPC 调用，返回 Promise<响应消息>。
// 关联 id 始终用自增 nextId（唯一），params 里的同名字段不会覆盖它
// （条目查找等业务参数用独立字段，如 entry 的 key）。
function rpc(type, params = {}, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const entry = { resolve, reject, timer: null };
    entry.timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('本机主机响应超时'));
    }, timeoutMs);
    pending.set(id, entry);
    try {
      // id 与 type 都放在展开之后：业务参数里的同名字段不得覆盖关联 id 或方法名
      getPort().postMessage({ ...params, type, id });
    } catch (e) {
      clearTimeout(entry.timer);
      pending.delete(id);
      reject(e);
    }
  });
}

export { rpc, HOST_NAME };
