# 登录官方社区（灵犀账号），并自动把登录态写入 GitHub Secret（SNS_STORAGE_STATE_B64）
# 用法：右键“使用 PowerShell 运行”，或在项目根目录执行：
#   pwsh -File cloud-sync\scan-and-configure.ps1 [-Phone 手机号] [-UseExistingState]
param(
  [string]$OutFile = 'login-state.json',
  [string]$Repo = 'LBQNB666/sgz-alliance-sync',
  [int]$TimeoutSec = 600,
  [string]$Phone = '',
  [switch]$UseExistingState
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $projectRoot
$statePath = Join-Path $projectRoot $OutFile
$codeFile = Join-Path $projectRoot 'sms-code.txt'

if ($UseExistingState -and (Test-Path -LiteralPath $statePath)) {
  Write-Host "[1/3] 使用已保存的登录态：$statePath"
} else {
  Write-Host '[1/3] 正在打开灵犀账号登录页，请在弹出的浏览器窗口里用手机号+验证码或密码登录（不想登录直接关窗口即可退出）...'
  $loginArgs = @((Join-Path $PSScriptRoot 'login-save.mjs'), '--out', $statePath, '--timeout', "$TimeoutSec", '--code-file', $codeFile)
  if ($Phone) { $loginArgs += @('--phone', $Phone) }
  & node @loginArgs
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $statePath)) {
    throw '登录未完成或登录态未保存，请重新运行本脚本。'
  }
}

$uploaded = $false
try {
  # 登录态原始 JSON 可能超过 GitHub Secret 的 48KB 上限，先 gzip 压缩再 Base64（抓取脚本已支持自动解压）
  $bytes = [IO.File]::ReadAllBytes($statePath)
  $ms = [IO.MemoryStream]::new()
  $gz = [IO.Compression.GZipStream]::new($ms, [IO.Compression.CompressionMode]::Compress, $true)
  $gz.Write($bytes, 0, $bytes.Length)
  $gz.Dispose()
  $b64 = [Convert]::ToBase64String($ms.ToArray())
  $ms.Dispose()

  Write-Host "[2/3] 登录态 $($bytes.Length) 字节，gzip+Base64 后 $($b64.Length) 字节，正在写入 GitHub 仓库 Secret（不会显示内容）..."
  if ($b64.Length -gt 48000) { throw "登录态压缩后仍超过 48KB 限制（$($b64.Length) 字节）" }
  $b64 | & gh secret set SNS_STORAGE_STATE_B64 -R $Repo
  if ($LASTEXITCODE -ne 0) { throw 'gh secret set 失败，请确认本机已登录 gh 且有该仓库权限。' }
  $uploaded = $true
  Write-Host '[3/3] 已写入 Secret：SNS_STORAGE_STATE_B64'
  Write-Host '完成！现在去手机「同盟管理工具」点一次「手动抓取」，或等每 2 小时自动同步。'
} finally {
  if ($uploaded) {
    # 登录态等同社区账号凭证，上传成功后不保留在本地
    if (Test-Path -LiteralPath $statePath) { Remove-Item -LiteralPath $statePath -Force -ErrorAction SilentlyContinue }
    Write-Host '本地登录态临时文件已清理。'
  } else {
    Write-Host '写入 Secret 未成功，本地登录态已保留以便重试（成功后会自动删除）。'
  }
}