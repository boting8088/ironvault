<#
.SYNOPSIS
  IronVault 一键部署：写 Native Messaging 配置、注册主机并自检。
.DESCRIPTION
  - 自动按 extension 目录绝对路径计算 Chrome「加载已解压扩展」ID（UTF-16LE SHA256 -> a-p）
  - 备份并更新 config/server.json（保留其他字段）
  - Update 菜单输入原库路径时，复制到 <项目根>\data\vault.enc，并迁移旧项目的
    第二因素绑定、Quick Unlock 状态与非路径设置；目标文件已存在时逐项询问
  - 调用 iv host install 注册 Chrome/Edge（HKCU，无需管理员）
  - 运行 status 自检
  - Install/Update 遇到 v1 保险库时自动启用第二因素（v2），恢复包固定写入
    <当前用户文档>\IronVault\ironvault-recovery-kit.txt；已存在则中止，绝不覆盖
  - 不创建保险库（主密码必须由用户亲自输入），不执行任何 git 操作
.PARAMETER VaultPath
  保险库路径；省略时保留现有配置，若从未配置则使用 <项目根>\data\vault.enc
.PARAMETER AskVaultPath
  交互式询问原保险库路径（Update 菜单使用；回车保留当前配置）
.PARAMETER ExtensionId
  扩展 ID；省略时按 extension 目录自动计算（32 位 a-p）
.PARAMETER DryRun
  只打印将执行的步骤，不写配置、不注册注册表
.PARAMETER RunTests
  部署完成后额外运行 npm test（约 30 秒）
.PARAMETER NoBrowser
  部署完成后不自动打开浏览器扩展页（适合自动化或无桌面环境）
.PARAMETER Init
  保险库不存在时，在部署完成后交互式运行 iv init
.EXAMPLE
  powershell -NoProfile -File bin\install.ps1 -DryRun
  powershell -NoProfile -File bin\install.ps1
  powershell -NoProfile -File bin\install.ps1 -VaultPath "D:\vaults\vault.enc" -RunTests
#>
param(
  [string]$VaultPath = '',
  [string]$ExtensionId = '',
  [switch]$DryRun,
  [switch]$RunTests,
  [switch]$NoBrowser,
  [switch]$Init,
  [switch]$AskVaultPath
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$Root = Split-Path -Parent $PSScriptRoot
$ConfigDir = Join-Path $Root 'config'
$ServerJson = Join-Path $ConfigDir 'server.json'
$BackupJson = Join-Path $ConfigDir 'server.json.bak'
$Cli = Join-Path $Root 'src\cli.js'
$ExtDir = Join-Path $Root 'extension'
$DocsDir = [Environment]::GetFolderPath('MyDocuments')
if (-not $DocsDir) { $DocsDir = Join-Path $env:USERPROFILE 'Documents' }
$RecoveryKit = Join-Path (Join-Path $DocsDir 'IronVault') 'ironvault-recovery-kit.txt'

function Step([string]$Message) { Write-Host "[install] $Message" }
function Warn([string]$Message) { Write-Host "[install][WARN] $Message" -ForegroundColor Yellow }
function Fail([string]$Message) {
  Write-Host "[install][FAILED] $Message" -ForegroundColor Red
  exit 1
}

function Get-ExtensionId([string]$Directory) {
  $fullPath = [System.IO.Path]::GetFullPath($Directory)
  $bytes = [System.Text.Encoding]::Unicode.GetBytes($fullPath)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $hash = $sha.ComputeHash($bytes) } finally { $sha.Dispose() }
  $hex = -join ($hash[0..15] | ForEach-Object { $_.ToString('x2') })
  $id = -join ($hex.ToCharArray() | ForEach-Object { [char](97 + [Convert]::ToInt32(([string]$_), 16)) })
  return [pscustomobject]@{ Path = $fullPath; Id = $id }
}

