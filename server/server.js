'use strict';
/* Eve App server: EVE logins, scheduled refresh, SQLite history, Discord alerts. No npm dependencies. */
const http=require('node:http'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path');
const{DatabaseSync}=require('node:sqlite');
const core=require(process.env.CORE||path.join(__dirname,'core.js'));
const{ITEMS,BYID,analyze,simPlanet,money}=core;
const ESI=process.env.ESI_BASE||'https://esi.evetech.net/latest',SSO=process.env.SSO_BASE||'https://login.eveonline.com/v2/oauth';
const ROOT=process.env.ESI_ROOT||'https://esi.evetech.net';
const SDE=process.env.SDE_BASE||'https://sde.evetech.net/tranquility/latest';
const DBFILE=process.env.DB||'/config/pi-manager.db',PORT=+(process.env.PORT||3000);
const UA='PI-Manager/2 (+https://github.com/Dracoor/pi-manager)';
const MIN=6e4,HOUR=36e5,DAY=864e5;
const SKILL_IDS=new Set([2505,2495,2406,2403,13279,33467,16622,3446,3387,24625,3406,24624,45748,45749]);
const S_REQ=['esi-planets.manage_planets.v1','esi-skills.read_skills.v1','esi-assets.read_assets.v1','esi-universe.read_structures.v1'];
const S_OPT={orders:'esi-markets.read_character_orders.v1',wallet:'esi-wallet.read_character_wallet.v1',structure:'esi-markets.structure_markets.v1',queue:'esi-skills.read_skillqueue.v1',mining:'esi-industry.read_character_mining.v1',jobs:'esi-industry.read_character_jobs.v1'};
const log=(...a)=>console.log(new Date().toISOString(),...a);

/* ---------- database ---------- */
fs.mkdirSync(path.dirname(DBFILE),{recursive:true});
const db=new DatabaseSync(DBFILE);try{fs.chmodSync(DBFILE,0o600)}catch{}
// DELETE journal, not WAL: WAL needs shared memory, which Unraid user shares do not handle reliably
db.exec(`PRAGMA journal_mode=DELETE;PRAGMA synchronous=FULL;
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY,v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chars(id INTEGER PRIMARY KEY,name TEXT NOT NULL,refresh TEXT,access TEXT,exp INTEGER DEFAULT 0,scopes TEXT DEFAULT '',bad INTEGER DEFAULT 0,ord INTEGER);
CREATE TABLE IF NOT EXISTS tx(id INTEGER PRIMARY KEY,char INTEGER NOT NULL,at INTEGER NOT NULL,type INTEGER NOT NULL,qty INTEGER NOT NULL,price REAL NOT NULL,buy INTEGER NOT NULL,loc INTEGER);
CREATE INDEX IF NOT EXISTS tx_at ON tx(at);
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY,char INTEGER NOT NULL,type INTEGER NOT NULL,price REAL NOT NULL,remain INTEGER,total INTEGER,issued INTEGER,days INTEGER,loc INTEGER,buy INTEGER);
CREATE TABLE IF NOT EXISTS daily(day TEXT NOT NULL,char INTEGER NOT NULL,net REAL,gross REAL,PRIMARY KEY(day,char));
CREATE TABLE IF NOT EXISTS sprice(at INTEGER NOT NULL,type INTEGER NOT NULL,sell REAL,buy REAL,sellvol INTEGER,buyvol INTEGER,PRIMARY KEY(type,at));
CREATE TABLE IF NOT EXISTS mining(day TEXT NOT NULL,char INTEGER NOT NULL,type INTEGER NOT NULL,sys INTEGER NOT NULL,qty INTEGER NOT NULL,PRIMARY KEY(day,char,type,sys));
CREATE TABLE IF NOT EXISTS ratting(id INTEGER NOT NULL,char INTEGER NOT NULL,at INTEGER NOT NULL,ess INTEGER NOT NULL,amt REAL NOT NULL,tax REAL NOT NULL,sys INTEGER,npc TEXT,PRIMARY KEY(id,char));
CREATE TABLE IF NOT EXISTS sites(id INTEGER PRIMARY KEY AUTOINCREMENT,char INTEGER NOT NULL,type TEXT NOT NULL,t0 INTEGER NOT NULL,t1 INTEGER,loot REAL NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS alerts(k TEXT PRIMARY KEY,at INTEGER NOT NULL,txt TEXT);`);
{const have=new Set(db.prepare('PRAGMA table_info(sites)').all().map(c=>c.name));for(const c of['ship','fit','esc','rare'])if(!have.has(c))db.exec(`ALTER TABLE sites ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`)}
const q={};const sql=s=>q[s]||(q[s]=db.prepare(s));
const kv={get(k,d){const r=sql('SELECT v FROM kv WHERE k=?').get(k);return r?JSON.parse(r.v):d},set(k,v){sql('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k,JSON.stringify(v))}};
function txn(f){db.exec('BEGIN');try{f();db.exec('COMMIT')}catch(e){db.exec('ROLLBACK');throw e}}

const DEF={clientId:'',callback:'',hub:'C-J6MT',days:30,sales:7.5,broker:11.52,skyhook:1,plex:5226000,plexN:500,haulDays:3,shipTo:{},auto:true,compact:false,brokerBy:{},hooks:{},alertRaid:false,alertJob:false,
alertStop:true,alertSoon:true,alertStore:true,alertHours:2};
let cfg={...DEF,...kv.get('cfg',{})},data=kv.get('data',{planets:[],skills:{},sync:{},info:{},assets:{},at:null}),prices=kv.get('prices',{regionName:'',at:null,p:{}}),names=kv.get('names',{}),book=kv.get('book',null);
for(const y of Object.values(data.sync||{}))delete y.busy;
let rev=Date.now(),busy='',lastErr=[],jobs=Promise.resolve();const bump=()=>{rev=Math.max(rev+1,Date.now())};
const chars=()=>sql('SELECT * FROM chars ORDER BY ord,id').all();
const has=(c,s)=>(c.scopes||'').split(' ').includes(s);
const ctx=()=>({cfg,data,prices,chars:chars()});

/* ---------- EVE ---------- */
const b64u=b=>Buffer.from(b).toString('base64url'),sleep=ms=>new Promise(r=>setTimeout(r,ms));
const jwt=t=>JSON.parse(Buffer.from(t.split('.')[1],'base64url').toString());
async function token(body){const r=await fetch(SSO+'/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded','User-Agent':UA},body:new URLSearchParams(body),signal:AbortSignal.timeout(30000)});
const t=await r.text();if(!r.ok){const e=new Error('EVE login '+r.status+' '+t.slice(0,200));e.status=r.status;e.grant=/invalid_grant/.test(t);throw e}return JSON.parse(t)}
const locks=new Map();
function access(id){if(locks.has(id))return locks.get(id);
const p=(async()=>{const c=sql('SELECT * FROM chars WHERE id=?').get(id);if(!c)throw new Error('Character removed');if(c.bad)throw new Error('Login expired: log this character in again');
if(c.access&&c.exp>Date.now())return c.access;
try{const t=await token({grant_type:'refresh_token',refresh_token:c.refresh,client_id:cfg.clientId});
sql('UPDATE chars SET access=?,refresh=?,exp=? WHERE id=?').run(t.access_token,t.refresh_token||c.refresh,Date.now()+t.expires_in*1000-60000,id);return t.access_token}
catch(e){if(e.grant){sql('UPDATE chars SET bad=1 WHERE id=?').run(id);bump();throw new Error('Login expired: log this character in again')}throw e}})().finally(()=>locks.delete(id));
locks.set(id,p);return p}
let pauseUntil=0;
async function esiR(p,cid,opt={}){for(let n=0;;n++){if(pauseUntil>Date.now())await sleep(pauseUntil-Date.now());
const h={'User-Agent':UA,...(opt.headers||{})};if(cid)h.Authorization='Bearer '+await access(cid);let r;
try{r=await fetch(ESI+p+(p.includes('?')?'&':'?')+'datasource=tranquility',{...opt,headers:h,signal:AbortSignal.timeout(30000)})}catch(e){if(n<2){await sleep(1500*(n+1));continue}throw new Error('EVE not reachable ('+(e.cause?.code||e.name)+')')}
const left=+(r.headers.get('x-esi-error-limit-remain')??100);if(left<10)pauseUntil=Date.now()+1000*(+(r.headers.get('x-esi-error-limit-reset'))||60);
if(r.ok)return r;
if(r.status===420||r.status===429){pauseUntil=Date.now()+1000*Math.min(120,+(r.headers.get('retry-after')||r.headers.get('x-esi-error-limit-reset'))||60);if(n<2)continue}
if(r.status>=500&&n<2){await sleep(2000*(n+1));continue}
const e=new Error(p.split('?')[0]+' '+r.status);e.status=r.status;throw e}}
const esi=async(p,c,o)=>(await esiR(p,c,o)).json();
async function pages(p,cid){const r=await esiR(p+'?page=1',cid),n=Math.min(500,+(r.headers.get('x-pages')||1)),out=[await r.json()];let i=2;
await Promise.all(Array.from({length:6},async()=>{while(i<=n){const k=i++;try{out.push(await esi(p+'?page='+k,cid))}catch(e){if(e.status!==404)throw e}}}));return out.flat()}
async function nm(kind,id){const k=kind+id;if(names[k])return names[k];const o=await esi(`/universe/${kind}/${id}/`);return names[k]=kind==='schematics'?{n:o.schematic_name,c:o.cycle_time}:o.name}
/* planet size is not in ESI; EVE's static data service has it */
async function radius(id){const k='rad'+id;if(names[k])return names[k];try{const r=await fetch(`${SDE}/mapPlanets/${id}.json`,{headers:{'User-Agent':UA},signal:AbortSignal.timeout(15000)});const v=r.ok?+(await r.json()).radius:0;if(v>0)return names[k]=v;log('No radius for planet',id,r.status)}catch(e){log('Radius lookup:',e.message)}return null}
async function org(kind,id){const k=kind+id;return names[k]||(names[k]=(await esi(`/${kind}/${id}/`)).name)}
async function locName(id,cid){const k='loc'+id;if(names[k]&&!names[k].x)return;
try{if(id>=1e12){const o=await esi(`/universe/structures/${id}/`,cid);names[k]={n:o.name,s:o.solar_system_id,...(o.type_id===81080?{hook:1}:{})}}
else if(id>=6e7&&id<6.4e7){const o=await esi(`/universe/stations/${id}/`);names[k]={n:o.name,s:o.system_id}}
else if(id>=3e7&&id<3.3e7)names[k]={n:'In space',s:id};else names[k]={n:'Unknown location',s:null}}
catch(e){if(e.status===403||e.status===404)names[k]={n:'Unknown structure (no docking access)',s:null,x:Date.now()};return}
const s=names[k].s;if(s&&!names['sys'+s])try{names['sys'+s]=(await esi(`/universe/systems/${s}/`)).name}catch{}}

/* ---------- refresh ---------- */
async function readAssets(c){const all=await pages(`/characters/${c.id}/assets/`,c.id),by=new Map(all.map(a=>[a.item_id,a]));
const root=a=>{let x=a,g=0;while(x.location_type==='item'&&by.has(x.location_id)&&g++<10)x=by.get(x.location_id);return x};
const out=[],every=new Map();for(const a of all){const it=BYID[a.type_id],r=root(a),par=a.location_type==='item'?by.get(a.location_id)?.type_id||0:0,copy=a.is_blueprint_copy?1:0,k=[a.type_id,r.location_id,par,copy].join(),e=every.get(k);if(e)e[1]+=a.quantity;else every.set(k,[a.type_id,a.quantity,r.location_id,par,copy]);
if(it)out.push({n:it.n,q:a.quantity,loc:r.location_id,lt:r.location_type,flag:a.location_flag})}
kv.set('assets:'+c.id,[...every.values()]);
for(const id of new Set([...every.values()].map(e=>e[2])))if(!(names['loc'+id]?.x>Date.now()-DAY))await locName(id,c.id);return out}
/* details of every item owned: name, group, kind and volume never change, so each is read once; prices are EVE-wide averages */
let types=kv.get('types',{}),wide=kv.get('wide',{at:0,p:{}});
const owned=()=>chars().flatMap(c=>kv.get('assets:'+c.id,[]));
async function loadTypes(){const ids=[...new Set(owned().flatMap(e=>e[3]?[e[0],e[3]]:[e[0]]))],miss=ids.filter(i=>!types[i]),G=new Map(),K=new Map();let i=0,err=null;
const once=(m,k,p)=>{if(!m.has(k))m.set(k,esi(p));return m.get(k)};
if(miss.length){busy='Reading item details';bump();await Promise.all(Array.from({length:8},async()=>{while(i<miss.length&&!err){const id=miss[i++];try{const t=await esi(`/universe/types/${id}/`),g=await once(G,t.group_id,`/universe/groups/${t.group_id}/`),k=await once(K,g.category_id,`/universe/categories/${g.category_id}/`);
types[id]={n:t.name,g:g.name,k:k.name,v:t.packaged_volume??t.volume??0};if(i%100===0)kv.set('types',types)}catch(e){if(e.status!==404)err=e;else types[id]={n:'Item '+id,g:'',k:'Other',v:0}}}}));kv.set('types',types)}
if(ids.length&&(Date.now()-wide.at>6*HOUR||ids.some(x=>!(x in wide.p)))){const m=new Map((await esi('/markets/prices/')).map(x=>[x.type_id,x.average_price||0]));wide={at:Date.now(),p:Object.fromEntries(ids.map(x=>[x,m.get(x)||0]))};kv.set('wide',wide)}
if(err)throw err}
/* names and groups of every skill, read in one go (about 25 calls) and kept; read again only when an unknown skill turns up */
async function skillNames(ids){const miss=ids.filter(i=>!names['sk'+i]);if(!miss.length)return;const g=[],cat=(await esi('/universe/categories/16/')).groups;
for(const id of cat){const x=await esi(`/universe/groups/${id}/`);for(const t of x.types)g.push([t,x.name])}
const by=new Map(g);for(let i=0;i<miss.length;i+=500)for(const n of await esi('/universe/names/',null,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(miss.slice(i,i+500))}))names['sk'+n.id]={n:n.name,g:by.get(n.id)||'Other'}}
async function readChar(c){
try{const p=await esi(`/characters/${c.id}/`);data.info[c.id]={corp:await org('corporations',p.corporation_id),al:p.alliance_id?await org('alliances',p.alliance_id):''}}catch{}
const s=await esi(`/characters/${c.id}/skills/`,c.id),sk={};for(const k of s.skills)if(SKILL_IDS.has(k.skill_id))sk[k.skill_id]=k.active_skill_level;
const pl=[];for(const p of await esi(`/characters/${c.id}/planets/`,c.id)){const d=await esi(`/characters/${c.id}/planets/${p.planet_id}/`,c.id),pins=[];
for(const pin of d.pins){const o={id:pin.pin_id,la:pin.latitude,lo:pin.longitude,type_id:pin.type_id,contents:pin.contents||[]};
if(pin.extractor_details){o.ex=pin.extractor_details;o.install=pin.install_time;o.expiry=pin.expiry_time;o.lcs=pin.last_cycle_start}
else{const sid=pin.schematic_id||pin.factory_details?.schematic_id;if(sid){o.s=await nm('schematics',sid);o.lcs=pin.last_cycle_start}else o.t=await nm('types',pin.type_id)}pins.push(o)}
pl.push({char:c.id,charName:c.name,id:p.planet_id,name:await nm('planets',p.planet_id),type:p.planet_type,level:p.upgrade_level,last:p.last_update,pins,links:(d.links||[]).map(l=>[l.source_pin_id,l.destination_pin_id,l.link_level||0]),radius:await radius(p.planet_id)})}
const notes=[],full=s.skills.map(k=>[k.skill_id,k.trained_skill_level,k.active_skill_level,k.skillpoints_in_skill]);
try{await skillNames(full.map(k=>k[0]))}catch(e){notes.push('Skill names: '+e.message)}
if(has(c,S_REQ[2]))try{data.assets[c.id]=await readAssets(c)}catch(e){notes.push('Assets: '+e.message)}else notes.push('Assets need a new login');
if(has(c,S_OPT.wallet))try{await readWallet(c)}catch(e){notes.push('Sales: '+e.message)}
if(has(c,S_OPT.wallet))try{await readRatting(c)}catch(e){notes.push('Ratting: '+e.message)}
if(has(c,S_OPT.orders))try{await readOrders(c)}catch(e){notes.push('Orders: '+e.message)}
if(has(c,S_OPT.mining))try{await readMining(c)}catch(e){notes.push('Mining: '+e.message)}
let jb=null;if(has(c,S_OPT.jobs))try{jb=await readJobs(c)}catch(e){notes.push('Industry: '+e.message);jb=data.jobs?.[c.id]||null}
let tq=null;if(has(c,S_OPT.queue))try{tq=await readQueue(c,s)}catch(e){notes.push('Training: '+e.message);tq=data.training?.[c.id]||null}
if(!sql('SELECT 1 FROM chars WHERE id=?').get(c.id))return null; // removed meanwhile
data.skills[c.id]=sk;(data.allSkills||={})[c.id]=full;data.jobs||={};if(jb)data.jobs[c.id]=jb;else delete data.jobs[c.id];data.training||={};if(tq)data.training[c.id]=tq;else delete data.training[c.id];data.planets=[...data.planets.filter(p=>p.char!==c.id),...pl];return notes}
/* skill queue. A paused queue has no dates; finished skills stay listed until the character logs in */
async function readQueue(c,s){const r=await esi(`/characters/${c.id}/skillqueue/`,c.id),q=[];
for(const x of r.sort((a,b)=>a.queue_position-b.queue_position))q.push({id:x.skill_id,n:await nm('types',x.skill_id),lv:x.finished_level,start:Date.parse(x.start_date)||null,end:Date.parse(x.finish_date)||null,s0:x.level_start_sp??0,s1:x.training_start_sp??x.level_start_sp??0,s2:x.level_end_sp??0});
return{at:Date.now(),sp:s.total_sp||0,free:s.unallocated_sp||0,q}}
/* industry jobs: everything not delivered yet, plus what finished in the last 30 days */
async function readJobs(c){const j=[];
for(const x of await esi(`/characters/${c.id}/industry/jobs/?include_completed=true`,c.id)){const open=/^(active|paused|ready)$/.test(x.status),end=Date.parse(x.end_date);if(!open&&!(x.status==='delivered'&&Date.parse(x.completed_date||x.end_date)>Date.now()-30*DAY))continue;
const loc=x.station_id||x.facility_id;if(!(names['loc'+loc]?.x>Date.now()-DAY))await locName(loc,c.id);
j.push({id:x.job_id,a:x.activity_id,n:await nm('types',x.product_type_id||x.blueprint_type_id),bp:x.blueprint_type_id,runs:x.runs,cost:x.cost||0,st:x.status,start:Date.parse(x.start_date),end,done:Date.parse(x.completed_date)||null,prob:x.probability??null,ok:x.successful_runs??null,loc})}
return{at:Date.now(),j}}
/* mining ledger: one row per day, system and ore. EVE only keeps recent days, so rows are kept here for good */
async function readMining(c){const r=await pages(`/characters/${c.id}/mining/`,c.id);
txn(()=>{const ins=sql('INSERT OR REPLACE INTO mining(day,char,type,sys,qty) VALUES(?,?,?,?,?)');for(const x of r)ins.run(x.date,c.id,x.type_id,x.solar_system_id,x.quantity)});
for(const s of new Set(r.map(x=>x.solar_system_id)))if(!names['sys'+s])try{names['sys'+s]=(await esi(`/universe/systems/${s}/`)).name}catch{}}
/* ore prices: 30-day average in the selling region, raw and compressed (one unit compresses to one unit); EVE-wide average if the region has no trades */
let ore=kv.get('ore',{at:0,region:0,t:{}});
async function loadOre(){const ids=sql('SELECT DISTINCT type FROM mining').all().map(r=>r.type);if(!ids.length||(ore.region===prices.regionId&&Date.now()-ore.at<6*HOUR&&ids.every(i=>ore.t[i])))return;
busy='Loading ore prices';bump();const wide=new Map((await esi('/markets/prices/')).map(x=>[x.type_id,x.average_price||0])),t={};
const avg=async id=>{if(!id||!prices.regionId)return 0;try{let v=0,w=0;for(const x of await esi(`/markets/${prices.regionId}/history/?type_id=${id}`))if(Date.parse(x.date)>Date.now()-30*DAY){v+=x.volume;w+=x.average*x.volume}return v?w/v:0}catch(e){if(e.status===404||e.status===400)return 0;throw e}};
for(const id of ids){let o=ore.t[id];if(!o){const y=await esi(`/universe/types/${id}/`),g=(await esi(`/universe/groups/${y.group_id}/`)).name;
const f=await esi('/universe/ids/',null,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(['Compressed '+y.name])});
o={n:y.name,v:y.volume||0,k:/moon/i.test(g)?'Moon ore':/^ice/i.test(g)?'Ice':/cloud|gas/i.test(g)?'Gas':'Ore',cid:f.inventory_types?.[0]?.id||0}}
let raw=await avg(id),comp=await avg(o.cid),est=false;if(!raw&&!comp){est=true;raw=wide.get(id)||0;comp=wide.get(o.cid)||0}
t[id]={n:o.n,v:o.v,k:o.k,cid:o.cid,raw,comp,est}}
ore={at:Date.now(),region:prices.regionId,t};kv.set('ore',ore);bump()}
async function readWallet(c){let from=null;const ins=sql('INSERT OR IGNORE INTO tx(id,char,at,type,qty,price,buy,loc) VALUES(?,?,?,?,?,?,?,?)');
const mark='walletTo'+c.id,known=kv.get(mark,0);let top=known;
for(let g=0;g<40;g++){const r=await esi(`/characters/${c.id}/wallet/transactions/${from?'?from_id='+from:''}`,c.id);if(!r.length)break;
txn(()=>{for(const t of r)if(BYID[t.type_id])ins.run(t.transaction_id,c.id,Date.parse(t.date),t.type_id,t.quantity,t.unit_price,t.is_buy?1:0,t.location_id)});
for(const t of r)top=Math.max(top,t.transaction_id);const lo=Math.min(...r.map(t=>t.transaction_id));if(lo<=known||lo===from)break;from=lo}
kv.set(mark,top)}
/* ratting: only the bounty and ESS lines of the wallet journal are kept, the rest is dropped unread. The amount is after corp tax;
the reason lists what died as "type: count" pairs. EVE keeps about 30 days, so rows are kept here for good */
async function readRatting(c){const r=(await pages(`/characters/${c.id}/wallet/journal/`,c.id)).filter(x=>/^(bounty_prizes?|ess_escrow_transfer)$/.test(x.ref_type)&&x.amount>0);
const npc=x=>x.ref_type==='ess_escrow_transfer'?[]:[...String(x.reason||'').matchAll(/(\d+):\s*(\d+)/g)].map(m=>[+m[1],+m[2]]),sy=x=>x.context_id>=3e7&&x.context_id<3.3e7?x.context_id:null;
txn(()=>{const ins=sql('INSERT OR IGNORE INTO ratting(id,char,at,ess,amt,tax,sys,npc) VALUES(?,?,?,?,?,?,?,?)');for(const x of r)ins.run(x.id,c.id,Date.parse(x.date),x.ref_type==='ess_escrow_transfer'?1:0,x.amount,Math.abs(x.tax||0),sy(x),JSON.stringify(npc(x)))});
for(const s of new Set(r.map(sy)))if(s&&!names['sys'+s])try{names['sys'+s]=(await esi(`/universe/systems/${s}/`)).name}catch{}
for(const t of new Set(r.flatMap(x=>npc(x).map(n=>n[0]))))try{await nm('types',t)}catch{}}
async function readOrders(c){const r=await esi(`/characters/${c.id}/orders/`,c.id);
txn(()=>{sql('DELETE FROM orders WHERE char=?').run(c.id);for(const o of r)if(BYID[o.type_id])sql('INSERT OR REPLACE INTO orders VALUES(?,?,?,?,?,?,?,?,?,?)').run(o.order_id,c.id,o.type_id,o.price,o.volume_remain,o.volume_total,Date.parse(o.issued),o.duration,o.location_id,o.is_buy_order?1:0)});
for(const id of new Set(r.filter(o=>BYID[o.type_id]).map(o=>o.location_id)))if(!(names['loc'+id]?.x>Date.now()-DAY))await locName(id,c.id)}
const saveData=()=>{kv.set('data',data);kv.set('names',names);bump()};
const run=(label,f)=>{const p=jobs.then(async()=>{busy=label;bump();try{await f()}catch(e){log(label,e.message);lastErr.push({at:Date.now(),t:label+': '+e.message})}finally{busy='';lastErr=lastErr.slice(-10);bump()}});jobs=p;return p};
async function refresh(only){const l=chars().filter(c=>!only||only.includes(c.id));if(!l.length)return;
for(const c of l){busy='Reading '+c.name;const old=data.sync[c.id];data.sync[c.id]={at:old?.at,busy:1};bump();
try{const notes=await readChar(c);if(notes)data.sync[c.id]={at:new Date().toISOString(),...(notes.length?{note:notes.join('; ')}:{})};else delete data.sync[c.id]}
catch(e){data.sync[c.id]={at:old?.at,err:e.message};lastErr.push({at:Date.now(),t:c.name+': '+e.message})}
const o=chars().map(x=>x.id);data.planets=data.planets.filter(p=>o.includes(p.char)).sort((a,b)=>o.indexOf(a.char)-o.indexOf(b.char));saveData()}
if(!only||!data.at)data.at=new Date().toISOString();saveData();await loadPrices();saveDaily();try{await loadOre()}catch(e){log('ore',e.message);lastErr.push({at:Date.now(),t:'Ore prices: '+e.message})}await alertsCheck();try{await loadTypes()}catch(e){log('items',e.message);lastErr.push({at:Date.now(),t:'Item details: '+e.message})}}
async function loadPrices(){busy='Loading prices';bump();
const ids=await esi('/universe/ids/',null,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify([cfg.hub])}),sys=ids.systems?.[0];if(!sys)throw new Error('System "'+cfg.hub+'" not found');
const s=await esi(`/universe/systems/${sys.id}/`),con=await esi(`/universe/constellations/${s.constellation_id}/`),reg=await esi(`/universe/regions/${con.region_id}/`),p={},all=Object.keys(ITEMS);let i=0;
await Promise.all(Array.from({length:6},async()=>{while(i<all.length){const n=all[i++];try{const h=await esi(`/markets/${con.region_id}/history/?type_id=${ITEMS[n].id}`);let v=0,w=0,v30=0;
for(const x of h){const t=Date.parse(x.date);if(t>Date.now()-7*DAY){v+=x.volume;w+=x.average*x.volume}if(t>Date.now()-30*DAY)v30+=x.volume}p[n]={price:v?w/v:(h.at(-1)?.average||0),vol30:v30/30}}catch(e){if(prices.regionId===con.region_id&&prices.p[n])p[n]=prices.p[n]}}}));
if(prices.systemId!==sys.id){book=null;kv.set('book',null)}
prices={regionName:reg.name,regionId:con.region_id,systemId:sys.id,at:new Date().toISOString(),p};kv.set('prices',prices);bump()}
function saveDaily(){const C=ctx(),day=new Date().toISOString().slice(0,10),by={};for(const p of data.planets){const m=money(C,p,analyze(p),1),o=by[p.char]||(by[p.char]={n:0,g:0});o.n+=m.net;o.g+=m.gross}
if(!Object.keys(prices.p).length)return;for(const[c,o]of Object.entries(by))sql('INSERT OR REPLACE INTO daily VALUES(?,?,?,?)').run(day,+c,o.n,o.g)}
/* home structure order book (EVE hides structure sell orders from the public market) */
async function loadBook(){if(!prices.regionId)return;const cs=chars().filter(c=>!c.bad&&has(c,S_OPT.structure));if(!cs.length)return;
let st=kv.get('struct',null);if(!st||st.sys!==prices.systemId||Date.now()-st.at>7*DAY){const cnt={};
for(const n of['Robotics','Superconductors','Coolant','Water','Mechanical Parts','Consumer Electronics','Enriched Uranium','Toxic Metals']){const it=ITEMS[n];if(!it)continue;for(const o of await esi(`/markets/${prices.regionId}/orders/?type_id=${it.id}&order_type=all`))if(o.system_id===prices.systemId&&o.location_id>=1e12)cnt[o.location_id]=(cnt[o.location_id]||0)+1}
const top=Object.entries(cnt).sort((a,b)=>b[1]-a[1])[0];if(top){st={id:+top[0],sys:prices.systemId,at:Date.now()};kv.set('struct',st)}else if(!st||st.sys!==prices.systemId)return}
let all,err;for(const c of cs)try{all=await pages(`/markets/structures/${st.id}/`,c.id);await locName(st.id,c.id);break}catch(e){err=e}
if(!all)throw err;const by={};for(const o of all){if(!BYID[o.type_id])continue;const b=by[o.type_id]||(by[o.type_id]={s:[],b:[]});(o.is_buy_order?b.b:b.s).push([o.price,o.volume_remain,o.order_id])}
const at=Date.now(),sum=l=>l.reduce((a,x)=>a+x[1],0);txn(()=>{for(const[t,b]of Object.entries(by)){b.s.sort((x,y)=>x[0]-y[0]);b.b.sort((x,y)=>y[0]-x[0]);sql('INSERT OR REPLACE INTO sprice VALUES(?,?,?,?,?,?)').run(at,+t,b.s[0]?.[0]??null,b.b[0]?.[0]??null,sum(b.s),sum(b.b))}});
book={at,id:st.id,o:by};kv.set('book',book);kv.set('names',names);bump()}

