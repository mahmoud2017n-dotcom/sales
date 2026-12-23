/* ========== المستخدمين والمزامنة مع Supabase ==========
   - كل مستخدم يدخل باسم مستخدم وكلمة مرور، ويرى بياناته فقط.
   - الأدمن يضيف المستخدمين ويعدّلهم، ويستطيع فتح بيانات أي مستخدم وتعديلها.
   - البيانات تُحفظ على الجهاز أولاً (لكل مستخدم نسخة منفصلة)، فالتطبيق يعمل بدون إنترنت.
*/
const SYNC_KEY='sales_sync_v1';
const COLLS=['items','customers','invoices','payments','returns','moves','closings'];
const CFG=window.SALES_CONFIG||{};
let syncCfg={url:'',key:'',user:null,viewId:'',viewName:'',state:{}};
try{Object.assign(syncCfg,JSON.parse(localStorage.getItem(SYNC_KEY)||'{}'))}catch(e){}
if(CFG.url)syncCfg.url=CFG.url;if(CFG.key)syncCfg.key=CFG.key;
syncCfg.state=syncCfg.state||{};
const saveSyncCfg=()=>{try{localStorage.setItem(SYNC_KEY,JSON.stringify(syncCfg))}catch(e){}};
const st=()=>syncCfg.state[syncCfg.viewId]||(syncCfg.state[syncCfg.viewId]={lastPull:'',hashes:{},lastSync:''});
let sb=null,syncing=false;
const isAdmin=()=>syncCfg.user&&syncCfg.user.role==='admin';
const needLogin=()=>!!syncCfg.url&&!syncCfg.user;

function sbClient(){
  if(!syncCfg.url||!syncCfg.key||!window.supabase)return null;
  if(!sb)sb=window.supabase.createClient(syncCfg.url,syncCfg.key,{auth:{persistSession:true,autoRefreshToken:true,storageKey:'sales-auth'}});
  return sb;
}
function recalcStock(){db.items.forEach(i=>i.stock=db.moves.filter(m=>m.itemId===i.id).reduce((s,m)=>s+m.qty,0))}
recalcStock();

// فتح قاعدة البيانات المحلية لمستخدم معين
function openLocal(userId,repInfo){
  KEY='sales_db_'+userId;
  let d=null;try{d=JSON.parse(localStorage.getItem(KEY)||'null')}catch(e){}
  db=Object.assign(blank(),d||{});
  if(repInfo)db.rep=repInfo;
  recalcStock();save();draft=newDraft();
}

function hashStr(s){let h=0;for(let k=0;k<s.length;k++)h=(h*31+s.charCodeAt(k))|0;return h.toString(36)+':'+s.length}
const clean=(c,r)=>c==='items'?{...r,stock:undefined}:r;
function localRecords(){
  const out={};
  COLLS.forEach(c=>db[c].forEach(r=>{out[c+'/'+r.id]={coll:c,id:r.id,data:clean(c,r)}}));
  out['meta/routes']={coll:'meta',id:'routes',data:db.routes};
  out['meta/company']={coll:'meta',id:'company',data:{v:db.company,h:db.invHeader||'',f:db.invFooter||'',d:db.dueDays||30}};
  out['meta/targets']={coll:'meta',id:'targets',data:db.targets||{}};
  return out;
}
function setStatus(t,kind){const el=document.getElementById('syncBtn');if(!el)return;el.textContent=t;el.dataset.k=kind||''}

