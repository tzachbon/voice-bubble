$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
$env:PSModulePath="$PSHOME\Modules"
if ($env:VB_PIDS) {
  $ids=@(Get-Process -Id ([int[]]($env:VB_PIDS.Split(','))) -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -eq $env:VB_FILE -or ($_.Path -eq $env:VB_CLIENT -and $_.MainModule.FileVersionInfo.ProductName -eq ($env:VB_PRODUCT+' Client'))
  } | ForEach-Object { $_.Id })
  ConvertTo-Json -Compress -InputObject $ids
  exit
}
function Resolve-Package($app) {
  $family,$id=$app.AppID.Split('!')
  if ($family -notmatch '^[\w.-]+_[a-z0-9]+$' -or $id -notmatch '^[\w.-]+$') {return}
  $package=Get-AppxPackage -Name ($family.Split('_')[0]) | Where-Object {
    $_.PackageFamilyName -eq $family -and $_.SignatureKind -in 'Store','System' -and $_.Status -eq 'Ok'
  }
  if (!$package) {return}
  $entry=($package|Get-AppxPackageManifest).Package.Applications.Application|Where-Object Id -eq $id
  if (!$entry.Executable) {return}
  $file=[IO.Path]::GetFullPath((Join-Path $package.InstallLocation $entry.Executable))
  if (!$file.StartsWith($package.InstallLocation+'\',[StringComparison]::OrdinalIgnoreCase) -or $file -notlike '*.exe') {return}
  [pscustomobject]@{aumid=$app.AppID;path=$file;name=[IO.Path]::GetFileName($file);product=$app.Name;exact=$true}
}
if ($env:VB_AUMID) {
  $app=Get-StartApps | Where-Object AppID -eq $env:VB_AUMID
  if (!$app -or (Resolve-Package $app).path -ne $env:VB_FILE) {throw 'Target changed'}
  Start-Process -FilePath "$env:SystemRoot\explorer.exe" -ArgumentList ('shell:AppsFolder\'+$app.AppID)
  exit
}
# User shortcuts are discovery hints only. Launch the verified binary directly.
$userRoot=[Environment]::GetFolderPath('LocalApplicationData')+'\Programs\'
if ($env:VB_USERAPP) {
  $item=Get-Item -LiteralPath $env:VB_FILE
  if (!$item.FullName.StartsWith($userRoot,[StringComparison]::OrdinalIgnoreCase) -or
      $item.Extension -ne '.exe' -or $item.VersionInfo.ProductName -ne $env:VB_PRODUCT -or
      $item.BaseName -ne $env:VB_PRODUCT -or
      (Get-AuthenticodeSignature -LiteralPath $item.FullName).Status -ne 'Valid' -or
      (Get-FileHash -LiteralPath $item.FullName).Hash -ne $env:VB_DIGEST) {throw 'Target changed'}
  Start-Process -FilePath $item.FullName -WorkingDirectory $item.DirectoryName
  exit
}
# Machine-wide entries retain their original ownership and ACL checks.
if ($env:VB_LINK) {
  $item=Get-Item -LiteralPath $env:VB_LINK
  $root=[Environment]::GetFolderPath('CommonPrograms')+'\'
  if (!$item.FullName.StartsWith($root,[StringComparison]::OrdinalIgnoreCase) -or $item.Extension -ne '.lnk') { throw 'Invalid shortcut' }
  $acl=Get-Acl -LiteralPath $item.FullName
  $owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  $unsafe=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object {
    $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin 'S-1-5-18','S-1-5-32-544' -and
      ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]'WriteData,AppendData,ChangePermissions,TakeOwnership')
  }
  if ($unsafe) {throw 'Untrusted shortcut'}
  if ($owner -notin 'S-1-5-18','S-1-5-32-544' -or (Get-FileHash -LiteralPath $item.FullName).Hash -ne $env:VB_DIGEST) { throw 'Untrusted shortcut' }
  $shortcut=(New-Object -ComObject WScript.Shell).CreateShortcut($item.FullName)
  if ($shortcut.TargetPath -ne $env:VB_FILE -or (Get-AuthenticodeSignature -LiteralPath $env:VB_FILE).Status -ne 'Valid') { throw 'Target changed' }
  Start-Process -FilePath $item.FullName
  exit
}
$name=$env:VB_APP -replace '\s',''
$shell=New-Object -ComObject WScript.Shell
$items=@(Get-ChildItem -LiteralPath ([Environment]::GetFolderPath('CommonPrograms')) -Recurse -File -Filter '*.lnk' -ErrorAction SilentlyContinue | ForEach-Object {
  $label=$_.BaseName
  $exact=($label -replace '\s','') -eq $name
  if (!$exact -and ($name.Length -lt 4 -or ($label -split '\s+')[0] -ne $name)) { return }
  $link=$_.FullName
  $file=$shell.CreateShortcut($link).TargetPath
  if ($file -notmatch '^[a-z]:\\[^:]+\.exe$' -or ($file -notlike "$env:ProgramFiles\*" -and $file -notlike "$env:ProgramFilesX86\*")) { return }
  $item=Get-Item -LiteralPath $file -ErrorAction SilentlyContinue
  if (!$item -or !$item.VersionInfo.ProductName -or ($item.VersionInfo.ProductName -replace '\s','') -ne ($label -replace '\s','')) { return }
  [pscustomobject]@{link=$link;digest=(Get-FileHash -LiteralPath $link).Hash;path=$item.FullName;name=$item.Name;product=$item.VersionInfo.ProductName;exact=$exact}
})
$items+=@(Get-ChildItem -LiteralPath ([Environment]::GetFolderPath('Programs')) -Recurse -File -Filter '*.lnk' -ErrorAction SilentlyContinue | ForEach-Object {
  $label=$_.BaseName
  $plain=$label -replace '[\s()]',''
  $exact=$plain -eq $name
  if (!$exact -and ($label -replace '\s+\((?:Nightly|Preview|Beta)\)$','' -replace '\s','') -ne $name) {return}
  $shortcut=$shell.CreateShortcut($_.FullName)
  $file=$shortcut.TargetPath
  if ($shortcut.Arguments -or !$file.StartsWith($userRoot,[StringComparison]::OrdinalIgnoreCase) -or $file -notmatch '^[a-z]:\\[^:]+\.exe$') {return}
  $item=Get-Item -LiteralPath $file -ErrorAction SilentlyContinue
  if (!$item -or $item.BaseName -ne $label -or $item.VersionInfo.ProductName -ne $label) {return}
  [pscustomobject]@{userApp=$true;digest=(Get-FileHash -LiteralPath $item.FullName).Hash;path=$item.FullName;name=$item.Name;product=$label;exact=$exact}
})
$apps=@(Get-StartApps | Where-Object { ($_.Name -replace '\s','') -eq $name })
if ($apps.Count -gt 1) {throw 'Ambiguous target'}
if ($apps.Count -eq 1 -and $apps[0].AppID.Contains('!')) {
  $items+=@(Resolve-Package $apps[0])
}
ConvertTo-Json -Compress -InputObject $items
