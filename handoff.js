/* 後継サイトへの引き継ぎ（Supabase 中継）。
   端末内の学習記録（回答・おさらい・単語帳・設定・前回の範囲）を、今の「バックアップ書き出し」と同じ形式（version:1）で
   Supabase に預け、引き継ぎコードを受け取る。後継サイトはそのコードで記録を受け取る。

   入口は2つ：
     ・トップに出る「後継サイトへ引き継ぐ」の枠（旧サイトから始める場合）
     ・URL の  #handoff  （後継サイトのリンクから来た場合。預けたら自動で後継サイトへ戻る）
         #handoff=<戻り先URL>  も使える。戻り先は http / https のURLならどのサイトでもよい（そのサイトへコードを付けて返す）。
   後継サイトへは  <後継サイトURL>#akuma-handoff=<コード>  で戻る。
   index.html のグローバル（idb / rq / dbAll / dbMeta / $ / node / normBooks / BOOKS_KEY / words / answerForms / INTERVALS / AUTO_REMOVE_STREAK）と
   AKUMA_SYNC（rpc / select / syncNow / linkStatus）を使う。 */
(function(){
'use strict';
const HCFG=window.AKUMA_HANDOFF||{};
const SHOW=HCFG.show===true;   // true にするまで、ふだんの画面に引き継ぎの枠は出さない（後継サイトのリンク #handoff で来た人には、show に関係なく預けて返す）
const okUrl=u=>{try{const x=new URL(u);return /^https:$/.test(x.protocol)||(x.protocol==='http:'&&/^(localhost|127\.0\.0\.1)$/.test(x.hostname));}catch(_){return false;}};
// 受け取り先（後継サイトの受け取りページ）。何個でも書ける。
//   to:'https://…'                                 … 1つ（名前は name）
//   to:['https://…','https://…']                   … 複数（名前はどれも name）
//   to:[{url:'https://…',name:'Aサイト'},{url:'https://…',name:'Bサイト'}]   … 複数・それぞれ名前つき
const DESTS=(Array.isArray(HCFG.to)?HCFG.to:[HCFG.to]).map(d=>typeof d==='string'?{url:d.trim(),name:''}:d&&typeof d==='object'?{url:String(d.url||'').trim(),name:String(d.name||'')}:null)
  .filter(d=>d&&d.url&&okUrl(d.url)).map(d=>({url:d.url,name:d.name||HCFG.name||'後継サイト'}));
const NAME=DESTS.length?[...new Set(DESTS.map(d=>d.name))].join('・'):(HCFG.name||'後継サイト');
const nameOf=url=>{try{const u=new URL(url);const d=DESTS.find(d=>new URL(d.url).origin===u.origin);return d?d.name:u.host;}catch(_){return HCFG.name||'後継サイト';}};
// 戻り先：どのサイトから来ても、指定された戻り先へコードを付けて返す（http / https のURLなら何でもよい。javascript: などは画面で実行されてしまうので受け付けない）
const okReturn=u=>{try{return /^https?:$/.test(new URL(u).protocol);}catch(_){return false;}};
let busy=false,last=null;

/* ---- 記録をまとめる（端末にある学習記録を「全部」） ----
   形式の詳しい説明は successor/DATA_SPEC.md。件数の数え方 summarize() は、受け取り側と全く同じ式にしてある。 */
const FORMAT='akuma-handoff/2';
const LS_KEYS=['akuma_theme','akuma_info_dismissed','akuma_xmas'];
async function metaAll(){   // meta ストアを全キーそのまま読む（ログイン用トークンだけは外す）
  const d=await idb,s=d.transaction('meta').objectStore('meta');
  const [keys,vals]=await Promise.all([rq(s.getAllKeys()),rq(s.getAll())]);
  const out={};
  keys.forEach((k,i)=>{
    if(k==='handoff')return;                                   // 引き継ぎ自身の控えは入れない
    if(k==='session'){const v=vals[i]||{};out[k]={user_id:v.user_id||null};return;}   // access/refresh トークンは渡さない（なりすまし防止）
    out[k]=vals[i];
  });
  return out;
}
async function waitWords(){for(let i=0;i<150&&!(Array.isArray(words)&&words.length);i++)await new Promise(r=>setTimeout(r,100));return Array.isArray(words)&&words.length>0;}
const byAt=(a,b)=>(a.at||0)-(b.at||0)||(a.answerId<b.answerId?-1:a.answerId>b.answerId?1:0);
function summarize(d){   // ※ successor/akuma-handoff-receive.js の summarize と同じ式
  const A=d.answers||[],R=d.review||[],B=d.books||[],S=(d.stores&&d.stores.sets)||[];
  const days={};A.forEach(a=>{if(a&&a.day)days[a.day]=(days[a.day]||0)+1;});
  const dk=Object.keys(days).sort();
  return {answers:A.length,correct:A.filter(a=>a&&a.correct===true).length,wrong:A.filter(a=>a&&a.correct===false).length,
    unknown:A.filter(a=>a&&a.selectedIndex===-1).length,distinctWords:new Set(A.map(a=>a&&a.wordId)).size,
    days:dk.length,firstDay:dk[0]||null,lastDay:dk[dk.length-1]||null,
    review:R.length,reviewActive:R.filter(r=>r&&r.status==='ACTIVE').length,reviewMastered:R.filter(r=>r&&r.status==='MASTERED').length,reviewRemoved:R.filter(r=>r&&r.status==='REMOVED').length,
    books:B.length,bookWords:B.reduce((n,b)=>n+((b&&b.wordIds)||[]).length,0),
    sets:S.length,setItemsAnswered:S.reduce((n,x)=>n+((x&&x.items)||[]).filter(i=>i&&i.ans).length,0),
    metaKeys:Object.keys((d.stores&&d.stores.meta)||{}).sort().join(','),
    dictionaryWords:((d.dictionary&&d.dictionary.words)||[]).length,dictionaryQuestions:((d.dictionary&&d.dictionary.questions)||[]).length};
}
async function serverPart(){   // サーバー側（Supabase）にある、この端末の分。失敗しても引き継ぎは止めず、理由を記録する
  const out={supabaseUserId:null,dailyCounts:null,link:null,errors:[]};
  if(!window.AKUMA_SYNC||!AKUMA_SYNC.state.enabled){out.errors.push('sync disabled');return out;}
  try{await AKUMA_SYNC.syncNow();}catch(_){}
  try{const s=await dbMeta('session');out.supabaseUserId=s&&s.user_id||null;}catch(_){}
  try{out.dailyCounts=await AKUMA_SYNC.select('/rest/v1/daily_counts?select=day,answers,updated_at&order=day.asc');}catch(e){out.errors.push('dailyCounts: '+(e&&e.message||e));}
  try{out.link=await AKUMA_SYNC.linkStatus();}catch(e){out.errors.push('link: '+(e&&e.message||e));}
  return out;
}
async function collect(){
  const hasWords=await waitWords();
  const server=await serverPart();   // 先にサーバーと同期（初回はここでログイン記録ができる）。そのあとで端末の中身を読むので、写しがずれない
  const [answers,review,sets,meta]=await Promise.all([dbAll('answers'),dbAll('review'),dbAll('sets'),metaAll()]);
  answers.sort(byAt);review.sort((a,b)=>a.wordId<b.wordId?-1:1);sets.sort((a,b)=>(a.created||0)-(b.created||0)||(a.id<b.id?-1:1));
  const books=normBooks(meta[BOOKS_KEY]).items;
  const ls={};LS_KEYS.forEach(k=>{try{const v=localStorage.getItem(k);if(v!==null)ls[k]=v;}catch(_){}});
  // 辞書：全2300語の見出し（wordId→語・意味・品詞）と、記録に出てくる問題の中身（選択肢・正解）。記録を後から読み解けるように
  const qids=new Set();answers.forEach(a=>a&&a.questionId&&qids.add(a.questionId));sets.forEach(x=>(x.items||[]).forEach(i=>i&&i.questionId&&qids.add(i.questionId)));
  const dict={complete:hasWords,words:[],questions:[]};
  if(hasWords){
    dict.words=words.map(w=>({wordId:w.wordId,leapNo:w.leapNo,word:w.word,meaning:w.meaning,pos:w.pos}));
    for(const w of words)for(const q of w.questions)if(qids.has(q.questionId))
      dict.questions.push({questionId:q.questionId,wordId:w.wordId,type:q.type,generated:!!q.gen,prompt:q.prompt,options:q.options||[],correctIndex:q.correctIndex,
        acceptedAnswers:q.type==='typing'?answerForms(w):null});
    dict.missingQuestionIds=[...qids].filter(id=>!dict.questions.some(q=>q.questionId===id)).sort();
  }
  const data={format:FORMAT,version:1,source:'akuma',exportedAt:Date.now(),exportedAtJST:new Date(Date.now()+324e5).toISOString().replace('Z','+09:00'),
    app:{name:'テンシで英単語',swVersion:'akuma-v37',timezone:'Asia/Tokyo',reviewIntervalsDays:INTERVALS.slice(),autoRemoveStreak:AUTO_REMOVE_STREAK,wordCount:hasWords?words.length:null,userAgent:navigator.userAgent},
    device:meta.device||null,lastRange:meta.lastRange||null,settings:meta.settings||null,
    answers,review,books,
    stores:{sets,meta},localStorage:ls,server,dictionary:dict,
    account:{supabaseUserId:server.supabaseUserId}};
  return {data,summary:summarize(data)};
}
const hex=buf=>[...new Uint8Array(buf)].map(b=>b.toString(16).padStart(2,'0')).join('');
function b64(u8){let s='';for(let i=0;i<u8.length;i+=0x8000)s+=String.fromCharCode.apply(null,u8.subarray(i,i+0x8000));return btoa(s);}
function unb64(s){const bin=atob(s),u8=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u8[i]=bin.charCodeAt(i);return u8;}
async function pack(json){
  const bytes=new TextEncoder().encode(json);
  const sha256=hex(await crypto.subtle.digest('SHA-256',bytes));
  if(typeof CompressionStream==='function'){
    try{const gz=new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
      return {payload:b64(gz),enc:'gzip-b64',sha256};}catch(_){}
  }
  return {payload:json,enc:'json',sha256};
}
async function unpackSha(h){   // 受け取り側と同じ手順で展開して SHA-256 を計算する（往復検証用）
  let bytes;
  if(h.enc==='gzip-b64')bytes=new Uint8Array(await new Response(new Blob([unb64(h.payload)]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  else bytes=new TextEncoder().encode(h.payload);
  return hex(await crypto.subtle.digest('SHA-256',bytes));
}

/* ---- 預ける ---- */
async function create(){
  if(!window.AKUMA_SYNC||!AKUMA_SYNC.state.enabled||!AKUMA_SYNC.rpc)throw new Error('同期が設定されていないため、引き継ぎを使えません。');
  if(navigator.onLine===false)throw new Error('オフラインです。ネットにつないでからもう一度押してください。');
  const {data,summary}=await collect();
  if(!data.answers.length&&!data.review.length&&!data.books.length)throw new Error('この端末には引き継ぐ学習記録がありません。');
  const p=await pack(JSON.stringify(data));
  let r;
  try{r=await AKUMA_SYNC.rpc('create_handoff',{p_payload:p.payload,p_enc:p.enc,p_sha256:p.sha256,p_summary:summary});}
  catch(e){if(e&&e.network)throw new Error('通信できませんでした。電波の良いところでもう一度押してください。');throw e;}
  if(!r||!r.code)throw new Error('引き継ぎコードを受け取れませんでした。');
  // 往復検証：預けたものを、後継サイトと同じ方法で受け取り直し、1バイトも違わないことを確かめる
  let back;
  try{back=await AKUMA_SYNC.rpc('claim_handoff',{p_code:r.code});}catch(e){throw new Error('預けた記録の確認に失敗しました。もう一度押してください。（'+(e&&e.message||e)+'）');}
  if(!back||back.payload!==p.payload||back.sha256!==p.sha256||back.enc!==p.enc||(await unpackSha(back))!==p.sha256)
    throw new Error('預けた記録がサーバー上で一致しませんでした。もう一度押してください。');
  try{await dbMeta('handoff',{code:r.code,expires_at:r.expires_at,summary,sha256:p.sha256,at:Date.now()});}catch(_){}
  last={code:r.code,expires_at:r.expires_at,summary,sha256:p.sha256};
  return last;
}
const fmt=c=>c.replace(/(.{4})(?=.)/g,'$1-');
const goUrl=(base,code)=>{const u=new URL(base);u.hash='akuma-handoff='+code;return u.href;};

/* ---- 画面（トップの最上部に枠を出す） ---- */
function box(){
  let b=document.getElementById('handoffBox');if(b)return b;
  b=node('div',undefined,'info-item');b.id='handoffBox';b.style.marginBottom='24px';
  const home=$('home');if(home)home.prepend(b);return b;
}
function render(state){
  const b=box();b.replaceChildren();
  b.append(node('p','このサイトは終了します','label'));
  b.append(node('p','この端末の学習記録（回答の全履歴・おさらいの状態・単語帳・設定）を、'+NAME+'へそのまま引き継げます。','mini'));
  if(state&&state.code){
    const s=state.summary||{};
    b.append(node('p','引き継ぎコード','label'));
    const c=node('p',fmt(state.code));c.style.cssText='font-size:24px;letter-spacing:.12em;margin:4px 0 8px;font-variant-numeric:tabular-nums;user-select:all';b.append(c);
    b.append(node('p','預けた記録：回答 '+(s.answers||0)+'件（'+(s.days||0)+'日分）・おさらい '+(s.review||0)+'語・単語帳 '+(s.books||0)+'冊・出題セット '+(s.sets||0)+'回分','mini'));
    b.append(node('p','✓ サーバーから受け取り直して、1バイトも違わないことを確認済み（照合値 '+String(state.sha256||'').slice(0,12)+'…）','mini'));
    if(state.expires_at)b.append(node('p','有効期限：'+new Date(state.expires_at).toLocaleDateString('ja-JP')+'（期限内なら何度でも受け取れます）','mini'));
    const cp=node('button','コードをコピー','secondary');cp.type='button';
    cp.addEventListener('click',async()=>{try{await navigator.clipboard.writeText(fmt(state.code));cp.textContent='コピーしました';}catch(_){cp.textContent='コードを長押しでコピーしてください';}});
    b.append(cp);
    DESTS.forEach((d,i)=>{const go=node('button',d.name+'で受け取る',i===0?'primary':'secondary');go.type='button';go.style.marginTop='16px';if(i)go.style.marginLeft='8px';
      go.addEventListener('click',()=>{location.href=goUrl(d.url,state.code);});b.append(go);});
    b.append(node('p','この後もこの端末で学習した場合は、もう一度「コードを発行し直す」を押すと最新の記録で預け直します（前のコードは無効になります）。','mini'));
  }
  const btn=node('button',state&&state.code?'コードを発行し直す（最新の記録で預け直す）':'引き継ぎコードを発行する',state&&state.code?'secondary':'primary');btn.type='button';
  if(!(state&&state.code))btn.style.marginTop='16px';
  const msg=node('p','','mini');msg.setAttribute('role','status');
  btn.addEventListener('click',()=>run(false,msg,btn));
  b.append(btn,msg);
}
async function run(auto,msg,btn,returnTo){
  if(busy)return;busy=true;if(btn)btn.disabled=true;
  if(msg)msg.textContent='記録をまとめて預けています…（数秒〜数十秒）';
  try{
    const r=await create();
    render(r);
    if(auto&&returnTo){const m=$('handoffBox').querySelector('p[role=status]');if(m)m.textContent=nameOf(returnTo)+'へ戻ります…';
      setTimeout(()=>{location.href=goUrl(returnTo,r.code);},1200);}
  }catch(e){
    if(msg)msg.textContent=e&&e.message||'引き継ぎできませんでした。';
    else{render(last);const m=$('handoffBox').querySelector('p[role=status]');if(m)m.textContent=e&&e.message||'引き継ぎできませんでした。';}
  }finally{busy=false;if(btn&&btn.isConnected)btn.disabled=false;}
}

/* ---- 後継サイトのリンクから来たとき（#handoff） ---- */
function fromHash(){
  const m=/^#handoff(?:=(.*))?$/.exec(location.hash||'');
  if(!m)return;
  let ret='';try{ret=decodeURIComponent(m[1]||'');}catch(_){}
  try{history.replaceState(null,'',location.pathname+location.search);}catch(_){}
  let target=DESTS.length===1?DESTS[0].url:'';   // 戻り先の指定が無く、受け取り先が複数なら、自動では移らずボタンを出す
  if(ret&&okReturn(ret))target=new URL(ret).href;   // どのサイトからでも、来たサイトへ返す
  const b=box();try{b.scrollIntoView({block:'start'});}catch(_){}
  run(true,null,null,target||'');
}

async function init(){
  if(!$('home'))return;
  let saved=null;try{saved=await dbMeta('handoff');}catch(_){}
  if(saved&&saved.expires_at&&new Date(saved.expires_at)<new Date())saved=null;
  last=saved;
  if(SHOW)render(saved);   // show:false の間は、ふだんの画面に枠を出さない
  fromHash();addEventListener('hashchange',fromHash);   // 後継サイトのリンクから来たときは、show に関係なく預けて返す（そのときだけ枠が出る）
}
window.AKUMA_HANDOFF_API={create,collect,summarize};
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
})();
