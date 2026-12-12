param(
  [Parameter(Mandatory = $true)]
  [string]$Installer
)

$ErrorActionPreference = "Stop"
$installerPath = [System.IO.Path]::GetFullPath($Installer)
if (-not (Test-Path -LiteralPath $installerPath -PathType Leaf)) {
  throw "Installer not found: $installerPath"
}

$sevenZip = @(
  "$env:ProgramFiles\7-Zip\7z.exe",
  "${env:ProgramFiles(x86)}\7-Zip\7z.exe"
) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $sevenZip) {
  $command = Get-Command 7z.exe -ErrorAction SilentlyContinue
  $sevenZip = $command?.Source
}
if (-not $sevenZip) {
  throw "7-Zip was not found on this runner."
}

$extractRoot = Join-Path $env:RUNNER_TEMP "xbuild-installer-check"
if (Test-Path -LiteralPath $extractRoot) {
  Remove-Item -LiteralPath $extractRoot -Recurse -Force
}
New-Item -ItemType Directory -Path $extractRoot -Force | Out-Null

& $sevenZip x $installerPath "-o$extractRoot" -y | Out-Host
if ($LASTEXITCODE -ne 0) {
  throw "7-Zip failed to extract the installer."
}

# NSIS commonly stores the Tauri payload in a nested 7z archive.
$seen = New-Object 'System.Collections.Generic.HashSet[string]'
for ($round = 0; $round -lt 8; $round++) {
  $archives = Get-ChildItem -LiteralPath $extractRoot -Recurse -File |
    Where-Object { $_.Extension -in @(".7z", ".zip") -and $seen.Add($_.FullName) }
  if (-not $archives) {
    break
  }
  foreach ($archive in $archives) {
    $destination = Join-Path $archive.DirectoryName ("unpacked-" + $archive.BaseName)
    New-Item -ItemType Directory -Path $destination -Force | Out-Null
    & $sevenZip x $archive.FullName "-o$destination" -y | Out-Host
    if ($LASTEXITCODE -ne 0) {
      throw "7-Zip failed to extract nested archive $($archive.FullName)."
    }
  }
}

$checks = [ordered]@{
  "XBuild.exe" = @(Get-ChildItem -LiteralPath $extractRoot -Recurse -File -Filter "XBuild.exe")
  "host/src/main.mjs" = @(Get-ChildItem -LiteralPath $extractRoot -Recurse -File -Filter "main.mjs" | Where-Object { $_.FullName -match "\\host\\src\\main\.mjs$" })
  "pi-core/src/server.mjs" = @(Get-ChildItem -LiteralPath $extractRoot -Recurse -File -Filter "server.mjs" | Where-Object { $_.FullName -match "\\pi-core\\src\\server\.mjs$" })
  "host/node_modules" = @(Get-ChildItem -LiteralPath $extractRoot -Recurse -Directory -Filter "node_modules" | Where-Object { $_.FullName -match "\\host\\node_modules$" })
  "pi-core/node_modules" = @(Get-ChildItem -LiteralPath $extractRoot -Recurse -Directory -Filter "node_modules" | Where-Object { $_.FullName -match "\\pi-core\\node_modules$" })
}

$missing = @($checks.GetEnumerator() | Where-Object { $_.Value.Count -eq 0 } | ForEach-Object { $_.Key })
if ($missing.Count -gt 0) {
  Get-ChildItem -LiteralPath $extractRoot -Recurse -File |
    Select-Object -First 200 FullName, Length |
    Format-Table -AutoSize |
    Out-String |
    Write-Host
  throw "Installer payload is missing: $($missing -join ', ')"
}

foreach ($entry in $checks.GetEnumerator()) {
  $match = $entry.Value[0]
  Write-Host ("verified {0}: {1}" -f $entry.Key, $match.FullName)
}