async function syncNow(silent){
  const c=sbClient();
  if(!c||!syncCfg.user){if(!silent)go('sync');return}
  if(!navigator.onLine){if(!silent)toast('لا يوجد إنترنت. البيانات محفوظة على الجهاز');setStatus('بدون نت','off');return}
  if(syncing)return;syncing=true;setStatus('جارِ المزامنة…','run');
  const S=st(),uid=syncCfg.viewId;
  try{
    const {data:{session}}=await c.auth.getSession();
    if(!session)throw new Error('انتهت الجلسة، سجّل الدخول مرة أخرى');
    // تحديث بيانات الحساب (الاسم، التليفون، الصلاحية، الإيقاف)
    const {data:me,error:pe}=await c.from('profiles').select('*').eq('id',session.user.id).single();
    if(pe||!me||!me.active){await logout(true);throw new Error('هذا الحساب موقوف أو غير موجود')}
    syncCfg.user={...syncCfg.user,role:me.role,name:me.full_name,phone:me.phone};
    if(uid===me.id)db.rep={name:me.full_name||me.username,phone:me.phone||''};

    const loc=localRecords(),dirty=[];
    for(const [k,r] of Object.entries(loc)){const h=hashStr(JSON.stringify(r.data));if(S.hashes[k]!==h)dirty.push({k,r,h})}
    const deleted=Object.keys(S.hashes).filter(k=>!loc[k]);
    const dirtySet=new Set(dirty.map(d=>d.k).concat(deleted));
    // سحب
    let from=0,maxTs=S.lastPull,pulled=0;
    while(true){
      let q=c.from('records').select('coll,id,data,deleted,updated_at').eq('user_id',uid).order('updated_at',{ascending:true}).range(from,from+999);
      if(S.lastPull)q=q.gt('updated_at',S.lastPull);
      const {data,error}=await q;if(error)throw error;
      for(const row of data){
        const k=row.coll+'/'+row.id;if(row.updated_at>maxTs)maxTs=row.updated_at;
        if(dirtySet.has(k))continue;
        pulled++;
        if(row.coll==='meta'){if(!row.deleted){if(row.id==='routes')db.routes=Object.assign(blank().routes,row.data);if(row.id==='company'){db.company=row.data.v||'';db.invHeader=row.data.h||'';db.invFooter=row.data.f||'';db.dueDays=row.data.d||30}if(row.id==='targets')db.targets=row.data||{};}}
        else{const arr=db[row.coll];if(!arr)continue;const i=arr.findIndex(x=>x.id===row.id);
          if(row.deleted){if(i>=0)arr.splice(i,1)}else{if(i>=0)arr[i]=row.data;else arr.push(row.data)}}
        if(row.deleted)delete S.hashes[k];else S.hashes[k]=hashStr(JSON.stringify(clean(row.coll,row.data)));
      }
      if(data.length<1000)break;from+=1000;
    }
    // رفع
    const up=dirty.map(d=>({user_id:uid,coll:d.r.coll,id:d.r.id,data:d.r.data,deleted:false}))
      .concat(deleted.map(k=>{const [coll,...id]=k.split('/');return{user_id:uid,coll,id:id.join('/'),data:{},deleted:true}}));
    for(let k=0;k<up.length;k+=500){const {error}=await c.from('records').upsert(up.slice(k,k+500),{onConflict:'user_id,coll,id'});if(error)throw error}
    dirty.forEach(d=>S.hashes[d.k]=d.h);deleted.forEach(k=>delete S.hashes[k]);
    db.seq.inv=Math.max(db.seq.inv||0,...db.invoices.map(v=>v.no||0));
    db.seq.ret=Math.max(db.seq.ret||0,...db.returns.map(v=>v.no||0));
    db.seq.item=Math.max(db.seq.item||0,db.items.length);db.seq.cust=Math.max(db.seq.cust||0,db.customers.length);
    S.lastPull=maxTs;S.lastSync=new Date().toLocaleString('ar-EG');
    recalcStock();save();saveSyncCfg();render();
    setStatus('تمت المزامنة','ok');if(!silent)toast(`تمت المزامنة: رفع ${up.length} وتحميل ${pulled}`);
  }catch(e){setStatus('فشل المزامنة','bad');if(!silent||syncCfg.user)toast('فشل المزامنة: '+(e.message||e))}
  finally{syncing=false}
}

async function login(username,password){
  const c=sbClient();if(!c)return toast('اضبط إعداد قاعدة البيانات أولاً');
  if(!navigator.onLine)return toast('أول تسجيل دخول يحتاج إنترنت');
  const email=username.trim().toLowerCase()+'@sales.local';
  const r=await c.auth.signInWithPassword({email,password});
  if(r.error)return toast('اسم المستخدم أو كلمة المرور غير صحيحة');
  const {data:me}=await c.from('profiles').select('*').eq('id',r.data.user.id).single();
  if(!me||!me.active){await c.auth.signOut();return toast('هذا الحساب موقوف')}
  syncCfg.user={id:me.id,username:me.username,name:me.full_name,phone:me.phone,role:me.role};
  syncCfg.viewId=me.id;syncCfg.viewName=me.full_name||me.username;saveSyncCfg();
  openLocal(me.id,{name:me.full_name||me.username,phone:me.phone||''});
  toast('أهلاً '+(me.full_name||me.username));stack=[];go('home',null,false);await syncNow(true);
}
async function logout(silent){
  try{await sbClient()?.auth.signOut()}catch(e){}
  syncCfg.user=null;syncCfg.viewId='';saveSyncCfg();
  db=blank();KEY='sales_db_none';stack=[];go('sync',null,false);if(!silent)toast('تم تسجيل الخروج');
}
// الأدمن يفتح بيانات مستخدم آخر
async function viewUser(p){
  await syncNow(true);
  syncCfg.viewId=p.id;syncCfg.viewName=p.full_name||p.username;saveSyncCfg();
  openLocal(p.id,{name:p.full_name||p.username,phone:p.phone||''});
  stack=[];go('home',null,false);await syncNow(true);
}

