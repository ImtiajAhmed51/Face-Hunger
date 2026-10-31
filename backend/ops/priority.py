"""Background work yields to the app and keeps the machine cool."""

from __future__ import annotations

import ctypes
import logging
import sys

logger = logging.getLogger(__name__)
QOS_CLASS_UTILITY = 0x11


def lower_thread_priority() -> None:
    """Run this thread (and the threads and programs it starts) as background-class work on macOS."""
    if sys.platform != "darwin":
        return
    try:
        ctypes.CDLL(None).pthread_set_qos_class_self_np(QOS_CLASS_UTILITY, 0)
    except (OSError, AttributeError) as exc:
        logger.debug("Could not lower thread priority: %s", exc)
