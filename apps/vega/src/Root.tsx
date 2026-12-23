import React from 'react';
import App from '../../native/App';
import {DebugConsole, debugConsole} from './debug';
import {MenuKey} from './shims/menu-key';
import {Canvas} from './shims/canvas';

/**
 * The shared app, drawn on the television design canvas. `MenuKey` comes first so that it listens
 * first: a press is counted before any screen acts on it.
 */
export function Root(): React.ReactElement {
  return <Canvas><MenuKey /><App />{debugConsole ? <DebugConsole /> : null}</Canvas>;
}
