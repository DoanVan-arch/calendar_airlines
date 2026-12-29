"""Telex / SSIM-style schedule lines: parse, compare with the schedule, and keep in the "kho mã bay".

Line format (one movement per line):
    K VU9281 22JAN20FEB 0204560 230321 0030DLIDLI J      ← departure ("K" + space)
    KVU202   19DEC27MAR 1030560 230321 DADDAD0250 J      ← arrival   ("K" attached)
      VU9281        flight number
      22JAN20FEB    period (start 22JAN, end 20FEB). Years come from the compare range (Từ ngày / Đến ngày):
                    same year → that year; two different years → month > 6 belongs to the FIRST year, month <= 6 to the SECOND.
      0204560       days of operation, position = weekday (1=Mon … 7=Sun), "0" = no flight
      230321        issue date (ignored)
      1025MFMMFM    "K " + time first  = departure (cất) at 10:25; the station code (MFM) is the DESTINATION (điểm đến, hạ cánh)
      DLIDLI1150    "K" attached, station first = arrival (hạ) at 11:50; the station code (DLI) is the ORIGIN (điểm cất cánh)
                    (two identical codes = that station only; two different codes = a sector, 1st = cất / origin, 2nd = hạ / destination)
      J             service type
Every movement is compared, date by date, with the ACTIVE sectors of the current database
(flight number, date, station, SAME HOUR window)  →  khớp (shows the web UTC time) / lệch (shows what differs) / chưa có.
"""

import json
import re
from datetime import datetime, timedelta, date as _date
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import Aircraft, FlightSector, TelexBatch, TelexLine, AuditLog
from .auth import get_session, require_mod_or_admin, require_sector_editor

router = APIRouter()

