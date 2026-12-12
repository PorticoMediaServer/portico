/**
 * Tiny zero-dependency deterministic PRNG, delta-debugging shrinker, and
 * stateful property-testing harness (`forAll`, `forAllAsync`, `runModel`, `runModelAsync`).
 *
 * Uses strictly erasable TypeScript syntax so it runs directly under Node's
 * `--experimental-strip-types` and `--experimental-transform-types`, and
 * typechecks cleanly under `erasableSyntaxOnly: true`.
 */

export interface WeightedChoice<T> {
  readonly weight: number;
  readonly value: T;
}

export interface Rng {
  readonly seed: number;
  uint32(): number;
  next(): number;
  int(min: number, max: number): number;
  float(min: number, max: number): number;
  bool(probability?: number): boolean;
  pick<T>(items: readonly T[]): T;
  subset<T>(items: readonly T[], minSize?: number, maxSize?: number): T[];
  shuffle<T>(items: readonly T[]): T[];
  weighted<T>(choices: readonly WeightedChoice<T>[]): T;
  fork(salt?: number): Rng;
}

/** Formats a 32-bit seed deterministically for failure diagnostics. */
export function formatSeed(seed: number): string {
  return '0x' + (seed >>> 0).toString(16).padStart(8, '0');
}

/** Deterministic splitmix-style seed mixer for per-run seeds. */
export function deriveSeed(baseSeed: number, index: number): number {
  let x = ((baseSeed >>> 0) + Math.imul((index + 1) >>> 0, 0x9e3779b1)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

/** Deterministic Mulberry32 PRNG. */
export function createRng(initialSeed: number): Rng {
  const seed = initialSeed >>> 0;
  let state = seed;

  const uint32 = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };

  const next = (): number => uint32() / 0x100000000;

  const int = (min: number, max: number): number => {
    if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) {
      throw new RangeError(`Rng.int: invalid range [${min}, ${max}]`);
    }
    const span = max - min + 1;
    if (span <= 1) return min;
    return min + (uint32() % span);
  };

  const float = (min: number, max: number): number => min + next() * (max - min);

  const bool = (probability = 0.5): boolean => next() < probability;

  const pick = <T,>(items: readonly T[]): T => {
    if (items.length === 0) throw new RangeError('Rng.pick: empty array');
    return items[uint32() % items.length]!;
  };

  const shuffle = <T,>(items: readonly T[]): T[] => {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = uint32() % (i + 1);
      const tmp = copy[i]!;
      copy[i] = copy[j]!;
      copy[j] = tmp;
    }
    return copy;
  };

  const subset = <T,>(items: readonly T[], minSize = 0, maxSize = items.length): T[] => {
    const lo = Math.max(0, Math.min(minSize, items.length));
    const hi = Math.max(lo, Math.min(maxSize, items.length));
    const count = int(lo, hi);
    return shuffle(items).slice(0, count);
  };

  const weighted = <T,>(choices: readonly WeightedChoice<T>[]): T => {
    let total = 0;
    for (const c of choices) {
      if (c.weight > 0) total += c.weight;
    }
    if (total <= 0) throw new RangeError('Rng.weighted: total weight must be positive');
    let cursor = next() * total;
    for (const c of choices) {
      if (c.weight <= 0) continue;
      cursor -= c.weight;
      if (cursor < 0) return c.value;
    }
    for (let i = choices.length - 1; i >= 0; i--) {
      if (choices[i]!.weight > 0) return choices[i]!.value;
    }
    throw new RangeError('Rng.weighted: unreachable');
  };

  const fork = (salt = 0): Rng => createRng(deriveSeed(uint32(), salt));

  return {seed, uint32, next, int, float, bool, pick, subset, shuffle, weighted, fork};
}

export interface ShrinkListOptions<T> {
  readonly minLength?: number;
  readonly maxChecks?: number;
  readonly shrinkItem?: (item: T) => readonly T[];
}

export interface ShrinkResult<T> {
  readonly value: T;
  readonly checks: number;
  readonly steps: number;
}

/**
 * Synchronous delta-debugging shrinker for arrays/command sequences.
 * Removes chunks first (halves/quarters), then single items, then optionally shrinks items.
 */
