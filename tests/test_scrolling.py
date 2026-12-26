"""The Mac app's window works around a WebKit bug that blocks scrolling before macOS 27."""
import pytest

from app.mac.scrolling import scrolling_blocked


@pytest.mark.parametrize("version, blocked", [
    ("12.3", True), ("14.7.1", True), ("15.2", True), ("16.0", True), ("26.5", True),
    ("27.0", False), ("27.2", False), ("28", False),
    ("", True),  # unknown: a bounce is better than a page that won't scroll
])
def test_which_macos_versions_need_the_scrolling_fix(version, blocked):
    assert scrolling_blocked(version) is blocked
