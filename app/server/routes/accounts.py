"""Accounts and net worth."""
from fastapi import APIRouter, Depends
from pydantic import BaseModel

from ...money import networth
from ...sources.accounts import merge_accounts
from ...storage.backup import backup_if_real
from .common import fail, get_conn

router = APIRouter()


@router.get("/api/accounts")
def accounts(conn=Depends(get_conn)):
    return networth.summary(conn)


class AccountNameBody(BaseModel):
    id: str
    name: str  # blank goes back to the bank's name


@router.put("/api/accounts/name")
def rename_account(body: AccountNameBody, conn=Depends(get_conn)):
    """Give an account your own name. Syncs keep it; they only update the bank's name."""
    name = " ".join(body.name.split())
    if len(name) > 60:
        fail(Exception("Keep account names to 60 characters or fewer."))
    with conn:
        cur = conn.execute("UPDATE accounts SET nickname = ? WHERE id = ?", (name or None, body.id))
    if not cur.rowcount:
        fail(Exception("That account no longer exists."))
    return {"ok": True}


class MergeAccountBody(BaseModel):
    old_id: str  # an account SimpleFIN stopped sending
    new_id: str  # the account that replaced it


@router.post("/api/accounts/merge")
def merge_account(body: MergeAccountBody, conn=Depends(get_conn)):
    """Fold an account SimpleFIN stopped sending into its replacement, so it isn't counted twice."""
    backup_if_real(conn, "before-merge-accounts")
    try:
        return merge_accounts(conn, body.old_id, body.new_id)
    except ValueError as e:
        fail(e)


class HideAccountBody(BaseModel):
    id: str


@router.post("/api/accounts/hide")
def hide_account(body: HideAccountBody, conn=Depends(get_conn)):
    """Leave a closed account out of net worth. Its transactions stay."""
    with conn:
        cur = conn.execute("UPDATE accounts SET hidden = 1 WHERE id = ?", (body.id,))
    if not cur.rowcount:
        fail(Exception("That account no longer exists."))
    return {"ok": True}


