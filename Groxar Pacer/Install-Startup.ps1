# Run .\Install-Startup.ps1 from PowerShell to open Pacer at Windows sign-in.
# Use -PacerDirectory to target an extracted Windows bundle instead.
# To remove: Unregister-ScheduledTask -TaskName 'Groxar Budget Pacer at sign-in'
[CmdletBinding(SupportsShouldProcess)]
param([string]$PacerDirectory = $PSScriptRoot)

$ErrorActionPreference = 'Stop'
$directory = (Resolve-Path -LiteralPath $PacerDirectory).ProviderPath
$launcher = Join-Path $directory 'Start Pacer.vbs'
foreach ($file in @($launcher, (Join-Path $directory 'pacer-server.js'))) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing $file" }
}
if (!(Test-Path -LiteralPath (Join-Path $directory 'node.exe') -PathType Leaf) -and
    !(Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue)) {
    throw 'Install Node.js or select the Windows bundle with -PacerDirectory.'
}

$name = 'Groxar Budget Pacer at sign-in'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\wscript.exe" `
    -Argument ('//B //NoLogo "' + $launcher + '"') -WorkingDirectory $directory
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew

if ($PSCmdlet.ShouldProcess($name, "Register or update sign-in task for $launcher")) {
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger `
        -Settings $settings -Principal $principal -Force `
        -Description 'Open Budget Pacer at sign-in. Exit after 90 seconds of inactivity.'
}