/* شاشة الحساب والمزامنة */
TITLES.sync='الحساب والمزامنة';
async function sync(){
  const u=syncCfg.user,S=syncCfg.viewId?st():{};
  if(!u){
    app().innerHTML=`<div class="card" style="margin-top:20px"><h2 style="font-size:22px;text-align:center">Sales</h2>
      <label>اسم المستخدم<input id="lg_u" dir="ltr" autocomplete="username" autocapitalize="none"></label>
      <label>كلمة المرور<input id="lg_p" type="password" dir="ltr" autocomplete="current-password"></label>
      <button class="btn" id="lg_in">دخول</button></div>
     ${CFG.url?'':`<div class="card"><h2>إعداد قاعدة البيانات</h2><div class="muted">يمكن وضعها مرة واحدة في ملف config.js بدلاً من هنا.</div>
      <label>Project URL<input id="sy_url" dir="ltr" value="${esc(syncCfg.url)}" placeholder="https://xxxx.supabase.co"></label>
      <label>anon public key<input id="sy_key" dir="ltr" value="${esc(syncCfg.key)}"></label>
      <button class="btn ghost" id="sy_save">حفظ الإعداد</button></div>`}`;
    $('#lg_in').onclick=()=>login($('#lg_u').value,$('#lg_p').value);
    $('#lg_p').onkeydown=e=>{if(e.key==='Enter')$('#lg_in').click()};
    if($('#sy_save'))$('#sy_save').onclick=()=>{syncCfg.url=$('#sy_url').value.trim();syncCfg.key=$('#sy_key').value.trim();sb=null;saveSyncCfg();toast('تم الحفظ');render()};
    return;
  }
  app().innerHTML=`<div class="card"><h2>${esc(u.name||u.username)}</h2>
    <div class="muted">اسم المستخدم: <span dir="ltr">${esc(u.username)}</span> — ${u.role==='admin'?'أدمن':'مندوب'}<br>
    الاتصال: ${navigator.onLine?'متصل بالإنترنت':'بدون إنترنت (التطبيق يعمل عادي)'}<br>
    البيانات المعروضة: <b>${esc(syncCfg.viewName)}</b><br>آخر مزامنة: ${S.lastSync||'لم تتم بعد'}</div>
    <div class="row"><button class="btn grow" id="sy_now">مزامنة الآن</button>${isAdmin()?'<button class="btn ghost" id="sy_users">المستخدمين</button>':''}</div>
    <button class="btn bad" id="sy_out">تسجيل الخروج</button>
    <div class="muted">زامن قبل تسجيل الخروج حتى لا تضيع تعديلات لم تُرفع.</div></div>`;
  $('#sy_now').onclick=()=>syncNow();
  $('#sy_out').onclick=()=>confirmBox('تسجيل الخروج؟',()=>logout());
  if($('#sy_users'))$('#sy_users').onclick=()=>go('users');
}

