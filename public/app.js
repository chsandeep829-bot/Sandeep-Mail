const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem('sm_token') || '';
let toastTimer;
let logPage = 1;
let logSearchTimer;
function notify(message) {
  const el = $('toast'); el.textContent = message; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}
async function api(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (options.body && !(options.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, { ...options, headers });
  if (response.status === 401) { logout(); throw new Error('Session expired. Please sign in again.'); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Request failed.');
  return data;
}
function showApp() {
  $('loginView').classList.add('hidden'); $('appView').classList.remove('hidden');
}
function showLogin() {
  $('appView').classList.add('hidden'); $('loginView').classList.remove('hidden');
}
function logout() { token = ''; sessionStorage.removeItem('sm_token'); showLogin(); }
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
}
function dateLabel(value) {
  if (!value) return '—';
  const d = new Date(value.replace(' ', 'T') + (value.includes('Z') ? '' : 'Z'));
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString();
}
function statusBadge(status) {
  const styles = { sent: 'sent', failed: 'failed' };
  const labels = { sent: 'Accepted', failed: 'Request failed' };
  return '<span class="status ' + (styles[status] || 'pending') + '">' + escapeHtml(labels[status] || status || 'Unknown') + '</span>';
}
function deliveryBadge(status) {
  const styles = { delivered:'delivered', bounced:'failed', failed:'failed', delayed:'delayed', held:'held', pending:'pending' };
  const labels = { delivered:'Delivered', bounced:'Bounced', failed:'Delivery failed', delayed:'Delayed', held:'Held', pending:'Awaiting event' };
  return '<span class="status ' + (styles[status] || 'pending') + '">' + escapeHtml(labels[status] || status || 'Awaiting event') + '</span>';
}
function navigate(page) {
  document.querySelectorAll('.page').forEach(el => el.classList.add('hidden'));
  $(page + 'Page').classList.remove('hidden');
  document.querySelectorAll('.nav-link').forEach(el => el.classList.toggle('active', el.dataset.page === page));
  $('pageTitle').textContent = ({overview:'Overview',compose:'Compose email',contacts:'Contacts',campaigns:'Campaigns',templates:'Templates',logs:'Email activity',keys:'API keys'})[page];
  if (page === 'logs') loadLogs();
  if (page === 'contacts') loadContacts();
  if (page === 'campaigns') loadCampaigns();
  if (page === 'templates') loadTemplates();
  if (page === 'keys') loadKeys();
}
async function loadDashboard() {
  const data = await api('/api/dashboard');
  $('totalCount').textContent = data.stats.total;
  $('sentCount').textContent = data.stats.sent;
  $('failedCount').textContent = data.stats.failed;
  $('postalNotice').classList.toggle('hidden', data.emailProviderConfigured);
  const rows = data.recent.map(row => '<tr><td>' + escapeHtml(row.recipient) + '</td><td>' + escapeHtml(row.subject) + '</td><td>' + statusBadge(row.status) + '</td><td>' + escapeHtml(dateLabel(row.created_at)) + '</td></tr>').join('');
  $('recentRows').innerHTML = rows || '<tr><td colspan="4">No activity yet.</td></tr>';
}
async function loadLogs() {
  const q = $('logSearch').value.trim();
  const status = $('logStatus').value;
  const deliveryStatus = $('logDeliveryStatus').value;
  const params = new URLSearchParams({page:String(logPage),limit:'20',q,status,deliveryStatus});
  const data = await api('/api/logs?' + params.toString());
  const rows = data.rows.map(row => '<tr><td>' + escapeHtml(row.recipient) + '</td><td>' + escapeHtml(row.sender) + '</td><td>' + escapeHtml(row.subject) + '</td><td>' + statusBadge(row.status) + '</td><td>' + deliveryBadge(row.delivery_status) + '</td><td>' + escapeHtml(row.delivery_details || row.error || row.postal_message_id || '—') + '</td><td>' + escapeHtml(dateLabel(row.created_at)) + '</td></tr>').join('');
  $('logRows').innerHTML = rows || '<tr><td colspan="7">No matching activity.</td></tr>';
  const p = data.pagination;
  $('logPageInfo').textContent = p.total ? 'Page ' + p.page + ' of ' + p.pages + ' · ' + p.total + ' records' : 'No records';
  $('logPrev').disabled = !p.hasPrevious;
  $('logNext').disabled = !p.hasNext;
}
async function loadKeys() {
  const data = await api('/api/keys');
  $('apiKeyList').innerHTML = data.keys.map(key => '<article class="key-card"><div><b>' + escapeHtml(key.name) + '</b><p>' + escapeHtml(key.prefix) + '••••••••</p><small>Created ' + escapeHtml(dateLabel(key.created_at)) + ' · Last used ' + escapeHtml(dateLabel(key.last_used_at)) + '</small></div><button class="revoke-key" data-revoke-key="' + key.id + '">Revoke</button></article>').join('') || '<p class="muted">No active API keys. Create one to connect an app or website.</p>';
}
async function loadContacts() {
  const q = $('contactSearch').value.trim();
  const data = await api('/api/contacts' + (q ? '?q=' + encodeURIComponent(q) : ''));
  $('contactRows').innerHTML = data.contacts.map(contact => '<tr><td>' + escapeHtml(contact.email) + '</td><td>' + escapeHtml([contact.first_name,contact.last_name].filter(Boolean).join(' ')) + '</td><td>' + escapeHtml(contact.status) + '</td><td>' + escapeHtml(dateLabel(contact.created_at)) + '</td><td>' + (contact.status === 'subscribed' ? '<button class="revoke-key" data-unsubscribe-contact="' + contact.id + '">Unsubscribe</button>' : '—') + '</td></tr>').join('') || '<tr><td colspan="5">No contacts found.</td></tr>';
}
async function loadCampaigns() {
 const data=await api('/api/campaigns');
 $('campaignRows').innerHTML=data.campaigns.map(c=>'<tr><td>'+escapeHtml(c.name)+'</td><td>'+escapeHtml(c.subject)+'</td><td>'+escapeHtml(c.status)+'</td><td>'+escapeHtml(c.recipient_count)+'</td><td>'+escapeHtml(c.sent_count)+'</td><td>'+escapeHtml(c.failed_count)+'</td><td>'+escapeHtml(dateLabel(c.created_at))+'</td></tr>').join('')||'<tr><td colspan="7">No campaigns yet.</td></tr>';
}
async function loadTemplates() {
  const data = await api('/api/templates');
  $('templateList').innerHTML = data.templates.map(t => '<article class="template-card"><h4>' + escapeHtml(t.name) + '</h4><p>' + escapeHtml(t.subject) + '</p><div class="template-actions"><button class="secondary" data-use-template="' + t.id + '">Use template</button><button data-delete-template="' + t.id + '">Delete</button></div></article>').join('') || '<p class="muted">No templates saved yet.</p>';
}
function showAuthForm(name) {
  ['loginForm','registerForm','forgotForm','resetForm'].forEach(id => $(id).classList.toggle('hidden', id !== name));
  $('loginError').textContent = '';
}
$('showRegister').addEventListener('click', () => showAuthForm('registerForm'));
$('showForgot').addEventListener('click', () => showAuthForm('forgotForm'));
$('backToLoginFromRegister').addEventListener('click', () => showAuthForm('loginForm'));
$('backToLoginFromForgot').addEventListener('click', () => showAuthForm('loginForm'));
$('registerForm').addEventListener('submit', async event => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  $('registerMessage').textContent = 'Creating your account…';
  try {
    const response = await fetch('/api/v2/auth/register', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.fromEntries(form.entries()))});
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Registration failed.');
    $('registerMessage').textContent = data.message || 'Account created. Check your email to verify it, then sign in.';
    event.currentTarget.reset();
  } catch (error) { $('registerMessage').textContent = error.message; }
});
$('forgotForm').addEventListener('submit', async event => {
  event.preventDefault();
  const email = new FormData(event.currentTarget).get('email');
  $('forgotMessage').textContent = 'Requesting reset link…';
  try {
    const response = await fetch('/api/v2/auth/forgot-password', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email})});
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Could not request password reset.');
    $('forgotMessage').textContent = data.message || 'If the account exists, a reset link will be sent.';
  } catch (error) { $('forgotMessage').textContent = error.message; }
});
$('resetForm').addEventListener('submit', async event => {
  event.preventDefault();
  const password = new FormData(event.currentTarget).get('password');
  const resetToken = new URLSearchParams(location.search).get('reset') || '';
  if (!resetToken) { $('resetMessage').textContent = 'Reset link is missing or invalid. Request a new one.'; return; }
  try {
    const response = await fetch('/api/v2/auth/reset-password', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:resetToken,password})});
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Password reset failed.');
    $('resetMessage').textContent = data.message || 'Password updated. You can now sign in.';
    history.replaceState(null, '', location.pathname);
    event.currentTarget.reset();
    setTimeout(() => showAuthForm('loginForm'), 1200);
  } catch (error) { $('resetMessage').textContent = error.message; }
});
$('loginForm').addEventListener('submit', async event => {
  event.preventDefault(); $('loginError').textContent = '';
  const form = new FormData(event.currentTarget);
  try {
    const data = await api('/api/auth/login', { method:'POST', body:JSON.stringify({email:form.get('email'),password:form.get('password')}) });
    if (data.role === 'customer') {
      sessionStorage.removeItem('sm_token');
      sessionStorage.setItem('sm_customer_token', data.token);
      location.replace('/portal.html');
      return;
    }
    token = data.token;
    sessionStorage.removeItem('sm_customer_token');
    sessionStorage.setItem('sm_token', token);
    $('adminEmail').textContent = data.user.email; showApp(); await loadDashboard();
  } catch (error) { $('loginError').textContent = error.message; }
});
$('logoutBtn').addEventListener('click', logout);
$('createKeyBtn').addEventListener('click', async () => {
  const name = prompt('Give this API key a name, such as Website Production:');
  if (!name || !name.trim()) return;
  try {
    const result = await api('/api/keys', {method:'POST', body:JSON.stringify({name:name.trim()})});
    $('newKeyValue').textContent = result.apiKey;
    $('newKeyPanel').classList.remove('hidden');
    await loadKeys();
    notify('API key created. Copy it now; it will not be shown again.');
  } catch(error) { notify(error.message); }
});
$('copyKeyBtn').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('newKeyValue').textContent); notify('API key copied.'); }
  catch { notify('Clipboard unavailable. Select and copy the key manually.'); }
});
$('apiKeyList').addEventListener('click', async event => {
  const id = event.target.dataset.revokeKey;
  if (!id || !confirm('Revoke this API key? Any application using it will stop sending email.')) return;
  try { await api('/api/keys/' + id, {method:'DELETE'}); await loadKeys(); notify('API key revoked.'); }
  catch(error) { notify(error.message); }
});
document.querySelectorAll('.nav-link').forEach(button => button.addEventListener('click', () => navigate(button.dataset.page)));
document.querySelectorAll('[data-go]').forEach(button => button.addEventListener('click', () => navigate(button.dataset.go)));
$('logSearch').addEventListener('input', () => {
  clearTimeout(logSearchTimer);
  logSearchTimer = setTimeout(() => { logPage = 1; loadLogs().catch(error => notify(error.message)); }, 300);
});
$('logStatus').addEventListener('change', () => { logPage = 1; loadLogs().catch(error => notify(error.message)); });
$('logDeliveryStatus').addEventListener('change', () => { logPage = 1; loadLogs().catch(error => notify(error.message)); });
$('logPrev').addEventListener('click', () => { if (logPage > 1) { logPage--; loadLogs().catch(error => notify(error.message)); } });
$('logNext').addEventListener('click', () => { logPage++; loadLogs().catch(error => notify(error.message)); });

