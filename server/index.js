#!/usr/bin/env node
'use strict';
// riotdash: MQTT broker (TCP + WebSocket) + drag-and-drop dashboard server for RIOT controllers. No dependencies.

const fs = require('fs');
const net = require('net');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Broker, hashPassword, verifyPassword } = require('./broker');
const users = require('./users');
const { Riots } = require('./riot');
const { acceptUpgrade } = require('./websocket');
const { Store, safeId } = require('./store');
const updater = require('./updater');

const ROOT = path.resolve(__dirname, '..');

// Prefer IPv4 for outgoing connections (GitHub updates, Cloudflare). On networks where DNS returns
// IPv6 addresses but there's no working IPv6 route, Node otherwise stalls until it times out.
try { require('dns').setDefaultResultOrder('ipv4first'); } catch { /* old Node */ }
try { require('net').setDefaultAutoSelectFamily?.(true); } catch { /* old Node */ }


// ---------- CLI helpers ----------
if (process.argv[2] === 'hash-password') {
  const pw = process.argv[3];
  if (!pw) { console.error('usage: node server/index.js hash-password <password>'); process.exit(1); }
  console.log(hashPassword(pw));
  process.exit(0);
}

// ---------- supervisor ----------
// The process you start is a tiny supervisor; the real server runs as a child so it can restart
// itself after an in-app update (exit code 75) without systemd or a terminal noticing.
const CLI = ['set-admin-password', 'update', 'add-user', 'remove-user', 'list-users', 'import-cycles'].includes(process.argv[2]);
if (!process.env.MQTTDASH_WORKER && !CLI) {
  const { spawn } = require('child_process');
  let child, stopping = false;
  const start = () => {
    child = spawn(process.execPath, [__filename, ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, MQTTDASH_WORKER: '1' } });
    child.on('exit', (code, signal) => {
      if (stopping) process.exit(code ?? 0);
      if (code === 75) { console.log('\n— restarting riotdash after update —\n'); setTimeout(start, 300); return; }
      process.exit(code ?? (signal ? 1 : 0));
    });
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { stopping = true; if (child) child.kill(sig === 'SIGHUP' ? 'SIGTERM' : sig); });
  start();
  return;
}

// ---------- config ----------
const DEFAULTS = {
  http: { host: '0.0.0.0', port: 8080, basicAuth: null, allowedHosts: [] },
  mqtt: { enabled: true, host: '0.0.0.0', port: 1883, wsPath: '/mqtt' },
  auth: { enabled: false, users: [] },
  dataDir: './data',
  historyPoints: 2000,
  sysTopics: true,
  updates: { github: 'homershaw/riotdash', channel: 'main' },
  remote: { requireLogin: true },
  // customers.domain: your domain (e.g. anyesp.com); each customer is reached at <subdomain>.<domain>
  customers: { domain: '' },
  // RIOT controllers. allowWrites: let riotdash change optimizer settings (the controller must allow it too).
  // protectSetTopics: only riotdash itself may publish <prefix>/+/opt/set, unless a user's publish ACL names it.
  riot: { prefix: 'riot', allowWrites: true, protectSetTopics: true, writeTimeoutMs: 15000 },
};
const configPath = process.env.MQTTDASH_CONFIG || path.join(ROOT, 'config.json');
// First run: create config.json from the example so you have something to edit. Updates never touch it.
if (!fs.existsSync(configPath) && !process.env.MQTTDASH_CONFIG && fs.existsSync(path.join(ROOT, 'config.example.json'))) {
  fs.copyFileSync(path.join(ROOT, 'config.example.json'), configPath);
}
let fileCfg = {};
if (fs.existsSync(configPath)) fileCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const config = {
  ...DEFAULTS, ...fileCfg,
  http: { ...DEFAULTS.http, ...(fileCfg.http || {}) },
  mqtt: { ...DEFAULTS.mqtt, ...(fileCfg.mqtt || {}) },
  auth: { ...DEFAULTS.auth, ...(fileCfg.auth || {}) },
  updates: { ...DEFAULTS.updates, ...(fileCfg.updates || {}) },
  remote: { ...DEFAULTS.remote, ...(fileCfg.remote || {}) },
  customers: { ...DEFAULTS.customers, ...(fileCfg.customers || {}) },
  riot: { ...DEFAULTS.riot, ...(fileCfg.riot || {}) },
};
if (process.env.HTTP_PORT) config.http.port = Number(process.env.HTTP_PORT);
if (process.env.MQTT_PORT) config.mqtt.port = Number(process.env.MQTT_PORT);
const dataDir = path.resolve(path.dirname(configPath), process.env.MQTTDASH_DATA || config.dataDir);

// ---------- CLI: users ----------
if (process.argv[2] === 'add-user') {
  const [, , , name, pw, ...publish] = process.argv;
  if (!name || !pw) { console.error('usage: node server/index.js add-user <username> <password> [allowed-publish-topic ...]'); process.exit(1); }
  try { console.log(`User "${name}" ${users.addUser(configPath, name, pw, publish)} in ${configPath}.`); process.exit(0); } catch (e) { console.error(e.message); process.exit(1); }
}
if (process.argv[2] === 'remove-user') {
  const name = process.argv[3];
  if (!name) { console.error('usage: node server/index.js remove-user <username>'); process.exit(1); }
  console.log(users.removeUser(configPath, name) ? `Removed "${name}".` : `No user "${name}".`); process.exit(0);
}
if (process.argv[2] === 'list-users') {
  const list = users.listUsers(configPath);
  if (!list.length) console.log('No users yet. Add one with: node server/index.js add-user <username> <password>');
  for (const u of list) console.log(`${u.username}${u.publish ? '   (may publish to: ' + u.publish.join(', ') + ')' : ''}`);
  process.exit(0);
}

