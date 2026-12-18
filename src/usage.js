'use strict';
const fs = require('node:fs');
const { saveSettings } = require('./logic');

function localDay(date) {
  return [date.getFullYear(), date.getMonth()+1, date.getDate()].map(n=>String(n).padStart(2,'0')).join('-');
}

// Only daily totals leave memory. Attribute a call to its local start date.
function liveUsage(file, now = Date.now, clock = () => performance.now()) {
  const days = {};
  let saved = true;
  try {
    for (const [date, seconds] of Object.entries(JSON.parse(fs.readFileSync(file,'utf8')))) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isSafeInteger(seconds) && seconds >= 0)
        days[date] = seconds;
    }
  } catch (error) { saved = error.code === 'ENOENT'; }

  // A retired call can report its final snapshot after hide, with no device privileges.
  const calls = new Map();
  function checkpoint(call, seconds) {
    days[call.date] = (days[call.date] || 0) + seconds - call.counted;
    call.counted = seconds;
    for (const date of Object.keys(days).sort().slice(0,-35)) delete days[date];
    try { saveSettings(file, days); saved = true; } catch { saved = false; }
  }
  function start(token, frame) {
    if (calls.has(token)) return;
    const call = {frame, start:clock(), date:localDay(new Date(now())), counted:0, seconds:15};
    calls.set(token, call);
    // The initial 15 seconds count toward the running total.
    checkpoint(call, 15);
  }
  function estimate(call) {
    return Math.max(call.seconds, Math.round((clock()-call.start)/1000));
  }
  function update(token, frame, seconds) {
    const call = calls.get(token);
    if (!call || !frame || frame !== call.frame || !Number.isSafeInteger(seconds) ||
        seconds < call.seconds || seconds > (clock()-call.start)/1000 + 30) return;
    call.seconds = seconds;
    if (call.ended || seconds - call.counted >= 15) checkpoint(call, seconds);
    if (call.ended) calls.delete(token);
  }
  function end(token) {
    const call = calls.get(token);
    if (!call || call.ended) return;
    call.ended = true;
    // On transport loss the last cumulative snapshot can be stale. A late
    // session.closed replaces this provisional estimate, even if it is lower.
    const seconds = estimate(call);
    if (seconds !== call.counted) checkpoint(call, seconds);
    setTimeout(() => calls.delete(token), 3500).unref();
  }
  function read() {
    const today = localDay(new Date(now()));
    const totals = {...days};
    for (const call of calls.values()) {
      if (!call.ended) totals[call.date] += estimate(call) - call.counted;
    }
    let month = 0;
    for (const [date, seconds] of Object.entries(totals)) {
      if (date.startsWith(today.slice(0,7))) month += seconds;
    }
    return {today:totals[today] || 0, month, saved};
  }
  return {start, update, end, read};
}

module.exports = {liveUsage};
