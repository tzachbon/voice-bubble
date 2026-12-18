'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { diagnostics } = require('../src/diagnostics');

test('diagnostics rotate, ignore arbitrary text and isolate explicit issue content', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-report-test-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const logs = diagnostics(folder, 'test');
  const file = path.join(folder, 'events.jsonl');
  fs.writeFileSync(file, Buffer.alloc(512 * 1024));
  logs.record('page loaded', 'private address');
  logs.record('private text', 10);
  logs.record('reply latency', 732.6);
  assert.equal(fs.statSync(path.join(folder, 'events.previous.jsonl')).size, 512 * 1024);
  logs.save('Example issue', Buffer.from('fixture'), 'saved');
  const eventText = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(eventText, /private|Example issue|fixture/);
  const issue = fs.readdirSync(folder).find(name => name.startsWith('issue-'));
  const report = fs.readFileSync(path.join(folder, issue, 'report.json'), 'utf8');
  assert.doesNotMatch(report, /private|fixture/);
  assert.equal(JSON.parse(report).events.at(-1).ms, 733);
  assert.equal(JSON.parse(report).issue, 'Example issue');
  assert.equal(fs.readFileSync(path.join(folder, issue, 'screen.jpg'), 'utf8'), 'fixture');
});
