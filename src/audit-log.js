// 审计钩子（共享通道）：engine 与 vault 都经此上报，宿主/CLI 各自注入落点。
// 设计要点（grill 决策）：
// - 未设置时 no-op：库调用方与测试零副作用；
// - 一个钩子两个消费者：vault.write（硬证据）与 vault.op/unlock/lock（业务语义）同通道；
// - 审计失败绝不影响主流程：回调抛错一律吞掉（落盘失败由 logger 自己回退 stderr）。
let hook = null;
let procLabel = 'cli';

export function setAudit(fn, proc = 'cli') {
  hook = typeof fn === 'function' ? fn : null;
  procLabel = proc;
}

export function hasAudit() {
  return hook !== null;
}

export function audit(event, fields = {}) {
  if (!hook) return;
  try {
    hook({ event, proc: procLabel, pid: process.pid, ...fields });
  } catch { /* 审计不得阻塞解锁/写库 */ }
}
