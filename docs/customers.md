# Customers

riotdash can serve several customers from one install. Each customer gets its own address, `<name>.riotdash.com`. Its logins see only the controllers you assign to it, and only to view.

| | You (admin) | A customer login |
|---|---|---|
| Address | `https://riotdash.com` (and your own network) | `https://<subdomain>.riotdash.com` only |
| Controllers | all | the ones you assigned to that customer |
| Well pages | all; edit, rebuild, templates | its own; can rearrange and add pages |
| Advisor and cycle history | Cycles page and on well pages | on its well pages |
| Change optimizer settings | yes | no (view only) |
| Riots, Cycles, Explorer, updates, broker settings | yes | hidden, and refused by the server |
| Live data (MQTT) | everything | only `riot/<its controllers>/…`; it can't publish |

## Set up the domain (once)

Your domain must be on your Cloudflare account. If the tunnel is already set up (for example dash.anyesp.com), run this on the server, from the riotdash folder:

```
sudo ./deploy/cloudflare/setup.sh --domain riotdash.com
```

- **Log in:** a link appears. Open it, sign in to Cloudflare, click **riotdash.com**, then **Authorize**. The login is per domain, so the script keeps your earlier login aside.
- **DNS:** it adds `riotdash.com` and the wildcard `*.riotdash.com` to the same tunnel. Any customer subdomain then works without further Cloudflare changes, and Cloudflare's certificate covers them all.
- **Routes:** it adds both names to `/etc/cloudflared/config.yml` (the old file is kept as `config.yml.bak`) and restarts cloudflared.
- **riotdash:** it sets `"customers": { "domain": "riotdash.com" }` in `config.json`.

Your existing address (dash.anyesp.com) keeps working as an admin address.

## Add a customer

On the **Riots** page, under **Customers**:
1. Enter the name (for example *Acme Energy*) and a subdomain (*acme*), and click **Add customer**. Its address is now `https://acme.riotdash.com`.
2. Add logins: enter a user name and password and click **Add login / reset password**. Use the same button to reset a forgotten password; that signs the person out everywhere.
3. Assign controllers:
   - **New controllers:** pick the customer when you approve them.
   - **Approved controllers:** change the **Customer** column in the Controllers list. The previous customer stops seeing the controller at once, live data included.

Each customer gets an overview page listing its wells, and that's what its logins open on. **Their overview** on the customer card opens it for you.

Subdomains `dash`, `www`, `admin`, `api` and `mail` are reserved.

## Signing in

Through the internet everyone signs in on a login page. The session lasts 30 days and is only valid on the address where it was made. **Sign out** is at the top right.

- **A customer login:** works only on its own customer's address. On any other address it's refused, with a pointer to the right one.
- **Your admin logins** (any user without a customer): work on every address.
- **Your own network:** works as before, with no login and full access.

After 5 wrong passwords from one address or for one user name, sign-in pauses for a minute, then longer if it continues (up to 15 minutes). This covers the login page, scripts using Basic auth, and MQTT.

- **Your own network:** riotdash must be reached by IP address, a plain machine name (`http://scada-mint:8080`) or a `.local` name. Another name gets an error, so a web page can't reach riotdash through a look-alike domain. To use a full name on your network, add it to `http.allowedHosts` in `config.json`.
- **Removed logins and password resets:** they take effect at once, also for open MQTT connections. Moving a controller to another customer stops its live data for the old customer immediately.

## What customers see on a well page

- the well's live panels (plunger lift, optimizer trend, pressures and so on)
- **Advisor and cycle history:**
  - the Advisor's current findings
  - cycles and gas per day
  - arrival results and velocity for the last 14 days
  - the latest cycles

  This panel is added to every optimizer well's page, also to pages built from a model template. Pages built before this version get it with **Rebuild page**.
- The ⚙ Settings button opens the optimizer settings read only.

Customers may rearrange their pages and add pages of their own. They can't move a page to another customer or controller. **Rebuild page** on your side replaces their edits on that page.

Imported well history (wells with no controller) stays on your Cycles page; customers don't see it.

## Where it's kept

- `data/customers.json`: customers and their subdomains
- `config.json`, `auth.users`: logins. A customer login has `"role": "customer", "customer": "<id>"`.
- `data/sessions.json`: signed-in sessions
- `data/riots.json`: which customer each controller belongs to
