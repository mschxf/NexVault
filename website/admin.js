import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, GoogleAuthProvider, signInWithRedirect, signOut } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
const config=window.NEXVAULT_CONFIG||{}, firebaseConfig=config.firebase||{}, apiBase=(config.apiBase||"https://api.nexvault.cc").replace(/\/$/,"");
const $=id=>document.getElementById(id); let auth,user;
const app=initializeApp(firebaseConfig); auth=getAuth(app);
function say(id,value,error=false){const el=$(id);el.textContent=value;el.classList.toggle("error",error);}
async function api(path,options={}){const token=await user.getIdToken(true);const response=await fetch(apiBase+path,{...options,headers:{Authorization:"Bearer "+token,"Content-Type":"application/json",...(options.headers||{})}});const data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(data.error||"Request failed ("+response.status+")");return data;}
function bytes(value){let n=Number(value)||0;const units=["B","KB","MB","GB","TB"];let i=0;while(n>=1024&&i<units.length-1){n/=1024;i++;}return n.toFixed(i?2:0)+" "+units[i];}
async function load(){if(!user)return;try{say("status","Loading analytics…");const d=await api("/api/v1/admin/analytics");$("users").textContent=Number(d.users?.known_users||0).toLocaleString();$("files").textContent=Number(d.storage?.file_count||0).toLocaleString();$("storage").textContent=bytes(d.storage?.storage_bytes);$("uploads").textContent=Number(d.storage?.uploaded_count||0).toLocaleString();$("requests").textContent=Number(d.activity?.requests||0).toLocaleString();$("requests-sub").textContent=Number(d.activity?.requests_24h||0).toLocaleString()+" in the last 24 hours · "+Number(d.activity?.active_users||0)+" active users";$("errors").textContent=Number(d.errors?.error_count||0).toLocaleString();
const popular=$("popular");popular.replaceChildren();for(const item of d.popular_events||[]){const row=document.createElement("div");row.className="row";const name=document.createElement("span");name.textContent=item.event_name;const count=document.createElement("b");count.textContent=Number(item.total).toLocaleString();row.append(name,count);popular.append(row);}if(!popular.children.length)popular.textContent="No activity recorded yet.";
const recent=$("recent");recent.replaceChildren();for(const item of d.recent_events||[]){const tr=document.createElement("tr");for(const value of [item.event_name,(item.method?item.method+" ":"")+item.route,String(item.status_code),new Date(Number(item.created_at)).toLocaleString()]){const td=document.createElement("td");td.textContent=value;tr.append(td);}recent.append(tr);}if(!recent.children.length){const tr=document.createElement("tr"),td=document.createElement("td");td.colSpan=4;td.textContent="No events yet.";tr.append(td);recent.append(tr);}say("status","Updated "+new Date(d.generated_at).toLocaleTimeString());}catch(e){$("dashboard").hidden=true;$("login").hidden=false;say("login-message",e.message,true);}}
$("google-login").addEventListener("click",async()=>{const p=new GoogleAuthProvider();p.setCustomParameters({prompt:"select_account"});await signInWithRedirect(auth,p);});
$("email-form").addEventListener("submit",async e=>{e.preventDefault();try{await signInWithEmailAndPassword(auth,$("email").value.trim(),$("password").value);}catch(err){say("login-message",err.message,true);}});
$("sign-out").addEventListener("click",()=>signOut(auth));$("refresh").addEventListener("click",load);
onAuthStateChanged(auth,async next=>{user=next;$("login").hidden=!!user;$("dashboard").hidden=true;$("sign-out").hidden=!user;$("admin-email").textContent=user?.email||"";if(user){$("dashboard").hidden=false;await load();await loadSupport();}});

let selectedConversation=null;
async function loadSupport(){
 if(!user)return;
 try{
  const d=await api("/api/v1/admin/support/conversations");
  const list=$("support-list");list.replaceChildren();
  for(const c of d.conversations||[]){
   const b=document.createElement("button");b.className="support-item"+(selectedConversation===c.id?" active":"");
   const title=document.createElement("strong");title.textContent=c.sender_email;
   const subject=document.createElement("span");subject.textContent=c.subject||"(no subject)";
   const meta=document.createElement("small");meta.textContent=c.status.toUpperCase()+" · "+new Date(Number(c.updated_at)).toLocaleString();
   b.append(title,subject,meta);b.addEventListener("click",()=>openConversation(c.id));list.append(b);
  }
  if(!list.children.length)list.textContent="No support emails yet.";
 }catch(e){$("support-list").textContent=e.message;}
}
async function openConversation(id){
 selectedConversation=id;
 try{
  const d=await api("/api/v1/admin/support/conversations/"+encodeURIComponent(id));
  $("support-subject").textContent=d.conversation.subject+" — "+d.conversation.sender_email;
  $("support-status").value=d.conversation.status;
  const box=$("support-messages");box.replaceChildren();
  for(const m of d.messages||[]){
   const item=document.createElement("article");item.className="support-message "+m.direction;
   const head=document.createElement("small");head.textContent=(m.direction==="inbound"?"FROM ":"SENT BY ADMIN · ")+(m.direction==="inbound"?m.from_email:(m.sent_by_uid||"admin"))+" · "+new Date(Number(m.created_at)).toLocaleString();
   const body=document.createElement("p");body.textContent=m.text_body||"(No plain-text content)";
   item.append(head,body);box.append(item);
  }
  $("support-reply").hidden=false;
  await loadSupport();
 }catch(e){say("support-status-message",e.message,true);}
}
$("support-refresh").addEventListener("click",loadSupport);
$("support-reply").addEventListener("submit",async e=>{
 e.preventDefault();if(!selectedConversation)return;
 const button=e.submitter;button.disabled=true;
 try{
  await api("/api/v1/admin/support/conversations/"+encodeURIComponent(selectedConversation)+"/reply",{method:"POST",body:JSON.stringify({text:$("support-text").value})});
  $("support-text").value="";say("support-status-message","Reply sent.");
  await openConversation(selectedConversation);
 }catch(err){say("support-status-message",err.message,true);}finally{button.disabled=false;}
});
$("support-status").addEventListener("change",async()=>{
 if(!selectedConversation)return;
 try{await api("/api/v1/admin/support/conversations/"+encodeURIComponent(selectedConversation),{method:"PATCH",body:JSON.stringify({status:$("support-status").value})});say("support-status-message","Conversation status updated.");await loadSupport();}
 catch(e){say("support-status-message",e.message,true);}
});
