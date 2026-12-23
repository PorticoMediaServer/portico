import {clonePortableDto} from './clone-portable-dto.ts';
import type {ReadingAnnotation, ReadingAnnotationContent, ReadingAnnotationPort, ReadingAnnotationsPage} from './reading-annotations.ts';

export type ReadingAnnotationIntent = Readonly<{revision: number | undefined; signal: AbortSignal; isCurrent: () => boolean}>;
export type ReadingAnnotationState = Readonly<{entries: readonly ReadingAnnotation[]; revision?: number; nextCursor: string; loading: boolean; saving: boolean; error?: unknown}>;
const empty: ReadingAnnotationState = Object.freeze({entries: Object.freeze([]), nextCursor: '', loading: false, saving: false});
/** One captured profile/source session. No background loops, offline replay or re-anchoring. */
export class ReadingAnnotationService {
  private state: ReadingAnnotationState = Object.freeze({...empty, loading: true});
  private listeners = new Set<() => void>();
  private request?: AbortController;
  private disposed = false;
  constructor(readonly port: ReadingAnnotationPort, private readonly isCurrent: () => boolean) {}
  current = () => !this.disposed && !this.port.signal.aborted && this.port.manifest.canAnnotate === true && this.isCurrent();
  getSnapshot = () => this.current() ? this.state : empty;
  subscribe = (listener: () => void) => {this.listeners.add(listener);return () => {this.listeners.delete(listener);};};
  private publish(state: ReadingAnnotationState) {if (this.current()) {this.state = Object.freeze(state);this.listeners.forEach(listener => listener());}}
  private owns(request: AbortController) {return this.current() && this.request === request && !request.signal.aborted;}
  private accept(page: ReadingAnnotationsPage, append: boolean, error?: unknown) {
    if (append && page.revision !== this.state.revision) throw new Error('annotation_revision_changed');
    const entries = append ? [...this.state.entries, ...page.entries] : [...page.entries];
    if (entries.length > 5000 || new Set(entries.map(entry => entry.id)).size !== entries.length) throw new Error('invalid_reading_annotations');
    this.publish({entries: Object.freeze(entries), revision: page.revision, nextCursor: page.nextCursor, loading: false, saving: false, ...(error === undefined ? {} : {error})});
  }
  load = async (more = false): Promise<void> => {
    if (!this.current() || this.request || more && !this.state.nextCursor) return;
    const request = new AbortController();this.request = request;
    const cursor = more ? this.state.nextCursor : '', revision = more ? this.state.revision : undefined;
    this.publish({...this.state, loading: true, error: undefined});
    try {
      if (!this.owns(request)) return;
      const page = await this.port.annotations(cursor, revision, request.signal);
      if (this.owns(request)) this.accept(page, more);
    } catch (error) {if (this.owns(request)) this.publish({...this.state, revision: undefined, loading: false, saving: false, error});}
    finally {if (this.request === request) this.request = undefined;}
  };
  /** Whether a list the server gave shows this change made. One page of a longer list shows only what is on it. */
  private shows(page: ReadingAnnotationsPage, change: ReadingAnnotationContent | Readonly<{id: string; remove: true}>): boolean {
    const entry = page.entries.find(candidate => candidate.id === change.id);
    if ('remove' in change) return !entry && !page.nextCursor;
    return !!entry && entry.kind === change.kind && entry.text === change.text && entry.note === change.note && entry.colour === change.colour;
  }
  /**
   * Makes one change and reads the list again; true when it was made. `intent` answers only whether the
   * change may be sent: it holds what the reader had in front of them when they asked. Once sent it
   * belongs to the book, so turning the page or clearing the selection neither calls it back nor
   * leaves its answer unread. An answer that never came is settled by the list itself.
   */
  write = async (content: ReadingAnnotationContent | Readonly<{id: string; remove: true}>, intent: ReadingAnnotationIntent): Promise<boolean> => {
    const admitted = () => this.current() && !intent.signal.aborted && intent.isCurrent();
    if (!admitted() || this.request || intent.revision === undefined || this.state.revision !== intent.revision) return false;
    const expectedRevision = intent.revision, captured = clonePortableDto(content);
    const mutation = 'remove' in captured ? {operation: 'delete' as const, expectedRevision, id: captured.id}
      : {...captured, operation: 'upsert' as const, expectedRevision};
    const request = new AbortController();this.request = request;
    let saved = false, failure: unknown;
    try {
      this.publish({...this.state, saving: true, error: undefined});
      // A listener told of the save may have moved on; nothing has been sent yet.
      if (!this.owns(request) || !admitted() || this.state.revision !== expectedRevision) {
        if (this.owns(request)) this.publish({...this.state, saving: false});
        return false;
      }
      try {await this.port.mutateAnnotation(mutation, request.signal);saved = true;} catch (error) {failure = error;}
      if (!this.owns(request)) return false;
      try {
        const page = await this.port.annotations('', undefined, request.signal);
        if (!this.owns(request)) return false;
        if (this.shows(page, captured)) saved = true;
        this.accept(page, false, saved ? undefined : failure);
      } catch (error) {
        // Neither the change's answer nor the list: no later change may be based on what is shown.
        if (this.owns(request)) this.publish({...this.state, revision: undefined, loading: false, saving: false, error: failure ?? error});
      }
      return saved && this.current();
    } finally {if (this.request === request) this.request = undefined;}
  };
  dispose() {this.disposed = true;this.request?.abort();this.request = undefined;this.listeners.clear();this.state = empty;}
}
