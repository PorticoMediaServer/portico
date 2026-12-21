// The effects tier must be set before any shared module reads it: this import stays first.
import './boot/effects';
import './boot/polyfills';
import './boot/fonts.css';
import React from 'react';
import {createRoot} from 'react-dom/client';
import '../../native/src-next/platform/error-capture';
import {explain, focusedTestId, installFocusEngine} from './focus/engine';
import {startInput} from './boot/input';
import {platform} from './platform/active';
import {startAppState} from './shims/app-state';
import {Root} from './Root';

async function boot(): Promise<void> {
  // A family's start (registering keys, reading device facts) must not keep the app from opening.
  try { await platform.start?.(); } catch (error) { console.error(error); }
  startAppState();
  installFocusEngine();
  startInput();
  // `?debugfocus` lets a debugging session (or the browser tests) ask where a key would go and why.
  if (new URLSearchParams(location.search).has('debugfocus')) {
    (globalThis as {porticoFocus?: unknown}).porticoFocus = {explain, focusedTestId};
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('The page has no #root element.');
  createRoot(container).render(<Root />);
}

void boot();
