import type {DeviceInfo} from '../../contracts/src/next/api.ts';
import {callServer} from './query/server-api.ts';
import {ApiError} from './http.ts';
import {installationIdentity} from './installation.ts';
import {CodedError,unreadableServerResponse} from './server-messages.ts';
import {parseLocalSession,currentUTCTimestamp} from './local-session.ts';
import type {LocalSession} from './index.ts';
import {keepReadable,oneOfOr} from './tolerant.ts';
import {requireTag} from './needs-newer-app.ts';
import {rememberedFor,type RememberMarker} from './remember-marker.ts';
import {serverNow} from './server-clock.ts';

/** Account credentials administer profiles; a selected profile is only a viewer. */
export interface ProfileAPI {request<T>(path:string,method?:string,body?:unknown,signal?:AbortSignal):Promise<T>;
 /** The same server, sending another sign-in's token (`HttpLocalApi.withAccessToken`). */
 withAccessToken?(token:string):ProfileAPI}
export type ProfileAuthority='local'|'hosted';
export const PROFILE_ART=['blue','violet','mint','coral','gold','slate','rose','sky'] as const;
/** The colour the server gives a new profile nobody coloured: the first in palette order not already
 * used on the account, else blue (server-next `db.profiles`). A screen shows it until a colour is chosen. */
export function nextProfileArt(profiles:readonly Readonly<{art:ProfileArt}>[]):ProfileArt{const used=new Set(profiles.map(profile=>profile.art));return PROFILE_ART.find(art=>!used.has(art))??'blue';}
export type ProfileArt=typeof PROFILE_ART[number];
/** `accessMarker` changes whenever what the profile may see changes (its libraries, its limits, its account's role).
 * The server keeps no revision of a profile: the later save wins. */
export type ManagedProfile=Readonly<{id:string;name:string;primary:boolean;position:number;art:ProfileArt;pinRequired:boolean;accessMarker:string;allowedLibraries?:readonly string[]|null}>;
/** `hostedAccountId`: a Portico Account member (Spec — Hosted at Scale). Its password, email and
 * two-step verification are managed at the Portico Account; profiles, PINs, sessions and devices
 * here, exactly as for a direct account. */
export type DirectAccount=Readonly<{id:string;username:string;primaryProfileId:string;role:'owner'|'admin'|'member';disabled:boolean;allowedLibraries:readonly string[];hostedAccountId?:string}>;
/** `custodyPending`: the owner is a Portico Account, but Hosted's custody of the server's claim
 * (retiring it, its certificates) is not with it yet: after a transfer to it, or after a direct
 * owner. Ask the owner to accept it (`acceptPorticoCustody`). */
export type ManagementCapabilities=Readonly<{manageAccount:boolean;managePeople:boolean;manageServer:boolean;manageSignIn:boolean}>;
/** `rememberProfiles`: the PIN screen may offer Remember this profile. `managePinRequired`: this remembered
 * main profile enters its PIN again before it manages the account (profile_pin_manage). */
/** PR-1: the server refused a management request until this remembered main profile enters its PIN again
 * (`profile_pin_manage`). It acted on nothing, so what the screen holds is still current; the app's shell asks for the PIN. */
export const managementPinRefused = (error: unknown): boolean => (error as {code?: unknown} | null)?.code === 'profile_pin_manage';
export type DirectSnapshot=Readonly<{capabilities:ManagementCapabilities;authority:'local';serverId:string;account:DirectAccount;profiles:readonly ManagedProfile[];canManage:boolean;custodyPending?:boolean;twoStepSetupRequired?:true;rememberProfiles?:boolean;pinRememberDays?:number;managePinRequired?:true}>;
export type EffectiveServerRole='owner'|'admin'|'member';
/**
 * Effective server administration role for the active profile/session.
 *
 * `snapshot.account.role` is the account's own role and remains `'owner'` or `'admin'` even
 * while signed in on a secondary/Kids profile or a member-only session. Only the account's
 * primary profile with active server-management authority carries `'owner'` or `'admin'`;
 * every other profile or revoked/disabled session resolves to `'member'`.
 */
