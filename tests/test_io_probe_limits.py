from threading import Event

from backend import netlib


def test_blocked_roots_coalesce_and_leave_room_for_recovery(monkeypatch):
    entered = []
    released = Event()
    calls = []

    def blocked(path):
        entered.append(path)
        assert released.wait(10)
        raise FileNotFoundError

    monkeypatch.setattr(netlib.os, "scandir", blocked)
    try:
        for _ in range(10):
            assert netlib.probe("/fixture/root", timeout=0.01) == (False, "slow or unreachable")
        assert entered == ["/fixture/root"]
        for n in range(netlib._IO_LIMIT * 2):
            netlib.probe(f"/fixture/{n}", timeout=0.01)
        assert len(entered) == netlib._IO_LIMIT
        assert isinstance(netlib.run_with_timeout(lambda: True, 0.01)[1], TimeoutError)
        with netlib._probe_lock:
            calls = list(netlib._active_probes.values())
    finally:
        released.set()
        for call in calls:
            call.thread.join(timeout=2)
    assert not netlib._active_probes
    assert netlib.run_with_timeout(lambda: True, 1) == (True, None)
