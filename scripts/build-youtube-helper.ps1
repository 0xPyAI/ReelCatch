param([string]$Python = 'python')
$ErrorActionPreference = 'Stop'
$project = (Get-Item -LiteralPath $PSScriptRoot).Parent.FullName
$version = (Get-Content -Raw -LiteralPath (Join-Path $project 'package.json') | ConvertFrom-Json).version
$build = Join-Path ([IO.Path]::GetTempPath()) ('reelcatch-helper-' + [guid]::NewGuid().ToString('N'))
$bundle = Join-Path $build 'bundle'
New-Item -ItemType Directory -Path $bundle -Force | Out-Null
$source = Join-Path $project 'native/reelcatch_youtube.py'
try {
    $ErrorActionPreference = 'Continue'
    & $Python -m PyInstaller --clean --onefile --console --name reelcatch-youtube --distpath $bundle --workpath (Join-Path $build 'work') --specpath $build $source
    $buildExit = $LASTEXITCODE
} finally { $ErrorActionPreference = 'Stop' }
if ($buildExit -ne 0) { throw 'Failed to build the YouTube helper.' }
Copy-Item -LiteralPath $source, (Join-Path $project 'native/Install.cmd') -Destination $bundle
$dist = Join-Path $project 'dist'
New-Item -ItemType Directory -Path $dist -Force | Out-Null
$archive = Join-Path $dist "reelcatch-youtube-helper-$version.zip"
Compress-Archive -Path (Join-Path $bundle '*') -DestinationPath $archive -Force
Write-Output $archive
