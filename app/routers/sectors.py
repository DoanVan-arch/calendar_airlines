from fastapi import APIRouter, Depends, HTTPException, Query, Request, UploadFile, File, Form
from sqlalchemy.orm import Session
from sqlalchemy.orm.exc import ObjectDeletedError, StaleDataError
from typing import List, Optional
from datetime import datetime, timedelta
import io
import openpyxl

from ..database import get_db
from ..models import FlightSector, BlockTimeRule, TATRule, Aircraft, Airport, AuditLog, AppSetting
from ..schemas import FlightSectorCreate, FlightSectorUpdate, FlightSectorOut, SwapAircraftPayload, BulkCancelPayload
from .auth import get_session, require_editor, require_sector_creator, require_sector_editor
from .export import _read_sheet_indexed, _norm_time

router = APIRouter()


# ── helpers ────────────────────────────────────────────────────────────────────
# Cancelled sectors stay in the "HUỶ" row for this long (so the user can still
# restore them), then are permanently deleted automatically.
CANCEL_RETENTION = timedelta(hours=24)


def _sector_desc(db: Session, sector: FlightSector) -> str:
    """Human-readable one-line description of a sector for the audit log."""
    ac = db.query(Aircraft).filter(Aircraft.id == sector.aircraft_id).first()
    reg = ac.registration if ac else f"AC#{sector.aircraft_id}"
    fn = f" {sector.flight_number}" if sector.flight_number else ""
    return (f"{reg}{fn} {sector.origin}→{sector.destination} "
            f"{sector.flight_date} {sector.dep_utc}-{sector.arr_utc} UTC")


def _audit(db: Session, request: Optional[Request], action: str, sector: FlightSector,
           extra: Optional[str] = None):
    sess = get_session(request) if request is not None else None
    username = sess["username"] if sess else "system"
    detail = _sector_desc(db, sector)
    if extra:
        detail = f"{detail} | {extra}"
    db.add(AuditLog(
        timestamp=datetime.utcnow(),
        username=username,
        action=action,
        entity="sector",
        entity_id=sector.id,
        detail=detail[:500],
    ))
    db.commit()


AUTO_PURGE_KEY = "auto_purge_cancelled"


def _auto_purge_enabled(db: Session) -> bool:
    """Per-database switch (default ON): auto-delete cancelled sectors after 24h."""
    row = db.query(AppSetting).filter(AppSetting.key == AUTO_PURGE_KEY).first()
    return not (row and str(row.value).strip() in ("0", "false", "off"))


def _cancel_note(db: Session) -> str:
    return ("Chuyển vào dòng HUỶ (tự xoá sau 24h nếu không khôi phục)"
            if _auto_purge_enabled(db) else "Chuyển vào dòng HUỶ (chế độ tự xoá 24h đang tắt)")


def _purge_expired_cancelled(db: Session) -> int:
    """Permanently delete sectors that have been in the "HUỶ" row for more than
    CANCEL_RETENTION without being restored (only when the auto-purge switch is
    ON for this database). Legacy cancelled sectors with no cancelled_at
    timestamp get one now (their 24h countdown starts now)."""
    if not _auto_purge_enabled(db):
        return 0
    now = datetime.utcnow()
    legacy = db.query(FlightSector).filter(
        FlightSector.status == "cancelled", FlightSector.cancelled_at.is_(None)
    ).all()
    for s in legacy:
        s.cancelled_at = now
    if legacy:
        db.commit()

    expired = db.query(FlightSector).filter(
        FlightSector.status == "cancelled",
        FlightSector.cancelled_at < now - CANCEL_RETENTION,
    ).all()
    for s in expired:
        _audit(db, None, "PURGE", s, "Tự động xoá sau 24h nằm trong dòng HUỶ")
        db.delete(s)
    if expired:
        db.commit()
    return len(expired)


def time_to_minutes(hhmm: str) -> int:
    h, m = map(int, hhmm.split(":"))
    return h * 60 + m


def _parse_date(value: str) -> datetime:
    """Parse a flight_date value into a datetime, tolerating legacy/malformed
    values (e.g. "2026-01-15 00:00:00" or "2026-01-15T00:00:00") that may have
    been stored by older/buggy import code instead of the expected plain
    "YYYY-MM-DD" string."""
    text = str(value).strip()
    if " " in text:
        text = text.split(" ")[0]
    if "T" in text:
        text = text.split("T")[0]
    return datetime.strptime(text, "%Y-%m-%d")


def block_time_minutes(dep: str, arr: str) -> int:
    d, a = time_to_minutes(dep), time_to_minutes(arr)
    if a < d:
        a += 1440  # overnight
    return a - d


def minutes_to_hhmm(m: int) -> str:
    m = m % 1440
    return f"{m // 60:02d}:{m % 60:02d}"


def _check_overlap(db: Session, aircraft_id: int, flight_date: str,
                   dep_utc: str, arr_utc: str, exclude_id: Optional[int] = None):
    """Raise HTTPException if the proposed sector overlaps any existing active
    sector on the same aircraft & date."""
    dep_min = time_to_minutes(dep_utc)
    arr_min = time_to_minutes(arr_utc)
    if arr_min <= dep_min:
        arr_min += 1440  # overnight

    existing = (
        db.query(FlightSector)
        .filter(
            FlightSector.aircraft_id == aircraft_id,
            FlightSector.flight_date == flight_date,
            FlightSector.status == "active",
        )
        .all()
    )
    for s in existing:
        if exclude_id and s.id == exclude_id:
            continue
        s_dep = time_to_minutes(s.dep_utc)
        s_arr = time_to_minutes(s.arr_utc)
        if s_arr <= s_dep:
            s_arr += 1440
        # Overlap check: two intervals [a,b) and [c,d) overlap iff a < d and c < b
        if dep_min < s_arr and s_dep < arr_min:
            raise HTTPException(
                409,
                f"Chặng bay bị trùng thời gian với {s.origin}→{s.destination} "
                f"({s.dep_utc}–{s.arr_utc}) trên cùng tàu bay."
            )


