import {createHash} from 'node:crypto';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {preferenceFeedback} from '../shared/news.mjs';
const file=new URL('../.runtime/assessment-cache.json',import.meta.url);
export const compactFeedback=preferenceFeedback;
export function assessmentKey(row,input){
  // Daily invalidation preserves preference decay; changed originals or votes invalidate immediately.
  return createHash('sha256').update(JSON.stringify({headlinePolicy:2,rankingPolicy:4,model:input.model,day:input.now.slice(0,10),feedback:compactFeedback(input.feedback||[],Date.parse(input.now)).map(({checkedAt,...f})=>f),url:row.url,title:row.title,publishedAt:row.publishedAt,summary:row.summary,content:row.content,verification:row.verification})).digest('hex');
}
export async function readAssessments(){try{return JSON.parse(await readFile(file,'utf8'));}catch{return {};}}
export async function writeAssessments(cache,now){
  const entries=Object.entries(cache).filter(([,v])=>now-v.at<86400000).sort((a,b)=>b[1].at-a[1].at).slice(0,500);
  await mkdir(new URL('../.runtime/',import.meta.url),{recursive:true});await writeFile(file,JSON.stringify(Object.fromEntries(entries)));
}
export function planAssessments(rows,cache,input){
  const reused=[],pending=[];
  for(const row of rows){const key=assessmentKey(row,input),entry=cache[key];if(entry&&Date.parse(input.now)-entry.at<86400000)reused.push(entry.article);else pending.push(row);}
  // Preserve the whole basic pool while limiting AI to the newest 40 pending articles per request.
  pending.sort((a,b)=>Date.parse(b.publishedAt)-Date.parse(a.publishedAt));
  const batches=[];
  if(input.model!=='source-ranking'){
    const candidates=pending.slice(0,40);
    const verified=candidates.filter(row=>row.verification==='http-original');
    const unverified=candidates.filter(row=>row.verification!=='http-original');
    for(let i=0;i<verified.length;i+=8){
      const rows=verified.slice(i,i+8);
      batches.push({candidates:rows,coverage:[],targets:[],verifiedUrls:rows.map(row=>row.url),verifiedOnly:true});
    }
    for(let i=0;i<unverified.length;i+=8){
      const rows=unverified.slice(i,i+8);
      batches.push({candidates:rows,coverage:[],targets:rows.filter(row=>row.reference),verifiedUrls:[]});
    }
  }
  return {reused,pending,batches};
}
