import {throwSignalAborted as throwIfAborted} from '../abort.ts';
import {releaseAll,releaseQuietly,releaseQuietlyAsync} from '@portico/client-core';
import {abortScope,abortReason} from '../abort.ts';
import {createNonceStyle} from '../style-nonce.ts';
import type {ReaderDocument,ReaderFixedViewport,ReaderLocation,ReaderView} from '../ports.ts';
import {planFixedLayout, fixedVisualPanes, validReaderCrease} from '../layout.ts';
import {dragVelocity,pageGesture,sampleDrag,settleFrames,type DragSample} from '../epub/page-motion.ts';

/** Adapter-private projection of the canonical Reading facade, never a store. */
export type FixedPreferences={twoPages:boolean;firstPageAlone:boolean;comicFit:'auto'|'width'|'height';comicDirection:'file'|'ltr'|'rtl'|'vertical';pdfView:'automatic'|'spread'|'width'|'page'};
export type PageSurface=Readonly<{width:number;height:number;mount(target:HTMLElement,scale:number,signal:AbortSignal):Promise<()=>void>;dispose():void}>;
export type FixedPageLoader=(page:number,options:{width:number;signal:AbortSignal})=>Promise<PageSurface>;
type LoadedPage=Readonly<{surface:PageSurface;width:number}>;
type PageWaiter=Readonly<{resolve:(loaded:LoadedPage)=>void;reject:(error:unknown)=>void}>;
type PageLoad=Readonly<{width:number;waiters:Set<PageWaiter>;controller:AbortController}>;
type Zoom={kind:'scale';value:number}|{kind:'fit';value:'page'|'width'|'height'|'spread'};

export type FixedPageViewportInput=Readonly<{
  page:number;pageWidth:number;pageHeight:number;scale:number;fittedScale:number;
  /** Measured scroll offset and visible box of the page's own scroll host. */
  scroll:Readonly<{left:number;top:number;width:number;height:number}>;
  /** Reported window the host fills, used for the box when it is not measured. */
  viewport:Readonly<{width:number;height:number}>;
}>;
const fraction=(value:number)=>Math.min(1,Math.max(0,value));
/** What a zoomed fixed page actually shows, in 0..1 page fractions. A page at or
 * below its fitted scale has nothing to report, so the result is absent at fit,
 * before layout, and for any input that cannot describe a real page. */
export function fixedPageViewport(input:FixedPageViewportInput):ReaderFixedViewport|undefined{
  const {page,pageWidth,pageHeight,scale,fittedScale,scroll,viewport}=input;
  const boxWidth=scroll.width>0?scroll.width:viewport.width,boxHeight=scroll.height>0?scroll.height:viewport.height;
  if(!Number.isSafeInteger(page)||page<0||!Number.isFinite(pageWidth)||pageWidth<=0||!Number.isFinite(pageHeight)||pageHeight<=0
    ||!Number.isFinite(scale)||scale<=0||!Number.isFinite(fittedScale)||fittedScale<=0
    ||!Number.isFinite(scroll.left)||!Number.isFinite(scroll.top)||!Number.isFinite(boxWidth)||boxWidth<=0||!Number.isFinite(boxHeight)||boxHeight<=0)return;
  if(scale-fittedScale<=1e-6)return;
  const width=pageWidth*scale,height=pageHeight*scale;
  // A page smaller than its box is centred by the flex host; a larger one starts at zero.
  const offsetX=Math.max(0,(boxWidth-width)/2),offsetY=Math.max(0,(boxHeight-height)/2);
  const x=fraction((scroll.left-offsetX)/width),y=fraction((scroll.top-offsetY)/height);
  const right=fraction((scroll.left+boxWidth-offsetX)/width),bottom=fraction((scroll.top+boxHeight-offsetY)/height);
  return Object.freeze({page,pageWidth,pageHeight,x,y,width:Math.max(0,right-x),height:Math.max(0,bottom-y),scale});
}

const PAGE_CACHE_LIMIT = 7;
/** Decoded pixels kept for turning back and forth, at 4 bytes each: about 128 MB, less where the
 * browser reports little memory and more where it reports plenty. A page's pixels vary by a hundred
 * times between books, so the number of pages alone says nothing about memory. */
export function pagePixelBudget(deviceMemoryGb:number|undefined):number{
  if(deviceMemoryGb!==undefined&&deviceMemoryGb<=4)return 20_000_000;
  return deviceMemoryGb!==undefined&&deviceMemoryGb>=8?48_000_000:32_000_000;
}
/** Whether a page fetched at `width` would look soft at `requested`, so it is worth fetching again. */
const tooNarrow=(width:number,requested:number)=>requested>width*1.25&&width<2048;
const RETRY_FIRST_MS=1000,RETRY_MAX_MS=30_000;
/** Where the reader is within a page, as fractions, so it survives the page being drawn at another size. */
type HeldPlace=Readonly<{top:number;left?:number}>;

