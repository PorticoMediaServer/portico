import React from 'react';
import App from '../../native/App';
import {DebugConsole, debugConsole} from './debug';
import {MenuKey} from './shims/menu-key';
import {Canvas} from './shims/canvas';

/** The shared app, drawn on the television design canvas. */
export function Root(): React.ReactElement {
  return <Canvas><App /><MenuKey />{debugConsole ? <DebugConsole /> : null}</Canvas>;
}
