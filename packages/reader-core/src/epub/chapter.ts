/** One contents entry's place in its section: a named fragment, the engine's own anchor, or neither. */
export type EpubTocPlace=Readonly<{label:string;fragment?:string;anchor?:number|((doc:Document)=>Node|Range|number|null)}>;

export function findFragmentNode(doc:Document,fragment:string):Node|null {
  return doc.getElementById(fragment)??doc.querySelector(`[name="${CSS.escape(fragment)}"]`);
}

/** Where a contents entry starts in its section's document; null when the document has no such place. An entry
 * without a fragment names the whole section, so it starts where the section does. The section's own CFI is not
 * resolved for this: it stops at the spine item and holds no path into the document. */
function entryStart(doc:Document,entry:EpubTocPlace):Range|null {
  const place=entry.fragment!==undefined?findFragmentNode(doc,entry.fragment):typeof entry.anchor==='function'?entry.anchor(doc):null;
  const range=doc.createRange();
  if(place!==null&&typeof place==='object') {
    if('startContainer' in place)range.setStart(place.startContainer,place.startOffset);
    else range.selectNodeContents(place);
  } else if(entry.fragment!==undefined)return null;
  else range.selectNodeContents(doc.body??doc.documentElement);
  range.collapse(true);return range;
}

/** The label of the nearest contents entry at or before the visible text. A label only decorates a reading
 * location: an entry that cannot be placed is passed over, and never costs the reader the location itself. */
export function chapterAt(visible:Range,entries:readonly EpubTocPlace[]):string|undefined {
  const doc=visible.startContainer.ownerDocument;
  if(!doc)return undefined;
  let nearest:Range|undefined,label:string|undefined;
  for(const entry of entries) {
    try {
      const start=entryStart(doc,entry);
      if(start&&start.compareBoundaryPoints(0,visible)<=0&&(!nearest||start.compareBoundaryPoints(0,nearest)>0)){nearest=start;label=entry.label;}
    }catch{/* This entry names no place in the document. */}
  }
  return label;
}
