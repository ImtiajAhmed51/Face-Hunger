"""The background confidence refresh: debounced, never two at once, and a change during a run is not lost."""
import threading
import time

from backend import review_confidence as rc
from backend.services.container import Services


def test_runs_never_overlap_and_a_late_change_runs_again(services, monkeypatch):
    active, peak, runs = [0], [0], []
    lock = threading.Lock()

    def slow_compute(conn, data_dir):
        with lock:
            active[0] += 1
            peak[0] = max(peak[0], active[0])
        time.sleep(0.3)
        with lock:
            active[0] -= 1
        runs.append(time.monotonic())
        return {}

    monkeypatch.setattr(rc, "compute", slow_compute)
    monkeypatch.setattr(services.library, "auto_confirm_confident", lambda: {"confirmed": 0})
    schedule = Services.schedule_confidence.__get__(services)      # the real one, not the test stub
    services.schedule_confidence = schedule                           # (its follow-up run uses it too)
    schedule(delay=0.01)
    time.sleep(0.1)                                                   # first run is busy now
    schedule(delay=0.01)                                              # a change arrives meanwhile
    deadline = time.monotonic() + 3
    while len(runs) < 2 and time.monotonic() < deadline:
        time.sleep(0.05)
    assert peak[0] == 1                                               # never concurrent
    assert len(runs) == 2                                             # the late change was not dropped


def test_burst_of_changes_is_debounced_to_one_run(services, monkeypatch):
    runs = []
    monkeypatch.setattr(rc, "compute", lambda conn, data_dir: runs.append(1) or {})
    monkeypatch.setattr(services.library, "auto_confirm_confident", lambda: {"confirmed": 0})
    schedule = Services.schedule_confidence.__get__(services)
    for _ in range(10):
        schedule(delay=0.2)
    time.sleep(0.6)
    assert len(runs) == 1


def test_close_cancels_pending_confidence_and_refuses_followups(services, monkeypatch):
    runs = []
    monkeypatch.setattr(rc, "compute", lambda *_: runs.append(1) or {})
    schedule = Services.schedule_confidence.__get__(services)
    schedule(delay=20)
    pending = services._confidence_timer
    services.close()
    pending.join(timeout=1)
    assert not pending.is_alive()
    schedule(delay=0)
    assert services._confidence_timer is None
    assert runs == []