$('sendForm').addEventListener('submit', async event => {
  event.preventDefault(); const form = new FormData(event.currentTarget);
  $('sendMessage').textContent = 'Sending…';
  try {
    const result = await api('/api/send', {method:'POST',body:JSON.stringify(Object.fromEntries(form.entries()))});
    $('sendMessage').textContent = result.message; event.currentTarget.reset(); notify('Brevo accepted the email request.'); await loadDashboard();
  } catch(error) { $('sendMessage').textContent = error.message; }
});
$('campaignForm').addEventListener('submit',async event=>{
 event.preventDefault();
 const form=new FormData(event.currentTarget);
 const body=Object.fromEntries(form.entries()); body.confirm=form.get('confirm')==='on';
 $('campaignMessage').textContent='Sending campaign…';
 try {
  const result=await api('/api/campaigns',{method:'POST',body:JSON.stringify(body)});
  $('campaignMessage').textContent='Accepted: '+result.sent+' · Failed: '+result.failed+' · Recipients: '+result.recipientCount;
  event.currentTarget.reset(); await loadCampaigns(); await loadDashboard();
  notify('Campaign processing finished for this batch.');
 } catch(error) { $('campaignMessage').textContent=error.message; }
});
$('contactForm').addEventListener('submit', async event => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const body = Object.fromEntries(form.entries());
  body.consent = form.get('consent') === 'on';
  $('contactMessage').textContent = 'Adding…';
  try {
    await api('/api/contacts', {method:'POST', body:JSON.stringify(body)});
    event.currentTarget.reset();
    $('contactMessage').textContent = 'Contact added.';
    await loadContacts();
    notify('Contact added to your audience.');
  } catch(error) { $('contactMessage').textContent = error.message; }
});
let contactSearchTimer;
$('contactSearch').addEventListener('input', () => {
  clearTimeout(contactSearchTimer);
  contactSearchTimer = setTimeout(() => loadContacts().catch(error => notify(error.message)), 250);
});
$('contactRows').addEventListener('click', async event => {
  const id = event.target.dataset.unsubscribeContact;
  if (!id || !confirm('Unsubscribe this contact?')) return;
  try {
    await api('/api/contacts/' + id, {method:'DELETE'});
    await loadContacts();
    notify('Contact unsubscribed.');
  } catch(error) { notify(error.message); }
});
$('templateForm').addEventListener('submit', async event => {
  event.preventDefault(); const form = new FormData(event.currentTarget);
  try {
    await api('/api/templates',{method:'POST',body:JSON.stringify(Object.fromEntries(form.entries()))});
    event.currentTarget.reset(); $('templateMessage').textContent = 'Template saved.'; await loadTemplates();
  } catch(error) { $('templateMessage').textContent = error.message; }
});
$('templateList').addEventListener('click', async event => {
  const useId = event.target.dataset.useTemplate;
  if (useId) {
    try {
      const data = await api('/api/templates');
      const template = data.templates.find(item => String(item.id) === String(useId));
      if (!template) throw new Error('Template not found.');
      const variables = [...new Set((template.subject + '\n' + template.html).match(/{{\s*[a-zA-Z0-9_.-]+\s*}}/g) || [])];
      const values = {};
      for (const marker of variables) {
        const key = marker.slice(2, -2).trim();
        const value = prompt('Enter a value for ' + key + ':', '');
        if (value === null) return;
        values[key] = value;
      }
      const replaceVariables = input => input.replace(/{{\s*([a-zA-Z0-9_.-]+)\s*}}/g, (_match, key) => escapeHtml(values[key] ?? ''));
      $('sendForm').elements.namedItem('subject').value = replaceVariables(template.subject);
      $('sendForm').elements.namedItem('html').value = replaceVariables(template.html);
      $('sendForm').elements.namedItem('text').value = '';
      navigate('compose');
      notify('Template loaded. Add a recipient and review before sending.');
    } catch (error) { notify(error.message); }
    return;
  }
  const id = event.target.dataset.deleteTemplate;
  if (!id || !confirm('Delete this saved template?')) return;
  try { await api('/api/templates/' + id,{method:'DELETE'}); await loadTemplates(); notify('Template deleted.'); }
  catch(error) { notify(error.message); }
});
$('year').textContent = new Date().getFullYear();
(async function init() {
  if (new URLSearchParams(location.search).has('reset')) { showLogin(); showAuthForm('resetForm'); return; }
  if (sessionStorage.getItem('sm_customer_token')) return location.replace('/portal.html');
  if (!token) return showLogin();
  try { const me = await api('/api/auth/me'); $('adminEmail').textContent = me.user.email; showApp(); await loadDashboard(); }
  catch { showLogin(); }
})();
