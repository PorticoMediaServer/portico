import {serverPath} from './query/server-api.ts';
import {serviceText} from './presentation/service-text.ts';
import {candidateAllowed,DEFAULT_CONNECTION_POLICY,derivedLocalOrigin,insecureNeedsLocalConfirmation,type CandidateSource,type ConnectionPolicy} from './connection-policy.ts';
import {addressClass,formatIP,hostAddress,isLocalHost,isRelayHost,parseCIDR,parseDirectName,type ServerNetworkPolicy} from './network-locality.ts';
import type {ServerAddressDescriptor} from './portico-server-list.ts';
import {RouteError,SECURE_CONNECTION_REQUIRED,probeRoute,routeJSON,routeOrigin,routeBytes,observedRouteConnection,observedRouteTLSLeaf,privateRouteHost,sameServerPin,webRouteCrypto,type ProofConnectionHints,type RouteCrypto,type RouteCandidate,type RouteProof,type ServerPin,type VerifiedRoutes} from './route-identity.ts';
export type DiscoveryRoute = Readonly<{baseUrl:string;serverId:string;fingerprint:string;port:number;path:string;expiresAt:number}>;
/** Why a route check found nothing: the only routes were plain-HTTP ones this device could not confirm as on the home network.
 * The way out is the person's: type the address, or use the server's secure address. */
export const INSECURE_ROUTE_UNCONFIRMED='insecure_route_unconfirmed';
export type RouteSnapshot = Readonly<{phase:'idle'|'probing'|'ready'|'offline'|'identity_mismatch'|'unconfirmed';errorCode?:string;origin:string|null;
 /** The server's own answer for `origin`: whether it counts this device as away from home. */
 remote?:boolean;revision:number;network:string;message:string;discovery:'unknown'|'available'|'unsupported'|'denied'|'empty'}>;
/** The server's network policy last read from it (`/v1/networking/connection`), so the next launch
 * ranks and filters candidates before any request. */
export type RememberedNetworkPolicy = Readonly<ServerNetworkPolicy & {observedAt:string}>;
export type RouteMemory = Readonly<{current?:VerifiedRoutes;previous?:VerifiedRoutes;paired:readonly string[];pairedSource?:'typed'|'listed';relayOrigins?:readonly string[];lastGood?:string;policy?:RememberedNetworkPolicy}>;
const probeFailureCodes = ['invalid_address','invalid_identity','invalid_response','identity_mismatch','invalid_signature','invalid_routes','route_stale','insecure_context','authentication_required','access_denied','rate_limited','route_unavailable','insecure_route_unconfirmed','certificate_unverified','certificate_untrusted','secure_connection_required','cancelled'] as const;
const probeFailureNames = ['RouteError','Error','TypeError','SyntaxError','ReferenceError','RangeError','AbortError'] as const;
/** Diagnostic categories only: never the error, message, stack, address or proof. */
export type RouteProbeFailure = Readonly<{code:typeof probeFailureCodes[number]|'other';name:typeof probeFailureNames[number]|'unknown'}>;
function probeFailure(error:unknown):RouteProbeFailure {
 let code:RouteProbeFailure['code']='other',name:RouteProbeFailure['name']='unknown';
 try {
  const value=error as {code?:unknown;name?:unknown}|null;
  if(typeof value?.code==='string'&&(probeFailureCodes as readonly string[]).includes(value.code))code=value.code as RouteProbeFailure['code'];
  if(typeof value?.name==='string'&&(probeFailureNames as readonly string[]).includes(value.name))name=value.name as RouteProbeFailure['name'];
 }catch{/* Hostile accessors do not enter diagnostics or change the probe outcome. */}
 return Object.freeze({code,name});
}
export type FreshRoutes = VerifiedRoutes | readonly (string | ServerAddressDescriptor)[];
export interface RouteConnectionOptions {
 pin:ServerPin;
 logicalOrigin:string;
 memory?:RouteMemory;
 crypto?:RouteCrypto;
 fetcher?:typeof fetch;
 discover?:(signal:AbortSignal)=>Promise<readonly DiscoveryRoute[]>;
 fresh?:(signal:AbortSignal)=>Promise<FreshRoutes>;
 /** How long remembered routes may stay silent before `fresh` is asked. */
 freshAfterMs?:number;
 persist?:(memory:RouteMemory)=>Promise<void>;
 probe?:typeof probeRoute;
 /** Optional passive observation before a current candidate's failure is folded
  * into the race result. Aborted/retired candidates are not reported. */
 onProbeFailure?:(failure:RouteProbeFailure)=>void;
 /** This device's insecure-connection setting and platform, read at every race. */
 policy?:()=>ConnectionPolicy;
 /** Reads `/v1/networking/connection` at an origin without credentials. When supplied, the chosen
  * route's facts are read in the background (home or away, Secure connections); a stored policy's
  * LAN networks are still honoured, though the public answer no longer publishes them (O-169).
  * An insecure route's confirmation falls back to `fetcher` without it. */
 readConnection?:(origin:string,signal:AbortSignal)=>Promise<unknown>;
}
/** The facts of `/v1/networking/connection` this connection uses. A missing or unreadable answer
 * leaves the remembered policy as it was; `remote` must be an explicit false to count as home. */
/** What the server's public `GET /v1/system` says about this device, as the facts the home check reads: `atHome` is the
 * server's own answer to "is this caller on one of my home networks". It is never proof of anything (an impostor server can
 * say true), so it is used only as the old connection answer was: to decide whether a plain-HTTP route may carry a sign-in.
 * A server that does not say leaves `remote` unknown, which is the cautious case. */
export function homeFactsFromSystem(raw:unknown):{remote?:boolean}{
 const v=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw as Record<string,unknown>:{};
 return typeof v.atHome==='boolean'?{remote:!v.atHome}:{};
}
export function parseNetworkFacts(raw:unknown):{remote?:boolean;policy:ServerNetworkPolicy}{
 const v=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw as Record<string,unknown>:{};
 const lanNetworks=Array.isArray(v.lanNetworks)&&v.lanNetworks.length<=64?v.lanNetworks.filter((x):x is string=>typeof x==='string'&&!!parseCIDR(x)):undefined;
 const secureConnections=v.secureConnections==='required'||v.secureConnections==='preferred'?v.secureConnections:undefined;
 return {remote:typeof v.remote==='boolean'?v.remote:undefined,policy:{...(lanNetworks?{lanNetworks}:{}),...(secureConnections?{secureConnections}:{})}};
}
type RaceEntry={candidate:RouteCandidate;source:CandidateSource;secure:boolean;local:boolean;relay:boolean;family:4|6|0};
/** Plex-like order: LAN HTTPS (0), Direct Away HTTPS (1), LAN HTTP (2), Away HTTP (3), Relay (4), IPv6 and IPv4 taking turns (RFC 8305). */
function tier(e:RaceEntry){return e.relay?4:(e.secure?0:2)+(e.local?0:1);}
function orderEntries(entries:readonly RaceEntry[],lastGood?:string):RaceEntry[]{
 const out:RaceEntry[]=[];
 const first=entries.find(e=>e.candidate.baseUrl===lastGood);
 const hasTier0=entries.some(e=>tier(e)===0);
 // Never let a relay, remote, or insecure lastGood cut ahead of higher-priority candidates:
 // relay lastGood never precedes any direct/LAN candidate, and remote/insecure never precedes Tier-0 LAN HTTPS.
 const pinFirst=first&&!first.relay&&(!hasTier0||tier(first)===0)?first:undefined;
 if(pinFirst)out.push(pinFirst);
 for(let t=0;t<=4;t++){
  const tierLastGood=first&&first!==pinFirst&&tier(first)===t?first:undefined;
  if(tierLastGood)out.push(tierLastGood);
  const group=entries.filter(e=>e!==pinFirst&&e!==tierLastGood&&tier(e)===t).map((e,i)=>({e,i})).sort((a,b)=>Number(a.e.candidate.quality!=='reachable')-Number(b.e.candidate.quality!=='reachable')||a.i-b.i).map(x=>x.e);
  const v6=group.filter(e=>e.family===6),rest=group.filter(e=>e.family!==6);
  for(let i=0;i<Math.max(v6.length,rest.length);i++){if(v6[i])out.push(v6[i]!);if(rest[i])out.push(rest[i]!);}
 }
 return out;
}
/** Attempts start 150 ms apart (at once after a failure), at most four at a time, three at home. */
const ATTEMPT_DELAY_MS=150,MAX_ACTIVE=4,MAX_ACTIVE_LOCAL=3,LOCAL_HEAD_START_MS=120;
const RACE_DEADLINE_MS=8500,FRESH_PROBE_WINDOW_MS=4500,LIVENESS_TIMEOUT_MS=2500;
const PROMOTE_BUDGET_MS=5000,PROMOTE_CANDIDATE_TIMEOUT_MS=1800,PROMOTE_BACKOFF_BASE_MS=120000,PROMOTE_BACKOFF_MAX_MS=1800000;
export type NetworkChangeOptions = Readonly<{transport?:string}>;
/** Normalize a Bonjour result without making it trusted. A conflicting group
 * contributes no route, including otherwise plausible records in that group. */
