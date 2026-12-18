// Executed by osascript. Read Accessibility attributes without synthesizing Copy.
ObjC.import('AppKit');
ObjC.import('ApplicationServices');
function attribute(element, name) {
  const result = Ref();
  if ($.AXUIElementCopyAttributeValue(element, $(name), result) !== 0) return null;
  return result[0];
}
function run() {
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
  return JSON.stringify({app, text:ObjC.unwrap(value)});
}