# 剥离 JSONC 注释（// 与 /* */），字符串内的符号与转义保持不变。
# 与 src/config.js 的 stripJsonComments 同口径：install 与 host/config 读同一份 server.json。
function Remove-JsoncComments([string]$Text) {
  if ($null -eq $Text) { return '' }
  $Text = $Text.TrimStart([char]0xFEFF)
  $out = New-Object System.Text.StringBuilder
  $inString = $false
  $stringChar = [char]0
  $inLine = $false
  $inBlock = $false
  for ($i = 0; $i -lt $Text.Length; $i++) {
    $c = $Text[$i]
    $next = [char]0
    if ($i + 1 -lt $Text.Length) { $next = $Text[$i + 1] }
    if ($inLine) {
      if ($c -eq [char]10 -or $c -eq [char]13) { [void]$out.Append($c); $inLine = $false }
      continue
    }
    if ($inBlock) {
      if ($c -eq [char]42 -and $next -eq [char]47) { $inBlock = $false; $i++ }
      continue
    }
    if ($inString) {
      [void]$out.Append($c)
      if ($c -eq [char]92 -and $i + 1 -lt $Text.Length) { [void]$out.Append($Text[$i + 1]); $i++; continue }
      if ($c -eq $stringChar) { $inString = $false }
      continue
    }
    if ($c -eq [char]34 -or $c -eq [char]39) { $inString = $true; $stringChar = $c; [void]$out.Append($c); continue }
    if ($c -eq [char]47 -and $next -eq [char]47) { $inLine = $true; $i++; continue }
    if ($c -eq [char]47 -and $next -eq [char]42) { $inBlock = $true; $i++; continue }
    [void]$out.Append($c)
  }
  return $out.ToString()
}

