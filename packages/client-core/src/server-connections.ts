import {serverNow} from './server-clock.ts';
import {throwIfAborted} from './abort-lifetime.ts';
import type {RouteResponse as HostedRouteResponse} from "../../contracts/src/hosted/routes.ts";
import {routePath as hostedRoutePath, encodedRoutePath as hostedEncodedRoutePath} from "../../contracts/src/hosted/routes.ts";
import {servicesRoute} from "../../contracts/src/services/routes.ts";
import {callServer} from './query/server-api.ts';
import {readServerSystem,viewerIdentity,type DirectAccountAnswer} from './query/connection-operations.ts';
import {hostedGate} from './hosted-gate.ts';
import {ApiError,HttpLocalApi,type HostedServer,type LocalSession} from './index.ts';
import {credentialLock,installationIdentity} from './installation.ts';
import {parseLocalSession} from './local-session.ts';
import {isLocalHost} from './network-locality.ts';
import {listedServerAddresses,listedServers,openServerList,type Envelope} from './portico-server-list.ts';
import {compareSessionAuthority} from './session-authority.ts';
import {parseServerSignIn} from './sign-in.ts';
import {RouteConnection,bindSessionRoute,forgetSessionRoute,sessionRoute,sessionRoute as sessionRouteForRotation,type DiscoveryRoute,type FreshRoutes,type RememberedNetworkPolicy,type RouteMemory,type RouteProbeFailure} from './route-connection.ts';
import {candidateAllowed,DEFAULT_CONNECTION_POLICY,type CandidateSource,type ConnectionPolicy} from './connection-policy.ts';
import {RouteError,routeBase64,probeRoute,routeOrigin,routeJSON,serverPin,sameServerPin,verifyRoutes,webRouteCrypto,type RouteCrypto,type RouteKey,type ServerPin,type SignedRoutes,type VerifiedRoutes} from './route-identity.ts';
export type RememberedServer = {
 version:'1';selectionId?:string;logicalOrigin:string;session:LocalSession;pin:ServerPin;
 /** `key` is the first service's route-signing key, for its signed route documents; a server opened
  * from the new service's signed server list (`portico-server-list.ts`) has none and keeps none. */
 hosted?:{origin:string;accountId:string;key?:RouteKey};
 routes:{current?:SignedRoutes;previous?:SignedRoutes;paired:string[];lastGood?:string;policy?:RememberedNetworkPolicy};
 /** A refresh sent but not yet stored: retried with this same request id, so the server replays its answer. */
 pendingRefresh?:string;
};
/** Implementations protect and atomically replace credentials + raw key + route
 * evidence together. A cache update cannot overwrite another selected family.
 *
 * A read can fail in two ways, and the store must say which. A record that is there but can never
 * be read again (not valid, missing its key, failing authentication) is reported with the code
 * `invalid_saved_connection`; `change` then treats it as absent, so a new sign-in replaces it.
 * Anything else (locked, busy, timed out) is thrown as it is and means "not now". */
export interface ServerConnectionStorage {
 read():Promise<RememberedServer|undefined>;
 /** A supplied guard runs under the storage lock immediately before mutation,
  * including after asynchronous encryption; a failed guard writes nothing. */
 change(update:(current:RememberedServer|undefined)=>RememberedServer|undefined,beforeCommit?:()=>void):Promise<void>;
}
export type ConnectionEnvironment={storage:ServerConnectionStorage;fetcher?:typeof fetch;crypto?:RouteCrypto;discover?:(signal:AbortSignal)=>Promise<readonly DiscoveryRoute[]>;onProbeFailure?:(failure:RouteProbeFailure)=>void;
 /** This device's insecure-connection setting and platform (connection-policy.ts). */
 policy?:()=>ConnectionPolicy;
 /** Reads `/v1/networking/connection` without credentials (route-connection.ts `readConnection`). */
 readConnection?:(origin:string,signal:AbortSignal)=>Promise<unknown>};
export type HostedConnectionSource={origin:string;accountId:string;request:<T>(path:string,signal:AbortSignal)=>Promise<T>;serverAddresses?:(serverId:string,pin:ServerPin,signal:AbortSignal)=>Promise<readonly string[]>};
export {parseRememberedServer,savedConnectionDamaged} from './remembered-server.ts';
import {parseRememberedServer,savedConnectionDamaged,hostedOrigin} from './remembered-server.ts';
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
function memoryRecord(memory:RouteMemory):RememberedServer['routes']{return {current:memory.current?.envelope,previous:memory.previous?.envelope,paired:[...memory.paired],lastGood:memory.lastGood,...(memory.policy?{policy:memory.policy}:{})};}
async function routeKey(source:HostedConnectionSource,env:ConnectionEnvironment,signal:AbortSignal):Promise<RouteKey>{
 const origin=hostedOrigin(source.origin),response=await (env.fetcher??globalThis.fetch)((origin) + hostedRoutePath("keys_get"),{signal,redirect:'error',credentials:'omit',headers:{Accept:'application/json'}}),key=await routeJSON(response,signal,2048);
 if(!object(key)||typeof key.keyId!=='string'||typeof key.publicKey!=='string'||key.keyId.length>256||key.publicKey.length!==43)throw new RouteError('invalid_account_key','Account route verification is unavailable.');return {keyId:key.keyId,publicKey:key.publicKey};
}
function sameSelection(a:RememberedServer|undefined,b:RememberedServer):boolean {
 return !!a&&a.selectionId===b.selectionId&&a.pin.serverId===b.pin.serverId&&a.session.sessionFamilyId===b.session.sessionFamilyId&&
  (b.selectionId!==undefined||a.session.accessToken===b.session.accessToken);
}
const selectionChanged=()=>new RouteError('cancelled','The saved selection changed during reconnect.');
/** R-17: the store may hold a newer rotation of the same sign-in (another tab, a foreground
 * refresh) by the time reconnect checks it again. Adopt it instead of cancelling.
 * Returns true when record.session was replaced by the newer rotation. */
