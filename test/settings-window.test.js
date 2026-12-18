'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const vm = require('node:vm');

test('opening Settings shows and refocuses a hidden window on the current monitor', () => {
  const file = require.resolve('../src/main');
  const app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}),
  });
  const display = { workArea: { x: -1920, y: 0, width: 1920, height: 1080 } };
  const screen = { getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: -10, y: 80 }) };
  let win;
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      win = this;
      this.webContents = { on() {}, setWindowOpenHandler() {} };
    }
    getSize() { return [540, 646]; }
    setPosition(x, y) { this.position = [x, y]; }
    isVisible() { return !!this.visible; }
    isMinimized() { return false; }
    show() { this.visible = true; }
    focus() { this.focused = this.visible; }
    moveTop() {}
    setAlwaysOnTop() {}
    loadFile() { this.emit('ready-to-show'); }
  }
  const electron = { app, BrowserWindow, screen, ipcMain: { handle() {}, on() {} } };
  vm.runInNewContext(readFileSync(file, 'utf8'), {
    process, __dirname, require: id => id === 'electron' ? electron : createRequire(file)(id),
  });
  app.emit('second-instance');
  assert.equal(win.visible, true);
  const original = win;
  win.visible = win.focused = false;
  app.emit('second-instance');
  assert.equal(win, original);
  assert.equal(win.focused, true);
  assert.deepEqual(win.position, [-1230, 217]);
});

test('only the visible session main frame can contribute speech to temporary diagnostics', () => {
  const file = require.resolve('../src/main');
  const app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}),
  });
  const ipcMain = Object.assign(new EventEmitter(), { handle() {} });
  const sender = { mainFrame: { url: 'https://example.test/bubble/' } };
  const rows = [];
  const context = vm.createContext({
    process, __dirname, sender, rows,
    require: id => id === 'electron' ? { app, ipcMain } : createRequire(file)(id),
  });
  vm.runInContext(readFileSync(file, 'utf8'), context);
  vm.runInContext(`
    settings.serverUrl = 'https://example.test';
    device = { token: 'live' };
    bubble = { webContents: sender, isVisible: () => true };
    state = 'shown';
    transcript = { write: (...args) => rows.push(args) };
  `, context);
  const emit = (token, role, senderFrame = sender.mainFrame) =>
    ipcMain.emit('bubble:transcript', { sender, senderFrame }, token, role, 'speech');
  emit('old', 'user');
  emit('live', 'user', { ...sender.mainFrame });
  emit('live', 'task complete');
  emit('live', 'assistant');
  vm.runInContext("state = 'hidden'", context);
  emit('live', 'user');
  assert.equal(JSON.stringify(rows), '[["assistant","speech"]]');
});
