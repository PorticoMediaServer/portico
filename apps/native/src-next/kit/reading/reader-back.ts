import {readerAssetEntry} from '../../screens/read/asset-origin';

/** Android's Back while a book is open. The page inside the reader draws its own panels (contents, settings, a menu), and
 * only that page knows whether one is open, so Back asks it: an open panel is sent Escape, the key each of them already
 * closes on, and the answer says whether there was one. Nothing but that answer crosses, matched to this one press. */
export function readerBackProbe(press: number): string {
  return `(function(){
  var open=Array.prototype.filter.call(document.querySelectorAll('[data-reader-panel],[role="dialog"],[role="menu"]'),
    function(node){return !node.inert&&node.getAttribute('data-state')!=='closed';}).pop();
  if(open)(open.contains(document.activeElement)?document.activeElement:open).dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
  window.ReactNativeWebView&&window.ReactNativeWebView.postMessage(JSON.stringify({kind:'reader-back',press:${Math.trunc(press)},closed:!!open}));
})();true;`;
}

/** The page's answer to one press, or nothing for any other message. */
export function readerBackAnswer(url: string, message: string): Readonly<{press: number; closed: boolean}> | undefined {
  if (!readerAssetEntry(url.split('#')[0]) || message.length > 128) return;
  let value: unknown;
  try {value = JSON.parse(message);} catch {return;}
  if (!value || typeof value !== 'object') return;
  const {kind, press, closed} = value as Record<string, unknown>;
  return kind === 'reader-back' && typeof press === 'number' && typeof closed === 'boolean' ? {press, closed} : undefined;
}

/** A page that has stopped answering must not hold the viewer in the book. */
export const READER_BACK_WAIT_MS = 500;

/** One Back at a time: the page closes its panel, or, with none open or no answer, the book closes. */
export function createReaderBack(ask: (script: string) => boolean, leave: () => void) {
  let press = 0, waiting: ReturnType<typeof setTimeout> | undefined;
  const settle = () => {if (waiting !== undefined) clearTimeout(waiting); waiting = undefined;};
  return {
    back(): void {
      if (waiting !== undefined) return;
      if (!ask(readerBackProbe(++press))) {leave(); return;}
      waiting = setTimeout(() => {settle(); leave();}, READER_BACK_WAIT_MS);
    },
    /** True when the message was an answer to Back, so nothing else reads it. */
    receive(url: string, message: string): boolean {
      const answer = readerBackAnswer(url, message);
      if (!answer) return false;
      if (waiting !== undefined && answer.press === press) {settle(); if (!answer.closed) leave();}
      return true;
    },
    dispose: settle,
  };
}