function followSelection(selected:RememberedServer|undefined,record:RememberedServer):boolean{
 const change=selected&&selected.selectionId===record.selectionId&&selected.pin.serverId===record.pin.serverId?compareSessionAuthority(record.session,selected.session):'replaced';
 if(change==='same')return false;
 if(change!=='rotated')throw selectionChanged();
 const next=parseRememberedServer(selected);if(!next)throw selectionChanged();
 record.session=next.session;record.pendingRefresh=next.pendingRefresh;
 return true;
}
function attachPersistence(connection:RouteConnection,env:ConnectionEnvironment,record:RememberedServer,hosted?:RememberedServer['hosted']){
 connection.setPersistence(memory=>env.storage.change(current=>{
  if(!sameSelection(current,record))return current;
  return {...current!,routes:memoryRecord(memory),...(hosted?{hosted}:{})};
 }));
}
async function currentDocument(source:HostedConnectionSource,env:ConnectionEnvironment,pin:ServerPin,key:RouteKey,signal:AbortSignal):Promise<{routes:VerifiedRoutes;key:RouteKey}>{
 // Asking for fresh routes is the app's own idea, never a tap: it waits for the shared circuit,
 // and connections to the same server share one request.
 const signed=await hostedGate(source.origin).run('automatic',()=>source.request<HostedRouteResponse<"server_routes_get">>(hostedEncodedRoutePath("server_routes_get", {"id": encodeURIComponent(pin.serverId)}),signal),'routes:'+pin.serverId);
 try{return {routes:await verifyRoutes(signed,key,{accountId:source.accountId,serverId:pin.serverId,pin},env.crypto),key};}catch(e){if(!(e instanceof RouteError)||e.code!=='invalid_signature')throw e;const freshKey=await routeKey(source,env,signal);return {routes:await verifyRoutes(signed,freshKey,{accountId:source.accountId,serverId:pin.serverId,pin},env.crypto),key:freshKey};}
}
export async function connectHostedServer(server:HostedServer,source:HostedConnectionSource,env:ConnectionEnvironment,signal:AbortSignal):Promise<{api:HttpLocalApi;connection:RouteConnection;hosted:NonNullable<RememberedServer['hosted']>}> {
 const key=await routeKey(source,env,signal),signed=server.routes??await source.request<HostedRouteResponse<"server_routes_get">>(hostedEncodedRoutePath("server_routes_get", {"id": encodeURIComponent(server.id)}),signal);
 const verified=await verifyRoutes(signed,key,{accountId:source.accountId,serverId:server.id},env.crypto);
 if(verified.document.publicKey!==server.publicKey||verified.document.policyRevision<server.policyRevision)throw new RouteError('identity_mismatch','The server directory and signed identity disagree.');
 const origin=verified.document.candidates.find(c=>c.baseUrl===server.baseUrl)?.baseUrl??verified.document.candidates[0]?.baseUrl;
 if(!origin)throw new RouteError('server_unavailable','This server has not published a usable address. Its owner can repair remote access from the local network.');
 const hosted={origin:hostedOrigin(source.origin),accountId:source.accountId,key};
 const connection=new RouteConnection({pin:verified.document,logicalOrigin:origin,memory:{current:verified,paired:[]},fetcher:env.fetcher,crypto:env.crypto,discover:env.discover,onProbeFailure:env.onProbeFailure,policy:env.policy,readConnection:env.readConnection,fresh:async signal=>{const next=await currentDocument(source,env,verified.document,hosted.key,signal);hosted.key=next.key;return next.routes;}});
 try{await connection.resolve(signal);const api=new HttpLocalApi(origin,'',env.fetcher);api.useRoutes(connection);return {api,connection,hosted};}catch(e){connection.dispose();throw e;}
}
/** Anonymous proof precedes credential entry. Native decides certificate trust first;
 * browsers use their system trust store. No explicit fingerprint confirmation is shown.
 * First-contact callers must also apply assertFirstContactIdentity to saved route owners. */
export async function inspectDirectServer(origin:string,env:ConnectionEnvironment,signal:AbortSignal):Promise<ServerPin>{return probeRoute(routeOrigin(origin),undefined,{fetcher:env.fetcher,crypto:env.crypto,signal});}
/** Refreshes a Portico Account server's advertised addresses from Portico Services (`GET /v1/servers`),
 * checking the signed server list against the built-in Portico root key and matching server key. */
export async function freshPorticoAddresses(source:HostedConnectionSource,env:ConnectionEnvironment,pin:ServerPin,signal:AbortSignal):Promise<readonly string[]>{
 return hostedGate(source.origin).run('automatic',async()=>{
  if(source.serverAddresses)return source.serverAddresses(pin.serverId,pin,signal);
  const answer=await source.request<{list:Envelope;listToken?:string}>(servicesRoute('servers').path,signal);
  const list=await openServerList(answer.list,source.accountId,0,env.crypto??webRouteCrypto);
  const found=listedServers(list).find(server=>server.id===pin.serverId&&server.publicKey===pin.publicKey);
  return found?listedServerAddresses(found):[];
 },'server-list:'+source.accountId);
}
export function prepareHostedSource(source:HostedConnectionSource,prepare:()=>Promise<void>):HostedConnectionSource{
 return {
  ...source,
  request:async<T>(path:string,signal:AbortSignal)=>{
   if(signal.aborted)throw new RouteError('cancelled','account_route_cancelled');
   await prepare();
   return source.request<T>(path,signal);
  },
 };
}
export type ConnectPairedOptions=Readonly<{paired?:readonly string[];source?:'typed'|'listed';fresh?:(signal:AbortSignal)=>Promise<FreshRoutes>}>;
/** Bounded parallel probing with a short LAN head-start so unreachable home addresses do not
 * stall sign-in on cellular networks for 9-12 seconds, while fatal identity mismatches abort at once. */
