// HTML pages of the mock CRM. Plain HTML and small inline scripts.

const layout = (title: string, body: string, head = '') => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title} - Mock CRM</title>${head}
<style>
body{font-family:system-ui,sans-serif;margin:24px;max-width:900px}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:4px 8px;text-align:left}
label{display:block;margin:8px 0}input{padding:4px}button{padding:4px 12px;margin:4px 0}
.err{color:#b00}
</style></head><body>${body}</body></html>`;

export const loginPage = () =>
  layout(
    'Sign in',
    `<h1>Sign in</h1>
<form id="f">
<label>Username <input name="username" id="username" autocomplete="username"></label>
<label>Password <input name="password" id="password" type="password" autocomplete="current-password"></label>
<button type="submit">Sign in</button>
<p id="err" class="err" role="alert"></p>
</form>
<script>
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: document.getElementById('username').value, password: document.getElementById('password').value }) });
  const j = await r.json();
  if (!r.ok) { document.getElementById('err').textContent = 'Wrong username or password'; return; }
  const next = new URLSearchParams(location.search).get('next');
  location.href = j.next === '/contacts' && next ? next : j.next;
});
</script>`,
  );

export const challengePage = (code: string) =>
  layout(
    'Security check',
    `<h1>Security check</h1>
<p>Please prove you are a person. Type these letters backwards: <strong id="puzzle">${code}</strong></p>
<form id="f">
<label>Answer <input name="answer" id="answer" autocomplete="off"></label>
<button type="submit">Verify</button>
<p id="err" class="err" role="alert"></p>
</form>
<script>
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = await fetch('/api/challenge', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ answer: document.getElementById('answer').value }) });
  const j = await r.json();
  if (!r.ok) { document.getElementById('err').textContent = 'Wrong answer'; return; }
  location.href = j.next;
});
</script>`,
  );

export const otpPage = () =>
  layout(
    'One-time code',
    `<h1>Enter your one-time code</h1>
<form id="f">
<label>One-time code <input name="code" id="code" autocomplete="one-time-code" inputmode="numeric"></label>
<button type="submit">Verify code</button>
<p id="err" class="err" role="alert"></p>
</form>
<script>
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = await fetch('/api/otp', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: document.getElementById('code').value }) });
  const j = await r.json();
  if (!r.ok) { document.getElementById('err').textContent = 'Wrong code'; return; }
  location.href = j.next;
});
</script>`,
  );

const api = `
const csrf = document.querySelector('meta[name="csrf-token"]').content;
async function api(path, init = {}) {
  const r = await fetch(path, { ...init, headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, ...(init.headers || {}) } });
  if (r.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); throw new Error('unauthorized'); }
  return r;
}
fetch('/track').catch(() => {});
api('/api/session-token').then(r => r.json()).then(t => { sessionStorage.setItem('access', t.access); }).catch(() => {});
`;

export const contactsPage = (csrf: string) =>
  layout(
    'Contacts',
    `<h1>Contacts</h1>
<p><a href="/contacts/new">New contact</a></p>
<form id="search"><label>Search <input id="q" name="q" type="search"></label><button type="submit">Search</button></form>
<form id="filter"><label>Updated since <input id="since" name="updatedSince" type="date"></label><button type="submit">Apply</button></form>
<p id="summary" role="status"></p>
<table><thead><tr><th>Name</th><th>Email</th><th>Company</th><th>Updated</th></tr></thead><tbody id="rows"></tbody></table>
<p><button id="prev" type="button">Previous</button> <span id="pageinfo"></span> <button id="next" type="button">Next</button></p>
<script>${api}
const st = { q: '', updatedSince: '', page: 1, totalPages: 1 };
async function load() {
  const p = new URLSearchParams();
  if (st.updatedSince) p.set('updatedSince', st.updatedSince);
  if (st.q) p.set('q', st.q);
  p.set('page', String(st.page));
  const r = await api('/api/contacts?' + p.toString());
  const j = await r.json();
  if (!r.ok) { document.getElementById('summary').textContent = 'Error: ' + (j.error || r.status); return; }
  const items = j.items || j.data || [];
  st.totalPages = j.totalPages || 1;
  document.getElementById('rows').innerHTML = items.map(c => '<tr><td>' + c.name + '</td><td>' + c.email + '</td><td>' + c.company + '</td><td>' + c.updatedAt.slice(0,10) + '</td></tr>').join('');
  document.getElementById('summary').textContent = (j.total ?? items.length) + ' contacts';
  document.getElementById('pageinfo').textContent = 'Page ' + st.page + ' of ' + st.totalPages;
}
document.getElementById('search').addEventListener('submit', e => { e.preventDefault(); st.q = document.getElementById('q').value; st.page = 1; load(); });
document.getElementById('filter').addEventListener('submit', e => { e.preventDefault(); st.updatedSince = document.getElementById('since').value; st.page = 1; load(); });
document.getElementById('next').addEventListener('click', () => { if (st.page < st.totalPages) { st.page++; load(); } });
document.getElementById('prev').addEventListener('click', () => { if (st.page > 1) { st.page--; load(); } });
api('/api/me');
load();
</script>`,
    `<meta name="csrf-token" content="${csrf}">`,
  );

export const newContactPage = (csrf: string, apiPath = '/api/contacts') =>
  layout(
    'New contact',
    `<h1>New contact</h1>
<form id="f">
<label>Name <input id="name" name="name"></label>
<label>Email <input id="email" name="email" type="email"></label>
<label>Company <input id="company" name="company"></label>
<button type="submit">Save</button>
</form>
<p id="result" role="status"></p>
<p><a href="/contacts">Back to contacts</a></p>
<script>${api}
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = { name: document.getElementById('name').value, email: document.getElementById('email').value, company: document.getElementById('company').value };
  const r = await api('${apiPath}', { method: 'POST', body: JSON.stringify(body) });
  const j = await r.json();
  document.getElementById('result').textContent = r.ok ? 'Saved contact #' + j.id : 'Error: ' + j.error;
});
</script>`,
    `<meta name="csrf-token" content="${csrf}">`,
  );

export const blockPage = () =>
  layout(
    'Access denied',
    `<h1>Access denied</h1><p id="block-reason">Automated traffic detected. Your request was blocked.</p>`,
  );
