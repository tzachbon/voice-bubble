$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes

function Read-Window($window) {
    if ($window.id -notmatch '^w-([1-9]\d*)$') { throw 'Invalid handle' }
    $handle = [IntPtr]::new([long]$Matches[1])
    $process = Get-Process -Id $window.pid
    $ticks = $process.StartTime.ToFileTimeUtc()
    $subtick = $ticks % 10000000
    $seconds = [long](($ticks - $subtick) / 10000000)
    if ($window.instance -cne "windows-proc-v1:$($seconds):$subtick") { throw 'Stale process' }
    $root = [Windows.Automation.AutomationElement]::FromHandle($handle)
    if ($root.Current.ProcessId -ne $window.pid -or $root.Current.NativeWindowHandle -ne $handle.ToInt64()) { throw 'Stale window' }
    return $root
}

function Read-Tabs($window) {
    $queue = [Collections.Queue]::new()
    $queue.Enqueue((Read-Window $window))
    $visited = 0
    while ($queue.Count) {
        $element = $queue.Dequeue()
        $children = $element.FindAll([Windows.Automation.TreeScope]::Children,[Windows.Automation.Condition]::TrueCondition)
        foreach ($child in $children) {
            if (++$visited -gt 2000) { throw 'Incomplete inventory' }
            $role = $child.Cached.ControlType
            if ($role -eq [Windows.Automation.ControlType]::TabItem) {
                if ($child.Current.IsPassword -or !$child.Current.IsEnabled) { continue }
                $pattern = $null
                if (!$child.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$pattern)) { continue }
                $key = $child.GetRuntimeId() -join '.'
                if (!$key) { throw 'Missing tab identity' }
                $record = [pscustomobject]@{window=$window.id;key=$key;name=$child.Current.Name;selected=$pattern.Current.IsSelected}
                [pscustomobject]@{item=$record;node=$child;pattern=$pattern;owner=$window}
            } elseif ($role -notin $skip) {
                $queue.Enqueue($child)
            }
        }
    }
}

# Stay outside page content, text fields and other leaf controls.
$skip = @('Document','Edit','Text','Button','Image','Menu','MenuItem','ListItem','TreeItem','Hyperlink','DataGrid','Table') |
    ForEach-Object { [Windows.Automation.ControlType]::$_ }
$cache = [Windows.Automation.CacheRequest]::new()
$cache.Add([Windows.Automation.AutomationElement]::ControlTypeProperty)
while (($line = [Console]::ReadLine())) {
    $request = $line | ConvertFrom-Json
    $cache.Push()
    try {
        $rows = @(foreach ($window in $request.windows) { Read-Tabs $window })
    } finally { $cache.Pop() }

    $choice = $request.choice
    if (!$choice) {
        $items = @($rows | ForEach-Object { $_.item })
        [Console]::WriteLine((ConvertTo-Json -InputObject $items -Compress))
        continue
    }
    $matchesByName = @($rows | Where-Object { $_.item.name -eq $choice.name })
    if ($matchesByName.Count -ne 1) { throw 'Ambiguous tab' }
    $tab = $matchesByName[0]
    if ($tab.item.window -cne $choice.window -or $tab.item.key -cne $choice.key -or
        $tab.item.name -cne $choice.name -or $tab.item.selected -ne $choice.selected) { throw 'Stale tab' }
    $null = Read-Window $tab.owner
    if (!$tab.item.selected) { $tab.pattern.Select() }
    for ($i=0; $i -lt 8 -and !$tab.pattern.Current.IsSelected; $i++) { Start-Sleep -Milliseconds 30 }
    if (!$tab.pattern.Current.IsSelected -or $tab.node.Current.Name -cne $choice.name -or
        ($tab.node.GetRuntimeId() -join '.') -cne $choice.key) { throw 'Unverified' }
    $tab.item.selected = $true
    [Console]::WriteLine((ConvertTo-Json -InputObject $tab.item -Compress))
}