export async function raceServerInspect<T>(
 candidates:readonly string[],
 probe:(address:string,signal:AbortSignal)=>Promise<T>,
 options:Readonly<{signal?:AbortSignal;isFatal?:(error:unknown)=>boolean;headStartMs?:number;staggerMs?:number;maxActive?:number;policy?:ConnectionPolicy;source?:CandidateSource}>={},
):Promise<{address:string;value:T}>{
 const policy=options.policy??(options.source!==undefined?DEFAULT_CONNECTION_POLICY:undefined);
 const source=options.source??'listed';
 const unique=[...new Set(candidates.filter((value):value is string=>typeof value==='string'&&value.length>0&&(!policy||candidateAllowed(value,source,policy))))];
 if(!unique.length)throw new RouteError('route_unavailable','This server has no reachable address yet.');
 if(options.signal?.aborted)throw new RouteError('cancelled','Connection request cancelled.');
 const headStartMs=options.headStartMs??120,staggerMs=options.staggerMs??150,maxActive=options.maxActive??4,maxActiveLocal=2;
 const ordered=[...unique.filter(address=>address.startsWith('https:')),...unique.filter(address=>!address.startsWith('https:'))];
 const remaining=ordered.map(address=>{let local=false;try{local=isLocalHost(new URL(address).hostname);}catch{}return {address,local};});
 const hasLocal=remaining.some(c=>c.local);
 const controllers=new Set<AbortController>();
 return new Promise<{address:string;value:T}>((resolve,reject)=>{
  const startedAt=Date.now();
  let active=0,activeLocal=0,lastStart=0,finished=false,startedNonLocal=false,lastError:unknown;
  let timer:ReturnType<typeof setTimeout>|undefined;
  const cleanup=()=>{if(timer)clearTimeout(timer);timer=undefined;options.signal?.removeEventListener('abort',onAbort);for(const c of controllers)c.abort();controllers.clear();};
  const succeed=(address:string,value:T)=>{if(finished)return;finished=true;cleanup();resolve({address,value});};
  const fail=(error:unknown)=>{if(finished)return;finished=true;cleanup();reject(error);};
  const onAbort=()=>fail(new RouteError('cancelled','Connection request cancelled.'));
  options.signal?.addEventListener('abort',onAbort,{once:true});
  const schedule=(delay:number)=>{if(timer||finished)return;timer=setTimeout(()=>{timer=undefined;pump();},Math.max(1,delay));};
  const pump=()=>{
   if(finished||options.signal?.aborted)return;
   while(active<maxActive&&remaining.length>0){
    const now=Date.now();
    if(active>0&&now-lastStart<staggerMs){schedule(staggerMs-(now-lastStart));break;}
    let index=-1;
    if(!startedNonLocal&&activeLocal>0&&now-startedAt>=headStartMs){
     index=remaining.findIndex(c=>!c.local);
    }
    if(index<0){
     index=remaining.findIndex(c=>c.local?activeLocal<maxActiveLocal:(!hasLocal||activeLocal===0||now-startedAt>=headStartMs));
    }
    if(index<0){
     if(remaining.some(c=>!c.local)&&now-startedAt<headStartMs)schedule(headStartMs-(now-startedAt));
     break;
    }
    const entry=remaining.splice(index,1)[0]!,controller=new AbortController();
    controllers.add(controller);active++;if(entry.local)activeLocal++;else startedNonLocal=true;lastStart=now;
    void probe(entry.address,controller.signal).then(value=>{
     if(finished||controller.signal.aborted)return;
     succeed(entry.address,value);
    }).catch(error=>{
     if(finished||controller.signal.aborted)return;
     if(options.signal?.aborted||options.isFatal?.(error)){fail(error);return;}
     lastError=error;lastStart=0;
    }).finally(()=>{
     controllers.delete(controller);active--;if(entry.local)activeLocal--;
     if(!finished)pump();
    });
   }
   if(!finished&&remaining.length===0&&active===0)fail(lastError??new RouteError('route_unavailable','The server did not answer.'));
  };
  pump();
 });
}
export async function connectPairedServer(origin:string,pin:ServerPin,env:ConnectionEnvironment,signal:AbortSignal,options?:ConnectPairedOptions):Promise<{api:HttpLocalApi;connection:RouteConnection}>{
 const checked=await serverPin(pin.serverId,pin.publicKey,pin.fingerprint,env.crypto);
 const canonical=routeOrigin(origin);
 const paired:string[]=[canonical];
 for(const raw of options?.paired??[]){if(paired.length>=8)break;try{const next=routeOrigin(raw);if(!paired.includes(next))paired.push(next);}catch{}}
 const pairedSource=options?.source??(options?.paired!==undefined||options?.fresh!==undefined?'listed':'typed');
 const connection=new RouteConnection({pin:checked,logicalOrigin:canonical,memory:{paired,pairedSource},fetcher:env.fetcher,crypto:env.crypto,discover:env.discover,onProbeFailure:env.onProbeFailure,policy:env.policy,readConnection:env.readConnection,fresh:options?.fresh});
 try{await connection.resolve(signal);const api=new HttpLocalApi(connection.logicalOrigin,'',env.fetcher);api.useRoutes(connection);return{api,connection};}catch(e){connection.dispose();throw e;}
}
/** A Waiting member may prove this server before it has a Hosted directory row.
 * Pairing proves the exact server; the authenticated account source supplies only
 * its route-key binding. This reads no member routes and saves no credential. */