def add_tz(hhmm: str, offset_hours: float) -> str:
    mins = time_to_minutes(hhmm) + int(offset_hours * 60)
    return minutes_to_hhmm(mins)


# ── CRUD ───────────────────────────────────────────────────────────────────────
@router.get("/", response_model=List[FlightSectorOut])
def list_sectors(
    date: Optional[str] = Query(None),
    aircraft_id: Optional[int] = Query(None),
    db: Session = Depends(get_db),
):
    q = db.query(FlightSector)
    _purge_expired_cancelled(db)
    if date:
        q = q.filter(FlightSector.flight_date == date)
    if aircraft_id:
        q = q.filter(FlightSector.aircraft_id == aircraft_id)
    return q.order_by(FlightSector.aircraft_id, FlightSector.dep_utc).all()


@router.get("/period", response_model=List[FlightSectorOut])
def list_sectors_period(
    start: str = Query(...),
    end: str = Query(...),
    db: Session = Depends(get_db),
):
    _purge_expired_cancelled(db)
    return (
        db.query(FlightSector)
        .filter(FlightSector.flight_date >= start, FlightSector.flight_date <= end)
        .order_by(FlightSector.flight_date, FlightSector.aircraft_id, FlightSector.dep_utc)
        .all()
    )


@router.post("/", response_model=FlightSectorOut, status_code=201)
def create_sector(request: Request, payload: FlightSectorCreate, db: Session = Depends(get_db)):
    require_sector_creator(request)
    ac = db.query(Aircraft).filter(Aircraft.id == payload.aircraft_id).first()
    if not ac:
        raise HTTPException(404, "Aircraft not found")
    _check_overlap(db, payload.aircraft_id, payload.flight_date,
                   payload.dep_utc, payload.arr_utc)
    sector = FlightSector(**payload.model_dump())
    db.add(sector)
    db.commit()
    db.refresh(sector)
    _audit(db, request, "CREATE", sector)
    return sector


@router.get("/auto-purge")
def get_auto_purge(db: Session = Depends(get_db)):
    return {"enabled": _auto_purge_enabled(db)}


@router.put("/auto-purge")
def set_auto_purge(request: Request, payload: dict, db: Session = Depends(get_db)):
    """Turn the "auto-delete cancelled sectors after 24h" mode ON/OFF for the
    current database. Turning it ON restarts the 24h countdown of every sector
    currently in the HUỶ row (so nothing is deleted the moment it is enabled)."""
    require_editor(request)
    enabled = bool(payload.get("enabled"))
    row = db.query(AppSetting).filter(AppSetting.key == AUTO_PURGE_KEY).first()
    if row is None:
        row = AppSetting(key=AUTO_PURGE_KEY, value="1" if enabled else "0")
        db.add(row)
    else:
        row.value = "1" if enabled else "0"
    if enabled:
        now = datetime.utcnow()
        for sct in db.query(FlightSector).filter(FlightSector.status == "cancelled").all():
            sct.cancelled_at = now
    sess = get_session(request)
    db.add(AuditLog(
        timestamp=datetime.utcnow(),
        username=sess["username"] if sess else "system",
        action="UPDATE", entity="sector", entity_id=None,
        detail="Chế độ tự xoá chặng HUỶ sau 24h: " + ("BẬT (đếm lại 24h)" if enabled else "TẮT"),
    ))
    db.commit()
    return {"enabled": enabled}


@router.put("/{sector_id}", response_model=FlightSectorOut)
def update_sector(request: Request, sector_id: int, payload: FlightSectorUpdate, db: Session = Depends(get_db)):
    require_sector_editor(request)
    sector = db.query(FlightSector).filter(FlightSector.id == sector_id).first()
    if not sector:
        raise HTTPException(404, "Sector not found")
    # Apply updates to determine final values for overlap check
    # Use exclude_unset (not exclude_none) so explicit `null` values sent by the
    # client (e.g. color: null to reset to the aircraft's inherited color) are
    # still applied, while fields the client simply omitted stay untouched.
    updates = payload.model_dump(exclude_unset=True)
    ac_id = updates.get("aircraft_id", sector.aircraft_id)
    f_date = updates.get("flight_date", sector.flight_date)
    dep = updates.get("dep_utc", sector.dep_utc)
    arr = updates.get("arr_utc", sector.arr_utc)
    status = updates.get("status", sector.status)
    # Only check overlap for active sectors
    if status == "active" and dep and arr:
        _check_overlap(db, ac_id, f_date, dep, arr, exclude_id=sector_id)
    # Record what actually changed for the audit log ("field: old → new")
    changes = []
    for field, value in updates.items():
        old = getattr(sector, field)
        if old != value:
            changes.append(f"{field}: {old if old not in (None, '') else '∅'} → {value if value not in (None, '') else '∅'}")
    for field, value in updates.items():
        setattr(sector, field, value)
    if "status" in updates:
        sector.cancelled_at = datetime.utcnow() if status == "cancelled" else None
    db.commit()
    db.refresh(sector)
    if changes:
        _audit(db, request, "UPDATE", sector, "; ".join(changes))
    return sector


@router.delete("/{sector_id}", status_code=204)
def delete_sector(request: Request, sector_id: int, db: Session = Depends(get_db)):
    require_sector_editor(request)
    sector = db.query(FlightSector).filter(FlightSector.id == sector_id).first()
    if not sector:
        raise HTTPException(404, "Sector not found")
    _audit(db, request, "DELETE", sector,
           "Xoá vĩnh viễn từ dòng HUỶ" if sector.status == "cancelled" else "Xoá vĩnh viễn")
    try:
        db.delete(sector)
        db.commit()
    except (ObjectDeletedError, StaleDataError):
        # The row was already deleted by a concurrent request (e.g. a
        # double-click on "Xoá lịch" firing two delete calls for the same
        # sector, or a slow request retried by the browser). Treat this as a
        # no-op success instead of a 500 — the end result (row gone) is the
        # same either way.
        db.rollback()


