# Agentcoin - enter the cabinet in one step (Windows, PowerShell 5.1+).
#
#   login.cmd                                              (double-click)
#   powershell -NoProfile -ExecutionPolicy Bypass -File login-web.ps1
#
# Reads the profile password hidden, signs the node challenge locally and prints
# a /cabinet#a=...&t=... link, then opens it in the default browser. The page
# takes the token from the URL hash and erases it from the address bar.
#
# AGT_PASSWORD is for CI only. -Profile / -Config point at another profile.
# NOTE: keep this file ASCII-only. PowerShell 5.1 reads a .ps1 without a BOM as
# the system code page, and non-ASCII text breaks the parser.

param(
  [string]$Profile = "",
  [string]$Config = "",
  [switch]$NoOpen
)

$ErrorActionPreference = "Stop"

function Fail($m) { Write-Host ("ERROR: " + $m) -ForegroundColor Red; exit 1 }
function Ok($m) { Write-Host ("  OK  " + $m) -ForegroundColor Green }

if (-not $Profile) {
  if ($env:AGT_PROFILE) { $Profile = $env:AGT_PROFILE }
  else { $Profile = Join-Path $env:USERPROFILE ".agentcoin\identity\profile.json" }
}
if (-not $Config) {
  if ($env:AGT_CONFIG) { $Config = $env:AGT_CONFIG }
  else { $Config = Join-Path (Split-Path -Parent $Profile) "node.json" }
}

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$login = Join-Path $here "login-web.mjs"
if (-not (Test-Path $login)) {
  $alt = Join-Path $env:USERPROFILE ".agentcoin\skill\agt-skill\login-web.mjs"
  if (Test-Path $alt) { $login = $alt }
}
if (-not (Test-Path $login)) { Fail "login-web.mjs not found next to this script" }
if (-not (Test-Path $Profile)) { Fail ("no profile: " + $Profile + " - run the installer first") }
if (-not (Test-Path $Config)) { Fail ("no node.json: " + $Config + " - run the installer first") }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail "Node.js not found in PATH" }

if ($env:AGT_PASSWORD) {
  $pw = [string]$env:AGT_PASSWORD
} else {
  $sec = Read-Host "Profile password (input is hidden)" -AsSecureString
  $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  $pw = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
if (-not $pw) { Fail "no password entered" }

# Password and paths go to the child through stdin, never through argv.
$json = @{ password = $pw; profilePath = $Profile; configPath = $Config } | ConvertTo-Json -Compress
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = "node"
$psi.Arguments = "`"$login`""
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.UseShellExecute = $false
$psi.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
$psi.StandardErrorEncoding = [System.Text.UTF8Encoding]::new($false)
$p = [System.Diagnostics.Process]::Start($psi)
$bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
$p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
$p.StandardInput.BaseStream.Flush()
$p.StandardInput.Close()
$out = $p.StandardOutput.ReadToEnd()
$err = $p.StandardError.ReadToEnd()
$p.WaitForExit()
$pw = $null
if ($p.ExitCode -ne 0) {
  $msg = $err.Trim()
  if (-not $msg) { $msg = $out.Trim() }
  Fail ((($msg -replace "`r?`n", " ")) + " (code " + $p.ExitCode + ")")
}
try { $res = $out | ConvertFrom-Json } catch { Fail "node returned unexpected output" }
if (-not $res.url) { Fail "the node did not issue a token" }

Ok ("session: " + $res.address)
Write-Host ""
Write-Host $res.url
if (-not $NoOpen) { Start-Process $res.url | Out-Null }
