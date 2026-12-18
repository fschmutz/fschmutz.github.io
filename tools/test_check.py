#!/usr/bin/env python3
"""Planted cases for tools/check.py --fresh and --repos, and for the redirect
stubs and service worker kill-switches tools/site.py writes. No network: the API is stubbed.

    python3 -m unittest discover -s tools -p 'test_*.py' -v
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import tempfile
import unittest
import unittest.mock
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


def repo(name: str, **overrides) -> dict:
    return {"name": name, "fork": False, "archived": False, "private": False, "has_pages": True, **overrides}


def run_repos(cards: list[str], repos: list[dict], moved: dict | None = None) -> check.Report:
    report = check.Report()
    site = {
        "site": {"owner": "fschmutz"},
        "inclusion": {"omissions": []},
        "moved": {"paths": moved or {}},
        "groups": [{"items": [{"slug": name.lower(), "repo": name} for name in cards]}],
    }
    body = json.dumps(repos).encode()
    with contextlib.redirect_stdout(io.StringIO()):
        check.check_repos(report, None, data=site, fetcher=lambda url, **_: (200, body))
    return report


class Repos(unittest.TestCase):
    def test_exact_name_passes(self):
        report = run_repos(["CALCUL-FLASH"], [repo("CALCUL-FLASH")])
        self.assertEqual((report.failures, report.warnings), ([], []))

    def test_case_only_rename_fails(self):
        # The bug this was written for: github.com redirects the old name,
        # Pages does not, so the card 404s while a case-blind check passes.
        report = run_repos(["calcul-flash"], [repo("CALCUL-FLASH")])
        self.assertTrue(any("spelt CALCUL-FLASH now" in failure for failure in report.failures), report.failures)
        self.assertTrue(any("CALCUL-FLASH is a public" in failure for failure in report.failures), report.failures)

    def test_missing_repository_fails(self):
        report = run_repos(["GONE"], [])
        self.assertEqual(len(report.failures), 1)
        self.assertNotIn("spelt", report.failures[0])

    def test_stub_shadowed_by_a_pages_repository_fails(self):
        report = run_repos(["CALCUL-FLASH"], [repo("CALCUL-FLASH"), repo("old-flash")],
                           moved={"old-flash": "CALCUL-FLASH"})
        self.assertTrue(any("the stub is dead" in failure for failure in report.failures), report.failures)

    def test_stub_next_to_a_repository_without_pages_passes(self):
        report = run_repos(["CALCUL-FLASH", "old-flash"], [repo("CALCUL-FLASH"), repo("old-flash", has_pages=False)],
                           moved={"old-flash": "CALCUL-FLASH"})
        self.assertEqual(report.failures, [])


builder = check.builder


def site(paths: dict) -> dict:
    card = {"url": "https://fschmutz.github.io/CALCUL-FLASH/"}
    return {"site": {"origin": "https://fschmutz.github.io"}, "moved": {"paths": paths}, "groups": [{"items": [card]}]}


class Moved(unittest.TestCase):
    def test_target_must_be_a_card(self):
        with self.assertRaises(SystemExit):
            builder.validate_moved(site({"calcul-flash": "NOWHERE"}))

    def test_paths_are_single_segments(self):
        for old, new in (("a/b", "CALCUL-FLASH"), ("../x", "CALCUL-FLASH"), ("", "CALCUL-FLASH"),
                         ("calcul-flash", "CALCUL-FLASH/x")):
            with self.subTest(old=old, new=new), self.assertRaises(SystemExit):
                builder.validate_moved(site({old: new}))

    def test_never_overwrites_a_real_folder(self):
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / "assets").mkdir()
            with self.assertRaises(SystemExit):
                builder.check_stub_folders(site({"assets": "CALCUL-FLASH"}), Path(root))

    def test_rewrites_its_own_stub(self):
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / "calcul-flash").mkdir()
            (Path(root) / "calcul-flash" / "index.html").write_text(builder.STUB_MARK + "\nold", encoding="utf-8")
            builder.check_stub_folders(site({"calcul-flash": "CALCUL-FLASH"}), Path(root))

    def test_stub_carries_the_target_three_ways(self):
        page = builder.render_stub(site({}), "calcul-flash", "CALCUL-FLASH")
        target = "https://fschmutz.github.io/CALCUL-FLASH/"
        self.assertTrue(page.startswith(builder.STUB_MARK))
        self.assertIn(f'<link rel="canonical" href="{target}">', page)
        self.assertIn(f'content="0; url={target}"', page)
        self.assertIn(f'<a href="{target}">', page)
        # The script has to run before the refresh fires, or the query and hash are lost.
        self.assertLess(page.index("/assets/moved.js"), page.index('http-equiv="refresh"'))


class Workers(unittest.TestCase):
    def test_worker_must_be_a_moved_path(self):
        data = site({"calcul-flash": "CALCUL-FLASH"})
        data["moved"]["workers"] = ["english-flash"]
        with self.assertRaises(SystemExit):
            builder.validate_moved(data)

    def test_worker_listed_twice_fails(self):
        data = site({"calcul-flash": "CALCUL-FLASH"})
        data["moved"]["workers"] = ["calcul-flash", "calcul-flash"]
        with self.assertRaises(SystemExit):
            builder.validate_moved(data)

    def test_generates_both_files_for_workers_only(self):
        data = site({"calcul-flash": "CALCUL-FLASH", "old-panel": "CALCUL-FLASH"})
        data["moved"]["workers"] = ["calcul-flash"]
        with contextlib.ExitStack() as stack:
            root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
            stack.enter_context(unittest.mock.patch.object(builder, "ROOT", root))
            stack.enter_context(unittest.mock.patch.object(builder, "render_index", lambda d: ""))
            stack.enter_context(unittest.mock.patch.object(builder, "render_sitemap", lambda d: ""))
            names = {str(path.relative_to(root)) for path in builder.generated(data) if path.is_relative_to(root)}
        self.assertIn("calcul-flash/sw.js", names)
        self.assertIn("calcul-flash/version.json", names)
        self.assertNotIn("old-panel/sw.js", names)

    def test_kill_switch_is_same_origin_with_the_right_paths(self):
        js = builder.render_worker("calcul-flash", "CALCUL-FLASH")
        self.assertTrue(js.startswith(builder.WORKER_MARK))
        self.assertIn("const FROM = '/calcul-flash';", js)
        self.assertIn("const TO = '/CALCUL-FLASH';", js)
        self.assertNotIn("__OLD__", js)
        self.assertNotIn("__NEW__", js)
        self.assertNotIn("http", js.split("'use strict';", 1)[1])
        self.assertNotIn("addEventListener('fetch'", js)
        self.assertIn("next.origin === self.location.origin", js)
        # The clients are read before the registration goes away.
        self.assertLess(js.index("matchAll"), js.index("unregister()"))

    def test_version_never_equals_a_dated_app_version(self):
        version = json.loads(builder.render_version())["version"]
        self.assertNotRegex(version, r"^\d{4}\.\d{2}\.\d{2}")

    def test_orphan_worker_files_are_reported(self):
        data = site({"calcul-flash": "CALCUL-FLASH"})
        data["moved"]["workers"] = []
        with tempfile.TemporaryDirectory() as tmp, unittest.mock.patch.object(builder, "ROOT", Path(tmp)):
            folder = Path(tmp) / "gone-flash"
            folder.mkdir()
            (folder / "sw.js").write_text(builder.render_worker("gone-flash", "CALCUL-FLASH"), encoding="utf-8")
            (folder / "version.json").write_text(builder.render_version(), encoding="utf-8")
            hand = Path(tmp) / "real-app"
            hand.mkdir()
            (hand / "sw.js").write_text("// a real app's worker\n", encoding="utf-8")
            orphans = {str(path.relative_to(tmp)) for path in builder.stale_stubs(data)}
        self.assertEqual(orphans, {"gone-flash/sw.js", "gone-flash/version.json"})


if __name__ == "__main__":
    unittest.main()
