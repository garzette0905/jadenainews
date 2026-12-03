import {validateResearch,collectionSnapshot,mergeFeedbackDetails,preferenceFeedback,collectionModels} from '../shared/news.mjs';
const QUEUE='agent/queue.json',HEARTBEAT='agent/heartbeat.json';
const brokerJson=(v,status=200)=>new Response(JSON.stringify(v),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store'}});
const brokerError=(message,status=400)=>Object.assign(new Error(message),{status});
async function brokerRead(bucket,key,fallback={}){const o=await bucket.get(key);return {value:o?await o.json():fallback,etag:o?.etag};}
async function brokerUpdate(bucket,key,fn,fallback={}){for(let i=0;i<5;i++){const {value,etag}=await brokerRead(bucket,key,fallback);const next=await fn(value);const written=await bucket.put(key,JSON.stringify(next),{onlyIf:etag?{etagMatches:etag}:{etagDoesNotMatch:'*'},httpMetadata:{contentType:'application/json'}});if(written)return next;}throw brokerError('동시에 다른 요청이 변경되었습니다. 다시 시도하세요.',409);}
async function brokerAuth(request,env){if(!env.NEWS_AGENT_SECRET)return false;const token=request.headers.get('Authorization')||'';const a=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token)));const b=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('Bearer '+env.NEWS_AGENT_SECRET)));let diff=0;for(let i=0;i<a.length;i++)diff|=a[i]^b[i];return diff===0;}
export async function agentStatus(env){const {value}=await brokerRead(env.BUCKET,HEARTBEAT);return {mode:'remote-app',connected:Date.now()-Date.parse(value.lastSeen||'')<180000,lastSeen:value.lastSeen||null,models:collectionModels(value.models||[]),planType:value.planType||'',message:'새 수집은 연결된 PC의 앱 계정으로 실행됩니다.'};}
async function brokerQueueRemove(env,id){await brokerUpdate(env.BUCKET,QUEUE,q=>({ids:(q.ids||[]).filter(x=>x!==id)}),{ids:[]});}
const jobStatus=job=>({id:job.id,status:job.status,message:job.message,error:job.error||null,finishedAt:job.finishedAt||null});
async function findActiveCollection(env,ownerKey,queue){
  const rows=await Promise.all((queue.ids||[]).map(id=>brokerRead(env.BUCKET,'agent/jobs/'+id+'.json')));
  const active=rows.find(({value:job})=>job.ownerKey===ownerKey&&['queued','running'].includes(job.status));
  return active?jobStatus(active.value):null;
}
export async function activeCollection(env,ownerKey){
  const {value:queue}=await brokerRead(env.BUCKET,QUEUE,{ids:[]});
  return findActiveCollection(env,ownerKey,queue);
}
export async function enqueueCollection(env,ownerKey,data){
  const active=await activeCollection(env,ownerKey);if(active)return active;
  const heartbeat=await agentStatus(env);if(!heartbeat.connected)throw brokerError('PC 실행 프로그램이 오프라인입니다. PC에서 프로그램을 켜면 폰에서도 수집할 수 있습니다.',503);if(!heartbeat.models.some(m=>m.slug===data.model))throw brokerError('PC 앱에서 사용할 수 있는 모델을 선택하세요.');
  const {value:state}=await brokerRead(env.BUCKET,ownerKey);
  const id=crypto.randomUUID(),now=new Date().toISOString();const job={id,ownerKey,status:'queued',message:'PC의 앱으로 수집 요청을 전달했습니다.',createdAt:now,revision:state.revision||0,feedbackSnapshot:state.feedback||[],input:{model:data.model,feedback:preferenceFeedback(state.feedback||[],Date.parse(now)),previous:[],now}};
  const key='agent/jobs/'+id+'.json';
  await env.BUCKET.put(key,JSON.stringify(job));
  for(let attempt=0;attempt<5;attempt++){
    const {value:queue,etag}=await brokerRead(env.BUCKET,QUEUE,{ids:[]});
    const existing=await findActiveCollection(env,ownerKey,queue);
    if(existing){await env.BUCKET.delete(key);return existing;}
    if(queue.ids.length>=20){await env.BUCKET.delete(key);throw brokerError('수집 요청이 많습니다. 잠시 후 다시 시도하세요.',429);}
    const updated=await env.BUCKET.put(QUEUE,JSON.stringify({ids:[...queue.ids,id]}),{onlyIf:etag?{etagMatches:etag}:{etagDoesNotMatch:'*'}});
    if(updated)return jobStatus(job);
  }
  await env.BUCKET.delete(key);
  throw brokerError('동시에 다른 요청이 변경되었습니다. 다시 시도하세요.',409);
}
export async function collectionStatus(env,ownerKey,id){if(!/^[a-f0-9-]{36}$/.test(id))throw brokerError('수집 요청 형식이 올바르지 않습니다.');const {value:job}=await brokerRead(env.BUCKET,'agent/jobs/'+id+'.json');if(!job.id||job.ownerKey!==ownerKey)throw brokerError('수집 요청을 찾을 수 없습니다.',404);return jobStatus(job);}
export async function handleAgent(request,env){if(!await brokerAuth(request,env))return brokerJson({error:'PC 실행 프로그램 인증이 필요합니다.'},401);if(!env.BUCKET)return brokerJson({error:'저장소가 연결되지 않았습니다.'},503);
  try{if(request.method!=='POST')throw brokerError('POST 요청이 필요합니다.',405);const raw=await request.text();if(raw.length>1500000)throw brokerError('요청이 너무 큽니다.');const data=JSON.parse(raw||'{}'),path=new URL(request.url).pathname,now=new Date().toISOString();
    if(path==='/api/agent/heartbeat'){if(!Array.isArray(data.models)||data.models.length>30)throw brokerError('모델 목록을 확인하세요.');const models=data.models.map(m=>({slug:String(m.slug).slice(0,100),display_name:String(m.display_name||m.slug).slice(0,100),isDefault:!!m.isDefault}));await env.BUCKET.put(HEARTBEAT,JSON.stringify({lastSeen:now,models,planType:String(data.planType||'').slice(0,30)}));return brokerJson({ok:true});}
    if(path==='/api/agent/claim'){const {value:q}=await brokerRead(env.BUCKET,QUEUE,{ids:[]});for(const id of q.ids||[]){const key='agent/jobs/'+id+'.json';const {value:job}=await brokerRead(env.BUCKET,key);if(job.status==='queued'||(job.status==='running'&&Date.parse(job.leaseUntil)<Date.now())){const lease=crypto.randomUUID();let claimed=false;const next=await brokerUpdate(env.BUCKET,key,current=>{claimed=false;if(current.status!=='queued'&&!(current.status==='running'&&Date.parse(current.leaseUntil)<Date.now()))return current;claimed=true;return {...current,status:'running',lease,leaseUntil:new Date(Date.now()+90000).toISOString(),message:'PC 앱이 기사 조사를 시작했습니다.'};});if(claimed)return brokerJson({job:{id:next.id,lease:next.lease,input:next.input}});}}
      return brokerJson({job:null});}
    if(!/^[a-f0-9-]{36}$/.test(data.id||''))throw brokerError('작업 식별자를 확인하세요.');const key='agent/jobs/'+data.id+'.json';
    const {value:job}=await brokerRead(env.BUCKET,key);
    if(path==='/api/agent/complete'&&job.lease===data.lease&&['completed','failed'].includes(job.status)){
      const {value:queue}=await brokerRead(env.BUCKET,QUEUE,{ids:[]});
      if(queue.ids.includes(data.id))await brokerQueueRemove(env,data.id);
      return brokerJson({ok:job.status==='completed',status:job.status,error:job.error||null});
    }
    if(!job.id||job.lease!==data.lease||job.status!=='running')throw brokerError('작업 실행 권한이 만료됐습니다.',409);
    if(path==='/api/agent/progress'){await brokerUpdate(env.BUCKET,key,current=>{if(current.lease!==data.lease||current.status!=='running')throw brokerError('작업 실행 권한이 변경됐습니다.',409);return {...current,leaseUntil:new Date(Date.now()+90000).toISOString(),message:String(data.message||'기사를 조사하고 있습니다.').slice(0,250)};});return brokerJson({ok:true});}
    if(path==='/api/agent/complete'){
      let error=null,research;const result=data.result;
      try{if(data.error)throw new Error(String(data.error).slice(0,500));if(result?.searchExecuted!==true&&result?.sourceAccessExecuted!==true)throw new Error('실제 원문 확인 결과가 없습니다.');research=validateResearch(result.research,result.consulted,Date.parse(job.input.now));}catch(e){error=e.message;}
      try{
        if(research)await brokerUpdate(env.BUCKET,job.ownerKey,state=>{
          if(state.lastJobId===job.id)return state;
          if(state.requestedAt&&Date.parse(state.requestedAt)>=Date.parse(job.input.now))throw brokerError('더 최신 결과가 이미 저장되었습니다.',412);
          return {...state,feedback:mergeFeedbackDetails(state.feedback||[],Array.isArray(result.feedbackUpdates)?result.feedbackUpdates:[]),...collectionSnapshot(state,research,job.feedbackSnapshot||job.input.feedback,job.input.now),coverage:Array.isArray(result.coverage)?result.coverage.slice(0,50):[],collectedAt:now,requestedAt:job.input.now,model:job.input.model,consulted:result.consulted.slice(0,300),revision:(state.revision||0)+1,lastJobId:job.id};
        });
      }catch(e){if(e.status!==412)throw brokerError('수집 결과 저장이 지연되고 있습니다. 다시 시도합니다.',503);error=e.message;}
      await brokerUpdate(env.BUCKET,key,current=>{
        if(current.lease!==data.lease)throw brokerError('작업 실행 권한이 변경됐습니다.',409);
        if(current.status!=='running')return current;
        return {...current,status:error?'failed':'completed',error,message:error||'기사 조사와 저장을 완료했습니다.',finishedAt:now,input:null,feedbackSnapshot:null};
      });
      await brokerQueueRemove(env,data.id);return brokerJson({ok:!error,status:error?'failed':'completed',error});
    }
    throw brokerError('PC 연결 경로를 찾을 수 없습니다.',404);
  }catch(e){return brokerJson({error:e.message||'PC 연결 요청 실패'},e.status||400);}
}
