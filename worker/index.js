import {canonical,savedRanking,recommendationSections,collectionSnapshot,validateResearch} from '../shared/news.mjs';
import {handleAgent,agentStatus,enqueueCollection,collectionStatus,activeCollection} from './broker.mjs';
import {member,manageUsers} from './users.mjs';
import {sessionMember,login,logout} from './auth.mjs';
import {connectGmail,gmailCallback,sendViewerEmail,gmailStatus} from './gmail.mjs';
const ASSETS = /* ASSETS */ {};
const json=(v,status=200)=>new Response(JSON.stringify(v),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
const empty=()=>({revision:0,articles:[],feedback:[],warnings:[],profile:'',collectedAt:null});
async function keyFor(user){const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(user));return 'news/'+Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0'))+'.json';}
async function read(bucket,key){const obj=await bucket.get(key);return {state:obj?await obj.json():empty(),etag:obj?.etag};}
async function change(bucket,key,fn){for(let i=0;i<4;i++){const {state,etag}=await read(bucket,key);const next=await fn(state);const put=await bucket.put(key,JSON.stringify(next),{onlyIf:etag?{etagMatches:etag}:{etagDoesNotMatch:'*'},httpMetadata:{contentType:'application/json'}});if(put)return next;}throw Object.assign(new Error('다른 변경과 겹쳤습니다. 화면을 다시 불러오세요.'),{status:409});}
async function body(request){if(Number(request.headers.get('content-length'))>1500000)throw new Error('요청이 너무 큽니다.');const text=await request.text();if(text.length>1500000)throw new Error('요청이 너무 큽니다.');return JSON.parse(text);}
function updateVote(s,row){const prior=s.feedback.find(f=>f.url===row.url);const list=s.feedback.filter(f=>f.url!==row.url);if(row.vote)list.push({...prior,...row,title:row.title||prior?.title||'',summary:row.summary||prior?.summary||''});const next={...s,feedback:list,revision:s.revision+1};return {...next,ranked:savedRanking(next)};}
export default {async fetch(request,env){const url=new URL(request.url),path=url.pathname;
  if(ASSETS[path]&&request.method==='GET'){const [type,content]=ASSETS[path];return new Response(content,{headers:{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'"}});}
  if(!path.startsWith('/api/'))return json({error:'경로를 찾을 수 없습니다.'},404);
  if(path.startsWith('/api/agent/'))return handleAgent(request,env);
  if(path==='/api/google/callback'&&request.method==='GET')return gmailCallback(env,request,url);
  const user=request.headers.get('oai-authenticated-user-id')||(env.LOCAL_PREVIEW==='1'?'preview-owner':null);
  if(!user&&env.APP_LOGIN!=='1')return json({error:'ChatGPT로 사이트에 로그인해야 합니다.'},401);
  if(!env.BUCKET)return json({error:'사이트 저장소가 연결되지 않았습니다.'},503);
  if(!env.DB&&!['1','test-no-db'].includes(env.LOCAL_PREVIEW))return json({error:'사용자 DB가 연결되지 않았습니다.'},503);
  try{
    if(env.APP_LOGIN==='1'&&['/api/login','/api/logout'].includes(path)){
      if(request.method!=='POST')return json({error:'POST 요청이 필요합니다.'},405);
      if(request.headers.get('origin')!==url.origin)return json({error:'같은 사이트에서 요청해야 합니다.'},403);
      if(!request.headers.get('content-type')?.startsWith('application/json'))return json({error:'JSON 요청이 필요합니다.'},415);
      const data=await body(request);
      const cookie=path==='/api/login'?await login(env,request,data):await logout(env,request,data);
      const response=json({ok:true});response.headers.set('Set-Cookie',cookie);return response;
    }
    const actor=env.APP_LOGIN==='1'?await sessionMember(env,request):await member(env,request,user);
    if(request.method==='GET'&&path==='/api/google/connect')return connectGmail(env,actor,url);
    let key=await keyFor(actor?.user_id||user||actor.email);
    if(actor?.role==='viewer'){
      if(request.method!=='GET'&&!['/api/viewer-email','/api/email-news'].includes(path))return json({error:'조회 전용 계정입니다. 기사 수집과 평가는 관리자만 가능합니다.'},403);
      if(path.startsWith('/api/jobs/'))return json({error:'관리자만 수집 작업을 조회할 수 있습니다.'},403);
    }
    if(actor&&actor.role!=='owner'){
      const owner=await env.DB.prepare("SELECT user_id FROM users WHERE role = 'owner'").first();
      key=owner?.user_id?await keyFor(owner.user_id):'news/uninitialized-owner.json';
    }
    if(request.method==='GET'&&path==='/api/me')return json({email:actor?.email||null,name:actor?.name||actor?.email||'',loginId:actor?.login_id||null,role:actor?.role||'viewer'});
    if(request.method==='GET'&&path==='/api/gmail-status')return json(await gmailStatus(env));
    if(request.method==='GET'&&path==='/api/users')return json(await manageUsers(env,actor));
    if(request.method==='GET'&&path==='/api/runtime')return json(await agentStatus(env));
    if(request.method==='GET'&&path==='/api/jobs/active')return json({job:await activeCollection(env,key)});
    if(request.method==='GET'&&path.startsWith('/api/jobs/'))return json(await collectionStatus(env,key,path.slice(10)));
    if(request.method==='GET'&&['/api/state','/api/news'].includes(path)){const {state}=await read(env.BUCKET,key);const ranked=savedRanking(state);return json({...state,ranked,...(path==='/api/news'?{recommendations:recommendationSections(ranked)}:{}),scoredAt:state.scoredAt||state.collectedAt});}
    if(request.method!=='POST')return json({error:'허용되지 않은 요청입니다.'},405);
    if(request.headers.get('origin')!==url.origin)return json({error:'같은 사이트에서 요청해야 합니다.'},403);
    if(!request.headers.get('content-type')?.startsWith('application/json'))return json({error:'JSON 요청이 필요합니다.'},415);
    const data=await body(request),now=new Date().toISOString();
    if(['/api/viewer-email','/api/email-news'].includes(path)){
      const {state}=await read(env.BUCKET,key);
      return json(await sendViewerEmail(env,state));
    }
    if(path==='/api/users')return json(await manageUsers(env,actor,data));
    if(path==='/api/collect')return json(await enqueueCollection(env,key,data),202);
    if(path==='/api/feedback'){const u=canonical(data.url),vote=data.vote;if(![-1,0,1].includes(vote))throw new Error('평가는 -1, 0, 1만 가능합니다.');return json(await change(env.BUCKET,key,s=>updateVote(s,{url:u,vote,title:String(data.title||'').slice(0,250),summary:String(data.summary||'').slice(0,1500),eventId:s.articles.find(a=>canonical(a.url)===u)?.eventId,updatedAt:now})));}
    if(path==='/api/likes'){if(!Array.isArray(data.urls)||!data.urls.length||data.urls.length>10)throw new Error('한 번에 1~10개까지 등록할 수 있습니다.');const urls=[...new Set(data.urls.map(canonical))];return json(await change(env.BUCKET,key,s=>{let next=s;for(const u of urls){const a=s.articles.find(a=>canonical(a.url)===u),prior=s.feedback.find(f=>f.url===u);if(prior?.vote===1)continue;next=updateVote(next,{...prior,url:u,vote:1,title:a?.title||prior?.title||'',summary:a?.summary||prior?.summary||'',publisher:a?.publisher||prior?.publisher||new URL(u).hostname,contentStatus:a?.summary?'ready':prior?.contentStatus||'pending',eventId:a?.eventId,updatedAt:now,origin:'submit'});}return next;}));}
    if(path==='/api/collection'){if(data.searchExecuted!==true&&data.sourceAccessExecuted!==true)throw new Error('실제 원문을 확인한 결과만 저장할 수 있습니다.');if(!Number.isFinite(Date.parse(data.requestedAt))||Date.parse(data.requestedAt)>Date.now()+300000)throw new Error('수집 요청 시각이 올바르지 않습니다.');const result=validateResearch(data.research,data.consulted,Date.parse(data.requestedAt));return json(await change(env.BUCKET,key,s=>{if(data.revision!==s.revision)throw Object.assign(new Error('조사 중 취향이 변경되었습니다. 새 취향으로 다시 수집하세요.'),{status:409});if(s.requestedAt&&Date.parse(s.requestedAt)>=Date.parse(data.requestedAt))throw Object.assign(new Error('더 최신 조사 결과가 이미 저장되어 있습니다.'),{status:409});return {...s,...collectionSnapshot(s,result,s.feedback||[],data.requestedAt),coverage:Array.isArray(data.coverage)?data.coverage.slice(0,50):[],collectedAt:now,requestedAt:data.requestedAt,model:String(data.model||'ChatGPT').slice(0,100),consulted:data.consulted.slice(0,300),revision:s.revision+1};}));}
    return json({error:'경로를 찾을 수 없습니다.'},404);
  }catch(e){return json({error:e.message||'요청 처리 실패'},e.status||400);}
}};