MONTHS = {m: i for i, m in enumerate(
    ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"], start=1)}

_LINE_RE = re.compile(
    r"^\s*K\s*(?P<fn>[A-Z0-9]{2}\d{1,4}[A-Z]?)\s+"
    r"(?P<d1>\d{2}[A-Z]{3})(?P<d2>\d{2}[A-Z]{3})\s+"
    r"(?P<dow>[0-7]{7})\s+"
    r"(?P<issued>\d{6})\s+"
    r"(?P<mid>\d{4}[A-Z]{3}[A-Z]{3}|[A-Z]{3}[A-Z]{3}\d{4})\s*"
    r"(?P<svc>[A-Z])?\s*$"
)


def _fn_key(fn) -> str:
    return re.sub(r"[^A-Z0-9]", "", str(fn or "").upper())


def _mk_date(day: int, mon: str, year: int) -> _date:
    if mon not in MONTHS:
        raise ValueError(f"Tháng không hợp lệ: {mon}")
    return _date(year, MONTHS[mon], day)


def _line_year(month_abbr: str, y1: int, y2: int) -> int:
    """Season rule: with two different years, months 7-12 are in the first year and months 1-6 in the second."""
    if y1 == y2:
        return y1
    return y1 if MONTHS[month_abbr] > 6 else y2


def years_of(start: Optional[str], end: Optional[str], fallback: int):
    """(first_year, second_year) from the compare range; falls back to one year."""
    try:
        y1 = int(start[:4]) if start else None
        y2 = int(end[:4]) if end else None
    except Exception:
        y1 = y2 = None
    if y1 and not y2: y2 = y1
    if y2 and not y1: y1 = y2
    if not y1:
        y1 = y2 = fallback
    if y2 < y1:
        y1, y2 = y2, y1
    return y1, y2


def parse_lines(text: str, y1: int, y2: Optional[int] = None):
    """Returns (lines, errors). Each line: dict(parsed fields)."""
    y2 = y1 if y2 is None else y2
    lines, errors = [], []
    for n, raw in enumerate((text or "").replace("\r", "").split("\n"), start=1):
        if not raw.strip():
            continue
        up = raw.strip().upper()
        m = _LINE_RE.match(up)
        if not m:
            errors.append({"line": n, "raw": raw.strip(), "error": "Không đúng định dạng mã điện"})
            continue
        try:
            d1, d2 = m.group("d1"), m.group("d2")
            start = _mk_date(int(d1[:2]), d1[2:], _line_year(d1[2:], y1, y2))
            end = _mk_date(int(d2[:2]), d2[2:], _line_year(d2[2:], y1, y2))
            if end < start:
                if y1 == y2:
                    end = _mk_date(int(d2[:2]), d2[2:], y2 + 1)       # single year given: period crosses the new year
                else:
                    raise ValueError(f"Khoảng ngày {d1}-{d2} không hợp lệ với năm {y1}/{y2}")
            mid = m.group("mid")
            if mid[0].isdigit():
                kind, time, stations = "D", mid[:4], mid[4:]
            else:
                kind, time, stations = "A", mid[6:], mid[:6]
            hh, mm = int(time[:2]), int(time[2:])
            if hh > 23 or mm > 59:
                raise ValueError(f"Giờ không hợp lệ: {time}")
            dow = m.group("dow")
            lines.append({
                "line_no": n, "raw": raw.strip(), "flight_number": m.group("fn"),
                "kind": kind, "time_utc": f"{time[:2]}:{time[2:]}",
                "orig_code": stations[:3], "dest_code": stations[3:],
                "paired": stations[:3] != stations[3:],       # two different codes = full sector (1st cất, 2nd hạ)
                # station this movement happens at: departure → 1st code, arrival → 2nd code
                "station": stations[:3] if kind == "D" else stations[3:],
                "start_date": start.isoformat(), "end_date": end.isoformat(),
                "dow": dow, "days": {i + 1 for i, ch in enumerate(dow) if ch != "0"},
                "svc": m.group("svc") or "J", "issued": m.group("issued"),
                "mid": mid, "hour": time[:2],
                "normalized": f"K{' ' if kind == 'D' else ''}{m.group('fn')} {d1}{d2} {dow} {m.group('issued')} {mid} {m.group('svc') or 'J'}",
            })
        except Exception as e:
            errors.append({"line": n, "raw": raw.strip(), "error": str(e)})
    return lines, errors


def _mins(hhmm: str) -> int:
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


def _daterange(a: str, b: str):
    d = datetime.strptime(a, "%Y-%m-%d").date()
    e = datetime.strptime(b, "%Y-%m-%d").date()
    while d <= e:
        yield d
        d += timedelta(days=1)


def clip_lines(lines: List[dict], rs: Optional[str], re_: Optional[str]):
    """Keep only lines whose period intersects [rs, re_]. Returns (kept, skipped_count)."""
    if not rs and not re_:
        return lines, 0
    kept = [l for l in lines if (not re_ or l["start_date"] <= re_) and (not rs or l["end_date"] >= rs)]
    return kept, len(lines) - len(kept)


def compare_lines(db: Session, lines: List[dict], rs: Optional[str] = None, re_: Optional[str] = None):
    """Adds to every line: result, counts, cells {date: {s, t}}, notes, web sector/reg.
    Only dates inside [rs, re_] (when given) are compared."""
    if not lines:
        return
    lo = min(max(l["start_date"], rs) if rs else l["start_date"] for l in lines)
    hi = max(min(l["end_date"], re_) if re_ else l["end_date"] for l in lines)
    d_lo = (datetime.strptime(lo, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")
    d_hi = (datetime.strptime(hi, "%Y-%m-%d") + timedelta(days=1)).strftime("%Y-%m-%d")
    reg = {a.id: a.registration for a in db.query(Aircraft).all()}

    # fn_key -> list of sectors, each with its departure date and arrival date
    idx = {}
    for s in db.query(FlightSector).filter(
            FlightSector.status == "active", FlightSector.flight_date >= d_lo, FlightSector.flight_date <= d_hi).all():
        if not s.flight_number:
            continue
        dep_d = datetime.strptime(s.flight_date[:10], "%Y-%m-%d").date()
        overnight = _mins(s.arr_utc) <= _mins(s.dep_utc)
        arr_d = dep_d + timedelta(days=1 if overnight else 0)
        idx.setdefault(_fn_key(s.flight_number), []).append(
            {"id": s.id, "o": s.origin, "d": s.destination, "dep": s.dep_utc, "arr": s.arr_utc,
             "dep_date": dep_d, "arr_date": arr_d, "reg": reg.get(s.aircraft_id, "")})

    for l in lines:
        fnk = _fn_key(l["flight_number"])
        cells, notes = {}, []
        web_reg = web_sector = ""
        nm = nl = nc = 0
        want_h = l["time_utc"][:2]
        word = "cất" if l["kind"] == "D" else "hạ"
        role = "đến" if l["kind"] == "D" else "đi"      # what the single station code means
        d_from = max(l["start_date"], rs) if rs else l["start_date"]
        d_to = min(l["end_date"], re_) if re_ else l["end_date"]
        for d in (_daterange(d_from, d_to) if d_from <= d_to else []):
            if d.isoweekday() not in l["days"]:
                continue
            ds = d.isoformat()
            if l["kind"] == "D":
                # Departure line (time first): cất at this time, the station code is the DESTINATION (điểm đến, hạ cánh)
                cands = [c for c in idx.get(fnk, []) if c["dep_date"] == d]
                st_of = lambda c: c["d"]; tm_of = lambda c: c["dep"]
            else:
                # Arrival line (station first): hạ at this time, the station code is the ORIGIN (điểm cất cánh)
                cands = [c for c in idx.get(fnk, []) if c["arr_date"] == d]
                st_of = lambda c: c["o"]; tm_of = lambda c: c["arr"]
            if not cands:
                cells[ds] = {"s": "C", "t": "chưa có"}; nc += 1
                continue
            c0 = cands[0]
            web_reg = web_reg or c0["reg"]; web_sector = web_sector or f"{c0['o']}-{c0['d']}"
            if l["paired"]:
                # full sector in the telex: 1st code = cất (origin), 2nd code = hạ (destination)
                same_st = [c for c in cands if c["o"] == l["orig_code"] and c["d"] == l["dest_code"]]
                tel_txt = f"{l['orig_code']}-{l['dest_code']}"
                web_txt = f"{c0['o']}-{c0['d']}"
            else:
                same_st = [c for c in cands if st_of(c) == l["station"]]
                tel_txt = f"{role} {l['station']}"
                web_txt = f"{role} {st_of(c0)}"
            if not same_st:
                txt = f"lệch: web {web_txt} {word} {tm_of(c0)} (mã điện {tel_txt} {l['time_utc']})"
                cells[ds] = {"s": "L", "t": txt, "sid": c0["id"]}; nl += 1; notes.append(f"{ds}: {txt}")
                continue
            # same hour window is enough (no need for the exact minute)
            in_slot = [c for c in same_st if tm_of(c)[:2] == want_h]
            if in_slot:
                c = min(in_slot, key=lambda c: abs(_mins(tm_of(c)) - _mins(l["time_utc"])))
                web_reg = c["reg"] or web_reg; web_sector = f"{c['o']}-{c['d']}"
                cells[ds] = {"s": "K", "t": tm_of(c), "sid": c["id"]}; nm += 1       # web UTC time
            else:
                c = min(same_st, key=lambda c: abs(_mins(tm_of(c)) - _mins(l["time_utc"])))
                diff = _mins(tm_of(c)) - _mins(l["time_utc"])
                txt = f"lệch: web {word} {tm_of(c)} khác khung giờ {want_h}h (mã điện {l['time_utc']}, {diff:+d} phút)"
                cells[ds] = {"s": "L", "t": txt, "sid": c["id"]}; nl += 1; notes.append(f"{ds}: {txt}")
        total = nm + nl + nc
        l["cells"] = cells
        l["n_match"], l["n_mismatch"], l["n_missing"] = nm, nl, nc
        l["notes"] = notes[:30]
        l["web_reg"], l["web_sector"] = web_reg, web_sector
        l["sector_telex"] = (f"{l['orig_code']}-{l['dest_code']}" if l["paired"]
                             else (f"?-{l['station']}" if l["kind"] == "D" else f"{l['station']}-?"))
        if total == 0:
            l["result"] = "khong_co"
        elif nm == total:
            l["result"] = "khop"
        elif nc == total:
            l["result"] = "khong_co"
        else:
            l["result"] = "lech"


def _payload(lines, errors, skipped=0, rs=None, re_=None):
    summary = {"lines": len(lines), "khop": 0, "lech": 0, "khong_co": 0, "errors": len(errors), "skipped": skipped}
    out = []
    for l in lines:
        summary[l["result"]] += 1
        out.append({k: v for k, v in l.items() if k != "days"})
    dates = sorted({d for l in lines for d in l["cells"]})
    return {"summary": summary, "lines": out, "errors": errors,
            "date_from": dates[0] if dates else None, "date_to": dates[-1] if dates else None,
            "range": {"start": rs, "end": re_}}


@router.post("/compare")
def telex_compare(request: Request, payload: dict, db: Session = Depends(get_db)):
    """Body: {text, start_date, end_date, save?: bool, name?: str}. The years of the telex dates come from
    start_date / end_date. Parses + compares; optionally stores the batch in the kho."""
    text = payload.get("text") or ""
    rs = (payload.get("start_date") or None); re_ = (payload.get("end_date") or None)
    if not rs or not re_:
        raise HTTPException(400, "Chọn khoảng ngày (Từ ngày / Đến ngày): năm của mã điện lấy theo hai ô này")
    if re_ < rs:
        raise HTTPException(400, "Khoảng ngày so sánh không hợp lệ")
    y1, y2 = years_of(rs, re_, datetime.utcnow().year)
    year = y1
    lines, errors = parse_lines(text, y1, y2)
    if not lines:
        raise HTTPException(400, "Không đọc được dòng mã điện nào" + (f" (dòng {errors[0]['line']}: {errors[0]['error']})" if errors else ""))
    lines, skipped = clip_lines(lines, rs, re_)
    if not lines:
        raise HTTPException(400, "Không có dòng mã điện nào nằm trong khoảng ngày đã chọn")
    compare_lines(db, lines, rs, re_)
    res = _payload(lines, errors, skipped, rs, re_)

    if payload.get("save"):
        require_mod_or_admin(request)
        sess = get_session(request)
        s = res["summary"]
        b = TelexBatch(name=(payload.get("name") or "").strip() or f"Mã điện {datetime.utcnow():%d/%m/%Y %H:%M}",
                       username=sess["username"] if sess else "system", year=year, raw_text=text,
                       range_start=rs, range_end=re_, n_lines=s["lines"], n_match=s["khop"], n_mismatch=s["lech"], n_missing=s["khong_co"])
        db.add(b); db.commit(); db.refresh(b)
        _store_lines(db, b.id, lines)
        res["batch_id"] = b.id
    return res


def _store_lines(db: Session, batch_id: int, lines: List[dict]):
    db.query(TelexLine).filter(TelexLine.batch_id == batch_id).delete()
    for l in lines:
        db.add(TelexLine(batch_id=batch_id, line_no=l["line_no"], raw=l["raw"][:200], flight_number=l["flight_number"],
                         kind=l["kind"], station=l["station"], time_utc=l["time_utc"], start_date=l["start_date"],
                         end_date=l["end_date"], dow=l["dow"], svc=l["svc"], result=l["result"],
                         n_match=l["n_match"], n_mismatch=l["n_mismatch"], n_missing=l["n_missing"],
                         notes=" | ".join(l.get("notes", [])), web_reg=l.get("web_reg"), web_sector=l.get("web_sector"),
                         orig_code=l.get("orig_code"), dest_code=l.get("dest_code"), paired=bool(l.get("paired")),
                         cells=json.dumps(l.get("cells", {}), ensure_ascii=False)))
    db.commit()


@router.get("/batches")
def list_batches(db: Session = Depends(get_db)):
    rows = db.query(TelexBatch).order_by(TelexBatch.created_at.desc()).all()
    return [{"id": b.id, "name": b.name, "created_at": b.created_at.isoformat() + "Z" if b.created_at else None,
             "username": b.username, "year": b.year, "range_start": b.range_start, "range_end": b.range_end, "n_lines": b.n_lines,
             "n_match": b.n_match, "n_mismatch": b.n_mismatch, "n_missing": b.n_missing} for b in rows]


@router.get("/batches/{batch_id}")
def get_batch(batch_id: int, db: Session = Depends(get_db)):
    """The batch as STORED in the kho: every code with its classification
    (khớp / lệch / chưa có) and the compact difference notes — no recomputation."""
    b = db.query(TelexBatch).filter(TelexBatch.id == batch_id).first()
    if not b:
        raise HTTPException(404, "Không tìm thấy lô mã điện")
    lines = db.query(TelexLine).filter(TelexLine.batch_id == batch_id).order_by(TelexLine.line_no).all()
    parsed = {p["line_no"]: p for p in parse_lines(b.raw_text, *years_of(b.range_start, b.range_end, b.year))[0]}     # decode fields (hour, issued, mid, normalized)
    return {
        "batch": {"id": b.id, "name": b.name, "created_at": b.created_at.isoformat() + "Z" if b.created_at else None,
                  "username": b.username, "year": b.year, "range_start": b.range_start, "range_end": b.range_end,
                  "n_lines": b.n_lines, "n_match": b.n_match, "n_mismatch": b.n_mismatch, "n_missing": b.n_missing},
        "lines": [{
            "id": l.id, "line_no": l.line_no, "raw": l.raw, "flight_number": l.flight_number, "kind": l.kind,
            "station": l.station, "time_utc": l.time_utc, "start_date": l.start_date, "end_date": l.end_date,
            "dow": l.dow, "svc": l.svc, "result": l.result, "n_match": l.n_match, "n_mismatch": l.n_mismatch,
            "n_missing": l.n_missing, "notes": l.notes or "", "web_reg": l.web_reg or "", "web_sector": l.web_sector or "",
            "orig_code": l.orig_code, "dest_code": l.dest_code, "paired": bool(l.paired),
            "cells": json.loads(l.cells) if l.cells else {},
            "hour": (parsed.get(l.line_no) or {}).get("hour") or (l.time_utc or "")[:2],
            "issued": (parsed.get(l.line_no) or {}).get("issued", ""), "mid": (parsed.get(l.line_no) or {}).get("mid", ""),
            "normalized": (parsed.get(l.line_no) or {}).get("normalized", l.raw),
        } for l in lines],
    }


def _recompute(db: Session, b: TelexBatch):
    """Re-run the comparison of a stored batch against the CURRENT schedule, refresh stored lines/counts."""
    lines, errors = parse_lines(b.raw_text, *years_of(b.range_start, b.range_end, b.year))
    lines, skipped = clip_lines(lines, b.range_start, b.range_end)
    compare_lines(db, lines, b.range_start, b.range_end)
    res = _payload(lines, errors, skipped, b.range_start, b.range_end)
    s = res["summary"]
    b.n_lines, b.n_match, b.n_mismatch, b.n_missing = s["lines"], s["khop"], s["lech"], s["khong_co"]
    db.commit()
    _store_lines(db, b.id, lines)
    res["batch_id"] = b.id; res["name"] = b.name; res["year"] = b.year
    return res, lines


@router.post("/batches/{batch_id}/recompare")
def recompare_batch(request: Request, batch_id: int, db: Session = Depends(get_db)):
    """Re-run the comparison of a stored batch against the CURRENT schedule and refresh the stored classification."""
    b = db.query(TelexBatch).filter(TelexBatch.id == batch_id).first()
    if not b:
        raise HTTPException(404, "Không tìm thấy lô mã điện")
    res, _ = _recompute(db, b)
    return res


def _tm(hhmm: str) -> int:
    return _mins(hhmm)


@router.post("/batches/{batch_id}/apply")
def apply_batch(request: Request, batch_id: int, payload: dict, db: Session = Depends(get_db)):
    """Make the WEB schedule follow the telex for the mismatching (lệch) days.
    Body: {line_ids?: [stored line ids]}  (omitted/empty = every line that has mismatching days).
      - departure line: dep time := telex time (arrival keeps the block time); the station code → destination
      - arrival line:   arr time := telex time (departure keeps the block time); the station code → origin
      - full sector (2 different codes): origin := 1st code, destination := 2nd code
    Days with no flight on the web ("chưa có") are not touched. A change that would overlap another
    flight of the same aircraft is skipped and reported."""
    require_sector_editor(request)
    from .sectors import _check_overlap, _audit, block_time_minutes
    b = db.query(TelexBatch).filter(TelexBatch.id == batch_id).first()
    if not b:
        raise HTTPException(404, "Không tìm thấy lô mã điện")
    want = set(payload.get("line_ids") or [])
    stored = {r.line_no: r.id for r in db.query(TelexLine).filter(TelexLine.batch_id == batch_id).all()}

    # fresh comparison, so we always apply against the current schedule
    lines, _ = parse_lines(b.raw_text, *years_of(b.range_start, b.range_end, b.year))
    lines, _ = clip_lines(lines, b.range_start, b.range_end)
    compare_lines(db, lines, b.range_start, b.range_end)

    changes = {}        # sector id -> wanted values
    for l in lines:
        if want and stored.get(l["line_no"]) not in want:
            continue
        for ds, cell in l["cells"].items():
            if cell["s"] != "L" or not cell.get("sid"):
                continue
            ch = changes.setdefault(cell["sid"], {"flight": l["flight_number"], "date": ds})
            if l["kind"] == "D":
                ch["dep"] = l["time_utc"]
            else:
                ch["arr"] = l["time_utc"]; ch["arr_date"] = ds
            if l["paired"]:
                ch["origin"], ch["destination"] = l["orig_code"], l["dest_code"]
            elif l["kind"] == "D":
                ch["destination"] = l["station"]       # departure line: code = destination
            else:
                ch["origin"] = l["station"]            # arrival line: code = origin

    updated, failed = [], []
    for sid, ch in changes.items():
        s = db.query(FlightSector).filter(FlightSector.id == sid).first()
        if not s:
            continue
        try:
            d0 = datetime.strptime(s.flight_date[:10], "%Y-%m-%d").date()
            dur = block_time_minutes(s.dep_utc, s.arr_utc)
            dep_rel = _tm(s.dep_utc); arr_rel = dep_rel + dur
            if "dep" in ch:
                dep_rel = _tm(ch["dep"]); arr_rel = dep_rel + dur
            if "arr" in ch:
                delta = (datetime.strptime(ch["arr_date"], "%Y-%m-%d").date() - d0).days
                arr_new = delta * 1440 + _tm(ch["arr"])
                if "dep" in ch:
                    if arr_new < dep_rel:
                        arr_new += 1440
                    arr_rel = arr_new
                else:
                    arr_rel = arr_new; dep_rel = arr_rel - dur
            new_date = d0 + timedelta(days=dep_rel // 1440)
            dep_m = dep_rel % 1440
            arr_m = (dep_m + (arr_rel - dep_rel)) % 1440
            n_dep, n_arr = f"{dep_m // 60:02d}:{dep_m % 60:02d}", f"{arr_m // 60:02d}:{arr_m % 60:02d}"
            n_o = ch.get("origin", s.origin); n_d = ch.get("destination", s.destination)
            n_date = new_date.isoformat()
            _check_overlap(db, s.aircraft_id, n_date, n_dep, n_arr, exclude_id=s.id)
            diff = []
            for label, old, new in (("Ngày", s.flight_date, n_date), ("Điểm đi", s.origin, n_o), ("Điểm đến", s.destination, n_d),
                                    ("Giờ đi", s.dep_utc, n_dep), ("Giờ đến", s.arr_utc, n_arr)):
                if old != new:
                    diff.append(f"{label}: {old} → {new}")
            if not diff:
                continue
            s.flight_date, s.origin, s.destination, s.dep_utc, s.arr_utc = n_date, n_o, n_d, n_dep, n_arr
            db.commit()
            _audit(db, request, "UPDATE", s, f"Áp dụng theo mã điện (lô '{b.name}'): " + "; ".join(diff))
            updated.append({"sector_id": s.id, "flight": ch["flight"], "date": ch["date"], "changes": diff})
        except HTTPException as e:
            db.rollback()
            failed.append({"flight": ch["flight"], "date": ch["date"], "reason": str(e.detail)})
        except Exception as e:
            db.rollback()
            failed.append({"flight": ch["flight"], "date": ch["date"], "reason": str(e)})

    res, _ = _recompute(db, b)      # classification after the changes
    return {"ok": True, "updated": updated, "failed": failed, "summary": res["summary"]}


@router.delete("/batches/{batch_id}", status_code=204)
def delete_batch(request: Request, batch_id: int, db: Session = Depends(get_db)):
    require_mod_or_admin(request)
    db.query(TelexLine).filter(TelexLine.batch_id == batch_id).delete()
    db.query(TelexBatch).filter(TelexBatch.id == batch_id).delete()
    db.commit()
