const $=id=>document.getElementById(id);
let token=sessionStorage.getItem("sm_customer_token")||"";
let latestKey="";
async function api(path,options={}) {
 const headers={...(options.headers||{})};
 if(token) headers.Authorization="Bearer "+token;
 if(options.body) headers["Content-Type"]="application/json";
 const response=await fetch(path,{...options,headers});
 const data=await response.json().catch(()=>({}));
 if(!response.ok) throw new Error(data.error||"Request failed.");
 return data;
}
function authMode(mode){
 $("registerForm").classList.toggle("hidden",mode!=="register");
 $("loginForm").classList.toggle("hidden",mode!=="login");
 $("authTitle").textContent=mode==="register"?"Create your workspace":"Sign in to your workspace";
 $("showRegister").classList.toggle("secondary",mode!=="register");
 $("showLogin").classList.toggle("secondary",mode!=="login");
}
function showAuth(){ $("authPanel").classList.remove("hidden"); $("appPanel").classList.add("hidden"); }
function showApp(){ $("authPanel").classList.add("hidden"); $("appPanel").classList.remove("hidden"); }
function esc(v){return String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
async function refresh(){
 const [me,dash,keys,domains,logs,contacts,campaigns]=await Promise.all([
  api("/api/v2/me"),api("/api/v2/dashboard"),api("/api/v2/keys"),api("/api/v2/domains"),api("/api/v2/logs"),api("/api/v2/contacts"),api("/api/v2/campaigns")
 ]);
 $("workspaceInfo").textContent=me.workspace.name+" · "+me.user.email;
 $("accepted").textContent=dash.stats.accepted||0;
 $("failed").textContent=dash.stats.failed||0;
 $("keyCount").textContent=dash.activeKeys;
 $("domainCount").textContent=dash.verifiedDomains;
 $("planInfo").textContent="Plan: "+dash.stats.plan+" · Free plan includes "+dash.limits.freeDailyEmails+" accepted sends per day.";
 $("keyList").innerHTML=keys.keys.map(k=>'<div class="item"><b>'+esc(k.name)+'</b><div class="muted">'+esc(k.prefix)+'•••••• · Last used: '+esc(k.last_used_at||"Never")+'</div><button class="secondary" data-revoke="'+k.id+'" style="margin-top:7px">Revoke</button></div>').join("")||'<p class="muted">No API keys yet.</p>';
 $("domainList").innerHTML=domains.domains.map(d=>'<div class="item"><b>'+esc(d.domain)+'</b> '+(d.verified?'<span class="tag">Verified</span>':'<span class="tag" style="background:#4a3520;color:#ffda9a">Pending DNS</span>')+'<div class="muted">TXT host: _sandeep-mail.'+esc(d.domain)+'</div><div class="code">'+esc(d.verification_token)+'</div>'+(d.verified?'':'<button class="secondary" data-verify="'+d.id+'" style="margin-top:8px">Check DNS record</button>')+'</div>').join("")||'<p class="muted">Add a domain to begin verification.</p>';
 $("contactList").innerHTML=contacts.contacts.map(c=>'<div class="item"><b>'+esc(c.email)+'</b><div class="muted">'+esc(c.first_name||"")+' '+esc(c.last_name||"")+' · '+esc(c.status)+'</div>'+(c.status==="subscribed"?'<button class="secondary" data-unsubscribe-contact="'+c.id+'" style="margin-top:7px">Unsubscribe</button>':'')+'</div>').join("")||'<p class="muted">No contacts yet.</p>';
 $("campaignList").innerHTML='<h3>Campaign history</h3>'+campaigns.campaigns.map(c=>'<div class="item"><b>'+esc(c.name)+'</b><div class="muted">'+esc(c.subject)+' · '+esc(c.status)+' · '+esc(c.sent_count)+' sent / '+esc(c.failed_count)+' failed of '+esc(c.recipient_count)+'</div></div>').join("")||'<p class="muted">No campaigns yet.</p>';
 $("logs").innerHTML=logs.logs.map(l=>'<div class="item"><b>'+esc(l.subject)+'</b><div class="muted">'+esc(l.recipient)+' · '+esc(l.sender)+' · '+esc(l.status)+' · '+esc(l.created_at)+'</div></div>').join("")||'<p class="muted">No sending activity yet.</p>';
}
$("showRegister").onclick=()=>authMode("register");
$("showLogin").onclick=()=>authMode("login");
$("registerForm").onsubmit=async e=>{
 e.preventDefault();const data=Object.fromEntries(new FormData(e.currentTarget).entries());
 $("registerMessage").textContent="Creating account…";
 try{const r=await api("/api/v2/auth/register",{method:"POST",body:JSON.stringify(data)});$("registerMessage").textContent=r.message;authMode("login");}
 catch(err){$("registerMessage").textContent=err.message;}
};
$("loginForm").onsubmit=async e=>{
 e.preventDefault();const data=Object.fromEntries(new FormData(e.currentTarget).entries());
 $("loginMessage").textContent="Signing in…";
 try{const r=await api("/api/v2/auth/login",{method:"POST",body:JSON.stringify(data)});token=r.token;sessionStorage.setItem("sm_customer_token",token);showApp();await refresh();}
 catch(err){$("loginMessage").textContent=err.message;}
};
$("forgotBtn").onclick=async()=>{
 const email=$("loginForm").elements.namedItem("email").value.trim();
 if(!email){$("loginMessage").textContent="Enter your account email first.";return;}
 try{const r=await api("/api/v2/auth/forgot-password",{method:"POST",body:JSON.stringify({email})});$("loginMessage").textContent=r.message;}
 catch(err){$("loginMessage").textContent=err.message;}
};
$("resendVerifyBtn").onclick=async()=>{
 const email=$("loginForm").elements.namedItem("email").value.trim();
 if(!email){$("loginMessage").textContent="Enter your account email first.";return;}
 try{const r=await api("/api/v2/auth/resend-verification",{method:"POST",body:JSON.stringify({email})});$("loginMessage").textContent=r.message;}
 catch(err){$("loginMessage").textContent=err.message;}
};
$("resetForm").onsubmit=async e=>{
 e.preventDefault();const password=new FormData(e.currentTarget).get("password");
 const resetToken=new URLSearchParams(location.search).get("reset")||"";
 try{const r=await api("/api/v2/auth/reset-password",{method:"POST",body:JSON.stringify({token:resetToken,password})});$("resetMessage").textContent=r.message;history.replaceState(null,"",location.pathname);$("resetForm").classList.add("hidden");authMode("login");}
 catch(err){$("resetMessage").textContent=err.message;}
};
$("contactForm").onsubmit=async e=>{
 e.preventDefault();const data=Object.fromEntries(new FormData(e.currentTarget).entries());data.consent=data.consent==="on";
 try{await api("/api/v2/contacts",{method:"POST",body:JSON.stringify(data)});$("contactMessage").textContent="Contact added.";e.currentTarget.reset();await refresh();}
 catch(err){$("contactMessage").textContent=err.message;}
};
$("campaignForm").onsubmit=async e=>{
 e.preventDefault();const data=Object.fromEntries(new FormData(e.currentTarget).entries());data.confirm=data.confirm==="on";
 try{const r=await api("/api/v2/campaigns",{method:"POST",body:JSON.stringify(data)});$("campaignMessage").textContent=r.message+" Recipients: "+r.recipientCount+".";e.currentTarget.reset();await refresh();}
 catch(err){$("campaignMessage").textContent=err.message;}
};
$("logout").onclick=()=>{token="";sessionStorage.removeItem("sm_customer_token");showAuth();};
$("keyForm").onsubmit=async e=>{
 e.preventDefault();const data=Object.fromEntries(new FormData(e.currentTarget).entries());
 try{const r=await api("/api/v2/keys",{method:"POST",body:JSON.stringify(data)});latestKey=r.apiKey;$("keyValue").textContent=latestKey;$("newKey").classList.remove("hidden");$("keyMessage").textContent="API key created.";e.currentTarget.reset();await refresh();}
 catch(err){$("keyMessage").textContent=err.message;}
};
$("copyKey").onclick=async()=>{try{await navigator.clipboard.writeText(latestKey);$("keyMessage").textContent="Copied. Store it securely."; }catch{$("keyMessage").textContent="Clipboard unavailable; select and copy the key."; }};
$("domainForm").onsubmit=async e=>{
 e.preventDefault();const data=Object.fromEntries(new FormData(e.currentTarget).entries());
 try{const r=await api("/api/v2/domains",{method:"POST",body:JSON.stringify(data)});$("domainMessage").textContent="Add this TXT record at your DNS provider: "+r.record.host+" = "+r.record.value;e.currentTarget.reset();await refresh();}
 catch(err){$("domainMessage").textContent=err.message;}
};
document.addEventListener("click",async e=>{
 const revoke=e.target.dataset.revoke;
 const verify=e.target.dataset.verify;
  const unsubscribeContact=e.target.dataset.unsubscribeContact;
  if(unsubscribeContact){if(!confirm("Unsubscribe this contact from your workspace?"))return;await api("/api/v2/contacts/"+unsubscribeContact,{method:"DELETE"});await refresh();return;}

 try{
  if(revoke){if(!confirm("Revoke this API key?"))return;await api("/api/v2/keys/"+revoke,{method:"DELETE"});await refresh();}
  if(verify){const r=await api("/api/v2/domains/"+verify+"/verify",{method:"POST",body:JSON.stringify({})});$("domainMessage").textContent=r.verified?"Domain ownership verified.":"DNS record not found yet.";await refresh();}
 }catch(err){$("domainMessage").textContent=err.message;}
});
(async()=>{const resetToken=new URLSearchParams(location.search).get("reset");if(resetToken){showAuth();$("registerForm").classList.add("hidden");$("loginForm").classList.add("hidden");$("resetForm").classList.remove("hidden");$("authTitle").textContent="Choose a new password";return;}if(!token){showAuth();return;}try{showApp();await refresh();}catch{token="";sessionStorage.removeItem("sm_customer_token");showAuth();}})();
