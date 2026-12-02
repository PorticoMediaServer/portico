import {readLibrarySettingsBinding,patchLibrarySettingsBinding} from '../src/presentation/settings-bindings.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import type {LibraryAdminDocument,LibrarySettings} from '../src/administration.ts';
import {libraryScanDepth,setLibraryScanDepth,setLibrarySeekPreviews,setLibraryPreviewHours} from '../src/server-admin/library-policy.ts';
import {reorderLibraries,saveOwnerLibraryFolder,saveOwnerLibrarySettings} from '../src/server-admin/libraries.ts';
import {libraryDocument as ownerLibraryDocument} from '../src/server-admin/library-document.ts';

const settings:LibrarySettings={scanDepth:'basic',groupCollections:true,localTags:'prefer',lyricsSource:'files',titleSource:'tags',episodeNumbering:'season',findExtras:true,sortIgnoreArticles:true,refreshMode:'replace_unlocked',acoustidEnabled:false,continueWatching:{weeks:16,maximumItems:40,includeSeasonPremieres:true,videoPlayedThreshold:95,videoCompletion:'earliest'},allowMediaDeletion:false,monitorChanges:true,providers:[],analysis:['probe','local_metadata','subtitle_discovery'],navigation:{trickplayIntervalMs:10000,trickplayTileWidth:320,trickplayMaxTiles:1080,chapterThumbnailMode:'embedded',videoPreviewEnabled:false,videoPreviewMs:30000},segmentDetection:'server'};

test('scan presets are exact and preserve independent picture choices',()=>{
 const pictures={...settings,analysis:[...settings.analysis,'trickplay','chapter_images'],navigation:{...settings.navigation,chapterThumbnailMode:'generated' as const}};
 const complete=setLibraryScanDepth(pictures,'complete');
 assert.equal(libraryScanDepth(complete),'complete');
 assert.deepEqual(new Set(complete.analysis),new Set(['probe','local_metadata','subtitle_discovery','trickplay','chapter_images','waveform','loudness']));
 const files=setLibraryScanDepth(complete,'file_list_only');
 assert.equal(libraryScanDepth(files),'file_list_only');
 assert.deepEqual(new Set(files.analysis),new Set(['probe','trickplay','chapter_images']));
 assert.equal(libraryScanDepth({...settings,analysis:[...settings.analysis,'checksum']}),'custom');
 assert.equal(setLibrarySeekPreviews(settings,'smooth').navigation.trickplayIntervalMs,5000);
 assert.equal(setLibraryPreviewHours(setLibrarySeekPreviews(settings,'smooth'),6).navigation.trickplayMaxTiles,4096);
 assert.equal(setLibraryPreviewHours(settings,3).navigation.trickplayMaxTiles,1080);
});
test('stable library order uses the real route and rejects duplicate identities before transport',async()=>{
 let calls=0;
 const api={async request<T>(path:string,method?:string,body?:unknown):Promise<T>{calls++;assert.equal(path,'/v1/admin/libraries/order');assert.equal(method,'PUT');assert.deepEqual(body,{libraryIds:['second','first']});return body as T;}};
 await reorderLibraries(api,['second','first']);assert.equal(calls,1);
 await assert.rejects(reorderLibraries(api,['first','first']));assert.equal(calls,1);
});
function bindingDocument():LibraryAdminDocument{return {libraryId:'library',libraryName:'Library',libraryKind:'movie',revision:7,digest:'current',eligibleControls:['libraries.scrubSpacing','libraries.scanDepth','libraries.titlesFrom','libraries.language'],audience:{everyone:true,accounts:0},actions:['scan','remove','rename'],settings,defaults:{...settings,navigation:{...settings.navigation,trickplayIntervalMs:8000}},analysisMatrix:{costClasses:[],operations:[]},availableProviders:[],enumerations:{},sources:[]};}
test('library binding reads producer defaults, converts actual units and gates absent controls',()=>{
 const doc=bindingDocument();
 assert.equal(readLibrarySettingsBinding('libraries.scrubSpacing',doc)?.default,8);
 assert.equal(readLibrarySettingsBinding('libraries.scrubSpacing',doc)?.current,10);
 assert.equal(patchLibrarySettingsBinding('libraries.scrubSpacing',20,doc).navigation.trickplayIntervalMs,20000);
 assert.equal(readLibrarySettingsBinding('libraries.episodeThumbs',doc),undefined);
 assert.throws(()=>patchLibrarySettingsBinding('libraries.episodeThumbs','off',doc));
 assert.throws(()=>patchLibrarySettingsBinding('libraries.scanDepth','custom',doc));
 assert.equal(doc.settings.continueWatching.videoPlayedThreshold,95);
});
test('library provider controls use canonical show and book media kinds',()=>{
 for(const [libraryKind,mediaKind] of [['tv','show'],['anime','show'],['audiobook','book']] as const){
  const provider=libraryKind==='audiobook'?'musicbrainz':'tmdb';
  const doc={...bindingDocument(),libraryKind,settings:{...settings,providers:[{mediaKind,provider,apiKeySet:false,language:'en',region:'US'}]},availableProviders:[{id:provider,name:provider,mediaKinds:[mediaKind],supportsApiKey:false,supportsLocale:true,attributionNote:''}]} as LibraryAdminDocument;
  assert.equal(readLibrarySettingsBinding('libraries.titlesFrom',doc)?.current,provider);
  const changed=patchLibrarySettingsBinding('libraries.language','fr',doc);
  assert.equal(changed.providers[0].language,'fr');
  assert.equal(changed.providers[0].mediaKind,mediaKind);
  assert.equal(patchLibrarySettingsBinding('libraries.titlesFrom',provider,doc).providers[0].provider,provider);
 }
});

