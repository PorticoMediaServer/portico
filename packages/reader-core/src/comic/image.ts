import {ComicInputError} from './zip.ts';

export type RasterInfo=Readonly<{mime:'image/jpeg'|'image/png'|'image/webp'|'image/gif'|'image/avif';width:number;height:number}>;
const invalid=():never=>{throw new ComicInputError('image_invalid');};
function readAvifDimensions(bytes:Uint8Array,view:DataView,ascii:(at:number,n:number)=>string):{width:number;height:number}|null {
  if(bytes.length<16||ascii(4,4)!=='ftyp')return null;
  const ftypSize=view.getUint32(0);
  if(ftypSize<16||ftypSize>bytes.length)return null;
  const major=ascii(8,4);
  let isAvif=major==='avif'||major==='avis';
  for(let at=16;at+4<=ftypSize;at+=4){
    const brand=ascii(at,4);
    if(brand==='avif'||brand==='avis'){isAvif=true;break;}
  }
  if(!isAvif)return null;
  // Walk top-level boxes -> meta (fullbox: +4) -> iprp -> ipco -> ispe (fullbox: +4, uint32 width, uint32 height)
  const scan=(start:number,end:number,depth:number):{width:number;height:number}|null=>{
    if(depth>6)return null;
    for(let at=start;at+8<=end;){
      let size=view.getUint32(at);
      const type=ascii(at+4,4);
      let header=8;
      if(size===1){
        if(at+16>end)return null;
        const hi=view.getUint32(at+8),lo=view.getUint32(at+12);
        size=hi*0x100000000+lo;header=16;
      }else if(size===0){
        size=end-at;
      }
      if(size<header||at+size>end)return null;
      const bodyStart=at+header,bodyEnd=at+size;
      if(type==='ispe'&&bodyEnd-bodyStart>=12){
        return {width:view.getUint32(bodyStart+4),height:view.getUint32(bodyStart+8)};
      }
      if(type==='meta'&&bodyStart+4<bodyEnd){
        const found=scan(bodyStart+4,bodyEnd,depth+1);if(found)return found;
      }else if(type==='iprp'||type==='ipco'){
        const found=scan(bodyStart,bodyEnd,depth+1);if(found)return found;
      }
      at=bodyEnd;
    }
    return null;
  };
  return scan(ftypSize,Math.min(bytes.length,256*1024),0);
}
export function rasterInfo(bytes:Uint8Array):RasterInfo {
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  let mime:RasterInfo['mime'],width=0,height=0;
  const ascii=(at:number,n:number)=>String.fromCharCode(...bytes.subarray(at,at+n));
  if(bytes.length>=24&&bytes[0]===137&&ascii(1,7)==='PNG\r\n\x1a\n'&&ascii(12,4)==='IHDR'){
    mime='image/png';width=view.getUint32(16);height=view.getUint32(20);
  }else if(bytes.length>=10&&(ascii(0,6)==='GIF87a'||ascii(0,6)==='GIF89a')){
    mime='image/gif';width=view.getUint16(6,true);height=view.getUint16(8,true);
  }else if(bytes.length>=30&&ascii(0,4)==='RIFF'&&ascii(8,4)==='WEBP'){
    mime='image/webp';const kind=ascii(12,4);
    if(kind==='VP8X'){width=1+(bytes[24]|bytes[25]<<8|bytes[26]<<16);height=1+(bytes[27]|bytes[28]<<8|bytes[29]<<16);}
    else if(kind==='VP8 '&&bytes[23]===0x9d&&bytes[24]===0x01&&bytes[25]===0x2a){width=view.getUint16(26,true)&0x3fff;height=view.getUint16(28,true)&0x3fff;}
    else if(kind==='VP8L'&&bytes[20]===0x2f){const bits=view.getUint32(21,true);width=(bits&0x3fff)+1;height=(bits>>>14&0x3fff)+1;}
    else return invalid();
  }else if(bytes.length>=4&&bytes[0]===255&&bytes[1]===216){
    mime='image/jpeg';let at=2;
    while(at+4<=bytes.length){
      if(bytes[at++]!==255)return invalid();while(bytes[at]===255)at++;
      const marker=bytes[at++];if(marker===0xd9||marker===0xda)break;if(marker===1||marker>=0xd0&&marker<=0xd7)continue;
      if(at+2>bytes.length)return invalid();const length=view.getUint16(at);if(length<2||at+length>bytes.length)return invalid();
      if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)){if(length<8)return invalid();height=view.getUint16(at+3);width=view.getUint16(at+5);break;}at+=length;
    }
  }else if(bytes.length>=16&&ascii(4,4)==='ftyp'){
    const avif=readAvifDimensions(bytes,view,ascii);
    if(!avif)return invalid();
    mime='image/avif';width=avif.width;height=avif.height;
  }else return invalid();
  if(!width||!height)return invalid();
  if(width>32768||height>32768||width*height>40_000_000)throw new ComicInputError('image_limit');
  return Object.freeze({mime,width,height});
}

