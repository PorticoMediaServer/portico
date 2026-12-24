import {systemScheduler, wait, type Scheduler} from '../timer.ts';
import {
  checkServerUpdates,
  installServerUpdate,
  isUpdateApplyActive,
  readServerUpdates,
  type ServerUpdates,
} from './server-updates.ts';

/** The read, check, and install routes all answer with the same update state shape. */
export type UpdatesApi = Readonly<{request<T>(path: string, method?: string, body?: unknown, signal?: AbortSignal): Promise<T>}>;
export type UpdatesSnapshot = Readonly<{
  phase: 'idle' | 'loading' | 'ready' | 'error';
  report?: ServerUpdates;
  busy: boolean;
  installing?: boolean;
  restarting?: boolean;
  error?: 'read' | 'check' | 'install';
  errorCause?: unknown;
}>;
export type SettingsUpdatesSourceOptions = Readonly<{
  scheduler?: Scheduler;
  pollMs?: number;
  restartPollMs?: number;
  maxRestartPolls?: number;
  maxTransientFailures?: number;
  onPinManage?: (error: unknown) => void;
}>;

const empty: UpdatesSnapshot = Object.freeze({phase: 'idle', busy: false});
const defaultPollMs = 1_500;
const defaultRestartPollMs = 2_000;
const defaultMaxRestartPolls = 90;
const defaultMaxTransientFailures = 5;

const isPinRefusal = (error: unknown): boolean => {
  const {code} = (error && typeof error === 'object' ? error : {}) as {code?: unknown};
  return code === 'profile_pin_manage' || code === 'profile_pin_required';
};

const terminal = (error: unknown): boolean => {
  if (isPinRefusal(error)) return false;
  const {status, code} = (error && typeof error === 'object' ? error : {}) as {status?: number; code?: string};
  return status === 401 || status === 403 || ['unauthorized', 'forbidden', 'not_permitted'].includes(code ?? '');
};

const restartingReport = (report: ServerUpdates | undefined): ServerUpdates | undefined => {
  if (!report) return undefined;
  const targetVersion = report.apply?.targetVersion ?? report.newest?.version;
  return {
    ...report,
    apply: Object.freeze({
      phase: 'restarting',
      ...(targetVersion ? {targetVersion} : {}),
    }),
  };
};

/**
 * One owner/server lifetime for server update status, feed checks, and in-place installs.
 * Reads never contact the release feed; Check now asks the server for one check; Install
 * starts in-place application and polls gently with timer.ts wait() until the update finishes
 * or the server returns from restarting.
 */
export class SettingsUpdatesSource {
  private state = empty;
  private readonly listeners = new Set<() => void>();
  private readonly lifetime = new AbortController();
  private readonly scheduler: Scheduler;
  private readonly pollMs: number;
  private readonly restartPollMs: number;
  private readonly maxRestartPolls: number;
  private readonly maxTransientFailures: number;
  private readonly onPinManage?: (error: unknown) => void;
  private read?: AbortController;
  private write?: AbortController;
  private poll?: AbortController;

  constructor(
    private readonly api: UpdatesApi,
    private readonly isCurrent: () => boolean,
    private readonly reportError: (error: unknown) => void,
    options: SettingsUpdatesSourceOptions = {},
  ) {
    this.scheduler = options.scheduler ?? systemScheduler;
    this.pollMs = options.pollMs ?? defaultPollMs;
    this.restartPollMs = options.restartPollMs ?? defaultRestartPollMs;
    this.maxRestartPolls = options.maxRestartPolls ?? defaultMaxRestartPolls;
    this.maxTransientFailures = options.maxTransientFailures ?? defaultMaxTransientFailures;
    this.onPinManage = options.onPinManage;
  }

  private current = () => !this.lifetime.signal.aborted && this.isCurrent();
  private ownsRead = (read: AbortController) => this.current() && this.read === read && !read.signal.aborted && !this.write;
  private ownsWrite = (write: AbortController) => this.current() && this.write === write && !write.signal.aborted;
  private ownsPoll = (poll: AbortController) => this.current() && this.poll === poll && !poll.signal.aborted && !this.write;

  getSnapshot = (): UpdatesSnapshot => this.current() ? this.state : empty;
  subscribe = (listener: () => void) => {this.listeners.add(listener); return () => {this.listeners.delete(listener);};};

  private publish(patch: Partial<UpdatesSnapshot>) {
    if (this.current()) {
      this.state = Object.freeze({...this.state, ...patch});
      for (const listener of this.listeners) listener();
    }
  }

  private stopPolling() {
    this.poll?.abort();
    this.poll = undefined;
  }

  private applyReport(report: ServerUpdates) {
    const active = isUpdateApplyActive(report.apply);
    const restarting = report.apply?.phase === 'restarting';
    this.publish({
      phase: 'ready',
      report,
      busy: false,
      installing: active,
      restarting,
      error: undefined,
      errorCause: undefined,
    });
    if (active) this.startPolling();
    else this.stopPolling();
  }