export function shrinkListSync<T>(
  items: readonly T[],
  isFailing: (candidate: readonly T[]) => boolean,
  options: ShrinkListOptions<T> = {},
): ShrinkResult<readonly T[]> {
  const minLength = Math.max(0, options.minLength ?? 0);
  const maxChecks = Math.max(0, options.maxChecks ?? 160);
  let best: readonly T[] = items;
  let checks = 0;
  let steps = 0;

  const tryCandidate = (candidate: readonly T[]): boolean => {
    if (checks >= maxChecks || candidate.length < minLength) return false;
    checks++;
    if (isFailing(candidate)) {
      best = candidate;
      steps++;
      return true;
    }
    return false;
  };

  // Phase 1: binary chunk removal (ddmin-style).
  let chunks = 2;
  while (best.length > minLength && checks < maxChecks) {
    const chunkSize = Math.max(1, Math.ceil(best.length / chunks));
    let reduced = false;
    for (let start = 0; start < best.length && checks < maxChecks; start += chunkSize) {
      const end = Math.min(best.length, start + chunkSize);
      const complement = [...best.slice(0, start), ...best.slice(end)];
      if (complement.length < best.length && tryCandidate(complement)) {
        reduced = true;
        chunks = Math.max(2, chunks - 1);
        break;
      }
    }
    if (!reduced) {
      if (chunkSize <= 1) break;
      chunks = Math.min(best.length, chunks * 2);
    }
  }

  // Phase 2: single-element deletion pass (back to front) until fixpoint.
  let progress = true;
  while (progress && best.length > minLength && checks < maxChecks) {
    progress = false;
    for (let i = best.length - 1; i >= 0 && checks < maxChecks; i--) {
      const candidate = [...best.slice(0, i), ...best.slice(i + 1)];
      if (tryCandidate(candidate)) {
        progress = true;
        break;
      }
    }
  }

  // Phase 3: optional per-element shrinking.
  if (options.shrinkItem) {
    for (let i = 0; i < best.length && checks < maxChecks; i++) {
      const alternatives = options.shrinkItem(best[i]!);
      for (const alt of alternatives) {
        if (checks >= maxChecks) break;
        const candidate = [...best.slice(0, i), alt, ...best.slice(i + 1)];
        if (tryCandidate(candidate)) break;
      }
    }
  }

  return {value: best, checks, steps};
}

/** Asynchronous delta-debugging shrinker for async command sequences. */
export async function shrinkList<T>(
  items: readonly T[],
  isFailing: (candidate: readonly T[]) => Promise<boolean>,
  options: ShrinkListOptions<T> = {},
): Promise<ShrinkResult<readonly T[]>> {
  const minLength = Math.max(0, options.minLength ?? 0);
  const maxChecks = Math.max(0, options.maxChecks ?? 120);
  let best: readonly T[] = items;
  let checks = 0;
  let steps = 0;

  const tryCandidate = async (candidate: readonly T[]): Promise<boolean> => {
    if (checks >= maxChecks || candidate.length < minLength) return false;
    checks++;
    if (await isFailing(candidate)) {
      best = candidate;
      steps++;
      return true;
    }
    return false;
  };

  let chunks = 2;
  while (best.length > minLength && checks < maxChecks) {
    const chunkSize = Math.max(1, Math.ceil(best.length / chunks));
    let reduced = false;
    for (let start = 0; start < best.length && checks < maxChecks; start += chunkSize) {
      const end = Math.min(best.length, start + chunkSize);
      const complement = [...best.slice(0, start), ...best.slice(end)];
      if (complement.length < best.length && (await tryCandidate(complement))) {
        reduced = true;
        chunks = Math.max(2, chunks - 1);
        break;
      }
    }
    if (!reduced) {
      if (chunkSize <= 1) break;
      chunks = Math.min(best.length, chunks * 2);
    }
  }

  let progress = true;
  while (progress && best.length > minLength && checks < maxChecks) {
    progress = false;
    for (let i = best.length - 1; i >= 0 && checks < maxChecks; i--) {
      const candidate = [...best.slice(0, i), ...best.slice(i + 1)];
      if (await tryCandidate(candidate)) {
        progress = true;
        break;
      }
    }
  }

  if (options.shrinkItem) {
    for (let i = 0; i < best.length && checks < maxChecks; i++) {
      const alternatives = options.shrinkItem(best[i]!);
      for (const alt of alternatives) {
        if (checks >= maxChecks) break;
        const candidate = [...best.slice(0, i), alt, ...best.slice(i + 1)];
        if (await tryCandidate(candidate)) break;
      }
    }
  }

  return {value: best, checks, steps};
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, item) => {
      if (typeof item === 'bigint') return item.toString() + 'n';
      if (typeof item === 'number' && !Number.isFinite(item)) return String(item);
      return item;
    });
  } catch {
    return String(value);
  }
}

