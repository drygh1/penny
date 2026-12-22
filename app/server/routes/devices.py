"""Using Penny from other devices (see remote.py and auth.py), and sharing it with a friend."""
import subprocess

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel

from ...storage import db
from .. import auth, remote
from .common import NO_CACHE, STATIC, fail, get_conn

router = APIRouter()


# ---------- using Penny from other devices (see remote.py and auth.py) ----------

class LoginBody(BaseModel):
    passcode: str


@router.post("/api/login")
def login(body: LoginBody, request: Request, conn=Depends(get_conn)):
    client = request.client.host if request.client else "?"
    if auth.locked_out(client):
        raise HTTPException(429, "Too many wrong passcodes. Wait 15 minutes and try again.")
    if not auth.check_passcode(conn, body.passcode):
        auth.note_failure(client)
        raise HTTPException(401, "That passcode isn't right.")
    with conn:
        token = auth.new_session(conn, request.headers.get("user-agent", ""))
    response = JSONResponse({"ok": True})
    # Served over Meshnet/Tailscale, which encrypt the connection; HttpOnly keeps
    # page scripts from reading it, SameSite=Strict keeps other sites from using it.
    response.set_cookie(auth.COOKIE, token, max_age=auth.SESSION_DAYS * 86400, httponly=True,
                        samesite="strict", path="/")
    return response


@router.post("/api/logout")
def logout(request: Request, conn=Depends(get_conn)):
    with conn:
        auth.end_session(conn, request.cookies.get(auth.COOKIE))
    response = JSONResponse({"ok": True})
    response.delete_cookie(auth.COOKIE, path="/")
    return response


@router.get("/api/remote")
def remote_status(conn=Depends(get_conn)):
    return remote.status(conn)


class RemoteBody(BaseModel):
    enabled: bool | None = None
    address: str | None = None
    passcode: str | None = None
    keep_awake: bool | None = None


@router.post("/api/remote")
def remote_settings(body: RemoteBody, conn=Depends(get_conn)):
    with conn:
        if body.address is not None:
            if body.address not in remote.private_addresses():
                fail(Exception("That address isn't on this Mac right now. Is Meshnet on?"))
            db.set_setting(conn, "remote_address", body.address)
        if body.passcode is not None:
            try:
                auth.set_passcode(conn, body.passcode)
            except ValueError as e:
                fail(e)
        if body.keep_awake is not None:
            db.set_setting(conn, "remote_keep_awake", "1" if body.keep_awake else "0")
        if body.enabled is not None:
            if body.enabled and not (db.get_setting(conn, "remote_address") and db.get_setting(conn, "remote_passcode")):
                fail(Exception("Choose the address and set a passcode first."))
            db.set_setting(conn, "remote_enabled", "1" if body.enabled else None)
    remote.refresh()
    return remote.status(conn)


@router.post("/api/remote/sign-out-all")
def remote_sign_out_all(conn=Depends(get_conn)):
    with conn:
        auth.sign_out_all(conn)
    return {"ok": True}


@router.get("/api/remote/qr")
def remote_qr():
    """The sharing address as a QR code, for the iPhone's camera."""
    import segno
    link = remote.url()
    if not link:
        fail(Exception("Sharing isn't on."))
    svg = segno.make(link, error="m").svg_inline(scale=5, dark="#1a1a19", light="#ffffff", border=2)
    return Response(svg, media_type="image/svg+xml")


@router.get("/api/share")
def share_info():
    from ...mac import share
    label, macs = share.chip()
    return {"available": share.this_app() is not None, "macs": macs}


@router.post("/api/share")
def share_copy():
    """A copy of Penny for a friend on the Desktop, checked for anything of yours first."""
    from ...mac import share
    try:
        path = share.make_friend_copy()
    except (RuntimeError, subprocess.CalledProcessError, OSError) as e:
        fail(Exception(str(e)))
    subprocess.run(["open", "-R", str(path)], check=False)  # show it in Finder
    return {"ok": True, "path": str(path), "name": path.name}


@router.get("/login")
def login_page():
    return FileResponse(STATIC / "login.html", headers=NO_CACHE)


@router.get("/manifest.webmanifest")
def manifest():
    """Lets an iPhone add Penny to its Home Screen as an app."""
    return JSONResponse({
        "name": "Penny", "short_name": "Penny", "start_url": "/", "scope": "/", "display": "standalone",
        "background_color": "#fcfcfb", "theme_color": "#fcfcfb",
        "icons": [{"src": "/static/icons/icon-512.png", "sizes": "512x512", "type": "image/png"},
                  {"src": "/static/icons/apple-touch-icon.png", "sizes": "180x180", "type": "image/png"}],
    }, media_type="application/manifest+json")
