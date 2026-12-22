"""Penny API + static web UI.

Every endpoint under /api returns JSON, so a future iPhone app can talk to
this same server. The endpoints themselves live in app/routes, one module per
part of Penny; this file sets up the app, decides who may use it, and serves
the page.
"""
import hashlib
import os
import signal
from contextlib import asynccontextmanager
from urllib.parse import urlsplit

from fastapi import BackgroundTasks, FastAPI, Request
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from ..errors import Invalid
from ..sources.refresh import refresh_categories
from ..storage import db
from ..storage.backup import backup_if_real
from . import auth, remote
from .routes import ROUTERS
from .routes.common import NO_CACHE, STATIC, is_local


@asynccontextmanager
async def lifespan(app):
    # Apply any keyword improvements to transactions synced before them.
    conn = db.connect()
    try:
        refresh_categories(conn)
        backup_if_real(conn)
    finally:
        conn.close()
    remote.start_watcher(app)  # does nothing unless sharing is turned on in Settings
    yield
    remote.stop()


app = FastAPI(title="Penny", lifespan=lifespan)


@app.exception_handler(Invalid)
async def invalid(request: Request, e: Invalid):
    """Something asked for can't be done: a 400 with the reason, for the page to show."""
    return JSONResponse({"detail": str(e)}, status_code=400)


LOCAL_HOSTS = {"127.0.0.1", "localhost"}
# What a signed-out device may load: the sign-in page and the files it needs.
SIGN_IN_PATHS = {"/login", "/api/login", "/manifest.webmanifest"}
# Things only this Mac can do, even for a signed-in phone: anything that changes
# sharing, your bank connection or backups, or deletes everything.
MAC_ONLY = ("/api/remote", "/api/simplefin", "/api/disconnect", "/api/delete-all-data",
            "/api/backups", "/api/shutdown", "/api/demo", "/api/share", "/api/data/reveal")
SECURITY_HEADERS = {
    # Only Penny's own scripts run, and the page can only talk to Penny, so even
    # injected code couldn't send your data anywhere. Styles allow inline
    # style="" (bar widths, colors); images allow data:/blob: for picture uploads.
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                               "img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; "
                               "base-uri 'none'; form-action 'self'; object-src 'none'",
    "X-Frame-Options": "DENY",            # no other page can show Penny inside itself
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
}


@app.middleware("http")
async def guard(request: Request, call_next):
    """Who may use Penny.

    From this Mac: only pages Penny itself serves. The Host check stops
    DNS-rebinding tricks; the Origin check stops a page on another site from
    sending changes like "delete all data".

    From another device (only possible with sharing on, see remote.py): the
    same checks against the shared address, then a signed-in session, and
    never the Mac-only actions. Its data is never cached on the device.
    """
    host = (request.headers.get("host") or "").rsplit(":", 1)[0]
    origin = request.headers.get("origin")
    path = request.url.path
    local = is_local(request)
    allowed = LOCAL_HOSTS if local else remote.allowed_hosts()
    if host not in allowed:
        return JSONResponse({"detail": "Forbidden host"}, status_code=403)
    if request.method not in ("GET", "HEAD") and origin and urlsplit(origin).hostname not in allowed:
        return JSONResponse({"detail": "Forbidden origin"}, status_code=403)
    if not local:
        if path.startswith(MAC_ONLY):
            return JSONResponse({"detail": "That can only be done on the Mac running Penny."}, status_code=403)
        if path not in SIGN_IN_PATHS and not path.startswith("/static/"):
            conn = db.connect()
            try:
                signed_in = auth.valid_session(conn, request.cookies.get(auth.COOKIE))
            finally:
                conn.close()
            if not signed_in:
                if path.startswith("/api/"):
                    return JSONResponse({"detail": "Sign in first."}, status_code=401)
                return Response(status_code=303, headers={"Location": "/login"})
    response = await call_next(request)
    response.headers.update(SECURITY_HEADERS)
    if path.startswith("/static/"):
        response.headers.update(NO_CACHE)
    elif not local:
        response.headers["Cache-Control"] = "no-store"
    return response


for router in ROUTERS:
    app.include_router(router)


@app.post("/api/shutdown")
def shutdown(background: BackgroundTasks):
    """Stop the server. Used by the Stop Penny button; the Penny app starts it again."""
    background.add_task(os.kill, os.getpid(), signal.SIGTERM)
    return {"ok": True}


# ---------- web UI ----------

app.mount("/static", StaticFiles(directory=STATIC), name="static")


def version_of(*files) -> str:
    digest = hashlib.sha1()
    for f in files:
        digest.update(f.read_bytes())
    return digest.hexdigest()[:10]


@app.get("/")
def index():
    """The page, with its script and stylesheet URLs stamped with their files'
    version, so a browser never mixes a new page with old cached code.

    js/main.js imports the other modules, so its stamp covers all of them. The
    modules it imports aren't stamped, but every /static/ file is served with
    no-cache (see guard), so the browser checks each one is current."""
    html = (STATIC / "index.html").read_text()
    stamps = {"js/main.js": version_of(*sorted((STATIC / "js").rglob("*.js"))),
              "style.css": version_of(STATIC / "style.css")}
    for asset, version in stamps.items():
        html = html.replace(f"/static/{asset}", f"/static/{asset}?v={version}")
    return Response(html, media_type="text/html", headers=NO_CACHE)