export function effectiveServerRole(
 snapshot:Pick<DirectSnapshot,'serverId'|'account'|'canManage'|'capabilities'>|undefined,
 viewer?:Readonly<{serverId?:string;accountId?:string;profileId?:string;role?:string}>,
):EffectiveServerRole{
 if(!snapshot||!snapshot.account||snapshot.account.disabled||!snapshot.canManage||!snapshot.capabilities?.manageServer)return 'member';
 if(viewer){
  if(viewer.serverId!==undefined&&snapshot.serverId!==undefined&&viewer.serverId!==snapshot.serverId)return 'member';
  if(viewer.accountId!==undefined&&snapshot.account.id!==undefined&&viewer.accountId!==snapshot.account.id)return 'member';
  if(viewer.profileId!==undefined&&viewer.profileId!==snapshot.account.primaryProfileId)return 'member';
  if(viewer.role!==undefined&&viewer.role!==snapshot.account.role)return 'member';
 }
 return snapshot.account.role==='owner'?'owner':snapshot.account.role==='admin'?'admin':'member';
}
/**
 * The answer to a sign-in:
 * - `signed-in`: one `session` for this device. Until a profile is chosen it has the role `account`
 *   (`accountScoped`); `directSignIn` chooses an account's only profile itself when it has no PIN.
 * - `challenge`: the account has two-step sign-in; finish with `completeDirectSignInChallenge`.
 */
export type DirectSignIn=
 Readonly<{kind:'signed-in';snapshot:DirectSnapshot;session:LocalSession;accountScoped:boolean;passwordChangeRequired:boolean;resetFileOwnerSession?:true}>
 |Readonly<{kind:'challenge';token:string;expiresAt:string}>;
/** A required setup remains an account-scoped credential, never a viewer or
 * management grant. Clients without factor setup retain their restricted
 * sign-in and use their existing supported web journey. No role is inferred. */
export function directSignInContinuation(result:DirectSignIn):'challenge'|'password-change'|'two-step-setup'|'profile-selection'|'viewer'{
 if(result.kind==='challenge')return 'challenge';
 if(result.passwordChangeRequired)return 'password-change';
 if(result.snapshot.twoStepSetupRequired)return 'two-step-setup';
 return result.accountScoped?'profile-selection':'viewer';
}
export type ProfileScope=Readonly<{authority:ProfileAuthority;accountId:string;serverId?:string}>;
export type ProfileSelectionInput=Readonly<{pin?:string;pinToken?:string;installationId?:string;remember?:boolean}>;
export type DirectSelection=Readonly<{session:LocalSession;pinToken?:string}>;
/** What the confirmation shows before a profile is deleted. `lifetime` is kept for the screens that pass a
 * preview back; the server deletes a profile in one step and reads nothing from it. */
export type ProfileDeletion=Readonly<{id?:string;profileId:string;lifetime:string;name?:string;primary:boolean;status?:string;playlists?:number;savedResources?:number;servers?:readonly {id:string;name:string;acknowledged:boolean}[]}>;
/** A deleted profile is `removed` as soon as the server answers. */
export type ProfileRetirementState='removing'|'removed'|'blocked';
export type ProfileRetirement=Readonly<{profileId:string;lifetime:string;state:ProfileRetirementState}>;
export type ProfileDeletionOptions=Readonly<{signal?:AbortSignal;onStatus?:(retirement:ProfileRetirement)=>void}>;
export type ProfilePolicy=Readonly<{serverId:string;allowedLibraries:readonly string[]|null}>;
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const text=(v:unknown,max=256):v is string=>typeof v==='string'&&v.length>0&&v.length<=max&&!/[\x00-\x1f\x7f]/.test(v);
function invalid():never{throw new CodedError('invalid_response',unreadableServerResponse);}
/** Not on the new server yet. The screen shows the refusal it already shows for any other. */
function notYet():never{throw new CodedError('not_available','This is not available on this server yet.');}

/**
 * Reads the account's profiles (`Profile` in the generated contract). A picture colour this app does not know reads as
 * `blue`, the colour a new profile starts with. Where the whole list is relied on (sign-in, the account snapshot) one
 * unreadable profile refuses the list; with `readable`, a list read for display leaves that profile out instead. Either
 * way there is exactly one main profile, no id appears twice and the list is no longer than an account may hold.
 * `position` is the server's order.
 */
