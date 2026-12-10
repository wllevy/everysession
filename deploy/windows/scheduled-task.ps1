function Set-EverySessionUserTask {
    param(
        [string]$TaskName,
        [string]$ProjectDirectory,
        [string]$NodePath,
        [string]$EnvironmentFile,
        [string]$Script,
        [string]$ScriptArgument,
        [switch]$Uninstall
    )

    $task = Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue
    if ($Uninstall) {
        if ($task) {
            if ($task.State -in 'Running', 'Queued') {
                Stop-ScheduledTask -TaskName $TaskName -TaskPath '\'
            }
            Unregister-ScheduledTask -TaskName $TaskName -TaskPath '\' -Confirm:$false
            Write-Output "Removed scheduled task '$TaskName'."
        }
        return
    }
    if (-not $NodePath) {
        $NodePath = (Get-Command node.exe -CommandType Application).Source
    }
    $node = (Resolve-Path -LiteralPath $NodePath).ProviderPath
    $project = (Resolve-Path -LiteralPath $ProjectDirectory).ProviderPath
    $scriptPath = (Resolve-Path -LiteralPath (Join-Path $project $Script)).ProviderPath
    $supervisor = Join-Path $project 'deploy\windows\task-supervisor.mjs'
    $arguments = '"' + $supervisor + '" "' + $scriptPath + '" ' + $ScriptArgument
    if ($EnvironmentFile) {
        $envPath = (Resolve-Path -LiteralPath $EnvironmentFile).ProviderPath
        $arguments = '--env-file="' + $envPath + '" ' + $arguments
    }
    $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $system32 = Join-Path $env:SystemRoot 'System32'
    $build = [int](Get-ItemPropertyValue -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -Name 'CurrentBuildNumber')
    if ($build -ge 17763) {
        $launcher = Join-Path $system32 'conhost.exe'
        $launchArguments = '--headless "' + $node + '" ' + $arguments
    } else {
        $launcher = Join-Path $system32 'WindowsPowerShell\v1.0\powershell.exe'
        $command = '$ErrorActionPreference = "Stop"; $child = Start-Process -FilePath ''' +
            $node.Replace("'", "''") + ''' -ArgumentList ''' + $arguments.Replace("'", "''") +
            ''' -WindowStyle Hidden -Wait -PassThru; exit $child.ExitCode'
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
        $launchArguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + $encoded
    }
    $action = New-ScheduledTaskAction -Execute $launcher -Argument $launchArguments -WorkingDirectory $project
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -Hidden -RestartCount 999 -RestartInterval ([TimeSpan]::FromMinutes(1))
    Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -Action $action -Trigger $trigger `
        -Principal $principal -Settings $settings -Force | Out-Null
    Write-Output "Configured scheduled task '$TaskName' to run at logon without a window."
}