export function discoveredRoutes(records:readonly DiscoveryRoute[],pin:ServerPin,now=Date.now()):RouteCandidate[] {
 if(records.length>64)return [];
 const groups=new Map<string,DiscoveryRoute[]>();for(const record of records){const group=groups.get(record.fingerprint)??[];group.push(record);groups.set(record.fingerprint,group);}
 const group=groups.get(pin.fingerprint)??[];if(group.some(r=>r.serverId!==pin.serverId||r.path!==''&&r.path!=='/'||!Number.isInteger(r.port)||r.port<1||r.port>65535)||new Set(group.map(r=>r.port+'|'+r.path)).size>1)return [];
 const out:RouteCandidate[]=[];for(const r of group){if(!Number.isFinite(r.expiresAt)||r.expiresAt<=now||r.expiresAt>now+120000)continue;try{const origin=routeOrigin(r.baseUrl),u=new URL(origin);if(!privateRouteHost(u.hostname)||Number(u.port||(u.protocol==='https:'?443:80))!==r.port)continue;if(!out.some(c=>c.baseUrl===origin))out.push({baseUrl:origin,class:'lan',insecure:u.protocol==='http:',quality:'probe_required',generation:'1'});}catch{}}
 return out.slice(0,8);
}
/** Final identity ruling (design 69f2d45): Bonjour's fp remains SHA256(identity public key),
 * not a TLS fingerprint. Current-network discovery alone never authorizes a certificate.
 * probeRoute has already derived serverId/fingerprint from the key and verified the signed
 * nonce for this origin. The SAME native proof exchange must supply its actual observed leaf.
 * This function sends nothing and pins nothing; any absent/invalid fact takes the away path. */
export function bonjourProvesHome(origin:string,proof:RouteProof,observedTLSLeaf:string,records:readonly DiscoveryRoute[],now=Date.now()):boolean {
 try{
  const url=new URL(routeOrigin(origin));
  // The binding ruling keeps overlays (100.64/10, Tailscale's IPv6 range) away.
  if(addressClass(url.hostname)==='overlay')return false;
  if(url.protocol!=='https:'||observedRouteTLSLeaf(origin,proof,now)!==observedTLSLeaf)return false;
  routeBytes(observedTLSLeaf,32);
  if(!proof.tlsCertificateFingerprints?.includes(observedTLSLeaf))return false;
  // Existing discovery grouping rejects conflicting id/fp or service records and accepts
  // only current private routes. It compares both TXT values with the cryptographically
  // derived proof values; it never treats the identity-key fp as the observed TLS leaf.
  return discoveredRoutes(records,proof,now).length>0;
 }catch{return false;}
}
const routeFailureCode=(error:unknown):string|undefined=>{const code=(error as {code?:unknown}|null)?.code;return typeof code==='string'?code:undefined;};
const certificateFailure=(code:string|undefined)=>code==='certificate_unverified'||code==='certificate_untrusted';
function newer(a:VerifiedRoutes,b:VerifiedRoutes):boolean {
 if(a.document.policyRevision<b.document.policyRevision||Date.parse(a.document.issuedAt)<Date.parse(b.document.issuedAt))return false;
 for(const key of ['claimGeneration','credentialGeneration','generation'] as const){const x=BigInt(a.document[key]),y=BigInt(b.document[key]);if(x!==y)return x>y;}
 return Date.parse(a.document.issuedAt)>=Date.parse(b.document.issuedAt)&&a.document.policyRevision>=b.document.policyRevision;
}
/** Remembered routes are asked first, and the Portico Account service only if they fail
 * (at once) or are still silent after this long. A server that is merely slow to answer,
 * on a mobile link or waking from sleep, must not cost the account service a request. */
