import type {ApplyStatus, State} from '../../../contracts/src/next/api.ts';
import {callServer, type ServerRequester} from '../query/server-api.ts';

export type UpdateChannel = 'stable' | 'nightly';
export type UpdateApplyPhase = 'idle' | 'downloading' | 'verifying' | 'installing' | 'restarting' | 'failed';
export type UpdateApplyStatus = Readonly<{
  phase: UpdateApplyPhase;
  progress?: number;
  targetVersion?: string;
  error?: string;
}>;

/**
 * Server update state: the build running now, whether a newer release is available (`newer`),
 * configured release channel, whether in-place self-updating is supported, and active install progress.
 * Reading it never contacts the release feed.
 */
export type ServerUpdates = Omit<State, 'channel' | 'canSelfUpdate' | 'apply'> & Readonly<{
  channel?: UpdateChannel;
  canSelfUpdate?: boolean;
  apply?: UpdateApplyStatus;
}>;

const applyPhases = new Set<UpdateApplyPhase>(['idle', 'downloading', 'verifying', 'installing', 'restarting', 'failed']);

export function parseUpdateChannel(value: unknown): UpdateChannel | undefined {
  return value === 'stable' || value === 'nightly' ? value : undefined;
}

export function parseUpdateApply(value: ApplyStatus | undefined | null): UpdateApplyStatus | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const phase: UpdateApplyPhase = typeof value.phase === 'string' && applyPhases.has(value.phase as UpdateApplyPhase)
    ? value.phase as UpdateApplyPhase
    : 'idle';
  const progress = typeof value.progress === 'number' && Number.isFinite(value.progress)
    ? Math.max(0, Math.min(100, Math.round(value.progress)))
    : undefined;
  const targetVersion = typeof value.targetVersion === 'string' && value.targetVersion ? value.targetVersion : undefined;
  const error = typeof value.error === 'string' && value.error ? value.error : undefined;
  return Object.freeze({
    phase,
    ...(progress !== undefined ? {progress} : {}),
    ...(targetVersion !== undefined ? {targetVersion} : {}),
    ...(error !== undefined ? {error} : {}),
  });
}

export function parseServerUpdates(raw: State): ServerUpdates {
  const channel = parseUpdateChannel(raw.channel);
  const canSelfUpdate = typeof raw.canSelfUpdate === 'boolean' ? raw.canSelfUpdate : undefined;
  const apply = parseUpdateApply(raw.apply);
  return {
    ...raw,
    ...(channel !== undefined ? {channel} : {channel: undefined}),
    ...(canSelfUpdate !== undefined ? {canSelfUpdate} : {canSelfUpdate: undefined}),
    ...(apply !== undefined ? {apply} : {apply: undefined}),
  };
}

export function isUpdateApplyActive(apply: UpdateApplyStatus | undefined): boolean {
  return apply?.phase === 'downloading'
    || apply?.phase === 'verifying'
    || apply?.phase === 'installing'
    || apply?.phase === 'restarting';
}

export type UpdatePlatformHintKey = 'server.updates.hintDocker' | 'server.updates.hintSystemd';

export function updatePlatformHintKey(install: string | undefined): UpdatePlatformHintKey | undefined {
  if (install === 'docker') return 'server.updates.hintDocker';
  if (install === 'systemd') return 'server.updates.hintSystemd';
  return undefined;
}

export type UpdateApplyMessageId =
  | 'server.updates.downloading'
  | 'server.updates.downloadingProgress'
  | 'server.updates.verifying'
  | 'server.updates.installing'
  | 'server.updates.restarting'
  | 'server.updates.failed';

export function updateApplyStatusText(
  apply: UpdateApplyStatus | undefined,
  t: (id: UpdateApplyMessageId, values?: Record<string, string>) => string,
): string {
  if (!apply) return '';
  switch (apply.phase) {
    case 'downloading':
      return typeof apply.progress === 'number' && apply.progress > 0
        ? t('server.updates.downloadingProgress', {percent: String(apply.progress)})
        : t('server.updates.downloading');
    case 'verifying':
      return t('server.updates.verifying');
    case 'installing':
      return t('server.updates.installing');
    case 'restarting':
      return t('server.updates.restarting');
    case 'failed':
      return apply.error || t('server.updates.failed');
    default:
      return '';
  }
}

export async function readServerUpdates(api: ServerRequester, signal?: AbortSignal): Promise<ServerUpdates> {
  return parseServerUpdates(await callServer(api, 'GET /v1/admin/updates', {signal}));
}

/** Check now: the server asks its release feed once and answers with the same shape. */
export async function checkServerUpdates(api: ServerRequester, signal?: AbortSignal): Promise<ServerUpdates> {
  return parseServerUpdates(await callServer(api, 'POST /v1/admin/updates/check', {signal}));
}

/** Start downloading, verifying, and installing the newest available release in place (202 Accepted). */
export async function installServerUpdate(api: ServerRequester, signal?: AbortSignal): Promise<ServerUpdates> {
  return parseServerUpdates(await callServer(api, 'POST /v1/admin/updates/install', {signal}));
}

/**
 * The "Latest version" line, in the app's words: the server's own words when its last check failed, else the newer
 * build when one is out, else up to date.
 */
export function latestVersionLine(updates: ServerUpdates, t: (id: 'next.dashboard.updateAvailable' | 'web.maintenance.updateAvailable' | 'web.maintenance.upToDate', values?: Record<string, string>) => string): string {
  if (updates.error) return updates.error;
  if (updates.newer) return updates.newest?.version ? t('next.dashboard.updateAvailable', {version: updates.newest.version}) : t('web.maintenance.updateAvailable');
  if (!updates.checkedAt && !updates.error) return '';
  return t('web.maintenance.upToDate');
}

/** The Settings card's Update pill: on only when the server says a newer build is out. */
export const updatePillShown = (updates: unknown): boolean =>
  typeof updates === 'object' && updates !== null && (updates as {newer?: unknown}).newer === true;
