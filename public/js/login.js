// Login page: posts to /api/login, which sets the session cookie, then goes back to the page asked for.
(function () {
  const $ = (s) => document.querySelector(s);
  try { document.documentElement.dataset.theme = JSON.parse(localStorage.getItem('mqttdash.theme') || '"dark"'); } catch { /* default */ }
  fetch('/api/login').then((r) => r.json()).then((j) => {
    if (j.customer) { $('#who').textContent = j.customer.name; document.title = j.customer.name + ' · riotdash'; }
  }).catch(() => {});
  const next = (() => { const n = new URLSearchParams(location.search).get('next') || '/'; return n.startsWith('/') && !n.startsWith('//') ? n : '/'; })();
  $('#form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#go').disabled = true; $('#msg').textContent = '';
    try {
      const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: $('#user').value.trim(), password: $('#pass').value }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) { location.href = next; return; }
      $('#msg').textContent = j.error || 'Could not sign in';
      $('#pass').value = ''; $('#pass').focus();
    } catch { $('#msg').textContent = 'Could not reach the server'; }
    $('#go').disabled = false;
  });
})();
