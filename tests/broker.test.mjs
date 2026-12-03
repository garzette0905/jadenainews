import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';
function bucket(){const entries=new Map();return {async get(k){const v=entries.get(k);return v?{etag:v.etag,json:async()=>JSON.parse(v.body)}:null;},async delete(k){entries.delete(k);},async put(k,body,{onlyIf}={}){const prior=entries.get(k);if(onlyIf?.etagMatches&&prior?.etag!==onlyIf.etagMatches)return null;if(onlyIf?.etagDoesNotMatch==='*'&&prior)return null;const v={etag:crypto.randomUUID(),body};entries.set(k,v);return v;}};}
const env=()=>({BUCKET:bucket(),NEWS_AGENT_SECRET:'test-only-agent-secret',LOCAL_PREVIEW:'test-no-db'});
const user=(path,body,id='phone-owner')=>new Request('https://news.test'+path,{method:body?'POST':'GET',headers:{'oai-authenticated-user-id':id,...(body?{'Content-Type':'application/json',Origin:'https://news.test'}:{})},body:body?JSON.stringify(body):undefined});
const agent=(path,body={},token='test-only-agent-secret')=>new Request('https://news.test/api/agent/'+path,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
async function call(e,r){const response=await worker.fetch(r,e);return {status:response.status,data:await response.json()};}
const heartbeat=e=>call(e,agent('heartbeat',{models:[{slug:'app-model',display_name:'App Model'}],planType:'plus'}));
function result(){const url='https://example.com/verified-news';return {searchExecuted:true,consulted:[url],research:{articles:[{eventId:'new-model',url,title:'New model',titleKo:'새 모델',summary:'공식 신제품 발표',publisher:'공식 발표',publishedAt:new Date().toISOString(),kind:'news',category:'launch',scores:{importance:30,preference:15,category:10,evidence:5,dislike:0},reasons:['공식 발표'],related:[]}]}};}
test('PC service endpoints require separate agent authentication',async()=>{const e=env();assert.equal((await call(e,agent('heartbeat',{},'wrong'))).status,401);assert.equal((await heartbeat(e)).status,200);assert.equal((await call(e,user('/api/runtime'))).data.connected,true);});
test('mobile request flows through claim and completion and saves only its own data',async()=>{const e=env();await heartbeat(e);const queued=await call(e,user('/api/collect',{model:'app-model'}));assert.equal(queued.status,202);const duplicate=await call(e,user('/api/collect',{model:'app-model'}));assert.equal(duplicate.data.id,queued.data.id);const stolen=await call(e,user('/api/jobs/'+queued.data.id,null,'other-account'));assert.equal(stolen.status,404);const claim=await call(e,agent('claim'));assert.equal(claim.data.job.id,queued.data.id);assert.equal((await call(e,agent('claim'))).data.job,null);const body={id:claim.data.job.id,lease:claim.data.job.lease,result:result()};assert.equal((await call(e,agent('complete',body))).data.status,'completed');assert.equal((await call(e,agent('complete',body))).data.status,'completed');const state=(await call(e,user('/api/state'))).data;assert.equal(state.articles.length,1);assert.equal(state.revision,1);assert.equal(state.feedback.length,0);assert.equal((await call(e,user('/api/state',null,'other-account'))).data.articles.length,0);});
test('votes during collection are saved for the next request without wasting completed work',async()=>{const e=env();await heartbeat(e);await call(e,user('/api/collect',{model:'app-model'}));const {data:{job}}=await call(e,agent('claim'));await call(e,user('/api/feedback',{url:'https://example.com/liked',vote:1}));const finished=await call(e,agent('complete',{id:job.id,lease:job.lease,result:result()}));assert.equal(finished.data.status,'completed');const state=(await call(e,user('/api/state'))).data;assert.equal(state.articles.length,1);assert.equal(state.feedback.length,1);assert.deepEqual(state.appliedFeedback,[]);assert.equal(state.ranked.length,1);assert.equal((await call(e,agent('claim'))).data.job,null);await call(e,user('/api/collect',{model:'app-model'}));assert.equal((await call(e,agent('claim'))).data.job.input.feedback.length,1);});
test('offline PC cannot accept a collection request',async()=>{const e=env();assert.equal((await call(e,user('/api/collect',{model:'app-model'}))).status,503);});
test('simultaneous collection requests resume one active job and temporary storage failures can be retried',async()=>{
 const e=env();await heartbeat(e);
 const [first,second]=await Promise.all([call(e,user('/api/collect',{model:'app-model'})),call(e,user('/api/collect',{model:'app-model'}))]);
 assert.equal(first.status,202);assert.equal(second.status,202);assert.equal(first.data.id,second.data.id);
 assert.equal((await call(e,user('/api/jobs/active'))).data.job.id,first.data.id);
 assert.equal((await call(e,user('/api/jobs/active',null,'other-account'))).data.job,null);
 const {data:{job}}=await call(e,agent('claim'));
 const put=e.BUCKET.put;
 let failOnce=true;
 e.BUCKET.put=async(key,...args)=>{if(failOnce&&key.startsWith('news/')){failOnce=false;throw new Error('temporary storage failure');}return put(key,...args);};
 const completion={id:job.id,lease:job.lease,result:result()};
 assert.equal((await call(e,agent('complete',completion))).status,503);
 assert.equal((await call(e,user('/api/jobs/active'))).data.job.status,'running');
 assert.equal((await call(e,agent('complete',completion))).data.status,'completed');
 assert.equal((await call(e,user('/api/jobs/active'))).data.job,null);
 assert.equal((await call(e,agent('claim'))).data.job,null);
 assert.equal((await call(e,user('/api/state'))).data.revision,1);
});
test('claimed jobs send a bounded preference sample; verified saved-article content persists across reloads',async()=>{
 const e=env();await heartbeat(e);
 for(let i=0;i<100;i+=10)await call(e,user('/api/likes',{urls:Array.from({length:10},(_,j)=>`https://publisher.example/article${i+j}`)}));
 await call(e,user('/api/collect',{model:'app-model'}));const {data:{job}}=await call(e,agent('claim'));
 assert.ok(job.input.feedback.length<=60);assert.ok(JSON.stringify(job.input.feedback).length<=16002);assert.deepEqual(job.input.previous,[]);
 const f=job.input.feedback[0],r=result();r.feedbackUpdates=[{...f,title:'Claude manufacturing workflows',summary:'Seventeen manufacturing workflows for AI productivity.',publisher:'publisher.example',contentStatus:'ready',checkedAt:new Date().toISOString()}];
 assert.equal((await call(e,agent('complete',{id:job.id,lease:job.lease,result:r}))).data.status,'completed');
 const state=(await call(e,user('/api/state'))).data;assert.equal(state.feedback.length,100);assert.equal(state.appliedFeedback.length,100);const saved=state.feedback.find(x=>x.url===f.url);assert.equal(saved.title,r.feedbackUpdates[0].title);assert.equal(saved.contentStatus,'ready');
});
test('GPT 6.2 SOL becomes the collection default when the PC advertises it',async()=>{
 const e=env();
 const previous={slug:'app-model',display_name:'App Model',isDefault:true};
 const sol={slug:'gpt-6.2-sol',display_name:'GPT-6.2 Sol',isDefault:false};
 await call(e,agent('heartbeat',{models:[previous]}));
 assert.deepEqual((await call(e,user('/api/runtime'))).data.models,[previous]);
 assert.equal((await call(e,user('/api/collect',{model:sol.slug}))).status,400);
 await call(e,agent('heartbeat',{models:[previous,sol]}));
 assert.deepEqual((await call(e,user('/api/runtime'))).data.models,[
  {...sol,display_name:'GPT 6.2 SOL',isDefault:true},
  {...previous,isDefault:false}
 ]);
 assert.equal((await call(e,user('/api/collect',{model:sol.slug}))).status,202);
 assert.equal((await call(e,agent('claim'))).data.job.input.model,sol.slug);
});
