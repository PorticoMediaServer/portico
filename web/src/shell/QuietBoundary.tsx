import {Component, type ReactNode} from 'react';
import {nextDelay, wait} from '@core/timer.ts';
import {PartLoadError, renewFailedParts} from './lazy-part';

const RETRY = {baseMs: 3000, maxMs: 60_000} as const;

/**
 * Around a part of the shell that no page owns. Its failure must not reach the last-resort page and
 * take the whole app, and whatever is playing, with it. `loadOnly` sets aside only code that did
 * not arrive; a fault in the part itself still says so. A part that did not arrive is asked for
 * again after a while, or, with `onFailure`, when the person next opens it.
 */
export class QuietBoundary extends Component<{children: ReactNode; loadOnly?: boolean; onFailure?: () => void}, {error?: unknown}> {
  state: {error?: unknown} = {};
  private failures = 0;
  private life?: AbortController;
  static getDerivedStateFromError(error: unknown) { return {error: error ?? new Error('The part failed.')}; }
  componentDidCatch(error: unknown) {
    renewFailedParts();
    const again = () => this.setState({error: undefined});
    if (this.props.onFailure) { this.props.onFailure(); again(); return; }
    if (!(error instanceof PartLoadError)) return;
    this.life?.abort();
    const life = this.life = new AbortController();
    void wait(nextDelay(RETRY, ++this.failures), {signal: life.signal}).then(again, () => { /* The part's place has gone. */ });
  }
  componentWillUnmount() { this.life?.abort(); }
  render() {
    const {error} = this.state;
    if (error === undefined) return this.props.children;
    if (this.props.loadOnly && !(error instanceof PartLoadError)) throw error;
    return null;
  }
}
