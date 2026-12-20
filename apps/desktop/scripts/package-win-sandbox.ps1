<#
.SYNOPSIS
  M2-06 Windows Sandbox unattended acceptance for the NSIS `unsigned-dev` installer.

.DESCRIPTION
  Run ONLY inside a disposable Windows Sandbox (or a dedicated Windows VM).
  The script is fail-closed: unless the current account is WDAGUtilityAccount and
  the operator explicitly passes -AllowIsolatedHost (or sets
  PERSONAL_HQ_M2_06_ISOLATED_HOST=1), it refuses before spawning anything.

  It never enables Windows features, never restarts the host, never creates
  accounts, never captures screenshots or injects input, and never writes to
  HKLM. It performs a per-user NSIS silent install, process-level host smoke,
  optional hidden daemon start/stop, silent uninstall with /DELETEAPPDATA, and
  residual process/file/AppData/registry checks. All child processes are started
  hidden; the harness's own Win32_Process snapshots are excluded from console
  flash detection by command line.

.PARAMETER Installer
  Path to Personal HQ_0.1.0_x64-setup.exe inside the Sandbox.

.PARAMETER EvidenceDir
  Directory for the JSON report and raw evidence logs.

.PARAMETER DaemonExe
  Optional daemon executable. Argument values are passed inside the Sandbox as a
  JSON array. For a real SF daemon, build `apps/software-factory` first and map
  its dist folder + Node into the Sandbox.

.PARAMETER DaemonArgs
  JSON string array of arguments for DaemonExe (for example
  '["dist/src/cli.js","daemon","start","--home","C:\\Users\\WDAGUtilityAccount\\sf-home","--host","127.0.0.1","--port","18920","--json"]').

.PARAMETER DaemonStopExe
  Optional stop command; if omitted the script tries graceful `taskkill /PID`
  and only falls back to `taskkill /F /T` after the grace period if needed.

.PARAMETER DaemonStopArgs
  JSON string array for DaemonStopExe.

.PARAMETER DaemonExpectedExe
  Optional executable basename/path expected to be a running daemon root.

.PARAMETER DaemonIdentify
  Optional command-line substring used to disambiguate the daemon process.

.EXAMPLE
  powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\package-win-sandbox.ps1 `
    -Installer 'C:\Shared\M2-06\Personal HQ_0.1.0_x64-setup.exe' `
    -EvidenceDir 'C:\Shared\M2-06\evidence' -AllowIsolatedHost
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [Parameter(Mandatory = $true)][string]$EvidenceDir,
  [switch]$AllowIsolatedHost,
  [string]$ExpectedSha256 = '',
  [string]$Sha256SumsFile = '',
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Personal HQ'),
  [string]$AppExe = '',
  [int]$AppRunMs = 8000,
  [int]$TimeoutMs = 180000,
  [int]$PollMs = 100,
  [string]$DaemonExe = '',
  [string]$DaemonArgs = '[]',
  [string]$DaemonStopExe = '',
  [string]$DaemonStopArgs = '[]',
  [string]$DaemonExpectedExe = '',
  [string]$DaemonIdentify = '',
  [int]$DaemonGraceMs = 5000,
  [switch]$SkipUninstall,
  [switch]$DoNotDeleteAppData,
  [switch]$AllowRealSfDaemon  # operator attestation; service must still be provided explicitly
)

$ErrorActionPreference = 'Stop'
$scriptPath = $MyInvocation.MyCommand.Path
$desktopRoot = Split-Path (Split-Path $scriptPath -Parent) -Parent
$tauriConfPath = Join-Path $desktopRoot 'src-tauri\tauri.conf.json'

