<#
.SYNOPSIS
  IronVault 一键卸载：注销 Native Messaging 主机，备份并清理本机配置。
.DESCRIPTION
  - 注销 Chrome/Edge 的 Native Messaging 注册表键与 host manifest
  - 默认把 config/server.json 备份为 server.json.bak 后删除（-KeepConfig 保留配置）
  - 保留 second-factor.json、Quick Unlock 策略/缓存与恢复包，并在结束时列出
  - 永不删除保险库 data/vault.enc（凭据数据必须由用户自行处理）
  - 浏览器扩展无法脚本化移除，需在 chrome://extensions 手动移除
.PARAMETER KeepConfig
  保留 config/server.json（只注销主机，不清理配置）。
.PARAMETER RemoveBackup
  同时删除 config/server.json.bak（彻底清理配置；保险库仍保留）。
.PARAMETER DryRun
  只打印将执行的操作，不修改注册表或文件。
.EXAMPLE
  powershell -NoProfile -File bin\uninstall.ps1 -DryRun
  powershell -NoProfile -File bin\uninstall.ps1
  powershell -NoProfile -File bin\uninstall.ps1 -KeepConfig
#>
param(
  [switch]$KeepConfig,
  [switch]$RemoveBackup,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$Root = Split-Path -Parent $PSScriptRoot
$ConfigDir = Join-Path $Root 'config'
$ServerJson = Join-Path $ConfigDir 'server.json'
$BackupJson = Join-Path $ConfigDir 'server.json.bak'
$SecondFactorJson = Join-Path $ConfigDir 'second-factor.json'
$QuickUnlockPolicy = Join-Path $ConfigDir 'quick-unlock-policy.json'
$QuickUnlockCache = Join-Path $ConfigDir 'quick-unlock-cache.json'
$DocsDir = [Environment]::GetFolderPath('MyDocuments')
if (-not $DocsDir) { $DocsDir = Join-Path $env:USERPROFILE 'Documents' }
$RecoveryKit = Join-Path (Join-Path $DocsDir 'IronVault') 'ironvault-recovery-kit.txt'
$Cli = Join-Path $Root 'src\cli.js'
$VaultDefault = Join-Path $Root 'data\vault.enc'

function Step([string]$Message) { Write-Host "[uninstall] $Message" }
function Warn([string]$Message) { Write-Host "[uninstall][WARN] $Message" -ForegroundColor Yellow }
function Fail([string]$Message) {
  Write-Host "[uninstall][FAILED] $Message" -ForegroundColor Red
  exit 1
}

# 1) 环境与文件校验
try { $nodeVersion = (& node --version 2>$null) } catch { $nodeVersion = $null }
if (-not $nodeVersion) { Fail '未找到 Node.js（需要 >= 20）' }
$major = [int](($nodeVersion -replace '^v', '') -split '\.')[0]
if ($major -lt 20) { Fail "Node.js 版本过低：$nodeVersion（需要 >= 20）" }
if (-not (Test-Path $Cli)) { Fail "缺少 CLI：$Cli" }
Step "Node.js $nodeVersion"
Step "项目根：$Root"

# 2) 备份配置（默认保留一份 .bak；-RemoveBackup 时不备份；-KeepConfig 不需要备份）
if ($KeepConfig) {
  Step '保留 config/server.json（-KeepConfig），跳过备份'
} elseif (-not (Test-Path $ServerJson)) {
  Step 'config/server.json 不存在，跳过备份'
} elseif ($RemoveBackup) {
  Step '将不保留配置备份（-RemoveBackup）'
} elseif ($DryRun) {
  Step "[DryRun] 将备份 config/server.json -> config/server.json.bak"
} else {
  Copy-Item -Path $ServerJson -Destination $BackupJson -Force
  Step '已备份 config/server.json -> config/server.json.bak'
}

# 3) 注销 Native Messaging 主机
if ($DryRun) {
  Step "[DryRun] node `"$Cli`" host uninstall"
} else {
  & node $Cli host uninstall
  if ($LASTEXITCODE -ne 0) { Fail "host uninstall 失败（退出码 $LASTEXITCODE）" }
  Step 'Native Host 已注销（Chrome + Edge）'
}

# 3.5) 禁用 AutoHotkey 登录自启动（不停止当前运行实例）
if ($DryRun) {
  Step "[DryRun] node `"$Cli`" hotkeys autostart disable"
} else {
  & node $Cli hotkeys autostart disable
  if ($LASTEXITCODE -ne 0) {
    Warn "AutoHotkey 自启动禁用失败（退出码 $LASTEXITCODE）；可稍后运行 iv hotkeys autostart disable"
  } else {
    Step 'AutoHotkey 登录自启动已禁用'
  }
}

# 4) 自检：注销后不应再显示已注册
if (-not $DryRun) {
  $statusText = (& node $Cli status --json | Out-String)
  if ($LASTEXITCODE -ne 0) { Fail 'status 执行失败' }
  try {
    $status = ($statusText -join "`n") | ConvertFrom-Json
  } catch {
    Fail "无法解析 status 输出：$statusText"
  }
  if ($status.host.installed) { Fail "自检失败：Native Host 仍处于注册状态。输出：$($statusText.Trim())" }
  if ($status.host.manifestExists) { Fail "自检失败：Native Host manifest 仍存在：$($status.host.manifestPath)" }
  Step '自检通过：Native Host 已注销'
}

# 5) 清理配置
if ($KeepConfig) {
  Step '保留 config/server.json（-KeepConfig）'
} else {
  if (Test-Path $ServerJson) {
    if ($DryRun) {
      if ($RemoveBackup) { Step '[DryRun] 将删除 config/server.json（未保留备份）' } else { Step '[DryRun] 将删除 config/server.json（备份已保留）' }
    } else {
      Remove-Item -LiteralPath $ServerJson -Force
      if ($RemoveBackup) { Step '已删除 config/server.json（未保留备份）' } else { Step '已删除 config/server.json（备份：config/server.json.bak）' }
    }
  } else {
    Step 'config/server.json 不存在，跳过删除'
  }
}

if ($RemoveBackup) {
  if (Test-Path $BackupJson) {
    if ($DryRun) {
      Step '[DryRun] 将删除 config/server.json.bak'
    } else {
      Remove-Item -LiteralPath $BackupJson -Force
      Step '已删除 config/server.json.bak'
    }
  }
} else {
  Step '配置备份保留在 config/server.json.bak'
}

# 6) 保留的本地状态
Step '以下本地状态未删除（v2 库解锁/恢复需要）：'
$retained = @(
  @{ Label = '2FA 本机绑定'; Path = $SecondFactorJson },
  @{ Label = 'Quick Unlock 策略'; Path = $QuickUnlockPolicy },
  @{ Label = 'Quick Unlock 密封缓存'; Path = $QuickUnlockCache },
  @{ Label = '第二因素恢复包'; Path = $RecoveryKit }
)
foreach ($item in $retained) {
  $state = '不存在'
  if (Test-Path -LiteralPath $item.Path) { $state = '保留' }
  Step ("  {0}: {1}（{2}）" -f $item.Label, $item.Path, $state)
}
Step '如确认不再重装/不再需要 v2 库，请自行删除上述文件与恢复包；脚本不会自动删除。'

# 7) 提示
Step "保险库文件未删除：$VaultDefault（如确需删除请自行处理，不属于卸载脚本职责）"
Step '浏览器扩展无法自动移除：请在 chrome://extensions 手动移除 IronVault（如需重新部署，再用 bin\install.ps1 加载扩展目录）'
if ($DryRun) { Step 'DryRun 完成，未注销注册表、未修改任何文件。' } else { Step '卸载完成。' }
exit 0
