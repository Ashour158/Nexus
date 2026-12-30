"""Offline tests. No Docker daemon, registry access or staging mutation."""

import unittest
from unittest.mock import patch
import staging_image_cache as cache


class Retention(unittest.TestCase):
    def setUp(self):
        self.history = {f"{i:040x}": i for i in range(9)}
        self.first, self.second, self.third = list(self.history)[:3]
        self.digest = "sha256:" + "a" * 64

    def release(self, tag, count=33):
        return [
            f"ghcr.io/ashour158/nexus-test-{i} {tag} {self.digest}"
            for i in range(count)
        ]

    def test_preserves_pins_and_last_five(self):
        rows = [line for tag in self.history for line in self.release(tag)]
        candidates = cache.candidates(rows, self.history, {self.first, self.third})
        self.assertEqual(list(candidates), [self.second, f"{3:040x}"])

    def test_refuses_unknown_and_partial_releases(self):
        for rows in [
            self.release("latest"),
            self.release(self.first, 32),
            self.release(self.second, 34),
            self.release("a" * 40),
            [x.replace("ashour158/", "other/") for x in self.release(self.first)],
            [x.replace(self.digest, "<none>") for x in self.release(self.first)],
        ]:
            self.assertFalse(cache.candidates(rows, self.history, set()))

    def test_dry_run_never_evicts(self):
        with (
            patch.object(
                cache, "inventory", return_value={self.first: {"repo": self.digest}}
            ),
            patch.object(
                cache, "docker", return_value='{"schemaVersion":2,"layers":[{}]}'
            ) as cli,
            patch("sys.argv", ["tool", self.first]),
            patch("builtins.print"),
        ):
            cache.main()
            cli.assert_called_once_with("manifest", "inspect", "repo@" + self.digest)

    def test_recheck_protects_newly_active_release(self):
        with (
            patch.object(
                cache,
                "inventory",
                side_effect=[{self.first: {"repo": self.digest}}, {}],
            ),
            patch.object(cache, "verify", return_value=True),
            patch.object(cache, "docker") as cli,
            patch("sys.argv", ["tool", "--apply", self.first]),
            patch("builtins.print"),
        ):
            with self.assertRaises(RuntimeError):
                cache.main()
            cli.assert_not_called()

    def test_rejects_registry_error_or_retag(self):
        for valid in [False, True]:
            with (
                patch.object(
                    cache, "inventory", return_value={self.first: {"repo": self.digest}}
                ),
                patch.object(cache, "verify", return_value=valid),
                patch.object(cache, "docker", return_value="[]") as cli,
                patch("sys.argv", ["tool", "--apply", self.first]),
                patch("builtins.print"),
            ):
                with self.assertRaises(RuntimeError):
                    cache.main()
                self.assertFalse(
                    any(call.args[:2] == ("image", "rm") for call in cli.call_args_list)
                )


if __name__ == "__main__":
    unittest.main()