export type ComicInfoMetadata=Readonly<{
  title?:string;author?:string;direction?:'ltr'|'rtl';
  volume?:string;penciller?:string;inker?:string;colorist?:string;storyArc?:string;ageRating?:string;
  doublePages?:readonly number[];
}>;
/** Reads only inert metadata; never parses a DTD, external entity, or markup into DOM. */
export function comicInfo(bytes:Uint8Array):ComicInfoMetadata {
  if(bytes.length>128*1024)throw new ComicInputError('archive_limit');
  let xml:string;try{xml=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw new ComicInputError('archive_invalid');}
  if(/<!DOCTYPE|<!ENTITY/i.test(xml)||!/<ComicInfo(?:\s|>)/.test(xml))throw new ComicInputError('archive_invalid');
  const named:Record<string,string>={'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'"};
  // XML 1.0 §4.1 character references; only §2.2 Char values decode.
  const legalChar=(code:number)=>code===0x9||code===0xa||code===0xd||(code>=0x20&&code<=0xd7ff)||(code>=0xe000&&code<=0xfffd)||(code>=0x10000&&code<=0x10ffff);
  const reference=(ref:string)=>{
    if(named[ref])return named[ref]!;
    const hex=ref[2]==='x',code=Number.parseInt(ref.slice(hex?3:2,-1),hex?16:10);
    return legalChar(code)?String.fromCodePoint(code):ref;
  };
  const decodeRefs=(s:string)=>s.replace(/&(?:amp|lt|gt|quot|apos);|&#(?:x[0-9a-fA-F]+|[0-9]+);/g,reference).trim();
  const value=(name:string):string|undefined=>{
    const match=xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([^<]{0,2048})</${name}>`));
    return match?decodeRefs(match[1])||undefined:undefined;
  };
  const title=value('Title')??value('Series'),author=value('Writer'),manga=value('Manga');
  const volume=value('Volume'),penciller=value('Penciller'),inker=value('Inker'),colorist=value('Colorist');
  const storyArc=value('StoryArc'),rawAge=value('AgeRating'),ageRating=rawAge&&!/^unknown$/i.test(rawAge)?rawAge:undefined;
  const doubleSet=new Set<number>();
  for(const match of xml.matchAll(/<Page\b([^>]{0,1024})\/?>/gi)){
    const attrs=match[1]??'';
    const imgMatch=/\bImage\s*=\s*(?:"(\d{1,6})"|'(\d{1,6})')/i.exec(attrs);
    if(!imgMatch)continue;
    const idx=Number.parseInt(imgMatch[1]??imgMatch[2]!,10);
    if(!Number.isSafeInteger(idx)||idx<0)continue;
    const typeMatch=/\bType\s*=\s*(?:"([^"]{0,256})"|'([^']{0,256})')/i.exec(attrs);
    const dpMatch=/\bDoublePage\s*=\s*(?:"([^"]{0,32})"|'([^']{0,32})')/i.exec(attrs);
    const typeVal=typeMatch?.[1]??typeMatch?.[2]??'';
    const dpVal=dpMatch?.[1]??dpMatch?.[2]??'';
    if(/(?:^|[\s,])DoublePage(?:$|[\s,])/i.test(typeVal)||/^true$/i.test(dpVal.trim()))doubleSet.add(idx);
  }
  const doublePages=doubleSet.size?Object.freeze([...doubleSet].sort((a,b)=>a-b)):undefined;
  return Object.freeze({
    ...title?{title}:{},...author?{author}:{},
    ...manga?{direction:/^(?:YesAndRightToLeft|Yes)$/i.test(manga)?'rtl' as const:'ltr' as const}:{},
    ...volume?{volume}:{},...penciller?{penciller}:{},...inker?{inker}:{},...colorist?{colorist}:{},
    ...storyArc?{storyArc}:{},...ageRating?{ageRating}:{},...doublePages?{doublePages}:{},
  });
}