function Write-JsonFile([string]$Path, $Object) {
  $parent = Split-Path $Path -Parent
  if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
  $json = $Object | ConvertTo-Json -Depth 12
  [System.IO.File]::WriteAllText($Path, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
}

function Get-NotVerifiedReport([string]$Reason) {
  return [ordered]@{
    schema = 'personal-hq-m2-06-acceptance/v1'
    milestone = 'M2-06'
    status = 'not-verified'
    reason = $Reason
    generatedAt = [DateTime]::UtcNow.ToString('o')
    environment = [ordered]@{
      hostname = $env:COMPUTERNAME
      username = $env:USERNAME
      evidence = @()
    }
  }
}

$ack = $AllowIsolatedHost.IsPresent -or ($env:PERSONAL_HQ_M2_06_ISOLATED_HOST -eq '1')
$isSandboxAccount = ($env:USERNAME -ieq 'WDAGUtilityAccount')
$evidenceSignals = @()
if ($isSandboxAccount) { $evidenceSignals += 'windows-sandbox-account' }
$isolationEvidencePath = Join-Path $EvidenceDir 'isolation-marker.txt'
if (Test-Path -LiteralPath $isolationEvidencePath) {
  $marker = [System.IO.File]::ReadAllText($isolationEvidencePath)
  if ($marker -match 'personal-hq-m2-06-isolated') { $evidenceSignals += 'evidence-marker' }
}

if (-not $ack -or -not $isSandboxAccount) {
  $reason = if (-not $ack) { 'operator acknowledgement missing' } else { 'not Windows Sandbox account (WDAGUtilityAccount)' }
  $report = Get-NotVerifiedReport $reason
  $report.environment.username = $env:USERNAME
  $report.environment.evidence = $evidenceSignals
  $reportPath = Join-Path $EvidenceDir 'm2-06-sandbox-acceptance.json'
  Write-JsonFile $reportPath $report
  [Console]::Error.WriteLine("REFUSED (未验证): $reason. Nothing was installed, started, uninstalled or deleted.")
  exit 3
}

if (-not (Test-Path -LiteralPath $Installer)) {
  [Console]::Error.WriteLine("usage error: installer not found: $Installer")
  exit 2
}
if (-not (Test-Path -LiteralPath $tauriConfPath)) {
  [Console]::Error.WriteLine("usage error: tauri.conf.json not found at $tauriConfPath")
  exit 2
}

function Test-PathUnderBase([string]$Candidate, [string]$Base, [switch]$StrictChild) {
  if ([string]::IsNullOrWhiteSpace($Candidate) -or [string]::IsNullOrWhiteSpace($Base)) { return $false }
  try {
    $normBase = [System.IO.Path]::GetFullPath($Base).TrimEnd('\', '/')
    $normCand = [System.IO.Path]::GetFullPath($Candidate).TrimEnd('\', '/')
  } catch {
    return $false
  }
  $baseRoot = [System.IO.Path]::GetPathRoot($normBase).TrimEnd('\', '/')
  if ([string]::IsNullOrEmpty($normBase) -or $normBase.Equals($baseRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
    return $false
  }
  if (-not $StrictChild.IsPresent -and $normCand.Equals($normBase, [System.StringComparison]::OrdinalIgnoreCase)) {
    return $true
  }
  return $normCand.StartsWith($normBase + '\', [System.StringComparison]::OrdinalIgnoreCase)
}

function Format-NsisInstallArguments([string]$InstallDirectory) {
  $full = [System.IO.Path]::GetFullPath($InstallDirectory).TrimEnd('\', '/')
  if ([string]::IsNullOrWhiteSpace($full) -or $full -match '["\r\n]') {
    throw "InstallDir must not contain quotes or line breaks: $InstallDirectory"
  }
  # NSIS requires /D= to be the final parameter and unquoted even when the path contains spaces.
  return "/S /D=$full"
}

function Resolve-ExpectedSha256([string]$InstallerPath, [string]$InlineSha256, [string]$SumsFilePath) {
  $expected = $null
  if (-not [string]::IsNullOrWhiteSpace($InlineSha256)) {
    $trimmed = $InlineSha256.Trim().ToLowerInvariant()
    if ($trimmed -notmatch '^[0-9a-f]{64}$') {
      throw "ExpectedSha256 must be a 64-character hex SHA256 digest"
    }
    $expected = $trimmed
  }
  if (-not [string]::IsNullOrWhiteSpace($SumsFilePath)) {
    if (-not (Test-Path -LiteralPath $SumsFilePath)) {
      throw "Sha256SumsFile not found: $SumsFilePath"
    }
    $entries = @()
    foreach ($rawLine in (Get-Content -LiteralPath $SumsFilePath -Encoding UTF8)) {
      $line = $rawLine.TrimEnd()
      if ([string]::IsNullOrWhiteSpace($line)) { continue }
      if ($line -notmatch '^([0-9a-fA-F]{64})  (.+)$') {
        throw "invalid SHA256SUMS line format in $SumsFilePath"
      }
      $entries += [pscustomobject]@{ sha256 = $Matches[1].ToLowerInvariant(); file = $Matches[2] }
    }
    if ($entries.Count -eq 0) { throw "Sha256SumsFile contains no entries: $SumsFilePath" }
    $installerName = Split-Path $InstallerPath -Leaf
    $matched = @($entries | Where-Object { $_.file -eq $installerName }) | Select-Object -First 1
    if (-not $matched -and $entries.Count -eq 1) { $matched = $entries[0] }
    if (-not $matched) { throw "no entry matching $installerName in $SumsFilePath" }
    if ($expected -and $expected -ne $matched.sha256) {
      throw "ExpectedSha256 ($expected) conflicts with $SumsFilePath ($($matched.sha256))"
    }
    $expected = $matched.sha256
  }
  return $expected
}

$conf = Get-Content -LiteralPath $tauriConfPath -Raw -Encoding UTF8 | ConvertFrom-Json
$productName = [string]$conf.productName
$identifier = [string]$conf.identifier
foreach ($numPair in @(@('AppRunMs', $AppRunMs), @('TimeoutMs', $TimeoutMs), @('PollMs', $PollMs), @('DaemonGraceMs', $DaemonGraceMs))) {
  if ($numPair[1] -lt 1) {
    [Console]::Error.WriteLine("usage error: $($numPair[0]) must be a positive integer")
    exit 2
  }
}
if (-not (Test-PathUnderBase $InstallDir $env:LOCALAPPDATA -StrictChild)) {
  [Console]::Error.WriteLine("usage error: InstallDir must be a subdirectory under LOCALAPPDATA")
  exit 2
}
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\', '/')
try {
  $nsisInstallArgs = Format-NsisInstallArguments $InstallDir
} catch {
  [Console]::Error.WriteLine("usage error: $($_.Exception.Message)")
  exit 2
}
try {
  $resolvedExpectedSha256 = Resolve-ExpectedSha256 $Installer $ExpectedSha256 $Sha256SumsFile
} catch {
  [Console]::Error.WriteLine("usage error: $($_.Exception.Message)")
  exit 2
}
if ([string]::IsNullOrWhiteSpace($AppExe)) { $AppExe = Join-Path $InstallDir 'personal-hq-desktop.exe' }
if (Test-Path -LiteralPath $InstallDir) {
  [Console]::Error.WriteLine("usage error: InstallDir already exists; refusing to overwrite: $InstallDir")
  exit 2
}
$parsedDaemonArgs = @()
if (-not [string]::IsNullOrWhiteSpace($DaemonArgs)) {
  $parsedDaemonArgs = @($DaemonArgs | ConvertFrom-Json)
}
$parsedStopArgs = @()
if (-not [string]::IsNullOrWhiteSpace($DaemonStopArgs)) {
  $parsedStopArgs = @($DaemonStopArgs | ConvertFrom-Json)
}
if (-not [string]::IsNullOrWhiteSpace($DaemonExe) -and -not (Test-Path -LiteralPath $DaemonExe)) {
  [Console]::Error.WriteLine("usage error: DaemonExe not found: $DaemonExe")
  exit 2
}
if ($DaemonExe -match 'software-factory' -and -not $AllowRealSfDaemon) {
  [Console]::Error.WriteLine("usage error: real SF daemon requires -AllowRealSfDaemon operator attestation")
  exit 2
}

function Invoke-Hidden([string]$FilePath, [string[]]$ArgumentList = @(), [int]$RunTimeoutMs = 30000) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.Arguments = (@($ArgumentList | ForEach-Object {
      if ($_ -match '[\s"]') { '"' + ([string]$_ -replace '"', '\"') + '"' } else { [string]$_ }
    }) -join ' ')
  $p = New-Object System.Diagnostics.Process
  $p.StartInfo = $psi
  [void]$p.Start()
  $outTask = $p.StandardOutput.ReadToEndAsync()
  $errTask = $p.StandardError.ReadToEndAsync()
  $exited = $p.WaitForExit($RunTimeoutMs)
  if (-not $exited) {
    try { $p.Kill() } catch {}
    return [pscustomobject]@{ exitCode = $null; timedOut = $true; stdout = ''; stderr = '' }
  }
  return [pscustomobject]@{ exitCode = $p.ExitCode; timedOut = $false; stdout = $outTask.Result; stderr = $errTask.Result }
}

function Get-Processes {
  $raw = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine)
  return @($raw | ForEach-Object {
      [pscustomobject]@{
        pid = [int]$_.ProcessId
        ppid = [int]$_.ParentProcessId
        name = [string]$_.Name
        path = [string]$_.ExecutablePath
        cmd = [string]$_.CommandLine
      }
    })
}

function Get-Descendants($Processes, [int]$RootPid) {
  $map = @{}
  foreach ($p in $Processes) {
    if (-not $map.ContainsKey($p.ppid)) { $map[$p.ppid] = New-Object System.Collections.ArrayList }
    [void]$map[$p.ppid].Add($p)
  }
  $out = New-Object System.Collections.ArrayList
  $queue = New-Object System.Collections.Queue
  $queue.Enqueue($RootPid)
  while ($queue.Count -gt 0) {
    $id = [int]$queue.Dequeue()
    if ($map.ContainsKey($id)) {
      foreach ($child in $map[$id]) {
        [void]$out.Add($child)
        $queue.Enqueue($child.pid)
      }
    }
  }
  return @($out)
}

function Get-RegistryResidual([string]$Product, [string]$Identifier) {
  $keys = @(
    @{ path = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'; label = 'HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall' },
    @{ path = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall'; label = 'HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall' },
    @{ path = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'; label = 'HKCU\Software\Microsoft\Windows\CurrentVersion\Run' }
  )
  $hits = @()
  foreach ($entry in $keys) {
    if (-not (Test-Path -LiteralPath $entry.path)) { continue }
    $subkeys = @(Get-ChildItem -LiteralPath $entry.path -ErrorAction SilentlyContinue)
    foreach ($subkey in $subkeys) {
      $props = Get-ItemProperty -LiteralPath $subkey.PSPath -ErrorAction SilentlyContinue
      $text = ($props | Out-String)
      if ($subkey.PSChildName -match [regex]::Escape($Identifier) -or
          $subkey.PSChildName -match [regex]::Escape($Product) -or
          $text -match [regex]::Escape($Identifier) -or
          $text -match [regex]::Escape($Product)) {
        $hits += [pscustomobject]@{ key = ($entry.label + '\' + $subkey.PSChildName); match = 'subkey-or-value' }
      }
    }
    $rootProps = Get-ItemProperty -LiteralPath $entry.path -ErrorAction SilentlyContinue
    $names = @($rootProps.PSObject.Properties | Where-Object { $_.Name -notmatch '^PS' })
    foreach ($prop in $names) {
      $value = [string]$prop.Value
      if ($prop.Name -match [regex]::Escape($Product) -or $prop.Name -match [regex]::Escape($Identifier) -or
          $value -match [regex]::Escape($Product) -or $value -match [regex]::Escape($Identifier)) {
        $hits += [pscustomobject]@{ key = $entry.label; match = 'value-name-or-data' }
      }
    }
  }
  return @($hits)
}

$harnessPid = $PID
$baseline = @(Get-Processes)
$baselinePids = @{}
foreach ($p in $baseline) { $baselinePids[$p.pid] = $true }
$testedRoots = @{}
$flashSamples = New-Object System.Collections.ArrayList
$uacSamples = New-Object System.Collections.ArrayList
$seenFlashPids = @{}
$seenUacPids = @{}
$detailsUnavailable = $false
$watcherPollCount = 0
$consoleNames = @('cmd.exe', 'powershell.exe', 'pwsh.exe', 'conhost.exe')

function Update-Watcher {
  $script:watcherPollCount += 1
  $all = @(Get-Processes)
  if ($all.Count -eq 0) { $script:detailsUnavailable = $true; return }
  $byPid = @{}
  foreach ($p in $all) { $byPid[$p.pid] = $p }
  foreach ($p in $all) {
    if ($p.name -ieq 'consent.exe') {
      if (-not $script:seenUacPids.ContainsKey($p.pid) -and $script:uacSamples.Count -lt 20) {
        $script:seenUacPids[$p.pid] = $true
        [void]$script:uacSamples.Add([ordered]@{ pid = $p.pid; name = $p.name })
      }
      continue
    }
    if ($consoleNames -notcontains $p.name.ToLowerInvariant()) { continue }
    if ($p.cmd -match 'Win32_Process|Get-Processes|Get-CimInstance' -and $p.ppid -eq $harnessPid) { continue }
    $cursor = $p.ppid
    $viaTested = $false
    $viaHarness = $false
    $seen = @{}
    while ($cursor -and -not $seen.ContainsKey($cursor)) {
      $seen[$cursor] = $true
      if ($testedRoots.ContainsKey($cursor)) { $viaTested = $true }
      if ($cursor -eq $harnessPid) { $viaHarness = $true; break }
      if (-not $byPid.ContainsKey($cursor)) { break }
      $cursor = $byPid[$cursor].ppid
    }
    if ($viaTested) {
      if (-not $script:seenFlashPids.ContainsKey($p.pid) -and $script:flashSamples.Count -lt 20) {
        $script:seenFlashPids[$p.pid] = $true
        [void]$script:flashSamples.Add([ordered]@{ pid = $p.pid; name = $p.name; ppid = $p.ppid; attribution = 'tested-tree' })
      }
    } elseif (-not ($viaHarness -or $baselinePids.ContainsKey($p.pid))) {
      if (-not $script:seenFlashPids.ContainsKey($p.pid) -and $script:flashSamples.Count -lt 20) {
        $script:seenFlashPids[$p.pid] = $true
        [void]$script:flashSamples.Add([ordered]@{ pid = $p.pid; name = $p.name; ppid = $p.ppid; attribution = 'unattributed' })
      }
    }
  }
}

function Start-Hidden([string]$FilePath, [string[]]$ArgumentList = @(), [string]$RawArguments = '') {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
  if (-not [string]::IsNullOrEmpty($RawArguments)) {
    $psi.Arguments = $RawArguments
  } else {
    $psi.Arguments = (@($ArgumentList | ForEach-Object {
        if ($_ -match '[\s"]') { '"' + ([string]$_ -replace '"', '\"') + '"' } else { [string]$_ }
      }) -join ' ')
  }
  $p = New-Object System.Diagnostics.Process
  $p.StartInfo = $psi
  [void]$p.Start()
  $script:testedRoots[$p.Id] = $true
  return $p
}

function Wait-WithPolling([int]$Milliseconds) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($Milliseconds)
  Update-Watcher
  while ([DateTime]::UtcNow -lt $deadline) {
    $remaining = [int][Math]::Ceiling(($deadline - [DateTime]::UtcNow).TotalMilliseconds)
    if ($remaining -le 0) { break }
    Start-Sleep -Milliseconds ([Math]::Min($PollMs, $remaining))
    Update-Watcher
  }
}

function Wait-ProcessExit($Process, [int]$Milliseconds) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($Milliseconds)
  Update-Watcher
  while (-not $Process.HasExited) {
    $remaining = [int][Math]::Ceiling(($deadline - [DateTime]::UtcNow).TotalMilliseconds)
    if ($remaining -le 0) {
      return [pscustomobject]@{ exitCode = $null; timedOut = $true }
    }
    $step = [Math]::Min($PollMs, $remaining)
    if ($Process.WaitForExit($step)) { break }
    Update-Watcher
  }
  $Process.WaitForExit()
  Update-Watcher
  return [pscustomobject]@{ exitCode = $Process.ExitCode; timedOut = $false }
}

function Kill-Tree([int]$ProcessId) {
  [void](Invoke-Hidden 'taskkill.exe' @('/F', '/T', '/PID', [string]$ProcessId) 15000)
}

$installerInfo = Get-Item -LiteralPath $Installer
$sha = (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash.ToLowerInvariant()
$sha256Verified = if ($null -ne $resolvedExpectedSha256) { $sha -eq $resolvedExpectedSha256 } else { $null }
$report = [ordered]@{
  schema = 'personal-hq-m2-06-acceptance/v1'
  milestone = 'M2-06'
  generatedAt = [DateTime]::UtcNow.ToString('o')
  installer = [ordered]@{
    file = $installerInfo.Name
    sizeBytes = [int64]$installerInfo.Length
    sha256 = $sha
    expectedSha256 = $resolvedExpectedSha256
    sha256Verified = $sha256Verified
  }
  environment = [ordered]@{
    hostname = $env:COMPUTERNAME
    username = $env:USERNAME
    isolationAck = $true
    isolationSignals = @($evidenceSignals)
    platform = 'windows-' + [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
  }
  install = [ordered]@{ attempted = $false }
  appRun = [ordered]@{ status = 'skipped' }
  daemon = [ordered]@{ status = 'skipped' }
  uninstall = [ordered]@{ attempted = $false; skipped = $SkipUninstall.IsPresent }
  consoleFlash = [ordered]@{ observed = $false; samples = @(); detailsUnavailable = $false; pollCount = 0 }
  uac = [ordered]@{ promptObserved = $false; evidence = @(); consentProcesses = @() }
  verdict = [ordered]@{}
}

if ($sha256Verified -eq $false) {
  $report.install = [ordered]@{
    attempted = $false
    reason = "installer SHA256 mismatch (expected $resolvedExpectedSha256, got $sha)"
  }
  $report.verdict = [ordered]@{
    installerIntegrity = $false
    installSucceeded = $false
    userScopeInstall = (Test-PathUnderBase $InstallDir $env:LOCALAPPDATA -StrictChild)
    noUacPrompt = $null
    noConsoleFlash = $null
    appRunClean = $false
    daemonSilent = $null
    uninstallClean = if ($SkipUninstall.IsPresent) { $null } else { $false }
    allPassed = $false
  }
  $reportPath = Join-Path $EvidenceDir 'm2-06-sandbox-acceptance.json'
  Write-JsonFile $reportPath $report
  [Console]::Error.WriteLine("FAIL-CLOSED: installer SHA256 mismatch (expected $resolvedExpectedSha256, got $sha); refusing to execute installer.")
  Write-Host ("report: " + $reportPath)
  exit 1
}

# 1. Silent per-user install.
$report.install.attempted = $true
$installerText = [System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($Installer))
if ($installerText -match 'requestedExecutionLevel\s+level\s*=\s*"requireAdministrator"') { $report.uac.evidence += 'installer manifest requests requireAdministrator' }
if ($installerText -match 'requestedExecutionLevel\s+level\s*=\s*"highestAvailable"') { $report.uac.evidence += 'installer manifest requests highestAvailable' }
$installProc = Start-Hidden -FilePath $Installer -RawArguments $nsisInstallArgs
$installResult = Wait-ProcessExit $installProc $TimeoutMs
if ($installResult.timedOut) { Kill-Tree $installProc.Id }
Wait-WithPolling 500
$report.install.exitCode = $installResult.exitCode
$report.install.timedOut = $installResult.timedOut
$report.install.installDir = $InstallDir
$report.install.appExePresent = Test-Path -LiteralPath $AppExe
$uninstaller = Join-Path $InstallDir 'uninstall.exe'
if (-not (Test-Path -LiteralPath $uninstaller)) {
  $alt = Join-Path $InstallDir ("Uninstall {0}.exe" -f $productName)
  if (Test-Path -LiteralPath $alt) { $uninstaller = $alt }
}
$report.install.uninstallerPresent = Test-Path -LiteralPath $uninstaller
$report.install.userScope = (Test-PathUnderBase $InstallDir $env:LOCALAPPDATA -StrictChild)
$files = @()
if (Test-Path -LiteralPath $InstallDir) {
  $files = @(Get-ChildItem -LiteralPath $InstallDir -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object {
      $_.FullName.Substring($InstallDir.Length + 1)
    })
}
$report.install.files = $files

# 2. Process-level app smoke (the harness does not drive tray Quit).
if (Test-Path -LiteralPath $AppExe) {
  $appProc = Start-Hidden $AppExe @()
  $report.appRun = [ordered]@{ status = 'running'; launched = $true; pid = $appProc.Id }
  $resolved = $null
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while ([DateTime]::UtcNow -lt $deadline) {
    Update-Watcher
    $resolved = @(Get-Processes | Where-Object { $_.pid -eq $appProc.Id }) | Select-Object -First 1
    if ($resolved) { break }
    Start-Sleep -Milliseconds $PollMs
  }
  $report.appRun.resolvedHost = [bool]$resolved
  Wait-WithPolling $AppRunMs
  $before = @(Get-Processes)
  $desc = @(Get-Descendants $before $appProc.Id)
  $report.appRun.descendants = @($desc | ForEach-Object { [ordered]@{ pid = $_.pid; name = $_.name; path = $_.path } })
  $report.appRun.aliveAfterRunMs = [bool](@($before | Where-Object { $_.pid -eq $appProc.Id }).Count -gt 0)
  Kill-Tree $appProc.Id
  Wait-WithPolling 1000
  $after = @(Get-Processes)
  $residualApp = @($after | Where-Object {
      $_.pid -eq $appProc.Id -or (Test-PathUnderBase $_.path $InstallDir) -or $_.name -ieq (Split-Path $AppExe -Leaf)
    })
  $report.appRun.residualProcesses = @($residualApp | ForEach-Object { [ordered]@{ pid = $_.pid; name = $_.name; path = $_.path } })
  $report.appRun.cleanupClean = ($residualApp.Count -eq 0)
  $report.appRun.status = 'executed'
} else {
  $report.appRun = [ordered]@{ status = 'skipped'; reason = 'installed host executable not found'; launched = $false }
}

# 3. Optional hidden daemon start/stop.
if (-not [string]::IsNullOrWhiteSpace($DaemonExe)) {
  $daemonBaseline = @{}
  foreach ($p in @(Get-Processes)) { $daemonBaseline[$p.pid] = $true }
  $daemonProc = Start-Hidden $DaemonExe @($parsedDaemonArgs)
  $started = $null
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  while ([DateTime]::UtcNow -lt $deadline) {
    Update-Watcher
    $started = @(Get-Processes | Where-Object { $_.pid -eq $daemonProc.Id }) | Select-Object -First 1
    if ($started) { break }
    Start-Sleep -Milliseconds $PollMs
  }
  Update-Watcher
  $roots = @()
  if (-not [string]::IsNullOrWhiteSpace($DaemonExpectedExe)) {
    $expectedName = Split-Path $DaemonExpectedExe -Leaf
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    while ([DateTime]::UtcNow -lt $deadline) {
      Update-Watcher
      $roots = @(Get-Processes | Where-Object {
          -not $daemonBaseline.ContainsKey($_.pid) -and $_.pid -ne $PID -and
          (($_.path -ieq $DaemonExpectedExe) -or ($_.name -ieq $expectedName)) -and
          ([string]::IsNullOrWhiteSpace($DaemonIdentify) -or $_.cmd.Contains($DaemonIdentify))
        })
      if ($roots.Count -gt 0) { break }
      Start-Sleep -Milliseconds $PollMs
    }
    $expectedMatched = ($roots.Count -gt 0)
  } else {
    $expectedMatched = $null
    if ($started) { $roots = @($started) }
  }
  if ($roots.Count -eq 0 -and $started) { $roots = @($started) }
  $tracked = @{}
  foreach ($root in $roots) {
    $script:testedRoots[$root.pid] = $true
    $tracked[$root.pid] = $root
    foreach ($child in @(Get-Descendants @(Get-Processes) $root.pid)) { $tracked[$child.pid] = $child }
  }
  Wait-WithPolling 500
  $running = @(@(Get-Processes) | Where-Object { $tracked.ContainsKey($_.pid) })
  $gracefulAttempted = $false
  $gracefulSucceeded = $false
  $forcedFallback = $false
  $stopCommandSucceeded = $null
  if ($roots.Count -gt 0) {
    if (-not [string]::IsNullOrWhiteSpace($DaemonStopExe)) {
      $stopProc = Start-Hidden $DaemonStopExe @($parsedStopArgs)
      $stopResult = Wait-ProcessExit $stopProc ([Math]::Min($TimeoutMs, 30000))
      if ($stopResult.timedOut) { Kill-Tree $stopProc.Id }
      $stopCommandSucceeded = ($stopResult.exitCode -eq 0 -and -not $stopResult.timedOut)
      $stopDeadline = [DateTime]::UtcNow.AddMilliseconds($DaemonGraceMs)
      while ([DateTime]::UtcNow -lt $stopDeadline) {
        Update-Watcher
        $current = @(Get-Processes)
        $left = @($current | Where-Object { $tracked.ContainsKey($_.pid) })
        if ($left.Count -eq 0) { break }
        Start-Sleep -Milliseconds $PollMs
      }
    } else {
      $gracefulAttempted = $true
      [void](Invoke-Hidden 'taskkill.exe' @('/PID', [string]$roots[0].pid) 15000)
      $stopDeadline = [DateTime]::UtcNow.AddMilliseconds($DaemonGraceMs)
      while ([DateTime]::UtcNow -lt $stopDeadline) {
        Update-Watcher
        $current = @(Get-Processes)
        $leftIds = @($tracked.Keys | Where-Object { $id = $_; @($current | Where-Object { $_.pid -eq $id }).Count -gt 0 })
        if ($leftIds.Count -eq 0) { $gracefulSucceeded = $true; break }
        Start-Sleep -Milliseconds $PollMs
      }
    }
    $currentAfter = @(Get-Processes)
    $left = @($currentAfter | Where-Object { $tracked.ContainsKey($_.pid) })
    if ($left.Count -gt 0) {
      $forcedFallback = $true
      foreach ($p in $left) { Kill-Tree $p.pid }
      Wait-WithPolling 1000
    }
  }
  Update-Watcher
  $afterStop = @(Get-Processes)
  $residualDaemon = @($afterStop | Where-Object {
      $tracked.ContainsKey($_.pid) -or (
        -not [string]::IsNullOrWhiteSpace($DaemonExpectedExe) -and -not $daemonBaseline.ContainsKey($_.pid) -and
        (($_.path -ieq $DaemonExpectedExe) -or ($_.name -ieq (Split-Path $DaemonExpectedExe -Leaf))) -and
        ([string]::IsNullOrWhiteSpace($DaemonIdentify) -or $_.cmd.Contains($DaemonIdentify))
      )
    })
  $report.daemon = [ordered]@{
    status = 'executed'
    executable = Split-Path $DaemonExe -Leaf
    argumentCount = @($parsedDaemonArgs).Count
    started = ($roots.Count -gt 0 -and $running.Count -gt 0)
    rootPids = @($roots | ForEach-Object { $_.pid })
    expectedExeMatched = $expectedMatched
    descendantsWhileRunning = @($tracked.Values | Where-Object { $_.pid -notin @($roots | ForEach-Object { $_.pid }) } | ForEach-Object { [ordered]@{ pid = $_.pid; name = $_.name; path = $_.path } })
    gracefulStopAttempted = $gracefulAttempted
    gracefulStopSucceeded = $gracefulSucceeded
    stopCommandSucceeded = $stopCommandSucceeded
    forcedFallbackUsed = $forcedFallback
    residualAfterStop = @($residualDaemon | ForEach-Object { [ordered]@{ pid = $_.pid; name = $_.name; path = $_.path } })
    treeCleaned = ($residualDaemon.Count -eq 0)
  }
}

# 4. Silent uninstall + residual inventory.
$appDataDirs = @(
  (Join-Path $env:LOCALAPPDATA $identifier),
  (Join-Path $env:APPDATA $identifier)
)
if (-not $SkipUninstall.IsPresent) {
  $report.uninstall.uninstallerFound = Test-Path -LiteralPath $uninstaller
  $report.uninstall.attempted = Test-Path -LiteralPath $uninstaller
  if (Test-Path -LiteralPath $uninstaller) {
    $uargs = @('/S')
    if (-not $DoNotDeleteAppData.IsPresent) { $uargs += '/DELETEAPPDATA' }
    $uproc = Start-Hidden $uninstaller @($uargs)
    $uresult = Wait-ProcessExit $uproc $TimeoutMs
    if ($uresult.timedOut) { Kill-Tree $uproc.Id }
    Wait-WithPolling 1500
    $report.uninstall.exitCode = $uresult.exitCode
    $report.uninstall.timedOut = $uresult.timedOut
    $report.uninstall.deleteAppData = (-not $DoNotDeleteAppData.IsPresent)
    $report.uninstall.uninstaller = Split-Path $uninstaller -Leaf
  } else {
    $report.uninstall.reason = 'uninstaller executable not found'
  }
  $details = @(Get-Processes)
  $appName = Split-Path $AppExe -Leaf
  $report.uninstall.residualProcesses = @($details | Where-Object {
      (Test-PathUnderBase $_.path $InstallDir) -or $_.name -ieq $appName
    } | ForEach-Object { [ordered]@{ pid = $_.pid; name = $_.name; path = $_.path } })
  $report.uninstall.installDirExists = Test-Path -LiteralPath $InstallDir
  $leftFiles = @()
  if (Test-Path -LiteralPath $InstallDir) {
    $leftFiles = @(Get-ChildItem -LiteralPath $InstallDir -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object {
        $_.FullName.Substring($InstallDir.Length + 1)
      })
  }
  $report.uninstall.residualFiles = @($leftFiles)
  $report.uninstall.residualRegistry = @(Get-RegistryResidual $productName $identifier)
  $report.uninstall.residualAppData = @($appDataDirs | ForEach-Object {
      $dir = $_
      $exists = Test-Path -LiteralPath $dir
      $dirFiles = @()
      if ($exists) {
        $dirFiles = @(Get-ChildItem -LiteralPath $dir -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object {
            $_.FullName.Substring($dir.Length + 1)
          })
      }
      [ordered]@{ root = (Split-Path $dir -Parent | Split-Path -Leaf) + '/' + (Split-Path $dir -Leaf); exists = $exists; files = @($dirFiles) }
    })
}

# 5. Verdict.
$report.consoleFlash.samples = @($flashSamples)
$report.consoleFlash.detailsUnavailable = $detailsUnavailable
$report.consoleFlash.pollCount = $watcherPollCount
$report.consoleFlash.observed = ($flashSamples.Count -gt 0)
$report.uac.consentProcesses = @($uacSamples)
$report.uac.promptObserved = ($uacSamples.Count -gt 0 -or @($report.uac.evidence).Count -gt 0)
$residualAppData = @($report.uninstall.residualAppData | Where-Object { $_ -and ($_.exists -or @($_.files).Count -gt 0) })
$uninstallClean = $null
if (-not $SkipUninstall.IsPresent) {
  $uninstallClean = [bool](
    $report.uninstall.uninstallerFound -and $report.uninstall.attempted -and
    $report.uninstall.exitCode -eq 0 -and -not $report.uninstall.timedOut -and
    -not $report.uninstall.installDirExists -and
    @($report.uninstall.residualProcesses).Count -eq 0 -and
    @($report.uninstall.residualFiles).Count -eq 0 -and
    @($report.uninstall.residualRegistry).Count -eq 0 -and
    $residualAppData.Count -eq 0
  )
}
$daemonSilent = $null
if ($report.daemon.status -eq 'executed') {
  $daemonSilent = [bool]($report.daemon.started -and $report.daemon.treeCleaned -and $report.daemon.expectedExeMatched -ne $false -and $report.daemon.stopCommandSucceeded -ne $false)
}
$report.verdict = [ordered]@{
  installerIntegrity = $sha256Verified
  installSucceeded = [bool]($report.install.exitCode -eq 0 -and -not $report.install.timedOut -and $report.install.appExePresent -and $report.install.uninstallerPresent)
  userScopeInstall = [bool]$report.install.userScope
  noUacPrompt = -not $report.uac.promptObserved
  noConsoleFlash = [bool](-not $report.consoleFlash.observed -and -not $report.consoleFlash.detailsUnavailable)
  appRunClean = [bool]($report.appRun.status -eq 'executed' -and $report.appRun.resolvedHost -and $report.appRun.aliveAfterRunMs -and $report.appRun.cleanupClean)
  daemonSilent = $daemonSilent
  uninstallClean = $uninstallClean
}
$report.verdict.allPassed = [bool](
  $report.verdict.installerIntegrity -ne $false -and
  $report.verdict.installSucceeded -and $report.verdict.userScopeInstall -and $report.verdict.noUacPrompt -and
  $report.verdict.noConsoleFlash -and $report.verdict.appRunClean -and
  $report.verdict.daemonSilent -ne $false -and $report.verdict.uninstallClean -eq $true
)
$reportPath = Join-Path $EvidenceDir 'm2-06-sandbox-acceptance.json'
Write-JsonFile $reportPath $report
Write-Host ("report: " + $reportPath)
$report.verdict | ConvertTo-Json -Depth 6 | Write-Host
if ($report.verdict.allPassed) { exit 0 } else { exit 1 }