/* public list of skyhooks that are, or soon will be, open to theft */
let raids=kv.get('raids',{});
async function loadRaids(){const r=await fetch(ROOT+'/skyhooks/raidable',{headers:{'User-Agent':UA,'X-Compatibility-Date':'2026-05-19'},signal:AbortSignal.timeout(30000)});if(!r.ok)throw new Error('skyhooks '+r.status);
const mine=new Set(data.planets.map(p=>p.id)),n={};for(const s of(await r.json()).skyhooks||[])if(mine.has(s.planet_id))n[s.planet_id]=[Date.parse(s.theft_vulnerability.start),Date.parse(s.theft_vulnerability.end)];
if(JSON.stringify(n)!==JSON.stringify(raids)){raids=n;kv.set('raids',n);bump()}}

/* ---------- alerts ---------- */
async function discord(lines,title){const u=kv.get('webhook','');if(!u)return false;const parts=[];let cur='**'+title+'**';for(const l of lines){if(cur.length+l.length>1800){parts.push(cur);cur=''}cur+='\n'+l}parts.push(cur);
for(const c of parts){const r=await fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'Eve App',content:c,allowed_mentions:{parse:[]}}),signal:AbortSignal.timeout(15000)});if(!r.ok)throw new Error('Discord answered '+r.status)}return true}
function findAlerts(){const now=Date.now(),H=Math.max(.5,+cfg.alertHours||2)*HOUR,out=[],rel=t=>`<t:${Math.floor(t/1000)}:R>`;
for(const c of chars())if(c.bad)out.push(['login:'+c.id+':'+c.exp,`🔑 **${c.name}** needs to log in again`]);
if(cfg.alertJob)for(const c of chars())for(const j of data.jobs?.[c.id]?.j||[])if(j.st==='ready'||j.st==='active'&&j.end<=now)out.push(['job:'+j.id,`🏭 **${j.n}** (${c.name}): job is ready to collect`]);
for(const p of data.planets){const rd=raids[p.id];if(cfg.alertRaid&&rd&&rd[1]>now&&rd[0]<now+H)out.push(['raid:'+p.id+':'+rd[0],`⚓ **${p.name}** (${p.charName}): skyhook can be raided from ${rel(rd[0])} until ${rel(rd[1])}`]);const a=analyze(p);for(const e of a.ex){const k=p.id+':'+p.char+':'+e.prod+':'+e.exp;
if(e.left<=0){if(cfg.alertStop)out.push(['stop:'+k,`🔴 **${p.name}** (${p.charName}): ${e.prod} extractor stopped ${rel(e.exp)}`])}
else if(e.left<H&&cfg.alertSoon)out.push(['soon:'+k,`🟠 **${p.name}** (${p.charName}): ${e.prod} extractor stops ${rel(e.exp)}`])}
if(cfg.alertStore&&a.cap){p._cap=a.cap;const S=simPlanet(p);delete p._cap;if(S.over&&S.over<now+H)out.push(['full:'+p.id+':'+p.char+':'+p.last,`📦 **${p.name}** (${p.charName}): storage ${S.over<=now+MIN?'is probably full':'fills '+rel(S.over)}`])}}return out}
let alerting=false;
async function alertsCheck(){if(alerting||!kv.get('webhook',''))return;alerting=true;try{const fresh=findAlerts().filter(([k])=>!sql('SELECT 1 FROM alerts WHERE k=?').get(k));if(!fresh.length)return;
await discord(fresh.map(x=>x[1]),'Eve App');for(const[k,t]of fresh)sql('INSERT OR REPLACE INTO alerts VALUES(?,?,?)').run(k,Date.now(),t);bump()}
catch(e){log('alerts',e.message);lastErr.push({at:Date.now(),t:'Discord: '+e.message})}finally{alerting=false}}