// ---------- CLI: import plunger cycle history (docs/cycles.md) ----------
if (process.argv[2] === 'import-cycles') {
  const [, , , file, well] = process.argv;
  if (!file) { console.error('usage: node server/index.js import-cycles <cycles.csv> [well name, if the CSV has no well column]'); process.exit(1); }
  try {
    const r = new (require('./cycles').Cycles)({ dir: dataDir, log: () => {} }).importCsv(fs.readFileSync(file, 'utf8'), { defaultWell: well });
    for (const [w, x] of Object.entries(r.wells)) console.log(`${w}: ${x.added} cycles added${x.duplicates ? `, ${x.duplicates} already there` : ''}`);
    for (const e of r.errors) console.log(`line ${e.line}: ${e.error}`);
    if (r.errorCount > r.errors.length) console.log(`… ${r.errorCount - r.errors.length} more rows skipped`);
    console.log(`${r.rows} rows read.`); process.exit(0);
  } catch (e) { console.error('Import failed:', e.message); process.exit(1); }
}

// ---------- CLI: admin password & offline update ----------
if (process.argv[2] === 'set-admin-password') {
  fs.mkdirSync(dataDir, { recursive: true });
  try { updater.setAdminPassword(dataDir, process.argv[3]); console.log('Admin password saved.'); process.exit(0); } catch (e) { console.error(e.message); process.exit(1); }
}
if (process.argv[2] === 'update') {
  const file = process.argv[3];
  if (!file) { console.error('usage: node server/index.js update <mqtt-dash.tar.gz>'); process.exit(1); }
  try {
    const r = updater.applyUpdate(ROOT, fs.readFileSync(file));
    console.log(`Updated ${r.from} → ${r.to}. Restart riotdash to run the new version (backup: .backups/${r.backupId}).`);
    process.exit(0);
  } catch (e) { console.error('Update failed:', e.message); process.exit(1); }
}

updater.fixScriptModes(ROOT);

// ---------- core ----------
const store = new Store(dataDir, { historyPoints: config.historyPoints });
const broker = new Broker(config);
broker.retained = store.loadRetained();
for (const [t, m] of broker.retained) store.record(t, m.payload, m.ts || Date.now(), true);

broker.on('message', (m) => store.record(m.topic, m.payload, m.ts, m.retain));
let retainedDirty = false;
broker.on('retainedChanged', () => { retainedDirty = true; });
setInterval(() => {
  if (retainedDirty) { retainedDirty = false; store.saveRetained(broker.retained); }
  store.flushHistory();
}, 5000).unref();
if (config.sysTopics) broker.startSysTopics();

// RIOT controllers: discovery, approval and decoding (server/riot.js)
const cycles = new (require('./cycles').Cycles)({ dir: dataDir, log: (...a) => broker.log(...a) });
const riots = new Riots({ broker, store, config, cycles, log: (...a) => broker.log(...a) });
for (const [topic, m] of broker.retained) { try { riots.onMessage({ topic, payload: m.payload, retain: true }); } catch { /* ignore */ } }

// Customers and logins (server/tenants.js): who may see which controllers, over HTTP and MQTT
const tenants = new (require('./tenants').Tenants)({ dir: dataDir, config, riots, log: (...a) => broker.log(...a) });
riots.customerName = (id) => (tenants.get(id) || {}).name;
riots.customerIds = () => tenants.list().map((c) => c.id);
broker.principalFor = (username, o) => tenants.principal(username, o);
broker.canRead = (p, topic) => tenants.canRead(p, topic);

// Seed a demo dashboard the first time
if (store.listDashboards().length === 0) {
  store.saveDashboard('plant-demo', require('./demo-dashboard'));
}