export async function connectPairedPorticoServer(origin:string,pin:ServerPin,source:HostedConnectionSource,env:ConnectionEnvironment,signal:AbortSignal):Promise<{api:HttpLocalApi;connection:RouteConnection;hosted:NonNullable<RememberedServer['hosted']>}>{
 const accountOrigin=hostedOrigin(source.origin);
 if(!/^[A-Za-z0-9_-]{1,128}$/.test(source.accountId))throw new RouteError('identity_mismatch','Choose the Portico Account before signing in to this server.');
 throwIfAborted(signal);
 const paired=await connectPairedServer(origin,pin,env,signal);
 try{
  const system=parseServerSignIn(await readServerSystem(paired.api,signal));
  if(system.id!==pin.serverId||system.signIn!=='portico')throw new RouteError('identity_mismatch','This server does not use Portico Accounts.');
  const key=await routeKey(source,env,signal);throwIfAborted(signal);
  return {...paired,hosted:{origin:accountOrigin,accountId:source.accountId,key}};
 }catch(error){paired.connection.dispose();throw error;}
}
export async function rememberNativeSession(api:HttpLocalApi,session:LocalSession,env:ConnectionEnvironment,hosted?:RememberedServer['hosted'],isCurrent:()=>boolean=()=>true):Promise<void>{
 const parsed=parseLocalSession(session),connection=api.getRouteConnection();if(!connection||connection.getSnapshot().phase!=='ready'||connection.pin.serverId!==parsed.viewer.serverId)throw new RouteError('identity_mismatch','Verify this server before saving its sign-in.');
 // The server's key is the one this connection proved before any credential was sent; the sign-in answer carries none.
 // A Portico Account member (Spec — Hosted at Scale) holds a server-local session whose account is the
 // server's own; the Portico Account only discovers routes for it. A legacy hosted viewer must match.
 if(hosted&&parsed.viewer.authority==='hosted'&&parsed.viewer.accountId!==hosted.accountId)throw new RouteError('identity_mismatch','The native session belongs to another account.');
 const record:RememberedServer={version:'1',selectionId:routeBase64((env.crypto??webRouteCrypto).random(24)),logicalOrigin:connection.logicalOrigin,session:parsed,pin:{serverId:connection.pin.serverId,publicKey:connection.pin.publicKey,fingerprint:connection.pin.fingerprint},routes:memoryRecord(connection.getMemory()),...(hosted?{hosted}: {})};
 let previous:RememberedServer|undefined;
 const beforeCommit=()=>{if(!isCurrent())throw new RouteError('cancelled','The selected account or server changed.');};
 // Choosing a profile answers with the same sign-in and no refresh token: the one already saved
 // is still the right one, and so is a renewal of it that has been sent and not yet answered.
 const kept=(current:RememberedServer|undefined)=>!parsed.refreshToken&&current?.session.refreshToken&&current.session.sessionFamilyId===parsed.sessionFamilyId&&current.pin.serverId===record.pin.serverId
  ?{...record,session:{...parsed,refreshToken:current.session.refreshToken},...(current.pendingRefresh?{pendingRefresh:current.pendingRefresh}:{})}:record;
 await env.storage.change(current=>{beforeCommit();previous=current;return kept(current);},beforeCommit);
 if(!isCurrent()){await env.storage.change(current=>sameSelection(current,record)?previous:current);throw new RouteError('cancelled','The selected account or server changed.');}
 // The storage acknowledgement itself may be delayed behind a newer selection.
 const saved=await env.storage.read();
 if(!isCurrent()||!sameSelection(saved,record)){if(!isCurrent())await env.storage.change(current=>sameSelection(current,record)?previous:current);throw new RouteError('cancelled','The selected account or server changed.');}
 attachPersistence(connection,env,record,hosted);bindSessionRoute(parsed.accessToken,connection);api.setAccessToken(parsed.accessToken);
}
/** Publish a PIN-token replay for the same selection. Preserve its routes and any
 * pending renewal, and leave a newer selection or rotation alone. */
export async function saveResumedProfile(api:HttpLocalApi,previous:LocalSession,session:LocalSession,storage:ServerConnectionStorage,signal:AbortSignal):Promise<void>{
 const check=()=>checkRestoreCancellation(signal);
 await storage.change(current=>{
  check();
  if(!current||compareSessionAuthority(previous,current.session)!=='same')throw selectionChanged();
  return {...current,session};
 },check);
 check();
 const route=api.getRouteConnection();
 if(route)bindSessionRoute(session.accessToken,route);
 api.setAccessToken(session.accessToken);
}
/** Restore outcome: the server knows this sign-in but refuses it access (403, or 401 right after a
 * renewal). Not offline and not a reset: say so once, keep the credential, don't retry. */
export const ACCESS_REFUSED='access_refused';
/** `account: true` also reads the account's profiles beside the `GET /v1/me` that proves the sign-in, for a
 * caller that would otherwise ask for both again straight away. */
export type RestoreOptions=Readonly<{account?:boolean}>;
/** `account` is present only when it was asked for and both halves were answered to the sign-in returned here.
 * Without it the caller reads the account itself, and meets that read's own failure. */
