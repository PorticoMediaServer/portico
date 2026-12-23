import {appLog} from '@core/app-log.ts';
import {readDirectAccount} from '../../../packages/client-core/src/query/connection-operations.ts';
import {HttpLocalApi, type LocalSession} from '@core/index.ts';
import {AppSessionStore, type AppServerSession, type PorticoAccountScope} from '@core/app-sessions.ts';
import {ServerSignInProbe} from '@core/sign-in.ts';
import {parseDirectSnapshot, profileRememberMarker, selectDirectProfile} from '@core/profile-management.ts';
import {rememberNativeSession, restoreNativeSession, type ConnectionEnvironment, type RememberedServer} from '@core/server-connections.ts';
import {browserAppSessions, browserConnectionEnvironment, readEntryAppSessions} from './server-connections';
import {porticoAccountHolder} from './portico-account-holder';
import {installationIdentity} from '@core/installation.ts';
import {admitProfile, forgetTabServer} from './tab-session-gate';

export type SignOutDownloadsCleanup = (target: Readonly<{serverId: string; profileId?: string; removeDownloads: boolean}>) => Promise<void> | void;
let signOutDownloadsCleanup: SignOutDownloadsCleanup | undefined;
/** Desktop installs its native download cleanup hook here so server forget and sign-out can purge local files. */
export function registerSignOutDownloadsCleanup(cleanup: SignOutDownloadsCleanup | undefined): () => void {
  signOutDownloadsCleanup = cleanup;
  return () => { if (signOutDownloadsCleanup === cleanup) signOutDownloadsCleanup = undefined; };
}

/** Browser account actions share the canonical protected record. The caller retires its mounted
 * UI/player before switching/signing out. No account-service request is made for Local actions. */
export class BrowserAppSessionActions {
 constructor(readonly store:AppSessionStore, private readonly environment:(serverId:string)=>ConnectionEnvironment,
   private readonly revoke:(entry:AppServerSession)=>Promise<void>) {}
 readonly probe = new ServerSignInProbe();
 async switchServer(serverId:string,isCurrent:()=>boolean=()=>true,expectedRevision?:number){this.probe.cancel();await this.store.select(serverId,isCurrent,expectedRevision);}
 /** Forget follows an identity failure: the address may now be somebody else's.
  * Remove only the captured family's local record/pin/routes. Never reconnect,
  * revoke remotely, or send that family a token while forgetting it. Downloads stay, as they do on
  * signing out: they belong to every profile here, and nothing on the way to Forget mentions them. */
 async forgetServer(session:LocalSession,capture?:Readonly<{isCurrent:()=>boolean;expectedRevision:number}>,options?:Readonly<{removeDownloads?:boolean}>):Promise<boolean>{
  this.probe.cancel();const captured=await this.store.signOutServer(session.viewer.serverId,session.sessionFamilyId,capture?.isCurrent,capture?.expectedRevision);
  for(const entry of captured){
   forgetTabServer(entry.connection.pin.serverId);
   if(options?.removeDownloads)await Promise.resolve(signOutDownloadsCleanup?.({serverId:entry.connection.pin.serverId,removeDownloads:true})).catch(()=>{});
  }
  return captured.length>0;
 }
 async signOutServer(session:LocalSession,options?:Readonly<{removeDownloads?:boolean}>){
  this.probe.cancel();const captured=await this.store.signOutServer(session.viewer.serverId,session.sessionFamilyId);
  if(captured.length)appLog.clear();
  for(const entry of captured){
   forgetTabServer(entry.connection.pin.serverId);
   if(options?.removeDownloads)await Promise.resolve(signOutDownloadsCleanup?.({serverId:entry.connection.pin.serverId,profileId:session.viewer.profileId,removeDownloads:true})).catch(()=>{});
  }
  return Promise.allSettled(captured.map(async entry=>this.revoke(entry)));
 }
 async signOutPorticoAccount(account:PorticoAccountScope,logout:()=>Promise<void>,options?:Readonly<{removeDownloads?:boolean}>){
  this.probe.cancel();const captured=await this.store.signOutPorticoAccount(account);
  appLog.clear();
  for(const entry of captured){
   forgetTabServer(entry.connection.pin.serverId);
   if(options?.removeDownloads)await Promise.resolve(signOutDownloadsCleanup?.({serverId:entry.connection.pin.serverId,removeDownloads:true})).catch(()=>{});
  }
  return Promise.allSettled([Promise.resolve().then(logout),...captured.map(async entry=>this.revoke(entry))]);
 }
 /** The account's sign-in ended elsewhere (`portico-account-end.ts`): its servers are forgotten here
  * now, and signed out at each server in the background. */
 async endPorticoAccount(account:PorticoAccountScope,options?:Readonly<{removeDownloads?:boolean}>){
  this.probe.cancel();const captured=await this.store.signOutPorticoAccount(account);
  if(captured.length)appLog.clear();
  for(const entry of captured){
   forgetTabServer(entry.connection.pin.serverId);
   if(options?.removeDownloads)await Promise.resolve(signOutDownloadsCleanup?.({serverId:entry.connection.pin.serverId,removeDownloads:true})).catch(()=>{});
  }
  void Promise.allSettled(captured.map(async entry=>this.revoke(entry)));
  return captured;
 }
 async switchProfile(api:HttpLocalApi,session:LocalSession,profileId:string,pin:string,signal:AbortSignal,isCurrent:()=>boolean,remember=false){
  const state=await this.store.read(),entry=state.servers.find(value=>value.connection.pin.serverId===session.viewer.serverId);
  if(!entry||entry.connection.session.sessionFamilyId!==session.sessionFamilyId)throw new Error('This server sign-in has ended.');
  const snapshot=parseDirectSnapshot(await readDirectAccount(api, signal),{authority:'local',serverId:session.viewer.serverId,accountId:session.viewer.accountId});
  if(!snapshot.profiles.some(value=>value.id===profileId))throw new Error('This profile is no longer available.');
  const installation=installationIdentity();
  if(!installation)throw new Error('This browser installation is no longer available.');
  const scope={authority:'local' as const,serverId:session.viewer.serverId,accountId:session.viewer.accountId,profileId,installationId:installation.installationId};
  const chosen=await selectDirectProfile(api,scope,profileId,{pin,installationId:scope.installationId,remember:remember&&snapshot.rememberProfiles===true},signal);
  const env={...this.environment(session.viewer.serverId),storage:this.store.connectionStorage(session.viewer.serverId,{signIn:entry.signIn,hostedAccount:entry.connection.hosted,expectedRevision:state.revision})};
  // Choosing a profile keeps the same sign-in: if saving it fails, the sign-in saved before still stands.
  await rememberNativeSession(api,chosen.session,env,entry.connection.hosted,()=>isCurrent()&&!signal.aborted);
  await this.store.setRemembered(scope.serverId,chosen.session.sessionFamilyId,profileRememberMarker(chosen,snapshot,remember),profileId).catch(()=>{});
  if(isCurrent()&&!signal.aborted)admitProfile(scope.serverId,profileId);
  return chosen.session;
 }
 dispose(){this.probe.dispose();}
}
let actions:BrowserAppSessionActions|undefined;
/** Reconnect only with this captured server's pin/routes, even after it was removed from the app.
 * A failed/offline remote revocation is returned to the caller; credentials stay removed locally. */
