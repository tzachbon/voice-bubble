# Voice Bubble

A small desktop shell for Windows and macOS. Press a hotkey and a floating voice bubble appears in the bottom-right corner of your screen. It loads a voice-assistant web page from a server you configure. Press the hotkey again (or Escape, if the page supports it) and it goes away.

It lives in the tray (Windows) or the menu bar (macOS). No telemetry, no auto-update.

You need a compatible server that serves the bubble page at `<server URL>/bubble/`.

## Install

Download the latest installer from the [Releases](../../releases) page.

### Windows

Run `Voice Bubble Setup <version>.exe`. The installer is not code-signed, so SmartScreen may warn you. Click **More info**, then **Run anyway**.

### macOS

Open the `.dmg` that matches your Mac (`arm64` for Apple silicon, `x64` for Intel) and drag Voice Bubble to Applications. The app is not notarized, so on first launch either:

- right-click the app in Applications, choose **Open**, then **Open** again; or
- run `xattr -dr com.apple.quarantine "/Applications/Voice Bubble.app"` in Terminal.

macOS asks for microphone access the first time the bubble opens.

## Use

On Windows, leave **Run Voice Bubble** selected when installation finishes. On macOS, open Voice Bubble from Applications. The first launch guides you through setup.

1. **Connect your server.** Join its network, enter its HTTPS address, and select **Check connection**. Voice Bubble checks that the bubble page is reachable. Only connect to a server you trust with your voice.
2. **Choose your shortcut.** Use Ctrl+Shift+Space on Windows or Cmd+Shift+Space on macOS, or choose **Change** and press another combination. **Type instead** accepts [Electron shortcuts](https://www.electronjs.org/docs/latest/api/accelerator) such as `Alt+F9`. Choose whether to launch at login and save. If the shortcut is taken, try another.
3. **Say hello.** Press your shortcut or choose **Open bubble**. Allow microphone access when prompted. Press the shortcut again or Esc to end the conversation. **Maybe later** leaves the app in the tray or menu bar.

Upgrades reuse your saved settings. If you close setup before saving, reopen it from **Settings**.

The tray or menu bar icon has:

- **Settings**: change the server URL or hotkey.
- **Launch at login**: on by default.
- **Quit**.

Settings are stored in `settings.json` in the app's user data folder (`%APPDATA%\voice-bubble` on Windows, `~/Library/Application Support/voice-bubble` on macOS).

## For server authors

The shell loads `<server URL>/bubble/` in a 260x260 frameless, transparent window. Use a transparent page background so only your bubble shows. The window is created once and reused, so the page stays loaded between shows.

The page is treated as untrusted:

- no Node.js, `contextIsolation` and `sandbox` are on;
- navigation and redirects outside the server's origin are blocked, and `window.open` is always denied;
- the only permission granted is microphone (`media`, audio only) for the server's origin. Camera, notifications, geolocation and everything else are denied.

### Preload contract

The shell exposes exactly one object, `window.bubble`. Check for it before you use it, so the page also works in a normal browser.

```js
window.bubble.onShow(cb) // cb() runs each time the bubble is shown: connect the voice session.
window.bubble.onHide(cb) // cb() runs each time the bubble is about to hide: disconnect and release the mic.
window.bubble.hide()     // ask the shell to hide the bubble, for example on Escape.
```

- `onHide` callbacks run **before** the window hides. If a callback returns a promise, the shell waits for it, up to 800 ms, then hides anyway.
- If the bubble is shown while the page is still loading, `onShow` callbacks run when the load finishes.
- Register callbacks once at startup. There is no unsubscribe.

```js
if (window.bubble) {
  window.bubble.onShow(() => session.connect());
  window.bubble.onHide(async () => { await session.disconnect(); stream.getTracks().forEach((t) => t.stop()); });
  addEventListener('keydown', (e) => { if (e.key === 'Escape') window.bubble.hide(); });
}
```

## Develop

```sh
npm ci
npm test       # node --test, pure logic only
npm start      # run from source
npx electron-builder --dir   # local unpacked smoke build
```

Releases are built and published only by GitHub Actions: push a `v*` tag and `.github/workflows/release.yml` builds the Windows NSIS installer and the macOS dmgs (arm64 and x64) and attaches them to the GitHub Release. Builds are unsigned (macOS is ad-hoc signed so the microphone entitlement applies).

## License

MIT
