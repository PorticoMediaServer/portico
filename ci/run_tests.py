#!/usr/bin/env python3
"""Run every ci/test_*.py test exactly once, spread over worker processes.

The live ratchet tests build throwaway Git repositories and start their own Node
workers, so they spend their time in child processes and share nothing. Tests are
discovered as `python3 -m unittest discover -s ci -p 'test_*.py'` finds them, and that
command remains the serial equivalent. A worker that dies fails the run, because every
discovered test must report a result.
"""
import argparse
from concurrent.futures import ProcessPoolExecutor, as_completed
import io
import multiprocessing
import os
from pathlib import Path
import sys
import time
import unittest

# These tests give a real subprocess a deadline of a fraction of a second, so a busy
# processor could fail them. They run by themselves once the workers have finished.
ALONE = ('test_ratchet_runtime',)


def discover(start):
    loader = unittest.TestLoader()
    suite = loader.discover(str(start), pattern='test_*.py')
    if loader.errors:
        raise SystemExit('\n'.join(loader.errors))
    names, pending = [], [suite]
    while pending:
        item = pending.pop()
        if isinstance(item, unittest.TestSuite):
            pending.extend(reversed(list(item)))
        else:
            names.append(item.id())
    if not names:
        raise SystemExit('no tests found in ' + str(start))
    return names


def run_one(name):
    output = io.StringIO()
    before = time.monotonic()
    result = unittest.TextTestRunner(stream=output).run(unittest.defaultTestLoader.loadTestsFromName(name))
    passed = result.wasSuccessful() and result.testsRun == 1
    return passed, len(result.skipped), time.monotonic() - before, output.getvalue()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--start', type=Path, default=Path(__file__).resolve().parent)
    parser.add_argument('--jobs', type=int, default=min(4, os.cpu_count() or 1))
    args = parser.parse_args(argv)
    before = time.monotonic()
    names = discover(args.start)
    alone = [name for name in names if name.split('.')[0] in ALONE]
    results = {}

    def record(name, outcome):
        results[name] = outcome
        if not outcome[0]:
            print(f'FAILED {name}\n{outcome[3]}', flush=True)

    # Spawned workers import each test module afresh instead of inheriting parent state.
    with ProcessPoolExecutor(args.jobs, mp_context=multiprocessing.get_context('spawn')) as pool:
        futures = {pool.submit(run_one, name): name for name in names if name not in alone}
        for future in as_completed(futures):
            error = future.exception()
            record(futures[future], (False, 0, 0, repr(error)) if error else future.result())
    for name in alone:
        record(name, run_one(name))

    print('Slowest tests:')
    for name in sorted(results, key=lambda name: -results[name][2])[:10]:
        print(f'  {results[name][2]:6.1f}s {name}')
    failed = [name for name in names if not results[name][0]]
    skipped = sum(outcome[1] for outcome in results.values())
    print(f'Ran {len(results)} tests in {time.monotonic() - before:.1f}s with {args.jobs} workers: '
          f'{len(failed)} failed, {skipped} skipped')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
