// 锁屏解锁视图决策：纯函数，popup 只负责把结果应用到 DOM。
// 默认 Hello；Hello 失败/缓存失效/策略关闭/不可用时退回主密码。
export function decideUnlockView(status = {}, { unlocked = false, manualPassword = false } = {}) {
  if (unlocked) {
    return {
      mode: 'unlocked',
      showHello: false,
      showPassword: false,
      showUsePassword: false,
      showRetryHello: false,
      note: '',
      focus: null,
      canHello: false,
    };
  }

  const available = status.available === 'Available';
  const policyEnabled = !!status.policyEnabled;
  const cached = !!status.cached;
  const stale = !!status.stale;
  const reauth = !!status.masterReauthRequired;
  const reauthDays = status.masterReauthDays || 7;
  const vaultV2 = !!status.vaultV2;
  const failed = !!status.quickUnlockFailed;
  const canHello = vaultV2 && policyEnabled && cached && available && !reauth;
  const showHello = canHello && !failed && !manualPassword;

  let note = '';
  if (!showHello) {
    if (policyEnabled && !available) {
      // 硬阻塞优先：Hello 不可用时，下面那些「之后会恢复 Hello 解锁 / 重建缓存」的
      // 承诺是不成立的（缓存重建后依然无法用 Hello 解锁）
      note = 'Windows Hello 不可用：' + (status.available || 'Unknown');
    } else if (policyEnabled && stale) {
      note = '保险库密钥已变化，请用主密码解锁一次；之后会重建 Hello 缓存。';
    } else if (policyEnabled && !cached) {
      note = '宿主重启后需主密码解锁一次，之后会恢复 Hello 解锁。';
    } else if (reauth) {
      note = `主密码复验周期已到（每 ${reauthDays} 天），请用主密码解锁一次；之后恢复 Hello 解锁。`;
    } else if (canHello && failed) {
      note = '上次 Windows Hello 解锁未完成，已切换为主密码。';
    } else if (!policyEnabled && vaultV2 && available) {
      note = '解锁后可在设置页启用 Windows Hello 快速解锁。';
    }
  }

  return {
    mode: showHello ? 'hello' : 'password',
    showHello,
    showPassword: !showHello,
    showUsePassword: showHello,
    showRetryHello: !showHello && canHello,
    note,
    focus: showHello ? 'hello' : 'password',
    canHello,
  };
}
