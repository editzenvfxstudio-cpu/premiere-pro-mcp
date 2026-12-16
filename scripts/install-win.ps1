$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScriptDir
$SourceExt = Join-Path $ProjectRoot "cep-extension"
$CepExtensionsDir = Join-Path $env:APPDATA "Adobe\CEP\extensions"
$TargetExt = Join-Path $CepExtensionsDir "com.antigravity.premiere.mcp"

if (-not (Test-Path $SourceExt)) {
    Write-Error "CEP extension directory not found at $SourceExt"
    exit 1
}

Write-Host "Enabling Adobe CEP PlayerDebugMode (CSXS.9 - CSXS.16) in HKCU..." -ForegroundColor Cyan
for ($ver = 9; $ver -le 16; $ver++) {
    $regPath = "HKCU:\Software\Adobe\CSXS.$ver"
    if (-not (Test-Path $regPath)) {
        New-Item -Path $regPath -Force | Out-Null
    }
    Set-ItemProperty -Path $regPath -Name "PlayerDebugMode" -Value "1" -Type String
}

if (-not (Test-Path $CepExtensionsDir)) {
    New-Item -ItemType Directory -Path $CepExtensionsDir -Force | Out-Null
}

if (Test-Path $TargetExt) {
    Write-Host "Removing existing extension at $TargetExt..." -ForegroundColor Yellow
    $item = Get-Item $TargetExt -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        cmd /c rmdir "`"$TargetExt`""
    } else {
        Remove-Item -Path $TargetExt -Recurse -Force
    }
}

# Use a directory junction (works without Administrator privileges on Windows), with copy fallback
$linked = $false
try {
    New-Item -ItemType Junction -Path $TargetExt -Target $SourceExt | Out-Null
    $linked = $true
    Write-Host "Linked (Junction): $TargetExt -> $SourceExt" -ForegroundColor Green
} catch {
    Write-Host "Junction failed ($($_.Exception.Message)); falling back to directory copy..." -ForegroundColor Yellow
    Copy-Item -Path $SourceExt -Destination $TargetExt -Recurse -Force
    Write-Host "Copied: $SourceExt -> $TargetExt" -ForegroundColor Green
}

Write-Host ""
Write-Host "Installation complete!" -ForegroundColor Green
Write-Host "Next steps:"
Write-Host "  1. Ensure Node.js 20+ dependencies are installed in `"$ProjectRoot\mcp-server`" (npm install)."
Write-Host "  2. Add the MCP server to %USERPROFILE%\.gemini\config\mcp_config.json (see README.md)."
Write-Host "  3. Restart Adobe Premiere Pro and open Window > Extensions > Antigravity Premiere Bridge."
