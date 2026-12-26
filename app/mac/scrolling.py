"""Which Macs can't scroll Penny's window with the bounce turned off."""


def scrolling_blocked(macos: str) -> bool:
    """Whether this macOS's WebKit stops the page scrolling at all in Penny's window.

    Before the fix for https://bugs.webkit.org/show_bug.cgi?id=281300 (May 2026),
    overscroll-behavior on <html>, which style.css uses to stop the bounce, blocks
    scrolling when the page also has a non-passive wheel listener. pywebview adds one.
    """
    major = macos.split(".")[0]
    return not major.isdigit() or int(major) < 27