/* ---------- schedule ---------- */
let nextAll=0,nextBook=0,nextRaid=0;
function tickJobs(){const now=Date.now();if(!chars().length||!cfg.clientId)return;
if(cfg.auto&&now>=nextAll){nextAll=now+30*MIN;run('Refresh',()=>refresh())}
if(now>=nextRaid&&data.planets.length){nextRaid=now+10*MIN;loadRaids().catch(e=>log('raids',e.message))}
if(cfg.auto&&now>=nextBook&&prices.regionId){nextBook=now+HOUR;run(cfg.hub+' market',loadBook)}}
function prune(){const n=Date.now();sql('DELETE FROM alerts WHERE at<?').run(n-90*DAY);
sql('DELETE FROM sprice WHERE at<? AND at NOT IN (SELECT MAX(at) FROM sprice GROUP BY type,at/86400000)').run(n-60*DAY)}

/* ---------- API ---------- */
const pend=new Map();
const pub=c=>({id:c.id,name:c.name,bad:!!c.bad,scopes:Object.fromEntries([['base',S_REQ.every(s=>has(c,s))],...Object.entries(S_OPT).map(([k,s])=>[k,has(c,s)])])});
const status=()=>({rev,busy,at:data.at,errors:lastErr,next:cfg.auto?nextAll:null});
const state=()=>({...status(),cfg,chars:chars().map(pub),data,prices,names,raids,hasWebhook:!!kv.get('webhook',''),alerts:sql('SELECT at,txt FROM alerts ORDER BY at DESC LIMIT 20').all(),bookAt:book?.at||null,bookName:book?names['loc'+book.id]?.n||null:null});
function sales(){const orders=sql('SELECT * FROM orders ORDER BY issued DESC').all(),mine=new Set(orders.map(o=>o.id));
for(const o of orders){const b=book&&book.id===o.loc?book.o[o.type]:null;if(b&&!o.buy){const l=b.s.find(x=>!mine.has(x[2]));o.low=l?l[0]:null;o.checked=true}}
return{tx:sql('SELECT * FROM tx WHERE at>? ORDER BY at DESC').all(Date.now()-366*DAY),orders,daily:sql('SELECT * FROM daily ORDER BY day').all()}}
const mining=()=>({rows:sql('SELECT day,char,type,sys,qty FROM mining WHERE day>? ORDER BY day DESC').all(new Date(Date.now()-366*DAY).toISOString().slice(0,10)),ore});
const ratting=()=>({rows:sql('SELECT char,at,ess,amt,tax,sys,npc FROM ratting WHERE at>? ORDER BY at DESC').all(Date.now()-366*DAY).map(r=>({...r,npc:JSON.parse(r.npc||'[]')})),sites:sql('SELECT * FROM sites WHERE t0>? ORDER BY t0 DESC').all(Date.now()-366*DAY),now:Date.now()});
function wipe(id,what){if(what!=='orders'){sql('DELETE FROM ratting WHERE char=?').run(id);sql('DELETE FROM tx WHERE char=?').run(id);sql('DELETE FROM kv WHERE k=?').run('walletTo'+id)}if(what!=='wallet')sql('DELETE FROM orders WHERE char=?').run(id)}
const bad=(m,s=400)=>{const e=new Error(m);e.http=s;throw e};
/* one solar system's planets; never changes, so it is kept for good once complete */
const PT={2016:'barren',11:'temperate',2014:'oceanic',2015:'lava',13:'gas',12:'ice',2017:'storm',2063:'plasma'},AU=149597870700;
async function system(name){name=String(name||'').trim().slice(0,60);if(!name)bad('Enter a system name');const key='system:'+name.toLowerCase(),hit=kv.get(key,null);if(hit)return hit;
const ids=await esi('/universe/ids/',null,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify([name])}),f=ids.systems?.[0];if(!f)bad('No system called "'+name+'". Type the full name.',404);
const s=await esi(`/universe/systems/${f.id}/`),planets=await Promise.all((s.planets||[]).map(async({planet_id:id})=>{const p=await esi(`/universe/planets/${id}/`),q=p.position;return{id,name:p.name,type:PT[p.type_id]||'other',au:Math.hypot(q.x,q.y,q.z)/AU,radius:await radius(id)}}));
let region='';try{const c=await esi(`/universe/constellations/${s.constellation_id}/`);region=(await esi(`/universe/regions/${c.region_id}/`)).name}catch{}
planets.sort((a,b)=>a.au-b.au);const o={id:f.id,name:s.name,sec:s.security_status,region,planets};if(planets.every(p=>p.radius))kv.set(key,o);return o}
/* ratting sites the player logs: Start, Done, or typed in afterwards. One character can only be in one site at a time */
const word=v=>String(v??'').trim().slice(0,60);
const siteCheck=(b,id)=>{const o={ship:word(b.ship),fit:word(b.fit),esc:word(b.esc),rare:word(b.rare),char:+b.char,type:String(b.type||'').trim().slice(0,40),t0:Math.round(+b.t0),t1:b.t1==null?null:Math.round(+b.t1),loot:+b.loot||0},now=Date.now();
if(!sql('SELECT 1 FROM chars WHERE id=?').get(o.char))bad('Pick a character');if(!o.type)bad('Pick a site type');if(!(o.t0>0)||o.t0>now+MIN)bad('Check the start time');if(!(o.loot>=0&&o.loot<1e13))bad('Check the loot value');
if(o.t1!==null&&(!(o.t1>o.t0)||o.t1>now+MIN))bad('The finish must be after the start, and not in the future');if(o.t1!==null&&o.t1-o.t0>12*HOUR)bad('That is over 12 hours. Check the times');
const x=sql('SELECT * FROM sites WHERE char=? AND id<>?').all(o.char,id||0).find(s=>s.t0<(o.t1??1/0)-MIN&&(s.t1??1/0)>o.t0+MIN);if(x)bad('That overlaps another logged site ('+x.type+')'+(x.t1===null?', which is still running':''));return o};
const siteAdd=o=>sql('INSERT INTO sites(char,type,t0,t1,loot,ship,fit,esc,rare) VALUES(?,?,?,?,?,?,?,?,?)').run(o.char,o.type,o.t0,o.t1,o.loot,o.ship,o.fit,o.esc,o.rare);
const R={
'POST /api/site-start':(u,b)=>{const now=Date.now();txn(()=>{sql('UPDATE sites SET t1=MAX(?,t0+1000) WHERE char=? AND t1 IS NULL').run(now,+b.char);siteAdd(siteCheck({char:b.char,type:b.type,ship:b.ship,fit:b.fit,t0:now},0))});bump();return{ok:true}},
'POST /api/site-done':(u,b)=>{sql('UPDATE sites SET t1=MAX(?,t0+1000) WHERE id=? AND t1 IS NULL').run(Date.now(),+b.id);bump();return{ok:true}},
'POST /api/site-save':(u,b)=>{const id=+b.id||0,o=siteCheck(b,id);if(id)sql('UPDATE sites SET char=?,type=?,t0=?,t1=?,loot=?,ship=?,fit=?,esc=?,rare=? WHERE id=?').run(o.char,o.type,o.t0,o.t1,o.loot,o.ship,o.fit,o.esc,o.rare,id);else siteAdd(o);bump();return{ok:true}},
'POST /api/site-find':(u,b)=>{if(!['esc','rare'].includes(b.k))bad('Unknown field');sql(`UPDATE sites SET ${b.k}=? WHERE id=?`).run(word(b.v),+b.id);bump();return{ok:true}},
'POST /api/site-delete':(u,b)=>{sql('DELETE FROM sites WHERE id=?').run(+b.id);bump();return{ok:true}},
'GET /api/system':u=>system(u.searchParams.get('name')),
'GET /api/health':()=>{sql('SELECT 1').get();return{ok:true}},
'GET /api/status':status,'GET /api/state':state,'GET /api/assets':()=>({chars:Object.fromEntries(chars().map(c=>[c.id,kv.get('assets:'+c.id,null)]).filter(x=>x[1])),types,prices:wide.p}),
'GET /api/sales':sales,'GET /api/mining':mining,'GET /api/ratting':ratting,
'GET /api/book':u=>{const t=+u.searchParams.get('type'),b=book?.o[t];return{at:book?.at||null,has:!!book,sells:b?.s||[],buys:b?.b||[],hist:sql('SELECT at,sell,buy FROM sprice WHERE type=? ORDER BY at').all(t)}},
'POST /api/cfg':(u,b)=>{const hub=cfg.hub;for(const[k,v]of Object.entries(b)){if(!(k in DEF))continue;const d=DEF[k];
if(typeof d==='number'){if(!Number.isFinite(+v))bad('Not a number: '+k);cfg[k]=+v}else if(typeof d==='boolean')cfg[k]=!!v;else if(typeof d==='string')cfg[k]=String(v).trim().slice(0,300);else if(v&&typeof v==='object'&&!Array.isArray(v))cfg[k]=v}
kv.set('cfg',cfg);bump();if(cfg.hub!==hub)run('Prices',async()=>{await loadPrices();nextBook=0});return{ok:true}},
'POST /api/login':(u,b)=>{if(!cfg.clientId)bad('Enter your EVE Client ID in Settings first');const v=b64u(crypto.randomBytes(32)),st=b64u(crypto.randomBytes(16)),opt=Object.keys(S_OPT).filter(k=>b.optional?.includes(k));
for(const[k,p]of pend)if(p.t<Date.now()-15*MIN)pend.delete(k);pend.set(st,{v,t:Date.now()});
if(!cfg.callback){cfg.callback=String(b.callback||'');kv.set('cfg',cfg)}
return{url:SSO+'/authorize?'+new URLSearchParams({response_type:'code',redirect_uri:cfg.callback,client_id:cfg.clientId,scope:[...S_REQ,...opt.map(k=>S_OPT[k])].join(' '),code_challenge:b64u(crypto.createHash('sha256').update(v).digest()),code_challenge_method:'S256',state:st})}},
'POST /api/callback':async(u,b)=>{const p=pend.get(b.state);if(!p)bad('Login expired or did not start here. Try again.');pend.delete(b.state);
const t=await token({grant_type:'authorization_code',code:String(b.code),client_id:cfg.clientId,code_verifier:p.v}),id=addChar(t);run('Refresh',()=>refresh([id])).then(()=>{nextBook=0});return{ok:true,name:jwt(t.access_token).name}},
'POST /api/import':async(u,b)=>{if(chars().length||kv.get('imported',false))return{ok:false};const l=Array.isArray(b.chars)?b.chars:[];
if(b.cfg)for(const k of Object.keys(DEF))if(b.cfg[k]!==undefined&&b.cfg[k]!==null&&typeof b.cfg[k]===typeof DEF[k])cfg[k]=b.cfg[k];kv.set('cfg',cfg);
let n=0;for(const c of l)if(c.refresh)try{const t=await token({grant_type:'refresh_token',refresh_token:c.refresh,client_id:cfg.clientId});t.refresh_token=t.refresh_token||c.refresh;addChar(t);n++}catch(e){lastErr.push({at:Date.now(),t:c.name+': '+e.message})}
if(n||!l.length)kv.set('imported',true);if(n){nextAll=Date.now()+30*MIN;run('Refresh',()=>refresh())}bump();return{ok:true,moved:n}},
'POST /api/remove':async(u,b)=>{const id=+b.id,c=sql('SELECT * FROM chars WHERE id=?').get(id);if(!c)return{ok:true};
sql('DELETE FROM chars WHERE id=?').run(id);wipe(id);sql('DELETE FROM sites WHERE char=?').run(id);sql('DELETE FROM kv WHERE k=?').run('assets:'+id);sql('DELETE FROM mining WHERE char=?').run(id);sql('DELETE FROM daily WHERE char=?').run(id);data.planets=data.planets.filter(p=>p.char!==id);for(const k of['skills','sync','info','assets','training','jobs','allSkills'])if(data[k])delete data[k][id];delete cfg.shipTo[id];delete cfg.brokerBy[id];kv.set('cfg',cfg);saveData();
if(c.refresh)fetch(SSO+'/revoke',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token_type_hint:'refresh_token',token:c.refresh,client_id:cfg.clientId}),signal:AbortSignal.timeout(15000)}).catch(()=>{});return{ok:true}},
'POST /api/refresh':(u,b)=>{if(busy)return{ok:true};const only=Array.isArray(b.only)?b.only.map(Number):null;if(!only)nextAll=Date.now()+30*MIN;run('Refresh',()=>refresh(only));if(!only&&!(book?.at>Date.now()-5*MIN))run(cfg.hub+' market',loadBook);return{ok:true}},
'POST /api/prices':()=>{run('Prices',loadPrices);return{ok:true}},
'POST /api/webhook':async(u,b)=>{const w=String(b.url||'').trim();if(!w){kv.set('webhook','');bump();return{ok:true}}
if(!(process.env.TEST_HOOK&&w.startsWith(process.env.TEST_HOOK))&&!/^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(w))bad('That is not a Discord webhook address');kv.set('webhook',w);bump();return{ok:true}},
'POST /api/webhook-test':async()=>{if(!await discord(['Test message. Alerts are working.'],'Eve App'))bad('Save a webhook address first');return{ok:true}}};
function addChar(t){const j=jwt(t.access_token),id=+String(j.sub).split(':')[2],sc=[].concat(j.scp||[]).join(' ');if(!id)bad('EVE sent no character');
sql('INSERT INTO chars(id,name,refresh,access,exp,scopes,bad,ord) VALUES(?,?,?,?,?,?,0,(SELECT COALESCE(MAX(ord),0)+1 FROM chars)) ON CONFLICT(id) DO UPDATE SET name=excluded.name,refresh=excluded.refresh,access=excluded.access,exp=excluded.exp,scopes=excluded.scopes,bad=0').run(id,j.name,t.refresh_token,t.access_token,Date.now()+t.expires_in*1000-60000,sc);
if(!sc.includes(S_OPT.wallet))wipe(id,'wallet');if(!sc.includes(S_OPT.orders))wipe(id,'orders');if(!sc.includes(S_OPT.mining))sql('DELETE FROM mining WHERE char=?').run(id);for(const k of Object.keys(names))if(names[k]?.x)delete names[k];bump();return id}
const srv=http.createServer(async(req,res)=>{const u=new URL(req.url,'http://x'),send=(s,o)=>{res.writeHead(s,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(o))};
try{const f=R[req.method+' '+u.pathname];if(!f)return send(404,{error:'Not found'});let b={};
if(req.method==='POST'){if(req.headers['x-pi']!=='1')return send(403,{error:'Forbidden'}); // custom header blocks cross-site posts
let n=0;const l=[];for await(const c of req){n+=c.length;if(n>1e6)return send(413,{error:'Too large'});l.push(c)}if(n)try{b=JSON.parse(Buffer.concat(l).toString())||{}}catch{return send(400,{error:'Bad JSON'})}}
send(200,await f(u,b))}catch(e){if(!e.http)log(req.method,u.pathname,e.message);send(e.http||502,{error:e.message})}});
srv.listen(PORT,process.env.BIND||'127.0.0.1',()=>log('Eve App server on',srv.address().port,'database',DBFILE));
nextAll=data.at&&data.planets.every(p=>p.links)?Math.max(Date.now()+5000,Date.parse(data.at)+30*MIN):0;prune();
setInterval(tickJobs,+(process.env.TICK||15000));setInterval(()=>{alertsCheck()},5*MIN);setInterval(prune,DAY);
for(const s of['SIGTERM','SIGINT'])process.on(s,()=>{srv.close();db.close();process.exit(0)});