function errorSummary(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class PropertyFailureError extends Error {
  readonly seed: number;
  readonly runIndex: number;
  readonly runSeed: number;
  readonly counterexample: unknown;
  readonly shrinkSteps: number;

  constructor(
    message: string,
    details: Readonly<{
      seed: number;
      runIndex: number;
      runSeed: number;
      counterexample: unknown;
      shrinkSteps: number;
      cause: unknown;
    }>,
  ) {
    super(message, {cause: details.cause});
    this.name = 'PropertyFailureError';
    this.seed = details.seed;
    this.runIndex = details.runIndex;
    this.runSeed = details.runSeed;
    this.counterexample = details.counterexample;
    this.shrinkSteps = details.shrinkSteps;
  }
}

export interface ForAllOptions<T> {
  readonly seed: number;
  readonly runs: number;
  readonly generate: (rng: Rng, runIndex: number) => T;
  readonly property: (value: T, runIndex: number) => void;
  readonly shrink?: (value: T) => readonly T[];
  readonly maxShrinkChecks?: number;
  readonly format?: (value: T) => string;
}

/** Runs a synchronous property across `runs` deterministic inputs and shrinks failures. */
export function forAll<T>(options: ForAllOptions<T>): void {
  const maxShrinkChecks = options.maxShrinkChecks ?? 120;
  for (let runIndex = 0; runIndex < options.runs; runIndex++) {
    const runSeed = deriveSeed(options.seed, runIndex);
    const value = options.generate(createRng(runSeed), runIndex);
    try {
      options.property(value, runIndex);
    } catch (firstError) {
      let best: T = value;
      let bestError: unknown = firstError;
      let shrinkSteps = 0;
      if (options.shrink) {
        let checks = 0;
        let improved = true;
        while (improved && checks < maxShrinkChecks) {
          improved = false;
          for (const candidate of options.shrink(best)) {
            if (checks >= maxShrinkChecks) break;
            checks++;
            try {
              options.property(candidate, runIndex);
            } catch (candidateError) {
              best = candidate;
              bestError = candidateError;
              shrinkSteps++;
              improved = true;
              break;
            }
          }
        }
      }
      const rendered = options.format ? options.format(best) : safeJson(best);
      throw new PropertyFailureError(
        `Property failed (seed=${formatSeed(options.seed)}, run=${runIndex + 1}/${options.runs}, runSeed=${formatSeed(runSeed)}, shrinkSteps=${shrinkSteps}): ${errorSummary(bestError)}\nCounterexample: ${rendered}`,
        {seed: options.seed, runIndex, runSeed, counterexample: best, shrinkSteps, cause: bestError},
      );
    }
  }
}

export interface ForAllAsyncOptions<T> {
  readonly seed: number;
  readonly runs: number;
  readonly generate: (rng: Rng, runIndex: number) => T;
  readonly property: (value: T, runIndex: number) => Promise<void>;
  readonly shrink?: (value: T) => readonly T[];
  readonly maxShrinkChecks?: number;
  readonly format?: (value: T) => string;
}

/** Runs an asynchronous property across `runs` deterministic inputs and shrinks failures. */
export async function forAllAsync<T>(options: ForAllAsyncOptions<T>): Promise<void> {
  const maxShrinkChecks = options.maxShrinkChecks ?? 80;
  for (let runIndex = 0; runIndex < options.runs; runIndex++) {
    const runSeed = deriveSeed(options.seed, runIndex);
    const value = options.generate(createRng(runSeed), runIndex);
    try {
      await options.property(value, runIndex);
    } catch (firstError) {
      let best: T = value;
      let bestError: unknown = firstError;
      let shrinkSteps = 0;
      if (options.shrink) {
        let checks = 0;
        let improved = true;
        while (improved && checks < maxShrinkChecks) {
          improved = false;
          for (const candidate of options.shrink(best)) {
            if (checks >= maxShrinkChecks) break;
            checks++;
            try {
              await options.property(candidate, runIndex);
            } catch (candidateError) {
              best = candidate;
              bestError = candidateError;
              shrinkSteps++;
              improved = true;
              break;
            }
          }
        }
      }
      const rendered = options.format ? options.format(best) : safeJson(best);
      throw new PropertyFailureError(
        `Property failed (seed=${formatSeed(options.seed)}, run=${runIndex + 1}/${options.runs}, runSeed=${formatSeed(runSeed)}, shrinkSteps=${shrinkSteps}): ${errorSummary(bestError)}\nCounterexample: ${rendered}`,
        {seed: options.seed, runIndex, runSeed, counterexample: best, shrinkSteps, cause: bestError},
      );
    }
  }
}

export interface ModelEnv<Sut, Model> {
  readonly sut: Sut;
  readonly model: Model;
  readonly teardown?: () => void;
}

export interface RunModelOptions<Cmd, Sut, Model> {
  readonly seed: number;
  readonly runs: number;
  readonly generate: (rng: Rng, runIndex: number) => readonly Cmd[];
  readonly setup: (runSeed: number, runIndex: number) => ModelEnv<Sut, Model>;
  readonly step: (cmd: Cmd, sut: Sut, model: Model, stepIndex: number) => void;
  readonly invariant: (sut: Sut, model: Model, stepIndex: number, cmd: Cmd) => void;
  readonly postCheck?: (sut: Sut, model: Model) => void;
  readonly shrinkCommand?: (cmd: Cmd) => readonly Cmd[];
  readonly maxShrinkChecks?: number;
  readonly formatCommand?: (cmd: Cmd) => string;
}

/**
 * Runs a synchronous stateful command-sequence model check with automatic
 * prefix trimming and delta-debugging command-sequence shrinking on failure.
 */
export function runModel<Cmd, Sut, Model>(options: RunModelOptions<Cmd, Sut, Model>): void {
  const execute = (
    commands: readonly Cmd[],
    runSeed: number,
    runIndex: number,
  ): {ok: true} | {ok: false; error: unknown; failedStep: number} => {
    const env = options.setup(runSeed, runIndex);
    try {
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i]!;
        try {
          options.step(cmd, env.sut, env.model, i);
          options.invariant(env.sut, env.model, i, cmd);
        } catch (error) {
          return {ok: false, error, failedStep: i};
        }
      }
      if (options.postCheck) {
        try {
          options.postCheck(env.sut, env.model);
        } catch (error) {
          return {ok: false, error, failedStep: commands.length - 1};
        }
      }
      return {ok: true};
    } finally {
      env.teardown?.();
    }
  };

  for (let runIndex = 0; runIndex < options.runs; runIndex++) {
    const runSeed = deriveSeed(options.seed, runIndex);
    const commands = options.generate(createRng(runSeed), runIndex);
    const first = execute(commands, runSeed, runIndex);
    if (first.ok) continue;

    const prefix = first.failedStep >= 0 ? commands.slice(0, first.failedStep + 1) : commands;
    let lastError: unknown = first.error;
    const shrunk = shrinkListSync(
      prefix,
      candidate => {
        const res = execute(candidate, runSeed, runIndex);
        if (!res.ok) {
          lastError = res.error;
          return true;
        }
        return false;
      },
      {minLength: 1, maxChecks: options.maxShrinkChecks ?? 160, shrinkItem: options.shrinkCommand},
    );

    const fmt = options.formatCommand ?? safeJson;
    const trace = shrunk.value.map((cmd, idx) => `  [${idx}] ${fmt(cmd)}`).join('\n');
    throw new PropertyFailureError(
      `Stateful model failed (seed=${formatSeed(options.seed)}, run=${runIndex + 1}/${options.runs}, runSeed=${formatSeed(runSeed)}, steps=${commands.length}->${shrunk.value.length}, shrinkSteps=${shrunk.steps}): ${errorSummary(lastError)}\nMinimal command sequence:\n${trace}`,
      {
        seed: options.seed,
        runIndex,
        runSeed,
        counterexample: shrunk.value,
        shrinkSteps: shrunk.steps,
        cause: lastError,
      },
    );
  }
}

