"""The parallel runner must report every test and never turn a lost one into a pass."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

RUNNER = Path(__file__).resolve().parent / 'run_tests.py'
PASSING = 'import unittest\nclass A(unittest.TestCase):\n    def test_a(self): pass\n    def test_b(self): pass\n'


class RunTests(unittest.TestCase):
    def run_files(self, **files):
        with tempfile.TemporaryDirectory() as directory:
            for name, text in files.items():
                (Path(directory) / (name + '.py')).write_text(text)
            return subprocess.run([sys.executable, str(RUNNER), '--start', directory, '--jobs', '2'],
                                  capture_output=True, text=True, timeout=60)

    def test_every_test_runs_including_the_ones_kept_alone(self):
        result = self.run_files(test_one=PASSING, test_ratchet_runtime=PASSING)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('Ran 4 tests', result.stdout)

    def test_a_failure_a_dead_worker_a_broken_import_and_no_tests_all_fail(self):
        for name, body in [('failure', PASSING.replace('pass\n', 'self.fail("evidence")\n', 1)),
                           ('dead worker', PASSING.replace('pass\n', 'import os; os._exit(0)\n', 1)),
                           ('broken import', 'import a_module_that_does_not_exist\n'),
                           ('no tests', '')]:
            with self.subTest(name):
                result = self.run_files(test_one=body)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)


if __name__ == '__main__':
    unittest.main()
