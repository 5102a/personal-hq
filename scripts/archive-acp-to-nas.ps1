<#
.SYNOPSIS
    Personal HQ — 运行数据到 SMB 共享的冷归档脚本（默认 Dry-Run，显式 -Execute 才真正同步）

.DESCRIPTION
    将本机指定源目录增量归档到目标 SMB 共享，并对 SQLite 数据库做一致性快照备份。

    安全默认：
      * 不传 -Execute 时只做 `robocopy /L` 只读演练，绝不在目标端创建目录。
      * 永不删除本机源文件；只做单向增量（/E，不使用 /MIR）。
      * /XJ 排除 junction，/XD releases toolchains 排除重依赖目录。
      * /XF *.part 排除中断上传残骸；*.wal *.shm 与 acp.sqlite 本体不进 robocopy，
        改由 Python `sqlite3.backup()` 生成一致性快照后再落盘（Dry-Run 只校验大小与可读性）。
      * 详细 robocopy 日志写 %TEMP%\personal-hq-archive\，仓库内只在 -Execute 成功时
        追加一行精简摘要到指定账本（Dry-Run 不写账本）。
      * 全程无可见控制台窗口、无交互提示。

.PARAMETER Execute
    显式开启真实同步。缺省即 Dry-Run。

.PARAMETER SourceRoot
    本机源目录路径（调用时必填）。

.PARAMETER TargetRoot
    目标归档目录（SMB UNC 路径，如 \\server\share\archive\latest，调用时必填）。

.PARAMETER LogDir
    详细日志目录，默认 %TEMP%\personal-hq-archive（可随时清空，不进 git）。

.PARAMETER LedgerPath
    账本 JSONL 路径；仅 -Execute 成功时追加一行。

.EXAMPLE
    # 只读演练（默认）
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\archive-acp-to-nas.ps1 -SourceRoot C:\path\to\source -TargetRoot \\nas-host\share\archive\latest

.EXAMPLE
    # 真实增量同步
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\archive-acp-to-nas.ps1 -SourceRoot C:\path\to\source -TargetRoot \\nas-host\share\archive\latest -Execute

.NOTES
    退出码：0 = 成功（含 Dry-Run 发现待同步文件）；2 = 前置检查、快照或回执失败；3 = robocopy 致命错误。
