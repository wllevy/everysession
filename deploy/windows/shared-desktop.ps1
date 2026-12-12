param([string]$TestProfile)
$ErrorActionPreference = 'Stop'
try {
    $pkg = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1
    if (-not $pkg) { throw 'Codex is not installed' }
    $exe = Join-Path $pkg.InstallLocation 'app\ChatGPT.exe'
    if (-not $TestProfile) {
        $running = Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" |
            Where-Object { $_.ExecutablePath -eq $exe -and $_.CommandLine -notmatch '--type=' } |
            Select-Object -First 1
        if ($running) {
            $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($running.ParentProcessId)"
            if ($owner.CommandLine -like '*shared-desktop.mjs*') {
                (New-Object -ComObject WScript.Shell).AppActivate([int]$running.ProcessId) | Out-Null
                return
            }
            throw '请先从系统托盘完全退出当前的 Codex，再打开共享版。正在运行的会话不能直接切换服务。'
        }
    }
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $script = Join-Path $PSScriptRoot 'shared-desktop.mjs'
    $base = Join-Path $env:LOCALAPPDATA 'EverySession'
    $launch = '--headless "' + $node + '" "' + $script + '" "' + $exe + '" "' + $base + '"'
    if ($TestProfile) { $launch += ' "' + $TestProfile + '"' }
    Invoke-CommandInDesktopPackage -PackageFamilyName $pkg.PackageFamilyName -AppId App -Command (Join-Path $env:SystemRoot 'System32\conhost.exe') -Args $launch -PreventBreakaway
} catch {
    if ($TestProfile) { throw }
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'EverySession') | Out-Null
    exit 1
}