export interface AsyncModelEnv<Sut, Model> {
  readonly sut: Sut;
  readonly model: Model;
  readonly teardown?: () => void | Promise<void>;
}

export interface RunModelAsyncOptions<Cmd, Sut, Model> {
  readonly seed: number;
  readonly runs: number;
  readonly generate: (rng: Rng, runIndex: number) => readonly Cmd[];
  readonly setup: (runSeed: number, runIndex: number) => AsyncModelEnv<Sut, Model> | Promise<AsyncModelEnv<Sut, Model>>;
  readonly step: (cmd: Cmd, sut: Sut, model: Model, stepIndex: number) => Promise<void> | void;
  readonly invariant: (sut: Sut, model: Model, stepIndex: number, cmd: Cmd) => Promise<void> | void;
  readonly postCheck?: (sut: Sut, model: Model) => Promise<void> | void;
  readonly shrinkCommand?: (cmd: Cmd) => readonly Cmd[];
  readonly maxShrinkChecks?: number;
  readonly formatCommand?: (cmd: Cmd) => string;
}

/**
 * Runs an asynchronous stateful command-sequence model check with automatic
 * prefix trimming and delta-debugging command-sequence shrinking on failure.
 */
export async function runModelAsync<Cmd, Sut, Model>(options: RunModelAsyncOptions<Cmd, Sut, Model>): Promise<void> {
  const execute = async (
    commands: readonly Cmd[],
    runSeed: number,
    runIndex: number,
  ): Promise<{ok: true} | {ok: false; error: unknown; failedStep: number}> => {
    const env = await options.setup(runSeed, runIndex);
    try {
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i]!;
        try {
          await options.step(cmd, env.sut, env.model, i);
          await options.invariant(env.sut, env.model, i, cmd);
        } catch (error) {
          return {ok: false, error, failedStep: i};
        }
      }
      if (options.postCheck) {
        try {
          await options.postCheck(env.sut, env.model);
        } catch (error) {
          return {ok: false, error, failedStep: commands.length - 1};
        }
      }
      return {ok: true};
    } finally {
      await env.teardown?.();
    }
  };

  for (let runIndex = 0; runIndex < options.runs; runIndex++) {
    const runSeed = deriveSeed(options.seed, runIndex);
    const commands = options.generate(createRng(runSeed), runIndex);
    const first = await execute(commands, runSeed, runIndex);
    if (first.ok) continue;

    const prefix = first.failedStep >= 0 ? commands.slice(0, first.failedStep + 1) : commands;
    let lastError: unknown = first.error;
    const shrunk = await shrinkList(
      prefix,
      async candidate => {
        const res = await execute(candidate, runSeed, runIndex);
        if (!res.ok) {
          lastError = res.error;
          return true;
        }
        return false;
      },
      {minLength: 1, maxChecks: options.maxShrinkChecks ?? 100, shrinkItem: options.shrinkCommand},
    );

    const fmt = options.formatCommand ?? safeJson;
    const trace = shrunk.value.map((cmd, idx) => `  [${idx}] ${fmt(cmd)}`).join('\n');
    throw new PropertyFailureError(
      `Async stateful model failed (seed=${formatSeed(options.seed)}, run=${runIndex + 1}/${options.runs}, runSeed=${formatSeed(runSeed)}, steps=${commands.length}->${shrunk.value.length}, shrinkSteps=${shrunk.steps}): ${errorSummary(lastError)}\nMinimal command sequence:\n${trace}`,
      {
        seed: options.seed,
        runIndex,
        runSeed,
        counterexample: shrunk.value,
        shrinkSteps: shrunk.steps,
        cause: lastError,
      },
    );
  }
}