// ---------- HTTP ----------
const PUBLIC = path.join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBodyBuf(req, limit = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const readBody = async (req, limit) => (await readBodyBuf(req, limit)).toString('utf8');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function restartSoon() { setTimeout(() => { saveState(); process.exit(75); }, 400); }

let checkCache = { at: 0, data: null };
async function checkForUpdate(force) {
  if (!force && checkCache.data && Date.now() - checkCache.at < 30 * 60 * 1000) return checkCache.data;
  const u = config.updates;
  let data;
  try { data = await updater.checkGithub(u.github, u.channel, updater.appVersion(ROOT)); }
  catch (e) { data = { current: updater.appVersion(ROOT), available: false, error: e.message }; }
  data.repo = u.github; data.channel = u.channel;
  checkCache = { at: Date.now(), data };
  return data;
}

async function handleUpdateApi(req, res, parts, url) {
  const sub = parts[2];
  if (sub === 'check' && req.method === 'GET') {
    if (!config.updates.github) return json(res, 200, { available: false, disabled: true });
    return json(res, 200, await checkForUpdate(url.searchParams.get('force') === '1'));
  }
  if (sub === 'status' && req.method === 'GET') {
    return json(res, 200, {
      version: updater.appVersion(ROOT), adminSet: updater.adminIsSet(dataDir), canSetAdmin: updater.isLocalRequest(req),
      writable: updater.isWritable(ROOT), supervised: !!process.env.MQTTDASH_WORKER, backups: updater.listBackups(ROOT),
    });
  }
  if (sub === 'admin' && req.method === 'POST') {
    if (updater.adminIsSet(dataDir)) return json(res, 409, { error: 'Admin password is already set' });
    if (!updater.isLocalRequest(req)) return json(res, 403, { error: 'Create the admin password from your local network, not through Cloudflare' });
    const { password } = JSON.parse((await readBody(req)) || '{}');
    try { updater.setAdminPassword(dataDir, password); return json(res, 200, { ok: true }); } catch (e) { return json(res, 400, { error: e.message }); }
  }
  // everything below needs the admin password
  if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
  if (!updater.checkAdminPassword(dataDir, req.headers['x-admin-password'])) { await sleep(800); return json(res, 401, { error: 'Wrong admin password' }); }
  if (!updater.isWritable(ROOT)) return json(res, 500, { error: `The app folder (${ROOT}) is not writable by the server. Re-run deploy/install.sh from this version.` });
  try {
    if (sub === 'github') {
      const c = await checkForUpdate(true);
      if (c.error) throw new Error(c.error);
      if (!c.available) return json(res, 409, { error: `Already up to date (v${c.current})` });
      console.log(`[update] downloading ${c.refName} from github.com/${c.repo}`);
      const r = updater.applyUpdate(ROOT, await updater.downloadGithub(c.url));
      console.log(`[update] ${r.from} → ${r.to} (${r.files} files, backup ${r.backupId})`);
      json(res, 200, { ok: true, ...r, notes: r.notes || c.notes });
      return restartSoon();
    }
    if (!sub) {
      const r = updater.applyUpdate(ROOT, await readBodyBuf(req, 50 * 1024 * 1024));
      console.log(`[update] ${r.from} → ${r.to} (${r.files} files, backup ${r.backupId})`);
      json(res, 200, { ok: true, ...r });
      return restartSoon();
    }
    if (sub === 'rollback') {
      const { id } = JSON.parse((await readBody(req)) || '{}');
      const r = updater.rollback(ROOT, id);
      console.log(`[update] rolled back ${r.from} → ${r.to}`);
      json(res, 200, { ok: true, ...r });
      return restartSoon();
    }
    if (sub === 'restart') { json(res, 200, { ok: true }); return restartSoon(); }
  } catch (e) {
    return json(res, 400, { error: e.message });
  }
  return json(res, 404, { error: 'not found' });
}

// Requests that come through Cloudflare carry these headers; nothing else can reach us from the internet
// (no open ports), so they're a reliable "this is from the internet" signal.
const viaInternet = (req) => !!(req.headers['cf-connecting-ip'] || req.headers['cf-ray']);

function basicCreds(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return null;
  const s = Buffer.from(h.slice(6), 'base64').toString('utf8');
  const i = s.indexOf(':');
  return i < 0 ? null : { user: s.slice(0, i), pass: s.slice(i + 1) };
}

const loginCache = new Map(); // sha256(user:pass) -> expiry (scrypt is slow; don't run it for every file)
const throttle = require('./throttle');
const DUMMY_USER = { passwordHash: `scrypt$${'0'.repeat(32)}$${'0'.repeat(64)}` };
const clientIp = (req) => String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '');
// Password check shared by the login page and Basic auth; guesses are limited per address and per name (server/throttle.js).
function userLogin(creds, req) {
  if (!creds) return null;
  const key = crypto.createHash('sha256').update(creds.user + '\0' + creds.pass).digest('hex');
  const hit = loginCache.get(key);
  if (hit && hit.exp > Date.now() && (config.auth.users || []).some((u) => u.username === hit.user)) return hit.user;
  const ip = req ? clientIp(req) : '';
  if (throttle.blocked(ip, creds.user)) return null;
  const u = (config.auth.users || []).find((x) => x.username === creds.user);
  const good = verifyPassword(u || DUMMY_USER, creds.pass) && !!u;   // same work for unknown names
  if (!good) { throttle.fail(ip, creds.user); return null; }
  throttle.success(ip, creds.user);
  loginCache.set(key, { user: u.username, exp: Date.now() + 10 * 60e3 });
  return u.username;
}

// Returns { ok, user, reason }. A login cookie (the login page) or Basic auth (scripts, older browsers) both work.
function httpAuth(req) {
  const sess = tenants.sessionUser(req);
  if (sess) return { ok: true, user: sess.username, token: sess.token };
  const creds = basicCreds(req);
  const ba = config.http.basicAuth;
  if (ba && ba.username) { // legacy: one fixed login for everyone
    const a = crypto.createHash('sha256').update(`${creds?.user}:${creds?.pass}`).digest();
    const b = crypto.createHash('sha256').update(`${ba.username}:${ba.password}`).digest();
    if (!creds || !crypto.timingSafeEqual(a, b)) return { ok: false };
  }
  // a customer's subdomain always needs a login, whatever remote.requireLogin says
  if (viaInternet(req) && (config.remote.requireLogin || tenants.hostCustomer(req))) {
    const real = (config.auth.users || []).filter((u) => !(u.passwordHash || '').includes('REPLACE_ME'));
    if (!real.length) return { ok: false, reason: 'no-users' };
    const user = userLogin(creds, req);
    return user ? { ok: true, user } : { ok: false };
  }
  return { ok: true, user: null };
}