# 迁移单个文件：目标已存在时先征询并备份，不静默覆盖
function Copy-MigratedFile([string]$Source, [string]$Destination, [string]$Label) {
  if ([System.IO.Path]::GetFullPath($Source) -eq [System.IO.Path]::GetFullPath($Destination)) { return $true }
  $parent = Split-Path -Parent $Destination
  if (-not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
  if (Test-Path -LiteralPath $Destination) {
    $answer = Read-Host "$Label 已存在：$Destination；覆盖? (y/N)"
    if ($answer -notmatch '^[Yy]') {
      Warn "跳过 $Label"
      return $false
    }
    $backup = $Destination + '.bak-' + (Get-Date -Format 'yyyyMMddHHmmss')
    Copy-Item -LiteralPath $Destination -Destination $backup -Force
    Warn "已备份原文件：$backup"
  }
  Copy-Item -LiteralPath $Source -Destination $Destination -Force
  return $true
}

# 1) 环境与文件校验
try { $nodeVersion = (& node --version 2>$null) } catch { $nodeVersion = $null }
if (-not $nodeVersion) { Fail '未找到 Node.js（需要 >= 20）' }
$major = [int](($nodeVersion -replace '^v', '') -split '\.')[0]
if ($major -lt 20) { Fail "Node.js 版本过低：$nodeVersion（需要 >= 20）" }
Step "Node.js $nodeVersion"

foreach ($relative in @('src\cli.js', 'extension\manifest.json', 'bin\native-host.cmd')) {
  if (-not (Test-Path (Join-Path $Root $relative))) { Fail "缺少文件：$relative" }
}
Step "项目根：$Root"

# Windows Hello 助手（Rust 编译产物，公开仓库不附带）：缺失只影响 Quick Unlock，不阻断部署
$HelloSigner = Join-Path $Root 'bin\ironvault-hello-signer.exe'
if (Test-Path $HelloSigner) {
  Step 'Windows Hello 助手已就绪（支持 Quick Unlock）'
} else {
  Warn '未找到 bin\ironvault-hello-signer.exe：Windows Hello 快速解锁不可用（其余功能不受影响）。'
  Warn '公开仓库只分发源码；需要 Quick Unlock 时安装 Rust + VS Build Tools 后运行 tools\hello-signer\build.cmd（或 npm run build:hello）。'
}

# 2) 扩展 ID
if (-not (Test-Path $ExtDir)) { Fail "缺少扩展目录：$ExtDir" }
$calculated = Get-ExtensionId $ExtDir
$resolvedId = if ($ExtensionId) { $ExtensionId.Trim() } else { $calculated.Id }
if ($resolvedId -notmatch '^[a-p]{32}$') { Fail "扩展 ID 格式无效：$resolvedId（应为 32 位 a-p）" }
Step "扩展目录：$($calculated.Path)"
if ($ExtensionId) {
  Step "扩展 ID（参数指定）：$resolvedId"
  if ($ExtensionId -ne $calculated.Id) {
    Warn "指定 ID 与按路径自动计算的值不一致（计算值 $($calculated.Id)）；请确认浏览器加载的就是本目录，否则 connectNative 会被拒绝。"
  }
} else {
  Step "扩展 ID（自动计算）：$resolvedId"
}

# 3) 配置
if (-not (Test-Path $ConfigDir)) { if ($DryRun) { Step "[DryRun] 将创建目录 $ConfigDir" } else { New-Item -ItemType Directory -Path $ConfigDir -Force | Out-Null } }

$conf = [pscustomobject]@{}
# server.json 不存在但 .bak 在（典型：刚跑过 uninstall）时，从备份恢复用户设置；
# 否则重装会把 autoFill/autoLockMinutes/defaultExpiryDays 等静默重置为默认值。
$confSource = $null
if (Test-Path $ServerJson) {
  $confSource = $ServerJson
} elseif (Test-Path $BackupJson) {
  $confSource = $BackupJson
  Warn 'config/server.json 不存在，尝试从 server.json.bak 恢复非路径设置'
}
if ($confSource) {
  try {
    $raw = Get-Content -Raw -Encoding UTF8 $confSource
    if ($raw -and $raw.Trim()) {
      $stripped = Remove-JsoncComments $raw
      $conf = $stripped | ConvertFrom-Json
    }
  } catch {
    if ($confSource -eq $ServerJson) {
      Fail "config/server.json 解析失败（剥离 // 与 /* */ 注释后仍无效），已中止（避免覆盖现有配置）：$($_.Exception.Message)"
    }
    Warn "server.json.bak 解析失败，跳过恢复：$($_.Exception.Message)"
    $conf = [pscustomobject]@{}
  }
}
if ($null -eq $conf) { $conf = [pscustomobject]@{} }

# vaultPath：显式参数优先；否则保留现有值；从未配置时使用默认
if ($PSBoundParameters.ContainsKey('VaultPath') -and $VaultPath) {
  $vaultFull = if ([System.IO.Path]::IsPathRooted($VaultPath)) {
    [System.IO.Path]::GetFullPath($VaultPath)
  } else {
    [System.IO.Path]::GetFullPath((Join-Path $Root $VaultPath))
  }
  $vaultValue = $vaultFull -replace '\\', '/'
  $conf | Add-Member -NotePropertyName 'vaultPath' -NotePropertyValue $vaultValue -Force
} elseif (-not $conf.vaultPath) {
  $vaultValue = ([System.IO.Path]::GetFullPath((Join-Path $Root 'data\vault.enc'))) -replace '\\', '/'
  $conf | Add-Member -NotePropertyName 'vaultPath' -NotePropertyValue $vaultValue -Force
} else {
  $vaultValue = $conf.vaultPath
}

# Update 菜单：允许现场输入原保险库路径；回车保留当前值
if ($AskVaultPath -and -not $DryRun -and -not $PSBoundParameters.ContainsKey('VaultPath')) {
  if (-not (Test-Path -LiteralPath $vaultValue)) {
    Warn "当前配置的保险库不存在：$vaultValue"
  }
  while ($true) {
    $entered = Read-Host "原保险库路径（输入后复制到新项目 data\vault.enc；回车保留当前：$vaultValue）"
    if (-not $entered -or -not $entered.Trim()) { break }
    $candidate = if ([System.IO.Path]::IsPathRooted($entered)) {
      [System.IO.Path]::GetFullPath($entered)
    } else {
      [System.IO.Path]::GetFullPath((Join-Path $Root $entered))
    }
    if (-not (Test-Path -LiteralPath $candidate)) {
      Warn "文件不存在：$candidate；请重新输入，或回车保留当前路径"
      continue
    }
    try {
      $dest = [System.IO.Path]::GetFullPath((Join-Path $Root 'data\vault.enc'))
      if ([System.IO.Path]::GetFullPath($candidate) -ne $dest) {
        $dataDir = Split-Path -Parent $dest
        if (-not (Test-Path -LiteralPath $dataDir)) {
          New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
        }
        Step "将复制保险库到：$dest"
        if (-not (Copy-MigratedFile $candidate $dest '保险库文件')) { continue }
        Step "已复制保险库：$dest"

        # 旧项目按标准布局 <旧根>\data\vault.enc 时，连带迁移本机绑定与 Quick Unlock 状态
        $srcDataDir = Split-Path -Parent $candidate
        $oldRoot = Split-Path -Parent $srcDataDir
        # 库直接在盘根（如 D:\vault.enc）时 $oldRoot 为空：没有可迁移的旧 config，
        # 必须先判空；否则 Join-Path '' 会在“库已复制”之后抛错，留下半迁移状态。
        $oldConfigDir = if ($oldRoot) { Join-Path $oldRoot 'config' } else { '' }
        if ($oldRoot -and (Split-Path -Leaf $srcDataDir) -ieq 'data' -and $oldConfigDir -and (Test-Path -LiteralPath $oldConfigDir)) {
          foreach ($name in @('second-factor.json', 'quick-unlock-policy.json', 'quick-unlock-cache.json')) {
            $srcFile = Join-Path $oldConfigDir $name
            if (-not (Test-Path -LiteralPath $srcFile)) { continue }
            if (Copy-MigratedFile $srcFile (Join-Path $ConfigDir $name) $name) {
              Step "已迁移配置：$name"
            }
          }
          $oldServer = Join-Path $oldConfigDir 'server.json'
          if (Test-Path -LiteralPath $oldServer) {
            try {
              $oldConf = (Remove-JsoncComments (Get-Content -LiteralPath $oldServer -Raw)) | ConvertFrom-Json
              foreach ($k in @('autoFill', 'autoLockMinutes', 'defaultExpiryDays', 'logLevel', 'logMaxFiles', 'clipboardClearMs')) {
                if ($oldConf.PSObject.Properties.Name -contains $k) {
                  $conf | Add-Member -NotePropertyName $k -NotePropertyValue $oldConf.$k -Force
                }
              }
              Step '已合并旧 server.json 的非路径设置'
            } catch {
              Warn "旧 server.json 解析失败，跳过设置合并：$($_.Exception.Message)"
            }
          }
        } else {
          Warn '未识别旧项目 config 目录（仅标准布局 <旧根>\data\vault.enc 可自动迁移）；v2 库可能需要 2fa rebind'
        }
      }
      $vaultValue = $dest -replace '\\', '/'
      $conf | Add-Member -NotePropertyName 'vaultPath' -NotePropertyValue $vaultValue -Force
      break
    } catch {
      Fail "迁移原保险库失败：$($_.Exception.Message)"
    }
  }
}

# 预检：若本次将启用第二因素，恢复包不得已存在——否则会在配置已覆盖、
# 注册表已写入之后才失败，留下“安装失败但已改动”的部署。
if (-not $DryRun) {
  $pre = $null
  $prevVaultEnv = $env:IV_VAULT_PATH
  try {
    $env:IV_VAULT_PATH = $vaultValue
    $preText = ((& node $Cli status --json | Out-String) -join "`n")
    $pre = $preText | ConvertFrom-Json
  } catch {
    Warn "恢复包预检失败（status 不可用），继续：$($_.Exception.Message)"
  } finally {
    if ($null -eq $prevVaultEnv) { Remove-Item Env:\IV_VAULT_PATH -ErrorAction SilentlyContinue } else { $env:IV_VAULT_PATH = $prevVaultEnv }
  }
  if ($pre -and $pre.secondFactor -and (-not $pre.secondFactor.enabled) -and (Test-Path -LiteralPath $RecoveryKit)) {
    Fail "恢复包已存在，拒绝覆盖；请先移走或确认旧包：$RecoveryKit"
  }
}

$conf | Add-Member -NotePropertyName 'extensionId' -NotePropertyValue $resolvedId -Force

Step "保险库路径：$vaultValue"
Step "扩展 ID 写入配置：$resolvedId"

$json = $conf | ConvertTo-Json -Depth 5
if ($DryRun) {
  if (Test-Path $ServerJson) {
    Step '[DryRun] 将备份 config/server.json -> config/server.json.bak'
  } else {
    Step '[DryRun] config/server.json 不存在，将直接创建'
  }
  Step "[DryRun] 将写入 config/server.json：$($json -replace '\s+', ' ')"
} else {
  if (Test-Path $ServerJson) {
    Copy-Item -Path $ServerJson -Destination $BackupJson -Force
    Step '已备份 config/server.json -> config/server.json.bak'
  } else {
    Step 'config/server.json 不存在，直接创建'
  }
  $utf8NoBom = New-Object System.Text.UTF8Encoding -ArgumentList $false
  [System.IO.File]::WriteAllText($ServerJson, $json + "`n", $utf8NoBom)
  Step '已写入 config/server.json'
}

# 4) 注册 Native Messaging 主机
if ($DryRun) {
  Step "[DryRun] node `"$Cli`" host install --ext-id $resolvedId"
} else {
  & node $Cli host install --ext-id $resolvedId
  if ($LASTEXITCODE -ne 0) { Fail "host install 失败（退出码 $LASTEXITCODE）" }
  Step 'Native Host 已注册（Chrome + Edge）'
}

# 5) 自检
if ($DryRun) {
  Step '[DryRun] 将运行 status 自检'
} else {
  # 不合并 stderr：任何警告（Node ExperimentalWarning、config 提示）都会让 JSON 解析失败
  $hostStatusText = (& node $Cli status --json | Out-String)
  if ($LASTEXITCODE -ne 0) { Fail 'status 执行失败' }
  try {
    $hostStatus = ($hostStatusText -join "`n") | ConvertFrom-Json
  } catch {
    Fail "无法解析 status 输出：$hostStatusText"
  }
  if (-not $hostStatus.host.installed) { Fail "自检失败：Native Host 未注册。输出：$($hostStatusText.Trim())" }
  Step '自检通过：Native Host 已注册'
  & node $Cli status
  if ($LASTEXITCODE -ne 0) { Fail 'status 执行失败' }
}

