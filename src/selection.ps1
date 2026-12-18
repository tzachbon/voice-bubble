# Called only while a selection-enabled voice session is open. Nothing goes on the clipboard.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
function Read-VoiceSelection {
    $element = [Windows.Automation.AutomationElement]::FocusedElement
    if (!$element) { return }
    $protected = $element.GetCurrentPropertyValue([Windows.Automation.AutomationElement]::IsPasswordProperty, $true)
    if ($protected -isnot [bool] -or $protected) { return }
    $source = Get-Process -Id $element.Current.ProcessId
    if ($source.ProcessName -match '1password|bitwarden|keepass|dashlane|lastpass|voice bubble') { return }
    $pattern = $null
    if (!$element.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) { return }
    $ranges = $pattern.GetSelection()
    if ($ranges.Count -ne 1) { return }
    $range = $ranges[0]
    $text = $range.GetText(6001)
    if ([string]::IsNullOrWhiteSpace($text) -or $text.Length -gt 6000) { return }
    $weight = $range.GetAttributeValue([Windows.Automation.TextPattern]::FontWeightAttribute)
    $italic = $range.GetAttributeValue([Windows.Automation.TextPattern]::IsItalicAttribute)
    if (![Windows.Automation.Automation]::Compare($element, [Windows.Automation.AutomationElement]::FocusedElement)) { return }
    return @{ app = $source.ProcessName; text = $text; bold = ($weight -is [int] -and $weight -ge 700); italic = ($italic -is [bool] -and $italic) }
}
while ($null -ne [Console]::ReadLine()) {
    try {
        $value = Read-VoiceSelection
        if ($value) { [Console]::WriteLine(($value | ConvertTo-Json -Compress)); continue }
    } catch {}
    [Console]::WriteLine('null')
}
