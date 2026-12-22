"""Errors that mean "that can't be done", with a message that says why.

Raised anywhere below the web layer; the server answers them with a 400 and the
message, so the page can show it.
"""


class Invalid(ValueError):
    pass