const FRESH_AFTER_MS=3000;
const failureMessage='Your server is unavailable. Your sign-in is saved, and Portico will keep trying to connect.';
export class RouteConnection {
 readonly pin:ServerPin;
 readonly logicalOrigin:string;
 private options:RouteConnectionOptions;
 private memory:RouteMemory;
 private state:RouteSnapshot;
 private listeners=new Set<()=>void>();
 private serial=0;
 private run?:{controller:AbortController;promise:Promise<string>};
 private disposed=false;
 private retry?:ReturnType<typeof setTimeout>;
 private attempts=0;
 private foreground=true;
 private lastForegroundRetry=0;
 private freshNotBefore=0;
 private promotion?:AbortController;
 private promotionNotBefore=0;
 private currentNetwork='launch';
 private activeSource:CandidateSource='typed';
 private typedOrigins=new Set<string>();
 private verifying?:{controller:AbortController;promise:Promise<string>};
 private silentRoutes=new Map<string,{retryAt:number;attempts:number}>();
 private recent=new Set<string>();
 private relayOrigins=new Set<string>();
 private persistTail:Promise<void>=Promise.resolve();
 private rejected=new Map<string,{retryAt:number;attempts:number}>();
 constructor(options:RouteConnectionOptions){
  this.options=options;this.pin=options.pin;this.logicalOrigin=routeOrigin(options.logicalOrigin);
  this.memory=options.memory??{paired:[]};for(const doc of [this.memory.current,this.memory.previous])if(doc&&!sameServerPin(doc.document,this.pin))throw new RouteError('identity_mismatch','Remembered routes belong to a different server.');
  if(this.memory.paired.length>8)throw new RouteError('invalid_routes','Too many remembered addresses.');this.memory={...this.memory,paired:this.memory.paired.map(routeOrigin)};
  const pairedSource=this.memory.pairedSource??'typed';
  if(pairedSource==='typed')for(const origin of this.memory.paired)this.typedOrigins.add(origin);
  this.activeSource=pairedSource;
  for(const raw of this.memory.relayOrigins??[]){try{this.relayOrigins.add(routeOrigin(raw));}catch{}}
  this.state=Object.freeze({phase:'idle',origin:null,revision:0,network:'launch',message:serviceText('connection.route.verifying'),discovery:options.discover?'unknown':'unsupported'});
 }
 private pairedSourceFor(origin:string):CandidateSource{return this.typedOrigins.has(origin)?'typed':'listed';}
 getSnapshot=():RouteSnapshot=>this.state;
 getMemory=():RouteMemory=>this.memory;
 subscribe=(listener:()=>void):(()=>void)=>{this.listeners.add(listener);return()=>{this.listeners.delete(listener);};};
 private publish(value:Partial<RouteSnapshot>){if(this.disposed)return;this.state=Object.freeze({...this.state,...value,revision:this.state.revision+1});for(const listener of this.listeners)listener();}
 private save(){const memory=this.memory,persist=this.options.persist;this.persistTail=this.persistTail.catch(()=>{}).then(()=>persist?.(memory));void this.persistTail.catch(()=>{});}
 /** Persistence failure must prevent the initial credential publication, but
  * cannot revoke an already selected viewer during later location changes. */
 flush():Promise<void>{return this.persistTail;}
 setPersistence(persist:(memory:RouteMemory)=>Promise<void>){this.options.persist=persist;}
 setFreshSource(fresh:(signal:AbortSignal)=>Promise<FreshRoutes>){this.options.fresh=fresh;}
 rememberPaired(origin:string,source:'typed'|'listed'='typed'){
  const value=routeOrigin(origin);
  const paired=[value,...this.memory.paired.filter(v=>v!==value)].slice(0,8);
  if(source==='typed')this.typedOrigins.add(value);else this.typedOrigins.delete(value);
  for(const kept of [...this.typedOrigins])if(!paired.includes(kept))this.typedOrigins.delete(kept);
  const pairedSource:'typed'|'listed'=paired.every(v=>this.typedOrigins.has(v))?'typed':'listed';
  this.memory={...this.memory,paired,pairedSource};
  this.save();
 }
 rememberPairedList(origins:readonly string[],source:'listed'|'typed'='listed'){
  const next:string[]=[];
  for(const raw of origins){if(next.length>=8)break;try{const value=routeOrigin(raw);if(!next.includes(value))next.push(value);}catch{}}
  if(!next.length)return;
  this.typedOrigins=source==='typed'?new Set(next):new Set();
  this.memory={...this.memory,paired:next,pairedSource:source,lastGood:this.memory.lastGood&&next.includes(this.memory.lastGood)?this.memory.lastGood:undefined};
  this.save();
 }
 install(document:VerifiedRoutes){
  if(!sameServerPin(document.document,this.pin)||this.memory.current&&!newer(document,this.memory.current))throw new RouteError('identity_mismatch','Connection evidence moved backwards or changed identity.');
  this.promotion?.abort();this.promotion=undefined;
  const old=this.memory.current,allowed=new Set(document.document.candidates.map(c=>c.baseUrl));
  // Hosted includes its one eligible previous-verified set in the new signed
  // response. An omitted old candidate must not be resurrected by local cache.
  const previous=old&&old.document.keyId===document.document.keyId&&old.document.candidates.some(c=>allowed.has(c.baseUrl))?old:undefined;
  this.memory={...this.memory,current:document,previous,lastGood:this.memory.lastGood&&allowed.has(this.memory.lastGood)?this.memory.lastGood:undefined};
  if(!old||old.document.generation!==document.document.generation||old.document.credentialGeneration!==document.document.credentialGeneration||old.document.claimGeneration!==document.document.claimGeneration){this.rejected.clear();this.silentRoutes.clear();}this.save();
 }
 setForeground(value:boolean){
  if(this.disposed)return;this.foreground=value;if(!value){this.promotion?.abort();this.promotion=undefined;}
  if(value)this.foregroundActivity();
  else if(this.retry){clearTimeout(this.retry);this.scheduleRecovery();}
 }
 foregroundActivity(){
  if(this.state.phase==='ready'){this.promoteLocal();return;}
  if(this.disposed||!this.foreground||this.run||Date.now()-this.lastForegroundRetry<5000)return;
  this.lastForegroundRetry=Date.now();this.attempts=0;if(this.retry)clearTimeout(this.retry);this.retry=undefined;void this.resolve().catch(()=>{});
 }
 /** The policy and server facts every decision reads. */
 private connectionPolicy():ConnectionPolicy{try{return this.options.policy?.()??DEFAULT_CONNECTION_POLICY;}catch{return DEFAULT_CONNECTION_POLICY;}}
 private serverPolicy():ServerNetworkPolicy|undefined{return this.memory.policy;}
 /** What a signed-in read of the server's connection facts says (O-169): the owner's home networks, so a VPN or tailnet
  * range the owner added counts as home for routing from the first sign-in on. An unreadable answer leaves the remembered
  * policy as it was. */
 learnSignedInFacts(raw:unknown){if(!this.disposed)this.learnPolicy(parseNetworkFacts(raw).policy);}
 private learnPolicy(policy:ServerNetworkPolicy){
  const next:RememberedNetworkPolicy={...(policy.lanNetworks?{lanNetworks:[...policy.lanNetworks]}:this.memory.policy?.lanNetworks?{lanNetworks:this.memory.policy.lanNetworks}:{}),...(policy.secureConnections?{secureConnections:policy.secureConnections}:this.memory.policy?.secureConnections?{secureConnections:this.memory.policy.secureConnections}:{}),observedAt:new Date().toISOString()};
  this.memory={...this.memory,policy:next};this.save();
 }
 private proofHints(origin:string,proof:RouteProof|undefined):ProofConnectionHints|undefined{
  if(!proof)return undefined;
  return observedRouteConnection(origin,proof)??proof.connection;
 }
 private applyProofHints(hints:ProofConnectionHints|undefined):{remote?:boolean;secureRequired:boolean}{
  if(!hints)return {secureRequired:false};
  if(hints.secureConnections)this.learnPolicy({secureConnections:hints.secureConnections});
  return {remote:typeof hints.atHome==='boolean'?!hints.atHome:undefined,secureRequired:hints.secureConnections==='required'};
 }
 private readFacts(origin:string,signal:AbortSignal):Promise<unknown>{
  if(this.options.readConnection)return this.options.readConnection(origin,signal);
  return (this.options.fetcher??globalThis.fetch)(origin+serverPath('GET /v1/system'),{method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',signal,headers:{Accept:'application/json'}}).then(r=>routeJSON(r,signal,8192)).then(homeFactsFromSystem);
 }
 /** Before credentials go over plain HTTP under "On my network", the server itself must count this
  * device as home. Anything else (away, no answer, unreadable) drops the route. */
 private async confirmLocal(origin:string,signal:AbortSignal):Promise<void>{
  const controller=new AbortController(),cancel=()=>controller.abort();signal.addEventListener('abort',cancel,{once:true});const timer=setTimeout(cancel,3000);
  try{const facts=parseNetworkFacts(await this.readFacts(origin,controller.signal));this.learnPolicy(facts.policy);if(facts.remote!==false)throw new RouteError(INSECURE_ROUTE_UNCONFIRMED,'This plain-HTTP route could not be confirmed as on the home network.');}
  finally{clearTimeout(timer);signal.removeEventListener('abort',cancel);}
 }
 private factsAt=0;
 private factsRead?:{controller:AbortController;timer:ReturnType<typeof setTimeout>};
 private cancelFacts(){if(!this.factsRead)return;clearTimeout(this.factsRead.timer);this.factsRead.controller.abort();this.factsRead=undefined;}
 /** After a route is chosen: the server's answer for it (shown in connection details) and its
  * current policy, at most every ten minutes per origin. Never delays or changes the route. */
 private refreshFacts(origin:string,known?:boolean){
  if(known!==undefined){this.cancelFacts();this.factsAt=Date.now();this.publish({remote:known});return;}
  if(!this.options.readConnection)return;
  if(Date.now()-this.factsAt<600000&&this.state.remote!==undefined)return;this.factsAt=Date.now();
  this.cancelFacts();
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),5000),generation=this.serial;
  const active={controller,timer};
  this.factsRead=active;
  void this.readFacts(origin,controller.signal).then(raw=>{if(this.disposed||generation!==this.serial||this.state.origin!==origin)return;const facts=parseNetworkFacts(raw);this.learnPolicy(facts.policy);if(facts.remote!==undefined)this.publish({remote:facts.remote});}).catch(()=>{}).finally(()=>{clearTimeout(timer);if(this.factsRead===active)this.factsRead=undefined;});
 }
 private entry(candidate:RouteCandidate,source:CandidateSource):RaceEntry{
  let host='';try{host=new URL(candidate.baseUrl).hostname;}catch{}
  const relay=candidate.kind==='relay'||candidate.class==='relay'||this.relayOrigins.has(candidate.baseUrl)||(!!host&&isRelayHost(host));
  if(relay)this.relayOrigins.add(candidate.baseUrl);
  const ip=relay?undefined:hostAddress(host);
  return {candidate,source,secure:candidate.baseUrl.startsWith('https:'),local:!relay&&!!host&&isLocalHost(host,this.serverPolicy()),relay,family:ip?ip.family:0};
 }
 private allowed(e:RaceEntry){return candidateAllowed(e.candidate.baseUrl,e.source,this.connectionPolicy(),this.serverPolicy());}
 /** The plain-HTTP twins of signed or paired LAN direct names, for a router that refuses to resolve them. */
 private derived(documents:readonly (VerifiedRoutes|undefined)[],paired:readonly string[]=[]):RouteCandidate[]{
  const out:RouteCandidate[]=[];
  for(const doc of documents)for(const c of doc?.document.candidates??[]){
   if(out.length>=4)break;
   if(c.class!=='lan'||!c.address||!c.port||!isLocalHost(c.address,this.serverPolicy()))continue;
   const origin=derivedLocalOrigin(c.address,c.port);if(origin&&!out.some(v=>v.baseUrl===origin))out.push({baseUrl:origin,class:'lan',insecure:true,quality:'probe_required',generation:c.generation});
  }
  for(const baseUrl of paired){
   if(out.length>=4)break;
   let url:URL;try{url=new URL(baseUrl);}catch{continue;}
   if(url.protocol!=='https:')continue;
   const direct=parseDirectName(url.hostname);if(!direct)continue;
   const address=formatIP(direct.address),port=Number(url.port||443);
   if(addressClass(address)==='public'||!isLocalHost(address,this.serverPolicy()))continue;
   const origin=derivedLocalOrigin(address,port);if(origin&&!out.some(v=>v.baseUrl===origin))out.push({baseUrl:origin,class:'lan',insecure:true,quality:'probe_required',generation:'1'});
  }
  return out;
 }
 private isSilent(baseUrl:string,now=Date.now()):boolean{
  const entry=this.silentRoutes.get(baseUrl);
  return !!entry&&entry.retryAt>now;
 }
 private markSilent(baseUrl:string){
  const prev=this.silentRoutes.get(baseUrl);
  const attempts=Math.min(6,(prev?.attempts??0)+1);
  const delay=Math.min(PROMOTE_BACKOFF_MAX_MS,PROMOTE_BACKOFF_BASE_MS*2**(attempts-1));
  this.silentRoutes.set(baseUrl,{attempts,retryAt:Date.now()+delay});
  while(this.silentRoutes.size>64)this.silentRoutes.delete(this.silentRoutes.keys().next().value!);
 }
 private applyPromoted(winner:{origin:string;source:CandidateSource;confirmedLocal:boolean;remote?:boolean},expectedOrigin:string,expectedGeneration:number):boolean{
  if(this.disposed||expectedGeneration!==this.serial||this.state.phase!=='ready'||this.state.origin!==expectedOrigin)return false;
  this.serial++;this.activeSource=winner.source;
  this.recent.add(winner.origin);while(this.recent.size>8)this.recent.delete(this.recent.values().next().value!);
  this.memory={...this.memory,lastGood:winner.origin};this.save();
  const knownRemote=winner.confirmedLocal?false:winner.remote;
  this.publish({phase:'ready',errorCode:undefined,origin:winner.origin,remote:knownRemote,network:this.currentNetwork,message:''});
  if(knownRemote!==undefined){this.cancelFacts();this.factsAt=Date.now();}
  else{this.factsAt=0;this.refreshFacts(winner.origin);}
  return true;
 }
 /** Races strictly-better local/direct candidates in parallel with short per-candidate timeouts and per-generation dead-route backoff. */
 private probeBetterCandidates(origin:string,controller:AbortController):Promise<{origin:string;source:CandidateSource;confirmedLocal:boolean;remote?:boolean}|undefined>{
  const currentEntry=this.entry({baseUrl:origin,class:'lan',insecure:origin.startsWith('http:'),quality:'reachable',generation:'1'},this.activeSource);
  if(currentEntry.secure&&currentEntry.local&&!currentEntry.relay)return Promise.resolve(undefined);
  const better=(e:RaceEntry)=>!e.relay&&(currentEntry.relay?(e.secure||e.local):e.secure&&(!currentEntry.secure||e.local));
  const known=[...(this.memory.current?.document.candidates??[]),...(this.memory.previous?.document.candidates??[])];
  const paired=this.memory.paired.map(baseUrl=>this.entry({baseUrl,class:'lan',insecure:baseUrl.startsWith('http:'),quality:'probe_required',generation:'1'},this.pairedSourceFor(baseUrl)));
  return new Promise(resolve=>{
   let done=false,pending=0,pendingSecure=0,probed=0,discoverDone=!this.options.discover;
   let heldInsecure:{origin:string;source:CandidateSource;confirmedLocal:boolean;remote?:boolean}|undefined;
   const seen=new Set<string>([origin]);
   const finish=(winner?:{origin:string;source:CandidateSource;confirmedLocal:boolean;remote?:boolean})=>{if(done)return;done=true;controller.signal.removeEventListener('abort',onAbort);resolve(winner);};
   const onAbort=()=>finish(undefined);
   controller.signal.addEventListener('abort',onAbort,{once:true});
   if(controller.signal.aborted){finish(undefined);return;}
   const checkIdle=()=>{if(done)return;if(heldInsecure&&pendingSecure===0&&discoverDone)finish(heldInsecure);else if(pending===0&&discoverDone)finish(heldInsecure);};
   const probeOne=(entry:RaceEntry)=>{
    const {candidate}=entry;
    const candidateController=new AbortController();
    const cancelCandidate=()=>candidateController.abort();
    controller.signal.addEventListener('abort',cancelCandidate,{once:true});
    const timeout=setTimeout(cancelCandidate,PROMOTE_CANDIDATE_TIMEOUT_MS);
    pending++;if(entry.secure)pendingSecure++;
    void (async()=>{
     try{
      const proof=await (this.options.probe??probeRoute)(candidate.baseUrl,this.pin,{fetcher:this.options.fetcher,crypto:this.options.crypto??webRouteCrypto,signal:candidateController.signal});
      if(done||controller.signal.aborted||candidateController.signal.aborted||this.disposed)return;
      const {remote,secureRequired}=this.applyProofHints(this.proofHints(candidate.baseUrl,proof));
      if(secureRequired&&!entry.secure)throw new RouteError(SECURE_CONNECTION_REQUIRED,'This server requires a secure connection.');
      let confirmedLocal=false;
      if(!entry.secure&&insecureNeedsLocalConfirmation(candidate.baseUrl,entry.source,this.connectionPolicy())){
       if(remote===false){
        confirmedLocal=true;
       }else if(remote===true){
        throw new RouteError(INSECURE_ROUTE_UNCONFIRMED,'This plain-HTTP route could not be confirmed as on the home network.');
       }else{
        await this.confirmLocal(candidate.baseUrl,candidateController.signal);
        if(done||controller.signal.aborted||candidateController.signal.aborted||this.disposed)return;
        confirmedLocal=true;
       }
      }
      this.silentRoutes.delete(candidate.baseUrl);
      const hit={origin:candidate.baseUrl,source:entry.source,confirmedLocal,remote};
      if(entry.secure)finish(hit);
      else heldInsecure??=hit;
     }catch{
      if(!controller.signal.aborted&&!this.disposed)this.markSilent(candidate.baseUrl);
     }finally{
      clearTimeout(timeout);
      controller.signal.removeEventListener('abort',cancelCandidate);
      pending--;if(entry.secure)pendingSecure--;
      checkIdle();
     }
    })();
   };
   const launch=(entries:readonly RaceEntry[])=>{
    if(done||controller.signal.aborted)return;
    const now=Date.now();
    const ordered=orderEntries(entries.filter(e=>better(e)&&this.allowed(e)),this.memory.lastGood);
    for(const entry of ordered){
     if(done||controller.signal.aborted||probed>=4)break;
     if(seen.has(entry.candidate.baseUrl))continue;
     seen.add(entry.candidate.baseUrl);
     if(this.isSilent(entry.candidate.baseUrl,now))continue;
     probed++;
     probeOne(entry);
    }
   };
   launch([...known.map(c=>this.entry(c,'listed')),...paired]);
   if(this.options.discover&&!done&&!controller.signal.aborted){
    void this.options.discover(controller.signal).then(records=>{
     if(done||controller.signal.aborted)return;
     launch(discoveredRoutes(records,this.pin).map(c=>this.entry(c,'nearby')));
    }).catch(()=>{}).finally(()=>{discoverDone=true;checkIdle();});
   }else{
    checkIdle();
   }
  });
 }
 /** Ordinary foreground activity may move to a better route (off relay back to direct/LAN,
  * insecure to secure, or secure away to secure at home) without disturbing the working route
  * or asking Hosted. At most once a minute, with parallel probing and per-route backoff. */
 private promoteLocal(){
  const origin=this.state.origin;
  if(this.disposed||!this.foreground||this.state.phase!=='ready'||!origin||this.promotion||this.verifying||Date.now()<this.promotionNotBefore)return;
  const currentEntry=this.entry({baseUrl:origin,class:'lan',insecure:origin.startsWith('http:'),quality:'reachable',generation:'1'},this.activeSource);
  if(currentEntry.secure&&currentEntry.local&&!currentEntry.relay)return;
  this.promotionNotBefore=Date.now()+60000;
  const controller=new AbortController(),generation=this.serial;
  this.promotion=controller;
  const timer=setTimeout(()=>controller.abort(),PROMOTE_BUDGET_MS);
  void this.probeBetterCandidates(origin,controller).then(winner=>{
   if(!winner||controller.signal.aborted)return;
   this.applyPromoted(winner,origin,generation);
  }).catch(()=>{}).finally(()=>{clearTimeout(timer);controller.abort();if(this.promotion===controller)this.promotion=undefined;});
 }
 private scheduleRecovery(){
  if(this.retry)clearTimeout(this.retry);
  const delay=Math.min(this.foreground?300000:900000,5000*2**Math.min(8,this.attempts++))*(.9+Math.random()*.2);
  this.retry=setTimeout(()=>{this.retry=undefined;void this.resolve().catch(()=>{});},delay);
 }
 /** Non-destructive on a ready route: verifies the active origin first (and checks LAN promotion
  * in parallel when not on cellular), only invalidating if the active route fails or a strictly
  * better route wins. */
 networkChanged(network:string,options?:NetworkChangeOptions){
  if(this.disposed||network===this.currentNetwork)return;
  this.currentNetwork=network;
  this.rejected.clear();
  this.silentRoutes.clear();
  this.promotionNotBefore=0;
  if(this.state.phase!=='ready'||!this.state.origin){
   this.invalidate(network);
   void this.resolve().catch(()=>{});
   return;
  }
  this.promotion?.abort();this.promotion=undefined;
  this.verifying?.controller.abort();this.verifying=undefined;
  if(this.retry){clearTimeout(this.retry);this.retry=undefined;}
  const origin=this.state.origin,activeSource=this.activeSource,generation=++this.serial;
  const controller=new AbortController(),livenessController=new AbortController();
  const cancelLiveness=()=>livenessController.abort();
  controller.signal.addEventListener('abort',cancelLiveness,{once:true});
  const livenessTimer=setTimeout(cancelLiveness,LIVENESS_TIMEOUT_MS);
  const currentEntry=this.entry({baseUrl:origin,class:'lan',insecure:origin.startsWith('http:'),quality:'reachable',generation:'1'},activeSource);
  const checkBetter=options?.transport!=='cellular'&&!(currentEntry.secure&&currentEntry.local&&!currentEntry.relay);
  let promoController:AbortController|undefined,promoTimer:ReturnType<typeof setTimeout>|undefined;
  let promoPromise:Promise<{origin:string;source:CandidateSource;confirmedLocal:boolean;remote?:boolean}|undefined>|undefined;
  if(checkBetter){
   this.promotionNotBefore=Date.now()+60000;
   promoController=new AbortController();
   this.promotion=promoController;
   promoTimer=setTimeout(()=>promoController!.abort(),PROMOTE_BUDGET_MS);
   promoPromise=this.probeBetterCandidates(origin,promoController).catch(()=>undefined);
  }
  const cleanupPromo=()=>{if(promoTimer)clearTimeout(promoTimer);promoController?.abort();if(promoController&&this.promotion===promoController)this.promotion=undefined;};
  const livenessPromise=(async()=>{
   try{
    if(!this.allowed(currentEntry))return false;
    const proof=await (this.options.probe??probeRoute)(origin,this.pin,{fetcher:this.options.fetcher,crypto:this.options.crypto??webRouteCrypto,signal:livenessController.signal});
    if(livenessController.signal.aborted||this.disposed||generation!==this.serial)return false;
    const {remote,secureRequired}=this.applyProofHints(this.proofHints(origin,proof));
    if(secureRequired&&!origin.startsWith('https:'))return false;
    if(!origin.startsWith('https:')&&insecureNeedsLocalConfirmation(origin,activeSource,this.connectionPolicy())){
     if(remote===true)return false;
     if(remote===undefined){
      await this.confirmLocal(origin,livenessController.signal);
      if(livenessController.signal.aborted||this.disposed||generation!==this.serial)return false;
     }
    }
    if(remote!==undefined){this.cancelFacts();this.factsAt=Date.now();if(this.state.remote!==remote)this.publish({remote});}
    return true;
   }catch{return false;}
   finally{clearTimeout(livenessTimer);controller.signal.removeEventListener('abort',cancelLiveness);}
  })();
  const promise=(async()=>{
   type Outcome={kind:'alive'}|{kind:'dead'}|{kind:'promoted';winner:{origin:string;source:CandidateSource;confirmedLocal:boolean;remote?:boolean}}|{kind:'cancelled'};
   let settled=false;
   const outcome=await new Promise<Outcome>(resolve=>{
    const finish=(value:Outcome)=>{if(settled)return;settled=true;resolve(value);};
    controller.signal.addEventListener('abort',()=>finish({kind:'cancelled'}),{once:true});
    void livenessPromise.then(ok=>finish(ok?{kind:'alive'}:{kind:'dead'}));
    if(promoPromise){
     void promoPromise.then(winner=>{if(winner&&!controller.signal.aborted&&!this.disposed&&generation===this.serial)finish({kind:'promoted',winner});});
    }
   });
   if(this.verifying?.controller===controller)this.verifying=undefined;
   if(outcome.kind==='cancelled'||this.disposed||generation!==this.serial){
    livenessController.abort();cleanupPromo();
    throw new RouteError('cancelled','A newer connection check replaced this one.');
   }
   if(outcome.kind==='promoted'){
    livenessController.abort();cleanupPromo();
    if(this.applyPromoted(outcome.winner,origin,generation))return outcome.winner.origin;
    throw new RouteError('cancelled','A newer connection check replaced this one.');
   }
   if(outcome.kind==='alive'){
    if(promoPromise&&promoController){
     const activePromo=promoController;
     void promoPromise.then(winner=>{if(winner&&!activePromo.signal.aborted)this.applyPromoted(winner,origin,generation);}).finally(cleanupPromo);
    }
    return origin;
   }
   cleanupPromo();
   this.invalidate(network);
   return this.resolve();
  })();
  void promise.catch(()=>{});
  this.verifying={controller,promise};
 }
 private invalidate(network=this.currentNetwork){this.currentNetwork=network;this.promotion?.abort();this.promotion=undefined;this.verifying?.controller.abort();this.verifying=undefined;this.cancelFacts();this.serial++;this.run?.controller.abort();this.run=undefined;if(this.retry)clearTimeout(this.retry);this.retry=undefined;this.publish({phase:'probing',errorCode:undefined,origin:null,network,message:serviceText('connection.route.networkChanged')});}
 recover(signal?:AbortSignal):Promise<string>{if(!this.run)this.invalidate();return this.resolve(signal);}
 async resolve(signal?:AbortSignal):Promise<string>{
  if(this.disposed)throw new RouteError('cancelled','This server connection is closed.');if(signal?.aborted)throw new RouteError('cancelled','Connection request cancelled.');
  if(this.verifying){
   const pending=this.verifying.promise;
   if(!signal)return pending;
   return new Promise<string>((resolve,reject)=>{const abort=()=>reject(new RouteError('cancelled','Connection request cancelled.'));signal.addEventListener('abort',abort,{once:true});void pending.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));if(signal.aborted)abort();});
  }
  if(this.state.phase==='ready'&&this.state.origin)return this.state.origin;
  if(!this.run){const generation=++this.serial,controller=new AbortController();this.publish({phase:'probing',errorCode:undefined,origin:null,network:this.currentNetwork,message:serviceText('connection.route.finding')});
   const promise=this.race(controller.signal).then(async ({origin,source,confirmedLocal,remote})=>{if(this.disposed||generation!==this.serial)throw new RouteError('cancelled','A newer connection check replaced this one.');this.activeSource=source;this.recent.add(origin);while(this.recent.size>8)this.recent.delete(this.recent.values().next().value!);this.memory={...this.memory,lastGood:origin};this.save();this.attempts=0;const knownRemote=confirmedLocal?false:remote;this.publish({phase:'ready',errorCode:undefined,origin,remote:knownRemote,network:this.currentNetwork,message:''});if(knownRemote!==undefined){this.cancelFacts();this.factsAt=Date.now();}else{this.factsAt=0;this.refreshFacts(origin);}return origin;}).catch(error=>{if(!this.disposed&&generation===this.serial){const code=routeFailureCode(error),mismatch=code==='identity_mismatch',unconfirmed=certificateFailure(code);this.publish({phase:mismatch?'identity_mismatch':unconfirmed?'unconfirmed':'offline',errorCode:code,origin:null,network:this.currentNetwork,message:mismatch?'An address answered with a different server identity. No credentials were sent.':failureMessage});this.scheduleRecovery();}throw error;}).finally(()=>{controller.abort();if(this.run?.controller===controller)this.run=undefined;});this.run={controller,promise};
  }
  if(!signal)return this.run.promise;
  return new Promise<string>((resolve,reject)=>{const abort=()=>reject(new RouteError('cancelled','Connection request cancelled.'));signal.addEventListener('abort',abort,{once:true});void this.run!.promise.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));if(signal.aborted)abort();});
 }
 private race(signal:AbortSignal):Promise<{origin:string;source:CandidateSource;confirmedLocal:boolean;remote?:boolean}>{
  const now=Date.now(),queue:RaceEntry[]=[],seen=new Set<string>(),controllers=new Set<AbortController>(),confirmedLocals=new Set<string>(),knownRemotes=new Map<string,boolean>();let active=0,activeLocal=0,lastStart=0,finished=false,freshStarted=false,freshDone=!this.options.fresh||Date.now()<this.freshNotBefore,discoveryDone=!this.options.discover,mismatch=false,certificateFailures=0,otherFailures=0,insecureRefused=0,secureRequired=false;
  let freshAllowed:Set<string>|undefined,held:RaceEntry|undefined,relayHeld:RaceEntry|undefined;const independent=new Set(this.memory.paired.filter(o=>this.pairedSourceFor(o)==='typed')),nearby=new Set<string>(),inflight=new Map<AbortController,RaceEntry>();
  let derivedAllowed=new Set<string>();
  const eligible=(baseUrl:string)=>!freshAllowed||freshAllowed.has(baseUrl)||independent.has(baseUrl)||nearby.has(baseUrl)||derivedAllowed.has(baseUrl);
  const current=this.memory.current,eligiblePrevious=this.memory.previous?.document.candidates.filter(c=>!current||current.document.candidates.some(n=>n.baseUrl===c.baseUrl))??[];
  const listed=[...(current?.document.candidates??[]),...eligiblePrevious].map(c=>this.entry(c,'listed'));
  const derivedNow=this.derived([current,this.memory.previous],this.memory.paired);derivedAllowed=new Set(derivedNow.map(c=>c.baseUrl));
  const initial=[...listed,...this.memory.paired.map(baseUrl=>this.entry({baseUrl,class:'lan',insecure:baseUrl.startsWith('http:'),quality:'probe_required',generation:'1'},this.pairedSourceFor(baseUrl))),...derivedNow.map(c=>this.entry(c,'derived'))];
  const localAtStart=initial.some(e=>e.local&&this.allowed(e));
  return new Promise<{origin:string;source:CandidateSource;confirmedLocal:boolean;remote?:boolean}>((resolve,reject)=>{
   const failure=()=>!mismatch&&!secureRequired&&insecureRefused>0?new RouteError(INSECURE_ROUTE_UNCONFIRMED,'The server answered only on a plain-HTTP route this device could not confirm as on the home network.'):new RouteError(mismatch?'identity_mismatch':secureRequired&&otherFailures===0?SECURE_CONNECTION_REQUIRED:certificateFailures>0&&otherFailures===0&&active===0&&queue.length===0?'certificate_unverified':'route_unavailable',secureRequired&&!mismatch&&otherFailures===0?'This server requires a secure connection.':failureMessage);
   let boundary:ReturnType<typeof setTimeout>|undefined,pacer:ReturnType<typeof setTimeout>|undefined;
   const onDeadline=()=>held?finish(held):relayHeld?finish(relayHeld):finish(undefined,failure());
   let deadlineAt=Date.now()+RACE_DEADLINE_MS;
   let deadline=setTimeout(onDeadline,RACE_DEADLINE_MS);
   const ensureProbeWindow=(minMs:number)=>{
    if(finished||signal.aborted)return;
    const target=Date.now()+minMs;
    if(target<=deadlineAt)return;
    clearTimeout(deadline);
    deadlineAt=target;
    deadline=setTimeout(onDeadline,Math.max(1,deadlineAt-Date.now()));
   };
   const abort=()=>finish(undefined,new RouteError('cancelled','Connection check cancelled.'));
   const finish=(winner?:RaceEntry,error?:Error)=>{if(finished)return;finished=true;clearTimeout(deadline);if(boundary)clearTimeout(boundary);if(pacer)clearTimeout(pacer);signal.removeEventListener('abort',abort);for(const c of controllers)c.abort();winner?resolve({origin:winner.candidate.baseUrl,source:winner.source,confirmedLocal:confirmedLocals.has(winner.candidate.baseUrl),remote:knownRemotes.get(winner.candidate.baseUrl)}):reject(error??new RouteError('route_unavailable',failureMessage));};
   const resort=()=>{const ordered=orderEntries(queue,this.memory.lastGood);queue.splice(0,queue.length,...ordered);};
   const add=(values:readonly RaceEntry[]):number=>{let added=0;for(const e of values){const c=e.candidate;if(seen.size>=96)break;const key=c.baseUrl+'|'+c.generation;if(seen.has(c.baseUrl)||!this.allowed(e))continue;const rejected=this.rejected.get(key);if(rejected&&rejected.retryAt>Date.now()){mismatch=true;continue;}try{routeOrigin(c.baseUrl);}catch{continue;}seen.add(c.baseUrl);queue.push(e);added++;}resort();pump();return added;};
   const nonRelayPending=()=>queue.some(e=>!e.relay)||[...inflight.values()].some(e=>!e.relay);
   const securePending=()=>queue.some(e=>e.secure&&!e.relay)||[...inflight.values()].some(e=>e.secure&&!e.relay);
   // "Secure connections: Required": no plain HTTP for this server, from now on.
   const requireSecure=()=>{secureRequired=true;this.learnPolicy({secureConnections:'required'});held=undefined;if(relayHeld&&!relayHeld.secure)relayHeld=undefined;for(let i=queue.length-1;i>=0;i--)if(!queue[i]!.secure)queue.splice(i,1);for(const [probe,e] of inflight)if(!e.secure)probe.abort();};
   const fresh=()=>{if(finished||freshStarted||!this.options.fresh||Date.now()<this.freshNotBefore)return;freshStarted=true;this.freshNotBefore=Date.now()+300000;const c=new AbortController();controllers.add(c);void this.options.fresh(c.signal).then(result=>{if(finished||signal.aborted)return;if(Array.isArray(result)){const refreshed:string[]=[],refreshedEntries:RouteCandidate[]=[];for(const raw of result){if(refreshed.length>=8)break;const rawUrl=typeof raw==='string'?raw:raw.url;const isRelay=typeof raw!=='string'&&raw.kind==='relay';const maxBitrateBps=typeof raw!=='string'?raw.maxBitrateBps:undefined;try{const origin=routeOrigin(rawUrl);if(isRelay)this.relayOrigins.add(origin);if(!refreshed.includes(origin)){refreshed.push(origin);refreshedEntries.push({baseUrl:origin,class:isRelay?'relay':'lan',insecure:origin.startsWith('http:'),quality:'probe_required',generation:'1',...(isRelay?{kind:'relay' as const}:{}),...(maxBitrateBps!==undefined?{maxBitrateBps}:{})});}}catch{}}if(refreshed.length){this.rememberPairedList(refreshed,'listed');const refreshedSet=new Set(refreshed);freshAllowed=refreshedSet;independent.clear();const derived=this.derived([this.memory.current,this.memory.previous],refreshed);derivedAllowed=new Set(derived.map(d=>d.baseUrl));const keep=(e:RaceEntry)=>{if(e.source==='nearby')return true;if(refreshedSet.has(e.candidate.baseUrl)){const policy=this.connectionPolicy();if(!candidateAllowed(e.candidate.baseUrl,'listed',policy,this.serverPolicy()))return false;if(e.source==='typed'&&insecureNeedsLocalConfirmation(e.candidate.baseUrl,'listed',policy)&&!confirmedLocals.has(e.candidate.baseUrl))return false;return true;}return derivedAllowed.has(e.candidate.baseUrl)&&this.allowed(e);};const dropHeld=(entry:RaceEntry|undefined)=>{if(!entry||keep(entry))return entry;if(entry.source==='typed'&&refreshedSet.has(entry.candidate.baseUrl))seen.delete(entry.candidate.baseUrl);return undefined;};held=dropHeld(held);relayHeld=dropHeld(relayHeld);for(let i=queue.length-1;i>=0;i--){const entry=queue[i]!;if(!keep(entry)){if(entry.source==='typed'&&refreshedSet.has(entry.candidate.baseUrl))seen.delete(entry.candidate.baseUrl);queue.splice(i,1);}}for(const [probe,e] of inflight)if(!keep(e)){if(e.source==='typed'&&refreshedSet.has(e.candidate.baseUrl))seen.delete(e.candidate.baseUrl);probe.abort();}const added=add([...refreshedEntries.map(v=>this.entry(v,'listed')),...derived.map(v=>this.entry(v,'derived'))]);if(added>0||active>0||queue.length>0)ensureProbeWindow(FRESH_PROBE_WINDOW_MS);}return;}const doc=result as VerifiedRoutes;this.install(doc);freshAllowed=new Set(doc.document.candidates.map(v=>v.baseUrl));const derived=this.derived([doc],this.memory.paired);derivedAllowed=new Set(derived.map(v=>v.baseUrl));if(held&&!eligible(held.candidate.baseUrl))held=undefined;if(relayHeld&&!eligible(relayHeld.candidate.baseUrl))relayHeld=undefined;for(let i=queue.length-1;i>=0;i--)if(!eligible(queue[i]!.candidate.baseUrl))queue.splice(i,1);for(const [probe,e] of inflight)if(!eligible(e.candidate.baseUrl))probe.abort();const added=add([...doc.document.candidates.map(v=>this.entry(v,'listed')),...derived.map(v=>this.entry(v,'derived'))]);if(added>0||active>0||queue.length>0)ensureProbeWindow(FRESH_PROBE_WINDOW_MS);}).catch(error=>{if(finished||signal.aborted)return;const retry=(error as {retryAfterSeconds?:unknown})?.retryAfterSeconds;if(typeof retry==='number'&&Number.isFinite(retry)&&retry>0)this.freshNotBefore=Math.max(this.freshNotBefore,Date.now()+Math.min(86400,retry)*1000);}).finally(()=>{controllers.delete(c);freshDone=true;pump();});};
   const won=(e:RaceEntry)=>{
    if(e.relay){
     if(!nonRelayPending()){finish(held??e);return;}
     relayHeld??=e;
     return;
    }
    // Never an insecure route over a working secure one: hold it while any direct secure attempt is pending.
    if(e.secure||!securePending()){finish(e);return;}
    held??=e;
   };
   const pump=()=>{
    if(finished||signal.aborted)return;
    while(active<MAX_ACTIVE&&queue.length){
     const sinceStart=Date.now()-lastStart;
     if(active>0&&sinceStart<ATTEMPT_DELAY_MS){if(!pacer)pacer=setTimeout(()=>{pacer=undefined;pump();},ATTEMPT_DELAY_MS-sinceStart);break;}
     const directPending=nonRelayPending();
     const index=queue.findIndex(e=>e.relay?!directPending:(e.local?activeLocal<MAX_ACTIVE_LOCAL:Date.now()-now>=LOCAL_HEAD_START_MS||!localAtStart));
     if(index<0){if(!pacer&&queue.some(e=>!e.local&&!e.relay)&&Date.now()-now<LOCAL_HEAD_START_MS)pacer=setTimeout(()=>{pacer=undefined;pump();},Math.max(1,LOCAL_HEAD_START_MS-(Date.now()-now)));break;}
     const e=queue.splice(index,1)[0]!,candidate=e.candidate,controller=new AbortController();controllers.add(controller);inflight.set(controller,e);active++;if(e.local)activeLocal++;lastStart=Date.now();
     void (this.options.probe??probeRoute)(candidate.baseUrl,this.pin,{fetcher:this.options.fetcher,crypto:this.options.crypto??webRouteCrypto,signal:controller.signal}).then(async(proof)=>{
      if(signal.aborted||controller.signal.aborted||!eligible(candidate.baseUrl))return;
      const {remote,secureRequired:hintsRequireSecure}=this.applyProofHints(this.proofHints(candidate.baseUrl,proof));
      if(hintsRequireSecure&&!e.secure)throw new RouteError(SECURE_CONNECTION_REQUIRED,'This server requires a secure connection.');
      if(remote!==undefined)knownRemotes.set(candidate.baseUrl,remote);
      if(!e.secure&&insecureNeedsLocalConfirmation(candidate.baseUrl,e.source,this.connectionPolicy())){
       if(remote===false){
        confirmedLocals.add(candidate.baseUrl);
       }else if(remote===true){
        throw new RouteError(INSECURE_ROUTE_UNCONFIRMED,'This plain-HTTP route could not be confirmed as on the home network.');
       }else{
        await this.confirmLocal(candidate.baseUrl,controller.signal);
        if(signal.aborted||controller.signal.aborted||finished||!eligible(candidate.baseUrl))return;
        confirmedLocals.add(candidate.baseUrl);
       }
      }
      this.rejected.delete(candidate.baseUrl+'|'+candidate.generation);won(e);
     }).catch(error=>{if(finished||signal.aborted||controller.signal.aborted)return;try{this.options.onProbeFailure?.(probeFailure(error));}catch{/* Diagnostics never change route admission or recovery. */}const code=routeFailureCode(error);if(code===SECURE_CONNECTION_REQUIRED){requireSecure();return;}if(certificateFailure(code))certificateFailures++;else otherFailures++;if(code===INSECURE_ROUTE_UNCONFIRMED)insecureRefused++;if(code==='identity_mismatch'){mismatch=true;const key=candidate.baseUrl+'|'+candidate.generation,attempts=Math.min(7,(this.rejected.get(key)?.attempts??0)+1);this.rejected.set(key,{attempts,retryAt:Date.now()+Math.min(300000,5000*2**(attempts-1))});while(this.rejected.size>64)this.rejected.delete(this.rejected.keys().next().value!);}lastStart=0;}).finally(()=>{active--;if(e.local)activeLocal--;controllers.delete(controller);inflight.delete(controller);pump();});
    }
    if(held&&!securePending()){finish(held);return;}
    if(relayHeld&&!nonRelayPending()){finish(relayHeld);return;}
    if(!queue.length&&!active){if(!freshStarted)fresh();if(freshDone&&discoveryDone)finish(undefined,failure());}
   };
   signal.addEventListener('abort',abort,{once:true});if(signal.aborted){abort();return;}
   if(this.options.discover){const c=new AbortController();controllers.add(c);void this.options.discover(c.signal).then(records=>{if(finished)return;const candidates=discoveredRoutes(records,this.pin);for(const candidate of candidates)nearby.add(candidate.baseUrl);this.publish({discovery:candidates.length?'available':'empty'});add(candidates.map(v=>this.entry(v,'nearby')));}).catch(e=>{if(!finished)this.publish({discovery:(e as {code?:string})?.code==='permission_denied'?'denied':'empty'});}).finally(()=>{controllers.delete(c);discoveryDone=true;pump();});}
   boundary=setTimeout(fresh,this.options.freshAfterMs??FRESH_AFTER_MS);add(initial);
  });
 }
 /** Logical origin is stable for all existing command/journal ownership. Only
  * transport changes. Mutations are NEVER automatically replayed after loss. */
 fetch:typeof fetch=async(input,init={})=>{
  if(typeof input!=='string')throw new RouteError('invalid_address','Only selected-server URLs may be routed.');
  const requested=new URL(input);if(requested.username||requested.password||requested.hash||!this.acceptsOrigin(requested.origin))throw new RouteError('invalid_address','Cross-server request rejected.');
  this.promoteLocal();
  const method=(init.method??'GET').toUpperCase(),read=method==='GET'||method==='HEAD';
  let sentGeneration:number|undefined;
  const perform=async()=>{
   let origin=await this.resolve(init.signal??undefined);
   // A network event can run while resolve's fulfilled promise is queued.
   // Never dispatch credentials using an origin that is no longer verified.
   if(this.verifying||this.state.phase!=='ready'||this.state.origin!==origin)origin=await this.resolve(init.signal??undefined);
   if(init.signal?.aborted||this.disposed||this.verifying||this.state.phase!=='ready'||this.state.origin!==origin)throw new RouteError('cancelled','Request cancelled or superseded.');
   sentGeneration=this.serial;
   return (this.options.fetcher??globalThis.fetch)(origin+requested.pathname+requested.search,{...init,redirect:'error',credentials:'omit',referrerPolicy:'no-referrer'});
  };
  // A gateway answering for the server (a 502/503/504 that isn't Portico's own JSON: the
  // server is down or restarting behind its proxy) is a lost route, not an answer. Probe
  // again so the shell can show one reconnecting state; reads retry once after recovery.
  try{const response=await perform();if(!gatewayFailure(response)||init.signal?.aborted||this.disposed||sentGeneration===undefined)return response;const recovery=sentGeneration===this.serial?this.recover(init.signal??undefined):this.resolve(init.signal??undefined);if(read){await recovery;return perform();}void recovery.catch(()=>{});return response;}catch(error){
   if(init.signal?.aborted||this.disposed||sentGeneration===undefined)throw error;
   // An old socket's delayed failure must not cancel the replacement race or
   // invalidate a newer proven transport. Read retry only; no mutation replay.
   const recovery=sentGeneration===this.serial?this.recover(init.signal??undefined):this.resolve(init.signal??undefined);
   if(read){await recovery;return perform();}void recovery.catch(()=>{});throw error;
  }
 };
 acceptsOrigin(origin:string):boolean{return origin===this.logicalOrigin||this.recent.has(origin)||origin===this.state.origin;}
 mediaURL(path:string):string{const url=new URL(path,this.logicalOrigin);if(!this.acceptsOrigin(url.origin)||url.username||url.password)throw new RouteError('invalid_address','Cross-server media capability rejected.');if(this.state.phase!=='ready'||!this.state.origin)return '';return this.state.origin+url.pathname+url.search+url.hash;}
 dispose(){this.promotion?.abort();this.promotion=undefined;this.verifying?.controller.abort();this.verifying=undefined;this.cancelFacts();this.disposed=true;this.serial++;this.run?.controller.abort();if(this.retry)clearTimeout(this.retry);this.listeners.clear();}
}
/** A proxy's answer for an unavailable upstream. Portico's own 502, 503 and 504 are plain
 * `application/json`; anything else with those statuses came from something in front of it: an
 * HTML or text error page, or a proxy's own JSON dialect (`application/problem+json`). */
export function gatewayFailure(response:Response):boolean{return (response.status===502||response.status===503||response.status===504)&&(response.headers.get('content-type')??'').split(';')[0]!.trim().toLowerCase()!=='application/json';}
// A bearer is bound in memory only after identity proof + durable credential
// storage. New APIs for the same selected family inherit that exact connection.
const bindings=new Map<string,RouteConnection>();
export function bindSessionRoute(token:string,connection:RouteConnection){if(!token)throw new Error('A native credential is required.');bindings.delete(token);bindings.set(token,connection);while(bindings.size>16)bindings.delete(bindings.keys().next().value!);}
export function sessionRoute(token:string):RouteConnection|undefined{return token?bindings.get(token):undefined;}
export function forgetSessionRoute(token:string){bindings.delete(token);}
