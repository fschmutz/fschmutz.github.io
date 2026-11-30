#!/usr/bin/env python3
"""Planted cases for tools/check.py --fresh. No network: the API is stubbed.

    python3 -m unittest discover -s tools -p 'test_*.py' -v
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("check", Path(__file__).resolve().parent / "check.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


def data(lastmod: str) -> dict:
    card = {"slug": "demo", "repo": "demo-repo", "lastmod": lastmod}
    return {"site": {"owner": "fschmutz"}, "groups": [{"items": [card]}]}


def commits(date: str):
    """A fetcher that answers like the commits endpoint with one commit."""
    body = json.dumps([{"commit": {"committer": {"date": date}}}]).encode()
    return lambda url, **_: (200, body)


def run(lastmod: str, fetcher) -> check.Report:
    report = check.Report()
    with contextlib.redirect_stdout(io.StringIO()):
        check.check_fresh(report, None, data=data(lastmod), fetcher=fetcher)
    return report


class Fresh(unittest.TestCase):
    def test_stale_card_fails(self):
        report = run("2026-11-10", commits("2026-11-22T01:22:09Z"))
        self.assertEqual(len(report.failures), 1)
        self.assertIn("2026-11-10 is older than", report.failures[0])

    def test_same_day_passes(self):
        report = run("2026-11-22", commits("2026-11-22T23:59:59Z"))
        self.assertEqual((report.failures, report.warnings), ([], []))

    def test_newer_card_passes(self):
        report = run("2026-11-23", commits("2026-11-22T01:22:09Z"))
        self.assertEqual((report.failures, report.warnings), ([], []))

    def test_uses_the_utc_date(self):
        # 23:11 UTC is already the next day in Paris; the card follows UTC.
        report = run("2026-11-07", commits("2026-11-07T23:11:05Z"))
        self.assertEqual(report.failures, [])

    def test_reads_the_default_branch(self):
        seen = []

        def fetcher(url, **_):
            seen.append(url)
            return commits("2026-11-01T00:00:00Z")(url)

        run("2026-11-01", fetcher)
        self.assertEqual(seen, ["https://api.github.com/repos/fschmutz/demo-repo/commits?per_page=1"])

    def test_api_errors_only_warn(self):
        for status, body in ((None, b""), (403, b""), (429, b""), (500, b""), (502, b""), (503, b""),
                             (404, b""), (200, b"not json"), (200, b"[]")):
            with self.subTest(status=status, body=body):
                report = run("2000-01-01", lambda url, **_: (status, body))
                self.assertEqual(report.failures, [])
                self.assertEqual(len(report.warnings), 1)

    def test_stale_card_still_fails_next_to_an_api_error(self):
        report = check.Report()
        two = {"site": {"owner": "fschmutz"}, "groups": [{"items": [
            {"slug": "down", "repo": "down", "lastmod": "2000-01-01"},
            {"slug": "stale", "repo": "stale", "lastmod": "2026-11-10"},
        ]}]}

        def fetcher(url, **_):
            if "/down/" in url:
                return None, b""
            return commits("2026-11-22T01:22:09Z")(url)

        with contextlib.redirect_stdout(io.StringIO()):
            check.check_fresh(report, None, data=two, fetcher=fetcher)
        self.assertEqual(len(report.warnings), 1)
        self.assertEqual(len(report.failures), 1)
        self.assertIn("stale:", report.failures[0])


if __name__ == "__main__":
    unittest.main()
