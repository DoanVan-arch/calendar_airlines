"""Planning tools:

  POST /api/tools/optimize-maintenance  – re-assign flights of an aircraft that is in
        maintenance during a UTC time window to other aircraft that can legally fly them.
  POST /api/tools/compare               – compare the CURRENT schedule with a previously saved
        file (Excel "Lưu lịch" / JSON) and list added / missing / modified flights.
"""

import io
import json
from datetime import datetime, timedelta, date as _date
from typing import List, Optional

import openpyxl
from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import Aircraft, FlightSector, MaintenanceBlock, AuditLog
from .auth import get_session, require_sector_editor, require_can_save
from .export import _norm_date, _norm_time
from .sectors import _audit, _load_warnings_reference_data, time_to_minutes

router = APIRouter()

SEARCH_DAYS = 5      # how many days around the window are inspected for each candidate aircraft


# ══════════════════════════════════════════════════════════════════════════════
#  1. Optimize: move flights out of a maintenance window
# ══════════════════════════════════════════════════════════════════════════════
def _day_index(ds: str) -> int:
    return datetime.strptime(ds[:10], "%Y-%m-%d").date().toordinal()


def _abs_span(s: FlightSector):
    base = _day_index(s.flight_date) * 1440
    dep = base + time_to_minutes(s.dep_utc)
    arr = base + time_to_minutes(s.arr_utc)
    if time_to_minutes(s.arr_utc) <= time_to_minutes(s.dep_utc):
        arr += 1440
    return dep, arr