async function handleRiotApi(req, res, parts) {
  const m = req.method;
  const body = async () => JSON.parse((await readBody(req)) || '{}');
  try {
    if (parts[1] === 'riot-profiles') {
      const model = decodeURIComponent(parts[2] || '');
      if (!model) return json(res, 200, riots.profiles);
      if (m === 'GET') return json(res, 200, riots.profile(model));
      if (m === 'DELETE' && parts[3] === 'template') { riots.removeTemplate(model); return json(res, 200, { ok: true }); }
      if (m === 'PUT') {
        const b = await body();
        const p = riots.setProfile(model, b);
        const rebuilt = b.rebuild ? riots.rebuildModel(model) : 0;
        return json(res, 200, { ok: true, profile: p, rebuilt });
      }
      return json(res, 405, { error: 'method not allowed' });
    }
    const id = parts[2] ? decodeURIComponent(parts[2]) : null;
    if (!id && m === 'GET') return json(res, 200, { prefix: riots.prefix, devices: riots.list(), profiles: riots.profiles });
    if (!id) return json(res, 405, { error: 'method not allowed' });
    const action = parts[3];
    if (m === 'POST' && action === 'approve') { const b = await body(); riots.approve(id, b.name, b.customer); return json(res, 200, { ok: true, dashboard: require('./riot-pages').pageId(id) }); }
    if (m === 'POST' && action === 'reject') { riots.reject(id); return json(res, 200, { ok: true }); }
    if (m === 'POST' && action === 'template') {
      const b = await body(); const t = riots.saveTemplate(id); let rebuilt = 0;
      if (b.apply) rebuilt = riots.rebuildModel(riots.device(id).model);
      return json(res, 200, { ok: true, template: { from: t.from, widgets: t.widgets }, rebuilt });
    }
    if (m === 'POST' && action === 'rebuild') { riots.buildPage(id); riots.buildOverview(); return json(res, 200, { ok: true }); }
    if (m === 'PUT' && !action) { const b = await body(); riots.update(id, b); if (b.rebuild) { riots.buildPage(id); riots.buildOverview(); } return json(res, 200, { ok: true }); }
    if (m === 'DELETE' && !action) { riots.forget(id); return json(res, 200, { ok: true }); }
    // Optimizer settings: GET …/opt?run=1, POST …/opt/set {run, values:{"SPTn.p":v}}, GET …/writes
    const run = Number(new URL(req.url, 'http://x').searchParams.get('run')) || 1;
    if (m === 'GET' && action === 'opt' && !parts[4]) { const cw = canWrite(req); return json(res, 200, { ...riots.optState(id, run), writable: cw.ok, writeBlock: cw.reason || '' }); }
    if (m === 'GET' && action === 'writes') return json(res, 200, riots.recentWrites(id, 100));
    if (m === 'POST' && action === 'opt' && parts[4] === 'set') {
      const cw = canWrite(req);
      if (!cw.ok) return json(res, 403, { error: cw.reason });
      const b = await body();
      const who = req.authUser || `local ${String(req.socket.remoteAddress || '').replace(/^::ffff:/, '')}`;
      return json(res, 200, await riots.writeOpt(id, b.run || run, b.values, who, config.riot.writeTimeoutMs));
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) { return json(res, e.status || 400, { error: e.message }); }
}

// Plunger cycle history: GET /api/cycles (wells), GET /api/cycles/<well>?days=30&tz=<minutes east of UTC>,
// POST /api/cycles/import[?well=<name>] with the CSV as the body.
async function handleCyclesApi(req, res, parts, url) {
  try {
    const advisor = require('./advisor');
    if (!parts[2] && req.method === 'GET') return json(res, 200, cycles.wells().map((w) => ({ ...w, advisor: advisor.evaluate(cycles.list(w.well)).status })));
    // Demo wells with known problems, for trying the Advisor (server/cycle-sim.js)
    if (parts[2] === 'demo') {
      if (viaInternet(req) && !req.authUser) return json(res, 403, { error: 'Log in first' });
      const sim = require('./cycle-sim');
      if (req.method === 'POST') { const r = {}; for (const w of Object.keys(sim.SCENARIOS)) { cycles.remove(w); r[w] = cycles.add(w, sim.simulate(w)).added; } return json(res, 200, { wells: r }); }
      if (req.method === 'DELETE') { const gone = cycles.wells().filter((w) => /^DEMO /.test(w.well)).map((w) => w.well); for (const w of gone) cycles.remove(w); return json(res, 200, { removed: gone }); }
      if (req.method === 'GET') return json(res, 200, Object.fromEntries(Object.entries(sim.SCENARIOS).map(([k, v]) => [k, v.note])));
    }
    if (parts[2] === 'import' && req.method === 'POST') {
      if (viaInternet(req) && !req.authUser) return json(res, 403, { error: 'Log in to import' });
      const text = await readBody(req, 200 * 1024 * 1024);
      return json(res, 200, cycles.importCsv(text, { defaultWell: url.searchParams.get('well') || undefined }));
    }
    if (parts[2] && req.method === 'GET') {
      const well = decodeURIComponent(parts[2]), q = url.searchParams;
      const days = Math.min(3650, Number(q.get('days')) || 30), tz = Number(q.get('tz')) || 0;
      // The period ends at ?until (epoch s), else now; a well whose data stopped over a day ago (imported history)
      // is shown up to its last cycle, so its page isn't empty.
      const all = cycles.list(well), lastTs = all.length ? all[all.length - 1].openTs : 0, nowS = Math.floor(Date.now() / 1000);
      const until = Number(q.get('until')) || (lastTs && nowS - lastTs > 86400 ? lastTs + 60 : nowS);
      const since = until - days * 86400;
      const list = cycles.list(well, { since, until });
      const notes = require('./cycle-sim').SCENARIOS;
      return json(res, 200, { well, advisor: advisor.evaluate(all.filter((r) => r.openTs < until), { now: Math.min(until, nowS) }), demo: notes[well] ? notes[well].note : undefined, daily: cycles.daily(well, { days, tzOffsetMin: tz, until }), until, first: all.length ? all[0].openTs : null, last: lastTs || null, cycles: list.slice(-Math.min(2000, Number(q.get('limit')) || 200)).reverse(), total: list.length });
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) { return json(res, 400, { error: e.message }); }
}

// Changing a controller needs: writes allowed in config.json, and a local request or a logged-in user.
function canWrite(req) {
  if (req.principal && req.principal.role === 'customer') return { ok: false, reason: 'View only: ask your operator to change settings' };
  if (config.riot.allowWrites === false) return { ok: false, reason: 'Writing to controllers is turned off in riotdash (riot.allowWrites in config.json)' };
  if (viaInternet(req) && !req.authUser) return { ok: false, reason: 'Log in to change controller settings from the internet' };
  return { ok: true };
}

// ---------- customers (admin) ----------
// GET /api/customers · POST {name, subdomain, id?} · DELETE /api/customers/<id>
// GET /api/customers/<id>/users · POST {username, password} · DELETE /api/customers/<id>/users/<username>
async function handleCustomersApi(req, res, parts) {
  const m = req.method, id = parts[2] ? decodeURIComponent(parts[2]) : null;
  const body = async () => JSON.parse((await readBody(req)) || '{}');
  const domain = config.customers.domain;
  const view = (c) => ({ ...c, url: domain && c.subdomain ? `https://${c.subdomain}.${domain}` : null,
    controllers: riots.devices().filter((d) => d.customer === c.id && d.state === 'approved').map((d) => ({ id: d.id, name: d.name })),
    users: users.listUsers(configPath).filter((u) => u.role === 'customer' && u.customer === c.id).map((u) => u.username) });
  try {
    if (!id && m === 'GET') return json(res, 200, { domain, customers: tenants.list().map(view) });
    if (!id && m === 'POST') { const c = tenants.upsert(await body()); riots.buildOverview(); return json(res, 200, view(c)); }
    if (!id) return json(res, 405, { error: 'method not allowed' });
    if (!tenants.get(id)) return json(res, 404, { error: 'unknown customer' });
    if (!parts[3] && m === 'PUT') { const b = await body(); const c = tenants.upsert({ ...b, id }); riots.buildOverview(); return json(res, 200, view(c)); }
    if (!parts[3] && m === 'DELETE') { tenants.remove(id); store.deleteDashboard(require('./riot-pages').customerOverviewId(id)); return json(res, 200, { ok: true }); }
    if (parts[3] === 'users') {
      const name = parts[4] ? decodeURIComponent(parts[4]) : null;
      if (!name && m === 'POST') {
        const b = await body();
        const r = users.addUser(configPath, String(b.username || '').trim(), b.password, null, { role: 'customer', customer: id });
        reloadUsers(); tenants.dropUserSessions(b.username); broker.revokeUser(String(b.username || '').trim());   // a password reset signs the old sessions out, MQTT too
        return json(res, 200, { ok: true, result: r });
      }
      if (name && m === 'DELETE') {
        const u = tenants.user(name);
        if (!u || u.customer !== id) return json(res, 404, { error: 'no such login for this customer' });
        users.removeUser(configPath, name); reloadUsers(); tenants.dropUserSessions(name); broker.revokeUser(name);
        return json(res, 200, { ok: true });
      }
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) { return json(res, e.status || 400, { error: e.message }); }
}
// config.json is reloaded by its watcher too; do it now so the change applies to the very next request
function reloadUsers() { try { const c = JSON.parse(fs.readFileSync(configPath, 'utf8')); config.auth = { ...DEFAULTS.auth, ...(c.auth || {}) }; loginCache.clear(); broker.recheckPrincipals(); } catch { /* keep */ } }

// ---------- what a customer login may do (view only, own wells) ----------
async function handleCustomerApi(req, res, url, parts) {
  const p = req.principal, m = req.method, deny = () => json(res, 403, { error: 'Not available for this login' });
  const mine = tenants.controllers(p.customer);
  if (parts[1] === 'info' && m === 'GET') {
    const c = tenants.get(p.customer) || {};
    return json(res, 200, { name: 'riotdash', version: updater.appVersion(ROOT), wsPath: config.mqtt.wsPath, customer: { id: c.id, name: c.name } });
  }
  if (parts[1] === 'topics' && m === 'GET') return json(res, 200, store.listTopics().filter((t) => tenants.canRead(p, t.topic)).map((t) => ({ ...t, retained: broker.retained.has(t.topic) })));
  if (parts[1] === 'history' && m === 'GET') {
    const topic = url.searchParams.get('topic');
    if (!topic) return json(res, 400, { error: 'topic required' });
    if (!tenants.canRead(p, topic)) return deny();
    return json(res, 200, store.getHistory(topic, Number(url.searchParams.get('since') || 0)));
  }
  if (parts[1] === 'dashboards') {
    const id = parts[2];
    if (!id && m === 'GET') return json(res, 200, store.listDashboards().filter((d) => tenants.canSeeDashboard(p, store.getDashboard(d.id))));
    if (!id && m === 'POST') {   // a page of their own
      const b = JSON.parse((await readBody(req)) || '{}');
      const newId = `${p.customer}-${crypto.randomBytes(4).toString('hex')}`;
      return json(res, 201, store.saveDashboard(newId, { name: String(b.name || 'New page').slice(0, 80), widgets: Array.isArray(b.widgets) ? b.widgets : [], settings: { ...(b.settings || {}), customer: p.customer, generated: undefined }, id: newId }));
    }
    const cur = id ? store.getDashboard(id) : null;
    if (!cur || !tenants.canSeeDashboard(p, cur)) return json(res, 404, { error: 'not found' });
    if (m === 'GET') return json(res, 200, cur);
    if (m === 'PUT') {   // edit layout; which customer and controller the page belongs to can't be changed
      const b = JSON.parse(await readBody(req));
      const settings = { ...(b.settings || {}), customer: cur.settings && cur.settings.customer, generated: cur.settings && cur.settings.generated };
      if (!settings.customer) delete settings.customer;
      if (!settings.generated) delete settings.generated;
      return json(res, 200, store.saveDashboard(id, { ...b, id, settings }));
    }
    if (m === 'DELETE') return (cur.settings || {}).customer === p.customer && !(cur.settings || {}).generated ? json(res, store.deleteDashboard(id) ? 200 : 404, {}) : deny();
    return deny();
  }
  if (parts[1] === 'riots' && parts[2] && m === 'GET' && parts[3] === 'opt' && !parts[4]) {
    const id = decodeURIComponent(parts[2]);
    if (!mine.has(id)) return json(res, 404, { error: 'not found' });
    const run = Number(url.searchParams.get('run')) || 1;
    return json(res, 200, { ...riots.optState(id, run), writes: [], writable: false, writeBlock: 'View only: ask your operator to change settings' });
  }
  if (parts[1] === 'cycles' && parts[2] && m === 'GET' && !['demo', 'import'].includes(parts[2])) {
    if (!mine.has(decodeURIComponent(parts[2]))) return json(res, 404, { error: 'not found' });
    return handleCyclesApi(req, res, parts, url);
  }
  return deny();
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const method = req.method;

  // MQTT credentials for a browser that logged in over the internet
  if (parts[1] === 'session' && method === 'GET') {
    const p = req.principal, hc = tenants.hostCustomer(req), cust = p.customer ? tenants.get(p.customer) : hc;
    const who = { role: p.role, customer: cust ? { id: cust.id, name: cust.name } : null, cookie: !!req.authToken, local: !viaInternet(req) };
    if (!req.authUser) return json(res, 200, { username: null, internet: viaInternet(req), ...who });
    return json(res, 200, { username: req.authUser, password: 'session:' + broker.issueToken(req.authUser, undefined, req.authToken), internet: viaInternet(req), ...who });
  }
  if (parts[1] === 'logout' && method === 'POST') {
    if (req.authToken) { tenants.dropSession(req.authToken); broker.revokeSid(req.authToken); }
    res.setHeader('Set-Cookie', 'rd_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
    return json(res, 200, { ok: true });
  }
  // Everything below is for admins; a customer login gets only what handleCustomerApi allows
  if (req.principal.role !== 'admin') return handleCustomerApi(req, res, url, parts);
  if (parts[1] === 'update') return handleUpdateApi(req, res, parts, url);
  if (parts[1] === 'customers') return handleCustomersApi(req, res, parts);
  if (parts[1] === 'info' && method === 'GET') {
    return json(res, 200, {
      name: 'riotdash', version: updater.appVersion(ROOT),
      clients: broker.sessions.size, retained: broker.retained.size, messagesIn: broker.stats.messagesIn,
      uptime: Math.round((Date.now() - broker.stats.started) / 1000),
      mqttPort: config.mqtt.port, wsPath: config.mqtt.wsPath, authEnabled: !!config.auth.enabled, riotsPending: riots.pendingCount(),
    });
  }
  if (parts[1] === 'riots' || parts[1] === 'riot-profiles') return handleRiotApi(req, res, parts);
  if (parts[1] === 'cycles') return handleCyclesApi(req, res, parts, url);
  if (parts[1] === 'topics' && method === 'GET') return json(res, 200, store.listTopics().map((t) => ({ ...t, retained: broker.retained.has(t.topic) })));
  if (parts[1] === 'history' && method === 'GET') {
    const topic = url.searchParams.get('topic');
    if (!topic) return json(res, 400, { error: 'topic required' });
    return json(res, 200, store.getHistory(topic, Number(url.searchParams.get('since') || 0)));
  }
  if (parts[1] === 'clients' && method === 'GET') {
    return json(res, 200, [...broker.sessions.values()].map((s) => ({
      clientId: s.clientId, username: s.username || null, transport: s.transport, remote: s.remote, connectedAt: s.connectedAt, keepalive: s.keepalive, messagesIn: s.msgsIn, subscriptions: [...s.subs.keys()],
    })));
  }
  if (parts[1] === 'dashboards') {
    const id = parts[2];
    if (!id && method === 'GET') return json(res, 200, store.listDashboards());
    if (!id && method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const newId = safeId(body.id) || crypto.randomBytes(5).toString('hex');
      if (store.getDashboard(newId)) return json(res, 409, { error: 'exists' });
      return json(res, 201, store.saveDashboard(newId, { name: body.name || 'New dashboard', widgets: [], ...body, id: newId }));
    }
    if (id && method === 'GET') { const d = store.getDashboard(id); return d ? json(res, 200, d) : json(res, 404, { error: 'not found' }); }
    if (id && method === 'PUT') {
      const body = JSON.parse(await readBody(req));
      return json(res, 200, store.saveDashboard(id, body));
    }
    if (id && method === 'DELETE') return json(res, store.deleteDashboard(id) ? 200 : 404, {});
  }
  return json(res, 404, { error: 'not found' });
}

function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/' || p.startsWith('/d/')) p = '/index.html';
  if (p === '/explorer') p = '/explorer.html';
  if (p === '/riots') p = '/riots.html';
  if (p === '/cycles') p = '/cycles.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- login page ----------
const PUBLIC_PATHS = new Set(['/login', '/favicon.svg', '/manifest.webmanifest', '/js/login.js', '/css/app.css', '/css/login.css']);
async function handleLogin(req, res) {
  const ip = clientIp(req);
  let b = {};
  try { b = JSON.parse((await readBody(req, 4096)) || '{}'); } catch { return json(res, 400, { error: 'bad request' }); }
  const username = String(b.username || '').trim();
  if (throttle.blocked(ip, username)) { await sleep(700); return json(res, 429, { error: 'Too many attempts. Wait a few minutes and try again.' }); }
  const u = userLogin({ user: username, pass: String(b.password || '') }, req);
  const fail = async (msg, count) => { if (count) throttle.fail(ip, username); await sleep(700); return json(res, 401, { error: msg }); };
  if (!u) return fail('Wrong user name or password');
  const p = tenants.principal(u), hc = tenants.hostCustomer(req);
  if (p.role === 'customer' && (!hc || hc.id !== p.customer)) {
    const c = tenants.get(p.customer), d = config.customers.domain;
    return fail(c && c.subdomain && d ? `Please sign in at https://${c.subdomain}.${d}` : 'This login is not for this address');
  }
  if (p.role !== 'customer' && p.role !== 'admin') return fail('Wrong user name or password');
  const host = String(req.headers.host || '').toLowerCase();
  const token = tenants.createSession(u, host);
  const secure = /https/.test(String(req.headers['x-forwarded-proto'] || req.headers['cf-visitor'] || '')) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `rd_session=${token}; Path=/; Max-Age=${30 * 86400}; HttpOnly; SameSite=Lax${secure}`);
  broker.log(`[auth] ${u} signed in${hc ? ' at ' + hc.subdomain : ''} from ${ip}`);
  return json(res, 200, { ok: true, role: p.role });
}

function loginNeeded(req, res, url, why) {
  if (url.pathname.startsWith('/api/') || url.pathname === config.mqtt.wsPath) return json(res, 401, { error: why || 'Login required' });
  res.writeHead(302, { Location: '/login?next=' + encodeURIComponent(url.pathname + url.search) });
  return res.end();
}

// Requests from your own network must name this server by IP, localhost, a plain machine name or a *.local name
// (or one listed in http.allowedHosts). This stops a web page you visit from reaching riotdash through a look-alike
// domain that resolves to your network (DNS rebinding). Cloudflare requests are checked by login instead.
function hostAllowed(req) {
  if (viaInternet(req)) return true;
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || /^[\d.]+$/.test(host) || host.includes(':') || !host.includes('.') || host.endsWith('.local') || host.endsWith('.lan')) return true;
  return (config.http.allowedHosts || []).map((x) => String(x).toLowerCase()).includes(host);
}
const sameOrigin = (req) => { try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; } };

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((e) => { try { json(res, 500, { error: e.message }); } catch { /* response already sent */ } });
});
async function handleRequest(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return json(res, 400, { error: 'bad request' }); }
  if (!hostAllowed(req)) {
    res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(`riotdash doesn't answer to the name "${req.headers.host}". Use its IP address or machine name, or add the name to http.allowedHosts in config.json.\n`);
  }
  if (url.pathname === '/healthz') return json(res, 200, { ok: true });
  if (url.pathname === '/api/login' && req.method === 'POST') return handleLogin(req, res);
  if (url.pathname === '/api/login' && req.method === 'GET') {   // what the login page shows
    const hc = tenants.hostCustomer(req);
    return json(res, 200, { customer: hc ? { name: hc.name } : null });
  }
  if (PUBLIC_PATHS.has(url.pathname)) { if (url.pathname === '/login') url.pathname = '/login.html'; return serveStatic(req, res, url); }
  const auth = httpAuth(req);
  if (!auth.ok) {
    if (auth.reason === 'no-users') {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Remote access is not set up yet: add a login on the server with\n\n  node server/index.js add-user <username> <password>\n');
    }
    // Basic auth stays available for scripts that send it; browsers get the login page
    if (basicCreds(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="riotdash", charset="UTF-8"', 'Content-Type': 'text/plain' }); return res.end('Login required'); }
    return loginNeeded(req, res, url);
  }
  req.authUser = auth.user; req.authToken = auth.token || null;
  req.principal = tenants.principal(auth.user, { local: !viaInternet(req) });
  if (!req.principal.role) return loginNeeded(req, res, url, 'Login no longer valid');
  // A customer login works only on its own subdomain; on a customer's subdomain only its logins and admins work.
  const hc = tenants.hostCustomer(req);
  if (viaInternet(req) && req.principal.role === 'customer' && (!hc || hc.id !== req.principal.customer)) return loginNeeded(req, res, url, 'This login is not for this address');
  // Changes must come from our own pages (a cookie alone must not let another site post here)
  if (req.method !== 'GET' && req.headers.origin && !sameOrigin(req)) return json(res, 403, { error: 'cross-site request refused' });
  // Customers only get the dashboard pages
  if (req.principal.role === 'customer' && !url.pathname.startsWith('/api/') && /^\/(explorer|riots|cycles)(\.html)?$/.test(url.pathname)) { res.writeHead(302, { Location: '/' }); return res.end(); }
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url);
  } catch (e) {
    return json(res, 500, { error: e.message });
  }
}