test('unsupported folder options are refused before any write, including attach without scanning',async()=>{
 let calls=0;const api={request:async<T>()=>{calls++;return {} as T;}};
 for(const extra of [{name:'Label'},{classification:'network'},{followSymlinks:true},{intervalSeconds:900},{scanAfter:false}]){
  await assert.rejects(saveOwnerLibraryFolder(api,'library',undefined,{path:'/media',expectedRevision:7,...extra} as never),(error: any)=>error.code==='unsupported');
 }
 assert.equal(calls,0);
});

test('folder membership preserves the other local and remote folders and carries the library version',async()=>{
 const library={id:'library',name:'Library',kind:'movies',revision:'7',metadataProvider:'local',metadataProviders:[{id:'local',available:true}],
  options:{depth:'basic',allowDelete:false,trash:{mode:'manual'},rescanMinutes:0},folders:[
   {id:'disk',path:'/media',available:true},{id:'remote',path:'films',source:'remote-source',available:true}]};
 const signal=new AbortController().signal;let writes=0;
 const api={request:async<T>()=>library as T,requestRaw:async(path:string,method:string,options:any)=>{
  writes++;assert.equal(path,'/v1/admin/libraries/library');assert.equal(method,'PATCH');assert.equal(options.signal,signal);
  assert.deepEqual(options.headers,{'If-Match':'"7"'});
  assert.deepEqual(options.body,{folders:['/media','/new'],remoteFolders:[{source:'remote-source',path:'films'}]});
  return {status:200,headers:{},body:{...library,revision:'8',folders:[...library.folders,{id:'new',path:'/new',available:true}]}};
 }};
 const source=await saveOwnerLibraryFolder(api,'library',undefined,{path:'/new',expectedRevision:7},signal);
 assert.equal(source.id,'new');assert.equal(writes,1);
});

test('the library\'s .strm switch reads from the server and saves as its own option (owner ruling A7: the server reads what a .strm names)',async()=>{
 const library={id:'library',name:'Films',kind:'movies',revision:'7',metadataProvider:'local',metadataProviders:[{id:'local',available:true}],
  options:{depth:'basic',allowDelete:false,strm:false,trash:{mode:'manual'},rescanMinutes:0},folders:[{id:'disk',path:'/media',available:true}]};
 const doc=ownerLibraryDocument(library as never);
 assert.equal(doc.eligibleControls.includes('libraries.strm'),true);assert.equal(doc.settings.strmFiles,false);
 assert.equal(readLibrarySettingsBinding('libraries.strm',doc)?.current,false);
 const sent:any[]=[];
 const api={request:async<T>()=>library as T,requestRaw:async(_path:string,_method:string,options:any)=>{sent.push(options.body);
  return {status:200,headers:{},body:{...library,revision:'8',options:{...library.options,strm:true}}};}};
 const saved=await saveOwnerLibrarySettings(api as never,doc,{...doc.settings,strmFiles:true},'op');
 assert.equal(sent[0].options.strm,true);assert.equal(saved.settings.strmFiles,true);
});

test('the library Show on Home switch reads from the server and saves includeOnHome for any library kind',async()=>{
 for(const kind of ['movies','shows','music'] as const){
  const library={id:'library',name:'Archive',kind,revision:'7',metadataProvider:'local',metadataProviders:[{id:'local',available:true}],
   options:{depth:'basic',allowDelete:false,includeOnHome:true,trash:{mode:'manual'},rescanMinutes:0},folders:[{id:'disk',path:'/media',available:true}]};
  const doc=ownerLibraryDocument(library as never);
  assert.equal(doc.eligibleControls.includes('libraries.includeOnHome'),true,kind);
  assert.equal(doc.settings.includeOnHome,true,kind);
  assert.equal(readLibrarySettingsBinding('libraries.includeOnHome',doc)?.current,true,kind);
  const patched=patchLibrarySettingsBinding('libraries.includeOnHome',false,doc);
  assert.equal(patched.includeOnHome,false,kind);
  const sent:any[]=[];
  const api={request:async<T>()=>library as T,requestRaw:async(_path:string,_method:string,options:any)=>{sent.push(options.body);
   return {status:200,headers:{},body:{...library,revision:'8',options:{...library.options,includeOnHome:false}}};}};
  const saved=await saveOwnerLibrarySettings(api as never,doc,patched,'op');
  assert.equal(sent[0].options.includeOnHome,false,kind);
  assert.equal(saved.settings.includeOnHome,false,kind);
 }
});