export type RestoredSession={api:HttpLocalApi;session:LocalSession;account?:DirectAccountAnswer};
export async function restoreNativeSession(env:ConnectionEnvironment,source?:(record:RememberedServer)=>HostedConnectionSource|undefined,expected?:LocalSession,signal?:AbortSignal,options?:RestoreOptions):Promise<RestoredSession|undefined>{
 return restoreStoredSession(env,source,expected,signal,options);
}
function checkRestoreCancellation(signal:AbortSignal|undefined){if(signal?.aborted)throw new RouteError('cancelled','The session restore was cancelled.');}
async function restoreStoredSession(env:ConnectionEnvironment,source:((record:RememberedServer)=>HostedConnectionSource|undefined)|undefined,expected:LocalSession|undefined,signal?:AbortSignal,options?:RestoreOptions):Promise<RestoredSession|undefined>{
 const check=()=>checkRestoreCancellation(signal);check();
 try{
 const stored=await env.storage.read();check();
 const record=parseRememberedServer(stored);if(!record)return;
 // The protected store may hold a newer rotation of the same family than the caller's copy.
 if(expected&&(record.session.sessionFamilyId!==expected.sessionFamilyId||BigInt(record.session.tokenGeneration)<BigInt(expected.tokenGeneration)||(record.session.tokenGeneration===expected.tokenGeneration&&record.session.accessToken!==expected.accessToken)||record.session.viewer.serverId!==expected.viewer.serverId||record.session.viewer.accountId!==expected.viewer.accountId||record.session.viewer.profileId!==expected.viewer.profileId))return;
 const pin=await serverPin(record.pin.serverId,record.pin.publicKey,record.pin.fingerprint,env.crypto??webRouteCrypto);check();
 const memory:RouteMemory={paired:record.routes.paired,pairedSource:record.hosted?'listed':'typed',lastGood:record.routes.lastGood,...(record.routes.policy?{policy:record.routes.policy}:{})};let current:VerifiedRoutes|undefined,previous:VerifiedRoutes|undefined;
 const routeKeyOf=record.hosted?.key;if(record.hosted&&routeKeyOf){for(const field of ['current','previous'] as const){const signed=record.routes[field];if(signed){const verified=await verifyRoutes(signed,routeKeyOf,{accountId:record.hosted.accountId,serverId:pin.serverId,pin},env.crypto);check();if(field==='current')current=verified;else previous=verified;}}}
 const freshSource=source?.(record),hosted=record.hosted;
 const fresh=freshSource&&hosted?(hosted.key?async(signal:AbortSignal)=>{const next=await currentDocument(freshSource,env,pin,hosted.key!,signal);hosted.key=next.key;return next.routes;}:async(signal:AbortSignal)=>freshPorticoAddresses(freshSource,env,pin,signal)):undefined;
 const connection=new RouteConnection({pin,logicalOrigin:record.logicalOrigin,memory:{...memory,current,previous},fetcher:env.fetcher,crypto:env.crypto,discover:env.discover,onProbeFailure:env.onProbeFailure,policy:env.policy,readConnection:env.readConnection,fresh});
 try{
  await connection.resolve(signal);check();
  const selected=await env.storage.read();check();
  followSelection(selected,record);
  const api=new HttpLocalApi(record.logicalOrigin,'',env.fetcher);api.useRoutes(connection);api.setAccessToken(record.session.accessToken);let renewedNow=false;
  // A sign-in saved more than a few minutes ago has an expired access token: renew it first.
  if(record.session.refreshToken&&(record.pendingRefresh||Date.parse(record.session.expiresAt)-api.serverNow()<REFRESH_MIN_VALID_MS)){
   bindSessionRoute(record.session.accessToken,connection);
   const renewed=await refreshStoredSession({env,api,family:{sessionFamilyId:record.session.sessionFamilyId,serverId:record.pin.serverId},signal});check();
   record.session=renewed;record.pendingRefresh=undefined;api.setAccessToken(renewed.accessToken);renewedNow=true;
  }
  // Fresh private-key possession is not membership. The server must accept the
  // same native family under its current local or signed cached policy.
  // An access token the server no longer accepts (expired early, or the server restarted) is not
  // a lost sign-in: renew it with the refresh token once, then ask again.
  // Only a 401 is a credential problem. A 403, or a 401 for a token that was just renewed, means
  // the server knows this sign-in and refuses it access: `access_refused`, reported once and never
  // retried (each retry would rotate a refresh token for nothing). The credential stays.
  const refusedAccess=()=>new RouteError(ACCESS_REFUSED,'This profile no longer has access to this server.');
  const statusOf=(e:unknown)=>(e as {status?:unknown}|null)?.status;
  let account:DirectAccountAnswer|undefined;
  const validateLiveScope=async()=>{
   const viewer=record.session.viewer;
   // Only `GET /v1/me` decides whether this sign-in stands. The profiles travel beside it and are dropped
   // when they fail, so their failure can neither renew a good sign-in nor be read as lost access.
   const profiles=options?.account?callServer(api,'GET /v1/profiles',{signal}).catch(()=>undefined):undefined;
   // A sign-in that has not chosen a profile is the account's, and the server says so too.
   const answer=await callServer(api,'GET /v1/me',{signal});check();
   const me=viewerIdentity(answer,viewer);
   for(const field of ['accountId','profileId'] as const)if(me.viewer[field]!==viewer[field])throw new RouteError('identity_mismatch','The saved viewer no longer matches this server session.');
   if(me.viewer.role!==viewer.role){
    // Restoration adopts current permissions.
    if(!['owner','admin','member'].includes(me.viewer.role))throw new RouteError('identity_mismatch','The saved viewer no longer matches this server session.');
    const next=parseLocalSession({...record.session,viewer:me.viewer},{accountId:viewer.accountId,profileId:viewer.profileId,serverId:viewer.serverId},{stored:true});
    check();await env.storage.change(current=>{check();return sameSelection(current,record)&&current!.session.accessToken===record.session.accessToken?{...current!,session:{...current!.session,viewer:next.viewer}}:current;},check);check();
    record.session=next;
   }
   const rows=await profiles;check();
   account=rows===undefined?undefined:{me:answer,profiles:rows};
  };
  try{await validateLiveScope();check();}
  catch(e){
   check();const status=statusOf(e);
   if(status===403||(status===401&&renewedNow))throw refusedAccess();
   if(!record.session.refreshToken||status!==401)throw e;
   bindSessionRoute(record.session.accessToken,connection);
   const renewed=await refreshStoredSession({env,api,family:{sessionFamilyId:record.session.sessionFamilyId,serverId:record.pin.serverId},rejected:record.session.accessToken,signal});check();
   record.session=renewed;record.pendingRefresh=undefined;api.setAccessToken(renewed.accessToken);
   try{await validateLiveScope();check();}
   catch(again){check();const s=statusOf(again);if(s===401||s===403)throw refusedAccess();throw again;}
  }
  const selectedAfter=await env.storage.read();check();
  if(followSelection(selectedAfter,record))api.setAccessToken(record.session.accessToken);
  attachPersistence(connection,env,record,hosted);bindSessionRoute(record.session.accessToken,connection);return {api,session:record.session,...(account?{account}:{})};
 }catch(e){connection.dispose();throw e;}
 }catch(e){check();throw e;}
}
export async function forgetNativeSession(env:ConnectionEnvironment,session:LocalSession):Promise<void>{
 // The family is the sign-in: a rotated access token in the store is still this sign-in.
 let stored:string|undefined;
 await env.storage.change(current=>{if(current?.session.sessionFamilyId===session.sessionFamilyId&&current.session.viewer.serverId===session.viewer.serverId){stored=current.session.accessToken;return undefined;}return current;});
 forgetSessionRoute(session.accessToken);if(stored)forgetSessionRoute(stored);
}
/** Existing authorization renewal owns token rotation. This only updates the
 * atomic saved native envelope without replacing route or playback authority. */
