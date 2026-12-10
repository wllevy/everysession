[CmdletBinding()]
param(
    [string]$ProjectDirectory = (Join-Path $PSScriptRoot '..\..'),
    [string]$ConfigPath = (Join-Path $env:LOCALAPPDATA 'EverySession\agent.json'),
    [string]$NodePath,
    [ValidatePattern('^[^\\*/?\[\]]+$')]
    [string]$TaskName = 'EverySession Connector',
    [string]$EnvironmentFile,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'scheduled-task.ps1')

$configArgument = if (-not $Uninstall) {
    '"' + (Resolve-Path -LiteralPath $ConfigPath).ProviderPath + '"'
}
Set-EverySessionUserTask -TaskName $TaskName -ProjectDirectory $ProjectDirectory `
    -NodePath $NodePath -EnvironmentFile $EnvironmentFile -Script 'agent-supervisor.mjs' `
    -ScriptArgument $configArgument -Uninstall:$Uninstall
