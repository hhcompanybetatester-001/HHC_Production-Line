param([string]$ResumeDirectory)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

# A new per-run directory and password are created for this loopback-only fixture.
$pgBin = 'C:\AI\Hamhang\Human Resource Management\hr-final-component-pg\bin'
$localAppData = [Environment]::GetFolderPath('LocalApplicationData')
$taskDir = if ($ResumeDirectory) { [IO.Path]::GetFullPath($ResumeDirectory) } else {
  Join-Path $localAppData ('Hamhang-PL-Signed-Native-' + [Guid]::NewGuid().ToString('N'))
}
if ([IO.Path]::GetDirectoryName($taskDir) -ine $localAppData -or
    [IO.Path]::GetFileName($taskDir) -notmatch '^Hamhang-PL-Signed-Native-[0-9a-f]{32}$') { throw 'fixture_directory_invalid' }
$dataDir = Join-Path $taskDir 'data'
$passwordFile = Join-Path $taskDir 'postgres-password.tmp'
$sealedFile = Join-Path $taskDir 'postgres-credentials.dpapi'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User

function Invoke-FixtureProcess([string]$Program, [string[]]$Arguments, [string]$LogPath) {
  $info = [Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $Program
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  foreach ($argument in $Arguments) { $info.ArgumentList.Add($argument) }
  $process = [Diagnostics.Process]::Start($info)
  if (!$process) { throw 'fixture_process_start_failed' }
  try {
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    if (!$process.WaitForExit(60000)) { throw 'fixture_process_timeout' }
    $output = $stdout.GetAwaiter().GetResult() + $stderr.GetAwaiter().GetResult()
    if ($LogPath) {
      $stream = [IO.File]::Open($LogPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
      try {
        $writer = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($false))
        try { $writer.Write($output) } finally { $writer.Dispose() }
      } finally { $stream.Dispose() }
    }
    return $process.ExitCode
  } finally { $process.Dispose() }
}

if ($ResumeDirectory) {
  $acl = Get-Acl -LiteralPath $taskDir
  $owner = ([Security.Principal.NTAccount]$acl.Owner).Translate([Security.Principal.SecurityIdentifier])
  $other = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object {
    $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -ne $sid.Value
  })
  if ($owner.Value -ne $sid.Value -or $other.Count -ne 0 -or !(Test-Path -LiteralPath (Join-Path $dataDir 'global\pg_control'))) { throw 'fixture_resume_invalid' }
  $statusExit = Invoke-FixtureProcess (Join-Path $pgBin 'pg_ctl.exe') @('-D', $dataDir, 'status') $null
  if ($statusExit -eq 0) { throw 'fixture_already_running' }
  if ($statusExit -ne 3) { throw 'fixture_status_unavailable' }
  $payload = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($sealedFile), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  try { $dbName = ([Text.Encoding]::UTF8.GetString($payload) | ConvertFrom-Json).database }
  finally { [Array]::Clear($payload, 0, $payload.Length) }
  if ($dbName -notmatch '^pl_signed_fixture_[0-9a-f]{16}$') { throw 'fixture_database_invalid' }
} else {
  [IO.Directory]::CreateDirectory($taskDir) | Out-Null
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($sid)
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
  Set-Acl -LiteralPath $taskDir -AclObject $acl
  $bytes = [byte[]]::new(32)
  [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  $password = [Convert]::ToBase64String($bytes).Replace('+','-').Replace('/','_').TrimEnd('=')
  [Array]::Clear($bytes, 0, $bytes.Length)
  $dbName = 'pl_signed_fixture_' + [Guid]::NewGuid().ToString('N').Substring(0,16)
  $payload = [Text.Encoding]::UTF8.GetBytes((@{ username='postgres'; password=$password; database=$dbName } | ConvertTo-Json -Compress))
  try {
    $sealed = [Security.Cryptography.ProtectedData]::Protect($payload, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    [IO.File]::WriteAllBytes($sealedFile, $sealed)
  } finally { [Array]::Clear($payload, 0, $payload.Length) }
}

$evidenceDir = Join-Path $taskDir ('run-evidence-' + [Guid]::NewGuid().ToString('N'))
if (Test-Path -LiteralPath $evidenceDir) { throw 'fixture_evidence_exists' }
[IO.Directory]::CreateDirectory($evidenceDir) | Out-Null
$logFile = Join-Path $evidenceDir 'postgres.log'
$receiptFile = Join-Path $evidenceDir 'local-fixture.json'

do {
  $lease = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  $lease.Start()
  $port = ([Net.IPEndPoint]$lease.LocalEndpoint).Port
  $lease.Stop()
} while (($port -ge 57400 -and $port -le 57499) -or ($port -ge 57800 -and $port -le 57899) -or
         ($port -ge 58000 -and $port -le 58199) -or ($port -ge 60854 -and $port -le 60856))

if (!$ResumeDirectory) {
  try {
    [IO.File]::WriteAllText($passwordFile, $password, [Text.UTF8Encoding]::new($false))
    $initExit = Invoke-FixtureProcess (Join-Path $pgBin 'initdb.exe') @('-D', $dataDir, '-U', 'postgres', '-A', 'scram-sha-256', "--pwfile=$passwordFile", '--encoding=UTF8', '--locale=C') (Join-Path $evidenceDir 'initdb.log')
    if ($initExit -ne 0) { throw 'fixture_initdb_failed' }
  } finally {
    $password = $null
    if (Test-Path -LiteralPath $passwordFile) { Remove-Item -LiteralPath $passwordFile }
  }
}

$options = "-p $port -h 127.0.0.1 -c shared_buffers=24MB -c work_mem=1MB -c maintenance_work_mem=16MB -c max_connections=16 -c max_worker_processes=0 -c max_wal_senders=0 -c log_statement=none -c log_min_error_statement=panic"
$arguments = '-D "{0}" -l "{1}" -o "{2}" -w start' -f $dataDir, $logFile, $options
$start = Start-Process -FilePath (Join-Path $pgBin 'pg_ctl.exe') -ArgumentList $arguments -WindowStyle Hidden -PassThru `
  -RedirectStandardOutput (Join-Path $evidenceDir 'pg-start.log') -RedirectStandardError (Join-Path $evidenceDir 'pg-start-error.log')
if (!$start.WaitForExit(60000)) { throw 'fixture_pg_start_timeout' }
if ($start.ExitCode -ne 0) { throw 'fixture_pg_start_failed' }
$lines = [IO.File]::ReadAllLines((Join-Path $dataDir 'postmaster.pid'))
if ($lines.Length -lt 6 -or $lines[3] -ne [string]$port -or $lines[5] -ne '127.0.0.1') { throw 'fixture_pid_mismatch' }
$pidValue = [int]$lines[0]
$pattern = '^\s*TCP\s+127[.]0[.]0[.]1:' + $port + '\s+\S+\s+LISTENING\s+' + $pidValue + '\s*$'
$owner = @(& netstat.exe -ano -p tcp | Where-Object { $_ -match $pattern })
if ($owner.Count -ne 1) { throw 'fixture_listener_mismatch' }
$receipt = @{ scope='synthetic-local-only'; host='127.0.0.1'; port=$port; database=$dbName;
  dataDir=$dataDir; processId=$pidValue; credentials='current-user-dpapi'; startedUtc=[DateTime]::UtcNow.ToString('o') }
[IO.File]::WriteAllText($receiptFile, ($receipt | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
$receipt | ConvertTo-Json -Compress
while ($true) {
  $command = [Console]::ReadLine()
  if ($null -eq $command -or $command -eq 'stop') { break }
}
$remaining = [IO.File]::ReadAllLines((Join-Path $dataDir 'postmaster.pid'))
if ([int]$remaining[0] -ne $pidValue -or $remaining[3] -ne [string]$port) { throw 'fixture_stop_identity_mismatch' }
$stopExit = Invoke-FixtureProcess (Join-Path $pgBin 'pg_ctl.exe') @('-D', $dataDir, '-m', 'fast', '-w', 'stop') (Join-Path $evidenceDir 'pg-stop.log')
if ($stopExit -ne 0) { throw 'fixture_stop_failed' }
Write-Output '{"stopped":true}'
