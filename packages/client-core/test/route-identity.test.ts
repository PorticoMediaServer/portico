import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {identityCode,isIdentityProofRequest,observedRouteConnection,routeJSON,routeOrigin,SECURE_CONNECTION_REQUIRED} from '../src/route-identity.ts';

const keys=generateKeyPairSync('ed25519');
const rawKey=keys.publicKey.export({format:'der',type:'spki'}).subarray(-32);
const publicKey=rawKey.toString('base64url');
const pin={publicKey,serverId:'srv_'+createHash('sha256').update('portico.server.identity.v1\0').update(rawKey).digest('base64url'),fingerprint:createHash('sha256').update(rawKey).digest('base64url')};
const key={keyId:'routes-key',publicKey};
const expected={accountId:'account',serverId:pin.serverId};
function proofServer(_serverNow:()=>number,signer=keys.privateKey,extra:Record<string,unknown>={},nonce?:(asked:string)=>string,envelopeExtra:Record<string,unknown>={}){
 return (async(input:RequestInfo|URL,init?:RequestInit)=>{
  const method=(init?.method??'GET').toUpperCase();
  const asked=method==='GET'
   ?{baseUrl:new URL(String(input)).searchParams.get('baseUrl')??new URL(String(input)).origin,nonce:new URL(String(input)).searchParams.get('nonce')??''}
   :JSON.parse(String(init?.body));
  const payload=Buffer.from(JSON.stringify({kind:'portico.route-proof',version:'1',...pin,baseUrl:asked.baseUrl,nonce:nonce?nonce(asked.nonce):asked.nonce,...extra}));
  return new Response(JSON.stringify({payload:payload.toString('base64url'),signature:sign(null,payload,signer).toString('base64url'),...envelopeExtra}),{status:200,headers:{'Content-Type':'application/json'}});
 }) as typeof fetch;
}
const YEAR=365*86400000;
test('No client-clock requirements: a device a year ahead or behind still accepts a fresh proof',async()=>{
 const {probeRoute}=await import('../src/route-identity.ts');
 const server=Date.parse('2026-10-13T12:00:00.000Z');
 for(const offset of [0,YEAR,-YEAR,10*YEAR]){
  assert.deepEqual(await probeRoute('http://192.168.1.20:32500',undefined,{fetcher:proofServer(()=>server),now:()=>server+offset}),pin,String(offset));
 }
});
test('the nonce, not a clock, keeps a proof fresh: an answer over another nonce is refused',async()=>{
 const {probeRoute}=await import('../src/route-identity.ts');
 await assert.rejects(probeRoute('http://192.168.1.20:32500',undefined,{fetcher:proofServer(()=>0,keys.privateKey,{},()=>Buffer.alloc(32,7).toString('base64url'))}),(e:{code?:string})=>e.code==='identity_mismatch');
});
test('a proof carrying times is not the current contract and is refused',async()=>{
 const {probeRoute}=await import('../src/route-identity.ts');
 await assert.rejects(probeRoute('http://192.168.1.20:32500',undefined,{fetcher:proofServer(()=>0,keys.privateKey,{issuedAt:'2026-10-13T12:00:00Z',expiresAt:'2026-10-13T12:00:30Z'})}),(e:{code?:string})=>e.code==='identity_mismatch');
});
test('a proof signed by another key is still a wrong server, whatever the clocks say',async()=>{
 const {probeRoute}=await import('../src/route-identity.ts');
 const other=generateKeyPairSync('ed25519').privateKey;
 const server=Date.parse('2026-10-13T12:00:00.000Z');
 await assert.rejects(probeRoute('http://192.168.1.20:32500',undefined,{fetcher:proofServer(()=>server,other),now:()=>server+200_000}),(e:{code?:string})=>e.code==='identity_mismatch');
});
test('explicit HTTP origins work on public, overlay and IPv6 addresses',()=>{
 for(const origin of ['http://media.example:32500','http://100.64.1.2:32500','http://203.0.113.9:32500','http://[2001:db8::9]:32500']) assert.equal(routeOrigin(origin),origin);
 for(const origin of ['http://user:secret@media.example','http://media.example/path','http://media.example?secret=x']) assert.throws(()=>routeOrigin(origin));
});
test('the rebuilt server binds its own certificates in a signed version-1 proof',async()=>{
 const {probeRoute}=await import('../src/route-identity.ts');
 const certificate=Buffer.alloc(32,3).toString('base64url');
 const fetcher=proofServer(()=>0,keys.privateKey,{certificates:[certificate]});
 assert.deepEqual((await probeRoute('http://server.example',undefined,{fetcher})).tlsCertificateFingerprints,[certificate]);
 for(const certificates of [[],[certificate,certificate],['invalid'],null]){
  await assert.rejects(probeRoute('http://server.example',undefined,{fetcher:proofServer(()=>0,keys.privateKey,{certificates})}));
 }
 const impostor=generateKeyPairSync('ed25519').privateKey;
 await assert.rejects(probeRoute('http://server.example',pin,{fetcher:proofServer(()=>0,impostor,{certificates:[certificate]})}),{code:'identity_mismatch'});
});
test('identityCode matches server-next Go golden vector bit-for-bit',()=>{
 const pub=Uint8Array.from({length:32},(_,i)=>i);
 const sid='srv_'+createHash('sha256').update('portico.server.identity.v1\0').update(pub).digest('base64url');
 assert.equal(identityCode(sid),'JJWY-C8J8-J26F');
});
test('routeJSON maps both HTTP 426 and legacy HTTP 403 secure_connection_required to SECURE_CONNECTION_REQUIRED',async()=>{
 const ac=new AbortController();
 await assert.rejects(
  routeJSON(new Response(JSON.stringify({error:{code:'secure_connection_required'}}),{status:426,headers:{'Content-Type':'application/json'}}),ac.signal),
  (e:{code?:string})=>e.code===SECURE_CONNECTION_REQUIRED,
 );
 await assert.rejects(
  routeJSON(new Response(JSON.stringify({error:{code:'secure_connection_required'}}),{status:403,headers:{'Content-Type':'application/json'}}),ac.signal),
  (e:{code?:string})=>e.code===SECURE_CONNECTION_REQUIRED,
 );
 await assert.rejects(
  routeJSON(new Response(JSON.stringify({error:{code:'address_not_allowed'}}),{status:403,headers:{'Content-Type':'application/json'}}),ac.signal),
  (e:{code?:string})=>e.code==='access_denied',
 );
});
test('probeRoute uses CORS-simple GET without Content-Type, falls back to POST on 405, and reads advisory connection hints',async()=>{
 const {probeRoute}=await import('../src/route-identity.ts');
 const origin='https://media.example:32500';
 const seen:Array<{method:string;contentType:string|null;url:string}>=[];
 const getFetcher=(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const method=(init?.method??'GET').toUpperCase();
  seen.push({method,contentType:new Headers(init?.headers).get('Content-Type'),url:String(input)});
  return proofServer(()=>0,keys.privateKey,{},undefined,{connection:{atHome:true,secureConnections:'preferred'}})(input,init);
 }) as typeof fetch;
 const proof=await probeRoute(origin,pin,{fetcher:getFetcher});
 assert.equal(seen.length,1);
 assert.equal(seen[0]!.method,'GET');
 assert.equal(seen[0]!.contentType,null);
 assert.ok(seen[0]!.url.startsWith(origin+'/v1/system/identity-proof?nonce='));
 assert.deepEqual(proof.connection,{atHome:true,secureConnections:'preferred'});
 assert.deepEqual(observedRouteConnection(origin,proof),{atHome:true,secureConnections:'preferred'});

 // Legacy server returning 405 on GET falls back cleanly to POST.
 const methods:string[]=[];
 const fallbackFetcher=(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const method=(init?.method??'GET').toUpperCase();
  methods.push(method);
  if(method==='GET')return new Response(JSON.stringify({error:{code:'method_not_allowed'}}),{status:405,headers:{'Content-Type':'application/json'}});
  return proofServer(()=>0)(input,init);
 }) as typeof fetch;
 const legacyProof=await probeRoute(origin,pin,{fetcher:fallbackFetcher});
 assert.deepEqual(methods,['GET','POST']);
 assert.deepEqual(legacyProof,pin);
 assert.equal(observedRouteConnection(origin,legacyProof),undefined);
});
test('isIdentityProofRequest accepts valid GET/POST proofs and rejects unexpected parameters or methods',()=>{
 const origin='https://media.example:32500',nonce='A'.repeat(43);
 assert.equal(isIdentityProofRequest(origin,`${origin}/v1/system/identity-proof?nonce=${nonce}`,'GET'),true);
 assert.equal(isIdentityProofRequest(origin,`${origin}/v1/system/identity-proof?nonce=${nonce}&baseUrl=${encodeURIComponent(origin)}`,'GET'),true);
 assert.equal(isIdentityProofRequest(origin,`${origin}/v1/system/identity-proof`,'POST',JSON.stringify({baseUrl:origin,nonce})),true);
 assert.equal(isIdentityProofRequest(origin,`${origin}/v1/system/identity-proof`,'GET'),false);
 assert.equal(isIdentityProofRequest(origin,`${origin}/v1/system/identity-proof?nonce=short`,'GET'),false);
 assert.equal(isIdentityProofRequest(origin,`${origin}/v1/system/identity-proof?nonce=${nonce}&extra=1`,'GET'),false);
 assert.equal(isIdentityProofRequest(origin,`${origin}/v1/system/identity-proof?nonce=${nonce}&baseUrl=https://evil.example`,'GET'),false);
 assert.equal(isIdentityProofRequest(origin,`${origin}/v1/system/identity-proof?nonce=${nonce}`,'GET','body'),false);
 assert.equal(isIdentityProofRequest(origin,`${origin}/v1/system`,'GET'),false);
});
test('probeRoute converts its internal timeout into RouteError(route_unavailable) rather than AbortError',async()=>{
 const {probeRoute,RouteError}=await import('../src/route-identity.ts');
 const hangingFetch=((_input:RequestInfo|URL,init?:RequestInit)=>new Promise<Response>((_resolve,reject)=>{
  init?.signal?.addEventListener('abort',()=>reject(new DOMException('The operation was aborted.','AbortError')),{once:true});
 })) as typeof fetch;
 await assert.rejects(
  probeRoute('https://192-168-1-20.ptc-bbbbbbbbbbbbbbbbbbbq.portico.direct:32400',pin,{fetcher:hangingFetch,timeoutMs:20}),
  (error:unknown)=>error instanceof RouteError&&error.code==='route_unavailable',
 );
 // Caller cancellation still aborts cleanly rather than being misclassified as a server timeout.
 const caller=new AbortController();
 setTimeout(()=>caller.abort(),10);
 await assert.rejects(
  probeRoute('https://192-168-1-20.ptc-bbbbbbbbbbbbbbbbbbbq.portico.direct:32400',pin,{fetcher:hangingFetch,signal:caller.signal,timeoutMs:500}),
  (error:unknown)=>error instanceof DOMException&&error.name==='AbortError',
 );
});
