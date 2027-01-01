$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression

function Get-PluginVersion($Manifest) {
    if ($Manifest.name -cne 'Hitomi 批量下载器' -or $Manifest.manifest_version -ne 3 -or
        $Manifest.background.service_worker -cne 'sw.js') {
        throw '扩展标识不匹配，已停止。'
    }
    if ($Manifest.version -isnot [string] -or $Manifest.version -notmatch '^(0|[1-9][0-9]{0,4})(\.(0|[1-9][0-9]{0,4})){0,3}\z') {
        throw '版本号格式无效。'
    }
    $parts = [int[]]($Manifest.version.Split('.')) + @(0, 0, 0)
    if (($parts | Measure-Object -Maximum).Maximum -gt 65535 -or ($parts | Measure-Object -Sum).Sum -eq 0) {
        throw '版本号超出范围。'
    }
    return [version]::new($parts[0], $parts[1], $parts[2], $parts[3])
}

function Install-PluginUpdate($Root, $Archive) {
    $prefix = 'Hitomi-batch-downloader-main/'
    $local = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $Root 'manifest.json') | ConvertFrom-Json
    $current = Get-PluginVersion $local
    $entry = $Archive.GetEntry($prefix + 'manifest.json')
    if (!$entry -or $entry.Length -gt 65536) { throw '更新包缺少有效的 manifest.json。' }
    $reader = [IO.StreamReader]::new($entry.Open())
    try { $remote = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
    $latest = Get-PluginVersion $remote
    Write-Host "本地 v$($local.version)    GitHub main v$($remote.version)"
    if ($latest -le $current) {
        Write-Host '没有更高版本，原文件未改动。'
        return
    }

    # 只允许覆盖已知的扩展文件，不解压仓库里的脚本、测试或任意路径。
    $files = @('content.js', 'sw.js', 'manager.html', 'manager.css', 'manager.js',
        'lib/engine.js', 'lib/hitomi.js', 'lib/saver.js', 'lib/zip.js', 'lib/update.js',
        'icons/icon16.png', 'icons/icon48.png', 'icons/icon128.png', 'manifest.json')
    foreach ($name in @('.', 'lib', 'icons') + $files) {
        $item = Get-Item -LiteralPath (Join-Path $Root $name) -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "目录或文件为链接，已停止。$name" }
    }
    foreach ($name in $files) {
        $entry = $Archive.GetEntry($prefix + $name)
        if (!$entry -or $entry.Length -le 0 -or $entry.Length -gt 4MB) { throw "更新包文件异常，已停止。$name" }
    }
    foreach ($entry in $Archive.Entries) {
        if ($entry.FullName.StartsWith($prefix) -and $entry.FullName -match '\.(js|mjs|html|css|json|png|wasm)$') {
            $name = $entry.FullName.Substring($prefix.Length)
            if ($name -notmatch '^tests/' -and $name -cnotin $files) {
                throw "新版文件结构已变化，请手动更新。$name"
            }
        }
    }

    Write-Host "安装位置 $Root"
    Write-Host '来源 https://github.com/J1nRay/Hitomi-batch-downloader/tree/main'
    if (Test-Path -LiteralPath (Join-Path $Root '.git')) {
        Write-Warning '这是 Git 工作区。覆盖会替换本地修改，不会更新 Git 提交记录。'
    }
    if ((Read-Host '请先结束下载并关闭面板。确认备份后覆盖扩展文件？输入 Y 继续') -ne 'Y') {
        Write-Host '已取消，原文件未改动。'
        return
    }

    $backup = "$Root.backup-$($local.version)-$(Get-Date -Format yyyyMMdd-HHmmss-fff)"
    New-Item -ItemType Directory -Path $backup | Out-Null
    Write-Host "备份位置 $backup"
    foreach ($dir in @('lib', 'icons')) {
        New-Item -ItemType Directory -Path (Join-Path $backup $dir) | Out-Null
    }
    foreach ($name in $files) {
        Copy-Item -LiteralPath (Join-Path $Root $name) -Destination (Join-Path $backup $name)
    }

    $changed = @()
    $temp = Join-Path $backup 'pending.tmp'
    try {
        foreach ($name in $files) {
            $entry = $Archive.GetEntry($prefix + $name)
            $stream = $entry.Open()
            try {
                $output = [IO.File]::Create($temp)
                try { $stream.CopyTo($output) } finally { $output.Dispose() }
            } finally { $stream.Dispose() }
            if ((Get-Item -LiteralPath $temp).Length -ne $entry.Length) { throw "文件不完整。$name" }
            # Windows PowerShell 会把普通 $null 转为空路径，需传入真正的空字符串引用。
            [IO.File]::Replace($temp, (Join-Path $Root $name), [System.Management.Automation.Language.NullString]::Value)
            $changed += $name
        }
    } catch {
        $reason = $_.Exception.Message
        $failed = @()
        foreach ($name in $changed) {
            try { Copy-Item -LiteralPath (Join-Path $backup $name) -Destination (Join-Path $Root $name) -Force }
            catch { $failed += $name }
        }
        if ($failed.Count) { throw "更新失败，请从 $backup 手动恢复 $($failed -join ', ')。$reason" }
        throw "更新失败，已恢复本次替换的文件。$reason"
    } finally {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
    }
    Write-Host "已更新至 v$($remote.version)。请在 chrome://extensions/ 重新加载扩展，再刷新站点页面。"
}

if ($MyInvocation.InvocationName -ne '.') {
    Write-Host '正在检查 GitHub 上的扩展版本…'
    $url = 'https://codeload.github.com/J1nRay/Hitomi-batch-downloader/zip/refs/heads/main'
    $response = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 45 -MaximumRedirection 0
    $archive = [IO.Compression.ZipArchive]::new($response.RawContentStream)
    try { Install-PluginUpdate $PSScriptRoot $archive } finally { $archive.Dispose() }
}