  private failure(error: unknown, kind: 'read' | 'check' | 'install') {
    if (isPinRefusal(error)) {
      this.stopPolling();
      this.publish({
        phase: this.state.report ? 'ready' : this.state.phase === 'loading' ? 'idle' : this.state.phase,
        busy: false,
        installing: false,
        restarting: false,
        error: undefined,
        errorCause: undefined,
      });
      this.onPinManage?.(error);
      return;
    }
    if (terminal(error)) {
      this.read?.abort();
      this.write?.abort();
      this.stopPolling();
      this.lifetime.abort();
      this.state = empty;
      for (const listener of this.listeners) listener();
      this.reportError(error);
      return;
    }
    this.publish({
      phase: this.state.report ? 'ready' : 'error',
      busy: false,
      installing: false,
      restarting: false,
      error: kind,
      errorCause: error,
    });
  }

  private startPolling() {
    if (!this.current() || this.poll) return;
    const poll = new AbortController();
    this.poll = poll;
    void this.runPoll(poll);
  }

  private async runPoll(poll: AbortController): Promise<void> {
    let restartPolls = 0;
    let transientFailures = 0;
    try {
      while (this.ownsPoll(poll)) {
        const expectingRestart = this.state.restarting === true
          || this.state.report?.apply?.phase === 'restarting'
          || this.state.report?.apply?.phase === 'installing';
        const delayMs = expectingRestart ? this.restartPollMs : this.pollMs;
        try {
          await wait(delayMs, {signal: poll.signal, scheduler: this.scheduler});
        } catch {
          return;
        }
        if (!this.ownsPoll(poll)) return;
        try {
          const report = await readServerUpdates(this.api, poll.signal);
          if (!this.ownsPoll(poll)) return;
          transientFailures = 0;
          const active = isUpdateApplyActive(report.apply);
          const restarting = report.apply?.phase === 'restarting';
          if (!restarting) restartPolls = 0;
          this.publish({
            phase: 'ready',
            report,
            busy: false,
            installing: active,
            restarting,
            error: undefined,
          });
          if (!active) return;
        } catch (error) {
          if (!this.ownsPoll(poll)) return;
          if (isPinRefusal(error) || terminal(error)) {
            this.failure(error, 'read');
            return;
          }
          const phase = this.state.report?.apply?.phase;
          if (this.state.restarting || phase === 'restarting' || phase === 'installing') {
            restartPolls++;
            if (restartPolls > this.maxRestartPolls) {
              this.failure(error, 'read');
              return;
            }
            this.publish({
              phase: 'ready',
              report: restartingReport(this.state.report),
              busy: false,
              installing: true,
              restarting: true,
              error: undefined,
            });
            continue;
          }
          transientFailures++;
          if (transientFailures >= this.maxTransientFailures) {
            this.failure(error, 'read');
            return;
          }
        }
      }
    } finally {
      if (this.poll === poll) this.poll = undefined;
    }
  }

  load = async (): Promise<void> => {
    if (!this.current() || this.write) return;
    this.read?.abort();
    const read = new AbortController();
    this.read = read;
    this.publish({phase: this.state.report ? 'ready' : 'loading', error: undefined});
    if (!this.ownsRead(read)) return;
    try {
      const report = await readServerUpdates(this.api, read.signal);
      if (this.ownsRead(read)) this.applyReport(report);
    } catch (error) {
      if (this.ownsRead(read)) this.failure(error, 'read');
    } finally {
      if (this.read === read) this.read = undefined;
    }
  };

  /** One pressed Check now. It is not retried, and its answer replaces the report.
   * A read already in flight is retired first, so its late answer cannot stand
   * over the pressed check. */
  check = async (): Promise<void> => {
    if (!this.current() || this.write || this.state.installing) return;
    this.read?.abort();
    this.read = undefined;
    this.stopPolling();
    const write = new AbortController();
    this.write = write;
    this.publish({busy: true, error: undefined});
    if (!this.ownsWrite(write)) return;
    try {
      const report = await checkServerUpdates(this.api, write.signal);
      if (this.ownsWrite(write)) {
        this.write = undefined;
        this.applyReport(report);
      }
    } catch (error) {
      if (this.ownsWrite(write)) this.failure(error, 'check');
    } finally {
      if (this.write === write) {
        this.write = undefined;
        if (this.current() && this.state.busy) this.publish({busy: false});
      }
    }
  };

  /** Start verified in-place update installation and poll until completion or restart recovery. */
  install = async (): Promise<void> => {
    if (!this.current() || this.write || this.state.installing) return;
    this.read?.abort();
    this.read = undefined;
    this.stopPolling();
    const write = new AbortController();
    this.write = write;
    this.publish({busy: true, installing: true, restarting: false, error: undefined});
    if (!this.ownsWrite(write)) return;
    try {
      const report = await installServerUpdate(this.api, write.signal);
      if (this.ownsWrite(write)) {
        this.write = undefined;
        this.applyReport(report);
      }
    } catch (error) {
      if (this.ownsWrite(write)) this.failure(error, 'install');
    } finally {
      if (this.write === write) {
        this.write = undefined;
        if (this.current() && this.state.busy) this.publish({busy: false});
      }
    }
  };

  dispose = () => {
    this.read?.abort();
    this.write?.abort();
    this.stopPolling();
    this.read = undefined;
    this.write = undefined;
    this.lifetime.abort();
    this.state = empty;
    this.listeners.clear();
  };
}
