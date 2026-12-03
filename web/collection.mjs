export function collectionConnectionError(error){
  return ['TimeoutError','AbortError','TypeError','SyntaxError'].includes(error.name)||
    error.status===429||error.status>=500;
}

export async function readCollectionWithRetry(read,{signal,onRetry=()=>{},wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}){
  let delay=5000;
  for(;;){
    signal?.throwIfAborted();
    try{return await read();}
    catch(error){
      signal?.throwIfAborted();
      if(!collectionConnectionError(error))throw error;
      onRetry();
      await wait(delay);
      delay=Math.min(delay*2,30000);
    }
  }
}
