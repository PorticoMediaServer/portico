import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventsClient, type RawStreamEvent} from '../src/playback-v1/events.ts';

const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
function timers(){
 const pending=new Map<number,{fn:()=>void;ms:number}>();let id=0;
 return {pending,setTimer:(fn:()=>void,ms:number)=>{pending.set(++id,{fn,ms});return id;},clearTimer:(timer:unknown)=>{pending.delete(timer as number);},fire:()=>{const [id,t]=[...pending][0];pending.delete(id);t.fn();}};
}
const held=()=>new Promise<void>(()=>{});
const change=(topic:string,id:string,fields:object={}):RawStreamEvent=>({id,event:'change',data:JSON.stringify({topic,op:'updated',...fields})});

test('a refusal\'s Retry-After is a floor, spread a little at random, and stopping ends the wait',async()=>{
 for(const [random,delay] of [[0,60_000],[0.5,67_500],[1,75_000]]){
  const c=timers();let calls=0;
  const events=new EventsClient({openStream:async()=>{calls++;throw {status:429,retryAfterMs:60_000};},random:()=>random,setTimer:c.setTimer,clearTimer:c.clearTimer});
  events.start();await settle();
  assert.equal(calls,1);assert.equal([...c.pending.values()][0].ms,delay);assert.equal(events.getStatus().answered,true);
  events.stop();await settle();assert.equal(c.pending.size,0);assert.equal(calls,1);
 }
});

test('event retries jitter their backoff deterministically',async()=>{
 for(const [random,delay] of [[0,750],[1,1250]]){
  const c=timers();const events=new EventsClient({openStream:async()=>{throw new TypeError('Failed to fetch');},random:()=>random,setTimer:c.setTimer,clearTimer:c.clearTimer});
  events.start();await settle();assert.equal([...c.pending.values()][0].ms,delay);assert.equal(events.getStatus().answered,false);events.stop();
 }
});

test('a stream that ends having said nothing is opened again with backoff',async()=>{
 const c=timers();let streams=0;
 const events=new EventsClient({openStream:async()=>{streams++;},random:()=>0.5,setTimer:c.setTimer,clearTimer:c.clearTimer});
 events.start();await settle();assert.equal(streams,1);
 assert.equal([...c.pending.values()][0].ms,1000);
 c.fire();await settle();assert.equal(streams,2);assert.equal([...c.pending.values()][0].ms,2000);
 c.fire();await settle();assert.equal(streams,3);assert.equal(events.getStatus().mode,'stream');events.stop();
});

test('a stream whose frames carry no id does not forgive repeated failures',async()=>{
 const c=timers();let streams=0;
 const events=new EventsClient({openStream:async(_cursor,event)=>{streams++;event({data:'not a feed'});},random:()=>0.5,setTimer:c.setTimer,clearTimer:c.clearTimer});
 try{
  events.start();await settle();assert.equal([...c.pending.values()][0].ms,1000);
  c.fire();await settle();assert.equal(streams,2);assert.equal([...c.pending.values()][0].ms,2000);
 }finally{events.stop();}
});

test('a client given no way to open the stream asks for nothing and hears only what it is handed',async()=>{
 let sent=0,heard=0;const events=new EventsClient({http:{send:async()=>{sent++;return {status:200,body:{}};}}});
 events.on('playback.changed',()=>heard++);
 events.start();await settle();
 assert.equal(sent,0);assert.equal(events.getStatus().mode,'stopped');
 events.deliver({id:'1',type:'playback.changed'});assert.equal(heard,1);
});

test('a late frame from a stopped run cannot publish events or cursors into a restarted run',async()=>{
 const frames:((event:RawStreamEvent)=>void)[]=[];
 const events=new EventsClient({openStream:(_cursor,event)=>{frames.push(event);return held();}});
 let delivered=0;events.onAny(()=>delivered++);
 events.start();await settle();events.stop();events.start();await settle();assert.equal(frames.length,2);
 frames[0]!(change('playback','old'));
 assert.equal(delivered,0);assert.equal(events.getStatus().cursor,undefined);assert.equal(events.getStatus().connected,false);
 frames[1]!(change('playback','new'));
 assert.equal(delivered,1);assert.equal(events.getStatus().cursor,'new');events.stop();
});

test('event retry sleep chunks long Retry-After values without overflowing a timer or retrying early',async()=>{
 const c=timers();let calls=0;
 const events=new EventsClient({openStream:async()=>{calls++;throw {status:429,retryAfterMs:3_000_000_000};},random:()=>0,setTimer:c.setTimer,clearTimer:c.clearTimer});
 events.start();await settle();assert.equal([...c.pending.values()][0].ms,2_147_483_647);
 c.fire();await settle();assert.equal(calls,1);assert.equal([...c.pending.values()][0].ms,3_000_000_000-2_147_483_647);events.stop();await settle();assert.equal(c.pending.size,0);
});

test('a hundred events on an open feed announce no status change; losing and regaining it does',async()=>{
 const c=timers();let frame!:(event:RawStreamEvent)=>void,end!:()=>void,wakes=0;
 const events=new EventsClient({openStream:(_cursor,event)=>{frame=event;return new Promise<void>(resolve=>{end=resolve;});},random:()=>0,setTimer:c.setTimer,clearTimer:c.clearTimer});
 events.start();await settle();frame({id:'0',event:'ready',data:'{}'});
 events.subscribeStatus(()=>wakes++);
 for(let i=1;i<=100;i++)frame(change('activity',String(i)));
 assert.equal(wakes,0);assert.equal(events.getStatus().cursor,'100','the place still moves with every event');
 end();await settle();assert.equal(wakes,1);assert.equal(events.getStatus().connected,false);
 c.fire();await settle();frame(change('activity','101'));assert.equal(wakes,2);assert.equal(events.getStatus().connected,true);
 events.stop();
});

test('every resync subscriber is told before the cursor moves past the gap, even if one throws',async()=>{
 const events=new EventsClient({cursor:'e1.before'});
 const seen:string[]=[];
 events.onResync(()=>{seen.push(String(events.getStatus().cursor));throw new Error('broken subscriber');});
 events.onResync(()=>{seen.push(String(events.getStatus().cursor));});
 events.deliver({id:'e1.after',type:'stream.resync'});
 assert.deepEqual(seen,['e1.before','e1.before']);
 assert.equal(events.getStatus().cursor,'e1.after');
});
