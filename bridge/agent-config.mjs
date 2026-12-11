import {spawn} from 'node:child_process';
import {mkdir,readFile,writeFile,rename,chmod} from 'node:fs/promises';
export const SITE='https://jadenainews.garzette.chatgpt.site';
const folder=new URL('../.runtime/',import.meta.url),file=new URL('site-agent.dpapi',folder),jsonFile=new URL('site-agent.json',folder);
// Windows: DPAPI 암호화 파일(.runtime/site-agent.dpapi)에 저장한다. 기존 동작 유지.
// Windows가 아닌 호스트(Linux VM 등): DPAPI를 쓸 수 없으므로 환경 변수 또는
// 소유자 전용(0600) JSON 파일(.runtime/site-agent.json)로 설정을 읽고 저장한다.
// agentSecret은 사이트의 NEWS_AGENT_SECRET과 같은 값이어야 하며, PC와 VM은 같은 값을 공유한다.
// 새로 만들면 기존 호스트의 연결이 끊기므로, 이미 연결된 PC가 있으면 그 값을 재사용할 것.
// .runtime/은 Git에서 제외되므로 설정 파일은 커밋되지 않는다.
function protectedData(text,decrypt=false){return new Promise((resolve,reject)=>{if(process.platform!=='win32')return reject(new Error('PC 연결 설정에는 Windows 암호화가 필요합니다.'));const script="Add-Type -AssemblyName System.Security; $jadenBytes=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $jadenResult=[System.Security.Cryptography.ProtectedData]::"+(decrypt?'Unprotect':'Protect')+"($jadenBytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($jadenResult))";const p=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,stdio:['pipe','pipe','pipe']});let output='';p.stdout.on('data',c=>output+=c);p.stderr.resume();p.on('error',()=>reject(new Error('PC 연결 설정 암호화를 시작하지 못했습니다.')));p.on('close',code=>code===0?resolve(output.trim()):reject(new Error('PC 연결 설정 암호화 실패')));p.stdin.end(text);});}
function validConfig(config){return config&&typeof config==='object'&&config.site===SITE&&typeof config.siteToken==='string'&&config.siteToken.length>0&&typeof config.agentSecret==='string'&&config.agentSecret.length>0;}
export async function saveAgentConfig(config){
  if(!validConfig(config))throw new Error('Sites 연결 설정을 확인하세요.');
  await mkdir(folder,{recursive:true});
  if(process.platform==='win32'){
    const encoded=await protectedData(Buffer.from(JSON.stringify(config)).toString('base64'));
    const temp=new URL('site-agent.dpapi.tmp',folder);
    await writeFile(temp,encoded);
    await rename(temp,file);
    return {storage:'dpapi',path:'site-agent.dpapi'};
  }
  const temp=new URL('site-agent.json.tmp',folder);
  await writeFile(temp,JSON.stringify(config,null,2),{mode:0o600});
  await chmod(temp,0o600);
  await rename(temp,jsonFile);
  return {storage:'file-0600',path:'site-agent.json'};
}
export async function loadAgentConfig(){
  const envToken=process.env.JADEN_SITE_TOKEN,envSecret=process.env.JADEN_AGENT_SECRET;
  if(envToken||envSecret){
    const config={site:SITE,siteToken:envToken||'',agentSecret:envSecret||''};
    if(!validConfig(config))throw new Error('JADEN_SITE_TOKEN과 JADEN_AGENT_SECRET을 모두 설정하세요.');
    return config;
  }
  if(process.platform==='win32'){
    try{
      const config=JSON.parse(Buffer.from(await protectedData(await readFile(file,'utf8'),true),'base64').toString());
      if(!validConfig(config))throw new Error('site-agent.dpapi 설정을 확인하세요.');
      return config;
    }catch(e){if(e.code!=='ENOENT')throw e;}
  }
  try{
    const config=JSON.parse(await readFile(jsonFile,'utf8'));
    if(!validConfig(config))throw new Error('site-agent.json 설정을 확인하세요.');
    return config;
  }catch(e){if(e.code==='ENOENT')return null;throw e;}
}