export function parseManagedProfiles(raw:unknown,readable=false):readonly ManagedProfile[]{
 if(!Array.isArray(raw)||raw.length<1||raw.length>8)invalid();
 const positions=new Map<unknown,number>(raw.map((value,index)=>[value,index]));
 const row=(v:unknown):ManagedProfile=>{if(!obj(v)||!text(v.id,128)||!text(v.name,120)||typeof v.isPrimary!=='boolean'||!text(v.color,64)||typeof v.pinRequired!=='boolean')invalid();
  return Object.freeze({id:v.id,name:v.name,primary:v.isPrimary,position:positions.get(v)??0,art:oneOfOr('profiles','profile.art',v.color,PROFILE_ART,'blue'),pinRequired:v.pinRequired,
   accessMarker:typeof v.accessMarker==='string'&&v.accessMarker.length<=64?v.accessMarker:''});};
 const result:ManagedProfile[]=readable?keepReadable('profiles','rows',raw,row):raw.map(row);
 if(new Set(result.map(v=>v.id)).size!==result.length||result.filter(v=>v.primary).length!==1)invalid();
 return Object.freeze(result);
}
/** Builds what the screens know about an account from the server's `Account` and `Profile` shapes.
 * `role` and `canManage` are this sign-in's: only the account's main profile manages anything. */
function accountSnapshot(serverId:string,account:unknown,profileRows:unknown,role:string,canManage:boolean,policy:Record<string,unknown>,readable=false):DirectSnapshot{
 if(!text(serverId,128)||!obj(account)||!text(account.id,128)||!text(account.username,64)||!['owner','admin','member'].includes(account.role as string))invalid();
 if(account.hostedAccountId!==undefined&&!text(account.hostedAccountId,256))invalid();
 const profiles=parseManagedProfiles(profileRows,readable),primary=profiles.find(p=>p.primary);if(!primary)invalid();
 const staff=canManage&&(role==='owner'||role==='admin');
 const days=policy.pinRememberDays;
 const pinRememberDays=typeof days==='number'&&Number.isSafeInteger(days)&&days>=-1?days:undefined;
 return Object.freeze({authority:'local',serverId,account:Object.freeze({id:account.id,username:account.username,primaryProfileId:primary.id,role:account.role as DirectAccount['role'],disabled:false,allowedLibraries:Object.freeze([]),
  ...(typeof account.hostedAccountId==='string'?{hostedAccountId:account.hostedAccountId}:{})}),
  profiles,capabilities:Object.freeze({manageAccount:canManage,managePeople:staff,manageServer:staff,manageSignIn:canManage&&role==='owner'}),canManage,rememberProfiles:policy.rememberProfiles===true&&pinRememberDays!==0,
  ...(pinRememberDays!==undefined?{pinRememberDays}:{})});
}
/** Reads what `readDirectAccount` fetched (`GET /v1/me` and `GET /v1/profiles`) for the server the caller is signed in to. */
export function parseDirectSnapshot(raw:unknown,expected:Partial<ProfileScope>={},readableProfiles=false):DirectSnapshot{
 if(!obj(raw)||!obj(raw.me)||!obj(raw.profiles)||typeof raw.me.canManageAccount!=='boolean'||!text(raw.me.role,64)||!expected.serverId||(expected.authority&&expected.authority!=='local'))invalid();
 const snapshot=accountSnapshot(expected.serverId,raw.me.account,raw.profiles.items,raw.me.role,raw.me.canManageAccount,raw.me,readableProfiles);
 if(expected.accountId&&snapshot.account.id!==expected.accountId)invalid();
 return snapshot;
}
/** Reads a sign-in answer (`SignInResponse` in the generated contract). */
export function parseDirectSignIn(raw:unknown):DirectSignIn{
 if(!obj(raw))invalid();
 if(raw.challenge!==undefined){
  const c=raw.challenge;if(!obj(c)||!text(c.token,256)||!currentUTCTimestamp(c.expiresAt))invalid();
  return Object.freeze({kind:'challenge',token:c.token,expiresAt:c.expiresAt});
 }
 if(!obj(raw.session)||!obj(raw.session.viewer)||!obj(raw.account))invalid();
 const session=parseLocalSession(raw.session,{accountId:raw.account.id as string});
 const accountScoped=session.viewer.role==='account';
 const snapshot=accountSnapshot(session.viewer.serverId,raw.account,raw.profiles,session.viewer.role,!accountScoped&&session.viewer.profileId===parseManagedProfiles(raw.profiles).find(p=>p.primary)?.id,raw);
 return Object.freeze({kind:'signed-in',snapshot:session.twoStepSetupRequired?Object.freeze({...snapshot,twoStepSetupRequired:true as const}):snapshot,session,accountScoped,passwordChangeRequired:false});
}
/** A sign-in answered by a route whose response union is tagged: the server always sends `variant`, one of
 * `known`. A tag outside it is a newer server (`NeedsNewerAppError`); a known tag the sign-in does not match is unreadable. */
