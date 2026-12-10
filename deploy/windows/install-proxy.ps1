[CmdletBinding()]
param(
    [string]$ProjectDirectory = (Join-Path $PSScriptRoot '..\..'),
    [string]$NodePath,
    [ValidatePattern('^[^\\*/?\[\]]+$')]
    [string]$TaskName = 'EverySession Proxy',
    [string]$EnvironmentFile,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'scheduled-task.ps1')

Set-EverySessionUserTask -TaskName $TaskName -ProjectDirectory $ProjectDirectory `
    -NodePath $NodePath -EnvironmentFile $EnvironmentFile -Script 'deploy\session-proxy\controller.mjs' `
    -ScriptArgument 'serve' -Uninstall:$Uninstall
