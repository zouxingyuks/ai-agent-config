"""Run with: python3 -m unittest discover -s tests -p 'test_herdr_space_titles.py'."""

import copy
import importlib.util
import json
from pathlib import Path
import socket
import tempfile
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    "space_titles", ROOT / "herdr/plugins/space-titles/sync.py"
)
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)


def snapshot():
    return {
        "workspaces": [
            {"workspace_id": "w1", "label": "project", "active_tab_id": "w1:t2"},
            {"workspace_id": "w2", "label": "other", "active_tab_id": "w2:t1"},
        ],
        "layouts": [
            {"tab_id": "w1:t1", "focused_pane_id": "w1:p1"},
            {"tab_id": "w1:t2", "focused_pane_id": "w1:p2"},
            {"tab_id": "w2:t1", "focused_pane_id": "w2:p1"},
        ],
        "panes": [
            {
                "pane_id": "w1:p1",
                "agent": "opencode",
                "focused": True,
                "terminal_title_stripped": "OC | inactive tab",
            },
            {
                "pane_id": "w1:p2",
                "agent": "opencode",
                "focused": False,
                "terminal_title_stripped": "OC | 实际会话名称",
            },
            {
                "pane_id": "w2:p1",
                "agent": "opencode",
                "focused": False,
                "terminal_title_stripped": "OpenCode",
            },
        ],
    }


class SpaceTitleTests(unittest.TestCase):
    def test_active_tab_and_per_tab_selection_not_global_focus(self):
        self.assertEqual(
            plugin.titles(snapshot()), {"w1": "实际会话名称", "w2": "other"}
        )

    def test_missing_or_stale_title_falls_back(self):
        for title, agent in [
            (None, "opencode"),
            ("OpenCode", "opencode"),
            ("OC | ", "opencode"),
            ("OC | stale", None),
        ]:
            with self.subTest(title=title, agent=agent):
                data = snapshot()
                data["panes"][1].update(agent=agent, terminal_title_stripped=title)
                self.assertEqual(plugin.titles(data)["w1"], "project")
        data = snapshot()
        data["layouts"] = []
        self.assertEqual(plugin.titles(data)["w1"], "project")

    def test_normalization_and_length(self):
        data = snapshot()
        data["panes"][1]["terminal_title_stripped"] = "OC |   中文\n 名称\t test "
        self.assertEqual(plugin.titles(data)["w1"], "中文 名称 test")
        data["panes"][1]["terminal_title_stripped"] = "OC | " + "中" * 90
        self.assertEqual(plugin.titles(data)["w1"], "中" * 80)

    def test_sync_only_writes_changes_and_own_token(self):
        data = snapshot()
        data["workspaces"][0]["tokens"] = {
            plugin.TOKEN: "实际会话名称",
            "other": "kept",
        }
        before = copy.deepcopy(data)
        with patch.object(plugin, "request", return_value={"snapshot": data}) as api:
            plugin.sync("socket")
        self.assertEqual(data, before)
        self.assertEqual(api.call_count, 2)
        self.assertEqual(
            api.call_args.args,
            (
                "socket",
                "workspace.report_metadata",
                {
                    "workspace_id": "w2",
                    "source": plugin.SOURCE,
                    "tokens": {plugin.TOKEN: "other"},
                },
            ),
        )

    def test_closing_workspace_race_is_ignored(self):
        with patch.object(
            plugin,
            "request",
            side_effect=[
                {"snapshot": snapshot()},
                plugin.ApiError({"code": "not_found"}),
                {},
            ],
        ) as api:
            plugin.sync("socket")
        self.assertEqual(api.call_count, 3)

    def test_clear_only_own_metadata(self):
        data = snapshot()
        data["workspaces"][0]["tokens"] = {plugin.TOKEN: "title", "topic": "keep"}
        with patch.object(plugin, "request", return_value={"snapshot": data}) as api:
            plugin.clear("socket")
        self.assertEqual(api.call_count, 2)
        self.assertEqual(api.call_args.args[2]["tokens"], {plugin.TOKEN: None})

    def watch_events(self, messages, sync, stopped):
        with tempfile.TemporaryDirectory(prefix="herdr-titles-") as directory:
            path = str(Path(directory) / "test.sock")
            with socket.socket(socket.AF_UNIX) as listener:
                listener.bind(path)
                listener.listen()
                listener.settimeout(2)
                subscriptions = []

                def emit():
                    with listener.accept()[0] as connection:
                        with connection.makefile("rb") as stream:
                            subscriptions.append(json.loads(stream.readline()))
                        for message in messages:
                            connection.sendall((json.dumps(message) + "\n").encode())
                        stopped.wait(timeout=2)

                thread = threading.Thread(target=emit)
                thread.start()
                try:
                    with patch.object(plugin, "sync", side_effect=sync):
                        plugin.watch(path, stopped.is_set)
                finally:
                    stopped.set()
                    thread.join(timeout=3)
                self.assertFalse(thread.is_alive())
                return subscriptions

    def test_subscription_bootstrap_and_changed_title_event(self):
        stopped = threading.Event()
        calls = []

        def sync(path):
            calls.append(path)
            if len(calls) == 2:
                stopped.set()

        subscriptions = self.watch_events(
            [
                {"result": {"type": "subscription_started"}},
                {"event": "pane.updated", "data": {"type": "pane_updated"}},
                {"event": "pane.updated", "data": {"type": "pane_updated"}},
            ],
            sync,
            stopped,
        )
        self.assertEqual(len(calls), 2)
        self.assertEqual(subscriptions[0]["method"], "events.subscribe")
        self.assertNotIn("workspace.metadata_updated", plugin.EVENTS)

    def test_event_loss_requires_resubscription(self):
        with self.assertRaises(plugin.ApiError) as error:
            self.watch_events(
                [{"error": {"code": "events_lost"}}],
                lambda path: None,
                threading.Event(),
            )
        self.assertEqual(error.exception.code, "events_lost")


if __name__ == "__main__":
    unittest.main()