export function parseTaggedSignIn(raw:unknown,known:readonly string[],matches:(tag:string,out:DirectSignIn)=>boolean):DirectSignIn{
 const tag=requireTag(raw,'variant',known,invalid);
 const out=parseDirectSignIn(raw);
 if(!matches(tag,out))invalid();
 return out;
}
/** What this install says about itself when it asks for a sign-in (`DeviceInfo`). */
export function signInDevice():DeviceInfo{
 const identity=installationIdentity();
 if(!identity)throw new CodedError('installation_unavailable','This device is not ready to sign in. Reopen the app and try again.');
 return {installationId:identity.installationId,name:identity.name||identity.platform||'Portico',platform:identity.platform,app:identity.app,appVersion:identity.appVersion};
}
/** An account's only profile, when it has no PIN, opens without asking Who's watching. */
export async function openOnlyProfile(api:ProfileAPI,result:DirectSignIn,signal?:AbortSignal):Promise<DirectSignIn>{
 if(result.kind!=='signed-in'||result.snapshot.twoStepSetupRequired||!result.accountScoped||result.snapshot.profiles.length!==1||result.snapshot.profiles[0]!.pinRequired)return result;
 const account=result.session,only=result.snapshot.profiles[0]!,scoped=api.withAccessToken?.(account.accessToken);
 if(!scoped)return result;
 const chosen=await selectDirectProfile(scoped,{authority:'local',accountId:result.snapshot.account.id,serverId:result.snapshot.serverId},only.id,{},signal);
 const session=keepSignInRenewal(chosen.session,account);
 const role=session.viewer.role,snapshot=result.snapshot;
 return Object.freeze({...result,session,accountScoped:false,snapshot:Object.freeze({...snapshot,canManage:true,
  capabilities:Object.freeze({manageAccount:true,managePeople:role==='owner'||role==='admin',manageServer:role==='owner'||role==='admin',manageSignIn:role==='owner'})})});
}
/**
 * A profile pick answers with the same sign-in and a new access token, and no refresh token: the
 * one the sign-in answered with still renews it. Whoever saves a pick made straight after signing
 * in (nothing saved yet to keep it from) puts it back here, or the app can't renew and is signed
 * out when the access token ends. A pick that started a new sign-in keeps its own.
 */
export function keepSignInRenewal(chosen:LocalSession,signIn:LocalSession):LocalSession{
 return chosen.refreshToken||!signIn.refreshToken||chosen.sessionFamilyId!==signIn.sessionFamilyId?chosen:Object.freeze({...chosen,refreshToken:signIn.refreshToken});
}
/** `POST /v1/auth/sign-in`. */
export async function directSignIn(api:ProfileAPI,username:string,password:string,signal?:AbortSignal):Promise<DirectSignIn>{
 try {
  const result=await callServer(api,'POST /v1/auth/sign-in',{body:{username,password,device:signInDevice()},signal});
  return openOnlyProfile(api,parseDirectSignIn(result),signal);
 } catch (error) {
  if(error instanceof ApiError&&error.status===401&&error.code==='unauthorized')error.code='local_credentials_invalid';
  throw error;
 }
}
/** Creates the owner of a new server (`POST /v1/setup/owner`) with the setup code the server wrote
 * to its log and to setup-code.txt in its data folder, and opens the owner's main profile. */