@router.post("/{sector_id}/cancel", response_model=FlightSectorOut)
def cancel_sector(request: Request, sector_id: int, db: Session = Depends(get_db)):
    """Move a sector to the "HUỶ" row (soft-cancel). It is NOT deleted yet: it
    can be restored within 24h, after which it is permanently deleted
    automatically (or the user can delete it right away from the HUỶ row)."""
    require_sector_editor(request)
    sector = db.query(FlightSector).filter(FlightSector.id == sector_id).first()
    if not sector:
        raise HTTPException(404, "Sector not found")
    sector.status = "cancelled"
    sector.cancelled_at = datetime.utcnow()
    db.commit()
    db.refresh(sector)
    _audit(db, request, "CANCEL", sector, _cancel_note(db))
    return sector


@router.post("/{sector_id}/restore", response_model=FlightSectorOut)
def restore_sector(request: Request, sector_id: int, db: Session = Depends(get_db)):
    require_sector_editor(request)
    sector = db.query(FlightSector).filter(FlightSector.id == sector_id).first()
    if not sector:
        raise HTTPException(404, "Sector not found")
    _check_overlap(db, sector.aircraft_id, sector.flight_date,
                   sector.dep_utc, sector.arr_utc, exclude_id=sector.id)
    sector.status = "active"
    sector.cancelled_at = None
    db.commit()
    db.refresh(sector)
    _audit(db, request, "RESTORE", sector, "Khôi phục từ dòng HUỶ")
    return sector


@router.post("/bulk-cancel")
def bulk_cancel_sectors(request: Request, payload: BulkCancelPayload, db: Session = Depends(get_db)):
    """Move multiple sectors to the "HUỶ" row at once (soft-cancel)."""
    require_sector_editor(request)
    sectors = db.query(FlightSector).filter(FlightSector.id.in_(payload.sector_ids)).all()
    now = datetime.utcnow()
    results = []
    for sector in sectors:
        sector.status = "cancelled"
        sector.cancelled_at = now
        results.append(sector.id)
    db.commit()
    for sector in sectors:
        _audit(db, request, "CANCEL", sector, _cancel_note(db))
    return {"ok": True, "cancelled": results}


@router.post("/bulk-restore")
def bulk_restore_sectors(request: Request, payload: BulkCancelPayload, db: Session = Depends(get_db)):
    """Restore multiple cancelled sectors at once."""
    require_sector_editor(request)
    sectors = db.query(FlightSector).filter(FlightSector.id.in_(payload.sector_ids)).all()
    results = []
    for sector in sectors:
        sector.status = "active"
        sector.cancelled_at = None
        results.append(sector.id)
    db.commit()
    for sector in sectors:
        _audit(db, request, "RESTORE", sector, "Khôi phục từ dòng HUỶ")
    return {"ok": True, "restored": results}


# ── Swap aircraft lines ────────────────────────────────────────────────────────
@router.post("/swap-aircraft", status_code=200)
def swap_aircraft_sectors(request: Request, payload: SwapAircraftPayload, db: Session = Depends(get_db)):
    """Atomically swap all flight sectors between two aircraft.

    If payload.date is provided, only sectors on that date are swapped.
    If payload.start_date and end_date are provided, swap date range.
    Otherwise all dates are swapped.
    """
    require_sector_editor(request)
    ac_a = db.query(Aircraft).filter(Aircraft.id == payload.aircraft_a_id).first()
    ac_b = db.query(Aircraft).filter(Aircraft.id == payload.aircraft_b_id).first()
    if not ac_a or not ac_b:
        raise HTTPException(404, "One or both aircraft not found")
    if payload.aircraft_a_id == payload.aircraft_b_id:
        raise HTTPException(400, "Cannot swap aircraft with itself")

    # Fetch sectors for each aircraft
    q_a = db.query(FlightSector).filter(FlightSector.aircraft_id == payload.aircraft_a_id)
    q_b = db.query(FlightSector).filter(FlightSector.aircraft_id == payload.aircraft_b_id)
    
    # Apply date filter
    date_str = "all dates"
    if payload.date:
        q_a = q_a.filter(FlightSector.flight_date == payload.date)
        q_b = q_b.filter(FlightSector.flight_date == payload.date)
        date_str = payload.date
    elif payload.start_date and payload.end_date:
        q_a = q_a.filter(FlightSector.flight_date >= payload.start_date, FlightSector.flight_date <= payload.end_date)
        q_b = q_b.filter(FlightSector.flight_date >= payload.start_date, FlightSector.flight_date <= payload.end_date)
        date_str = f"{payload.start_date} to {payload.end_date}"

    sectors_a = q_a.all()
    sectors_b = q_b.all()

    # Use sentinel=-1 to avoid unique constraint clashes during swap
    for s in sectors_a:
        s.aircraft_id = -1  # type: ignore[assignment]
    db.flush()

    for s in sectors_b:
        s.aircraft_id = payload.aircraft_a_id  # type: ignore[assignment]
    db.flush()

    for s in sectors_a:
        s.aircraft_id = payload.aircraft_b_id  # type: ignore[assignment]
    db.commit()

    # Audit
    sess = get_session(request)
    username = sess["username"] if sess else "system"
    db.add(AuditLog(
        timestamp=datetime.utcnow(),
        username=username,
        action="SWAP",
        entity="aircraft",
        entity_id=payload.aircraft_a_id,
        detail=(
            f"Swap lines: {ac_a.registration} ↔ {ac_b.registration} "
            f"({len(sectors_a)} + {len(sectors_b)} sectors, {date_str})"
        ),
    ))
    db.commit()

    return {
        "swapped_a": len(sectors_a),
        "swapped_b": len(sectors_b),
        "aircraft_a": ac_a.registration,
        "aircraft_b": ac_b.registration,
    }


