# Windows x64. Extract an administrative image, never install the desktop client.
param([string]$Msi)
$ErrorActionPreference = 'Stop'
$destination = Join-Path $PSScriptRoot '../build/freefall'
if (Test-Path -LiteralPath $destination) {
    throw 'build/freefall already exists. Use a clean checkout to restage the runtime.'
}
$temp = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
try {
    $asset = Join-Path $temp.FullName 'Freefall-windows-x64.msi'
    if ($Msi) {
        Copy-Item -LiteralPath $Msi -Destination $asset
    } else {
        Invoke-WebRequest 'https://github.com/walidboulanouar/freefall/releases/download/v0.3.0/Freefall-windows-x64.msi' -OutFile $asset
    }
    if ((Get-FileHash -LiteralPath $asset -Algorithm SHA256).Hash -ne '3d8e58fe9de50db96f83176f8855cac56ed002b3a0c885660820832f03c96da9') {
        throw 'Unexpected Freefall MSI digest'
    }
    $image = Join-Path $temp.FullName 'image'
    $extract = Start-Process -FilePath "$env:SystemRoot\System32\msiexec.exe" -WindowStyle Hidden -Wait -PassThru -ArgumentList @(
        '/a', ('"' + $asset + '"'), '/qn', '/norestart', ('TARGETDIR="' + $image + '"')
    )
    if ($extract.ExitCode -ne 0) { throw "Freefall extraction failed ($($extract.ExitCode))" }

    $source = Join-Path $image 'PFiles64/Freefall'
    foreach ($file in 'brain/python/python.exe','brain/python/Lib/site-packages/freefall/brain/loop.py','brain/python/LICENSE.txt','LICENSE.txt') {
        if (!(Test-Path -LiteralPath (Join-Path $source $file) -PathType Leaf)) { throw "Missing Freefall file $file" }
    }
    New-Item -ItemType Directory -Path $destination | Out-Null
    Copy-Item -LiteralPath "$source/brain/python" -Destination $destination -Recurse
    Copy-Item -LiteralPath "$source/LICENSE.txt" -Destination $destination
} finally {
    if ($temp.Parent.FullName -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath())) {
        Remove-Item -LiteralPath $temp.FullName -Recurse -Force
    }
}
