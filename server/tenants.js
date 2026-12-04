'use strict';
// Customers, login sessions and who-may-see-what.
//
// Roles:
//   admin    — everything. Requests from your own network (not through Cloudflare) are admin, as before. Users in
//              config.json auth.users without a role are admins (logins made before customers existed).
//   customer — a user with role "customer" and customer "<id>". Sees only the controllers approved for that customer:
//              their well pages, live data and cycle history. View only: no MQTT publishes, no setting changes.
//
// Customers live in data/customers.json: [{ id, name, subdomain }]. On a customer's subdomain
// (<subdomain>.<your domain>) only that customer's users (and admins) can log in, and the page shows its name.
// Login sessions are cookies (rd_session, per host) kept in data/sessions.json so a restart doesn't log people out.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SESSION_DAYS = 30;
const slug = (s) => String(s || '').toLowerCase().trim().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

class Tenants {
  constructor({ dir, config, riots, log = console.log }) {
    this.config = config; this.riots = riots; this.log = log;
    this.file = path.join(dir, 'customers.json');
    this.sessFile = path.join(dir, 'sessions.json');
    this.customers = []; this.sessions = new Map();
    try { this.customers = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* none yet */ }
    try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(this.sessFile, 'utf8')))) if (v.exp > Date.now()) this.sessions.set(k, v); } catch { /* none */ }
  }

  // ---------- customers ----------
  save() { fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.customers, null, 2)); fs.renameSync(this.file + '.tmp', this.file); }
  list() { return this.customers; }
  get(id) { return this.customers.find((c) => c.id === id) || null; }
  upsert({ id, name, subdomain }) {
    name = String(name || '').trim().slice(0, 80);
    if (!name) throw new Error('A customer needs a name');
    id = slug(id || name);
    if (!id) throw new Error('Name must contain letters or numbers');
    const sub = slug(subdomain === undefined ? id : subdomain);
    if (sub && this.customers.some((c) => c.id !== id && c.subdomain === sub)) throw new Error(`Subdomain "${sub}" is used by another customer`);
    if (sub && ['dash', 'www', 'admin', 'api', 'mail'].includes(sub)) throw new Error(`"${sub}" is reserved; pick another subdomain`);
    const c = this.get(id);
    if (c) Object.assign(c, { name, subdomain: sub });
    else this.customers.push({ id, name, subdomain: sub, created: Date.now() });
    this.save();
    return this.get(id);
  }
  remove(id) {
    if (this.riots.devices().some((d) => d.customer === id)) throw new Error('Move or forget this customer\'s controllers first');
    if ((this.config.auth.users || []).some((u) => u.customer === id)) throw new Error('Remove this customer\'s logins first');
    this.customers = this.customers.filter((c) => c.id !== id); this.save();
  }

  // The customer whose subdomain this request came in on (Host: acme.anyesp.com → "acme"), or null.
  hostCustomer(req) {
    const host = String(req.headers.host || '').split(':')[0].toLowerCase();
    if (!host || /^[\d.]+$/.test(host) || host === 'localhost' || !host.includes('.')) return null;
    const first = host.split('.')[0];
    const base = String((this.config.customers || {}).domain || '').toLowerCase();
    if (!base || host.replace(/\.$/, '') !== `${first}.${base}`) return null;   // subdomains only under the configured domain
    return this.customers.find((c) => c.subdomain && c.subdomain === first) || null;
  }

  // ---------- users ----------
  user(name) { return (this.config.auth.users || []).find((u) => u.username === name) || null; }
  role(u) { return u && u.role === 'customer' && u.customer ? 'customer' : 'admin'; }

  // ---------- login sessions (cookie) ----------
  persist() {
    const o = {}; const now = Date.now();
    for (const [k, v] of this.sessions) if (v.exp > now) o[k] = v; else this.sessions.delete(k);
    try { fs.writeFileSync(this.sessFile + '.tmp', JSON.stringify(o), { mode: 0o600 }); fs.renameSync(this.sessFile + '.tmp', this.sessFile); } catch (e) { this.log('[auth] sessions: ' + e.message); }
  }
  createSession(username, host) {
    const token = crypto.randomBytes(32).toString('hex');
    this.sessions.set(token, { username, host, exp: Date.now() + SESSION_DAYS * 86400e3, created: Date.now() });
    this.persist();
    return token;
  }
  dropSession(token) { if (this.sessions.delete(token)) this.persist(); }
  dropUserSessions(username) { let n = 0; for (const [k, v] of this.sessions) if (v.username === username) { this.sessions.delete(k); n++; } if (n) this.persist(); }
  sessionUser(req) {
    const m = /(?:^|;\s*)rd_session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
    if (!m) return null;
    const s = this.sessions.get(m[1]);
    if (!s || s.exp < Date.now()) return null;
    const host = String(req.headers.host || '').toLowerCase();
    if (s.host && host && s.host !== host) return null;   // cookies are per host anyway; belt and braces
    return this.user(s.username) ? { username: s.username, token: m[1] } : null;
  }

  // ---------- who is asking ----------
  // { role: 'admin' | 'customer' | null, username, customer }
  principal(username, { local = false } = {}) {
    if (!username) return local ? { role: 'admin', username: null, customer: null } : { role: null };
    const u = this.user(username);
    if (!u) return { role: null };
    if (u.role === 'customer' && !u.customer) return { role: null };   // a customer login without a customer: no access
    return this.role(u) === 'customer' ? { role: 'customer', username, customer: u.customer } : { role: 'admin', username, customer: null };
  }

  // Controller ids a customer may see
  controllers(customer) { return new Set(this.riots.devices().filter((d) => d.state === 'approved' && d.customer === customer).map((d) => d.id)); }
  prefix() { return (this.config.riot || {}).prefix || 'riot'; }

  // May this principal read this MQTT topic?
  canRead(p, topic) {
    if (!p || p.role === 'admin') return true;
    if (p.role !== 'customer') return false;
    const pre = this.prefix() + '/';
    if (!topic.startsWith(pre)) return false;
    const id = topic.slice(pre.length).split('/')[0];
    return this.controllers(p.customer).has(id);
  }

  // May this principal open this dashboard?
  canSeeDashboard(p, dash) {
    if (!p || p.role === 'admin') return true;
    if (p.role !== 'customer' || !dash) return false;
    const s = dash.settings || {};
    if (s.customer) return s.customer === p.customer;
    const mine = this.controllers(p.customer);
    const ctl = s.generated && s.generated.controller;
    if (ctl) return mine.has(ctl);
    // a controller's page (riot-<id>) whose settings lost the generated marker after an edit
    return [...mine].some((id) => dash.id === `riot-${String(id).toLowerCase()}`);
  }
}

module.exports = { Tenants, slug };
