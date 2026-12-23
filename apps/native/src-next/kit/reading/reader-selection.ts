import {Platform} from 'react-native';
import type {WebViewProps} from 'react-native-webview';
import {copyText} from '../../platform/clipboard';
import {readerAssetEntry} from '../../screens/read/asset-origin';

/** Words marked in a book are acted on by the page's own bar: colours, a note, Copy and Search. The
 * system's menu would cover it with a second Copy, so it is hidden, but only while nothing is lost by
 * that. Two things only the page knows are asked of it:
 * - what Copy should write, because a web view's own clipboard may be missing (Apple's custom scheme
 *   has none) or refused; the page's `navigator.clipboard` is answered by the app;
 * - whether a note or the search field is being typed in, where the system's menu is the only Paste. */
export const readerSelectionScript = `(function(){
  if(window.__readerSelection)return;window.__readerSelection=true;
  var post=function(value){window.ReactNativeWebView&&window.ReactNativeWebView.postMessage(JSON.stringify(value));};
  try{Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:function(text){post({kind:'reader-copy',text:String(text)});return Promise.resolve();}}});}catch(error){}
  var typing=false;
  var field=function(node){return !!node&&(node.isContentEditable===true||/^(INPUT|TEXTAREA)$/.test(node.tagName||''));};
  var tell=function(touched){var now=field(document.activeElement)||field(touched);if(now===typing)return;typing=now;post({kind:'reader-typing',typing:now});};
  document.addEventListener('focusin',function(){tell();},true);
  document.addEventListener('focusout',function(){setTimeout(tell,0);},true);
  document.addEventListener('pointerdown',function(event){tell(event.target);},true);
})();true;`;

/** The most text one Copy carries across, far more than a chapter. */
const COPY_LIMIT = 4 << 20;
export const readerThemes = ['light', 'sepia', 'dark', 'black'] as const;
export type ReaderTheme = typeof readerThemes[number];
/** What the page itself tells the app: the two above, and the theme it is drawn in whenever that changes. */
export type ReaderPageMessage = Readonly<{kind: 'reader-copy'; text: string} | {kind: 'reader-typing'; typing: boolean} | {kind: 'reader-theme'; theme: ReaderTheme}>;

/** One of these messages from the reader's own page, or nothing for any other message. */
export function readerPageMessage(url: string, message: string): ReaderPageMessage | undefined {
  if (!readerAssetEntry(url.split('#')[0]) || message.length > COPY_LIMIT || !/^\{"kind":"reader-(copy|typing|theme)"/.test(message)) return;
  let value: unknown;
  try {value = JSON.parse(message);} catch {return;}
  const {kind, text, typing, theme} = value as Record<string, unknown>;
  if (kind === 'reader-copy' && typeof text === 'string' && text) return {kind, text};
  if (kind === 'reader-theme') {const shown = readerThemes.find(value => value === theme); return shown && {kind, theme: shown};}
  return kind === 'reader-typing' && typeof typing === 'boolean' ? {kind, typing} : undefined;
}

/** The page has already been told its words were copied; every phone and tablet has the clipboard this writes to. */
export function copySelection(text: string): void {void copyText(text).catch(() => {});}

/** What the installed web view is given to keep its selection menu away. Android's menu is replaced as a
 * whole, by one with nothing in it; Apple's takes no replacement without also taking over the long press that
 * marks the words, so its entries are named here. Naming them stops only the commands sent to the view: the
 * WebView hook (scripts/patch-apple-reader-webview.mjs) also empties the menu itself, where iOS puts Look Up,
 * Translate, Search Web and Share. */
const APPLE_MENU: WebViewProps['suppressMenuItems'] = ['copy', 'cut', 'paste', 'replace', 'select', 'selectAll', 'lookup', 'translate', 'share', 'bold', 'italic', 'underline'];
export function hiddenSelectionMenu(os: string = Platform.OS): Partial<Pick<WebViewProps, 'menuItems' | 'suppressMenuItems'>> {
  return os === 'android' ? {menuItems: []} : {suppressMenuItems: APPLE_MENU};
}