#>
[CmdletBinding()]
param(
    [switch]$Execute,

    [string]$SourceRoot = '',

    [string]$TargetRoot = '',

    [string]$LogDir = (Join-Path $env:TEMP 'personal-hq-archive'),

    [string]$LedgerPath = (Join-Path (Split-Path $PSScriptRoot -Parent) 'ledger\nas-archive-runs.jsonl')
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'

$startedAt = Get-Date
$stamp = $startedAt.ToString('yyyyMMdd-HHmmss')
$mode = if ($Execute) { 'execute' } else { 'dry-run' }

# ---------- 结果容器 ----------
$result = [ordered]@{
    mode                     = $mode
    source_root              = $SourceRoot
    target_root              = $TargetRoot
    nas_share_reachable      = $false
    target_exists            = $false
    junctions_excluded       = 0
    junctions_excluded_paths = @()
    excluded_dirs            = @()
    part_files_excluded_count = 0
    part_files_excluded_gb   = 0.0
    files_to_copy            = 0
    bytes_to_copy            = 0
    gb_to_copy               = 0.0
    sqlite_size_mb           = 0.0
    sqlite_backup            = 'skipped'
    robocopy                 = [ordered]@{}
    source_scan              = [ordered]@{}
    log_file                 = $null
    ledger_written           = $false
    elapsed_sec              = 0
    ok                       = $false
}

function Write-ResultAndExit {
    param([int]$Code)
    $result.elapsed_sec = [math]::Round(((Get-Date) - $startedAt).TotalSeconds, 2)
    Write-Output ($result | ConvertTo-Json -Depth 8 -Compress:$false)
    exit $Code
}

# Use the same hidden, non-shell launch for both native tools. Windows PowerShell
# joins Start-Process argument arrays with spaces, losing path boundaries.
function Invoke-ArchiveTool {
    param([string]$Name, [string[]]$Arguments)
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = (Get-Command $Name -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.Arguments = ($Arguments | ForEach-Object {
        if ($_ -match '"') { throw 'invalid_argument' }
        '"' + ($_ -replace '(\\+)$', '$1$1') + '"'
    }) -join ' '
    $process = [System.Diagnostics.Process]::Start($info)
    try {
        $stdout = $process.StandardOutput.ReadToEnd()
        $process.WaitForExit()
        if ($Name -eq 'python.exe') {
            if ($process.ExitCode -ne 0) { throw 'python_failed' }
            return $stdout
        }
        return $process.ExitCode
    }
    finally { $process.Dispose() }
}

if (-not (Test-Path -LiteralPath $LogDir)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}

# ---------- 1. 前置检查：源目录 ----------
if (-not (Test-Path -LiteralPath $SourceRoot -PathType Container)) {
    $result.error = "source_root_not_found"
    Write-ResultAndExit -Code 2
}

# ---------- 2. 前置检查：NAS 父共享可达（Dry-Run 绝不建目标目录） ----------
$uncParts = ($TargetRoot -replace '^\\\\', '') -split '\\'
if ($uncParts.Count -lt 2) {
    $result.error = "target_root_not_unc"
    Write-ResultAndExit -Code 2
}
$shareRoot = '\\' + $uncParts[0] + '\' + $uncParts[1]
$result.nas_share_reachable = [bool](Test-Path -LiteralPath $shareRoot)
$result.share_root = $shareRoot

if (-not $result.nas_share_reachable) {
    $result.error = "nas_share_unreachable"
    Write-ResultAndExit -Code 2
}

$result.target_exists = [bool](Test-Path -LiteralPath $TargetRoot)

# 目标目录不存在时：Dry-Run 必须保持不存在，-Execute 才创建
if (-not $result.target_exists) {
    if ($Execute) {
        New-Item -ItemType Directory -Path $TargetRoot -Force | Out-Null
        $result.target_created = $true
        $result.target_exists = $true
    }
    else {
        $result.target_created = $false   # Dry-Run：明确不创建
    }
}

# ---------- 3. 源目录扫描：文件量、junction、残骸文件 ----------
$excludeDirNames = @('releases', 'toolchains')
$junctions = New-Object System.Collections.Generic.List[string]
$excludedDirsFound = New-Object System.Collections.Generic.List[string]
$fileCount = 0L
$byteCount = 0L
$partCount = 0L
$partBytes = 0L

$stack = New-Object System.Collections.Generic.Stack[string]
$stack.Push($SourceRoot)

while ($stack.Count -gt 0) {
    $dir = $stack.Pop()
    try {
        $entries = [System.IO.Directory]::EnumerateFileSystemEntries($dir)
    }
    catch {
        continue
    }

    foreach ($entry in $entries) {
        try {
            $attrs = [System.IO.File]::GetAttributes($entry)
        }
        catch {
            continue
        }

        $isDir = ($attrs -band [System.IO.FileAttributes]::Directory) -ne 0
        $isReparse = ($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0

        if ($isDir) {
            if ($isReparse) {
                # junction / 符号链接：一律不进入，交给 robocopy /XJ 保持一致
                $junctions.Add($entry)
                continue
            }
            $leaf = [System.IO.Path]::GetFileName($entry)
            if ($excludeDirNames -contains $leaf) {
                $excludedDirsFound.Add($entry)
                continue
            }
            $stack.Push($entry)
            continue
        }

        $len = 0L
        try {
            $len = ([System.IO.FileInfo]$entry).Length
        }
        catch {
            $len = 0L
        }
        $fileCount++
        $byteCount += $len

        $leafName = [System.IO.Path]::GetFileName($entry)
        if ($leafName -match '\.(part|wal|shm)$') {
            $partCount++
            $partBytes += $len
        }
    }
}

$result.junctions_excluded = $junctions.Count
$result.junctions_excluded_paths = @($junctions | Select-Object -First 50)
$result.excluded_dirs = @($excludedDirsFound | Select-Object -First 20)
$result.part_files_excluded_count = [int]$partCount
$result.part_files_excluded_gb = [math]::Round($partBytes / 1GB, 3)
$result.source_scan = [ordered]@{
    files_total = [int]$fileCount
    bytes_total = [int64]$byteCount
    gb_total    = [math]::Round($byteCount / 1GB, 3)
}

# ---------- 4. acp.sqlite：Dry-Run 只校验；-Execute 走 sqlite3.backup() 一致性热备 ----------
$sqlitePath = Join-Path $SourceRoot 'acp.sqlite'
$sqliteExists = Test-Path -LiteralPath $sqlitePath -PathType Leaf
$sqliteBytes = 0L
if ($sqliteExists) {
    $sqliteBytes = (Get-Item -LiteralPath $sqlitePath).Length
    $result.sqlite_size_mb = [math]::Round($sqliteBytes / 1MB, 2)
}

$sqliteProbeScript = Join-Path $LogDir 'sqlite-probe.py'
$probeSource = @'
import json, sqlite3, sys
from pathlib import Path
path = Path(sys.argv[1]).absolute()
out = {"readable": False}
try:
    if not path.stat().st_size:
        raise ValueError("empty_source")
    con = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=10)
    tables = con.execute(
        "select count(*) from sqlite_master where type='table'"
    ).fetchone()[0]
    con.execute("select 1 from sqlite_master limit 1").fetchone()
    con.close()
    out.update({"readable": True, "tables": int(tables)})
except Exception as exc:
    out.update({"readable": False, "error": type(exc).__name__ + ": " + str(exc)[:200]})
print(json.dumps(out))
'@
Set-Content -LiteralPath $sqliteProbeScript -Value $probeSource -Encoding UTF8

$sqliteReadCheck = $null
if ($sqliteExists) {
    try {
        $probeOut = Invoke-ArchiveTool 'python.exe' @('-I', '-X', 'utf8', $sqliteProbeScript, $sqlitePath)
        $sqliteReadCheck = ($probeOut | Out-String).Trim() | ConvertFrom-Json
    }
    catch {
        $sqliteReadCheck = [pscustomobject]@{ readable = $false; error = 'probe_failed' }
    }
    $result.sqlite_readable = $sqliteReadCheck.readable -eq $true
    if (-not $result.sqlite_readable) {
        $result.error = 'sqlite_unreadable'
        if ($Execute) { $result.sqlite_backup = 'failed' }
        Write-ResultAndExit -Code 2
    }
    if ($sqliteReadCheck.PSObject.Properties.Name -contains 'tables') {
        $result.sqlite_tables = $sqliteReadCheck.tables
    }
}

if ($Execute -and $sqliteExists) {
    # 热备包含 WAL 中已提交的内容，校验完成后再替换上一份快照。
    $backupScript = Join-Path $LogDir 'sqlite-backup.py'
    $backupSource = @'
import json, os, sqlite3, sys, tempfile
from contextlib import closing
from pathlib import Path

src, dst = map(Path, sys.argv[1:])
tmp = None
try:
    with tempfile.NamedTemporaryFile(dir=dst.parent, prefix="acp-", suffix=".tmp", delete=False) as f:
        tmp = Path(f.name)
    uri = src.absolute().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=30)) as con, \
            closing(sqlite3.connect(tmp)) as snapshot:
        if con.execute("pragma page_count").fetchone()[0] == 0:
            raise ValueError("empty_source")
        con.backup(snapshot)
        if snapshot.execute("pragma quick_check").fetchall() != [("ok",)]:
            raise ValueError("invalid_snapshot")
    os.replace(tmp, dst)
    tmp = None
    out = {"ok": True, "bytes": dst.stat().st_size}
except Exception as exc:
    out = {"ok": False, "error": type(exc).__name__}
finally:
    if tmp is not None:
        tmp.unlink(missing_ok=True)
print(json.dumps(out))
'@
    Set-Content -LiteralPath $backupScript -Value $backupSource -Encoding UTF8

    try {
        $backupOut = Invoke-ArchiveTool 'python.exe' @('-I', '-X', 'utf8', $backupScript, $sqlitePath, (Join-Path $TargetRoot 'acp.sqlite'))
        $backupJson = ($backupOut | Out-String).Trim() | ConvertFrom-Json
    }
    catch {
        $backupJson = [pscustomobject]@{ ok = $false; error = 'backup_failed' }
    }
    $result.sqlite_backup = if ($backupJson.ok) { 'ok' } else { 'failed' }
    if (-not $backupJson.ok) {
        $result.sqlite_backup_error = $backupJson.error
        Write-ResultAndExit -Code 2
    }
    # The committed WAL pages are in the backup, not necessarily in the source file.
    $sqliteBytes = [int64]$backupJson.bytes
}
elseif (-not $Execute) {
    $result.sqlite_backup = 'skipped(dry-run)'
}