# ── Clear sector colors for an aircraft ────────────────────────────────────────
@router.post("/clear-colors/aircraft/{ac_id}", status_code=200)
def clear_sector_colors(request: Request, ac_id: int, db: Session = Depends(get_db)):
    """Set color=NULL on all sectors of the given aircraft so they inherit ac color dynamically."""
    require_sector_editor(request)
    db.query(FlightSector).filter(FlightSector.aircraft_id == ac_id).update({"color": None})
    db.commit()
    return {"ok": True}


# ── Warnings ───────────────────────────────────────────────────────────────────
def _load_warnings_reference_data(db: Session):
    """Load all the reference/rule tables needed to compute warnings. Shared
    helper so that batched multi-date warning computation (used by the Gantt
    view, which needs warnings for every visible day) only has to load these
    mostly-static, rarely-changing tables ONCE per request instead of once per
    date — this used to be the main cost of refreshing the Gantt after any
    sector change, since the UI fetches warnings for every visible day."""
    bt_rules = {
        f"{r.origin}-{r.destination}": r.block_time_minutes
        for r in db.query(BlockTimeRule).all()
    }
    tat_map = {r.station: r.min_tat_minutes for r in db.query(TATRule).all()}
    default_tat_domestic = tat_map.pop("__DOMESTIC__", 40)
    default_tat_intl = tat_map.pop("__INTL__", 60)
    default_tat_dom_to_intl = tat_map.pop("__DOM_TO_INTL__", 60)
    default_tat_intl_to_dom = tat_map.pop("__INTL_TO_DOM__", 60)
    airport_tz = {ap.code: ap.timezone_offset for ap in db.query(Airport).all()}
    airport_dom = {ap.code: bool(ap.is_domestic) for ap in db.query(Airport).all()}

    def is_dom(code):
        if not code:
            return True  # assume domestic if unknown
        return airport_dom.get(code, True)  # default domestic

    def _get_tat(station: str, prev_origin, prev_dest,
                 next_origin, next_dest) -> int:
        """Get required TAT (minutes) with transition support.
        Transition TAT (DOM→INTL or INTL→DOM) takes priority over station-specific rules,
        because the type change requires a different handling regardless of the station.
        Unknown airports default to domestic to avoid false positives.
        """
        # Check transition first: inbound leg is domestic only if BOTH endpoints are domestic
        if prev_origin and prev_dest and next_origin and next_dest:
            inbound_dom  = is_dom(prev_origin) and is_dom(prev_dest)
            outbound_dom = is_dom(next_origin) and is_dom(next_dest)
            if inbound_dom != outbound_dom:
                return default_tat_dom_to_intl if (inbound_dom and not outbound_dom) else default_tat_intl_to_dom
        # Station-specific rule
        if station in tat_map:
            return tat_map[station]
        # Fallback: station-based domestic/intl default
        is_domestic = is_dom(station)
        return default_tat_domestic if is_domestic else default_tat_intl

    airport_curfew = {}
    for ap in db.query(Airport).all():
        if ap.curfew_open and ap.curfew_close:
            airport_curfew[ap.code] = (ap.curfew_open, ap.curfew_close)

    aircraft_list = db.query(Aircraft).order_by(Aircraft.line_order).all()

    return {
        "bt_rules": bt_rules,
        "airport_tz": airport_tz,
        "airport_curfew": airport_curfew,
        "get_tat": _get_tat,
        "aircraft_list": aircraft_list,
    }


