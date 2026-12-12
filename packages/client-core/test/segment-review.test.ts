import test from 'node:test';import assert from 'node:assert/strict';
import {parseSegmentStatus,parseSegmentTitle,parseSegmentTitles,approveSegments,editSegmentMarker,readSegmentTitle} from '../src/segment-review.ts';
const envelope=(result:unknown)=>({protocolVersion:'1.0',serverId:'server',result});
const files={pending:1,complete:20,failed:0,unsupported:2};
test('status keeps every readable library and the server mode',()=>{
 const s=parseSegmentStatus(envelope({mode:'standard',modes:['off','standard','thorough'],choices:['server','off','standard','thorough'],libraries:[{libraryId:'tv',name:'TV',itemKind:'episode',choice:'server',mode:'standard',files},{libraryId:'odd',name:'Odd',itemKind:'photo',choice:'server',mode:'standard',files}],files,showsWaiting:2,catchUpComplete:false,lastFullPassAt:'2026-01-02T03:04:05Z',failures:[{itemId:'e1',title:'Pilot',state:'failed',errorCode:'probe_failed',updatedAt:'2026-01-02T03:04:06Z'}]}));
 assert.equal(s.mode,'standard');
 assert.equal(s.libraries.length,1);
 assert.equal(s.libraries[0].files.complete,20);
 assert.equal(s.lastFullPassMS,Date.parse('2026-01-02T03:04:05Z'));
 assert.equal(s.failures[0].updatedMS,Date.parse('2026-01-02T03:04:06Z'));
 assert.throws(()=>parseSegmentStatus({result:{}}));
});
test('a title review keeps its targets and drops markers it cannot read',()=>{
 const marker={id:'m1',kind:'intro',startMs:0,endMs:51000,confidence:0.95,provenance:'season_audio_match:intro:v1',basis:'season',approved:false,edited:false,automaticSafe:true,viewerVisible:true};
 const r=parseSegmentTitle(envelope({id:'show',title:'Show',kind:'show',libraryId:'tv',mode:'standard',seasons:[{number:1,title:'Season 1',entries:[{itemId:'e1',title:'Pilot',number:1,durationMs:1500000,state:'complete',errorCode:'',sourceId:'asset',sourceRevision:'r1',mappingRevision:'map',markerRevision:3,markers:[marker,{...marker,id:'m2',kind:'chapter'},{...marker,id:'m3',endMs:9999999}]}]}]}));
 const entry=r.seasons[0].entries[0];
 assert.equal(entry.markers.length,1);
 assert.equal(entry.markers[0].automaticSafe,true);
 assert.equal(entry.markers[0].endUS,'51000000');
 assert.equal(entry.markerRevision,3);
 const page=parseSegmentTitles(envelope({libraryId:'tv',nextCursor:'',titles:[{id:'show',title:'Show',kind:'show',files,markers:{automatic:4,suggested:1,approved:0,dismissed:0}}]}));
 assert.equal(page.titles[0].markers.automatic,4);
});
test('approving and editing send exactly what the server routes take',async()=>{
 const calls:{path:string;method?:string;body?:any;options?:{headers?:Record<string,string>}}[]=[];
 const api={request:async(path:string,method?:string,body?:unknown,_signal?:AbortSignal,options?:{headers?:Record<string,string>})=>{calls.push({path,method,body,options});return envelope({changed:6});}} as any;
 assert.equal(await approveSegments(api,'show',['intro','credits'],1),6);
 assert.deepEqual(calls[0],{path:'/v1/admin/segments/titles/show/approve',method:'POST',body:{kinds:['intro','credits'],season:1},options:undefined});
 const entry={itemId:'e1',title:'',number:1,durationUS:'1500000000',state:'complete',errorCode:'',sourceId:'asset',sourceRevision:'r1',mappingRevision:'map',markerRevision:3,markers:[]};
 await editSegmentMarker(api,entry,{action:'dismiss',markerId:'m1'});
 assert.equal(calls[1].path,'/v1/admin/items/e1/markers');
 assert.equal(calls[1].options?.headers?.['If-Match'],'"3"');
 assert.ok((calls[1].options?.headers?.['Idempotency-Key'] ?? '').length>=16);
 assert.deepEqual(calls[1].body,{sourceId:'asset',sourceRevision:'r1',action:'dismiss',markerId:'m1'});
 await editSegmentMarker(api,entry,{action:'create',kind:'intro',startUS:'1000000',endUS:'2000000'},'req-create-1');
 assert.equal(calls[2].options?.headers?.['Idempotency-Key'],'req-create-1');
 assert.deepEqual(calls[2].body,{sourceId:'asset',sourceRevision:'r1',action:'create',kind:'intro',startMs:1000,endMs:2000});
});
import {parseSegmentClock,segmentClock} from '../src/segment-review.ts';
test('positions read and print as minutes and seconds',()=>{
 assert.equal(segmentClock('83400000'),'1:23.4');
 assert.equal(segmentClock('3723000000'),'1:02:03.0');
 assert.equal(parseSegmentClock('1:23.4'),'83400000');
 assert.equal(parseSegmentClock('83.4'),'83400000');
 assert.equal(parseSegmentClock('0:01:23'),'83000000');
 assert.equal(parseSegmentClock('1:75'),null);
 assert.equal(parseSegmentClock('abc'),null);
});

