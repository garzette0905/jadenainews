import {loadAgentConfig} from './agent-config.mjs';
const SITE='https://jadenainews.garzette.chatgpt.site';
export async function startCloudAgent(app,{available=()=>true,loadConfig=loadAgentConfig,fetcher=fetch,now=Date.now,interval=setInterval,clear=clearInterval}={}){const config=await loadConfig();if(!config)return {stop(){},configured:false};if(config.site!==SITE)throw new Error('PC 연결 대상 사이트가 일치하지 않습니다.');
  let running=false,stopped=false,lastHeartbeat=0,lastAccount=0,lastClaim=0,lastProgress=0,account=null,pendingResult=null,currentJob=null,lastMessage='조사 준비 중',lastError='';
  async function send(path,data){
    const r=await fetcher(SITE+path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+config.agentSecret,'OAI-Sites-Authorization':'Bearer '+config.siteToken},body:JSON.stringify(data),signal:AbortSignal.timeout(path.endsWith('/complete')?45000:12000)});
    const result=await r.json();
    if(!r.ok)throw Object.assign(new Error(result.error||'사이트 PC 연결 실패'),{status:r.status});
    return result;
  }
  function noteError(e){lastError=e.message;console.error('모바일 연결:',e.message);}
  function clearJob(){pendingResult=null;currentJob=null;running=false;}
  async function pulse(){if(stopped)return;try{if(!running&&available()&&(!account?.connected||now()-lastAccount>300000)){try{account=await app.status();lastAccount=now();}catch(e){account=null;throw e;}}if(!account?.connected)return;
      if(now()-lastHeartbeat>=60000){try{await send('/api/agent/heartbeat',{models:account.models,planType:account.planType});lastHeartbeat=now();lastError='';}catch(e){noteError(e);if(!currentJob)return;}}
      if(pendingResult){
        try{await send('/api/agent/complete',pendingResult);clearJob();lastError='';}
        catch(e){
          if(e.status===409&&/작업 실행 권한/.test(e.message))clearJob();
          else if(now()-lastProgress>=20000){
            try{await send('/api/agent/progress',{id:currentJob.id,lease:currentJob.lease,message:'원문 확인 완료. 사이트에 수집 결과를 다시 저장하고 있습니다…'});lastProgress=now();}
            catch(progressError){noteError(progressError);}
          }
          throw e;
        }
        return;
      }
      if(currentJob&&now()-lastProgress>=20000){await send('/api/agent/progress',{id:currentJob.id,lease:currentJob.lease,message:lastMessage});lastProgress=now();}
      if(running||!available()||now()-lastClaim<10000)return;lastClaim=now();const {job}=await send('/api/agent/claim',{});if(!job)return;running=true;currentJob=job;lastProgress=now();lastMessage='조사 준비 중';if(!account.models.some(m=>m.slug===job.input.model)){pendingResult={id:job.id,lease:job.lease,error:'요청한 모델이 현재 앱 계정에서 지원되지 않습니다.'};return;}
      app.research(job.input,message=>lastMessage=message).then(result=>{pendingResult={id:job.id,lease:job.lease,result};}).catch(e=>{pendingResult={id:job.id,lease:job.lease,error:e.message||'앱 조사 실패'};});
    }catch(e){noteError(e);}}
  let pulsing=false;const tick=()=>{if(pulsing||stopped)return;pulsing=true;return pulse().finally(()=>pulsing=false);};const timer=interval(tick,10000);timer.unref();tick();return {configured:true,stop(){stopped=true;clear(timer);},isBusy:()=>running,health:()=>({lastHeartbeat:lastHeartbeat?new Date(lastHeartbeat).toISOString():null,lastError}),tick};}