# 5.5) AutoHotkey 登录自启动（可选全局热键；失败不阻断部署）
if ($DryRun) {
  Step "[DryRun] node `"$Cli`" hotkeys autostart enable"
} else {
  & node $Cli hotkeys autostart enable
  if ($LASTEXITCODE -ne 0) {
    Warn "AutoHotkey 自启动启用失败（退出码 $LASTEXITCODE）；可稍后运行 iv hotkeys autostart enable"
  } else {
    Step 'AutoHotkey 登录自启动已启用'
  }
}

if ($RunTests) {
  if ($DryRun) {
    Step '[DryRun] 将运行 npm test'
  } else {
    Push-Location $Root
    try {
      & npm test
      if ($LASTEXITCODE -ne 0) { Fail "npm test 失败（退出码 $LASTEXITCODE）" }
      Step '自检通过：npm test 全绿'
    } finally { Pop-Location }
  }
}

# 6) 后续步骤
# 所有 Node 保险库操作都指向本次安装解析出的路径，避免 DryRun 未写配置时命中旧库
$env:IV_VAULT_PATH = $vaultValue
$vaultExists = Test-Path -LiteralPath $vaultValue
if ($Init) {
  if ($DryRun) {
    if (-not $vaultExists) { Step '[DryRun] 将运行 iv init（保险库不存在时）' }
  } elseif (-not $vaultExists) {
    Step '开始初始化保险库（iv init）'
    & node $Cli init
    if ($LASTEXITCODE -ne 0) { Fail "init 未完成（退出码 $LASTEXITCODE）" }
    $vaultExists = Test-Path -LiteralPath $vaultValue
    if (-not $vaultExists) { Fail "init 后仍未找到保险库：$vaultValue" }
  }
} elseif (-not $vaultExists) {
  Step '提示：保险库尚不存在，请运行 `iv init` 创建（主密码需你亲自输入）'
}

if ($vaultExists) {
  Step '检查第二因素状态'
  $statusText = & node $Cli status --json
  if ($LASTEXITCODE -ne 0) { Fail "status 失败（退出码 $LASTEXITCODE）" }
  try {
    $sf = ($statusText -join "`n") | ConvertFrom-Json
  } catch {
    Fail "无法解析 status 输出：$statusText"
  }
  if (-not $sf.vault.valid) { Fail "保险库文件损坏或无法读取：$vaultValue" }

  if ($sf.secondFactor.enabled) {
    if ($sf.secondFactor.bound -and $sf.secondFactor.boundOk) {
      Step '第二因素已启用且本机绑定可用，跳过'
    } else {
      Fail "保险库已启用第二因素，但本机绑定缺失或损坏；请先运行 iv 2fa rebind <恢复包>"
    }
  } else {
    if ($DryRun) {
      Step "[DryRun] 将运行 iv 2fa enable `"$RecoveryKit`" --yes（保险库升级为 v2）"
      if (Test-Path -LiteralPath $RecoveryKit) {
        Warn "恢复包已存在，实际执行会中止：$RecoveryKit"
      }
    } else {
      if (Test-Path -LiteralPath $RecoveryKit) {
        Fail "恢复包已存在，拒绝覆盖；请先移走或确认旧包：$RecoveryKit"
      }
      Step '开始启用第二因素（需要再次输入主密码；保险库将升级为 v2）'
      & node $Cli 2fa enable $RecoveryKit --yes
      if ($LASTEXITCODE -ne 0) { Fail "启用第二因素失败（退出码 $LASTEXITCODE）" }
      Step "恢复包已写入：$RecoveryKit"
      Step '请尽快把恢复包移到离线位置；不要与 vault.enc 备份放在一起。'
    }
  }
}

# 7) 部署摘要（排障时整段复制）
$manifestPath = Join-Path $ConfigDir 'com.ironvault.host.json'
$signerState = if (Test-Path -LiteralPath $HelloSigner) { '就绪' } else { '缺失（Quick Unlock 不可用，其余功能正常）' }
$manifestState = if ($DryRun) { 'DryRun 未写入' } elseif (Test-Path -LiteralPath $manifestPath) { '已生成' } else { '缺失' }
Step '部署摘要'
Step ("  Node.js      : " + $nodeVersion)
Step ("  Hello 助手   : " + $signerState + "  " + $HelloSigner)
Step ("  扩展目录     : " + $ExtDir)
Step ("  预期扩展 ID  : " + $resolvedId)
Step ("  Host manifest: " + $manifestPath + "  (" + $manifestState + ")")
Step ("  保险库       : " + $vaultValue)
if (-not (Test-Path -LiteralPath $HelloSigner)) {
  Warn '修复 Hello 助手：安装 rustup + VS Build Tools 后运行 tools\hello-signer\build.cmd（或 npm run build:hello）'
}
if (-not $DryRun -and -not (Test-Path -LiteralPath $manifestPath)) {
  Warn ("修复 Host manifest：运行 iv host install --ext-id " + $resolvedId)
}

Step "下一步：在扩展页加载扩展目录：$ExtDir"
Step "预期扩展 ID：$resolvedId（若实际 ID 不同，用 -ExtensionId <实际ID> 重新运行）"

function Open-ExtensionsPage {
  $browser = $null
  $url = $null
  $chromeCandidates = @()
  foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
    if ($base) { $chromeCandidates += (Join-Path $base 'Google\Chrome\Application\chrome.exe') }
  }
  foreach ($exe in $chromeCandidates) {
    if (Test-Path -LiteralPath $exe) { $browser = $exe; $url = 'chrome://extensions'; break }
  }
  if (-not $browser) {
    $edgeCandidates = @()
    foreach ($base in @(${env:ProgramFiles(x86)}, $env:ProgramFiles)) {
      if ($base) { $edgeCandidates += (Join-Path $base 'Microsoft\Edge\Application\msedge.exe') }
    }
    foreach ($exe in $edgeCandidates) {
      if (Test-Path -LiteralPath $exe) { $browser = $exe; $url = 'edge://extensions'; break }
    }
  }
  if (-not $browser) {
    Warn '未找到 Chrome / Edge，请手动打开 chrome://extensions 或 edge://extensions'
    return $false
  }

  # Chrome 156 会静默忽略命令行传入的 chrome:// URL，改为新窗口 + 地址栏键入。
  $marker = Join-Path $env:TEMP 'ironvault-extensions-page.html'
  try {
    [System.IO.File]::WriteAllText($marker, '<!doctype html><title>IronVault Setup</title>', (New-Object System.Text.UTF8Encoding $false))
    Start-Process -FilePath $browser -ArgumentList "--new-window `"$marker`"" | Out-Null
    Start-Sleep -Milliseconds 1500
    $ws = New-Object -ComObject WScript.Shell
    $activated = $false
    for ($i = 0; $i -lt 8 -and -not $activated; $i++) {
      # 只激活标题含标记页标题的浏览器进程，并按 PID 绑定——标题碰撞时 AppActivate
      # 可能命中无关窗口，随后 SendKeys 会把 ^l/URL/回车打进终端之类的应用。
      $win = Get-Process -Name chrome,msedge -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like '*IronVault Setup*' } |
        Select-Object -First 1
      if ($win) { $activated = [bool]$ws.AppActivate($win.Id) }
      if (-not $activated) { Start-Sleep -Milliseconds 300 }
    }
    if (-not $activated) {
      Warn "浏览器已启动，但自动聚焦失败；请手动在地址栏打开 $url"
      return $false
    }
    Start-Sleep -Milliseconds 300
    # 不用 SendKeys 逐字输入 URL：中文输入法会把 ":" 变成全角/插入空格，导致跳转失败；
    # Chrome 156 又会忽略命令行传入的 chrome:// URL。改用 UI Automation 直接设置地址栏。
    try {
      Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
      Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop
      $root = [System.Windows.Automation.AutomationElement]::FromHandle($win.MainWindowHandle)
      $editCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
      $edits = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCond)
      $omnibox = $null
      foreach ($e in $edits) {
        if ($e.Current.Name -match 'Address|地址') { $omnibox = $e; break }
      }
      if (-not $omnibox -and $edits.Count -gt 0) { $omnibox = $edits.Item(0) }
      if (-not $omnibox) { throw '未找到地址栏控件' }
      $vp = $omnibox.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
      $vp.SetValue($url)
      $omnibox.SetFocus()
      Start-Sleep -Milliseconds 200
      $ws.SendKeys('{ENTER}')
    } catch {
      Warn "无法自动填写地址栏：$($_.Exception.Message)；请手动打开 $url"
      return $false
    }
    Start-Sleep -Milliseconds 1500
    $opened = Get-Process -Name chrome,msedge -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowTitle -match '扩展程序|Extensions|chrome://extensions|edge://extensions' }
    if ($opened) {
      Step "已打开扩展页：$url"
      return $true
    }
    Warn "已发送打开指令，但未检测到扩展页标题；如未显示请手动打开 $url"
    return $false
  } catch {
    Warn "自动打开扩展页失败：$($_.Exception.Message)；请手动打开 $url"
    return $false
  } finally {
    Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue
  }
}

if ($DryRun) {
  Step 'DryRun 完成，未修改任何配置或注册表。'
} else {
  if (-not $NoBrowser) { Open-ExtensionsPage | Out-Null }
  Step '部署完成。'
}
exit 0
