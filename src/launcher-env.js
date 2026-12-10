// 启动器的保险库路径决策（纯函数，便于测试）。
//
// 背景：Chrome 启动时若环境里带着指向已不存在测试库的 IV_VAULT_PATH，
// 该 env 优先级高于 config/server.json，会让 Native Host 报「保险库不存在」；
// 但反过来，无条件用 server.json 覆盖又会破坏「env > config」的优先级链
// （CLI 走 env 指定的库、Native Host 被强制走另一个库，两套运行面静默分叉）。
//
// 规则（条件覆盖）：
// - 父进程 IV_VAULT_PATH 为空 → 用 server.json 的 vaultPath；
// - 父进程 IV_VAULT_PATH 指向的文件不存在（Chrome 继承的过期值）→ 用 server.json 的 vaultPath；
// - 父进程 IV_VAULT_PATH 有效 → 保留 env，并提示两条运行面可能指向不同的库；
// - vaultPath 不是非空字符串 → 忽略并提示（不得隐式变成 "[object Object]"）。
export function resolveLauncherVaultPath({ envValue, cfgVaultPath, fileExists = () => false } = {}) {
  if (cfgVaultPath !== undefined && cfgVaultPath !== null && typeof cfgVaultPath !== 'string') {
    return { action: 'ignore', notice: 'config/server.json 的 vaultPath 不是字符串，已忽略' };
  }
  const target = typeof cfgVaultPath === 'string' ? cfgVaultPath.trim() : '';
  if (!target) return { action: 'keep-env', notice: '' };

  const env = typeof envValue === 'string' ? envValue.trim() : '';
  if (!env) {
    return {
      action: 'use-config',
      value: target,
      notice: '未设置 IV_VAULT_PATH，已采用 config/server.json 的 vaultPath',
    };
  }
  if (!fileExists(env)) {
    return {
      action: 'use-config',
      value: target,
      notice: '父进程 IV_VAULT_PATH 指向的文件不存在，已改用 config/server.json 的 vaultPath',
    };
  }
  return {
    action: 'keep-env',
    notice: '父进程 IV_VAULT_PATH 有效，按 env > config 优先级未采用 server.json 的 vaultPath'
      + '（若 CLI 与扩展指向不同库，请核对 IV_VAULT_PATH 与 config/server.json）',
  };
}
