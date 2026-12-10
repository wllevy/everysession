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
    if ($task) {
        throw "Scheduled task '$TaskName' already exists. Choose another name or uninstall it first."
    }

    if (-not $NodePath) {
        $NodePath = (Get-Command node.exe -CommandType Application).Source
    }
    $node = (Resolve-Path -LiteralPath $NodePath).ProviderPath
    $project = (Resolve-Path -LiteralPath $ProjectDirectory).ProviderPath
    $scriptPath = (Resolve-Path -LiteralPath (Join-Path $project $Script)).ProviderPath
    $arguments = '"' + $scriptPath + '" ' + $ScriptArgument
    if ($EnvironmentFile) {
        $envPath = (Resolve-Path -LiteralPath $EnvironmentFile).ProviderPath
        $arguments = '--env-file="' + $envPath + '" ' + $arguments
    }
    $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $action = New-ScheduledTaskAction -Execute $node -Argument $arguments -WorkingDirectory $project
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -RestartCount 3 -RestartInterval ([TimeSpan]::FromMinutes(1))
    Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -Action $action -Trigger $trigger `
        -Principal $principal -Settings $settings | Out-Null
    Write-Output "Registered scheduled task '$TaskName' for the current user's interactive logon."
}