export async function rememberRotatedSession(env:ConnectionEnvironment,session:LocalSession):Promise<void>{
 const parsed=parseLocalSession(session);let saved:RememberedServer|undefined,connection:RouteConnection|undefined;
 await env.storage.change(current=>{
  if(!current||current.session.sessionFamilyId!==parsed.sessionFamilyId||current.session.viewer.serverId!==parsed.viewer.serverId)return current;
  // A renewal keeps the account. Its profile is the server's to say (see refreshStoredSession).
  if(current.session.viewer.accountId!==parsed.viewer.accountId)throw new RouteError('identity_mismatch','Renewal changed the selected viewer.');
  const generation=BigInt(parsed.tokenGeneration),old=BigInt(current.session.tokenGeneration);
  if(generation<old)return current;
  if(generation===old&&parsed.accessToken!==current.session.accessToken)throw new RouteError('identity_mismatch','Conflicting credentials for the same generation.');
  connection=current.session.accessToken?sessionRouteForRotation(current.session.accessToken):undefined;
  saved={...current,session:parsed};return saved;
 });
 if(saved&&connection){const current=await env.storage.read();if(sameSelection(current,saved)&&current!.session.accessToken===parsed.accessToken)bindSessionRoute(parsed.accessToken,connection);}
}

const pendingConnections=new Map<string,{api:HttpLocalApi;hosted?:RememberedServer['hosted']}>();
export function prepareRoutedSession(api:HttpLocalApi,session:LocalSession,hosted?:RememberedServer['hosted']) {
 const connection=api.getRouteConnection();if(!connection||connection.pin.serverId!==session.viewer.serverId)throw new RouteError('identity_mismatch','This session does not match the verified server.');
 api.setAccessToken(session.accessToken);bindSessionRoute(session.accessToken,connection);pendingConnections.set(session.accessToken,{api,hosted});
 while(pendingConnections.size>8){const key=pendingConnections.keys().next().value!;pendingConnections.get(key)?.api.getRouteConnection()?.dispose();pendingConnections.delete(key);forgetSessionRoute(key);}
}
export async function commitRoutedSession(session:LocalSession,env:ConnectionEnvironment,isCurrent:()=>boolean=()=>true):Promise<HttpLocalApi>{
 const prepared=pendingConnections.get(session.accessToken);if(!prepared)throw new RouteError('missing_identity','The verified connection is no longer available. Select the server again.');
 try{await rememberNativeSession(prepared.api,session,env,prepared.hosted,isCurrent);pendingConnections.delete(session.accessToken);return prepared.api;}
 catch(error){if(!isCurrent()){pendingConnections.delete(session.accessToken);forgetSessionRoute(session.accessToken);}throw error;}
}

/** Trusted profile exchange is an explicit selection. Prove the cached server
 * before sending the offline proof; an old UI URL is not an identity check. */
export async function connectTrustedProfileServer(env:ConnectionEnvironment,scope:{accountId:string;serverId:string},signal:AbortSignal):Promise<HttpLocalApi>{
 const record=parseRememberedServer(await env.storage.read());
 if(!record||record.session.viewer.authority!=='hosted'||record.session.viewer.accountId!==scope.accountId||record.pin.serverId!==scope.serverId)throw new RouteError('identity_mismatch','Open the saved connection for this account and server first.');
 const pin=await serverPin(record.pin.serverId,record.pin.publicKey,record.pin.fingerprint,env.crypto);
 const memory:RouteMemory={paired:record.routes.paired,pairedSource:record.hosted?'listed':'typed',lastGood:record.routes.lastGood,...(record.routes.policy?{policy:record.routes.policy}:{})};
 let current:VerifiedRoutes|undefined,previous:VerifiedRoutes|undefined;
 const savedKey=record.hosted?.key;if(savedKey)for(const field of ['current','previous']as const){const signed=record.routes[field];if(signed){const v=await verifyRoutes(signed,savedKey,{accountId:scope.accountId,serverId:scope.serverId,pin},env.crypto);if(field==='current')current=v;else previous=v;}}
 const connection=new RouteConnection({pin,logicalOrigin:record.logicalOrigin,memory:{...memory,current,previous},fetcher:env.fetcher,crypto:env.crypto,discover:env.discover,onProbeFailure:env.onProbeFailure,policy:env.policy,readConnection:env.readConnection});
 try{await connection.resolve(signal);const selected=await env.storage.read();if(!sameSelection(selected,record)||signal.aborted)throw new RouteError('cancelled','The saved server selection changed.');const api=new HttpLocalApi(record.logicalOrigin,'',env.fetcher);api.useRoutes(connection);return api;}catch(e){connection.dispose();throw e;}
}

