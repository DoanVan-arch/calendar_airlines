"""Audit log router – read-only access to the change history of the CURRENT database.

The audit table lives inside each business database, and `get_db` resolves the
database selected by the caller's session, so every user only sees the history
of the database they have selected."""

from typing import List, Optional

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from ..database import get_db, get_master_db
from ..models import AuditLog, User
from ..schemas import AuditLogOut

router = APIRouter()


@router.get("/", response_model=List[AuditLogOut])
def list_audit_log(
    limit: int = Query(200, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    username: Optional[str] = Query(None),
    entity: Optional[str] = Query(None),
    action: Optional[str] = Query(None),
    db: Session = Depends(get_db),
):
    q = db.query(AuditLog)
    if username:
        q = q.filter(AuditLog.username == username)
    if entity:
        q = q.filter(AuditLog.entity == entity)
    if action:
        q = q.filter(AuditLog.action == action.upper())
    return q.order_by(AuditLog.timestamp.desc()).offset(offset).limit(limit).all()


@router.get("/users")
def list_audit_users(db: Session = Depends(get_db), master: Session = Depends(get_master_db)):
    """User names for the history filter combobox: every account in the user
    database, plus any other name that appears in this database's history
    (e.g. "system" for automatic deletions, or accounts deleted since)."""
    names = {u.username for u in master.query(User).all()}
    names |= {r[0] for r in db.query(AuditLog.username).distinct().all() if r[0]}
    return sorted(names, key=str.lower)
