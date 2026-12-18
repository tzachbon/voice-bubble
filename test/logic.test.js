'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULTS, parseServerUrl, bubbleUrl, checkServer, sameOrigin, allowPermission, loadSettings, saveSettings } = require('../src/logic');

const ORIGIN = 'https://your-server.example:8464';

test('parseServerUrl accepts https only', () => {
  assert.equal(parseServerUrl(` ${ORIGIN} `).origin, ORIGIN);
  for (const bad of ['http://your-server.example', 'ftp://x.example', 'your-server.example', '', undefined, 'https://user:pw@x.example', 'javascript:alert(1)', 'file:///c:/x']) {
    assert.throws(() => parseServerUrl(bad), Error, String(bad));
  }
});

test('bubbleUrl appends /bubble/ and keeps path prefixes', () => {
  assert.equal(bubbleUrl(ORIGIN).href, `${ORIGIN}/bubble/`);
  assert.equal(bubbleUrl(`${ORIGIN}/`).href, `${ORIGIN}/bubble/`);
  assert.equal(bubbleUrl(`${ORIGIN}/voice?x=1#y`).href, `${ORIGIN}/voice/bubble/`);
  assert.equal(bubbleUrl('https://your-server.example:443').origin, 'https://your-server.example');
});

test('setup checks the exact bubble page without credentials or automatic redirects', async () => {
  const page = new Response('<html></html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  let probe;
  const address = await checkServer(ORIGIN + '/voice/bubble/?q=1#test', async (url, options) => {
    probe = { url, options };
    return page;
  });
  assert.equal(address, ORIGIN + '/voice/');
  assert.equal(probe.url, ORIGIN + '/voice/bubble/');
  assert.equal(probe.options.credentials, 'omit');
  assert.equal(probe.options.redirect, 'manual');
  assert.ok(probe.options.signal instanceof AbortSignal);
  assert.ok(page.bodyUsed);
});

test('setup follows bounded same-origin redirects and blocks other destinations before fetching', async () => {
  const redirect = location => new Response(null, { status: 302, headers: { location } });
  const pages = [];
  assert.equal(await checkServer(ORIGIN, async url => {
    pages.push(url);
    if (pages.length === 1) return redirect('../assistant');
    return new Response(null, { headers: { 'content-type': 'text/html' } });
  }), ORIGIN + '/');
  assert.deepEqual(pages, [ORIGIN + '/bubble/', ORIGIN + '/assistant']);
  for (const location of ['//other.example', 'http://your-server.example:8464', 'https://user@your-server.example:8464', 'blob:' + ORIGIN + '/page']) {
    const calls = [];
    await assert.rejects(checkServer(ORIGIN, async url => {
      calls.push(url);
      return redirect(location);
    }), /redirected outside/);
    assert.deepEqual(calls, [ORIGIN + '/bubble/']);
  }
  await assert.rejects(checkServer(ORIGIN, async () => redirect('/bubble/')), /Too many redirects/);
});

test('setup explains denied, missing, invalid and unreachable servers', async () => {
  await assert.rejects(checkServer('http://example.test'), /https/);
  await assert.rejects(checkServer(ORIGIN, async () => new Response(null, { status: 403 })), /Access denied/);
  await assert.rejects(checkServer(ORIGIN, async () => new Response('not HTML')), /No bubble/);
  await assert.rejects(checkServer(ORIGIN, async () => { throw new Error('timeout'); }), /reach/);
});

test('sameOrigin is the navigation allowlist', () => {
  assert.ok(sameOrigin(`${ORIGIN}/bubble/other`, ORIGIN));
  assert.ok(!sameOrigin('https://your-server.example/bubble/', ORIGIN), 'port differs');
  assert.ok(!sameOrigin('http://your-server.example:8464/', ORIGIN), 'scheme differs');
  assert.ok(!sameOrigin('https://evil.example/', ORIGIN));
  assert.ok(!sameOrigin(`https://your-server.example:8464.evil.example/`, ORIGIN));
  assert.ok(!sameOrigin('not a url', ORIGIN));
  assert.ok(!sameOrigin('data:text/html,hi', ORIGIN));
  assert.ok(!sameOrigin(`${ORIGIN}/`, null), 'nothing allowed before setup');
});

test('allowPermission grants only audio media for the configured origin', () => {
  assert.ok(allowPermission('media', `${ORIGIN}/bubble/`, ['audio'], ORIGIN));
  assert.ok(allowPermission('media', ORIGIN, ['audio'], ORIGIN), 'check handler passes an origin');
  assert.ok(!allowPermission('media', `${ORIGIN}/`, ['audio', 'video'], ORIGIN));
  assert.ok(!allowPermission('media', `${ORIGIN}/`, ['video'], ORIGIN));
  assert.ok(!allowPermission('media', `${ORIGIN}/`, ['unknown'], ORIGIN));
  assert.ok(!allowPermission('media', `${ORIGIN}/`, [], ORIGIN));
  assert.ok(!allowPermission('media', `${ORIGIN}/`, undefined, ORIGIN));
  assert.ok(!allowPermission('media', 'https://evil.example/', ['audio'], ORIGIN));
  for (const p of ['notifications', 'geolocation', 'clipboard-read', 'display-capture', 'openExternal']) {
    assert.ok(!allowPermission(p, `${ORIGIN}/`, ['audio'], ORIGIN), p);
  }
});

test('loadSettings returns defaults, then what saveSettings wrote', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-'));
  const file = path.join(dir, 'nested', 'settings.json');
  assert.deepEqual(loadSettings(file), DEFAULTS);
  const s = { serverUrl: ORIGIN, hotkey: 'Alt+B', launchAtLogin: false };
  saveSettings(file, s);
  assert.deepEqual(loadSettings(file), { ...DEFAULTS, ...s });
  saveSettings(file, { ...s, opacity: 0, instructions: 'x'.repeat(3000), computer: 'on' });
  assert.deepEqual(loadSettings(file), { ...DEFAULTS, ...s, opacity: 35, instructions: 'x'.repeat(1500), computer: false });
  saveSettings(file, { ...s, computer: true, allowDuringGames: true });
  assert.equal(loadSettings(file).allowDuringGames, true);
  saveSettings(file, { ...s, computer: true, allowDuringGames: 'true' });
  assert.equal(loadSettings(file).allowDuringGames, false);
  fs.writeFileSync(file, '{corrupt');
  assert.deepEqual(loadSettings(file), DEFAULTS);
  fs.writeFileSync(file, JSON.stringify({ serverUrl: 42, hotkey: 'F9', extra: 1 }));
  assert.deepEqual(loadSettings(file), { ...DEFAULTS, hotkey: 'F9' });
  fs.writeFileSync(file, 'null');
  assert.deepEqual(loadSettings(file), DEFAULTS);
  fs.rmSync(dir, { recursive: true, force: true });
});