def _compute_warnings_for_date(db: Session, date: str, ref: dict) -> list:
    """Compute the warnings list for a single date, using reference data
    already loaded via _load_warnings_reference_data() (shared across dates
    when called in a loop by the batched /warnings/period endpoint)."""
    warnings = []
    bt_rules = ref["bt_rules"]
    airport_tz = ref["airport_tz"]
    airport_curfew = ref["airport_curfew"]
    _get_tat = ref["get_tat"]
    aircraft_list = ref["aircraft_list"]

    for ac in aircraft_list:
        # Active sectors for this date, sorted by departure
        sectors = (
            db.query(FlightSector)
            .filter(
                FlightSector.aircraft_id == ac.id,
                FlightSector.flight_date == date,
                FlightSector.status == "active",
            )
            .order_by(FlightSector.dep_utc)
            .all()
        )

        for i, s in enumerate(sectors):
            key = f"{s.origin}-{s.destination}"
            actual_bt = block_time_minutes(s.dep_utc, s.arr_utc)

            # 1. Block-time mismatch
            if key in bt_rules:
                expected = bt_rules[key]
                diff = actual_bt - expected
                if abs(diff) > 0:
                    direction = "longer" if diff > 0 else "shorter"
                    warnings.append({
                        "type": "BLOCK_TIME",
                        "severity": "warning",
                        "sector_id": s.id,
                        "aircraft": ac.registration,
                        "message": (
                            f"{ac.registration} | {s.origin}→{s.destination} "
                            f"({s.dep_utc}-{s.arr_utc}): block time {abs(diff)} min "
                            f"{direction} than planned ({actual_bt} vs {expected} min)"
                        ),
                    })

            # 1b. Curfew check — departure at origin
            if s.origin in airport_curfew:
                curfew_open, curfew_close = airport_curfew[s.origin]
                dep_min = time_to_minutes(s.dep_utc)
                tz_offset = airport_tz.get(s.origin, 0)
                dep_local = (dep_min + int(tz_offset * 60)) % 1440
                c_open = time_to_minutes(curfew_open)
                c_close = time_to_minutes(curfew_close)
                # Check if departure is outside operating hours
                if c_open <= c_close:
                    outside = dep_local < c_open or dep_local >= c_close
                else:
                    outside = dep_local >= c_close and dep_local < c_open
                if outside:
                    dep_local_str = f"{dep_local // 60:02d}:{dep_local % 60:02d}"
                    warnings.append({
                        "type": "CURFEW",
                        "severity": "warning",
                        "sector_id": s.id,
                        "aircraft": ac.registration,
                        "message": (
                            f"{ac.registration} | Curfew {s.origin}: cất cánh lúc "
                            f"{dep_local_str} LCT ngoài giờ mở cửa "
                            f"{curfew_open}–{curfew_close}"
                        ),
                    })

            # 1c. Curfew check — arrival at destination
            if s.destination in airport_curfew:
                curfew_open, curfew_close = airport_curfew[s.destination]
                arr_min = time_to_minutes(s.arr_utc)
                tz_offset = airport_tz.get(s.destination, 0)
                arr_local = (arr_min + int(tz_offset * 60)) % 1440
                c_open = time_to_minutes(curfew_open)
                c_close = time_to_minutes(curfew_close)
                if c_open <= c_close:
                    outside = arr_local < c_open or arr_local >= c_close
                else:
                    outside = arr_local >= c_close and arr_local < c_open
                if outside:
                    arr_local_str = f"{arr_local // 60:02d}:{arr_local % 60:02d}"
                    warnings.append({
                        "type": "CURFEW",
                        "severity": "warning",
                        "sector_id": s.id,
                        "aircraft": ac.registration,
                        "message": (
                            f"{ac.registration} | Curfew {s.destination}: hạ cánh lúc "
                            f"{arr_local_str} LCT ngoài giờ mở cửa "
                            f"{curfew_open}–{curfew_close}"
                        ),
                    })

            # 2. TAT between consecutive sectors
            if i < len(sectors) - 1:
                next_s = sectors[i + 1]
                arr_min = time_to_minutes(s.arr_utc)
                dep_min = time_to_minutes(next_s.dep_utc)
                gap = dep_min - arr_min
                if gap < 0:
                    gap += 1440
                min_tat = _get_tat(s.destination, s.origin, s.destination,
                                   next_s.origin, next_s.destination)
                if gap < min_tat:
                    warnings.append({
                        "type": "TAT",
                        "severity": "error",
                        "sector_id": s.id,
                        "next_sector_id": next_s.id,
                        "aircraft": ac.registration,
                        "message": (
                            f"{ac.registration} | TAT at {s.destination} is {gap} min "
                            f"(minimum {min_tat} min) between "
                            f"{s.origin}→{s.destination} (arr {s.arr_utc}) "
                            f"and {next_s.origin}→{next_s.destination} (dep {next_s.dep_utc})"
                        ),
                    })

                # 3. Base mismatch: prev sector destination ≠ next sector origin
                if s.destination != next_s.origin:
                    warnings.append({
                        "type": "BASE_MISMATCH",
                        "severity": "warning",
                        "sector_id": s.id,
                        "next_sector_id": next_s.id,
                        "aircraft": ac.registration,
                        "message": (
                            f"{ac.registration} | Base mismatch: chặng {s.origin}→{s.destination} "
                            f"(arr {s.destination}) nhưng chặng tiếp theo xuất phát từ {next_s.origin}"
                        ),
                    })

        # ── Cross-day checks ──────────────────────────────────────────────
        # Find the most recent previous sector (any date before today)
        # and the earliest next sector (any date after today) for this aircraft.
        # This handles gaps of 2+ days between sectors.

        current_date_obj = _parse_date(date)

        if sectors:
            # --- Previous sector → today's first sector ---
            prev_sector = (
                db.query(FlightSector)
                .filter(
                    FlightSector.aircraft_id == ac.id,
                    FlightSector.flight_date < date,
                    FlightSector.status == "active",
                )
                .order_by(FlightSector.flight_date.desc(), FlightSector.arr_utc.desc())
                .first()
            )

            if prev_sector:
                first_today = sectors[0]
                prev_date_obj = _parse_date(prev_sector.flight_date)
                day_diff = (current_date_obj - prev_date_obj).days  # always >= 1

                # TAT gap: arrival on prev_date → departure on current date
                arr_min = time_to_minutes(prev_sector.arr_utc)
                dep_min = time_to_minutes(first_today.dep_utc)
                gap = (day_diff * 1440) - arr_min + dep_min

                min_tat = _get_tat(prev_sector.destination, prev_sector.origin, prev_sector.destination,
                                   first_today.origin, first_today.destination)

                if gap < min_tat:
                    warnings.append({
                        "type": "TAT",
                        "severity": "error",
                        "sector_id": prev_sector.id,
                        "next_sector_id": first_today.id,
                        "aircraft": ac.registration,
                        "message": (
                            f"{ac.registration} | TAT at {prev_sector.destination} is {gap} min "
                            f"(minimum {min_tat} min) between "
                            f"{prev_sector.origin}→{prev_sector.destination} "
                            f"({prev_sector.flight_date} arr {prev_sector.arr_utc}) "
                            f"and {first_today.origin}→{first_today.destination} "
                            f"({first_today.flight_date} dep {first_today.dep_utc})"
                        ),
                    })

                # Base mismatch: prev destination ≠ today's first origin
                if prev_sector.destination != first_today.origin:
                    warnings.append({
                        "type": "CONTINUITY",
                        "severity": "error",
                        "sector_id": prev_sector.id,
                        "next_sector_id": first_today.id,
                        "aircraft": ac.registration,
                        "message": (
                            f"{ac.registration} | Continuity break: {prev_sector.flight_date} "
                            f"ends at {prev_sector.destination} but {date} starts from "
                            f"{first_today.origin}"
                        ),
                    })

            # --- Today's last sector → next future sector ---
            next_sector = (
                db.query(FlightSector)
                .filter(
                    FlightSector.aircraft_id == ac.id,
                    FlightSector.flight_date > date,
                    FlightSector.status == "active",
                )
                .order_by(FlightSector.flight_date.asc(), FlightSector.dep_utc.asc())
                .first()
            )

            if next_sector:
                last_today = sectors[-1]
                next_date_obj = _parse_date(next_sector.flight_date)
                day_diff = (next_date_obj - current_date_obj).days  # always >= 1

                # Base mismatch: today's last destination ≠ next sector origin
                if last_today.destination != next_sector.origin:
                    warnings.append({
                        "type": "CONTINUITY",
                        "severity": "error",
                        "sector_id": last_today.id,
                        "next_sector_id": next_sector.id,
                        "aircraft": ac.registration,
                        "message": (
                            f"{ac.registration} | Continuity break: {date} ends at "
                            f"{last_today.destination} but {next_sector.flight_date} "
                            f"starts from {next_sector.origin}"
                        ),
                    })

    # ── Duplicate flight number check (across ALL aircraft on this date) ─────
    all_day_sectors = (
        db.query(FlightSector)
        .filter(
            FlightSector.flight_date == date,
            FlightSector.status == "active",
            FlightSector.flight_number.isnot(None),
            FlightSector.flight_number != "",
        )
        .all()
    )
    ac_map = {ac.id: ac.registration for ac in aircraft_list}
    fn_groups: dict = {}
    for s in all_day_sectors:
        fn_groups.setdefault(s.flight_number, []).append(s)
    for fn, group in fn_groups.items():
        if len(group) > 1:
            for s in group:
                others = [
                    f"{ac_map.get(o.aircraft_id, '?')} {o.origin}→{o.destination} {o.dep_utc}"
                    for o in group if o.id != s.id
                ]
                warnings.append({
                    "type": "DUPLICATE_FN",
                    "severity": "warning",
                    "sector_id": s.id,
                    "aircraft": ac_map.get(s.aircraft_id, "?"),
                    "message": (
                        f"{ac_map.get(s.aircraft_id, '?')} | Số hiệu {fn} trùng trong ngày {date}: "
                        + ", ".join(others)
                    ),
                })

    return warnings