server.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
  if (url.pathname !== config.mqtt.wsPath) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
  if (!hostAllowed(req)) { socket.end('HTTP/1.1 421 Misdirected Request\r\n\r\n'); return; }
  const remote = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || socket.remoteAddress;
  const ws = acceptUpgrade(req, socket, head);
  if (ws) broker.attach(ws, 'ws', remote, { viaInternet: viaInternet(req), requireAuth: !!tenants.hostCustomer(req) });
});

// Friendly message instead of a stack trace when a port is taken.
function portError(what, port, envVar) {
  return (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`\n✗ Port ${port} (${what}) is already in use — riotdash may already be running.`);
      console.error('  Check:   pgrep -af "server/index.js"      or   systemctl status riotdash');
      console.error(`  Or use another port: ${envVar}=<port> node server/index.js   (or change it in config.json)\n`);
    } else if (e.code === 'EACCES') {
      console.error(`\n✗ Not allowed to use port ${port} (${what}). Ports below 1024 need root — pick a higher one in config.json.\n`);
    } else console.error(`\n✗ ${what} port ${port}: ${e.message}\n`);
    process.exit(2);
  };
}
server.on('error', portError('web / MQTT over WebSockets', config.http.port, 'HTTP_PORT'));

server.listen(config.http.port, config.http.host, () => {
  console.log(`riotdash UI       http://${config.http.host === '0.0.0.0' ? 'localhost' : config.http.host}:${config.http.port}/`);
  console.log(`MQTT over WS       ws://<host>:${config.http.port}${config.mqtt.wsPath}`);
});

