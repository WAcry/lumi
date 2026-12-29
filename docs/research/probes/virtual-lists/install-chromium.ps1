$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$version = '156.0.8078.80'
New-Item -ItemType Directory -Path .local -Force | Out-Null
$base = "https://storage.googleapis.com/chrome-for-testing-public/$version/win64"
Invoke-WebRequest "$base/chrome-headless-shell-win64.zip" -OutFile .local/chromium.zip
Expand-Archive .local/chromium.zip -DestinationPath .local -Force
& .local/chrome-headless-shell-win64/chrome-headless-shell.exe --version