async function revokeCaptured(entry:AppServerSession){
 let record:RememberedServer|undefined=entry.connection;
 const env={...browserConnectionEnvironment(entry.connection.pin.serverId),storage:{read:async()=>record,change:async(update:(v:RememberedServer|undefined)=>RememberedServer|undefined)=>{record=update(record);}}};
 const restored=await restoreNativeSession(env,undefined,entry.connection.session);
 if(!restored)throw new Error('This server sign-in could not be ended remotely.');
 try{await restored.api.logout();}finally{restored.api.getRouteConnection()?.dispose();}
}
export function browserAppSessionActions(){return actions??=new BrowserAppSessionActions(browserAppSessions(),id=>browserConnectionEnvironment(id),revokeCaptured);}
/** Ends this browser's Portico Account: every server signed in with it here, then the account's
 * own sign-in (`porticoAccountHolder`). */
export async function signOutBrowserPorticoAccount(){
 const pageOrigin=typeof location!=='undefined'?location.origin:undefined;
 const servers=(await readEntryAppSessions()).servers;
 const saved=(pageOrigin?servers.find(value=>value.signIn==='portico'&&value.connection.hosted?.origin===pageOrigin):undefined)?.connection.hosted
  ??servers.find(value=>value.signIn==='portico'&&value.connection.hosted)?.connection.hosted;
 const who=saved||!porticoAccountHolder.signedIn()?undefined:await porticoAccountHolder.who().catch(()=>undefined);
 const account=saved?{origin:saved.origin,accountId:saved.accountId}:who&&pageOrigin?{origin:pageOrigin,accountId:who.id}:undefined;
 const signOutHere=async()=>{if(porticoAccountHolder.signedIn())await porticoAccountHolder.signOut();};
 if(!account){await signOutHere();return [];}
 return browserAppSessionActions().signOutPorticoAccount(account,signOutHere);
}