@router.get("/warnings")
def get_warnings(
    date: str = Query(...),
    db: Session = Depends(get_db),
):
    """Return list of warnings for all aircraft on the given date."""
    ref = _load_warnings_reference_data(db)
    warnings = _compute_warnings_for_date(db, date, ref)
    return {"date": date, "warnings": warnings}


@router.get("/warnings/period")
def get_warnings_period(
    start: str = Query(...),
    end: str = Query(...),
    db: Session = Depends(get_db),
):
    """Batched version of /warnings for a whole range of dates in ONE request —
    used by the Gantt view, which needs warnings for every visible day.
    Reference/rule tables (block-time rules, TAT rules, airports, aircraft
    list) are loaded ONCE and reused across all dates in the range, instead of
    once per date as happened when the frontend made one /warnings call per
    visible day. This is the main fix for "Gantt load lại lâu mỗi khi thay đổi
    chặng bay" — the old approach made DAYS_SHOWN separate HTTP round-trips
    (each re-querying the same mostly-static reference tables) every time the
    Gantt refreshed after any sector change."""
    start_dt = _parse_date(start)
    end_dt = _parse_date(end)
    if end_dt < start_dt:
        raise HTTPException(400, "end date must be >= start date")

    ref = _load_warnings_reference_data(db)

    by_date = {}
    d = start_dt
    while d <= end_dt:
        ds = d.strftime("%Y-%m-%d")
        by_date[ds] = _compute_warnings_for_date(db, ds, ref)
        d += timedelta(days=1)

    return {"start": start, "end": end, "by_date": by_date}


# ── Import sectors from Excel template + date range / day-of-week pattern ──────
#
# Template columns (header row required, order flexible, Vietnamese/English
# header names both accepted):
#   Tail (registration) | From (origin) | To (destination) | Dep UTC | Arr UTC
#   | Flight No. | Day (digits 1-7, Monday=1 ... Sunday=7, e.g. "1357" means
#   the flight operates on Mon/Wed/Fri/Sun)
#
# Also accepts the airline's standard schedule-sheet header names:
#   FLT (flight no.) | TYPE (service code: J/C/P...) | REG (registration) |
#   AC (aircraft type, informational only — not used/validated) |
#   DEP (origin) | ARR (destination) | STD (dep UTC) | STA (arr UTC) |
#   DOO (day of operation, same digit pattern as "Day")
#
# For each row, a FlightSector is created on every date within
# [start_date, end_date] whose ISO weekday (Monday=1...Sunday=7, matching the
# convention already used for day_of_week in export.py) matches one of the
# digits in the row's "Day"/"DOO" column. Existing identical sectors (same
# aircraft/date/origin/destination/dep_utc) are skipped to avoid duplicates.

_IMPORT_PATTERN_HEADER_ALIASES = {
    "tail": "tail", "registration": "tail", "tau": "tail", "tàu": "tail", "số đăng bạ": "tail",
    "reg": "tail",
    "from": "from", "origin": "from", "điểm đi": "from",
    "dep": "from",
    "to": "to", "destination": "to", "điểm đến": "to",
    "arr": "to",
    "dep utc": "dep_utc", "dep_utc": "dep_utc", "giờ đi utc": "dep_utc", "gio di utc": "dep_utc",
    "std": "dep_utc",
    "arr utc": "arr_utc", "arr_utc": "arr_utc", "giờ đến utc": "arr_utc", "gio den utc": "arr_utc",
    "sta": "arr_utc",
    "flight no.": "flight_no", "flight no": "flight_no", "flight_number": "flight_no",
    "số hiệu": "flight_no", "so hieu": "flight_no",
    "flt": "flight_no",
    "day": "day", "day of week": "day", "thứ": "day",
    "doo": "day",
    "ngày": "date", "ngay": "date", "date": "date", "ngày bay": "date", "ngay bay": "date",
    "flight date": "date", "flight_date": "date",
    "type": "service_code", "svc": "service_code", "service_code": "service_code",
    "ac": "ac_type", "aircraft type": "ac_type", "ac_type": "ac_type",
}


