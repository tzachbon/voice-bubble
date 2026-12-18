// Executed by osascript. Read Accessibility attributes without synthesizing Copy.
ObjC.import('AppKit');
ObjC.import('ApplicationServices');
function attribute(element, name) {
  const result = Ref();
  if ($.AXUIElementCopyAttributeValue(element, $(name), result) !== 0) return null;
  return result[0];
}
let pinned;
function selection(edit) {
  if (!$.AXIsProcessTrusted()) return 'null';
  const source = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  const app = ObjC.unwrap(source.localizedName);
  if (/1password|bitwarden|keepass|dashlane|lastpass|voice bubble/i.test(app)) return 'null';
  const pid = source.processIdentifier;
  const ax = $.AXUIElementCreateApplication(pid);
  const field = attribute(ax, 'AXFocusedUIElement');
  if (!field) return 'null';
  const role = ObjC.unwrap(attribute(field, 'AXRole'));
  const sub = attribute(field, 'AXSubrole');
  if (!role || /secure|password/i.test(role) || (role === 'AXTextField' && !sub) ||
      (sub && /secure|password/i.test(ObjC.unwrap(sub)))) return 'null';
  const value = attribute(field, 'AXSelectedText');
  if (!value || value.length > 6000 || pid !== $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier) return 'null';
  const fresh = attribute(ax, 'AXFocusedUIElement');
  if (!fresh || !$.CFEqual(field, fresh)) return 'null';
  const text = ObjC.unwrap(value);
  if (!text.trim()) return 'null';
  const range = attribute(field, 'AXSelectedTextRange');
  if (!range) return edit ? 'null' : JSON.stringify({app, text});
  if (!pinned || pinned.pid !== pid || !$.CFEqual(field,pinned.field) || !$.CFEqual(range,pinned.range)) {
    pinned = {pid, field, range, id:ObjC.unwrap($.NSUUID.UUID.UUIDString)};
  }
  if (!edit) return JSON.stringify({app, text, target:pinned.id});
  const writable = Ref();
  if (pinned.id !== edit.target || text !== edit.original ||
      $.AXUIElementIsAttributeSettable(field, $('AXSelectedText'), writable) || !writable[0] ||
      $.AXUIElementSetAttributeValue(field, $('AXSelectedText'), $(edit.text))) return 'null';
  pinned = null;
  return 'true';
}

// Keep the element reference in this process. Only one request is in flight.
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput;
  const output = $.NSFileHandle.fileHandleWithStandardOutput;
  while (true) {
    const pool = $.NSAutoreleasePool.alloc.init;
    let line = '';
    while (!line.endsWith('\n')) {
      const data = input.availableData;
      if (!data.length) return;
      line += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, 4));
    }
    let reply = 'null';
    try {
      const edit = line === 'read\n' ? null : JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(
        $.NSData.alloc.initWithBase64EncodedStringOptions($(line.trim()),0), 4)));
      reply = selection(edit);
    } catch {}
    if (reply === 'null') pinned = null;
    output.writeData($(reply + '\n').dataUsingEncoding(4));
    pool.drain;
  }
}
