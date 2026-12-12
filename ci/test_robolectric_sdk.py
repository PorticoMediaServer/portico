import hashlib
import io
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from robolectric_sdk import (
    BACKOFF_BASE_SECONDS,
    CURL_RETRIES,
    CURL_RETRY_DELAY_SECONDS,
    DOWNLOAD_ROUNDS,
    REPOSITORIES,
    REPOSITORY,
    provision,
)
from plan import android_selected


class RobolectricSdk(unittest.TestCase):
    def test_sdk_and_workflow_changes_run_the_real_android_job(self):
        for path in ['.github/workflows/android-tests.yml', 'ci/robolectric_sdk.py',
                     'ci/robolectric-sdk.json', 'ci/robolectric-offline.gradle']:
            with self.subTest(path=path):
                self.assertTrue(android_selected([path]))

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        self.contents = b'controlled SDK bytes'
        self.sdk = {'version': 'fixture-i7', 'sha512': hashlib.sha512(self.contents).hexdigest()}
        self.target = self.directory / 'android-all-instrumented-fixture-i7.jar'

    def download(self, args, **kwargs):
        Path(args[args.index('--output') + 1]).write_bytes(self.contents)

    def test_checked_download_is_reusable_without_network(self):
        with patch('robolectric_sdk.subprocess.run', side_effect=self.download) as fetch:
            self.assertEqual(provision(self.directory, self.sdk), self.target)
            fetch.assert_called_once()
            args = fetch.call_args.args[0]
            self.assertEqual(CURL_RETRIES, 1)
            self.assertEqual(CURL_RETRY_DELAY_SECONDS, 2)
            self.assertEqual(args[args.index('--retry') + 1], '1')
            self.assertEqual(args[args.index('--retry-delay') + 1], '2')
            self.assertIn('--retry-all-errors', args)
            self.assertTrue(args[-1].startswith(f'{REPOSITORY}/'))
            attempt = int(args[args.index('--max-time') + 1])
            budget = int(args[args.index('--retry-max-time') + 1])
            self.assertGreaterEqual(attempt, 600)
            self.assertGreaterEqual(budget, 3 * attempt)
        with patch('robolectric_sdk.subprocess.run', side_effect=AssertionError('network used')):
            self.assertEqual(provision(self.directory, self.sdk), self.target)

    def test_corrupt_cache_is_refused_before_any_test_or_download(self):
        self.target.write_bytes(b'truncated SDK')
        with patch('robolectric_sdk.subprocess.run', side_effect=AssertionError('network used')):
            with self.assertRaisesRegex(ValueError, 'checksum mismatch'):
                provision(self.directory, self.sdk)

    def test_wrong_download_is_not_published(self):
        self.sdk['sha512'] = '0' * 128
        with patch('robolectric_sdk.subprocess.run', side_effect=self.download) as fetch:
            with self.assertRaisesRegex(ValueError, 'checksum mismatch'):
                provision(self.directory, self.sdk)
        fetch.assert_called_once()
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_repositories_try_primary_then_gcs_mirror_then_repo1(self):
        self.assertEqual(
            REPOSITORIES,
            (
                'https://repo.maven.apache.org/maven2/org/robolectric/android-all-instrumented',
                'https://maven-central.storage-download.googleapis.com/maven2/org/robolectric/android-all-instrumented',
                'https://repo1.maven.org/maven2/org/robolectric/android-all-instrumented',
            ),
        )
        self.assertEqual(REPOSITORY, REPOSITORIES[0])

    def test_failed_transfer_leaves_no_partial_sdk(self):
        seen_urls = []

        def failed(args, **kwargs):
            seen_urls.append(args[-1])
            self.download(args)
            raise subprocess.CalledProcessError(
                22, args, stderr='curl: (22) The requested URL returned error: 429',
            )
        stderr = io.StringIO()
        with (
            patch('robolectric_sdk.subprocess.run', side_effect=failed) as fetch,
            patch('robolectric_sdk.time.sleep') as sleep,
            patch('robolectric_sdk.random.uniform', return_value=1.5),
            patch('robolectric_sdk.sys.stderr', stderr),
        ):
            with self.assertRaises(subprocess.CalledProcessError):
                provision(self.directory, self.sdk)
        expected_attempts = DOWNLOAD_ROUNDS * len(REPOSITORIES)
        self.assertEqual(expected_attempts, 6)
        self.assertEqual(fetch.call_count, expected_attempts)
        self.assertEqual(
            [url.rsplit('/', 2)[0] for url in seen_urls],
            list(REPOSITORIES) * DOWNLOAD_ROUNDS,
        )
        self.assertEqual(
            [call.args[0] for call in sleep.call_args_list],
            [BACKOFF_BASE_SECONDS * (2 ** i) + 1.5 for i in range(expected_attempts - 1)],
        )
        self.assertIn('curl exit 22', stderr.getvalue())
        self.assertIn('429', stderr.getvalue())
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_transient_429_retries_gcs_mirror_and_verifies_checksum(self):
        seen_urls = []

        def flaky(args, **kwargs):
            seen_urls.append(args[-1])
            if len(seen_urls) == 1:
                Path(args[args.index('--output') + 1]).write_bytes(b'partial error body')
                raise subprocess.CalledProcessError(
                    22, args, stderr='curl: (22) The requested URL returned error: 429',
                )
            self.download(args)

        stderr = io.StringIO()
        with (
            patch('robolectric_sdk.subprocess.run', side_effect=flaky),
            patch('robolectric_sdk.time.sleep') as sleep,
            patch('robolectric_sdk.random.uniform', return_value=2.0),
            patch('robolectric_sdk.sys.stderr', stderr),
        ):
            self.assertEqual(provision(self.directory, self.sdk), self.target)
        self.assertEqual(len(seen_urls), 2)
        self.assertTrue(seen_urls[0].startswith(f'{REPOSITORIES[0]}/'))
        self.assertTrue(seen_urls[1].startswith(f'{REPOSITORIES[1]}/'))
        sleep.assert_called_once_with(BACKOFF_BASE_SECONDS + 2.0)
        self.assertIn('attempt 1/6 failed', stderr.getvalue())
        self.assertIn('429', stderr.getvalue())
        self.assertEqual(list(self.directory.iterdir()), [self.target])
        self.assertEqual(self.target.read_bytes(), self.contents)

    def test_transient_network_errors_back_off_exponentially_across_rounds(self):
        exit_codes = [22, 28, 56, 7, 52]
        seen_urls = []

        def flaky(args, **kwargs):
            seen_urls.append(args[-1])
            if len(seen_urls) <= len(exit_codes):
                raise subprocess.CalledProcessError(exit_codes[len(seen_urls) - 1], args)
            self.download(args)

        stderr = io.StringIO()
        with (
            patch('robolectric_sdk.subprocess.run', side_effect=flaky),
            patch('robolectric_sdk.time.sleep') as sleep,
            patch('robolectric_sdk.random.uniform', side_effect=[0.5, 1.0, 2.5, 3.0, 4.5]),
            patch('robolectric_sdk.sys.stderr', stderr),
        ):
            self.assertEqual(provision(self.directory, self.sdk), self.target)
        self.assertEqual(
            [url.rsplit('/', 2)[0] for url in seen_urls],
            list(REPOSITORIES) * DOWNLOAD_ROUNDS,
        )
        self.assertEqual(
            [call.args[0] for call in sleep.call_args_list],
            [
                BACKOFF_BASE_SECONDS + 0.5,
                BACKOFF_BASE_SECONDS * 2 + 1.0,
                BACKOFF_BASE_SECONDS * 4 + 2.5,
                BACKOFF_BASE_SECONDS * 8 + 3.0,
                BACKOFF_BASE_SECONDS * 16 + 4.5,
            ],
        )
        self.assertEqual(list(self.directory.iterdir()), [self.target])

    def test_gcs_mirror_fallback_still_enforces_checksum(self):
        seen_urls = []

        def flaky_bad_bytes(args, **kwargs):
            seen_urls.append(args[-1])
            if len(seen_urls) == 1:
                raise subprocess.CalledProcessError(
                    22, args, stderr='curl: (22) The requested URL returned error: 429',
                )
            Path(args[args.index('--output') + 1]).write_bytes(b'corrupted mirror bytes')

        stderr = io.StringIO()
        with (
            patch('robolectric_sdk.subprocess.run', side_effect=flaky_bad_bytes),
            patch('robolectric_sdk.time.sleep'),
            patch('robolectric_sdk.sys.stderr', stderr),
        ):
            with self.assertRaisesRegex(ValueError, 'checksum mismatch'):
                provision(self.directory, self.sdk)
        self.assertEqual(
            [url.rsplit('/', 2)[0] for url in seen_urls],
            [REPOSITORIES[0], REPOSITORIES[1]],
        )
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_non_retryable_curl_error_fails_immediately_without_sleep(self):
        def write_error(args, **kwargs):
            raise subprocess.CalledProcessError(23, args, stderr='curl: (23) Failed writing body')

        stderr = io.StringIO()
        with (
            patch('robolectric_sdk.subprocess.run', side_effect=write_error) as fetch,
            patch('robolectric_sdk.time.sleep') as sleep,
            patch('robolectric_sdk.sys.stderr', stderr),
        ):
            with self.assertRaises(subprocess.CalledProcessError):
                provision(self.directory, self.sdk)
        fetch.assert_called_once()
        sleep.assert_not_called()
        self.assertIn('curl exit 23', stderr.getvalue())
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_offline_init_script_keeps_sdk_guard_and_gcs_mirror(self):
        script = (Path(__file__).resolve().parent / 'robolectric-offline.gradle').read_text()
        self.assertIn("System.getenv('PORTICO_ROBOLECTRIC_SDK_DIR')", script)
        self.assertIn("systemProperty 'robolectric.offline', 'true'", script)
        self.assertIn("systemProperty 'robolectric.dependency.dir', sdkDirectory", script)
        self.assertIn('https://maven-central.storage-download.googleapis.com/maven2/', script)
        self.assertIn('beforeSettings', script)
        self.assertIn('settingsEvaluated', script)
        self.assertIn('beforeProject', script)


if __name__ == '__main__':
    unittest.main()