/* شاشة إدارة المستخدمين (للأدمن) */
TITLES.users='المستخدمين';
async function users(){
  if(!isAdmin())return go('home');
  app().innerHTML='<div class="empty">جارِ التحميل…</div>';
  if(!navigator.onLine){app().innerHTML='<div class="empty">إدارة المستخدمين تحتاج اتصالاً بالإنترنت.</div>';return}
  const {data,error}=await sbClient().from('profiles').select('*').order('created_at');
  if(error){app().innerHTML=`<div class="empty">${esc(error.message)}</div>`;return}
  app().innerHTML=`<button class="btn" id="u_add">+ إضافة مستخدم</button>
   <div class="card"><div class="list">${data.map(p=>`<div class="item"><div class="thumb">${esc((p.full_name||p.username)[0])}</div>
     <div class="grow"><b>${esc(p.full_name||'')}</b><div class="meta"><span dir="ltr">${esc(p.username)}</span> — ${esc(p.phone||'')}</div></div>
     <span class="pill ${p.active?'':'low'}">${p.role==='admin'?'أدمن':'مندوب'}${p.active?'':' — موقوف'}</span>
     <button class="btn ghost sm" data-ue="${p.id}">تعديل</button><button class="btn sm" data-uv="${p.id}">بياناته</button></div>`).join('')}</div></div>`;
  $('#u_add').onclick=()=>userForm(null);
  app().querySelectorAll('[data-ue]').forEach(b=>b.onclick=()=>userForm(data.find(p=>p.id===b.dataset.ue)));
  app().querySelectorAll('[data-uv]').forEach(b=>b.onclick=()=>viewUser(data.find(p=>p.id===b.dataset.uv)));
}
function userForm(p){
  modal(`<h2>${p?'تعديل مستخدم':'إضافة مستخدم جديد'}</h2>
   <label>اسم المستخدم (إنجليزي بدون مسافات)<input id="u_un" dir="ltr" autocapitalize="none" value="${esc(p?p.username:'')}" ${p?'disabled':''}></label>
   <label>${p?'كلمة مرور جديدة (اتركها فارغة بدون تغيير)':'كلمة المرور'}<input id="u_pw" type="text" dir="ltr"></label>
   <div class="grid2"><label>الاسم<input id="u_nm" value="${esc(p?p.full_name:'')}"></label><label>التليفون<input id="u_ph" type="tel" value="${esc(p?p.phone:'')}"></label></div>
   <div class="grid2"><label>الصلاحية<select id="u_rl"><option value="rep">مندوب</option><option value="admin" ${p&&p.role==='admin'?'selected':''}>أدمن</option></select></label>
   ${p?`<label>الحالة<select id="u_ac"><option value="1">نشط</option><option value="0" ${p.active?'':'selected'}>موقوف</option></select></label>`:''}</div>
   <div class="row"><button class="btn grow" id="u_ok">حفظ</button><button class="btn ghost" id="u_x">إلغاء</button></div>`,s=>{
    s.querySelector('#u_x').onclick=closeModal;
    s.querySelector('#u_ok').onclick=async()=>{
      const v=k=>s.querySelector('#u_'+k).value.trim(),c=sbClient();
      if(!v('nm'))return toast('اكتب الاسم');
      if(!p){const r=await c.rpc('admin_create_user',{p_username:v('un'),p_password:v('pw'),p_name:v('nm'),p_phone:v('ph'),p_role:v('rl')});
        if(r.error)return toast(r.error.message);}
      else{if(p.id===syncCfg.user.id&&(v('rl')!=='admin'||v('ac')==='0'))return toast('لا يمكنك إيقاف حسابك أو إزالة صلاحية الأدمن عن نفسك');
        const r=await c.from('profiles').update({full_name:v('nm'),phone:v('ph'),role:v('rl'),active:v('ac')==='1'}).eq('id',p.id);
        if(r.error)return toast(r.error.message);
        if(v('pw')){const r2=await c.rpc('admin_set_password',{p_user:p.id,p_password:v('pw')});if(r2.error)return toast(r2.error.message)}}
      closeModal();toast('تم الحفظ');users()};
  })}

/* الشريط العلوي + المزامنة التلقائية */
(function(){
  if(syncCfg.user&&syncCfg.viewId)openLocal(syncCfg.viewId);
  const b=document.createElement('button');b.id='syncBtn';b.textContent='مزامنة';
  b.onclick=()=>syncCfg.user?syncNow():go('sync');
  document.querySelector('header').appendChild(b);
  const css=document.createElement('style');css.textContent=`#syncBtn[data-k="bad"]{background:var(--bad);border-color:var(--bad)}#syncBtn[data-k="off"]{opacity:.7}
   #viewBar{background:var(--warn-soft);color:var(--warn);padding:8px max(16px,env(safe-area-inset-right,0px)) 8px max(16px,env(safe-area-inset-left,0px));display:flex;gap:8px;align-items:center;font:600 13px var(--display)}
   #viewBar button{border:0;background:var(--warn);color:#fff;border-radius:7px;padding:4px 10px;font:inherit}`;document.head.appendChild(css);
  const bar=document.createElement('div');bar.id='viewBar';bar.hidden=true;document.querySelector('header').after(bar);
  const _render=render;
  render=function(){
    if(needLogin()&&view!=='sync'){view='sync';stack=[]}
    const other=syncCfg.user&&syncCfg.viewId&&syncCfg.viewId!==syncCfg.user.id;
    bar.hidden=!other;if(other){bar.innerHTML=`<span style="flex:1">أنت تعرض بيانات: ${esc(syncCfg.viewName)}</span><button id="vb_back">رجوع لبياناتي</button>`;
      bar.querySelector('#vb_back').onclick=()=>viewUser({id:syncCfg.user.id,full_name:syncCfg.user.name,username:syncCfg.user.username,phone:syncCfg.user.phone})}
    document.getElementById('tabs').hidden=needLogin();
    b.hidden=needLogin();
    _render();
  };
  window.addEventListener('online',()=>syncNow(true));
  window.addEventListener('offline',()=>setStatus('بدون نت','off'));
  render();
  setTimeout(()=>{if(syncCfg.user&&navigator.onLine)syncNow(true);else if(!navigator.onLine)setStatus('بدون نت','off')},1500);
})();
