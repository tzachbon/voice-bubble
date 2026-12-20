# Voice Bubble

A small desktop shell for Windows and macOS. Press a hotkey and a floating voice bubble appears in the bottom-right corner of your screen. Use the bundled call interface or connect a compatible server. Press the hotkey again (or Escape, if the page supports it) and it goes away.

It lives in the tray (Windows) or the menu bar (macOS). No telemetry, no auto-update.

For a direct call, leave the server address blank. GPT-Live needs an OpenAI project key. Codex Voice needs a signed-in Codex CLI. Self-hosted voice requires a compatible server at `<server URL>/bubble/`.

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

1. **Choose a voice.** Select a direct provider or enter the HTTPS address of a trusted self-hosted server and check its connection.
2. **Choose your shortcut.** Use Ctrl+Shift+Space on Windows or Cmd+Shift+Space on macOS, or choose **Change** and press another combination. **Type instead** accepts [Electron shortcuts](https://www.electronjs.org/docs/latest/api/accelerator) such as `Alt+F9`. Choose whether to launch at login and save. If the shortcut is taken, try another.
3. **Say hello.** Press your shortcut or choose **Open bubble**. Allow microphone access when prompted. Press the shortcut again or Esc to end the conversation. **Maybe later** leaves the app in the tray or menu bar.

Upgrades reuse your saved settings. Open **Settings** from the gear on a compatible bubble page or the tray. The visible bubble stays above ordinary windows. Exclusive fullscreen applications and system dialogs can cover it.

**General** previews the opacity of the open bubble, from 35% to 100%. Closing without saving reverts the preview.

**Voice** starts on **Self-hosted**, using the existing server for speech recognition and playback. To use **GPT-Live 1.2**, choose it, enter an OpenAI project API key and save. Open the bubble to start a call. Saving and launching the tray app do not start a call. A configured server supplies the call interface. Leave its address blank for the bundled direct interface.

**Codex Voice** is an experimental third choice under **Settings → Voice**. Install the [Codex CLI](https://developers.openai.com/codex/cli/) on the same computer and run `codex login` with ChatGPT. The CLI must be available on PATH or in a standard installation directory. Voice Bubble starts a local `codex app-server` over private standard input and output when you open a call. Audio connects to OpenAI by WebRTC. This uses your CLI account and plan limits, independently of the Reasoning tab. It never uses the saved GPT-Live key or adds to its meter.

Each Codex call uses a temporary read-only Codex thread with your saved Voice Bubble preferences. Codex can ask Voice Bubble’s local agent to check the screen, operate apps, draft text or save diagnostics when **Computer** is enabled. The agent uses your **Reasoning** provider and sends a short result back to Codex. Hands-free screen checks follow the existing setting. App changes and reports require confirmation by default. Under **Computer**, you can also enable hands-free field focus, chat switching and unsent drafts. This lets the agent read window titles and app controls, select a named chat or fill a named empty field. Other clicks and submissions still require confirmation. **Assistant** controls access to highlighted text and edits. Ask to read the selection, or say “Rewrite this more clearly” and review the replacement. Muting silences microphone input. Queued desktop work continues until you cancel the task or hide the bubble. The optional local transcript setting still applies. Pause or hide to end the session. If startup fails, check `codex login status` and update Codex CLI. The experimental realtime protocol was tested with CLI 0.174.0 on Windows.

The desktop app encrypts the Live key using the OS key store, separately from the computer model key. The key goes only to OpenAI during call setup. Switching back keeps it for later. **Remove saved voice key** or a server change clears it. Live audio goes directly to OpenAI over WebRTC. The selected voice provider receives your saved preferences and task results. [Live API charges](https://developers.openai.com/api/docs/models/gpt-live-1.2) continue on mute and while minimized. Pause or close to end the call. A failed Live call never automatically switches providers.

With GPT-Live selected under **Settings → Voice**, click **GPT-Live usage** or the monthly estimate to see today’s and this month’s audio time and cost. Voice Bubble keeps up to 35 daily totals on this device, starting with the update. A call counts toward its local start date. The meter uses [OpenAI’s cumulative audio seconds](https://developers.openai.com/api/docs/guides/voice-latency-cost) with the 15-second minimum included. When the last update is missing, the app estimates duration from elapsed time. These estimates exclude other models, tools and credits. Check [OpenAI usage](https://platform.openai.com/usage) for account totals.

A voice-only key works with recent conversation history. If the key lacks Responses write access, OpenAI disables history compaction for longer calls.

Live supports conversation and one delegated computer task at a time. Use explicit English requests such as “Look at my screen” or “Click the input in T3.” Computer permissions and the model under **Computer** still apply. Live transcripts arrive in fragments, so app changes and saved reports require confirmation even with hands-free access. Screen questions can run hands-free. Live can read a selection when both **Assistant → Include selected text** and **Voice → Let OpenAI read selections** are on. The first 4,000 characters of the formatted selection context may be sent. Self-hosted also supports in-place selection edits, queued tasks and automatic memory suggestions.

**Reasoning** groups the two providers. Opening a tab only shows its settings. Select the provider for computer and screen tasks and save to switch. Manage permissions in **Computer**.

**Reasoning → ChatGPT** lets eligible users [sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source). Choose **Continue with ChatGPT**, finish authorization in your browser and choose a model available on your plan. Choose how to use the plan and save.

- **Use ChatGPT for self-hosted conversations** keeps speech recognition and playback on your server. The desktop sends text, shared selection context, preferences and tool results to OpenAI and streams the replies back to your server. A compatible server can request model answers while the bubble is open. Use only a server you trust. This option also covers background answers and selection edits.
- **Use ChatGPT for computer and screen tasks** uses the selected ChatGPT model for the on-device agent, including requested screenshots. Enable the agent in **Computer** and choose a model that supports images for screen questions. Changing the computer provider or its model resets hands-free and gaming permissions. Your other provider settings remain available.

Unchecked options use the existing providers. The ChatGPT plan covers eligible Responses API requests and has its own [usage limits](https://chatgpt.com/settings/usage). GPT-Live audio still requires a separate OpenAI project key. Calls do not switch providers if authorization fails. The desktop keeps OAuth tokens in OS-encrypted storage, separately from your settings. **Sign out** stops the call, clears local credentials and attempts to revoke the renewable session. A host identifier and account registration remain for signing back in.

**Assistant** stores up to 1,500 characters of personal instructions locally. Your selected voice provider receives them when a new conversation connects.

**Memory** holds editable preferences and your most recent dictated prompt. Short statements such as “I prefer short answers” can produce a suggestion on compatible servers. Select **Add to preferences**, edit as needed and save. Dismiss skips the suggestion. Your preferred name, instructions and saved preferences are sent to your voice provider when a new call starts. Changing servers clears them.

On a compatible page, **Mute** silences your microphone while replies and tasks continue. **Pause** ends the call and cancels pending work. Resume starts a new call. **Minimize** leaves the controls and activity visible. **Close** returns the app to the tray.

With computer access enabled, say “Put this in T3” followed by a prompt. Voice Bubble uses an empty message box and leaves the text unsent. In split view, focus the intended conversation first. It keeps one draft in memory until replaced, cleared, the server changes or the app quits. On Windows, “Put the prompt in Notepad” creates a separate text file under the app’s `Drafts` directory and opens it in Notepad. Clearing the draft leaves that file intact.

Codex Voice can recall the last screen answer and task status during the call. To select a T3 radio option, say its full name. Check the option in the confirmation dialog. Voice Bubble checks the selection and leaves submission to you. Ambiguous controls and buttons that don’t expose radio state may require manual selection.

**Self-hosted selection context** is opt-in under Settings → Assistant. While a call is open, Voice Bubble checks the focused application's accessible selection without copying it. The next spoken request includes the selected text (up to 6,000 characters) and source app via the configured voice server. Say “Read this aloud” to skip the language model. For in-place edits, enable **Edit selected text by voice** and hands-free computer access, then say “Rewrite this more clearly” or “Replace this with hello”. Keep the text selected in the same field. Windows supports native edit controls and accessible whole-field edits. macOS requires a writable Accessibility selection. Unsupported controls and changed selections stop the edit. No clipboard or simulated keystrokes are used. Clear the selection before speaking to skip sharing. Your server and model provider can retain requests under their own logging policies. Only enable this for a trusted server.

Raw Markdown is preserved. Rendered content depends on what the application exposes through accessibility. Protected controls, oversized selections and unsupported apps may return nothing. On macOS the reader requires Accessibility permission.

**Computer** enables an optional local agent, independent of the voice model. In **Reasoning → OpenAI-compatible API**, set an OpenAI-compatible base URL such as `http://localhost:11434/v1` or an HTTPS endpoint, an action model and optionally a different vision model. Models must support Chat Completions. The vision model needs image input. The action model must follow JSON instructions. The API key is optional for local providers and protected with Electron safeStorage. Changing the provider clears the previous key. Changing server, agent or instructions ends the current session.

Ask “What’s on my screen?” to share one image of the display containing the bubble. Ask “Type hello in the Slack message box” to use controls in an open app. By default, a confirmation attached to the bubble shows your request and destination. Screenshots go directly to your chosen model. For actions it receives window titles and accessibility information for the selected app. In confirmation mode, review each proposed change before allowing it. The voice server receives a short spoken result. Hiding the bubble stops pending work. It cannot undo actions already performed.

**Hands-free access** in Settings → Computer skips task and action confirmations for self-hosted voice. For live voices it covers screen checks, with the additional Codex option described above. Enable it only for a trusted server and model. While the bubble is visible, speech from anyone nearby or requests from that server can trigger screen sharing or app actions. Hide the bubble to stop pending work. Changing the server, model or provider URL resets hands-free access.

## Desktop tasks and Freefall

On Windows x64, Voice Bubble includes the [Freefall 0.3.0](https://github.com/walidboulanouar/freefall/tree/v0.3.0) planner and its Python runtime. It runs a hidden worker for each job. You don't need the Freefall desktop app, a separate microphone, or a system Python installation. Installing Voice Bubble leaves existing Freefall installations alone.

Enable the on-device agent under **Computer** and choose a [planner](docs/freefall-settings.png). On macOS the portable worker uses the same guarded controls with your selected reasoning provider. The default is off, which keeps the existing desktop tools.

| Provider | What to set up |
| --- | --- |
| Local Ollama | Run Ollama locally with `ollama pull qwen3-vl:4b-instruct`. Voice Bubble uses `127.0.0.1:11434`. The model and Ollama are separate downloads. |
| ChatGPT | Sign in under **Reasoning** and select a model available on your plan. |
| 9Router | Set your OpenAI-compatible endpoint, model and key under **Reasoning**. Use a model that supports Chat Completions. |

The selected planner receives the task and relevant accessible control names and roles, which can include private text. It receives no screenshots for these actions. Screen questions use your separate vision settings in **Reasoning**. Voice audio still goes to Codex Voice. Switching providers resets hands-free access. Voice Bubble never retries a failed job on a different provider.

Ask “Give me a status update” with the relevant work visible. Codex Voice acknowledges the request and queues a read-only Freefall check. When the job starts, the planner receives one screenshot of the display under the pointer, or the T3 window for a T3-specific question. This requires an image-capable model. For 9Router, status checks use the vision model under **Reasoning** if set, otherwise the configured action model. The voice model receives a short summary to explain conversationally. The status check cannot click or type. Without hands-free screen access, the app asks before capturing. Ask about the queue itself to check ongoing jobs without a new screenshot.

Playback control requires a connected browser with a player already loaded. When you ask to pause a site with several matching tabs, Voice Bubble checks up to five of them locally. It pauses only a uniquely identified player and verifies that its clock stopped. If several are playing, name the title. A tab switch alone never confirms playback. The app does not search a catalog or guess which item to play.

Try “Go to Chrome and open the Plex tab” or “Switch to the Design chat in T3 Code.” Freefall can choose from up to 50 accessible navigation items across the requested app’s windows. The planner can see their labels, including tab titles. Voice Bubble checks the selected item again before reporting success. Matching titles in multiple windows can require clarification. When you ask to open an app, Voice Bubble can launch a machine-registered application in Program Files without arguments. Opening an app or switching tabs can bring its window forward. Say “in the background” to leave focus alone.

For an existing tab, Voice Bubble checks the tab strip separately from page content. A unique named tab can be selected without another model call. With an authorized Panerelay connection, Voice Bubble can also match a Chrome site name locally against authorized tab hostnames, even when the title has changed. This lookup does not send browsing URLs to the planner or enable browser access. Other requests still use your selected model.

Ask “Draft a short English summary” to see the unsent text in a local card with **Copy**. You can then say “Put that in Notepad.” On Windows this saves a separate file under `Drafts` in Voice Bubble’s app data and opens it in Notepad. Existing tabs stay untouched. The file remains on disk until you delete it. Closing the card or clearing the working draft does not delete that file.

For an app draft, the desktop worker looks for the window and can launch a missing app. Windows Start discovery includes signed apps installed under your user’s Programs directory when the shortcut, product and executable names match. The desktop reports insertion only after checking the result. A blocked insertion leaves the text available to copy.

To fill a search box, try “Type blue comet into the YouTube search bar.” Voice hands the request to the desktop queue. Freefall uses your existing Panerelay connection to find a single matching Chrome tab and an empty search field. It checks the text after insertion and leaves it unsent. The site can read the field. To avoid triggering automatic searches, Voice Bubble does not fire input or change events. Some sites may reset the draft or wait for a manual edit. Use a specific hostname when a site has several versions. The planner sees a placeholder for the query.

Ask “What tabs are open in Chrome?” to share a count and a short list of site names from authorized tabs with Codex Voice. The browser lookup keeps full addresses and page titles local. For up to 90 seconds in that call, you can follow up with “Open Plex” to switch to a matching tab. Voice Bubble rechecks the tab before switching. If several tabs match, specify a unique title.

You can keep speaking, ask for status or cancel work. The desktop queue serializes changes and permits an independent screen read in parallel. Jobs have IDs and can survive a voice reconnect while the bubble stays open. Hiding the bubble, signing out or changing providers stops work. Enable hands-free access and routine actions to skip prompts. Freefall can fill a named empty field. It cannot submit messages, run shell commands or click arbitrary screen coordinates. Cancellation cannot undo an action already applied.

## Local diagnostics

Choose **Record next call locally (24h)** in the tray to record one call. A red **REC** button on the bar stops recording without ending the call. **Open local recordings** shows the WebM file with your microphone on the left channel and the assistant on the right. Mute silences your channel. Pausing or hiding ends the recording. The recording stops at 30 minutes or 24 MiB. It stays in `Temp/Recordings`, separate from issue reports. The app deletes it after 24 hours, or at the next launch if closed. The recording request expires after 24 hours.

For troubleshooting, turn on **Save local voice transcript for 24 hours** in the tray before starting a call. It is off by default. A compatible server supplies final speech recognition and generated speech segments. An interruption can cut off audio, so the transcript cannot prove what you heard. Spoken content can include private information, including answers about your screen. The temporary file also records task events, without images, raw audio or separate selection payloads.

The plain-text file is `Temp/conversation.jsonl` inside the app data folder, next to Diagnostics. Recording stops at 512 KiB. Turning off the tray option or changing servers clears it. After 24 hours the app deletes it while running or on next launch. The file stays local and is excluded from issue reports.

On a compatible voice server, say “Capture this, the button disappeared.” The device saves the current spoken request, recent events and one screenshot of the display with the bubble. Screenshots are skipped if the display is unavailable or game detection has paused access. The report and its image stay local. Speech still goes through the configured voice service. For a useful report, describe the issue in the same request.

Select **Open diagnostics** from the tray menu to inspect or delete reports. Routine event logs rotate at 512 KiB with one backup. They include timing, status and failure categories. They exclude speech, images, URLs, credentials and model content. Explicit reports can contain private information on your screen and remain until you remove them.

The included agent-desktop helper operates on accessible controls, in one window per task. It cannot operate every app. Windows pauses screen capture and desktop operations by default when it detects a game by its process path. In Settings → Computer, turn on **Allow screen access and app control during games** to allow these requests, including screenshots for local reports. App actions can change focus while you play. This setting is separate from hands-free access and resets when you change servers, endpoints or models. On macOS, screen recording and accessibility permissions may be required. Only grant them to apps you trust.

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
- the only web permission granted is microphone (`media`, audio only) for the server's origin. The native app handles approved computer requests separately.

### Preload contract

The shell exposes exactly one object, `window.bubble`. Check for it before you use it, so the page also works in a normal browser.

```js
window.bubble.onShow(cb) // cb() runs each time the bubble is shown: connect the voice session.
window.bubble.onHide(cb) // cb() runs each time the bubble is about to hide: disconnect and release the mic.
window.bubble.hide()     // ask the shell to hide the bubble, for example on Escape.
window.bubble.openSettings() // open the local settings window
const device = await window.bubble.beginSession() // once the data channel opens
// device contains instructions, computer (opt-in) and a session token. Keep the token on the device.
if (device?.computer) {
  const reply = await window.bubble.request(device.token, { id, mode, task })
  // id is 32 lowercase hex digits, mode is "view" or "act", task is the spoken request.
}
window.bubble.endSession(device.token) // disconnect and cancel pending work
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
npm test       # Freefall permits one active worker per desktop
npm start      # run from source
npx electron-builder --dir   # local unpacked smoke build
```

For Windows x64 Freefall development, run `pwsh -File scripts/stage-freefall.ps1` once before testing. This verifies the upstream MSI digest and extracts the runtime under `build/freefall` without installing the client. Windows CI checks the packaged worker using a synthetic task. The upstream MIT license ships in `resources/freefall/LICENSE.txt`, with Python and dependency notices in the runtime tree.

Releases are built and published only by GitHub Actions. Push a `v*` tag and `.github/workflows/release.yml` builds the Windows NSIS installer and the macOS dmgs (arm64 and x64) and attaches them to the GitHub Release. Builds are unsigned (macOS is ad-hoc signed so the microphone entitlement applies).

## License

MIT
