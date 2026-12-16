"""Display-only OpenCode Space titles, driven by Herdr lifecycle events."""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import select
import signal
import socket
import sys
import time

PLUGIN_ID = "local.space-titles"
TOKEN = "config_session_title"
SOURCE = "plugin:" + PLUGIN_ID
EVENTS = (
    "workspace.created",
    "workspace.updated",
    "workspace.renamed",
    "workspace.closed",
    "workspace.focused",
    "tab.created",
    "tab.closed",
    "tab.focused",
    "pane.created",
    "pane.updated",
    "pane.closed",
    "pane.focused",
    "pane.moved",
    "pane.exited",
    "pane.agent_detected",
    "layout.updated",
)


class ApiError(RuntimeError):
    def __init__(self, error):
        super().__init__(str(error))
        self.code = error["code"]


def request(path, method, params=None):
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(5)
        connection.connect(path)
        connection.sendall(
            (
                json.dumps(
                    {
                        "id": "space-titles",
                        "method": method,
                        "params": params or {},
                    }
                )
                + "\n"
            ).encode()
        )
        with connection.makefile("rb") as stream:
            response = json.loads(stream.readline())
        if "error" in response:
            raise ApiError(response["error"])
        return response["result"]


def titles(snapshot):
    panes = {pane["pane_id"]: pane for pane in snapshot["panes"]}
    layouts = {layout["tab_id"]: layout for layout in snapshot["layouts"]}
    result = {}
    for workspace in snapshot["workspaces"]:
        layout = layouts.get(workspace["active_tab_id"], {})
        pane = panes.get(layout.get("focused_pane_id"), {})
        title = ""
        if pane.get("agent") == "opencode":
            raw = pane.get("terminal_title_stripped") or ""
            if raw.startswith("OC | "):
                title = raw.removeprefix("OC | ")
        # Never show a stale terminal title after OpenCode exits.
        result[workspace["workspace_id"]] = " ".join(
            (title.strip() or workspace["label"]).split()
        )[:80]
    return result


def sync(path):
    snapshot = request(path, "session.snapshot")["snapshot"]
    desired = titles(snapshot)
    for workspace in snapshot["workspaces"]:
        workspace_id = workspace["workspace_id"]
        if workspace.get("tokens", {}).get(TOKEN) == desired[workspace_id]:
            continue
        try:
            request(
                path,
                "workspace.report_metadata",
                {
                    "workspace_id": workspace_id,
                    "source": SOURCE,
                    "tokens": {TOKEN: desired[workspace_id]},
                },
            )
        except ApiError as error:
            if error.code != "not_found":
                raise


def clear(path):
    snapshot = request(path, "session.snapshot")["snapshot"]
    for workspace in snapshot["workspaces"]:
        if TOKEN in workspace.get("tokens", {}):
            request(
                path,
                "workspace.report_metadata",
                {
                    "workspace_id": workspace["workspace_id"],
                    "source": SOURCE,
                    "tokens": {TOKEN: None},
                },
            )


def enabled(path):
    plugins = request(path, "plugin.list")["plugins"]
    return any(p["plugin_id"] == PLUGIN_ID and p["enabled"] for p in plugins)


def watch(path, stopped):
    # Subscribe before the authoritative read. Event payloads may be older than
    # the snapshot, so they only invalidate it; never replay them into a cache.
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(5)
        connection.connect(path)
        connection.sendall(
            (
                json.dumps(
                    {
                        "id": "space-titles-events",
                        "method": "events.subscribe",
                        "params": {
                            "subscriptions": [{"type": event} for event in EVENTS]
                        },
                    }
                )
                + "\n"
            ).encode()
        )
        buffer = b""
        ready = False
        refresh_at = None
        check_at = time.monotonic() + 5
        while not stopped():
            now = time.monotonic()
            if now >= check_at:
                if not enabled(path):
                    return
                check_at = now + 5
            if refresh_at is not None and now >= refresh_at:
                sync(path)
                refresh_at = None
            deadline = min(check_at, refresh_at or check_at)
            if not select.select(
                [connection], [], [], max(0, deadline - time.monotonic())
            )[0]:
                continue
            chunk = connection.recv(65536)
            if not chunk:
                return
            buffer += chunk
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                message = json.loads(line)
                if "error" in message:
                    if message["error"]["code"] == "events_lost":
                        # The outer loop resubscribes, then takes a fresh snapshot.
                        raise ApiError(message["error"])
                    raise ApiError(message["error"])
                if message.get("result", {}).get("type") == "subscription_started":
                    ready = True
                    sync(path)
                elif ready and "event" in message and refresh_at is None:
                    # Coalesce bursts, including pane.updated caused by output.
                    refresh_at = time.monotonic() + 0.2


def main():
    if os.environ.get("HERDR_ENV") != "1":
        raise RuntimeError("Space title sync must run inside Herdr")
    path = os.environ["HERDR_SOCKET_PATH"]
    state = Path(os.environ["HERDR_PLUGIN_STATE_DIR"])
    state.mkdir(parents=True, exist_ok=True)
    key = hashlib.sha256(path.encode()).hexdigest()[:16]
    with (state / f"{key}.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        stopping = False

        def stop(signum, frame):
            nonlocal stopping
            stopping = True

        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGINT, stop)
        try:
            while not stopping and enabled(path):
                try:
                    watch(path, lambda: stopping)
                    break
                except ApiError as error:
                    if error.code != "events_lost":
                        raise
        finally:
            try:
                clear(path)
            except (OSError, ValueError, ApiError) as error:
                print(f"Space title cleanup: {error}", file=sys.stderr)


if __name__ == "__main__":
    main()