def _fmt_abs(m: int) -> str:
    d = _date.fromordinal(m // 1440)
    mm = m % 1440
    return f"{d.isoformat()} {mm // 60:02d}:{mm % 60:02d}"


def _sector_brief(s: FlightSector) -> dict:
    return {
        "sector_id": s.id, "flight_number": s.flight_number, "flight_date": s.flight_date,
        "origin": s.origin, "destination": s.destination,
        "dep_utc": s.dep_utc, "arr_utc": s.arr_utc,
    }


@router.post("/optimize-maintenance")
def optimize_maintenance(request: Request, payload: dict, db: Session = Depends(get_db)):
    """Body: {items: [{registration, start_time "HH:MM", end_time "HH:MM", date "YYYY-MM-DD"}]}

    For every item, all ACTIVE flights of that aircraft overlapping the window are
    taken as one chain and moved to ANOTHER aircraft only if that aircraft
      (1) has no flight overlapping the chain, and keeps the minimum TAT before and
          after it (TAT rules of the airport), and
      (2) is positioned correctly: its previous flight lands where the chain starts
          and its next flight departs where the chain ends.
    Chains for which no aircraft qualifies are left untouched and reported."""
    require_sector_editor(request)
    items = payload.get("items") or []
    if not items:
        raise HTTPException(400, "Chưa nhập dòng bảo trì nào")

    aircraft = db.query(Aircraft).order_by(Aircraft.line_order, Aircraft.id).all()
    reg_map = {a.registration.upper(): a for a in aircraft if a.registration}
    by_id = {a.id: a for a in aircraft}
    ref = _load_warnings_reference_data(db)
    get_tat = ref["get_tat"]

    # ── Parse items into absolute windows ────────────────────────────────────
    windows = []
    errors = []
    for n, it in enumerate(items, start=1):
        try:
            reg = str(it.get("registration") or "").upper().strip()
            ac = reg_map.get(reg)
            if not ac:
                raise ValueError(f"Không tìm thấy tàu bay '{it.get('registration')}'")
            st = _norm_time(it.get("start_time")); en = _norm_time(it.get("end_time"))
            ds = _norm_date(it.get("date"))
            if not st or not en or not ds:
                raise ValueError("Thiếu giờ bắt đầu / giờ kết thúc / ngày")
            ws = _day_index(ds) * 1440 + time_to_minutes(st)
            we = _day_index(ds) * 1440 + time_to_minutes(en)
            if we <= ws:
                we += 1440     # window crosses midnight
            windows.append({"row": n, "ac": ac, "date": ds, "start": st, "end": en, "ws": ws, "we": we})
        except Exception as e:
            errors.append({"row": n, "error": str(e)})

    if not windows:
        return {"ok": True, "moved": [], "unresolved": [], "errors": errors}

    lo = min(w["ws"] for w in windows) // 1440 - SEARCH_DAYS
    hi = max(w["we"] for w in windows) // 1440 + SEARCH_DAYS
    d_lo = _date.fromordinal(lo).isoformat(); d_hi = _date.fromordinal(hi).isoformat()

    # In-memory schedule of every aircraft (active sectors only) around the windows
    sched = {a.id: [] for a in aircraft}
    for s in (db.query(FlightSector)
              .filter(FlightSector.status == "active",
                      FlightSector.flight_date >= d_lo, FlightSector.flight_date <= d_hi).all()):
        dep, arr = _abs_span(s)
        sched.setdefault(s.aircraft_id, []).append({"dep": dep, "arr": arr, "o": s.origin, "d": s.destination, "id": s.id, "obj": s})

    # Maintenance blocks already stored (a candidate in maintenance can't take flights)
    mx_blocks = db.query(MaintenanceBlock).filter(
        MaintenanceBlock.end_date >= d_lo, MaintenanceBlock.start_date <= d_hi).all()

    def mx_conflict(ac_id: int, a: int, b: int) -> bool:
        for m in mx_blocks:
            if m.aircraft_id != ac_id:
                continue
            ms = _day_index(m.start_date) * 1440 + (time_to_minutes(m.start_time) if m.start_time else 0)
            me = _day_index(m.end_date) * 1440 + (time_to_minutes(m.end_time) if m.end_time else 1440)
            if a < me and ms < b:
                return True
        return False

    moved, unresolved = [], []

    for w in windows:
        src = w["ac"]
        # Flights of the source aircraft overlapping the window → one chain
        chain = [x for x in sched.get(src.id, []) if x["dep"] < w["we"] and x["arr"] > w["ws"]]
        chain.sort(key=lambda x: x["dep"])
        if not chain:
            continue
        c_start, c_end = chain[0]["dep"], chain[-1]["arr"]
        first_o, last_d = chain[0]["o"], chain[-1]["d"]
        window_txt = f"{w['date']} {w['start']}–{w['end']} UTC"
        brief = [_sector_brief(x["obj"]) for x in chain]

        reasons = {"busy": 0, "tat": 0, "pos": 0, "mx": 0, "unknown_pos": 0}
        ok_candidates = []
        for cand in aircraft:
            if cand.id == src.id or (cand.registration or "").strip().upper() in ("TẠM", "TAM"):
                continue
            # another aircraft that is itself in maintenance in this input during the chain
            if any(o["ac"].id == cand.id and o["ws"] < c_end and c_start < o["we"] for o in windows):
                reasons["mx"] += 1; continue
            if mx_conflict(cand.id, c_start, c_end):
                reasons["mx"] += 1; continue
            flights = sorted(sched.get(cand.id, []), key=lambda x: x["dep"])
            # (1) no overlap with the chain
            if any(f["dep"] < c_end and f["arr"] > c_start for f in flights):
                reasons["busy"] += 1; continue
            prev = max((f for f in flights if f["arr"] <= c_start), key=lambda f: f["arr"], default=None)
            nxt = min((f for f in flights if f["dep"] >= c_end), key=lambda f: f["dep"], default=None)
            if prev is None and nxt is None:
                reasons["unknown_pos"] += 1; continue      # location unknown → not a safe candidate
            # (1b) TAT before / after
            tat_ok = True
            if prev is not None:
                need = get_tat(prev["d"], prev["o"], prev["d"], first_o, chain[0]["d"])
                if c_start - prev["arr"] < need: tat_ok = False
            if nxt is not None:
                need = get_tat(last_d, chain[-1]["o"], last_d, nxt["o"], nxt["d"])
                if nxt["dep"] - c_end < need: tat_ok = False
            if not tat_ok:
                reasons["tat"] += 1; continue
            # (2) position: previous flight lands at chain origin, next departs from chain destination
            if (prev is not None and prev["d"] != first_o) or (nxt is not None and nxt["o"] != last_d):
                reasons["pos"] += 1; continue
            same_type = (cand.ac_type or "") == (src.ac_type or "")
            ok_candidates.append((0 if same_type else 1, cand.line_order or 0, cand.id, cand))

        if not ok_candidates:
            parts = []
            if reasons["busy"]:        parts.append(f"{reasons['busy']} tàu đang có chặng trùng giờ")
            if reasons["tat"]:         parts.append(f"{reasons['tat']} tàu không đủ TAT")
            if reasons["pos"]:         parts.append(f"{reasons['pos']} tàu lệch điểm hạ/cất cánh (cần đáp {first_o} trước và cất {last_d} sau)")
            if reasons["mx"]:          parts.append(f"{reasons['mx']} tàu đang bảo trì")
            if reasons["unknown_pos"]: parts.append(f"{reasons['unknown_pos']} tàu không có chặng nào quanh thời điểm này (không xác định vị trí)")
            unresolved.append({
                "row": w["row"], "registration": src.registration, "date": w["date"],
                "window": window_txt, "sectors": brief,
                "reason": "Không có tàu bay phù hợp" + (": " + "; ".join(parts) if parts else ""),
            })
            continue

        ok_candidates.sort(key=lambda t: t[:3])
        target = ok_candidates[0][3]
        # Apply: move every sector of the chain to the target aircraft
        for x in chain:
            s = x["obj"]
            s.aircraft_id = target.id
            sched[src.id].remove(x)
            sched.setdefault(target.id, []).append(x)
        db.commit()
        for x in chain:
            _audit(db, request, "OPTIMIZE", x["obj"],
                   f"Tối ưu bảo trì {src.registration} ({window_txt}): chuyển {src.registration} → {target.registration}")
        for b in brief:
            moved.append({**b, "from_aircraft_id": src.id, "from_registration": src.registration,
                          "to_aircraft_id": target.id, "to_registration": target.registration,
                          "window": window_txt})

    return {"ok": True, "moved": moved, "unresolved": unresolved, "errors": errors}


# ══════════════════════════════════════════════════════════════════════════════
#  2. Compare current schedule with a saved file
# ══════════════════════════════════════════════════════════════════════════════
_FIELDS = ["flight_number", "origin", "destination", "dep_utc", "arr_utc", "service_code", "status"]
_FIELD_LABEL = {"registration": "Tàu", "flight_date": "Ngày", "flight_number": "Số hiệu", "origin": "Điểm đi",
                "destination": "Điểm đến", "dep_utc": "Giờ đi", "arr_utc": "Giờ đến",
                "service_code": "SVC", "status": "Trạng thái"}


def _norm_row(reg, flight_date, origin, destination, dep, arr, fn, svc, status) -> dict:
    return {
        "registration": str(reg or "").upper().strip(),
        "flight_date": _norm_date(flight_date),
        "origin": str(origin or "").upper().strip(),
        "destination": str(destination or "").upper().strip(),
        "dep_utc": _norm_time(dep),
        "arr_utc": _norm_time(arr),
        "flight_number": ("".join(str(fn).upper().split()) if fn not in (None, "") else ""),
        "service_code": (str(svc).upper().strip() if svc not in (None, "") else "J"),
        "status": (str(status).lower().strip() if status not in (None, "") else "active"),
    }


def _read_saved_file(name: str, content: bytes) -> List[dict]:
    rows = []
    if name.lower().endswith(".json"):
        data = json.loads(content.decode("utf-8-sig"))
        reg_by_id = {a.get("id"): a.get("registration") for a in data.get("aircraft", [])}
        for s in data.get("sectors", []):
            rows.append(_norm_row(s.get("registration") or reg_by_id.get(s.get("aircraft_id")), s.get("flight_date"),
                                  s.get("origin"), s.get("destination"), s.get("dep_utc"), s.get("arr_utc"),
                                  s.get("flight_number"), s.get("service_code"), s.get("status")))
        return rows
    wb = openpyxl.load_workbook(io.BytesIO(content), data_only=True)
    if "sectors" not in wb.sheetnames:
        raise HTTPException(400, 'File không phải file "Lưu lịch" (thiếu sheet "sectors")')
    reg_by_id = {}
    if "aircraft" in wb.sheetnames:
        ar = list(wb["aircraft"].iter_rows(values_only=True))
        if ar:
            h = [str(x or "").strip() for x in ar[0]]
            if "id" in h and "registration" in h:
                for r in ar[1:]:
                    reg_by_id[r[h.index("id")]] = r[h.index("registration")]
    sr = list(wb["sectors"].iter_rows(values_only=True))
    if not sr:
        return rows
    h = [str(x or "").strip() for x in sr[0]]
    g = lambda r, k: r[h.index(k)] if k in h and h.index(k) < len(r) else None
    for r in sr[1:]:
        if all(v is None for v in r):
            continue
        reg = g(r, "registration") or reg_by_id.get(g(r, "aircraft_id"))
        rows.append(_norm_row(reg, g(r, "flight_date"), g(r, "origin"), g(r, "destination"), g(r, "dep_utc"),
                              g(r, "arr_utc"), g(r, "flight_number"), g(r, "service_code"), g(r, "status")))
    return rows


def _diff(old: dict, new: dict) -> List[str]:
    out = []
    for k in ["registration", "flight_date"] + _FIELDS:
        if old.get(k) != new.get(k):
            ov = old.get(k) if old.get(k) not in (None, "") else "∅"
            nv = new.get(k) if new.get(k) not in (None, "") else "∅"
            out.append(f"{_FIELD_LABEL[k]}: {ov} → {nv}")
    return out


@router.post("/compare")
async def compare_schedule(
    request: Request,
    file: UploadFile = File(...),
    start_date: Optional[str] = Form(None),
    end_date: Optional[str] = Form(None),
    db: Session = Depends(get_db),
):
    """Compare the current database with a saved file.
    - added    : flights in the CURRENT schedule that the old file does not have
    - missing  : flights in the OLD file that no longer exist now
    - modified : same flight but something changed (time, aircraft, date, SVC, status…)"""
    require_can_save(request)
    content = await file.read()
    try:
        old_rows = _read_saved_file(file.filename or "", content)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(400, f"Không đọc được file: {e}")

    ac_reg = {a.id: a.registration for a in db.query(Aircraft).all()}
    cur_rows = [
        {**_norm_row(ac_reg.get(s.aircraft_id), s.flight_date, s.origin, s.destination, s.dep_utc, s.arr_utc,
                     s.flight_number, s.service_code, s.status), "_id": s.id}
        for s in db.query(FlightSector).all()
    ]

    def in_range(r):
        d = r["flight_date"]
        return bool(d) and (not start_date or d >= start_date) and (not end_date or d <= end_date)
    old_rows = [r for r in old_rows if in_range(r)]
    cur_rows = [r for r in cur_rows if in_range(r)]

    full = lambda r: tuple(r[k] for k in ["registration", "flight_date"] + _FIELDS)
    old_left, cur_left = list(old_rows), list(cur_rows)
    unchanged = 0

    def take_matches(keyfn, accept_modified):
        """Pair up rows of old_left / cur_left having the same key. Returns list of (old,new) pairs."""
        nonlocal old_left, cur_left
        idx = {}
        for c in cur_left:
            idx.setdefault(keyfn(c), []).append(c)
        pairs, rest_old = [], []
        used = set()
        for o in old_left:
            cands = idx.get(keyfn(o))
            if cands:
                # nearest departure time first
                cands.sort(key=lambda c: abs(time_to_minutes(c["dep_utc"] or "00:00") - time_to_minutes(o["dep_utc"] or "00:00")))
                c = cands.pop(0)
                used.add(id(c)); pairs.append((o, c))
            else:
                rest_old.append(o)
        old_left = rest_old
        cur_left = [c for c in cur_left if id(c) not in used]
        return pairs

    modified = []
    # A: identical
    pairs = take_matches(full, False)
    unchanged += len(pairs)
    # B..E: progressively looser identity → modified
    loose_keys = [
        lambda r: (r["flight_date"], r["registration"], r["flight_number"], r["origin"], r["destination"]) if r["flight_number"] else (id(r),),
        lambda r: (r["flight_date"], r["registration"], r["origin"], r["destination"]),
        lambda r: (r["flight_date"], r["flight_number"], r["origin"], r["destination"]) if r["flight_number"] else (id(r),),
        lambda r: (r["registration"], r["flight_number"], r["origin"], r["destination"], r["dep_utc"], r["arr_utc"]) if r["flight_number"] else (id(r),),
    ]
    for kf in loose_keys:
        for o, c in take_matches(kf, True):
            ch = _diff(o, c)
            if ch:
                modified.append({"old": {k: v for k, v in o.items()}, "new": {k: v for k, v in c.items() if k != "_id"}, "changes": ch})
            else:
                unchanged += 1

    strip = lambda r: {k: v for k, v in r.items() if k != "_id"}
    added = sorted([strip(r) for r in cur_left], key=lambda r: (r["flight_date"] or "", r["registration"], r["dep_utc"] or ""))
    missing = sorted([strip(r) for r in old_left], key=lambda r: (r["flight_date"] or "", r["registration"], r["dep_utc"] or ""))
    modified.sort(key=lambda m: (m["new"]["flight_date"] or "", m["new"]["registration"], m["new"]["dep_utc"] or ""))
    for m in modified:
        m["old"] = strip(m["old"])

    return {
        "ok": True,
        "file": file.filename,
        "range": {"start": start_date, "end": end_date},
        "summary": {"old_total": len(old_rows), "current_total": len(cur_rows), "unchanged": unchanged,
                    "added": len(added), "missing": len(missing), "modified": len(modified)},
        "added": added, "missing": missing, "modified": modified,
    }
