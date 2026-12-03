import {copyText} from '/clipboard.mjs';
import {collectionConnectionError,readCollectionWithRetry} from '/collection.mjs';
import {SOURCES,savedRanking,recommendationSections,canonical,TYPE_LABELS,selectionTypes,scoreExplanation,SCORE_WEIGHTS,TYPE_POINTS,HALF_LIFE,PREFERRED_MODEL} from '/news.mjs';
const $=s=>document.querySelector(s),esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let state={articles:[],feedback:[],revision:0},filter='all',busy=false,bridge=null,readOnly=true;
let connectionPending=null;
let collectionMonitor=null;
const embedded=window.self!==window.top;
$('#login-open').hidden=!embedded;
const connectedHint='수집 버튼을 누르면 PC가 최대 10초 안에 요청을 확인합니다. 자동 수집 주기는 없으며 조사 중에는 완료 후 다시 요청할 수 있습니다.';
const missingPreferredModelHint=`현재 PC의 Codex가 ${PREFERRED_MODEL.display_name}을 모델 목록에 반환하지 않았습니다. PC에서 JADEN_CODEX_BIN이 가리키는 Codex 버전을 확인하고, 뉴스 실행 프로그램을 다시 시작한 뒤 연결을 확인하세요.`;
const modelPreferenceKey='jaden-model-preference';
const offlineHint='저장된 기사는 볼 수 있습니다. PC에서 start-news.ps1을 실행하세요. 연결은 자동으로 다시 확인합니다.';
const say=t=>$('#status').textContent=t;
async function api(path,body,stop){
  const timeout=AbortSignal.timeout(20000);
  const signal=stop?AbortSignal.any([timeout,stop]):timeout;
  const r=await fetch(path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined,cache:'no-store',signal});
  if(!r.ok){
    const d=await r.json().catch(()=>null);
    if(r.status===401&&!['/api/login','/api/logout'].includes(path)&&!stop?.aborted)showLogin();
    throw Object.assign(new Error(d?.error||'요청을 처리하지 못했습니다.'),{status:r.status});
  }
  return r.json();
}
const labels={news:'뉴스',official:'공식 발표',report:'리포트',launch:'신제품',free:'무료 사용·토큰',leader:'리더 발언',deal:'투자·거래',policy:'정책',security:'보안',research:'연구',business:'경영',other:'기타'};
const time=s=>new Date(s).toLocaleString('ko-KR',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
// Retain open articles when feedback or filters repaint the ranked list.
const expandedArticles=new Set();
function card(a,i,row=false){
 const types=a.selectionTypes||selectionTypes(a),id='article-'+(row?'more-':'top-')+i,open=expandedArticles.has(a.url);
 const related=a.related||[];
 const explanation=scoreExplanation(a);
 return `<article class="news-item nw-row" data-url="${esc(a.url)}" data-expanded="${open}"><div class="news-head">
 <span class="nw-rank">${String(a.rank||i+1).padStart(2,'0')}</span>
 <span class="news-publisher">${esc(a.publisher)}</span>
 <div class="news-headline"><button class="news-toggle news-head-title" data-toggle aria-expanded="${open}" aria-controls="${id}"><span class="news-title-text">${esc(a.titleKo)}</span><span class="news-chevron" aria-hidden="true">⌄</span></button><span class="news-types" aria-label="선정 유형">${types.map(t=>`<span class="nw-badge">${esc(TYPE_LABELS[t])}</span>`).join('')}</span></div>
 <strong class="news-head-score" aria-live="polite">${a.score}<small>점</small></strong><div class="nw-votes"><button class="nw-vote" data-vote="1" aria-label="좋아요" aria-pressed="${a.vote===1}" title="좋아요 +5점">👍</button><button class="nw-vote" data-vote="-1" aria-label="싫어요" aria-pressed="${a.vote===-1}" title="싫어요 −5점">👎</button></div>
 </div><div class="news-body" id="${id}" ${open?'':'hidden'}>
 <div class="nw-badges"><span class="nw-badge">${esc(labels[a.kind]||a.kind)}</span><span class="nw-badge">${a.assessment==='reference'?'원문 미확인 · 임시 순위':a.assessment==='basic'?'기본 평가 · AI 대기':'AI 평가'}</span></div>
 ${a.title!==a.titleKo?`<p class="nw-original">${esc(a.title)}</p>`:''}
 <h3 class="news-detail-heading">기사 요약</h3><p class="article-summary">${esc(a.displaySummary||a.summary||'저장된 요약이 없습니다.')}</p>
 <p class="nw-source"><strong>${esc(a.publisher)}</strong><time datetime="${esc(a.publishedAt)}">게재 ${time(a.publishedAt)}</time></p>
 <div class="score-panel"><strong class="nw-score">${a.score}<small> / 100점</small></strong><p class="score-formula">내 평가 ${a.feedbackScore>0?'+':''}${a.feedbackScore||0}점 · 좋아요 +5 / 싫어요 −5</p></div>
 <h3 class="news-detail-heading">점수 산정 근거</h3><p class="score-breakdown">${esc(explanation.formula)}</p>
 <ul class="nw-why">${explanation.items.map(item=>`<li data-score-key="${item.key}"><strong>${item.sign<0?'− ':''}${esc(item.display)}</strong>: ${esc(item.description)}</li>`).join('')}${explanation.notes.map(note=>`<li>${esc(note)}</li>`).join('')}</ul>
 ${related.length?`<details class="nw-related"><summary>${a.mergedCount?`유사 기사 ${a.mergedCount}건 통합 · `:''}관련 보도 ${related.length}개</summary><ul>${related.map(r=>`<li><a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer"><b>${esc(r.publisher)}</b> ${esc(r.title)}</a></li>`).join('')}</ul></details>`:''}
 <div class="nw-card-foot"><a class="nw-pill" href="${esc(a.url)}" target="_blank" rel="noopener noreferrer">원문가기 ↗</a><button class="nw-pill nw-copy" data-copy>원문복사</button></div></div></article>`;
}
function paint(){const all=savedRanking(state),sections=recommendationSections(all);if(all.length)$('#top').innerHTML=sections.top.map((a,i)=>card(a,i)).join('');else if(state.articles.length)$('#top').innerHTML='<p class="nw-empty">표시할 기사가 없습니다. 평가를 확인하거나 다시 수집하세요.</p>';
$('#more').innerHTML=sections.more.map((a,i)=>({a,i:i+6})).filter(({a})=>filter==='all'||a.kind===filter).map(({a,i})=>card(a,i,true)).join('')||'<p class="nw-empty">추가 기사가 없습니다.</p>';
$('#built').textContent=state.collectedAt?`마지막 조사 ${time(state.collectedAt)} · ${all.length}개 수집 · 최대 50위 표시 · 유사 기사 중복 ${sections.groupedCount}개 관련 보도 통합 · ${state.model==='source-ranking'?'원문 기반 기본 평가':(state.model===PREFERRED_MODEL.slug?PREFERRED_MODEL.display_name:state.model)||'ChatGPT'} · 최신성은 수집 시각 기준 · 평가는 즉시 점수·순위 반영`:'수집된 기사가 없습니다.';
const fullProfile=state.profile||'',sentenceEnd=fullProfile.indexOf('. '),profileSummary=sentenceEnd>=0?fullProfile.slice(0,sentenceEnd+1):fullProfile;$('#profile').textContent=profileSummary.length>180?profileSummary.slice(0,180)+'…':profileSummary;$('#profile').title=fullProfile;
const sourceNames={consulting:'컨설팅·리서치사',openai:'OpenAI 공식',anthropic:'Anthropic·Claude 공식'};
const sourceCounts=Object.entries(sections.sourceCoverage).filter(([,item])=>item.target).map(([source,item])=>`${sourceNames[source]} ${item.count}건 (목표 ${item.target}건)`);
$('#warnings').textContent=[...sourceCounts,...(fullProfile?['취향 분석 상세\n'+fullProfile]:[]),...(state.coverage||[]).map(c=>`${c.publisher}: ${c.status==='discovered'?'발견 후보 '+c.count+'개':c.status==='searched'?'보완 웹 조사 실행':c.status==='failed'?'보완 조사 실패':'웹 조사 필요'}`),...(state.warnings||[])].join('\n')||'별도로 보고된 확인 한계가 없습니다.';
paintFeedback();applyRole();}
let feedbackLimit=50;
function paintFeedback(){const recent=[...state.feedback].sort((a,b)=>Date.parse(b.updatedAt)-Date.parse(a.updatedAt));$('#feedback-list').innerHTML=`<h3>평가 저장 현황 · ${state.feedback.length}개</h3><p class="nw-hint">목록 조회는 AI를 호출하지 않습니다. 최근 평가 일부만 다음 수집에 반영하며 기록은 삭제할 때까지 보관합니다.</p>${recent.slice(0,feedbackLimit).map(f=>`<div class="feedback-row"><span>${f.vote===1?'👍':'👎'}</span><div class="feedback-content"><a href="${esc(f.url)}" target="_blank" rel="noopener noreferrer">${esc(f.title||f.url)}</a><small>${esc(f.publisher||new URL(f.url).hostname)} · ${f.title&&f.summary?'내용 저장됨':f.contentStatus==='failed'?'원문 접근 실패 · 다음 수집에서 재시도':'주소 저장됨 · 다음 수집에서 내용 확인'}${Date.now()-Date.parse(f.updatedAt)>60*86400000?' · 취향 반영 기간 만료':''}</small>${f.summary?`<p>${esc(f.summary.slice(0,180))}</p>`:''}</div><button data-remove="${esc(f.url)}" aria-label="평가 삭제">×</button></div>`).join('')||'<p class="nw-hint">기사에 평가를 남기거나 좋아하는 기사 주소를 등록하세요.</p>'}`;$('#feedback-more').hidden=recent.length<=feedbackLimit;}
$('#feedback-more').onclick=()=>{feedbackLimit+=50;paintFeedback();};
async function load(signal){const next=await api('/api/state',undefined,signal);signal?.throwIfAborted();state=next;paint();}
function preferredModelAvailable(models){
  return models.some(m=>m.slug===PREFERRED_MODEL.slug||m.display_name===PREFERRED_MODEL.display_name);
}
async function readConnection(){
  try{
    bridge=await api('/api/runtime');
    $('#dot').classList.toggle('ready',bridge.connected);
    const select=$('#model');
    const {models}=bridge;
    select.replaceChildren();
    if(bridge.connected&&!preferredModelAvailable(models)){
      const unavailable=new Option(`${PREFERRED_MODEL.display_name} (현재 PC 모델 목록에 없음)`,'');
      unavailable.disabled=true;
      select.add(unavailable);
    }
    for(const model of models)select.add(new Option(model.display_name,model.slug));
    const saved=localStorage.getItem(modelPreferenceKey);
    const selected=models.find(m=>m.slug===saved)||models.find(m=>m.isDefault)||models[0];
    if(selected)select.value=selected.slug;
    return bridge;
  }catch(e){
    bridge=null;
    $('#dot').classList.remove('ready');
    $('#model').hidden=true;
    $('#connection-label').textContent='PC 연결 상태를 확인하지 못했습니다.';
    $('#connection-hint').textContent=e.message;
    return null;
  }finally{
    for(const id of ['connect','open-app','bridge-link','disconnect'])$('#'+id).hidden=true;
  }
}
function connection(){if(!connectionPending)connectionPending=readConnection().finally(()=>{connectionPending=null;applyRole();});return connectionPending;}
$('#model').onchange=()=>localStorage.setItem(modelPreferenceKey,$('#model').value);
$('#check-connection').onclick=()=>connection();
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!readOnly)connection();});
setInterval(()=>{if(!document.hidden&&!readOnly)connection();},60000);
function setBusy(v){busy=v;document.querySelectorAll('.collect,#connect,#disconnect,#model').forEach(b=>b.disabled=v);$('#progress').hidden=!v;}
function applyRole(){['likes','collect','history','user-management','check-connection'].forEach(id=>$('#'+id).hidden=readOnly);$('#gmail-connect').hidden=currentRole!=='owner';document.querySelectorAll('.nw-votes').forEach(el=>el.hidden=readOnly);if(readOnly){$('#model').hidden=true;$('#connection-label').textContent='조회 전용 계정';$('#connection-hint').textContent='관리자가 수집한 뉴스와 추천 순위를 볼 수 있습니다. 저장된 뉴스와 최신 평가가 반영된 점수·순위가 표시됩니다.';}if(!readOnly&&bridge){
  $('#model').hidden=!bridge.connected&&!bridge.models.length;
  $('#connection-label').textContent=bridge.connected?`PC 앱 연결됨 · ${bridge.planType||'내 계정'}`:'PC 실행 프로그램이 오프라인입니다.';
  $('#connection-hint').textContent=bridge.connected
    ? connectedHint+(preferredModelAvailable(bridge.models)?'':` ${missingPreferredModelHint}`)
    : offlineHint;
}else if(!readOnly&&$('#connection-label').textContent==='조회 전용 계정'){$('#connection-label').textContent='PC 연결 확인 중';}}
async function trackCollection(submit=false){
  if(readOnly||busy)return;
  const monitor=new AbortController(),{signal}=monitor;
  collectionMonitor=monitor;
  const progress=message=>{if(!signal.aborted)$('#progress-text').textContent=message;};
  const retry=(read,message)=>readCollectionWithRetry(read,{signal,onRetry:()=>progress(message)});
  const readActive=async()=>(await api('/api/jobs/active',undefined,signal)).job;
  const reconnect='진행 상태 연결이 지연되고 있습니다. 잠시 후 자동으로 다시 확인합니다.';
  let accepted=false,completed=false;
  setBusy(true);
  try{
    progress(submit?'수집 요청을 보내고 있습니다…':'진행 중인 수집을 확인하고 있습니다…');
    let job;
    if(submit){
      say('');
      const model=$('#model').value||(await connection())?.models[0]?.slug;
      if(!model)throw new Error('사용 가능한 모델이 없습니다. PC 연결을 확인하세요.');
      try{job=await api('/api/collect',{model},signal);}
      catch(error){
        if(signal.aborted||!collectionConnectionError(error))throw error;
        job=await retry(readActive,reconnect);
        if(!job)throw new Error(error.status===503&&error.message.includes('오프라인')?error.message:'수집 요청의 접수 여부를 확인하지 못했습니다. 잠시 후 다시 시도하세요.');
      }
    }else{
      job=await retry(readActive,reconnect);
      if(!job)return;
    }
    accepted=true;
    for(;;){
      progress(job.message||'PC 앱이 기사를 조사하고 있습니다…');
      if(job.status==='failed'){say(`${job.error||'기사 조사를 완료하지 못했습니다.'} 이전 결과를 표시합니다.`);return;}
      if(job.status==='completed')break;
      await new Promise(resolve=>setTimeout(resolve,10000));
      job=await retry(()=>api('/api/jobs/'+job.id,undefined,signal),reconnect);
    }
    completed=true;
    progress('수집 완료. 저장된 기사와 순위를 불러오고 있습니다…');
    await retry(()=>load(signal),'수집은 완료됐습니다. 결과 화면을 다시 불러오고 있습니다…');
    say('새 기사 조사와 순위 갱신을 완료했습니다.');
  }catch(error){
    if(signal.aborted)return;
    if(completed)say('수집은 완료됐습니다. 저장된 결과를 보려면 화면을 새로고침하세요.');
    else if(accepted)say('수집 진행 상태를 확인하지 못했습니다. 화면을 다시 열면 진행 중인 작업을 확인합니다.');
    else if(submit)say(collectionConnectionError(error)&&!error.status?'사이트 응답이 지연되고 있습니다. 잠시 후 다시 확인하세요.':error.message);
  }finally{
    if(collectionMonitor===monitor){collectionMonitor=null;setBusy(false);}
  }
}
$('#collect').onclick=()=>trackCollection(true);
$('#likes').onclick=()=>{$('#dialog-title').textContent='좋아하는 기사 등록';$('#likes-form').hidden=false;$('#likes-message').textContent='';feedbackLimit=50;paintFeedback();$('#dialog').showModal();};$('#history').onclick=()=>{$('#dialog-title').textContent='평가 저장 현황';$('#likes-form').hidden=true;$('#likes-message').textContent='';feedbackLimit=50;paintFeedback();$('#dialog').showModal();};$('#close').onclick=()=>$('#dialog').close();
$('#likes-form').onsubmit=async e=>{e.preventDefault();const b=$('#save-likes');b.disabled=true;b.textContent='저장 중…';$('#likes-message').textContent='';try{const urls=[...new Set($('#urls').value.split(/\s+/).filter(Boolean).map(canonical))];if(!urls.length||urls.length>10)throw new Error('기사 주소를 1~10개 입력하세요.');state=await api('/api/likes',{urls});$('#urls').value='';feedbackLimit=50;paint();const message=`기사 ${urls.length}개 주소를 저장했습니다. 이미 등록한 주소는 중복 저장하지 않습니다. 다음 수집에서 원문을 확인해 취향에 반영합니다.`;$('#likes-message').textContent=message;say(message);}catch(err){$('#likes-message').textContent=err.message;}finally{b.disabled=false;b.textContent='기사 저장';}};
document.addEventListener('click',async e=>{const toggle=e.target.closest('[data-toggle]');if(toggle){const article=toggle.closest('[data-url]'),open=toggle.getAttribute('aria-expanded')!=='true';toggle.setAttribute('aria-expanded',String(open));article.dataset.expanded=String(open);article.querySelector('.news-body').hidden=!open;if(open)expandedArticles.add(article.dataset.url);else expandedArticles.delete(article.dataset.url);return;}const vote=e.target.closest('[data-vote]'),copy=e.target.closest('[data-copy]'),remove=e.target.closest('[data-remove]'),f=e.target.closest('[data-filter]');if(f){filter=f.dataset.filter;document.querySelectorAll('[data-filter]').forEach(b=>b.setAttribute('aria-pressed',String(b===f)));paint();return;}try{if(vote){const a=state.articles.find(a=>a.url===vote.closest('[data-url]').dataset.url);const prior=state.feedback.find(f=>f.url===a.url);const voteButtons=document.querySelectorAll('[data-vote]');voteButtons.forEach(b=>b.disabled=true);state=await api('/api/feedback',{url:a.url,vote:prior?.vote===Number(vote.dataset.vote)?0:Number(vote.dataset.vote),title:a.title,summary:a.summary});paint();say('평가를 저장하고 점수·순위에 반영했습니다. 다음 수집의 기사 선정에도 반영됩니다.');}if(remove){state=await api('/api/feedback',{url:remove.dataset.remove,vote:0});paint();}if(copy){const a=state.articles.find(a=>a.url===copy.closest('[data-url]').dataset.url);const title=copy.closest('[data-url]').querySelector('.news-title-text')?.textContent||a.titleKo||a.title;const text=title+'\n'+a.url;if(await copyText(text)){copy.textContent='복사 완료';setTimeout(()=>{if(copy.isConnected)copy.textContent='원문복사';},1800);say('기사 제목과 원문 주소를 복사했습니다.');}else{$('#copy-text').value=text;$('#copy-dialog').showModal();$('#copy-text').focus();$('#copy-text').select();say('자동 복사가 제한되어 복사할 내용을 열었습니다.');}}}catch(err){say(err.message);if(vote)document.querySelectorAll('[data-vote]').forEach(b=>b.disabled=false);}});
$('#export').onclick=()=>{const data={...state,ranked:savedRanking(state),recommendations:recommendationSections(savedRanking(state)),exportedAt:new Date().toISOString()};const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='jadenainews.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
const scoreCriteria=[
 ['중요도',`0–${SCORE_WEIGHTS.importance}`,'산업 영향, 도입 범위, 구체적인 새 사실'],
 ['취향',`0–${SCORE_WEIGHTS.preference}`,'과거 좋아요와의 적합도'],
 ['선정 유형',`${Math.min(...Object.values(TYPE_POINTS))}–${SCORE_WEIGHTS.category}`,Object.entries(TYPE_POINTS).sort((a,b)=>b[1]-a[1]).map(([type,points])=>`${TYPE_LABELS[type]} ${points}점`).join(' · ')+'<br>유형이 여러 개면 가장 높은 점수 하나를 적용합니다.'],
 ['근거',`0–${SCORE_WEIGHTS.evidence}`,'원문과 확인 가능한 근거의 신뢰성'],
 ['최신성',`0–${SCORE_WEIGHTS.freshness}`,`수집 시각 기준으로 뉴스 ${HALF_LIFE.news}시간·공식 발표 ${HALF_LIFE.official}시간·리포트 ${HALF_LIFE.report}시간마다 절반`],
 ['부정 취향',`−${SCORE_WEIGHTS.dislike}–0`,'과거 싫어요 기사와의 유사도'],
 ['내 평가',`±${SCORE_WEIGHTS.feedback}`,`좋아요 +${SCORE_WEIGHTS.feedback}점 · 싫어요 −${SCORE_WEIGHTS.feedback}점 · 다시 누르면 취소`]
];
$('#score-criteria').innerHTML=scoreCriteria.map(([label,range,rule])=>`<tr><th scope="row">${label}</th><td>${range}</td><td>${rule}</td></tr>`).join('');
$('#sources').innerHTML=SOURCES.map(([n,d])=>`<a href="https://${d}" target="_blank" rel="noopener noreferrer">${esc(n)} ↗</a>`).join('');
let users=[],userFilter='all',currentUserEmail='',currentRole='viewer',passwordTarget='';
const userLabels={pending:'첫 접속 대기',active:'활성',disabled:'사용 중지'};
function paintUsers(){const shown=users.filter(u=>userFilter==='all'||(userFilter==='admin'?['owner','admin'].includes(u.role):u.role==='viewer'));$('#user-list').innerHTML=shown.map(u=>`<div class="user-row"><div><strong>${esc(u.name||u.email)}</strong><p>${esc(u.email)}</p><label class="user-id-field">아이디<input data-login-id value="${esc(u.login_id||'')}" maxlength="64" autocomplete="off"></label><button class="nw-btn nw-btn-outline" data-login-user="${esc(u.email)}">아이디 저장</button><small>${u.role==='owner'?'소유자 · 권한 고정':u.role==='admin'?'관리자 · '+userLabels[u.status]:'사용자(조회 전용) · '+userLabels[u.status]}${u.last_seen_at?' · 최근 접속 '+time(u.last_seen_at):''}</small><p class="password-status">${u.password_set?'암호 설정됨'+(u.password_updated_at?' · '+time(u.password_updated_at):''):'암호 설정 필요'}</p></div><div class="user-controls"><label class="news-email-option"><input type="checkbox" data-news-email ${u.news_email_enabled===1?'checked':''} aria-label="${esc(u.email)} News 메일 수신">News 메일 수신</label><button class="nw-btn nw-btn-outline" data-news-email-user="${esc(u.email)}">수신 설정 저장</button>${u.role==='owner'?'':`<label>권한<select data-role-select aria-label="${esc(u.email)} 권한"><option value="viewer" ${u.role==='viewer'?'selected':''}>사용자 (조회 전용)</option><option value="admin" ${u.role==='admin'?'selected':''}>관리자</option></select></label><button class="nw-btn nw-btn-outline" data-role-user="${esc(u.email)}">권한 저장</button><button class="nw-btn nw-btn-outline" data-user="${esc(u.email)}" data-action="${u.status==='disabled'?'enable':'disable'}">${u.status==='disabled'?'재활성화':'사용 중지'}</button>`}${u.role!=='owner'||currentRole==='owner'?`<button class="nw-btn nw-btn-outline" data-password-user="${esc(u.email)}">암호 설정·초기화</button>`:''}${u.role!=='owner'&&u.email!==currentUserEmail?`<button class="nw-btn nw-btn-outline danger" data-delete-user="${esc(u.email)}">계정 삭제</button>`:''}</div></div>`).join('')||'<p class="nw-hint">해당 계정이 없습니다.</p>';}
async function loadUsers(){const result=await api('/api/users');users=result.users;paintUsers();}
$('.user-tabs').onclick=e=>{const b=e.target.closest('[data-user-filter]');if(!b)return;userFilter=b.dataset.userFilter;document.querySelectorAll('[data-user-filter]').forEach(x=>x.setAttribute('aria-pressed',String(x===b)));paintUsers();};
$('#user-form').onsubmit=async e=>{e.preventDefault();e.submitter.disabled=true;try{await api('/api/users',{action:'add',email:$('#user-email').value,name:$('#user-name').value,loginId:$('#user-login-id').value,role:$('#user-role').value,password:$('#user-password').value,newsEmailEnabled:$('#user-news-email').checked});await loadUsers();$('#user-form').reset();$('#user-message').textContent='등록했습니다. 해당 아이디로 로그인할 수 있습니다.';}catch(err){$('#user-message').textContent=err.message;}finally{e.submitter.disabled=false;}};
$('#user-list').onclick=async e=>{const p=e.target.closest('[data-password-user]');if(p){passwordTarget=p.dataset.passwordUser;$('#password-form').reset();$('#password-message').textContent='';$('#password-account').textContent=passwordTarget;$('#password-dialog').showModal();return;}const b=e.target.closest('button[data-user],button[data-role-user],button[data-login-user],button[data-delete-user],button[data-news-email-user]');if(!b)return;if(b.dataset.deleteUser&&!window.confirm('이 계정을 삭제하면 로그인할 수 없습니다. 삭제할까요?'))return;b.disabled=true;try{if(b.dataset.newsEmailUser){await api('/api/users',{action:'set-news-email',email:b.dataset.newsEmailUser,enabled:b.closest('.user-row').querySelector('[data-news-email]').checked});}else if(b.dataset.deleteUser){await api('/api/users',{action:'delete',email:b.dataset.deleteUser});}else if(b.dataset.loginUser){await api('/api/users',{action:'set-login-id',email:b.dataset.loginUser,loginId:b.closest('.user-row').querySelector('[data-login-id]').value});}else if(b.dataset.roleUser){const role=b.closest('.user-row').querySelector('[data-role-select]').value;await api('/api/users',{email:b.dataset.roleUser,action:'set-role',role});}else await api('/api/users',{email:b.dataset.user,action:b.dataset.action});const me=await api('/api/me');currentUserEmail=me.email;currentRole=me.role;readOnly=!['owner','admin'].includes(me.role);applyRole();if(readOnly){$('#user-admin').close();say('조회 전용 사용자로 변경되었습니다.');return;}await loadUsers();$('#user-message').textContent=b.dataset.newsEmailUser?'메일 수신 설정을 저장했습니다.':b.dataset.deleteUser?'계정을 삭제했습니다.':b.dataset.loginUser?'아이디를 저장했습니다.':b.dataset.roleUser?'권한을 저장했습니다. 대상 사용자의 다음 요청부터 적용됩니다. 화면은 새로고침하면 변경된 권한으로 표시됩니다.':'사용자 상태를 저장했습니다.';}catch(err){$('#user-message').textContent=err.message;b.disabled=false;}};
$('#user-management').onclick=async()=>{if(readOnly)return;$('#user-message').textContent='사용자 목록을 불러오고 있습니다…';$('#user-admin').showModal();try{await loadUsers();$('#user-message').textContent='';}catch(e){$('#user-message').textContent=e.message;}};
$('#close-users').onclick=()=>$('#user-admin').close();
$('#user-reload').onclick=()=>loadUsers().catch(e=>$('#user-message').textContent=e.message);
$('#close-password').onclick=()=>{$('#password-dialog').close();$('#password-form').reset();};
$('#password-dialog').addEventListener('close',()=>$('#password-form').reset());
$('#password-form').onsubmit=async e=>{e.preventDefault();const b=e.submitter;if($('#new-password').value!==$('#confirm-password').value){$('#password-message').textContent='새 암호와 확인 입력이 일치하지 않습니다.';return;}b.disabled=true;try{const self=passwordTarget===currentUserEmail;await api('/api/users',{action:'set-password',email:passwordTarget,password:$('#new-password').value});$('#password-dialog').close();$('#password-form').reset();if(self){showLogin();$('#login-password').value='';$('#login-message').textContent='암호를 변경했습니다. 새 암호로 다시 로그인하세요.';}else{await loadUsers();$('#user-message').textContent='암호를 설정했습니다. 대상 계정의 기존 로그인 세션을 종료했습니다.';}}catch(err){$('#password-message').textContent=err.message;}finally{b.disabled=false;}};
function showLogin(){collectionMonitor?.abort();collectionMonitor=null;setBusy(false);readOnly=true;currentUserEmail='';currentRole='viewer';users=[];passwordTarget='';$('#user-list').replaceChildren();$('#feedback-list').replaceChildren();$('#user-form').reset();state={articles:[],feedback:[],revision:0};$('#top').replaceChildren();$('#more').replaceChildren();document.querySelectorAll('dialog[open]').forEach(d=>d.close());$('#news-app').hidden=true;$('#login-screen').hidden=false;applyRole();}
async function mailStatus(){try{const info=await api('/api/gmail-status');$('#mail-status').textContent=info.connected?`Gmail 연결됨 · 수신 설정 ${info.recipientCount}명${info.lastSentAt?' · 마지막 발송 '+time(info.lastSentAt):''}`:info.configured?'Gmail 설정은 저장됐지만 발송 권한 연결이 필요합니다. 소유자가 Gmail 연결 설정을 완료해 주세요.':'Sites 실행 환경에서 읽지 못하는 설정: '+info.missing.join(', ');}catch(e){$('#mail-status').textContent='Gmail 상태 확인 실패: '+e.message;}}
$('#email-news').onclick=async()=>{const b=$('#email-news');b.disabled=true;b.textContent='메일 발송 중…';try{const result=await api('/api/email-news',{});say(`수신 설정된 ${result.recipientCount}명에게 뉴스 메일 ${result.count}건을 발송했습니다. Gmail 접수 완료 · ${time(result.sentAt)}`);await mailStatus();}catch(e){say('메일 발송 실패: '+e.message);}finally{b.disabled=false;b.textContent='뉴스 메일 보내기';}};
async function start(){
  try{const me=await api('/api/me');currentUserEmail=me.email;currentRole=me.role;readOnly=!['owner','admin'].includes(me.role);$('#welcome-title').textContent=`${me.name||me.loginId||'사용자'}님. 환영합니다. 오늘의 SDS 맞춤형 AI News 입니다.`;$('#login-screen').hidden=true;$('#news-app').hidden=false;applyRole();}
  catch(error){showLogin();if(error.status!==401)$('#login-message').textContent='사이트 연결을 확인한 뒤 화면을 새로고침하세요.';return;}
  try{await load();}catch(error){if(error.status!==401)say('저장된 뉴스 목록을 불러오지 못했습니다. 화면을 새로고침하면 다시 확인합니다.');}
  void mailStatus();
  if(!readOnly){void connection();void trackCollection();}
}
$('#login-form').onsubmit=async e=>{e.preventDefault();const b=e.submitter;b.disabled=true;$('#login-message').textContent='로그인 확인 중…';try{await api('/api/login',{loginId:$('#login-id').value,password:$('#login-password').value,embedded});$('#login-password').value='';try{await api('/api/me');}catch(err){if(embedded)throw new Error('이 브라우저에서는 화면 안의 로그인을 유지하지 못했습니다. 새 탭에서 로그인해주세요.');throw err;}$('#login-message').textContent='';await start();}catch(err){$('#login-message').textContent=err.message;}finally{b.disabled=false;}};
$('#logout').onclick=async()=>{try{await api('/api/logout',{embedded});showLogin();$('#login-password').value='';$('#login-message').textContent='로그아웃했습니다.';}catch(e){say(e.message);}};
$('#close-copy').onclick=()=>$('#copy-dialog').close();
applyRole();start();
