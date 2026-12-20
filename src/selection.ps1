# Warm-up loads libraries only. Selection reads require an open call. No clipboard access.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
function Read-VoiceSelection {
    $element = [Windows.Automation.AutomationElement]::FocusedElement
    if (!$element) { return }
    if ($element.Current.IsPassword) { return }
    $source = Get-Process -Id $element.Current.ProcessId
    if ($source.ProcessName -match '1password|bitwarden|keepass|dashlane|lastpass|voice bubble') { return }
    # Chromium can leave focus on the window or an empty composer while a chat message is selected.
    # Read the document of the foreground T3 window only. Never arm an edit from this fallback.
    if ($source.ProcessName -match '^T3([ -]?Code)?( \(Nightly\))?$' -and
        $element.Current.ControlType -ne [Windows.Automation.ControlType]::Document) {
        Initialize-VoiceEdit
        $hwnd = [VoiceEdit]::GetForegroundWindow()
        $root = [Windows.Automation.AutomationElement]::FromHandle($hwnd)
        if ($root.Current.ProcessId -ne $source.Id) { return }
        $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Document)
        $doc = $root.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
        $pattern = $null
        if ($doc -and !$doc.Current.IsOffscreen -and $doc.Current.ProcessId -eq $source.Id -and
            $doc.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {
            $ranges = $pattern.GetSelection()
            if ($ranges.Count -eq 1) {
                $parent = $ranges[0].GetEnclosingElement()
                if (!$parent) { return }
                $secret = $parent.GetCurrentPropertyValue([Windows.Automation.AutomationElement]::IsPasswordProperty, $true)
                if ($secret -isnot [bool] -or $secret) { return }
                if (![Windows.Automation.Automation]::Compare($parent,$element)) {
                    $text = $ranges[0].GetText(6001)
                    if (![string]::IsNullOrWhiteSpace($text) -and $text.Length -le 6000 -and
                        [VoiceEdit]::GetForegroundWindow() -eq $hwnd -and
                        [Windows.Automation.Automation]::Compare($element,[Windows.Automation.AutomationElement]::FocusedElement)) {
                        return @{app=$source.ProcessName; text=$text}
                    }
                }
            }
        }
    }
    if ($element.Current.NativeWindowHandle -and $element.Current.ClassName -match '^(Edit|WindowsForms\d+\.EDIT\..+)$') {
        Initialize-VoiceEdit
        $handle = [IntPtr]$element.Current.NativeWindowHandle
        $start = 0
        $text = [VoiceEdit]::Read($handle,$source.Id,[ref]$start)
        if ([string]::IsNullOrWhiteSpace($text)) { return }
        if (![Windows.Automation.Automation]::Compare($element,[Windows.Automation.AutomationElement]::FocusedElement)) { return }
        $script:pinned = $element
        $script:span = $null
        $script:target = "$($source.Id)-$handle-$start"
        return @{ app = $source.ProcessName; target = $script:target; text = $text }
    }
    $protected = $element.GetCurrentPropertyValue([Windows.Automation.AutomationElement]::IsPasswordProperty, $true)
    if ($protected -isnot [bool] -or $protected) { return }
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
    $same = $false
    if ($script:pinned -and [Windows.Automation.Automation]::Compare($element, $script:pinned)) {
        try { $same = $range.Compare($script:span) } catch {}
    }
    if (!$same) {
        $script:target = [guid]::NewGuid().ToString()
        $script:pinned = $element
        $script:span = $range.Clone()
    }
    return @{ app = $source.ProcessName; target = $script:target; text = $text; bold = ($weight -is [int] -and $weight -ge 700); italic = ($italic -is [bool] -and $italic) }
}

