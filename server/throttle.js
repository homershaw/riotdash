'use strict';
// Slows down password guessing on every way in (login page, Basic auth, MQTT). Failures are counted per address and
// per user name: 5 failures pause that address or name for a minute, then the pause doubles up to 15 minutes.

const fails = new Map();   // key -> { n, until, last }

function keys(ip, user) { return [`ip:${ip || '?'}`, ...(user ? [`u:${String(user).toLowerCase()}`] : [])]; }

function blocked(ip, user) {
  const now = Date.now();
  return keys(ip, user).some((k) => { const f = fails.get(k); return f && f.until > now; });
}

function fail(ip, user) {
  const now = Date.now();
  for (const k of keys(ip, user)) {
    const f = fails.get(k) || { n: 0, until: 0, strikes: 0 };
    f.n++; f.last = now;
    if (f.n >= 5) { f.strikes++; f.until = now + Math.min(15, 2 ** (f.strikes - 1)) * 60e3; f.n = 0; }
    fails.set(k, f);
  }
  if (fails.size > 5000) prune();
}

function success(ip, user) { for (const k of keys(ip, user)) fails.delete(k); }

function prune() { const now = Date.now(); for (const [k, f] of fails) if (f.until < now && now - f.last > 3600e3) fails.delete(k); }
setInterval(prune, 600e3).unref();

module.exports = { blocked, fail, success };