/** Both fixed formats use the common spread planner and their own real page renderer. */
export async function mountFixed<P extends FixedPreferences>(format:'pdf'|'cbz'|'cbr'|'cb7',pageCount:number,fileDirection:'ltr'|'rtl'|'vertical',load:FixedPageLoader,options:Parameters<ReaderDocument<P>['mount']>[0],initialDoublePages?:readonly number[]):Promise<ReaderView<P>>{
  const document=options.container.ownerDocument,host=document.createElement('div');
  const paneStyle=createNonceStyle(document,'[data-reader-fixed] [data-reader-page]{scrollbar-width:none}[data-reader-fixed] [data-reader-page]::-webkit-scrollbar{display:none}');document.head.append(paneStyle);
  host.tabIndex=0;host.setAttribute('role','document');
  host.dataset.readerFixed=format;Object.assign(host.style,{position:'relative',display:'flex',width:'100%',height:'100%',overflow:'auto',overscrollBehavior:'contain',touchAction:'none'});
  let preferences=options.preferences,viewport=options.viewport,page=0,closed=false,version=0,mutation=0,rendering=0,scrolling=false,scrollDirty=false;
  let zoom:Zoom|undefined,scale=1,fittedScale=1,verticalWidth:number|undefined,location:ReaderLocation|null=null,cleanup:(()=>void)[]=[],pending:AbortController|undefined;
  let foldPanes:Map<number,{clip:HTMLDivElement;scale:number}>|undefined,dragPane:HTMLDivElement|undefined,gesturePage:number|undefined;
  let pageGeometry:{page:number;width:number;height:number;scale:number;fittedScale:number}|undefined,reportedViewport:ReaderFixedViewport|undefined,viewportFrame:number|undefined;
  const doublePages=new Set<number>((initialDoublePages??[]).filter(n=>Number.isSafeInteger(n)&&n>=0&&n<pageCount));
  const scrollState=(at=gesturePage??page)=>{const pane=foldPanes?.get(at);return pane?{left:pane.clip.scrollLeft,top:pane.clip.scrollTop,width:pane.clip.clientWidth,height:pane.clip.clientHeight}:{left:host.scrollLeft,top:host.scrollTop,width:viewport.width,height:viewport.height};};
  const scrollTo=(left:number,top:number,at=gesturePage??page)=>{const pane=foldPanes?.get(at);if(pane){pane.clip.scrollLeft=Math.max(0,left);pane.clip.scrollTop=Math.max(0,top);}else{host.scrollLeft=Math.max(0,left);host.scrollTop=Math.max(0,top);}};
  // The single-page host is the scroll boundary here; it uses the same positive
  // scroll offsets the pan/scroll code above already clamps to.
  const currentViewport=(at=page)=>{const geometry=pageGeometry;
    return geometry&&geometry.page===at?fixedPageViewport({page:at,pageWidth:geometry.width,pageHeight:geometry.height,scale:geometry.scale,
      fittedScale:geometry.fittedScale,scroll:scrollState(at),viewport}):undefined;};
  const sameViewport=(left:ReaderFixedViewport|undefined,right:ReaderFixedViewport|undefined)=>left===right||!!left&&!!right
    &&left.page===right.page&&left.pageWidth===right.pageWidth&&left.pageHeight===right.pageHeight&&left.scale===right.scale
    &&left.x===right.x&&left.y===right.y&&left.width===right.width&&left.height===right.height;
  const locate=(next=currentViewport())=>{reportedViewport=next;
    return location={format,page,progression:pageCount===1?0:page/(pageCount-1),atEnd:reachedEnd(),...spreadOnScreen(),...(next?{viewport:next}:{})};};
  const spreadOnScreen=()=>{const {pages}=plan();return pages.length===2?{spread:[pages[0]!,pages[1]!] as const}:{};};
  // Pan geometry changes at pointer/scroll rate; one publish per frame at most.
  const scheduleViewport=()=>{if(viewportFrame!==undefined||closed)return;
    viewportFrame=requestAnimationFrame(()=>{viewportFrame=undefined;publishViewport();});};
  const publishViewport=()=>{if(closed)return;const next=currentViewport();
    if(!sameViewport(reportedViewport,next))options.onLocation(locate(next));};
  const surfacesByPage=new Map<number,PageSurface>();
  const surfaceWidths=new Map<number,number>();
  const inflight=new Map<number,PageLoad>();
  /** Runs one load and gives each caller still waiting its own handle on the page. A caller disposes of its
   * handle as if it owned the page; the page itself goes with the last handle, or here if nobody waits. */
  const runLoad=async(idx:number,entry:PageLoad)=>{
    const settle=()=>{if(inflight.get(idx)===entry)inflight.delete(idx);const waiting=[...entry.waiters];entry.waiters.clear();return waiting;};
    let surface:PageSurface;
    try{surface=await load(idx,{width:entry.width,signal:entry.controller.signal});}
    catch(error){for(const waiter of settle())waiter.reject(error);return;}
    const {width,height}=surface,waiting=settle(),release=()=>releaseQuietly('page surface dispose',()=>surface.dispose());
    let handles=waiting.length;if(!handles){release();return;}
    for(const waiter of waiting){
      let held=true;
      waiter.resolve({width:entry.width,surface:{width,height,mount:(target,at,taskSignal)=>surface.mount(target,at,taskSignal),
        dispose(){if(!held)return;held=false;if(--handles===0)release();}}});
    }
  };
  /** One load per page however many callers want it: the look-ahead, a swipe and a turn share it, unless a
   * caller needs a clearly wider picture. A caller that gives up only stops waiting; the load stops when nobody
   * is left. The load is joined or started before this returns, so a turn can join before it stops the look-ahead. */
  const requestPage=(idx:number,width:number,taskSignal:AbortSignal):Promise<LoadedPage>=>{
    if(taskSignal.aborted)return Promise.reject(abortReason(taskSignal));
    const running=inflight.get(idx),joined=running&&!tooNarrow(running.width,width)?running:undefined;
    const entry:PageLoad=joined??{width,waiters:new Set(),controller:new AbortController()};
    const loaded=new Promise<LoadedPage>((resolve,reject)=>{
      const leave=()=>{
        entry.waiters.delete(waiter);reject(abortReason(taskSignal));
        if(entry.waiters.size)return;
        if(inflight.get(idx)===entry)inflight.delete(idx);
        entry.controller.abort(abortReason(taskSignal));
      };
      const waiter:PageWaiter={resolve(value){taskSignal.removeEventListener('abort',leave);resolve(value);},reject(error){taskSignal.removeEventListener('abort',leave);reject(error);}};
      entry.waiters.add(waiter);taskSignal.addEventListener('abort',leave,{once:true});
    });
    if(!joined){inflight.set(idx,entry);void runLoad(idx,entry);return loaded;}
    // Someone else's failed attempt is not this caller's answer: it asks once more on its own account.
    return loaded.catch(error=>{if(taskSignal.aborted)throw error;return requestPage(idx,width,taskSignal);});
  };
  let preloadAbort:AbortController|undefined;
  let activePages:readonly number[]=[];
  const lifetime=new AbortController(),scope=abortScope([lifetime.signal,options.signal]),signal=scope.signal;
  const direction=():'ltr'|'rtl'|'vertical'=>{const value:FixedPreferences['comicDirection']=preferences.comicDirection;return format!=='pdf'&&value!=='file'?value:fileDirection;};
  const fit=():'auto'|'page'|'width'|'height'|'spread'=>{
    if(zoom?.kind==='fit')return zoom.value;
    if(format==='pdf'){const value:FixedPreferences['pdfView']=preferences.pdfView;return value==='automatic'?'auto':value;}
    return preferences.comicFit;
  };
  const plan=(at=page)=>{
    const layout=planFixedLayout({format,viewport,page:at,pageCount,twoPages:preferences.twoPages,firstPageAlone:preferences.firstPageAlone,direction:direction(),fit:fit(),...(doublePages.size?{doublePages}:{})});
    if(layout.direction==='vertical'&&fit()==='auto')return {...layout,fit:'width' as const};
    return format==='pdf'&&preferences.pdfView==='automatic'&&zoom?.kind!=='fit'?{...layout,fit:layout.spread?'spread' as const:'page' as const}:layout;
  };
  /** Nothing follows what is on screen. A continuous column also ends at its bottom edge, where a short
   * last page may never be the one most in view. */
  const reachedEnd=()=>plan().nextPage===null||!!verticalState&&verticalState.maxPage===pageCount-1
    &&host.clientHeight>0&&host.scrollHeight>0&&host.scrollTop+host.clientHeight>=host.scrollHeight-2;
  const holdPlace=():HeldPlace|undefined=>{
    if(verticalState){const slot=verticalState.slots.get(page)??verticalState.gaps.get(page);
      return slot&&slot.height>0?{top:(host.scrollTop-slot.el.offsetTop)/slot.height}:undefined;}
    const box=foldPanes?.get(page)?.clip??host;
    return box.scrollHeight>0?{top:box.scrollTop/box.scrollHeight,...(box.scrollWidth>box.clientWidth+1?{left:box.scrollLeft/box.scrollWidth}:{})}:undefined;
  };
  const requestWidthFor=(columns:number)=>{
    const dpr=Math.min(Math.max(document.defaultView?.devicePixelRatio??1,1),2);
    const zoomFactor=zoom?.kind==='scale'&&fittedScale>0?Math.max(1,zoom.value/fittedScale):1;
    return Math.max(32,Math.min(2048,Math.ceil((viewport.width/Math.max(1,columns))*dpr*zoomFactor)));
  };
  const touchSurface=(idx:number,surface:PageSurface,width?:number)=>{
    surfacesByPage.delete(idx);surfacesByPage.set(idx,surface);
    if(width!==undefined)surfaceWidths.set(idx,width);
  };
  const pixelBudget=pagePixelBudget((document.defaultView?.navigator as {deviceMemory?:number}|undefined)?.deviceMemory);
  const keptPixels=()=>{let total=0;for(const surface of surfacesByPage.values())total+=surface.width*surface.height;return total;};
  /** Lets go of the pages longest out of use until the rest fit; pages in `keep` always stay. */
  const evictSurfaces=(keep:ReadonlySet<number>)=>{
    let pixels=keptPixels();
    for(const [idx,surface] of surfacesByPage){
      if(surfacesByPage.size<=PAGE_CACHE_LIMIT&&pixels<=pixelBudget)break;
      if(keep.has(idx))continue;
      pixels-=surface.width*surface.height;
      surfacesByPage.delete(idx);surfaceWidths.delete(idx);
      const owner=turning;if(owner)owner.defer(()=>surface.dispose());else surface.dispose();
    }
  };
  const keepSet=(extra:readonly number[]=activePages)=>{
    const set=new Set<number>(extra);
    if(verticalState)for(const idx of verticalState.slots.keys())set.add(idx);
    if(peek?.built)for(const idx of peek.built.visualPages)set.add(idx);
    return set;
  };
  const cancelPreload=()=>{preloadAbort?.abort();preloadAbort=undefined;};
  const preloadAdjacent=(at:number,layout:ReturnType<typeof plan>)=>{
    cancelPreload();
    if(closed||pageCount<=1)return;
    const offsets=layout.spread||layout.direction==='vertical'?[1,2,-1,-2]:[1,-1];
    const targets:number[]=[];
    for(const delta of offsets){
      const idx=at+delta;
      if(idx>=0&&idx<pageCount&&!surfacesByPage.has(idx)&&!targets.includes(idx))targets.push(idx);
    }
    if(!targets.length)return;
    const ctrl=new AbortController();preloadAbort=ctrl;
    const task=abortScope([signal,ctrl.signal]),op=task.signal;
    const width=requestWidthFor(layout.spread?2:1),near=new Set<number>();
    for(const delta of offsets)if(surfacesByPage.has(at+delta))near.add(at+delta);
    void (async()=>{
      try{
        for(const idx of targets){
          if(closed||op.aborted)break;
          if(surfacesByPage.has(idx))continue;
          // A page fetched now must not push out a nearer one.
          if(keptPixels()>=pixelBudget)break;
          const {surface,width:loadedWidth}=await requestPage(idx,width,op);
          if(closed||op.aborted||surfacesByPage.has(idx)){surface.dispose();continue;}
          if(surface.width>surface.height)doublePages.add(idx);
          touchSurface(idx,surface,loadedWidth);near.add(idx);
          evictSurfaces(new Set([...keepSet(),...near]));
        }
      }catch{/* best-effort adjacent preload */}finally{task.dispose();if(preloadAbort===ctrl)preloadAbort=undefined;}
    })();
  };
  // Persistent vertical webtoon state: appends/prepends pages with virtual spacers so native
  // momentum scrolling on iOS/Android is never interrupted by replaceChildren + scrollTop resets.
  type VerticalSlot={el:HTMLDivElement;release:()=>void;height:number};
  let verticalState:{container:HTMLDivElement;topSpacer:HTMLDivElement;bottomSpacer:HTMLDivElement;slots:Map<number,VerticalSlot>;
    /** Pages in the window that could not be loaded yet: an empty box holds each one's place until it can. */
    gaps:Map<number,{el:HTMLDivElement;height:number}>;width:number;requested:number;fitted:number;minPage:number;maxPage:number}|undefined;
  const knownHeights=new Map<number,number>();
  let retryTimer:ReturnType<typeof setTimeout>|undefined,retries=0;
  const stopRetry=()=>{if(retryTimer!==undefined){clearTimeout(retryTimer);retryTimer=undefined;}};
  const clearVertical=()=>{
    stopRetry();retries=0;
    if(!verticalState)return;
    for(const slot of verticalState.slots.values()){slot.release();slot.el.remove();}
    verticalState.slots.clear();verticalState.container.remove();verticalState=undefined;
  };
  const estimatedHeight=(baseWidth:number,reqScale:number)=>{
    if(knownHeights.size){let sum=0;for(const h of knownHeights.values())sum+=h;return sum/knownHeights.size;}
    return Math.max(1,baseWidth*1.45*reqScale);
  };
  const sumHeights=(from:number,toExclusive:number,fallback:number)=>{
    let total=0;for(let i=from;i<toExclusive;i++)total+=knownHeights.get(i)??fallback;return total;
  };
  const updateTouchAction=()=>{
    host.style.touchAction=direction()==='vertical'&&view.canTurnAtFit!()?'pan-y':'none';
  };
  const clean=()=>{clearVertical();for(const fn of cleanup.splice(0))fn();};
  // Paged turn motion: a tap or key turn slides the outgoing and incoming spreads together (slow 320,
  // out); reduced motion cross-fades them in 160 ms. The outgoing surfaces are released only when the
  // slide ends, and a new turn first finishes the running one. Zoom, resize and continuous scrolling
  // keep the immediate swap. A released swipe instead continues from the finger: both spreads settle
  // on the settle spring at the finger's speed (reduced motion: the same 160 ms cross-fade).
  let turning:{finish:()=>void;hold:()=>void;defer:(fn:()=>void)=>void}|undefined;
  // Lite (the host's data-motion-tier, a performance tier) takes the reduced path for now, behind its
  // own test so it can diverge. The finger is tracked in every tier.
  const liteMotion=()=>document.documentElement.dataset.motionTier==='lite';
  const reducedMotion=()=>{try{return matchMedia('(prefers-reduced-motion: reduce)').matches||document.documentElement.dataset.reduceMotion==='true'||liteMotion();}catch{return true;}};
  /** How far across a spread wider than the screen a turn lands: at the edge it is read from. */
  const landing=(width:number)=>direction()==='rtl'?Math.max(0,width-host.clientWidth):0;
  // A spread wider than the screen shows only the part it lands on while it moves; the rest would cover the one beside it.
  const landingClip=(width:number)=>{const over=width-host.clientWidth,left=landing(width);return over>1?`inset(0 ${over-left}px 0 ${left}px)`:'';};
  /** How much wider than the screen the spread is, by its own width: a spread moving beside it makes the host scroll further. */
  const overhang=()=>Math.max(0,(parseFloat((host.firstElementChild as HTMLElement|null)?.style.width??'')||0)-host.clientWidth);
  // Moving spreads sit outside the host; it clips them instead of growing scrollbars mid-motion.
  const moving=(on:boolean)=>{if(on)host.style.overflow='hidden';else if(!gesture&&!turning&&!settling)host.style.overflow='auto';};
  const swap=(next:HTMLDivElement,releases:(()=>void)[],turn:number)=>{
    turning?.finish();settled();
    const previous=turn?host.firstElementChild as HTMLElement|null:null;
    const swiped=gesture?.released&&gesture.element===previous?gesture:undefined;forgetGesture();
    if(!previous||typeof next.animate!=='function'||typeof previous.animate!=='function'){clean();cleanup=releases;host.replaceChildren(next);moving(false);return;}
    const outgoing=cleanup.splice(0);cleanup=releases;moving(true);
    previous.style.transform='';
    const from=previous.getBoundingClientRect(),box=host.getBoundingClientRect();
    // The outgoing spread stays where it is on screen when the scroll position moves to the incoming one's.
    const hold=()=>{Object.assign(previous.style,{left:`${from.left-box.left+host.scrollLeft}px`,top:`${from.top-box.top+host.scrollTop}px`});};
    Object.assign(previous.style,{position:'absolute',margin:'0',pointerEvents:'none'});hold();
    next.style.clipPath=landingClip(parseFloat(next.style.width)||0);host.append(next);
    const reduce=reducedMotion(),width=host.clientWidth||box.width,offset=swiped?.offset??0;
    let leaving:Animation|undefined,arriving:Animation|undefined,done=false,timer:ReturnType<typeof setTimeout>|undefined,armed:number|undefined;
    // The incoming spread sits at its first keyframe and is painted (two frames: raster, then upload of its
    // canvases) before the outgoing one starts to leave, so the slide never shows a blank between them. A swipe
    // already shows the neighbour beside the finger, so it starts at once; a hidden page falls back to the timer.
    const start=()=>{
      if(done||arriving)return;
      if(armed!==undefined)cancelAnimationFrame(armed);clearTimeout(timer);if(!swiped||reduce){next.style.transform='';next.style.opacity='';}
      if(swiped&&!reduce){
        const {values,duration}=settleFrames(offset,-turn*width,swiped.velocity),timing={duration,easing:'linear'};
        leaving=previous.animate(values.map(x=>({transform:`translateX(${x}px)`})),timing);
        arriving=next.animate(values.map(x=>({transform:`translateX(${x+turn*width}px)`})),timing);
      }else{
        const timing={duration:reduce?160:320,easing:reduce?'linear':'cubic-bezier(.2,.8,.2,1)'},held=`translateX(${offset}px)`;
        leaving=previous.animate(reduce?[{transform:held,opacity:1},{transform:held,opacity:0}]:[{transform:held},{transform:`translateX(${-turn*width}px)`}],timing);
        arriving=next.animate(reduce?[{opacity:0},{opacity:1}]:[{transform:`translateX(${offset+turn*width}px)`},{transform:'none'}],timing);
      }
      arriving.onfinish=handle.finish;
    };
    const handle={hold,finish:()=>{if(done)return;done=true;if(armed!==undefined)cancelAnimationFrame(armed);clearTimeout(timer);leaving?.cancel();arriving?.cancel();next.style.transform='';next.style.opacity='';next.style.clipPath='';previous.remove();for(const fn of outgoing)fn();if(turning===handle)turning=undefined;moving(false);},defer:(fn:()=>void)=>{if(done)fn();else outgoing.push(fn);}};
    if(swiped&&!reduce)start();
    else{
      if(reduce)next.style.opacity='0';else next.style.transform=`translateX(${offset+turn*width}px)`;
      armed=requestAnimationFrame(()=>{armed=requestAnimationFrame(()=>{armed=undefined;start();});});timer=setTimeout(start,120);
    }
    turning=handle;
  };
  const turnFrom=(at:number,vertical:boolean)=>vertical||at===page||!host.firstElementChild?0:Math.sign(at-page)*(direction()==='rtl'?-1:1);
  type Composed={next:HTMLDivElement;releases:(()=>void)[];created:Map<number,{surface:PageSurface;width:number}>;visualPages:readonly number[];vertical:boolean;layout:ReturnType<typeof plan>;
    fold?:{panes:Map<number,{clip:HTMLDivElement;scale:number}>;applied:number;fitted:number};
    flat?:{requested:number;fitted:number;width:number;geometry:typeof pageGeometry};
    verticalMounted?:{topSpacer:HTMLDivElement;bottomSpacer:HTMLDivElement;slots:Map<number,VerticalSlot>;minPage:number;maxPage:number}};
  const discard=(built:Composed)=>{releaseAll('page release',built.releases.reverse());for(const entry of built.created.values())entry.surface.dispose();built.next.remove();};
  /** Builds one spread, unattached. Its surfaces and mounts are released here on failure. */
  async function compose(at:number,operation:AbortSignal):Promise<Composed>{
    let layout=plan(at);
    const next=document.createElement('div'),releases:(()=>void)[]=[],created=new Map<number,{surface:PageSurface;width:number}>();
    const vertical=layout.direction==='vertical';
    const joined=new Map<number,Promise<LoadedPage>>();
    const needsLoad=(index:number,reqWidth:number)=>{const cachedWidth=surfaceWidths.get(index);
      return !surfacesByPage.has(index)||cachedWidth!==undefined&&tooNarrow(cachedWidth,reqWidth);};
    const loadSurface=async(index:number,reqWidth:number)=>{
      let surface=surfacesByPage.get(index);const joining=joined.get(index);
      if(!surface||joining||needsLoad(index,reqWidth)){
        joined.delete(index);
        const loaded=await (joining??requestPage(index,reqWidth,operation));
        if(operation.aborted){loaded.surface.dispose();throw abortReason(operation);}
        surface=loaded.surface;
        if(surface.width>surface.height)doublePages.add(index);
        created.set(index,loaded);
      }else if(surface.width>surface.height){
        doublePages.add(index);
      }
      return surface;
    };
    try{
      let visualPages:readonly number[]=vertical?Array.from({length:Math.min(pageCount-1,at+2)-Math.max(0,at-1)+1},(_,i)=>Math.max(0,at-1)+i):layout.visualPages;
      const reqWidth=requestWidthFor(layout.spread?2:1);
      // Pages load in turn, but one already on its way is joined now: the caller stops the look-ahead next.
      for(const index of visualPages)if(inflight.has(index)&&needsLoad(index,reqWidth)){
        const loading=requestPage(index,reqWidth,operation);loading.catch(()=>{});joined.set(index,loading);
      }
      const loadedByPage=new Map<number,PageSurface>();
      for(const index of visualPages){
        const surface=await loadSurface(index,reqWidth);
        throwIfAborted(operation);
        loadedByPage.set(index,surface);
      }
      // Double-page wide-scan auto-detection: if any loaded page in a 2-page spread is landscape
      // (width > height), re-plan so the wide scan renders solo without crowding an adjacent page.
      if(layout.spread&&!vertical&&visualPages.length===2){
        const replanned=plan(at);
        if(replanned.visualPages.join(',')!==visualPages.join(',')){
          layout=replanned;
          visualPages=replanned.visualPages;
          for(const index of visualPages){
            if(!loadedByPage.has(index)){
              const surface=await loadSurface(index,requestWidthFor(1));
              throwIfAborted(operation);
              loadedByPage.set(index,surface);
            }
          }
        }
      }
      const surfaces=visualPages.map(idx=>loadedByPage.get(idx)!);
      // A continuous column has one stable page width despite different scan
      // resolutions. Each page retains its actual aspect ratio.
      const fold=!vertical?validReaderCrease(viewport):undefined;
      if(fold){
        // Physical panes around the reported crease. A cover or a last
        // page sits on its own recto/verso side; each page fits its own pane so
        // unequal aspects never cross the hinge.
        const lone=visualPages.length===1?(preferences.firstPageAlone&&visualPages[0]===0?'cover' as const:visualPages[0]===pageCount-1?'last' as const:'only' as const):undefined;
        const panes=fixedVisualPanes(viewport,visualPages,direction()==='rtl'?'rtl':'ltr',lone);
        Object.assign(next.style,{position:'relative',display:'block',flex:'none',width:`${viewport.width}px`,height:`${viewport.height}px`,minWidth:'0',margin:'0'});
        const panesById=new Map<number,{clip:HTMLDivElement;scale:number}>();
        let applied=0,fittedCurrent=0;
        for(const {page:pageNumber,pane} of panes){
          const index=visualPages.indexOf(pageNumber),surface=surfaces[index];
          const fitAll=Math.min(pane.width/surface.width,pane.height/surface.height);
          const fitted=Math.min(fitAll,layout.fit==='width'?pane.width/surface.width:layout.fit==='height'?pane.height/surface.height:fitAll);
          const renderScale=zoom?.kind==='scale'?zoom.value:fitted;
          if(!Number.isFinite(renderScale)||renderScale<=0)throw new Error('page_invalid');
          const w=surface.width*renderScale,h=surface.height*renderScale,clip=document.createElement('div'),content=document.createElement('div'),target=document.createElement('div');
          clip.dataset.readerPage=String(pageNumber);
          // The pane clips at the hinge, and scrolls the page inside itself so a
          // zoomed page can be panned to every edge without crossing the crease.
          Object.assign(clip.style,{position:'absolute',left:`${pane.x}px`,top:'0px',width:`${pane.width}px`,height:`${pane.height}px`,overflow:'auto',scrollbarWidth:'none'});
          const cw=Math.max(pane.width,w),ch=Math.max(pane.height,h);
          Object.assign(content.style,{position:'relative',width:`${cw}px`,height:`${ch}px`});
          Object.assign(target.style,{position:'absolute',left:`${(cw-w)/2}px`,top:`${(ch-h)/2}px`,width:`${w}px`,height:`${h}px`});
          content.append(target);clip.append(content);next.append(clip);panesById.set(pageNumber,{clip,scale:renderScale});
          releases.push(await surface.mount(target,renderScale,operation));throwIfAborted(operation);
          if(pageNumber===at){applied=renderScale;fittedCurrent=fitted;}
        }
        if(!(applied>0))throw new Error('page_invalid');
        return {next,releases,created,visualPages,vertical,layout,fold:{panes:panesById,applied,fitted:fittedCurrent}};
      }
      const width=vertical?(verticalWidth??surfaces[visualPages.indexOf(at)].width):surfaces.reduce((sum,s)=>sum+s.width,0),height=vertical?surfaces.reduce((sum,s)=>sum+s.height*width/s.width,0):Math.max(...surfaces.map(s=>s.height));
      const currentSurface=surfaces[visualPages.indexOf(at)],fitHeight=vertical?currentSurface.height*width/currentSurface.width:height;
      const fitted=layout.fit==='width'?viewport.width/width:layout.fit==='height'?viewport.height/fitHeight:Math.min(viewport.width/width,viewport.height/fitHeight);
      const requested=zoom?.kind==='scale'?zoom.value:fitted;
      if(!Number.isFinite(requested)||requested<=0||!Number.isFinite(width)||!Number.isFinite(height))throw new Error('page_invalid');
      if(vertical){
        const slots=new Map<number,VerticalSlot>();
        const minPage=visualPages[0]!,maxPage=visualPages[visualPages.length-1]!;
        const topSpacer=document.createElement('div'),bottomSpacer=document.createElement('div');
        topSpacer.dataset.readerSpacer='top';bottomSpacer.dataset.readerSpacer='bottom';
        topSpacer.style.flex='none';bottomSpacer.style.flex='none';
        Object.assign(next.style,{position:'relative',display:'flex',flexDirection:'column',flex:'none',alignItems:'center',width:`${width*requested}px`,minWidth:'0',margin:'0 auto'});
        next.append(topSpacer);
        for(let i=0;i<surfaces.length;i++){
          const idx=visualPages[i]!,surface=surfaces[i]!,renderScale=requested*width/surface.width,h=surface.height*renderScale;
          knownHeights.set(idx,h);
          const target=document.createElement('div');target.dataset.readerPage=String(idx);
          Object.assign(target.style,{position:'relative',flex:'none',width:`${surface.width*renderScale}px`,height:`${h}px`,overflow:'hidden'});
          next.append(target);
          const rel=await surface.mount(target,renderScale,operation);throwIfAborted(operation);
          releases.push(rel);slots.set(idx,{el:target,release:rel,height:h});
        }
        next.append(bottomSpacer);
        const fallback=estimatedHeight(width,requested);
        topSpacer.style.height=`${sumHeights(0,minPage,fallback)}px`;
        bottomSpacer.style.height=`${sumHeights(maxPage+1,pageCount,fallback)}px`;
        return {next,releases,created,visualPages,vertical,layout,flat:{requested,fitted,width,geometry:undefined},verticalMounted:{topSpacer,bottomSpacer,slots,minPage,maxPage}};
      }
      Object.assign(next.style,{position:'relative',display:'flex',flexDirection:'row',flex:'none',alignItems:'center',width:`${width*requested}px`,height:`${height*requested}px`,minWidth:'0',margin:'auto'});
      for(let i=0;i<surfaces.length;i++){
        const surface=surfaces[i],renderScale=requested,target=document.createElement('div');target.dataset.readerPage=String(visualPages[i]);
        Object.assign(target.style,{position:'relative',flex:'none',width:`${surface.width*renderScale}px`,height:`${surface.height*renderScale}px`,overflow:'hidden'});next.append(target);
        releases.push(await surface.mount(target,renderScale,operation));throwIfAborted(operation);
      }
      return {next,releases,created,visualPages,vertical,layout,flat:{requested,fitted,width,geometry:surfaces.length===1?{page:at,width:surfaces[0].width,height:surfaces[0].height,scale:requested,fittedScale:fitted}:undefined}};
    }catch(error){
      releaseAll('page release',releases.reverse());for(const entry of created.values())entry.surface.dispose();
      for(const loading of joined.values())void loading.then(({surface})=>surface.dispose(),()=>{});
      throw error;
    }
  }
  async function syncVerticalWindow(at:number,taskSignal:AbortSignal):Promise<void>{
    const vs=verticalState;
    if(!vs||closed)return;
    const winStart=Math.max(0,at-1),winEnd=Math.min(pageCount-1,at+2);
    const reqWidth=requestWidthFor(1);
    // Load any missing pages for the new window before mutating DOM.
    const toMount:number[]=[];
    for(let idx=winStart;idx<=winEnd;idx++)if(!vs.slots.has(idx))toMount.push(idx);
    /** The element this page goes before, in page order. */
    const after=(idx:number)=>{
      let next=Infinity,before:HTMLElement=vs.bottomSpacer;
      for(const held of [vs.slots,vs.gaps])for(const [other,{el}] of held)if(other>idx&&other<next){next=other;before=el;}
      return before;
    };
    const mountPage=async(idx:number)=>{
      let surface=surfacesByPage.get(idx);
      if(!surface){
        const loaded=await requestPage(idx,reqWidth,taskSignal);
        if(taskSignal.aborted||closed||verticalState!==vs){loaded.surface.dispose();return;}
        // The look-ahead that shared this load may have kept the page first.
        surface=surfacesByPage.get(idx);
        if(surface)loaded.surface.dispose();
        else{surface=loaded.surface;if(surface.width>surface.height)doublePages.add(idx);touchSurface(idx,surface,loaded.width);}
      }else touchSurface(idx,surface);
      if(closed||verticalState!==vs||vs.slots.has(idx))return;
      const renderScale=vs.requested*vs.width/surface.width,h=surface.height*renderScale,gap=vs.gaps.get(idx);
      const prevEst=gap?.height??knownHeights.get(idx)??estimatedHeight(vs.width,vs.requested);
      const target=document.createElement('div');target.dataset.readerPage=String(idx);
      Object.assign(target.style,{position:'relative',flex:'none',width:`${surface.width*renderScale}px`,height:`${h}px`,overflow:'hidden'});
      const rel=await surface.mount(target,renderScale,taskSignal);
      if(taskSignal.aborted||closed||verticalState!==vs){rel();return;}
      knownHeights.set(idx,h);
      // In ascending page order between topSpacer and bottomSpacer.
      vs.container.insertBefore(target,after(idx));
      gap?.el.remove();vs.gaps.delete(idx);
      vs.slots.set(idx,{el:target,release:rel,height:h});
      if(idx<vs.minPage||gap&&idx<page){
        // Above the viewport: compensate scrollTop only by any estimation delta.
        const delta=h-prevEst;
        if(Math.abs(delta)>0.5)host.scrollTop=Math.max(0,host.scrollTop+delta);
      }
    };
    for(const idx of toMount){
      throwIfAborted(taskSignal);
      // One page that cannot be loaded keeps its place and is tried again; the others still show.
      try{await mountPage(idx);}
      catch(error){
        if(taskSignal.aborted||closed||verticalState!==vs)throw error;
        if(vs.gaps.has(idx))continue;
        const el=document.createElement('div'),height=knownHeights.get(idx)??estimatedHeight(vs.width,vs.requested);el.dataset.readerPage=String(idx);
        Object.assign(el.style,{position:'relative',flex:'none',width:`${vs.width*vs.requested}px`,height:`${height}px`});
        vs.container.insertBefore(el,after(idx));vs.gaps.set(idx,{el,height});
      }
      if(closed||verticalState!==vs)return;
    }
    if(closed||verticalState!==vs)return;
    // Remove slots outside [winStart, winEnd] while keeping their surfaces in the LRU cache.
    for(const [idx,slot] of [...vs.slots]){
      if(idx<winStart||idx>winEnd){slot.release();slot.el.remove();vs.slots.delete(idx);}
    }
    for(const [idx,gap] of [...vs.gaps])if(idx<winStart||idx>winEnd){gap.el.remove();vs.gaps.delete(idx);}
    vs.minPage=winStart;vs.maxPage=winEnd;
    const fallback=estimatedHeight(vs.width,vs.requested);
    vs.topSpacer.style.height=`${sumHeights(0,winStart,fallback)}px`;
    vs.bottomSpacer.style.height=`${sumHeights(winEnd+1,pageCount,fallback)}px`;
    const visible=[...vs.slots.keys()].sort((a,b)=>a-b);
    activePages=visible;
    evictSurfaces(keepSet(visible));
    preloadAdjacent(at,plan(at));
  }
  async function render(at:number,taskSignal:AbortSignal,anchorOffset?:number,held?:HeldPlace):Promise<void>{
    if(closed)throw new Error('reader_closed');throwIfAborted(taskSignal);
    if(!Number.isInteger(at)||at<0||at>=pageCount)throw new Error('page_invalid');
    const controller=new AbortController(),superseded=pending;pending=controller;const current=++version;
    if(gesture?.released){gesture.claimed=true;clearTimeout(gesture.timer);}
    // The spread already showing beside a swipe is the one this turn lands on; anything else is stale.
    const shown=peek?.at===at?peek:undefined;if(shown){shown.taken=true;peek=undefined;}
    const task=abortScope([signal,controller.signal,taskSignal]),operation=task.signal;
    // This turn joins the loads it shares with the work it replaces before that work stops, so they carry on.
    const composing=shown?undefined:compose(at,operation);
    superseded?.abort();cancelPreload();if(!shown)dropPeek();
    rendering++;let built:Composed|undefined,swapped=false;
    try{
      if(shown){const stop=()=>shown.controller.abort();operation.addEventListener('abort',stop,{once:true});
        try{built=await shown.ready;}finally{operation.removeEventListener('abort',stop);shown.scope.dispose();}
        if(built&&shown.restore)Object.assign(built.next.style,shown.restore);built?.next.removeAttribute('aria-hidden');
        throwIfAborted(operation);
      }
      built??=await (composing??compose(at,operation));
      if(closed||current!==version)throw abortReason(controller.signal);
      const {next,releases,created,visualPages,vertical,layout}=built;
      if(built.fold){swap(next,releases,turnFrom(at,false));swapped=true;foldPanes=built.fold.panes;page=at;scale=built.fold.applied;fittedScale=built.fold.fitted;verticalWidth=undefined;pageGeometry=undefined;}
      else{
        const flat=built.flat!;
        // For vertical mode, slot cleanup is owned by verticalState instead of cleanup[] so incremental
        // unmount releases each slot cleanly on its own.
        swap(next,built.verticalMounted?[]:releases,turnFrom(at,vertical));swapped=true;
        if(built.verticalMounted)verticalState={container:next,...built.verticalMounted,gaps:new Map(),width:flat.width,requested:flat.requested,fitted:flat.fitted};
        foldPanes=undefined;page=at;scale=flat.requested;fittedScale=flat.fitted;if(vertical)verticalWidth=flat.width;pageGeometry=flat.geometry;
      }
      for(const [index,entry]of created){
        const old=surfacesByPage.get(index);
        if(old&&old!==entry.surface){const owner=turning;if(owner)owner.defer(()=>old.dispose());else old.dispose();}
        touchSurface(index,entry.surface,entry.width);
      }
      for(const index of visualPages){const s=surfacesByPage.get(index);if(s)touchSurface(index,s);}
      activePages=visualPages;
      evictSurfaces(keepSet(visualPages));
      updateTouchAction();
      if(foldPanes){for(const {clip} of foldPanes.values()){clip.scrollLeft=0;clip.scrollTop=0;}}
      else{host.scrollLeft=landing(parseFloat(next.style.width)||0);host.scrollTop=vertical?(next.querySelector<HTMLElement>(`[data-reader-page="${at}"]`)!.offsetTop+(anchorOffset??(held?held.top*(verticalState?.slots.get(at)?.height??0):0))):0;}
      if(held&&!vertical){const box=foldPanes?.get(at)?.clip??host;box.scrollTop=held.top*box.scrollHeight;
        if(held.left!==undefined&&box.scrollWidth>box.clientWidth+1)box.scrollLeft=held.left*box.scrollWidth;}
      turning?.hold();
      location=locate();options.onLocation(location);
      preloadAdjacent(at,layout);
    }catch(error){if(built&&!swapped)discard(built);throw error;}finally{rendering--;task.dispose();if(!rendering&&gesture?.released)settleBack();}
  }
  // Paged swipe motion: at fit, in paged layout, a horizontal touch drag moves the spread with the
  // finger (also under reduced motion: finger tracking stays) while the neighbouring spread is built
  // beside it. Past a quarter of the width or a flick it asks the chrome for the turn, and swap() settles
  // from the release; otherwise, at a book edge, or when nothing turns, it springs back.
  // A spread wider than the screen is panned first: a drag turns the page only from the edge it is already at. One that
  // reaches the edge on the way carries on into the turn, but only by distance (`panned`), so a quick pan to see the
  // rest of a spread does not leave it; `wide` holds the way it went, and coming back the other way pans again.
  let gesture:{id:number;element:HTMLElement;x:number;base:number;offset:number;velocity:number;samples:DragSample[];panned:boolean;wide?:number;released:boolean;claimed:boolean;timer?:ReturnType<typeof setTimeout>}|undefined;
  let peek:{at:number;side:1|-1;controller:AbortController;scope:ReturnType<typeof abortScope>;ready:Promise<Composed|undefined>;built?:Composed;restore?:Partial<CSSStyleDeclaration>;taken:boolean}|undefined;
  let settling:{finish:()=>void}|undefined;
  const settled=()=>{const running=settling;settling=undefined;running?.finish();};
  const forgetGesture=()=>{const held=gesture;gesture=undefined;if(!held)return;clearTimeout(held.timer);held.element.style.transform='';};
  const discardPeek=(held:NonNullable<typeof peek>)=>{if(held.built)discard(held.built);held.controller.abort();held.scope.dispose();};
  const dropPeek=()=>{const held=peek;peek=undefined;if(held)discardPeek(held);};
  const neighbour=(side:1|-1)=>((side===1)!==(direction()==='rtl')?plan().nextPage:plan().previousPage)??undefined;
  const paint=()=>{const held=gesture;if(!held)return;held.element.style.transform=`translateX(${held.offset}px)`;
    if(peek?.built&&!peek.taken)peek.built.next.style.transform=`translateX(${held.offset+peek.side*host.clientWidth}px)`;};
  const showPeek=(at:number,side:1|-1)=>{
    const controller=new AbortController(),scope=abortScope([signal,controller.signal]);
    const entry:NonNullable<typeof peek>={at,side,controller,scope,taken:false,ready:Promise.resolve(undefined)};
    entry.ready=compose(at,scope.signal).then(built=>{
      if(entry.taken)return built;
      if(peek!==entry||closed){discard(built);return undefined;}
      const next=built.next,{position,left,top,margin,pointerEvents,transform,clipPath}=next.style;entry.restore={position,left,top,margin,pointerEvents,transform,clipPath};
      const w=parseFloat(next.style.width)||0,h=parseFloat(next.style.height)||0;
      Object.assign(next.style,{position:'absolute',left:`${host.scrollLeft+Math.max(0,(host.clientWidth-w)/2)-landing(w)}px`,top:`${host.scrollTop+Math.max(0,(host.clientHeight-h)/2)}px`,margin:'0',pointerEvents:'none',clipPath:landingClip(w)});
      next.setAttribute('aria-hidden','true');entry.built=built;host.append(next);paint();return built;
    },()=>undefined);
    peek=entry;
  };
  const settleBack=()=>{
    const held=gesture;gesture=undefined;if(!held){dropPeek();return;}clearTimeout(held.timer);settled();
    // The neighbour returns beside the page rather than vanishing; it is released when both are home.
    const beside=peek?.built&&!peek.taken?peek:undefined;if(!beside)dropPeek();else peek=undefined;
    const element=held.element,width=host.clientWidth;
    if(!element.isConnected||!held.offset||typeof element.animate!=='function'){element.style.transform='';if(beside)discardPeek(beside);moving(false);return;}
    const reduce=reducedMotion(),frames=reduce?{values:[held.offset,0],duration:160}:settleFrames(held.offset,0,held.velocity),timing={duration:frames.duration,easing:'linear'};
    element.style.transform='';
    const animations=[element.animate(frames.values.map(x=>({transform:`translateX(${x}px)`})),timing)];
    if(beside){const next=beside.built!.next;next.style.transform=`translateX(${beside.side*width}px)`;animations.push(next.animate(frames.values.map(x=>({transform:`translateX(${x+beside.side*width}px)`})),timing));}
    const run={finish:()=>{for(const animation of animations)animation.cancel();if(beside)discardPeek(beside);if(settling===run)settling=undefined;moving(false);}};
    settling=run;animations[0].onfinish=run.finish;
  };
  const currentShift=(element:Element)=>{try{const value=getComputedStyle(element).transform;return value&&value!=='none'?new DOMMatrixReadOnly(value).m41:0;}catch{return 0;}};
  const startSwipe=(event:PointerEvent,origin:number,panned=false)=>{
    turning?.finish();const element=host.firstElementChild as HTMLElement|null;if(!element)return false;
    const base=settling?currentShift(element):0;settled();
    gesture={id:event.pointerId,element,x:origin,base,offset:base,velocity:0,samples:[],panned,wide:overhang()>1?Math.sign(event.clientX-origin):undefined,released:false,claimed:false};moving(true);return true;
  };
  const trackSwipe=(event:PointerEvent)=>{
    const held=gesture!;let offset=held.base+event.clientX-held.x;const side:1|-1=offset<0?1:-1,at=neighbour(side);
    // A book edge resists instead of revealing nothing.
    if(at===undefined)offset=held.base+(event.clientX-held.x)/3;
    held.offset=offset;sampleDrag(held.samples,event.timeStamp,event.clientX);
    if(peek&&(peek.side!==side||peek.at!==at))dropPeek();
    if(!peek&&at!==undefined)showPeek(at,side);
    paint();
  };
  const releaseSwipe=(event:PointerEvent)=>{
    const held=gesture!;held.released=true;
    sampleDrag(held.samples,event.timeStamp,event.clientX);held.velocity=dragVelocity(held.samples);
    const rtl=direction()==='rtl',intent=event.type==='pointerup'&&view.canTurnAtFit!()?pageGesture(host.clientWidth,held.offset,held.panned?0:held.velocity,rtl):0;
    const target=(intent===1?plan().nextPage:intent===-1?plan().previousPage:undefined)??undefined;
    if(target===undefined){settleBack();return;}
    // Nothing claims the turn (an open panel, turns disabled): spring back rather than hold.
    held.timer=setTimeout(()=>{if(gesture===held&&!held.claimed)settleBack();},250);
    options.onSurfaceInput?.({kind:'swipe',direction:(intent===1)!==rtl?'left':'right'});
  };
  const pointers=new Map<number,{x:number;y:number}>();
  let pinchState:{distance:number;startScale:number;currentScale:number;originX:number;originY:number;element:HTMLElement|null}|undefined;
  let drag:{x:number;y:number;left:number;top:number;mode?:'pan'|'swipe'}|undefined,tap:{id:number;x:number;y:number;multiple:boolean;moved:boolean}|undefined;
  let pendingTap:{timer:ReturnType<typeof setTimeout>;x:number;y:number;time:number}|undefined;
  const clearTap=()=>{if(pendingTap){clearTimeout(pendingTap.timer);pendingTap=undefined;}};
  const gestureZoom=(next:Zoom)=>{void view.setZoom!(next,signal).then(()=>{if(!closed)options.onSurfaceInput?.({kind:'activity'});}).catch(()=>{});};
  const distance=()=>{const a=[...pointers.values()];return a.length===2?Math.hypot(a[1].x-a[0].x,a[1].y-a[0].y):undefined;};
  const midpoint=()=>{const a=[...pointers.values()];return a.length===2?{x:(a[0].x+a[1].x)/2,y:(a[0].y+a[1].y)/2}:undefined;};
  const clearPinchTransform=(el:HTMLElement|null)=>{if(!el)return;el.style.transform='';el.style.transformOrigin='';el.style.willChange='';};
  const onDown=(event:PointerEvent)=>{
    // A completed centre tap owns the chrome toggle. Do not wake it on
    // contact first, which would invert the user's hidden/shown intention.
    if(!tap)tap={id:event.pointerId,x:event.clientX,y:event.clientY,multiple:false,moved:false};else{tap.multiple=true;clearTap();options.onSurfaceInput?.({kind:'activity'});}
    // PDF text selection must retain browser handles and native selection semantics.
    if(event.pointerType!=='touch'&&(event.target as Element)?.closest?.('[data-reader-text] span'))return;
    pointers.set(event.pointerId,{x:event.clientX,y:event.clientY});try{host.setPointerCapture?.(event.pointerId);}catch{/* synthetic pointers */}
    if(pointers.size===1){const hit=(event.target as Element|null)?.closest?.('[data-reader-page]');const clip=hit instanceof HTMLElement?foldPanes?.get(Number(hit.dataset.readerPage))?.clip:undefined;const pane=clip&&clip===hit?clip:undefined;dragPane=pane;gesturePage=pane?Number(pane.dataset.readerPage):undefined;const at=pane?{left:pane.scrollLeft,top:pane.scrollTop}:scrollState();drag={x:event.clientX,y:event.clientY,left:at.left,top:at.top};}else{
      if(gesture&&!gesture.released)settleBack();
      const d=distance(),mid=midpoint();
      if(d&&d>0&&mid){
        const el=host.firstElementChild as HTMLElement|null;
        const rect=el?.getBoundingClientRect();
        pinchState={distance:d,startScale:scale,currentScale:scale,originX:rect?mid.x-rect.left:0,originY:rect?mid.y-rect.top:0,element:el};
      }else pinchState=undefined;
      drag=undefined;dragPane=undefined;
    }
  };
  const onMove=(event:PointerEvent)=>{
    if(!pointers.has(event.pointerId))return;
    if(tap?.id===event.pointerId&&Math.hypot(event.clientX-tap.x,event.clientY-tap.y)>=8)tap.moved=true;
    if(pointers.size>1||tap?.moved)options.onSurfaceInput?.({kind:'activity'});
    pointers.set(event.pointerId,{x:event.clientX,y:event.clientY});const nextDistance=distance();
    if(pinchState&&nextDistance){
      // Smooth GPU pinch-zoom: scale via CSS transform during pointermove, then commit
      // one crisp canvas/TextLayer re-render on pointer settle.
      const next=Math.max(.05,Math.min(8,pinchState.startScale*nextDistance/pinchState.distance));
      pinchState.currentScale=next;
      const ratio=next/pinchState.startScale;
      if(pinchState.element){
        pinchState.element.style.willChange='transform';
        pinchState.element.style.transformOrigin=`${pinchState.originX}px ${pinchState.originY}px`;
        pinchState.element.style.transform=`scale(${ratio})`;
      }
    }
    else if(drag&&tap?.moved){
      // In vertical webtoon mode at fit, let touch scrolling run natively on the compositor.
      if(event.pointerType==='touch'&&direction()==='vertical'&&view.canTurnAtFit!())return;
      const dx=event.clientX-drag.x,scroller=dragPane??host;
      const turns=event.pointerType!=='mouse'&&Math.abs(dx)>Math.abs(event.clientY-drag.y)&&direction()!=='vertical'&&view.canTurnAtFit!();
      if(!drag.mode&&turns)turning?.finish();
      const reach=dragPane?dragPane.scrollWidth-dragPane.clientWidth:overhang();
      if(!drag.mode)drag.mode=turns&&(dx<0?reach-scroller.scrollLeft:scroller.scrollLeft)<=1&&startSwipe(event,drag.x)?'swipe':'pan';
      if(drag.mode==='swipe'){
        if(gesture?.id!==event.pointerId||gesture.released)return;
        if(!gesture.wide||gesture.base||Math.sign(event.clientX-gesture.x)!==-gesture.wide){trackSwipe(event);return;}
        forgetGesture();dropPeek();moving(false);
        drag={x:event.clientX,y:event.clientY,left:scroller.scrollLeft,top:scroller.scrollTop,mode:'pan'};return;
      }
      const wanted=drag.left-dx,past=wanted<0?wanted:Math.max(0,wanted-reach);
      if(turns&&reach>1&&Math.abs(past)>=8){
        scroller.scrollLeft=past<0?0:reach;
        if(startSwipe(event,event.clientX+past,true)){drag.mode='swipe';trackSwipe(event);return;}
      }
      if(dragPane){dragPane.scrollLeft=Math.max(0,drag.left+drag.x-event.clientX);dragPane.scrollTop=Math.max(0,drag.top+drag.y-event.clientY);}else scrollTo(drag.left+drag.x-event.clientX,drag.top+drag.y-event.clientY);scheduleViewport();}
  };
  const onUp=(event:PointerEvent)=>{if(gesture&&!gesture.released&&gesture.id===event.pointerId)releaseSwipe(event);dragPane=undefined;
    pointers.delete(event.pointerId);
    if(pinchState&&pointers.size<2){
      const settledPinch=pinchState;pinchState=undefined;
      if(Math.abs(settledPinch.currentScale-settledPinch.startScale)>1e-4){
        if(settledPinch.element)settledPinch.element.style.willChange='';
        gestureZoom({kind:'scale',value:settledPinch.currentScale});
      }else clearPinchTransform(settledPinch.element);
    }
    drag=undefined;if(!pointers.size)gesturePage=undefined;
    if(tap?.id===event.pointerId){
      const candidate=tap;tap=undefined;
      if(!candidate.multiple&&!candidate.moved&&event.type==='pointerup'&&Math.hypot(event.clientX-candidate.x,event.clientY-candidate.y)<8&&document.getSelection()?.isCollapsed!==false){
        const rect=host.getBoundingClientRect();if(rect.width<=0)return;
        if(pendingTap&&event.timeStamp-pendingTap.time<=300&&Math.hypot(event.clientX-pendingTap.x,event.clientY-pendingTap.y)<24){clearTap();onDouble();}
        else{
          clearTap();const fraction=Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width)),atVersion=version;
          const timer=setTimeout(()=>{pendingTap=undefined;if(!closed&&version===atVersion)options.onSurfaceInput?.({kind:'tap',fraction});},300);
          pendingTap={timer,x:event.clientX,y:event.clientY,time:event.timeStamp};
        }
      }
    }
  };
  const onKey=(event:KeyboardEvent)=>{
    const target=event.target as HTMLElement;
    options.onSurfaceInput?.({kind:'key',key:event.key,shift:event.shiftKey,alt:event.altKey,ctrl:event.ctrlKey,meta:event.metaKey,editable:!!target.closest?.('input,textarea,select,[contenteditable=true]')||document.getSelection()?.isCollapsed===false,preventDefault:()=>event.preventDefault()});
  };
  const onWheel=(event:WheelEvent)=>{if(!event.ctrlKey)return;event.preventDefault();gestureZoom({kind:'scale',value:Math.max(.05,Math.min(8,scale*Math.exp(-event.deltaY*.002)))});};
  const onDouble=()=>{gestureZoom(zoom?.kind==='scale'?{kind:'fit',value:'page'}:{kind:'scale',value:Math.min(8,scale*2)});};
  const view:ReaderView<P>={
    async navigate(target,taskSignal){
      mutation++;clearTap();
      let at=page;
      if(target.kind==='next')at=plan().nextPage??page;
      else if(target.kind==='previous')at=plan().previousPage??page;
      else if(target.kind==='progression'){if(!Number.isFinite(target.value)||target.value<0||target.value>1)throw new Error('page_invalid');at=Math.round(target.value*(pageCount-1));}
      else if(target.kind==='location'){if(target.location.format==='epub'||target.location.format!==format)throw new Error('page_invalid');at=target.location.page;}
      else throw new Error('page_invalid');
      await render(at,taskSignal);
    },
    async applyPreferences(next,taskSignal){
      throwIfAborted(taskSignal);const own=++mutation,previous=preferences,before=plan(),held=scrollState();preferences=next;
      const after=plan(),samePages=before.visualPages.join(',')===after.visualPages.join(',');
      if(samePages&&before.fit===after.fit&&before.direction===after.direction)return;
      const place=samePages&&before.direction===after.direction?holdPlace():undefined;
      try{await render(page,taskSignal,undefined,place);if(samePages&&zoom?.kind==='scale'){scrollTo(held.left,held.top,page);publishViewport();}}
      catch(error){if(own===mutation)preferences=previous;throw error;}
    },
    // The same page at another size keeps the reader's place in it: a tall page is many screens long.
    async resize(next,taskSignal){const own=++mutation,previous=viewport,before=plan(),held=holdPlace();viewport=next;
      const place=before.visualPages.join(',')===plan().visualPages.join(',')?held:undefined;
      try{await render(page,taskSignal,undefined,place);}catch(error){if(own===mutation)viewport=previous;throw error;}},
    getLocation(){return location;},
    async setZoom(next,taskSignal){
      if(next.kind==='scale'&&(!Number.isFinite(next.value)||next.value<.05||next.value>8)||next.kind==='fit'&&!['page','width','height','spread'].includes(next.value))throw new Error('zoom_invalid');
      const own=++mutation,previous=zoom,anchor=gesturePage??page,held=scrollState(anchor),x=(held.left+held.width/2)/scale,y=(held.top+held.height/2)/scale;zoom=next;
      try{await render(page,taskSignal);scrollTo(x*scale-held.width/2,y*scale-held.height/2,anchor);publishViewport();}catch(error){if(own===mutation)zoom=previous;throw error;}
    },
    getZoom(){return {scale,...zoom?.kind==='scale'?{}:{fit:plan().fit}};},
    canTurnAtFit(){return zoom?.kind!=='scale'||Math.abs(scale-fittedScale)<=1e-6;},
    async pan(position,taskSignal){throwIfAborted(taskSignal);if(closed||!Number.isFinite(position.x)||!Number.isFinite(position.y))throw new Error('pan_invalid');scrollTo(position.x,position.y,page);publishViewport();},
    dispose(){if(closed)return;closed=true;version++;cancelPreload();stopRetry();if(pinchState){clearPinchTransform(pinchState.element);pinchState=undefined;}turning?.finish();settled();dropPeek();if(gesture)clearTimeout(gesture.timer);gesture=undefined;clearTap();if(viewportFrame!==undefined){cancelAnimationFrame(viewportFrame);viewportFrame=undefined;}pending?.abort();lifetime.abort();scope.dispose();clean();for(const surface of surfacesByPage.values())surface.dispose();surfacesByPage.clear();surfaceWidths.clear();knownHeights.clear();paneStyle.remove();host.remove();}
  };
  const inferVerticalPage=():number|undefined=>{
    const vs=verticalState;
    if(!vs)return undefined;
    const fallback=estimatedHeight(vs.width,vs.requested);
    const center=Math.max(0,host.scrollTop+(host.clientHeight||viewport.height)/2);
    let y=0;
    for(let i=0;i<pageCount;i++){
      const h=knownHeights.get(i)??fallback;
      if(center<y+h)return i;
      y+=h;
    }
    return pageCount-1;
  };
  const finishScroll=()=>{
    scrolling=false;
    if(!closed&&scrollDirty){scrollDirty=false;onScroll();}
  };
  /** Brings the pages around `at` in. While one of them cannot be loaded it is tried again, less often
   * each time: a reader resting on that page never scrolls, so nothing else would ask for it. */
  const fillWindow=async(at:number)=>{
    stopRetry();scrolling=true;
    try{await syncVerticalWindow(at,signal);}catch{/* closed, or replaced by another layout */}
    if(!closed&&verticalState?.gaps.size){
      retryTimer=setTimeout(()=>{retryTimer=undefined;if(!closed&&!scrolling&&!rendering&&verticalState)void fillWindow(page);},Math.min(RETRY_MAX_MS,RETRY_FIRST_MS*2**retries++));
    }else retries=0;
    finishScroll();
  };
  const onScroll=()=>{
    clearTap();if(closed||rendering)return;
    if(scrolling){scrollDirty=true;return;}
    scrollDirty=false;
    options.onSurfaceInput?.({kind:'activity'});scheduleViewport();
    if(direction()!=='vertical')return;
    const bounds=host.getBoundingClientRect();let greatest=0,visible:HTMLElement|undefined;
    for(const element of host.querySelectorAll<HTMLElement>('[data-reader-page]')){
      const rect=element.getBoundingClientRect(),intersection=Math.max(0,Math.min(bounds.bottom,rect.bottom)-Math.max(bounds.top,rect.top));
      if(intersection>greatest){greatest=intersection;visible=element;}
    }
    const at=visible?Number(visible.dataset.readerPage):inferVerticalPage();
    if(at===undefined||!Number.isInteger(at)||at<0||at>=pageCount)return;
    if(at===page){if(location&&location.atEnd!==reachedEnd())options.onLocation(locate());return;}
    page=at;location=locate();options.onLocation(location);
    mutation++;
    if(verticalState){
      retries=0;
      void fillWindow(at).then(()=>{if(!closed)options.onSurfaceInput?.({kind:'activity'});});
    }else{
      scrolling=true;
      const offset=visible?host.scrollTop-visible.offsetTop:0;
      void render(at,signal,offset).then(()=>{if(!closed)options.onSurfaceInput?.({kind:'activity'});}).catch(()=>{}).finally(finishScroll);
    }
  };
  host.addEventListener('pointerdown',onDown,{signal});host.addEventListener('pointermove',onMove,{signal});host.addEventListener('pointerup',onUp,{signal});host.addEventListener('pointercancel',onUp,{signal});host.addEventListener('wheel',onWheel,{passive:false,signal});
  host.addEventListener('keydown',onKey,{signal});host.addEventListener('focusin',()=>options.onSurfaceInput?.({kind:'activity'}),{signal});
  host.addEventListener('scroll',onScroll,{passive:true,signal});
  signal.addEventListener('abort',()=>{void view.dispose();},{once:true});
  try{await render(0,signal);throwIfAborted(signal);options.container.append(host);
    // Nothing scrolls before it is in the page.
    if(direction()==='rtl')host.scrollLeft=overhang();
    return view;}catch(error){await releaseQuietlyAsync('pdf view dispose',()=>view.dispose());throw error;}
}
