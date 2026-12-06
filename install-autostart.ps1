<#
.SYNOPSIS
  Register a per-user Windows scheduled task that starts discord-agent-remote at logon and after resume from sleep.

.DESCRIPTION
  - Runs as the current user, interactive token, limited rights. No credentials are stored in the task;
    the bot reads its token from the .env file in its state directory.
  - The bot starts in -WorkDir, which becomes the folder Claude Code works in. It must NOT contain or be
    inside the bot's state directory (the bot refuses to start otherwise).
  - By default the console is hidden with `conhost.exe --headless`. Use -Visible to run node directly.
  - Logs: <state dir>\logs\bot.log

.PARAMETER WorkDir
  Folder Claude Code should work in (the cwd of the bot).
.PARAMETER Visible
  Do not hide the console window.
.PARAMETER Uninstall
  Remove the scheduled task and exit.
.PARAMETER Start
  Start the task right after registering it.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\install-autostart.ps1 -WorkDir D:\projects -Start
#>
[CmdletBinding()]
param(
    [string]$WorkDir,
    [switch]$Visible,
    [switch]$Uninstall,
    [switch]$Start
)

$ErrorActionPreference = 'Stop'
$taskName = 'DiscordAgentRemote'

if ($Uninstall) {
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        Write-Output "Removed scheduled task $taskName."
    } else {
        Write-Output "No scheduled task named $taskName."
    }
    return
}

if (-not $WorkDir) { throw 'Pass -WorkDir <folder Claude Code should work in>.' }
if (-not (Test-Path -LiteralPath $WorkDir -PathType Container)) { throw "WorkDir does not exist: $WorkDir" }
$WorkDir = (Resolve-Path -LiteralPath $WorkDir).Path

$node = (Get-Command node -CommandType Application -ErrorAction Stop).Source
$bot = Join-Path $PSScriptRoot 'bot.mjs'
if (-not (Test-Path -LiteralPath $bot)) { throw "bot.mjs not found next to this script: $bot" }

if ($Visible) {
    $exe = $node
    $arguments = "`"$bot`""
} else {
    # conhost --headless runs the console program without a window (Windows 10 1809+ / Windows 11).
    $exe = Join-Path $env:SystemRoot 'System32\conhost.exe'
    $arguments = "--headless `"$node`" `"$bot`""
}

$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $exe -Argument $arguments -WorkingDirectory $WorkDir
$logon = New-ScheduledTaskTrigger -AtLogOn -User $currentUser

# Second trigger: resume from sleep (Power-Troubleshooter event 1). MultipleInstances IgnoreNew prevents a second copy.
$eventClass = Get-CimClass -Namespace 'ROOT\Microsoft\Windows\TaskScheduler' -ClassName 'MSFT_TaskEventTrigger'
$resume = New-CimInstance -CimClass $eventClass -ClientOnly
$resume.Enabled = $true
$resume.Subscription = '<QueryList><Query Id="0" Path="System"><Select Path="System">*[System[Provider[@Name=''Microsoft-Windows-Power-Troubleshooter''] and EventID=1]]</Select></Query></QueryList>'

$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($logon, $resume) `
    -Settings $settings -Principal $principal -Force `
    -Description 'Starts discord-agent-remote at logon and after resume. No credentials are stored in this task.' | Out-Null
Write-Output "Registered $taskName (logon + resume; current user; work dir: $WorkDir)."

if ($Start) {
    Start-ScheduledTask -TaskName $taskName
    Write-Output 'Started.'
}
