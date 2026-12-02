param([string]$ConfigPath)
$arguments = @{Action='open-page'}
if ($ConfigPath) { $arguments.ConfigPath=$ConfigPath }
& (Join-Path $PSScriptRoot 'manage.ps1') @arguments
exit $LASTEXITCODE