export async function completeOwnerSetup(api:ProfileAPI,owner:Readonly<{setupCode:string;username:string;password:string}>,signal?:AbortSignal):Promise<DirectSignIn>{
 return openOnlyProfile(api,parseDirectSignIn(await callServer(api,'POST /v1/setup/owner',{body:{...owner,device:signInDevice()},signal})),signal);
}
/** Finishes a two-step sign-in: the challenge token and an authenticator or recovery code (`POST /v1/auth/two-factor`). */
export async function completeDirectSignInChallenge(api:ProfileAPI,token:string,code:string,signal?:AbortSignal):Promise<DirectSignIn>{
 if(!text(token,256)||!text(code.trim(),64))throw new CodedError('code_required','Enter the code from your authenticator app or a recovery code.');
 const result=parseDirectSignIn(await callServer(api,'POST /v1/auth/two-factor',{body:{challenge:token,code:code.trim()},signal}));
 if(result.kind==='challenge')invalid();
 return openOnlyProfile(api,result,signal);
}
/** Changes the signed-in account's password (`POST /v1/auth/password`). */
export async function changeRequiredPassword(api:ProfileAPI,currentPassword:string,newPassword:string,signal?:AbortSignal):Promise<void>{
 await callServer(api,'POST /v1/auth/password',{body:{currentPassword,newPassword},signal});
}
/**
 * Chooses the profile this sign-in acts for (`POST /v1/profiles/{id}/select`). The answer is the same sign-in with a new
 * access token; the server leaves the refresh token as it was and does not send it again, so whoever saves the answer
 * keeps the one already saved (`rememberNativeSession` does).
 */
export async function selectDirectProfile(api:ProfileAPI,scope:ProfileScope&{serverId:string},profileId:string,input:ProfileSelectionInput,signal?:AbortSignal):Promise<DirectSelection>{
 if(scope.authority!=='local'||!text(profileId,128)||(input.pin!==undefined&&input.pin!==''&&!/^\d{4}$/.test(input.pin)))throw new CodedError('pin_format','Enter the four-digit profile PIN.');
 const body=input.pin?{pin:input.pin,...(input.remember?{rememberPin:true}:{})}:input.pinToken?{pinToken:input.pinToken}:{};
 const raw=await callServer(api,'POST /v1/profiles/{id}/select',{id:profileId,body,signal});
 return Object.freeze({session:parseLocalSession(raw,{accountId:scope.accountId,serverId:scope.serverId,profileId}),
  ...(text(raw.pinToken,16384)?{pinToken:raw.pinToken}:{})});
}
/** A PIN profile requires the server's grant. An ordinary profile only needs the local choice. */
export function profileRememberMarker(pick:DirectSelection,snapshot:DirectSnapshot,remember:boolean):RememberMarker|undefined{
 if(!remember||!snapshot.rememberProfiles)return undefined;
 const {viewer,sessionFamilyId:familyId}=pick.session,profileId=viewer.profileId;
 const profile=snapshot.profiles.find(p=>p.id===profileId);
 if(!profile)return undefined;
 if(profile.pinRequired)return pick.pinToken?{familyId,profileId,pinToken:pick.pinToken}:undefined;
 return {familyId,profileId,lastUsedAt:serverNow(),pinRememberDays:snapshot.pinRememberDays??-1};
}

/** Reuse only the held sign-in's own choice. The server checks a remembered PIN and
 * issues the viewing grant, with its sensitive-settings PIN recheck intact. */