/** Renew when less than this much access time remains. */
export const REFRESH_MIN_VALID_MS = 60_000;
/**
 * The 403 a renewal answers outside the hours the owner allows this account. The server ends
 * nothing: the same credential renews again once the hours return, so the sign-in is kept.
 * (Viewing hours are not on the new server yet; the answer is understood for when they are.)
 */
export const REFRESH_OUTSIDE_HOURS = 'outside_allowed_hours';

/**
 * A refresh that could not complete. `signOut` means the sign-in is over on this device. Either
 * the server refused the credential (reused, revoked, expired, device no longer approved) and the
 * stored record has been removed, or the stored record is replaced, gone or damaged
 * (`saved_sign_in_damaged`, status 0: the server was not asked, and the record is left for a new
 * sign-in to replace). Otherwise the credential is kept and the refresh can be retried (same
 * request id).
 */
export class SessionRefreshError extends ApiError {
 readonly signOut:boolean;
 constructor(code:string,message:string,signOut:boolean,status=signOut?401:0){super(status,code,message,!signOut);this.signOut=signOut;}
}

export type RefreshStoredOptions=Readonly<{
 env:ConnectionEnvironment;
 /** The selected server's transport (routed); only its `request` is used. */
 api:Pick<HttpLocalApi,'request'>&Partial<Pick<HttpLocalApi,'serverNow'>>;
 family:Readonly<{sessionFamilyId:string;serverId:string}>;
 /** The access token a server just refused: refresh even if the stored one still looks fresh. */
 rejected?:string;
 /** The server's clock (`server-clock.ts`), never this device's: every instant here is the server's. */
 now?:()=>number;
 minValidMs?:number;
 timeoutMs?:number;
 signal?:AbortSignal;
}>;

/**
 * One refresh against the protected connection store (`POST /v1/auth/refresh`):
 * under the credential lock, re-read the store (another tab or a restore may already have
 * rotated), persist the request id before sending, send, then store the next access and refresh
 * credential in one atomic change. A crash after sending replays the same request id and the
 * server returns its stored answer until the successor is used or the family horizon ends.
 * An expired replay is persisted and renewed once more within this same lock. Refusals end the sign-in.
 */
