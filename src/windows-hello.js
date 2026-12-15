// Windows Hello：调用 Rust 助手（tools/hello-signer 编译产物）完成
// KeyCredentialManager 创建/打开凭据，并对固定挑战签名。
// 签名本身受 Hello（PIN/生物识别）保护；本模块绝不落盘签名或密钥。
//
// 为什么用 Rust 助手：PowerShell 5.1 无法把 IAsyncOperation<IBuffer> 投影成
// 可等待对象（C++/WinRT 与 windows-rs 直接调用 WinRT 元数据，无此限制）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from './config.js';

// 助手可执行文件位置：bin/ironvault-hello-signer.exe
// 可用 IV_HELLO_SIGNER_PATH 覆盖（测试或多实例部署用）。
const SIGNER_NAME = process.platform === 'win32' ? 'ironvault-hello-signer.exe' : 'ironvault-hello-signer';

function signerPath() {
  const override = process.env.IV_HELLO_SIGNER_PATH;
  if (override) return override;
  return path.join(PROJECT_ROOT, 'bin', SIGNER_NAME);
}

export function signerExists() {
  try {
    return fs.existsSync(signerPath());
  } catch {
    return false;
  }
}

// 助手 stderr 文案 → 稳定错误码。锚定协议原文（main.rs 输出 `ERR:凭据打开失败: <状态>`
// 与 `ERR:签名失败: <状态>`），不做宽泛子串匹配——否则消息里偶然出现 NotFound 就会被
// 误判成「凭据已丢失」。只有 HELLO_CREDENTIAL_MISSING 允许调用方做持久化降级。
export function signerErrorCode(detail) {
  const d = String(detail || '').trim();
  if (/^(凭据打开失败|签名失败):\s*NotFound$/.test(d)) return 'HELLO_CREDENTIAL_MISSING';
  if (/^(凭据打开失败|签名失败):\s*UserCanceled$/.test(d)) return 'HELLO_USER_CANCELED';
  return 'HELLO_SIGNER_FAILED';
}

function runSigner(args, timeout = 180000) {
  if (process.platform !== 'win32') throw new Error('Windows Hello 仅支持 Windows');
  const exe = signerPath();
  if (!fs.existsSync(exe)) {
    throw new Error('未找到 Windows Hello 助手（' + exe + '），请先构建 tools/hello-signer');
  }
  try {
    return execFileSync(exe, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (e) {
    const code = typeof e.status === 'number' ? e.status : 'unknown';
    const stderr = String(e.stderr || '').trim();
    const detail = stderr.startsWith('ERR:') ? stderr.slice(4) : stderr;
    const err = new Error(
      'Windows Hello 调用失败（退出码 ' + code + '）' + (detail ? '：' + detail : '')
    );
    err.code = signerErrorCode(detail);
    throw err;
  }
}

function outputLine(text, prefix) {
  const line = text.split(/\r?\n/).find((l) => l.startsWith(prefix));
  return line ? line.slice(prefix.length).trim() : '';
}

export function availability() {
  const text = runSigner(['availability']);
  return outputLine(text, 'AVAIL:') || 'Unknown';
}

export function isAvailable() {
  return availability() === 'Available';
}

export function createCredential(name) {
  const text = runSigner(['create', String(name)]);
  const status = outputLine(text, 'STATUS:') || 'Unknown';
  if (status !== 'Success') throw new Error('Windows Hello 凭据创建失败：' + status);
}

// 删除本机 Hello 凭据（用于清理探针/失效凭据）。
export function deleteCredential(name) {
  const text = runSigner(['delete', String(name)]);
  const status = outputLine(text, 'STATUS:') || 'Unknown';
  if (status !== 'Success') throw new Error('Windows Hello 凭据删除失败：' + status);
}

// 对固定挑战签名；要求用户完成 Hello 验证。返回原始签名字节（不落盘）。
export function signChallenge(name, challenge) {
  const challengeB64 = Buffer.from(challenge).toString('base64');
  const text = runSigner(['sign', String(name), challengeB64]);
  const status = outputLine(text, 'STATUS:');
  if (status) throw new Error('Windows Hello 凭据打开失败：' + status);
  const sig = outputLine(text, 'SIG:');
  if (!sig) throw new Error('Windows Hello 未返回签名');
  return Buffer.from(sig, 'base64');
}
