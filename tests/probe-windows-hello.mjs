// 真实 Windows Hello 探针（会弹出系统验证窗口，仅手动运行）：
// 验证 KeyCredentialManager 创建/打开、挑战签名是否稳定（两次签名 SHA-256 一致）。
// 用法：node tests/probe-windows-hello.mjs
import { randomBytes, createHash } from 'node:crypto';
import * as WH from '../src/windows-hello.js';

const NAME = 'IronVault-QuickUnlock-Probe';
const challenge = randomBytes(32);

console.log('Windows Hello 可用性:', WH.availability());
if (!WH.isAvailable()) {
  console.error('Windows Hello 不可用，无法测试 Quick Unlock。');
  process.exit(1);
}

console.log('即将创建/覆盖 Hello 凭据并连续签名两次；请按系统提示完成验证。');
let h1 = '';
let h2 = '';
let created = false;
try {
  WH.createCredential(NAME);
  created = true;
  const sig1 = WH.signChallenge(NAME, challenge);
  const sig2 = WH.signChallenge(NAME, challenge);
  h1 = createHash('sha256').update(sig1).digest('hex');
  h2 = createHash('sha256').update(sig2).digest('hex');
  console.log('签名长度:', sig1.length);
  console.log('第一次 SHA-256:', h1);
  console.log('第二次 SHA-256:', h2);
} finally {
  // 探针凭据用完即删（创建/签名任一抛错也必须走到这里）；清理失败不得掩盖原始错误
  if (created) {
    try { WH.deleteCredential(NAME); console.log('已删除探针凭据:', NAME); }
    catch (e) { console.error('[WARN] 清理探针凭据失败:', e.message); }
  }
}

if (!h1 || !h2) {
  console.error('结果：签名未完成（见上方错误）。');
  process.exit(1);
}
if (h1 !== h2) {
  console.error('结果：签名不确定，Quick Unlock 必须拒绝启用。');
  process.exit(2);
}
console.log('结果：签名确定，Quick Unlock 可用。');