export function refreshStoredSession(o:RefreshStoredOptions):Promise<LocalSession>{
 const check=()=>checkRestoreCancellation(o.signal);
 // No client-clock requirements: expiries and the horizon are judged on the server's clock.
 const now=o.now??(o.api.serverNow?()=>o.api.serverNow!():()=>serverNow()),minValid=o.minValidMs??REFRESH_MIN_VALID_MS;
 const same=(r:RememberedServer|undefined)=>!!r&&r.session.sessionFamilyId===o.family.sessionFamilyId&&r.pin.serverId===o.family.serverId;
 return credentialLock()('portico.session-refresh:'+o.family.serverId,async()=>{
  // A receipt plus one successor rotation, never an unbounded chain or a nested credential lock.
  for(let attempt=0;attempt<2;attempt++){
  check();
  let record:RememberedServer|undefined,stored:unknown;
  // Three different things can be wrong with the saved sign-in, and only the store can tell the
  // first two apart. It cannot be read right now (locked, busy, timed out): nothing is known about
  // the family, so nothing ends and the renewal is tried again. It is there but damaged for good:
  // waiting will not mend it, so the sign-in ends on this device, by this device's account and not
  // the server's, and the record stays where it is for a new sign-in to replace.
  const damaged=()=>new SessionRefreshError('saved_sign_in_damaged','The sign-in saved on this device can’t be read. Sign in again.',true,0);
  try{stored=await o.env.storage.read();check();}
  catch(e){check();throw savedConnectionDamaged(e)?damaged():new SessionRefreshError('store_unavailable','This device couldn’t read its saved sign-in right now.',false);}
  try{record=parseRememberedServer(stored);}catch{throw damaged();}
  // Or it reads, and is no longer this sign-in.
  if(!record||!same(record))throw new SessionRefreshError('session_replaced','This sign-in was replaced or ended on this device.',true);
  const session=record.session;
  const fresh=Date.parse(session.expiresAt)-now()>minValid;
  if(fresh&&!record.pendingRefresh&&(o.rejected===undefined||session.accessToken!==o.rejected))return session;
  const identity=installationIdentity();
  if(!session.refreshToken||!identity)throw new SessionRefreshError('refresh_unavailable','This sign-in can’t be renewed. Sign in again when it expires.',false);
  let requestId=record.pendingRefresh;
  if(!requestId){
   const id=routeBase64((o.env.crypto??webRouteCrypto).random(24));requestId=id;
   // The first context to save a request id owns this renewal. The lock above does not reach
   // other tabs where the browser has no Web Locks (a page on plain HTTP), so two tabs can get
   // here together: the store's own atomic change lets exactly one id in, and the other tab
   // reads it back and sends the very same request, which the server answers once for both.
   // Sending two different ids for one refresh credential would look like theft and end the sign-in.
   await o.env.storage.change(current=>{check();return sameSelection(current,record!)&&current!.session.refreshToken===session.refreshToken&&!current!.pendingRefresh?{...current!,pendingRefresh:id}:current;},check);check();
   let after:RememberedServer|undefined;
   try{const stored=await o.env.storage.read();check();after=parseRememberedServer(stored);}
   catch{check();throw new SessionRefreshError('refresh_unavailable_now','This device couldn’t verify its saved renewal right now.',false);}
   if(!after||!same(after)||after.selectionId!==record.selectionId)throw new SessionRefreshError('session_replaced','This sign-in was replaced or ended on this device.',true);
   if(after.session.refreshToken!==session.refreshToken){
    // Another context finished the renewal in the meantime: use what it stored, send nothing.
    if(Date.parse(after.session.expiresAt)-now()>minValid&&!after.pendingRefresh)return after.session;
    throw new SessionRefreshError('refresh_unavailable_now','The server couldn’t renew your sign-in right now.',false);
   }
   if(!after.pendingRefresh)throw new SessionRefreshError('refresh_unavailable_now','This device couldn’t verify its saved renewal right now.',false);
   requestId=after.pendingRefresh;
  }
  // React Native lacks AbortSignal.any/timeout: a plain controller bounds the request.
  const bound=new AbortController(),abort=()=>bound.abort(),timer=setTimeout(abort,o.timeoutMs??15_000);
  o.signal?.addEventListener('abort',abort,{once:true});if(o.signal?.aborted)abort();
  let raw:unknown;
  try{raw=await callServer(o.api,'POST /v1/auth/refresh',{body:{refreshToken:session.refreshToken,installationId:identity.installationId,requestId},signal:bound.signal});check();}
  catch(e){
   check();const status=(e as {status?:unknown}|null)?.status;
   // Only a 401 ends the sign-in (revoked, unknown family, or a reused refresh token). No 403 does:
   // the server's own (outside the account's allowed hours), a gateway's page and a rejected origin
   // all leave the family as it was, so the credential is kept. A malformed request (400) is this
   // client's problem and keeps it too.
   if(status===403&&(e as {code?:unknown}|null)?.code===REFRESH_OUTSIDE_HOURS)throw new SessionRefreshError(REFRESH_OUTSIDE_HOURS,'This account can’t be used at this time of day.',false,403);
   if(status===401){
    await o.env.storage.change(current=>{check();return same(current)&&current!.session.refreshToken===session.refreshToken?undefined:current;},check).catch(()=>{check();});check();
    forgetSessionRoute(session.accessToken);
    throw new SessionRefreshError('refresh_refused','Your sign-in has ended. Sign in again.',true);
   }
   if(status===404||status===405)throw new SessionRefreshError('refresh_unsupported','This server doesn’t renew sign-ins.',false,status as number);
   // Transport failures keep their own shape so restore policies still see "offline, retry".
   if(typeof status!=='number')throw e;
   // The server's own wait (a 429 or 503 with Retry-After) travels with the failure, so the next try respects it.
   const busy=new SessionRefreshError('refresh_unavailable_now','The server couldn’t renew your sign-in right now.',false,status);
   const wait=(e as {retryAfterSeconds?:unknown}|null)?.retryAfterSeconds;if(typeof wait==='number'&&wait>0)busy.retryAfterSeconds=wait;
   throw busy;
  }finally{clearTimeout(timer);o.signal?.removeEventListener('abort',abort);}
  let next:LocalSession;
  // The renewed sign-in is for the same account on the same server. Which profile it is on is the
  // server's to say: usually the same one; none when that profile's PIN changed on another device
  // (the app then asks Who's watching); or another one when a profile switch reached the server and
  // its answer never reached this device (the app was killed, or the connection dropped), since the
  // server checked any PIN when it switched. That profile is adopted and stored; keeping the old one
  // would refuse every renewal from then on and leave the app unable to start.
  try{next=parseLocalSession(raw,{accountId:session.viewer.accountId,serverId:session.viewer.serverId},{refreshReceipt:true});}
  catch{throw new SessionRefreshError('refresh_invalid','The renewed sign-in didn’t match this one.',false);}
  if(next.sessionFamilyId!==session.sessionFamilyId||BigInt(next.tokenGeneration)<=BigInt(session.tokenGeneration)||Date.parse(next.authorizationHorizon)<=now()||
   !next.refreshToken||next.refreshToken===session.refreshToken||
   // An expired receipt is adopted and renewed here with no caller in between, so its bindings
   // (this one keeps its profile too) are checked here. A live successor is returned, and the caller's own binding gate decides.
   (Date.parse(next.expiresAt)<=now()&&((next.viewer.profileId!==''&&next.viewer.profileId!==session.viewer.profileId)||(session.deviceId!==undefined&&next.deviceId!==session.deviceId)||
    (next.installationId!==undefined&&next.installationId!==identity.installationId)||(session.installationId!==undefined&&next.installationId!==session.installationId)))||
   (session.viewer.role==='account'&&next.viewer.role!=='account'))
   throw new SessionRefreshError('refresh_invalid','The renewed sign-in didn’t match this one.',false);
  const connection=sessionRoute(session.accessToken);let saved=false;
  try{
   await o.env.storage.change(current=>{check();if(!sameSelection(current,record!)||current!.session.refreshToken!==session.refreshToken||current!.pendingRefresh!==requestId)return current;const {pendingRefresh:_done,...rest}=current!;saved=true;return {...rest,session:next};},check);check();
  }catch{
   check();
   // Never spend an expired successor before its durable adoption: the predecessor receipt
   // must remain replayable after a failed write or process exit.
   if(Date.parse(next.expiresAt)<=now())throw new SessionRefreshError('store_unavailable','This device couldn’t save its renewed sign-in right now.',false);
  }
  if(Date.parse(next.expiresAt)<=now()&&!saved)throw new SessionRefreshError('refresh_unavailable_now','The saved sign-in changed during renewal. Try again.',false);
  if(connection)bindSessionRoute(next.accessToken,connection);
  if(Date.parse(next.expiresAt)>now())return next;
  }
  throw new SessionRefreshError('refresh_unavailable_now','The server couldn’t renew your sign-in right now.',false);
 }).catch(error=>{check();throw error;});
}
