import test from 'node:test';
import assert from 'node:assert/strict';
import {readCollectionWithRetry} from '../web/collection.mjs';

test('a mobile status timeout and temporary server outage preserve tracking of the same collection',async()=>{
  const outcomes=[new DOMException('signal timed out','TimeoutError'),Object.assign(new Error('unavailable'),{status:503}),{status:'completed'}];
  const delays=[];
  const result=await readCollectionWithRetry(async()=>{
    const outcome=outcomes.shift();
    if(outcome instanceof Error)throw outcome;
    return outcome;
  },{wait:async ms=>delays.push(ms)});
  assert.equal(result.status,'completed');
  assert.deepEqual(delays,[5000,10000]);
});

test('authorization errors and a stopped collection monitor do not retry',async()=>{
  const forbidden=Object.assign(new Error('forbidden'),{status:403});
  await assert.rejects(readCollectionWithRetry(async()=>{throw forbidden;},{wait:async()=>assert.fail('retried a 403')}),forbidden);
  const controller=new AbortController();
  let calls=0;
  await assert.rejects(readCollectionWithRetry(async()=>{calls++;throw new TypeError('network unavailable');},{signal:controller.signal,wait:async()=>controller.abort()}),{name:'AbortError'});
  assert.equal(calls,1);
});
