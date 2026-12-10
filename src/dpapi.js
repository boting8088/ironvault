// Windows DPAPI 封装：把第二秘密绑定到当前 Windows 用户 + 应用固定 entropy。
// 零依赖：经 stdin 调用 PowerShell 的 ProtectedData，秘密不出现在命令行参数中。
import { execFileSync } from 'node:child_process';

const ENTROPY_B64 = Buffer.from('ironvault-second-factor-v1', 'utf8').toString('base64');
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function runPowerShell(script) {
  if (process.platform !== 'win32') throw new Error('DPAPI 仅支持 Windows');
  try {
    return execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
      {
        input: script,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30000,
        maxBuffer: 1024 * 1024,
        // 丢弃 PowerShell 的 stderr：失败信息可能回显脚本行，且调用方只返回统一错误
        stdio: ['pipe', 'pipe', 'ignore'],
      }
    ).trim();
  } catch (e) {
    // 不把 stderr 拼进错误：PowerShell 报错可能回显含秘密的脚本行
    const code = typeof e.status === 'number' ? e.status : 'unknown';
    throw new Error('DPAPI 调用失败（退出码 ' + code + '）');
  }
}

export function protect(buf) {
  const b64 = Buffer.from(buf).toString('base64');
  if (!B64_RE.test(b64)) throw new Error('DPAPI 输入非法');
  const out = runPowerShell(`Add-Type -AssemblyName System.Security
$b=[Convert]::FromBase64String('${b64}')
$e=[Convert]::FromBase64String('${ENTROPY_B64}')
$p=[Security.Cryptography.ProtectedData]::Protect($b,$e,[Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($p)`);
  if (!B64_RE.test(out)) throw new Error('DPAPI 输出非法');
  return out;
}

export function unprotect(blobB64) {
  if (!B64_RE.test(String(blobB64))) throw new Error('DPAPI 密文格式非法');
  const out = runPowerShell(`Add-Type -AssemblyName System.Security
$b=[Convert]::FromBase64String('${blobB64}')
$e=[Convert]::FromBase64String('${ENTROPY_B64}')
$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$e,[Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($p)`);
  if (!B64_RE.test(out)) throw new Error('DPAPI 输出非法');
  return Buffer.from(out, 'base64');
}