export async function resumeRememberedProfile(api:ProfileAPI,session:LocalSession,snapshot:DirectSnapshot,marker:RememberMarker|undefined,signal?:AbortSignal):Promise<LocalSession|undefined>{
 const {serverId,accountId,profileId}=session.viewer;
 if(!snapshot.rememberProfiles||!rememberedFor(marker,{familyId:session.sessionFamilyId,profileId},snapshot.pinRememberDays))return undefined;
 const profile=snapshot.profiles.find(p=>p.id===profileId);
 if(!profile)return undefined;
 if(!profile.pinRequired)return session;
 if(!marker.pinToken)return undefined;
 const {session:chosen}=await selectDirectProfile(api,{authority:'local',serverId,accountId},profileId,{pinToken:marker.pinToken},signal);
 if(chosen.sessionFamilyId!==session.sessionFamilyId||chosen.viewer.role!==session.viewer.role)invalid();
 return keepSignInRenewal(chosen,session);
}
/** The profiles of an account, managed on its own server from its main profile. */
export class ManagedProfilesClient {
 readonly api:ProfileAPI;readonly scope:ProfileScope;
 constructor(api:ProfileAPI,scope:ProfileScope){if(scope.authority!=='local'||!text(scope.accountId,128)||!text(scope.serverId,128))throw new Error('An account profile scope is required.');this.api=api;this.scope=Object.freeze({...scope});}
 async list(signal?:AbortSignal):Promise<readonly ManagedProfile[]>{return parseManagedProfiles((await callServer(this.api,'GET /v1/profiles',{signal}))?.items,true);}
 async create(name:string,art?:ProfileArt,signal?:AbortSignal):Promise<void>{if(!text(name.trim(),120)||(art!==undefined&&!PROFILE_ART.includes(art)))throw new Error('Enter a profile name.');await callServer(this.api,'POST /v1/profiles',{body:{name:name.trim(),...(art===undefined?{}:{color:art})},signal});}
 /** The later save wins. An empty `pin` removes the PIN. Library access for a profile is not on the new server yet. */
 async edit(profile:ManagedProfile,change:{name?:string;art?:ProfileArt;pin?:string;policy?:ProfilePolicy},signal?:AbortSignal):Promise<void>{
  if(change.pin!==undefined&&change.pin!==''&&!/^\d{4}$/.test(change.pin))throw new Error('Use exactly four numeric digits for the profile PIN.');
  if(change.name!==undefined&&!text(change.name.trim(),120))throw new Error('Enter a profile name.');
  if(change.policy)notYet();
  if(change.name!==undefined||change.art!==undefined)await callServer(this.api,'PATCH /v1/profiles/{id}',{id:profile.id,body:{...(change.name===undefined?{}:{name:change.name.trim()}),...(change.art===undefined?{}:{color:change.art})},signal});
  if(change.pin==='')await callServer(this.api,'DELETE /v1/profiles/{id}/pin',{id:profile.id,signal});
  else if(change.pin!==undefined)await callServer(this.api,'PUT /v1/profiles/{id}/pin',{id:profile.id,body:{pin:change.pin},signal});
 }
 async order(_profiles:readonly ManagedProfile[],_signal?:AbortSignal):Promise<void>{notYet();}
 async forgetTrust(_profileId:string,_signal?:AbortSignal):Promise<void>{notYet();}
 /** The server has no preview of what a deletion removes yet, so the confirmation names the profile only. */
 async previewDelete(profile:ManagedProfile,_signal?:AbortSignal):Promise<ProfileDeletion>{
  if(profile.primary)throw new Error('The primary profile is managed through account settings.');
  return Object.freeze({profileId:profile.id,name:profile.name,lifetime:'',primary:false});
 }
 /** Deletes the profile for good and returns its devices to Who's watching (`DELETE /v1/profiles/{id}`). */
 async delete(preview:ProfileDeletion,options:ProfileDeletionOptions={}):Promise<ProfileRetirement>{
  if(preview.primary)throw new Error('Preview this profile deletion first.');
  await callServer(this.api,'DELETE /v1/profiles/{id}',{id:preview.profileId,signal:options.signal});
  const removed:ProfileRetirement=Object.freeze({profileId:preview.profileId,lifetime:preview.lifetime,state:'removed'});
  options.onStatus?.(removed);
  return removed;
 }
}

/** Choosing a profile keeps the same sign-in, so there is never a second one to end. Kept for the
 * areas that still ask (a Portico Account sign-in, a move between sign-in kinds). */
export function shouldRetireAccountSession(account:Pick<LocalSession,'accessToken'|'sessionFamilyId'>|undefined,viewer:Pick<LocalSession,'accessToken'|'sessionFamilyId'>):boolean {
 return !!account && !!account.accessToken && !!account.sessionFamilyId && !!viewer.sessionFamilyId && account.accessToken!==viewer.accessToken && account.sessionFamilyId!==viewer.sessionFamilyId;
}
