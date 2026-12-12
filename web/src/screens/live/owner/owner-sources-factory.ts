import {withRequestRaw} from '@core/home-selection/list-destinations.ts';
import type {LibraryContentApi} from '@core/library-content.ts';
import {ownerLiveDefaultsForm} from '@core/server-admin/live-defaults.ts';
import {ownerRecordingDefaultsForm} from '@core/server-admin/owner-dvr-settings.ts';
import {LiveSourceController} from './source-controller';
import {AutoSaveForm} from './auto-save-form';
import {terminal} from './lifetime';
import {RecordingRulesController} from '../../settings/server-livetv/recording/rules-controller';
import {RecordingPermissionsController} from '../../settings/server-livetv/recording/permissions-controller';
import {TunerController} from '../../settings/server-livetv/recording/tuner-controller';
import {RecordingStorageController} from '../../settings/server-livetv/recording/storage-controller';
import {RecordingRootController} from '../../settings/server-livetv/recording/root-controller';

export type OwnerSourcesOptions = Readonly<{api: LibraryContentApi; serverId: string; viewerId: string; isCurrent: () => boolean; reportError: (error: unknown) => void}>;

/** Constructed only by the mounted owner admission. Every child captures that
 * same lifetime; replacing the identity retires all reads and private drafts. */
export function createOwnerSources(options: OwnerSourcesOptions) {
  let active = true;
  const listeners = new Set<() => void>(), children = new Set<{dispose: () => void}>();
  const current = () => active && options.isCurrent();
  const dispose = () => {
    if (!active) return;
    active = false;
    for (const child of children) child.dispose();
    children.clear();
    for (const listener of listeners) listener();
    listeners.clear();
  };
  const reportError = (error: unknown) => {if (terminal(error)) {dispose(); options.reportError(error);}};
  const reader: LibraryContentApi = {async request<T>(path: string, method?: string, body?: unknown, signal?: AbortSignal) {
    if (!current() || signal?.aborted) throw {code: 'cancelled'};
    try {
      const result = await options.api.request<T>(path, method, body, signal);
      if (!current() || signal?.aborted) throw {code: 'cancelled'};
      return result;
    } catch (error) {if (terminal(error)) reportError(error); throw error;}
  }};
  const api = withRequestRaw(reader, options.api.requestRaw?.bind(options.api), () => {if (!current()) throw {code: 'cancelled'};});
  const sources = new LiveSourceController(api, options.serverId, current, reportError);
  const defaults = new AutoSaveForm(ownerLiveDefaultsForm(api), current, reportError);
  const recording = new AutoSaveForm(ownerRecordingDefaultsForm(api), current, reportError);
  const permissions = new RecordingPermissionsController(api, options.serverId, current, reportError);
  const rules = new RecordingRulesController(api, options.serverId, permissions, current, reportError);
  const tuners = new TunerController(api, options.serverId, current, reportError);
  const root = new RecordingRootController(api, current, reportError);
  const storage = new RecordingStorageController(api, options.serverId, current, reportError);
  children.add(root); children.add(sources); children.add(defaults); children.add(recording);
  children.add(storage); children.add(tuners); children.add(permissions); children.add(rules);
  return {
    sources, defaults, recording, storage, root, tuners, permissions, rules, api, current, reportError, serverId: options.serverId,
    track<T extends {dispose: () => void}>(child: T): T {if (!current()) child.dispose(); else children.add(child); return child;},
    release(child: {dispose: () => void}) {children.delete(child); child.dispose();},
    subscribe: (listener: () => void) => {listeners.add(listener); return () => {listeners.delete(listener);};},
    dispose,
  };
}

export type OwnerSources = ReturnType<typeof createOwnerSources>;