// ---------- MQTT over TCP ----------
let tcp;
if (config.mqtt.enabled) {
  tcp = net.createServer((sock) => {
    sock.setNoDelay(true);
    broker.attach(sock, 'tcp', `${sock.remoteAddress}:${sock.remotePort}`);
  });
  tcp.on('error', portError('MQTT', config.mqtt.port, 'MQTT_PORT'));
  tcp.listen(config.mqtt.port, config.mqtt.host, () => console.log(`MQTT broker (TCP)  mqtt://<host>:${config.mqtt.port}`));
}
console.log(`Data directory     ${dataDir}`);
console.log(`MQTT auth          ${config.auth.enabled ? 'enabled' : 'off on your network'}${config.remote.requireLogin ? ' · login required from the internet' : ''}`);

// Pick up user/remote-login changes in config.json without a restart (e.g. after add-user).
fs.watchFile(configPath, { interval: 2000 }, () => {
  try {
    const c = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.auth = { ...DEFAULTS.auth, ...(c.auth || {}) };
    config.remote = { ...DEFAULTS.remote, ...(c.remote || {}) };
    config.customers = { ...DEFAULTS.customers, ...(c.customers || {}) };
    config.http.basicAuth = (c.http || {}).basicAuth || null;
    config.updates = { ...DEFAULTS.updates, ...(c.updates || {}) };
    Object.assign(config.riot, { allowWrites: DEFAULTS.riot.allowWrites, protectSetTopics: DEFAULTS.riot.protectSetTopics }, c.riot || {});
    loginCache.clear();
    broker.recheckPrincipals();   // a removed or changed login loses its open MQTT connections
    console.log(`config.json reloaded (${(config.auth.users || []).length} user(s)). Port changes need a restart.`);
  } catch (e) { console.error('config.json has an error, keeping the previous settings:', e.message); }
}).unref?.();

function saveState() {
  try { riots.flush(); } catch { /* ignore */ }
  try { store.saveRetained(broker.retained); store.dirty = true; store.flushHistory(); } catch (e) { console.error(e); }
}
function shutdown() {
  console.log('shutting down…');
  saveState();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