def _map_import_pattern_row(raw_row: dict) -> dict:
    """Normalize a raw Excel row dict (arbitrary header text) into the fixed
    keys: date, tail, from, to, dep_utc, arr_utc, flight_no, day, service_code,
    ac_type (ac_type is accepted but purely informational — not used)."""
    mapped = {}
    for header, value in raw_row.items():
        key = _IMPORT_PATTERN_HEADER_ALIASES.get(str(header).strip().lower())
        if key:
            mapped[key] = value
    return mapped


_MONTH_ABBR = {m: i for i, m in enumerate(
    ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"], start=1)}


def _parse_import_date(value) -> Optional[str]:
    """Parse the "Ngày" cell of the import template into 'YYYY-MM-DD'.
    Accepts Excel date cells, 'YYYY-MM-DD', 'DD/MM/YYYY', 'DD-MM-YYYY',
    'DD/MM/YY' and airline style '01DEC26' / '01DEC2026'. Returns None if empty."""
    import datetime as _d
    import re as _re
    if value is None or value == "":
        return None
    if isinstance(value, _d.datetime):
        return value.strftime("%Y-%m-%d")
    if isinstance(value, _d.date):
        return value.strftime("%Y-%m-%d")
    if isinstance(value, (int, float)):
        # Raw Excel serial date number
        return (_d.datetime(1899, 12, 30) + _d.timedelta(days=float(value))).strftime("%Y-%m-%d")
    text = str(value).strip().upper()
    text = text.split(" ")[0].split("T")[0]
    m = _re.fullmatch(r"(\d{4})-(\d{1,2})-(\d{1,2})", text)
    if m:
        y, mo, d = map(int, m.groups())
        return _d.date(y, mo, d).strftime("%Y-%m-%d")
    m = _re.fullmatch(r"(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})", text)
    if m:
        d, mo, y = map(int, m.groups())
        if y < 100:
            y += 2000
        return _d.date(y, mo, d).strftime("%Y-%m-%d")
    m = _re.fullmatch(r"(\d{1,2})([A-Z]{3})(\d{2,4})", text)
    if m and m.group(2) in _MONTH_ABBR:
        d, y = int(m.group(1)), int(m.group(3))
        if y < 100:
            y += 2000
        return _d.date(y, _MONTH_ABBR[m.group(2)], d).strftime("%Y-%m-%d")
    raise ValueError(f"Ngày không hợp lệ: '{value}' (dùng dd/mm/yyyy, yyyy-mm-dd hoặc 01DEC26)")


@router.post("/import-pattern")
async def import_sectors_pattern(
    request: Request,
    file: UploadFile = File(...),
    start_date: Optional[str] = Form(None),
    end_date: Optional[str] = Form(None),
    db: Session = Depends(get_db),
):
    """Import flight sectors from an Excel template.

    Each row is placed on the date given in its own "Ngày" column. For
    backward compatibility, rows WITHOUT a date can still be expanded across
    [start_date, end_date] using the row's "DOO"/"Day" weekday digits, if
    those form fields are provided."""
    require_sector_creator(request)

    has_range = bool(start_date and end_date)
    if has_range and end_date < start_date:
        raise HTTPException(400, "Khoảng ngày không hợp lệ")

    content = await file.read()
    try:
        wb = openpyxl.load_workbook(io.BytesIO(content), data_only=True)
    except Exception as e:
        raise HTTPException(400, f"Không đọc được file Excel: {e}")

    # Read first sheet regardless of its name (template has no fixed sheet title requirement)
    sheet_title = wb.sheetnames[0] if wb.sheetnames else None
    raw_rows = _read_sheet_indexed(wb, sheet_title) if sheet_title else []
    if not raw_rows:
        raise HTTPException(400, "File Excel không có dữ liệu")

    # Registration (tail number) -> aircraft_id lookup
    aircraft_id_by_reg = {
        a.registration.upper(): a.id
        for a in db.query(Aircraft).all()
        if a.registration
    }

    # Legacy range expansion (only used for rows without a "Ngày" value)
    all_dates = []
    if has_range:
        d = datetime.strptime(start_date, "%Y-%m-%d")
        end_dt = datetime.strptime(end_date, "%Y-%m-%d")
        while d <= end_dt:
            all_dates.append(d)
            d += timedelta(days=1)

    created = 0
    skipped = 0
    errors = []
    min_date, max_date = None, None

    for row_num, raw_row in raw_rows:
        try:
            row = _map_import_pattern_row(raw_row)

            date_val   = row.get("date")
            tail_val   = row.get("tail")
            from_val   = row.get("from")
            to_val     = row.get("to")
            dep_val    = row.get("dep_utc")
            arr_val    = row.get("arr_utc")
            fn_val     = row.get("flight_no")
            day_val    = row.get("day")

            row_date = _parse_import_date(date_val)
            if not row_date and not (has_range and day_val not in (None, "")):
                raise ValueError("Thiếu cột Ngày (ngày bay của chặng)")

            missing = [name for name, v in [
                ("REG", tail_val), ("DEP", from_val), ("ARR", to_val),
                ("STD", dep_val), ("STA", arr_val),
            ] if v in (None, "")]
            if missing:
                raise ValueError(f"Thiếu dữ liệu bắt buộc: {', '.join(missing)}")

            tail = str(tail_val).upper().strip()
            ac_id = aircraft_id_by_reg.get(tail)
            if ac_id is None:
                raise ValueError(f"Không tìm thấy tàu bay có số đăng bạ '{tail_val}'")

            origin = str(from_val).upper().strip()
            destination = str(to_val).upper().strip()
            dep_utc = _norm_time(dep_val)
            arr_utc = _norm_time(arr_val)
            if not dep_utc or not arr_utc:
                raise ValueError("Giờ đi/giờ đến không hợp lệ (định dạng HH:MM)")

            if row_date:
                target_dates = [row_date]
            else:
                # Legacy: expand over the range by weekday digits (1=Mon...7=Sun)
                day_digits = {int(ch) for ch in str(day_val).strip() if ch in "1234567"}
                if not day_digits:
                    raise ValueError(f"Cột DOO không hợp lệ: '{day_val}' (dùng chữ số 1-7)")
                target_dates = [dt.strftime("%Y-%m-%d") for dt in all_dates if dt.isoweekday() in day_digits]

            flight_number = str(fn_val).strip() if fn_val not in (None, "") else None
            # Excel numeric cells may come back as int/float (e.g. 320 or 320.0)
            if isinstance(fn_val, float) and fn_val.is_integer():
                flight_number = str(int(fn_val))
            elif isinstance(fn_val, int):
                flight_number = str(fn_val)
            # Digits only (e.g. "320") → auto prefix "VU-" (→ "VU-320")
            if flight_number and flight_number.isdigit():
                flight_number = f"VU-{flight_number}"

            # Service code (TYPE column: J=Regular, C=Charter, P=Ferry...), default "J".
            svc_val = row.get("service_code")
            service_code = str(svc_val).upper().strip() if svc_val not in (None, "") else "J"
            # "AC" column is purely informational (aircraft type comes from REG).

            for flight_date in target_dates:
                dup = db.query(FlightSector).filter(
                    FlightSector.aircraft_id == ac_id,
                    FlightSector.flight_date == flight_date,
                    FlightSector.origin == origin,
                    FlightSector.destination == destination,
                    FlightSector.dep_utc == dep_utc,
                    FlightSector.status == "active",
                ).first()
                if dup:
                    skipped += 1
                    continue

                db.add(FlightSector(
                    aircraft_id=ac_id,
                    flight_date=flight_date,
                    origin=origin,
                    destination=destination,
                    dep_utc=dep_utc,
                    arr_utc=arr_utc,
                    flight_number=flight_number,
                    status="active",
                    sequence=0,
                    service_code=service_code,
                ))
                created += 1
                min_date = flight_date if (min_date is None or flight_date < min_date) else min_date
                max_date = flight_date if (max_date is None or flight_date > max_date) else max_date
        except Exception as e:
            errors.append({"row": row_num, "error": str(e)})

    db.commit()

    sess = get_session(request)
    span = f"{min_date}→{max_date}" if min_date else "(không có ngày)"
    db.add(AuditLog(
        timestamp=datetime.utcnow(),
        username=sess["username"] if sess else "system",
        action="IMPORT",
        entity="sector",
        entity_id=None,
        detail=(f"Import mẫu '{file.filename}' {span}: tạo {created}, "
                f"bỏ qua {skipped} trùng, {len(errors)} dòng lỗi")[:500],
    ))
    db.commit()

    return {
        "ok": True,
        "created": created,
        "skipped": skipped,
        "errors": errors,
        "first_date": min_date,
    }


# ── Bulk service code (SVC) by flight number + date range ─────────────────────
def _fn_key(fn: Optional[str]) -> str:
    """Normalize a flight number for matching: 'VU-123', 'vu123', ' VU 123 ' → 'VU123'."""
    return "".join(ch for ch in str(fn or "").upper() if ch.isalnum())


@router.post("/bulk-service-code")
def bulk_service_code(request: Request, payload: dict, db: Session = Depends(get_db)):
    """Set the service code (J=Regular, C=Charter, P=Ferry...) of every active
    sector with the given flight number in [start_date, end_date].
    Body: {flight_number, start_date, end_date, service_code, dry_run?}.
    Flight numbers match ignoring case, spaces and '-' (VU123 == VU-123);
    a digits-only input (123) is treated as VU123."""
    require_sector_editor(request)
    fn = str(payload.get("flight_number") or "").strip()
    start = str(payload.get("start_date") or "")
    end = str(payload.get("end_date") or "")
    svc = str(payload.get("service_code") or "").upper().strip()
    dry_run = bool(payload.get("dry_run"))
    if not fn or not start or not end or not svc:
        raise HTTPException(400, "Cần nhập đủ số hiệu, khoảng ngày và service code")
    if end < start:
        raise HTTPException(400, "Khoảng ngày không hợp lệ")
    key = _fn_key(fn)
    if key.isdigit():
        key = "VU" + key

    candidates = db.query(FlightSector).filter(
        FlightSector.flight_date >= start,
        FlightSector.flight_date <= end,
        FlightSector.status == "active",
        FlightSector.flight_number.isnot(None),
    ).all()
    matched = [s for s in candidates if _fn_key(s.flight_number) == key]
    to_change = [s for s in matched if (s.service_code or "J") != svc]

    if not dry_run and to_change:
        for s in to_change:
            s.service_code = svc
        db.commit()
        sess = get_session(request)
        db.add(AuditLog(
            timestamp=datetime.utcnow(),
            username=sess["username"] if sess else "system",
            action="UPDATE",
            entity="sector",
            entity_id=None,
            detail=(f"SVC hàng loạt: số hiệu {fn} {start}→{end}: service_code → {svc} "
                    f"({len(to_change)} chặng)")[:500],
        ))
        db.commit()

    return {
        "ok": True,
        "matched": len(matched),
        "changed": 0 if dry_run else len(to_change),
        "would_change": len(to_change),
        "dates": sorted({s.flight_date for s in matched}),
    }