# ---------- 5. robocopy：Dry-Run 用 /L 精确测算，-Execute 真实增量 ----------
$rcLog = Join-Path $LogDir ("robocopy-$mode-$stamp.log")
$result.log_file = $rcLog
if (Test-Path -LiteralPath $rcLog) { Remove-Item -LiteralPath $rcLog -Force }

$rcArgs = @(
    $SourceRoot
    $TargetRoot
    '/E'
    '/BYTES'
    '/NP'
    '/NDL'
    '/NFL'
    '/XJ'
    '/XD', 'releases', 'toolchains'
    '/XF', '*.part', '*.wal', '*.shm', 'acp.sqlite', 'acp.sqlite-shm', 'acp.sqlite-wal', 'acp.sqlite-journal'
    '/R:1'
    '/W:1'
    '/LOG+:' + $rcLog
)
if (-not $Execute) { $rcArgs += '/L' }

try {
    $rcExit = Invoke-ArchiveTool 'robocopy.exe' $rcArgs
}
catch {
    $result.error = 'robocopy_launch_failed'
    Write-ResultAndExit -Code 3
}

# robocopy 退出码：0-7 为成功语义（1=有文件被复制），>=8 才是致命错误
$rcFatal = ($rcExit -lt 0) -or ($rcExit -ge 8)