test('rebuilt title pages keep each season and version without an envelope',async()=>{
 const paths:string[]=[];
 const entry=(n:number)=>({itemId:`e${n}`,title:'Episode',versionName:'1080p',number:n,durationUS:'1500000000',state:'complete',errorCode:'',sourceId:`version${n}`,sourceRevision:'r1',mappingRevision:'map',markerRevision:0,markers:[]});
 const api={request:async(path:string)=>{paths.push(path);return {id:'show',title:'Show',kind:'show',libraryId:'tv',mode:'standard',nextCursor:paths.length===1?'100':'',seasons:[{number:1,title:'',entries:[entry(paths.length)]}]};}} as any;
 const title=await readSegmentTitle(api,'show');
 assert.deepEqual(paths,['/v1/admin/segments/titles/show','/v1/admin/segments/titles/show?cursor=100']);
 assert.deepEqual(title.seasons[0].entries.map(e=>e.itemId),['e1','e2']);
 assert.equal(title.seasons[0].entries[0].versionName,'1080p');
});

import {remeasureAllSegments,retryUnreadableSegments} from '../src/segment-review.ts';
test('bulk measurement actions use the rebuilt server routes and return queued counts',async()=>{
 const calls:unknown[]=[];
 const api={request:async(...args:unknown[])=>{calls.push(args);return {changed:3};}} as any;
 const {signal} = new AbortController();
 assert.equal(await remeasureAllSegments(api, signal),3);
 assert.equal(await retryUnreadableSegments(api),3);
 assert.deepEqual(calls,[['/v1/admin/segments/redetect','POST',{}, signal],['/v1/admin/segments/retry','POST',{}, undefined]]);
});

test("an Intros title keeps its poster from the server's image route, and nothing else", () => {
 const markers={automatic:0,suggested:0,approved:0,dismissed:0};
 const page=parseSegmentTitles(envelope({libraryId:'films',nextCursor:'',titles:[{id:'a',title:'Alien',kind:'movie',files,markers,poster:'/v1/images/abc'},
  {id:'b',title:'Aliens',kind:'movie',files,markers,poster:'https://elsewhere.example/x.jpg'},{id:'d',title:'Alpine',kind:'movie',files,markers,poster:'/v1/images/../x'},{id:'c',title:'Alpha',kind:'movie',files,markers}]}));
 assert.deepEqual(page.titles.map(t=>t.posterUrl),['/v1/images/abc',undefined,undefined,undefined]);
});
