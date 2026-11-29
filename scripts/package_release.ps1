param([switch]$Offline,[switch]$LocalNsisTools,[switch]$SkipChecks)
$ErrorActionPreference='Stop'
$env:CARGO_INCREMENTAL='0'
$projectRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
Set-Location -LiteralPath $projectRoot
function Run([string]$Program,[string[]]$Arguments) {
    & $Program @Arguments
    if($LASTEXITCODE -ne 0) { throw "$Program failed with exit code $LASTEXITCODE" }
}
Run 'node' @('scripts/check_release.cjs')
if(-not $SkipChecks) {
    Run 'npm' @('test')
    $testArgs=@('test','--locked','--lib','--manifest-path','src-tauri/Cargo.toml')
    if($Offline) { $testArgs+='--offline' }
    Run 'cargo' $testArgs
}
$buildArgs=@('run','tauri','--','build','--no-bundle','--','--locked')
if($Offline) { $buildArgs+='--offline' }
Run 'npm' $buildArgs
$version=(Get-Content -LiteralPath package.json -Raw | ConvertFrom-Json).version
$outputDirectory=Join-Path $projectRoot 'outputs'
New-Item -Path $outputDirectory -ItemType Directory -Force | Out-Null
Copy-Item -LiteralPath 'src-tauri/target/release/acg-tracker.exe' -Destination (Join-Path $outputDirectory "ACG-Tracker-$version-portable.exe")
$bundleArgs=@('run','tauri','--','bundle','--bundles','nsis')
if($LocalNsisTools) {
    $configPath=Join-Path $outputDirectory 'release-nsis-tools.json'
    [IO.File]::WriteAllText($configPath,'{"bundle":{"useLocalToolsDir":true}}',[Text.UTF8Encoding]::new($false))
    $bundleArgs+=@('--config',$configPath)
}
Run 'npm' $bundleArgs
$installerName="ACG Tracker_${version}_x64-setup.exe"
Copy-Item -LiteralPath (Join-Path 'src-tauri/target/release/bundle/nsis' $installerName) -Destination (Join-Path $outputDirectory $installerName)
Run 'node' @('scripts/check_release.cjs','--artifacts','--manifest')