$rcText = ''
if (Test-Path -LiteralPath $rcLog) {
    $rcText = Get-Content -LiteralPath $rcLog -Raw -Encoding Default
}

function Get-RcRow {
    param([string]$Text, [string]$Label)
    $pattern = '(?m)^\s*(?:' + $Label + ')\s*[:：]\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)'
    $m = [regex]::Match($Text, $pattern)
    if (-not $m.Success) { return $null }
    return @{
        total    = [int64]$m.Groups[1].Value
        copied   = [int64]$m.Groups[2].Value
        skipped  = [int64]$m.Groups[3].Value
        mismatch = [int64]$m.Groups[4].Value
        failed   = [int64]$m.Groups[5].Value
        extras   = [int64]$m.Groups[6].Value
    }
}

$filesRow = Get-RcRow -Text $rcText -Label 'Files|文件'
$bytesRow = Get-RcRow -Text $rcText -Label 'Bytes|字节'

if ($null -eq $filesRow -or $null -eq $bytesRow) {
    $result.error = 'robocopy_summary_unparsable'
}

$rcFilesCopy = 0L
$rcBytesCopy = 0L
if ($null -ne $filesRow) { $rcFilesCopy = $filesRow.copied }
if ($null -ne $bytesRow) { $rcBytesCopy = $bytesRow.copied }

$sqliteIncluded = if ($sqliteExists) { 1 } else { 0 }
$result.files_to_copy = [int]($rcFilesCopy + $sqliteIncluded)
$result.bytes_to_copy = [int64]($rcBytesCopy + $sqliteBytes)
$result.gb_to_copy = [math]::Round($result.bytes_to_copy / 1GB, 3)
$result.robocopy = [ordered]@{
    exit_code         = $rcExit
    fatal             = $rcFatal
    files_total       = if ($filesRow) { [int]$filesRow.total } else { $null }
    files_copied      = [int]$rcFilesCopy
    files_skipped     = if ($filesRow) { [int]$filesRow.skipped } else { $null }
    files_failed      = if ($filesRow) { [int]$filesRow.failed } else { $null }
    bytes_total       = if ($bytesRow) { [int64]$bytesRow.total } else { $null }
    bytes_copied      = [int64]$rcBytesCopy
    sqlite_included   = $sqliteIncluded
}

# ---------- 6. 结论 + 账本（仅 -Execute 成功） ----------
$result.ok = (-not $rcFatal) -and ($null -ne $filesRow) -and ($null -ne $bytesRow)
if ($Execute) {
    $result.ok = $result.ok -and ($result.sqlite_backup -ne 'failed')
}

if ($Execute -and $result.ok) {
    try {
        $ledgerDir = Split-Path -Parent $LedgerPath
        if ($ledgerDir -and -not (Test-Path -LiteralPath $ledgerDir)) {
            New-Item -ItemType Directory -Path $ledgerDir -Force | Out-Null
        }
        $entry = [ordered]@{
            ts                 = (Get-Date).ToString('o')
            kind               = 'nas-archive'
            mode               = $mode
            source_root        = $SourceRoot
            target_root        = $TargetRoot
            files_copied       = $result.files_to_copy
            bytes_copied       = $result.bytes_to_copy
            gb_copied          = $result.gb_to_copy
            sqlite_backup      = $result.sqlite_backup
            robocopy_exit_code = $rcExit
            cost_cny           = 0
            ok                 = $true
        }
        Add-Content -LiteralPath $LedgerPath -Value ($entry | ConvertTo-Json -Compress) -Encoding UTF8
        $result.ledger_written = $true
    }
    catch {
        $result.ledger_written = $false
        $result.ok = $false
        $result.ledger_error = $_.Exception.Message
    }
}

if ($rcFatal) { Write-ResultAndExit -Code 3 }
if (-not $result.ok) { Write-ResultAndExit -Code 2 }
Write-ResultAndExit -Code 0