function Initialize-VoiceEdit {
    if (!('VoiceEdit' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class VoiceEdit {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [StructLayout(LayoutKind.Sequential)]
    struct LastInput { public uint size, time; }
    [DllImport("user32.dll")]
    static extern bool GetLastInputInfo(ref LastInput sample);
    public static long InputTime() {
        LastInput sample = new LastInput { size = 8 };
        return GetLastInputInfo(ref sample) ? (long)sample.time : -1;
    }
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern int GetClassName(IntPtr h, StringBuilder name, int length);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr undo, string text, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageTimeoutW")]
    static extern IntPtr GetSelection(IntPtr h, uint msg, out int start, out int end, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageTimeoutW")]
    static extern IntPtr ReadMessage(IntPtr h, uint msg, int count, StringBuilder text, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll", EntryPoint="GetWindowLongW")]
    static extern int Style(IntPtr h, int index);
    public static string Read(IntPtr h, uint owner, out int start) {
        int end; uint pid; IntPtr result; start=0;
        int style=Style(h,-16);
        if (style==0 || (style & 0x20)!=0 || GetWindowThreadProcessId(h,out pid)==0 || pid!=owner ||
            GetSelection(h,0xb0,out start,out end,2,200,out result)==IntPtr.Zero ||
            start<0 || end<=start || end>65536 || end-start>6000 ||
            SendMessageTimeout(h,0xd2,IntPtr.Zero,null,2,200,out result)==IntPtr.Zero || result!=IntPtr.Zero) return null;
        var value=new StringBuilder(end+1);
        if (ReadMessage(h,13,end+1,value,2,200,out result)==IntPtr.Zero || value.Length<end) return null;
        return value.ToString(start,end-start);
    }
    public static bool Replace(IntPtr h, uint owner, string oldText, string text, int expectedStart) {
        var name = new StringBuilder(256);
        uint pid; int start, end, after, caret; IntPtr result;
        if (GetWindowThreadProcessId(h, out pid)==0 || pid!=owner || GetClassName(h,name,256)==0 ||
            !System.Text.RegularExpressions.Regex.IsMatch(name.ToString(), @"^(Edit|RichEdit(?:20W|50W|D2DPT)|WindowsForms\d+\.EDIT\..+)$", System.Text.RegularExpressions.RegexOptions.IgnoreCase)) return false;
        if ((Style(h,-16)&0x820)!=0 || GetSelection(h, 0xb0, out start, out end, 2, 300, out result)==IntPtr.Zero || end<=start ||
            (expectedStart>=0 && start!=expectedStart) || end-start!=oldText.Length) return false;
        if (SendMessageTimeout(h, 0xc2, (IntPtr)1, text, 2, 600, out result)==IntPtr.Zero) return false;
        return GetSelection(h, 0xb0, out after, out caret, 2, 300, out result)!=IntPtr.Zero &&
            after==caret && after==start+text.Length;
    }
}
'@
    }
}

function Set-VoiceSelection($edit) {
    if (!$script:pinned -or !$edit.target -or $edit.target -cne $script:target) { return $false }
    Initialize-VoiceEdit
    $fresh = Read-VoiceSelection
    if (!$fresh -or $fresh.target -cne $edit.target -or ![string]::Equals($fresh.text, $edit.original)) { return $false }
    if ($script:pinned.Current.NativeWindowHandle -and $script:pinned.Current.ClassName -match '^(Edit|WindowsForms\d+\.EDIT\..+)$') {
        return [VoiceEdit]::Replace([IntPtr]$script:pinned.Current.NativeWindowHandle, $script:pinned.Current.ProcessId, $fresh.text, ($edit.text -replace '(?<!\r)\n', "`r`n"), [int]($fresh.target.Split('-')[-1]))
    }
    $readonly = $script:span.GetAttributeValue([Windows.Automation.TextPattern]::IsReadOnlyAttribute)
    if ($readonly -is [bool] -and $readonly) { return $false }
    $field = $script:pinned
    $handle = $field.Current.NativeWindowHandle
    $pattern = $null
    if ($field.Current.ControlType -ne [Windows.Automation.ControlType]::Edit -and
        $field.Current.ControlType -ne [Windows.Automation.ControlType]::Document) { return $false }
    if ($handle -and $field.Current.ClassName -match '^(Edit|RichEdit(20W|50W|D2DPT)|WindowsForms\d+\.EDIT\..+)$') {
        $text = $edit.text -replace '(?<!\r)\n', "`r`n"
        return [VoiceEdit]::Replace([IntPtr]$handle, $field.Current.ProcessId, $fresh.text, $text, -1)
    }
    # Other editors can expose only whole-value replacement. Never overwrite surrounding text.
    if ($field.Current.ControlType -ne [Windows.Automation.ControlType]::Edit -or
        !$field.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) -or
        $pattern.Current.IsReadOnly -or ![string]::Equals($pattern.Current.Value, $fresh.text)) { return $false }
    $fresh = Read-VoiceSelection
    if (!$fresh -or $fresh.target -cne $edit.target -or ![string]::Equals($fresh.text, $edit.original)) { return $false }
    $pattern.SetValue($edit.text)
    return [string]::Equals($pattern.Current.Value, $edit.text)
}
while ($null -ne ($command = [Console]::ReadLine())) {
    try {
        if ($command -eq 'clock') {
            Initialize-VoiceEdit
            [Console]::WriteLine((@{ input = [VoiceEdit]::InputTime(); foreground = [VoiceEdit]::GetForegroundWindow().ToInt64() } | ConvertTo-Json -Compress))
            continue
        }
        if ($command -eq 'warm') {
            Initialize-VoiceEdit
            [Console]::WriteLine('true')
            continue
        }
        if ($command -eq 'read') {
            $value = Read-VoiceSelection
            if ($value) { [Console]::WriteLine(($value | ConvertTo-Json -Compress)); continue }
        } else {
            $edit = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($command)) | ConvertFrom-Json
            if (Set-VoiceSelection $edit) { [Console]::WriteLine('true'); continue }
        }
    } catch {}
    $script:pinned = $script:span = $script:target = $null
    [Console]::WriteLine('null')
}
