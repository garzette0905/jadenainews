import {spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {mkdir,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {agentTopicBonus,researchInstructions,researchInput,validateResearch,canonical,MAX_ARTICLES,basicArticle,prioritySourceGroup,recommendationSections,rankArticles,reserveSourceCandidates,RECOMMENDATION_LIMIT,SOURCES,mergeFeedbackDetails,collectionModels} from '../shared/news.mjs';
import {discoverCandidates,selectCandidates,sourceSearchBatches} from './discovery.mjs';
import {referenceTargets} from './reference-targets.mjs';
import {runBatches} from './batches.mjs';
import {fetchEvidence,referenceCandidate,readPreferenceArticles,readEvidenceCache,writeEvidenceCache,verifyPrioritySearchResults} from './evidence.mjs';
import {compactFeedback,assessmentKey,readAssessments,writeAssessments,planAssessments} from './assessment-cache.mjs';
const AI_PHASE_MS=10*60000,AI_BATCH_MS=4*60000;

export class AppClient extends EventEmitter {
  constructor(){super();this.nextId=1;this.pending=new Map();this.process=null;this.ready=null;}
  async start(){if(this.ready)return this.ready;this.ready=this.boot().catch(e=>{this.ready=null;throw e;});return this.ready;}
  async boot(){
    const args=['app-server','--stdio','-c','web_search="live"'];
    for(const f of ['shell_tool','unified_exec','code_mode','multi_agent','apps','remote_plugin','hooks','memories'])args.push('-c',`features.${f}=false`);
    this.process=spawn(process.env.JADEN_CODEX_BIN||'codex',args,{windowsHide:true,stdio:['pipe','pipe','pipe']});
    let buffer='';this.process.stdout.setEncoding('utf8');this.process.stdout.on('data',chunk=>{buffer+=chunk;let at;while((at=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,at);buffer=buffer.slice(at+1);if(!line.trim())continue;try{this.receive(JSON.parse(line));}catch{/* Non-JSON diagnostics are not user data. */}}});
    this.process.stderr.resume();this.process.on('error',()=>this.fail(new Error('PC의 공식 Codex 실행 도구를 시작하지 못했습니다.')));this.process.on('exit',()=>this.fail(new Error('앱 연결이 종료되었습니다. 다시 연결하세요.')));
    await this.request('initialize',{clientInfo:{name:'jaden_ai_news',title:'Jaden AI News',version:'0.2.0'},capabilities:{experimentalApi:true}});this.send({method:'initialized',params:{}});
  }
  send(v){this.process?.stdin.write(JSON.stringify(v)+'\n');}
  receive(message){if(message.id!==undefined&&this.pending.has(message.id)){const p=this.pending.get(message.id);this.pending.delete(message.id);clearTimeout(p.timer);if(message.error)p.reject(new Error(message.error.message||'앱 요청 실패'));else p.resolve(message.result);return;}
    if(message.id!==undefined&&message.method){this.send({id:message.id,error:{code:-32601,message:'뉴스 조사에서는 외부 도구·파일·명령 실행 요청을 허용하지 않습니다.'}});return;}
    if(message.method)this.emit(message.method,message.params);}
  request(method,params,timeout=30000){return new Promise((resolve,reject)=>{const id=this.nextId++;const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('앱 응답을 기다리는 시간이 초과되었습니다.'));},timeout);this.pending.set(id,{resolve,reject,timer});this.send({id,method,params});});}
  fail(error){for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(error);}this.pending.clear();this.ready=null;this.emit('disconnected',error);}
  async status(){await this.start();const {account}=await this.request('account/read',{refreshToken:false});if(!account)return {connected:false,mode:'app',email:'',models:[]};if(account.type!=='chatgpt')throw new Error('앱이 API 키 방식으로 로그인되어 있습니다. ChatGPT 계정 로그인으로 바꿔주세요.');
    const models=[];let cursor;do{const r=await this.request('model/list',{limit:50,includeHidden:false,...(cursor?{cursor}:{})});models.push(...r.data.map(m=>({slug:m.model,display_name:m.displayName,isDefault:m.isDefault})));cursor=r.nextCursor;}while(cursor);models.push({slug:'source-ranking',display_name:'원문 기반 빠른 수집 (AI 평가 대기)',isDefault:false});return {connected:true,mode:'app',email:account.email||'',planType:account.planType,models:collectionModels(models)};}
  async research(input,progress=()=>{}){
    progress('저장한 기사 내용을 확인하고 있습니다 (최대 10개, AI 호출 없음)…');
    const feedbackUpdates=await readPreferenceArticles(input.feedback||[],{now:Date.parse(input.now)});
    input={...input,feedback:compactFeedback(mergeFeedbackDetails(input.feedback||[],feedbackUpdates),Date.parse(input.now))};
    progress('참고 매체의 최신 기사 후보를 수집하고 있습니다…');
    const {candidates,coverage}=await discoverCandidates({now:Date.parse(input.now)});
    const limit=Math.min(MAX_ARTICLES,Math.max(1,Number(input.maxArticles)||MAX_ARTICLES));
    const targets=input.maxArticles?[]:referenceTargets(Date.parse(input.now));
    const targetURLs=new Set(targets.map(t=>canonical(t.url)));
    const selected=selectCandidates(candidates.filter(a=>!targetURLs.has(a.url)),limit);
    const targetCandidates=targets.map(t=>referenceCandidate(t,candidates.find(a=>a.url===t.url)));
    const originalCache=await readEvidenceCache();
    const {evidence,warnings:evidenceWarnings}=await fetchEvidence([...targetCandidates,...selected],{now:Date.parse(input.now),progress,cache:originalCache});
    await writeEvidenceCache(originalCache,Date.parse(input.now));
    const enrich=rows=>rows.map(a=>evidence.get(a.url)||a);
    const articles=new Map(),consulted=new Set(),warnings=[...evidenceWarnings],profiles=[];let searched=false,sourceAccessed=evidence.size>0,quotaError=null;
    for(const row of [...targetCandidates,...selected]){const source=evidence.get(row.url)|| (row.reference?row:null);if(!source)continue;const a=basicArticle(source,input.feedback,Date.parse(input.now));if(a){articles.set(a.url,a);consulted.add(a.url);}}
    await mkdir(new URL('../.runtime/',import.meta.url),{recursive:true});let checkpoint=Promise.resolve();
    if(candidates.length-targetURLs.size>selected.length)warnings.push(`후보 ${candidates.length}개 중 우선 출처·에이전트 주제·최신성을 고려해 비참고 후보 ${selected.length}개의 원문을 검토했습니다.`);
    // Keep verified originals in the pool and prioritize coverage gaps in the existing web research batches.
    const current=recommendationSections(rankArticles([...articles.values()],input.feedback,Date.parse(input.now))).sourceCoverage;
    const targetCount=Math.ceil(Math.min(RECOMMENDATION_LIMIT,limit)*0.1);
    const missing=new Set(Object.entries(current).filter(([,item])=>item.count<targetCount).map(([source])=>source));
    const fallbackSources=SOURCES.flatMap(([publisher,domain,kind])=>{
      const group=kind==='report'?'consulting':publisher==='Anthropic'?'anthropic':publisher==='OpenAI'?'openai':null;
      if(!missing.has(group)&&!(publisher==='Meta AI'&&![...articles.values()].some(a=>a.publisher===publisher&&agentTopicBonus(a))))return [];
      const status=coverage.find(c=>c.publisher===publisher);
      return [{...status,publisher,domain,domains:publisher==='Anthropic'?[domain,'claude.com']:[domain],kind,lookbackHours:kind==='report'?504:168,needed:group?targetCount-current[group].count:1}];
    });
    if(input.model==='source-ranking'&&coverage.some(c=>c.status==='needs-search'))warnings.push('원문 기반 빠른 수집은 RSS와 공개 목록을 조사합니다. 확인이 어려운 출처는 AI 모델을 선택해 웹 검색으로 보완할 수 있습니다.');
    const cache=await readAssessments(),plan=planAssessments(enrich([...targetCandidates,...selected]).filter(a=>articles.has(a.url)),cache,input);
    const sourceBatches=sourceSearchBatches(coverage,input.feedback,input.model,fallbackSources);
    const leadAssessment=plan.batches[0]?.verifiedOnly?plan.batches.slice(0,1):[];
    const aiBatches=[...leadAssessment,...sourceBatches.slice(0,1),...plan.batches.slice(leadAssessment.length),...sourceBatches.slice(1)];
    for(const a of plan.reused)articles.set(a.url,a);
    if(feedbackUpdates.some(f=>f.contentStatus==='failed'))warnings.push('일부 등록 기사 원문에 접근하지 못했습니다. 주소는 보존하며 24시간 뒤 수집에서 재시도합니다.');
    warnings.push(`AI 평가 ${plan.reused.length}개 재사용 · 후보 평가 ${plan.batches.length}개 묶음 · 누락 매체 웹 조사 ${aiBatches.length-plan.batches.length}개 묶음. 나머지는 원문 기반 기본 순위를 유지합니다.`);
    const aiDeadline=Date.now()+AI_PHASE_MS;let deferred=0;
    await runBatches(aiBatches,async(batch,i,completed)=>{
      if(quotaError||Date.now()+30000>=aiDeadline){deferred++;for(const c of batch.coverage){const original=coverage.find(row=>row.publisher===c.publisher);if(original)original.status='needs-search';}return;}
      progress(`${completed()}/${aiBatches.length} 완료 · 조사 ${i+1} · 검증 기사 ${articles.size}개`);
      try{const result=await this.researchBatch({...input,previous:[],feedback:compactFeedback(input.feedback||[],Date.parse(input.now)),...batch,maxArticles:Math.min(20,limit)},message=>progress(`${completed()}/${aiBatches.length} 완료 · 조사 ${i+1} · 검증 ${articles.size}개 · ${message}`),Math.min(aiDeadline,Date.now()+AI_BATCH_MS));
        searched ||= result.searchExecuted;sourceAccessed ||= result.sourceAccessExecuted;for(const url of result.consulted)consulted.add(url);
        for(const a of result.research.articles){const prior=articles.get(a.url),article={...a,reference:!!prior?.reference};if(prior?.assessment==='ai'&&article.assessment==='basic')continue;articles.set(a.url,article);const row=batch.candidates.find(c=>c.url===a.url);if(row&&article.assessment==='ai')cache[assessmentKey(row,input)]={at:Date.parse(input.now),article};}
        for(const candidate of batch.candidates)if(!result.research.articles.some(a=>a.url===candidate.url))warnings.push(`${candidate.publisher}: ${candidate.title} — AI 평가를 완료하지 못해 확인된 기본 순위를 유지했습니다.`);
        warnings.push(...result.research.warnings);profiles.push(result.research.profile);
        for(const c of batch.coverage){
          const original=coverage.find(row=>row.publisher===c.publisher);
          const checked=result.consulted.some(raw=>{try{const host=new URL(raw).hostname;return (c.domains||[c.domain]).some(domain=>host===domain||host.endsWith('.'+domain));}catch{return false;}});
          if(original)original.status=result.searchExecuted&&checked?'searched':original.count?'discovered':'needs-search';
          if(!checked)warnings.push(`${c.publisher}: 해당 매체 원문 확인 기록이 없어 웹 조사 필요 상태를 유지합니다.`);
        }
      }catch(e){if(/usage limit|rate.?limit|사용량 한도/i.test(e.message))quotaError=e.message;warnings.unshift(`AI 조사 묶음 ${i+1} 미완료: ${e.message}`);for(const c of batch.coverage){const original=coverage.find(row=>row.publisher===c.publisher);if(original)original.status='failed';}}
      checkpoint=checkpoint.then(()=>writeFile(new URL('../.runtime/collection-progress.json',import.meta.url),JSON.stringify({requestedAt:input.now,totalBatches:aiBatches.length,coverage,articles:[...articles.values()],consulted:[...consulted],warnings},null,2))).catch(()=>{});
    },1);
    if(deferred)warnings.unshift(`${quotaError?'AI 사용량 한도':'AI 조사 시간 한도'}로 ${deferred}개 묶음을 보류했습니다. 확인된 원문과 완료된 AI 평가로 순위를 갱신했습니다.`);
    await checkpoint;
    await writeAssessments(cache,Date.parse(input.now));
    if(!articles.size)throw new Error('새 원문 검증에 성공한 기사가 없습니다. 이전 결과를 유지합니다.');
    const all=[...articles.values()];const reserved=all.filter(a=>a.reference);const stored=reserveSourceCandidates([...reserved,...all.filter(a=>!a.reference).sort((a,b)=>Date.parse(b.publishedAt)-Date.parse(a.publishedAt))],limit,15);
    const result={feedbackUpdates,research:{articles:stored,warnings:warnings.slice(0,250),profile:[...new Set(profiles)].join('\n').slice(0,1500)||'원문과 발행일, 기사 성격, 기본 취향 유사도로 순위를 계산했습니다. 기본 평가·원문 미확인 표시는 AI 의미 평가가 완료되지 않은 기사입니다.'},coverage,consulted:[...consulted],searchExecuted:searched,sourceAccessExecuted:sourceAccessed,model:input.model,mode:'app'};
    await writeFile(new URL('../.runtime/collection-result.json',import.meta.url),JSON.stringify(result,null,2));return result;
  }
  async researchBatch(input,progress=()=>{},deadline=Date.now()+AI_BATCH_MS){
    await this.start();const cwd=fileURLToPath(new URL('../.runtime/app-research/',import.meta.url));await mkdir(cwd,{recursive:true});
    // Disable configured MCP servers for this isolated research thread, without changing user settings.
    const config={web_search:input.verifiedOnly?'disabled':'live'};const settings=await this.request('config/read',{includeLayers:false});for(const name of Object.keys(settings.config?.mcp_servers||{}))config[`mcp_servers.${name}.enabled`]=false;
    const {thread}=await this.request('thread/start',{model:input.model,cwd,ephemeral:true,sandbox:'read-only',approvalPolicy:'never',config,
      baseInstructions:'당신은 뉴스 조사 편집장입니다. 파일 읽기·수정, 명령 실행, MCP, 다른 에이전트 호출을 하지 않습니다.',
      developerInstructions:researchInstructions({verifiedOnly:input.verifiedOnly})+(input.verifiedOnly?'':` 이번 묶음은 최대 ${Math.min(40,Math.max(1,Number(input.maxArticles)||40))}개 기사를 조사합니다. candidates가 있으면 모든 후보를 확인하십시오. coverage에 지정된 출처가 있으면 각 출처에서 최근 기사를 조사하십시오. targets가 있으면 사용자가 제시한 각 기사 주제를 개별 검색하고 원문을 확인하십시오. 찾지 못한 주제는 warnings에 남기십시오. 참고 검색 주제는 검증된 사실이 아니므로 그대로 기사로 만들지 마십시오. 지정 매체는 우선순위이며 필요하면 다른 신뢰할 만한 언론도 조사할 수 있습니다. 신제품·신기술 발표, M&A 발표, AI 생산성 및 ROI를 중점 검색하십시오. coverage만 있는 묶음에서는 domain 또는 domains의 각 도메인을 site: 검색으로 실제 웹 조사하고 원문과 발행일이 검증된 AI 기사만 반환하십시오. needed가 있는 출처는 lookbackHours 내의 공식 원문을 우선 확인하십시오. 컨설팅사의 needed는 업계 전체의 부족분입니다. 컨설팅사는 구체적 AI 연구·도입·산업 분석을, Meta AI는 Muse 및 AI 에이전트의 기능과 모델 변화를 우선하십시오. 미발견·유료벽·접근 실패는 매체명과 이유를 warnings에 남기십시오.`+' verifiedUrls의 원문은 PC가 실제 HTTP 접근과 발행일을 확인했으므로 제공한 content를 읽고 평가하십시오. 이 원문을 반복 검색·openPage 하지 마십시오. verifiedUrls에 없는 선택 원문·관련 URL은 실제 https URL로 openPage 웹 도구를 호출해서 확인하십시오. 검색 결과 ID 대신 실제 원문 URL로 여십시오. 전문 접근을 못 하면 공개 근거만 사용하고 warnings에 명시하십시오.')});
    const items=new Map(),consulted=new Set(input.verifiedUrls||[]);let search=false;
    let settle;const done=new Promise((resolve,reject)=>{settle={resolve,reject};});
    const onItem=p=>{if(p.threadId!==thread.id)return;const item=p.item;items.set(item.id,item);if(item.type==='webSearch'){search=true;progress('앱에서 웹 검색과 원문 확인을 진행하고 있습니다…');if(item.action?.url){try{consulted.add(canonical(item.action.url));}catch{}}}};
    const onDone=p=>{if(p.threadId===thread.id)settle.resolve(p.turn);};
    const onDisconnect=e=>settle.reject(e);this.on('item/completed',onItem);this.on('turn/completed',onDone);this.on('disconnected',onDisconnect);
    done.catch(()=>{});
    let timer;try{
      const remaining=deadline-Date.now();
      if(remaining<=0)throw new Error('AI 조사 시간이 초과되었습니다.');
      const {turn}=await this.request('turn/start',{threadId:thread.id,input:[{type:'text',text:JSON.stringify(researchInput(input))}]},Math.min(30000,remaining));
      timer=setTimeout(()=>{this.request('turn/interrupt',{threadId:thread.id,turnId:turn.id}).catch(()=>{});settle.reject(new Error('AI 조사 시간이 초과되었습니다.'));},Math.max(0,deadline-Date.now()));
      const final=await done;if(final.status!=='completed')throw new Error(final.error?.message||'앱의 뉴스 조사가 완료되지 않았습니다.');if(!search&&!input.verifiedUrls?.length)throw new Error('실제 웹 검색 또는 원문 확인이 수행되지 않았습니다.');
      const messages=[...items.values()].filter(i=>i.type==='agentMessage');const last=messages.filter(i=>i.phase==='final_answer').at(-1)||messages.at(-1);if(!last?.text)throw new Error('기사 결과가 없습니다.');let parsed;try{parsed=JSON.parse(last.text.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,''));}catch{throw new Error('AI 기사 결과 형식이 올바르지 않습니다.');}
      this.lastResearch={parsed,consulted:[...consulted],actions:[...items.values()].filter(i=>i.type==='webSearch').map(i=>i.action)};
      progress('기사 근거와 배점을 확인하고 있습니다…');
      const now=Date.parse(input.now),prioritySearch=search&&input.coverage?.some(c=>c.needed>0);
      let research;
      let direct=[];
      if(prioritySearch&&Array.isArray(parsed.articles)){
        direct=await verifyPrioritySearchResults(parsed.articles,input.coverage,consulted,{now,feedback:input.feedback});
        const recovered=new Set(direct.map(a=>a.url));
        const articles=parsed.articles.filter(a=>{try{return !recovered.has(canonical(a.url));}catch{return true;}});
        for(const article of direct)consulted.add(article.url);
        research=articles.length||direct.length?validateResearch({...parsed,articles:[...articles,...direct]},[...consulted],now):{
          articles:[],warnings:(Array.isArray(parsed.warnings)?parsed.warnings:[]).slice(0,250),profile:''
        };
      }else research=validateResearch(parsed,[...consulted],now);
      return {research,consulted:[...consulted],searchExecuted:search,sourceAccessExecuted:!!(input.verifiedUrls?.length||direct.length),model:input.model,mode:'app'};
    }finally{clearTimeout(timer);this.off('item/completed',onItem);this.off('turn/completed',onDone);this.off('disconnected',onDisconnect);this.request('thread/archive',{threadId:thread.id}).catch(()=>{});}
  }
  close(){this.process?.kill();this.process=null;this.ready=null;}
}
