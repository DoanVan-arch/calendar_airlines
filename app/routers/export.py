from fastapi import APIRouter, Depends, HTTPException, Body, UploadFile, File, Request, Form
from fastapi.responses import JSONResponse
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session
from typing import List
from datetime import datetime, timedelta
from collections import defaultdict
import json

from ..database import get_db
from ..models import (FlightSector, Aircraft, Airport, BlockTimeRule, TATRule,
                      Registration, Season, MaintenanceBlock, CalendarNote,
                      RouteColor, AppSetting, User, ServiceCode)
from ..schemas import TimetableExportParams, ReportParams, ImportPayload
from .auth import require_editor, require_sector_editor, require_can_save, require_admin, get_session

router = APIRouter()
import io

import openpyxl






# ── helpers ────────────────────────────────────────────────────────────────────
def time_to_minutes(hhmm: str) -> int:
    h, m = map(int, hhmm.split(":"))
    return h * 60 + m


def minutes_to_hhmm(m: int) -> str:
    m = m % 1440
    return f"{m // 60:02d}:{m % 60:02d}"


def block_minutes(dep: str, arr: str) -> int:
    d, a = time_to_minutes(dep), time_to_minutes(arr)
    if a < d:
        a += 1440
    return a - d


def apply_tz(hhmm: str, offset: float) -> str:
    mins = time_to_minutes(hhmm) + int(offset * 60)
    return minutes_to_hhmm(mins)


def lct_flight_date(sector_flight_date: str, dep_utc: str, tz_offset: float) -> str:
    """Compute the local-time (LCT) date of departure.
    If dep_utc + tz_offset rolls past midnight, the LCT date is the next day."""
    dep_min = time_to_minutes(dep_utc) + int(tz_offset * 60)
    dt = datetime.strptime(sector_flight_date, "%Y-%m-%d")
    if dep_min >= 1440:
        dt += timedelta(days=1)
    elif dep_min < 0:
        dt -= timedelta(days=1)
    return dt.strftime("%Y-%m-%d")


def fmt_display(sector: FlightSector, timezone: str, airports: dict) -> dict:
    dep_ap = airports.get(sector.origin, None)
    arr_ap = airports.get(sector.destination, None)
    orig_tz = dep_ap.timezone_offset if dep_ap else 7.0
    dest_tz = arr_ap.timezone_offset if arr_ap else 7.0

    if timezone == "UTC":
        dep_disp = sector.dep_utc
        arr_disp = sector.arr_utc
    else:
        dep_disp = apply_tz(sector.dep_utc, orig_tz)
        arr_disp = apply_tz(sector.arr_utc, dest_tz)

    # Always also compute the LCT times, regardless of the selected display
    # timezone — used to show an extra "Local time" column in the timetable
    # export when the main display mode is UTC (and vice-versa, the raw UTC
    # fields below are shown as the extra "UTC" column when display mode is LCT).
    dep_lct = apply_tz(sector.dep_utc, orig_tz)
    arr_lct = apply_tz(sector.arr_utc, dest_tz)

    # Day of week: Mon=1 .. Sun=7
    dt = datetime.strptime(sector.flight_date, "%Y-%m-%d")
    dow = dt.isoweekday()  # Monday=1, Sunday=7

    return {
        "id": sector.id,
        "aircraft_id": sector.aircraft_id,
        "flight_date": sector.flight_date,
        "origin": sector.origin,
        "destination": sector.destination,
        "route": f"{sector.origin}-{sector.destination}",
        "dep_utc": sector.dep_utc,
        "arr_utc": sector.arr_utc,
        "dep_display": dep_disp,
        "arr_display": arr_disp,
        "dep_lct": dep_lct,
        "arr_lct": arr_lct,
        "timezone": timezone,
        "dep_tz_label": f"+{int(orig_tz)}" if orig_tz >= 0 else str(int(orig_tz)),
        "arr_tz_label": f"+{int(dest_tz)}" if dest_tz >= 0 else str(int(dest_tz)),
        "block_time_minutes": block_minutes(sector.dep_utc, sector.arr_utc),
        "flight_number": sector.flight_number,
        "status": sector.status,
        "day_of_week": str(dow),
        "service_code": sector.service_code or "J",
    }


def compress_dates(date_strings: List[str]) -> str:
    """Convert a list of YYYY-MM-DD strings to a compact date-range string.
    Duplicate dates (e.g. same date appearing from multiple merged rows) are
    de-duplicated first, otherwise the same date could appear more than once
    in the output."""
    if not date_strings:
        return ""
    dates = sorted(set(date_strings))
    ranges = []
    start = dates[0]
    prev = dates[0]
    for d in dates[1:]:
        prev_dt = datetime.strptime(prev, "%Y-%m-%d")
        cur_dt = datetime.strptime(d, "%Y-%m-%d")
        if (cur_dt - prev_dt).days == 1:
            prev = d
        else:
            ranges.append((start, prev))
            start = d
            prev = d
    ranges.append((start, prev))

    parts = []
    for s, e in ranges:
        s_fmt = datetime.strptime(s, "%Y-%m-%d").strftime("%d%b%y").upper()
        e_fmt = datetime.strptime(e, "%Y-%m-%d").strftime("%d%b%y").upper()
        if s == e:
            parts.append(s_fmt)
        else:
            parts.append(f"{s_fmt}-{e_fmt}")
    return ", ".join(parts)


def format_dates_list(date_strings: List[str]) -> str:
    """Format a list of YYYY-MM-DD strings as individual dates (no range
    compression, no "-" separators), e.g. "15JAN26, 16JAN26, 17JAN26".
    De-duplicates first. Used for "daily" mode timetable exports so each
    flight date is shown explicitly rather than collapsed into a date-range
    string."""
    if not date_strings:
        return ""
    dates = sorted(set(date_strings))
    return ", ".join(datetime.strptime(d, "%Y-%m-%d").strftime("%d%b%y").upper() for d in dates)


# ── Timetable export ───────────────────────────────────────────────────────────
@router.post("/timetable")
def export_timetable(params: TimetableExportParams, db: Session = Depends(get_db)):
    # When LCT mode, expand query window by 1 day before (a UTC sector from the
    # previous day may have an LCT departure that falls into the requested range).
    q_start = params.period_start
    q_end = params.period_end
    if params.timezone == "LCT":
        q_start = (datetime.strptime(params.period_start, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")

    # Exclude TẠM aircraft (registration_id IS NULL) from timetable
    tam_ids = {ac.id for ac in db.query(Aircraft).filter(Aircraft.registration_id.is_(None)).all()}

    sectors = (
        db.query(FlightSector)
        .filter(
            FlightSector.flight_date >= q_start,
            FlightSector.flight_date <= q_end,
            FlightSector.status == "active",
        )
        .order_by(FlightSector.flight_date, FlightSector.aircraft_id, FlightSector.dep_utc)
        .all()
    )
    sectors = [s for s in sectors if s.aircraft_id not in tam_ids]
    if params.service_codes:
        wanted = set(params.service_codes)
        sectors = [s for s in sectors if (s.service_code or "J") in wanted]

    airports = {ap.code: ap for ap in db.query(Airport).all()}
    aircraft_map = {ac.id: ac for ac in db.query(Aircraft).all()}

    # Build registration map for seats lookup
    reg_map = {reg.id: reg for reg in db.query(Registration).all()}

    # Distance (km) lookup from block-time rules, keyed by "ORIGIN-DEST"
    distance_map = {
        f"{r.origin}-{r.destination}": r.distance_km
        for r in db.query(BlockTimeRule).all()
    }

    # When LCT, post-filter so only sectors whose LCT departure date is in range
    if params.timezone == "LCT":
        filtered = []
        for s in sectors:
            dep_ap = airports.get(s.origin, None)
            tz_off = dep_ap.timezone_offset if dep_ap else 7.0
            lct_date = lct_flight_date(s.flight_date, s.dep_utc, tz_off)
            if params.period_start <= lct_date <= params.period_end:
                filtered.append(s)
        sectors = filtered

    rows = [fmt_display(s, params.timezone, airports) for s in sectors]
    # Override flight_date and day_of_week with LCT date when in LCT mode
    if params.timezone == "LCT":
        for i, s in enumerate(sectors):
            dep_ap = airports.get(s.origin, None)
            tz_off = dep_ap.timezone_offset if dep_ap else 7.0
            ld = lct_flight_date(s.flight_date, s.dep_utc, tz_off)
            rows[i]["flight_date"] = ld
            dt = datetime.strptime(ld, "%Y-%m-%d")
            rows[i]["day_of_week"] = str(dt.isoweekday())

    for r in rows:
        ac = aircraft_map.get(r["aircraft_id"])
        r["aircraft_reg"] = ac.registration if ac else "?"
        r["aircraft_type"] = ac.ac_type if ac else ""
        r["line_order"] = ac.line_order if ac else 0
        # Seats from linked registration
        reg = reg_map.get(ac.registration_id) if ac and ac.registration_id else None
        r["seats"] = reg.seats if reg else 0
        # Distance (km), looked up from Block Time rules by route
        r["distance_km"] = distance_map.get(r["route"])

    if params.mode == "daily":
        # "Daily" mode: one row per actual flight date (no merging across
        # dates) — each sector already corresponds to exactly one date in
        # `rows`, so just format that single date and sort.
        daily_rows = []
        for r in rows:
            r = dict(r)  # clone so we don't mutate the shared row-building dict
            r["date_range"] = format_dates_list([r["flight_date"]])
            r["flight_count"] = 1
            r["total_seats"] = r["seats"]
            daily_rows.append(r)

        # Default sort: aircraft (line_order) → flight_date → displayed dep time → route
        daily_rows.sort(key=lambda r: (
            (aircraft_map[r["aircraft_id"]].line_order if r["aircraft_id"] in aircraft_map else 0),
            r["aircraft_reg"],
            r.get("flight_date", ""),
            r["dep_display"],
            r["route"],
        ))
        return {"mode": "daily", "timezone": params.timezone, "rows": daily_rows}

    # GROUP mode – group by (origin, destination, dep_display [UTC hour:min key])
    grouped: dict = defaultdict(lambda: {"dates": [], "aircraft": set(), "dows": set(), "fns": set(), "total_seats": 0, "min_line_order": 9999})
    for r in rows:
        key = f"{r['origin']}-{r['destination']}|{r['dep_utc']}|{r['arr_utc']}|{r.get('service_code') or 'J'}"
        grouped[key]["dates"].append(r["flight_date"])
        grouped[key]["aircraft"].add(r["aircraft_reg"])
        if r.get("flight_number"):
            grouped[key]["fns"].add(r["flight_number"])
        grouped[key]["dows"].add(int(r["day_of_week"]))
        grouped[key]["total_seats"] += r["seats"]
        grouped[key]["min_line_order"] = min(grouped[key]["min_line_order"], r.get("line_order", 0))
        grouped[key].update({
            "origin": r["origin"],
            "destination": r["destination"],
            "route": r["route"],
            "dep_utc": r["dep_utc"],
            "arr_utc": r["arr_utc"],
            "dep_display": r["dep_display"],
            "arr_display": r["arr_display"],
            "dep_lct": r.get("dep_lct"),
            "arr_lct": r.get("arr_lct"),
            "block_time_minutes": r["block_time_minutes"],
            "distance_km": r.get("distance_km"),
            "timezone": params.timezone,
            "service_code": r.get("service_code") or "J",
        })

    group_rows = []
    for key, grp in grouped.items():
        # Compute DAY string: sorted unique DOWs, e.g. "1234567" for daily
        dows_sorted = sorted(grp["dows"])
        day_str = "".join(str(d) for d in dows_sorted)
        group_rows.append({
            "origin": grp["origin"],
            "destination": grp["destination"],
            "route": grp["route"],
            "dep_display": grp["dep_display"],
            "arr_display": grp["arr_display"],
            "dep_utc": grp["dep_utc"],
            "arr_utc": grp["arr_utc"],
            "dep_lct": grp.get("dep_lct"),
            "arr_lct": grp.get("arr_lct"),
            "block_time_minutes": grp["block_time_minutes"],
            "distance_km": grp.get("distance_km"),
            "date_range": compress_dates(grp["dates"]),
            "flight_count": len(grp["dates"]),
            "aircraft": sorted(grp["aircraft"]),
            # Flight number(s) of the grouped flights (previously dropped in group mode)
            "flight_number": ", ".join(sorted(grp["fns"])),
            "day_of_week": day_str,
            "timezone": params.timezone,
            "total_seats": grp["total_seats"],
            "line_order": grp["min_line_order"],
            "service_code": grp.get("service_code", "J"),
        })

    group_rows.sort(key=lambda r: (r["origin"], r["destination"], r["dep_utc"]))

    return {"mode": "group", "timezone": params.timezone, "rows": group_rows}


# ── Report ─────────────────────────────────────────────────────────────────────
@router.post("/report")
def export_report(params: ReportParams, db: Session = Depends(get_db)):
    # When LCT mode, expand query window by 1 day before
    q_start = params.period_start
    q_end = params.period_end
    if params.timezone == "LCT":
        q_start = (datetime.strptime(params.period_start, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")

    # Exclude TẠM aircraft (registration_id IS NULL) from report
    tam_ids = {ac.id for ac in db.query(Aircraft).filter(Aircraft.registration_id.is_(None)).all()}

    sectors = (
        db.query(FlightSector)
        .filter(
            FlightSector.flight_date >= q_start,
            FlightSector.flight_date <= q_end,
            FlightSector.status == "active",
        )
        .all()
    )
    sectors = [s for s in sectors if s.aircraft_id not in tam_ids]

    airports = {ap.code: ap for ap in db.query(Airport).all()}
    aircraft_list = [ac for ac in db.query(Aircraft).order_by(Aircraft.line_order, Aircraft.id).all() if ac.id not in tam_ids]
    aircraft_map = {ac.id: ac for ac in aircraft_list}
    reg_map = {reg.id: reg for reg in db.query(Registration).all()}

    # When LCT, post-filter by LCT departure date
    if params.timezone == "LCT":
        filtered = []
        for s in sectors:
            dep_ap = airports.get(s.origin, None)
            tz_off = dep_ap.timezone_offset if dep_ap else 7.0
            lct_date = lct_flight_date(s.flight_date, s.dep_utc, tz_off)
            if params.period_start <= lct_date <= params.period_end:
                filtered.append(s)
        sectors = filtered

    # Compute block hours per aircraft
    per_aircraft: dict = defaultdict(lambda: {"block_minutes": 0, "sector_count": 0})
    per_route: dict = defaultdict(lambda: {"block_minutes": 0, "sector_count": 0, "dates": set(), "total_seats": 0})

    # Domestic / International breakdown
    dom_bm = 0
    dom_sectors = 0
    dom_seats = 0
    intl_bm = 0
    intl_sectors = 0
    intl_seats = 0
    dom_flight_dates: set = set()
    intl_flight_dates: set = set()
    per_aircraft_dom_bm: dict = defaultdict(int)
    per_aircraft_intl_bm: dict = defaultdict(int)

    for s in sectors:
        bt = block_minutes(s.dep_utc, s.arr_utc)
        per_aircraft[s.aircraft_id]["block_minutes"] += bt
        per_aircraft[s.aircraft_id]["sector_count"] += 1
        route_key = f"{s.origin}-{s.destination}"
        per_route[route_key]["block_minutes"] += bt
        per_route[route_key]["sector_count"] += 1
        # Seats for this sector
        ac = aircraft_map.get(s.aircraft_id)
        reg = reg_map.get(ac.registration_id) if ac and ac.registration_id else None
        sector_seats = reg.seats if reg else 0
        per_route[route_key]["total_seats"] += sector_seats
        # Use LCT date for unique-dates count when in LCT mode
        if params.timezone == "LCT":
            dep_ap = airports.get(s.origin, None)
            tz_off = dep_ap.timezone_offset if dep_ap else 7.0
            per_route[route_key]["dates"].add(lct_flight_date(s.flight_date, s.dep_utc, tz_off))
        else:
            per_route[route_key]["dates"].add(s.flight_date)

        # Classify domestic vs international
        orig_ap = airports.get(s.origin)
        dest_ap = airports.get(s.destination)
        is_dom = (orig_ap and orig_ap.is_domestic) and (dest_ap and dest_ap.is_domestic)
        # Determine flight date for day counting
        if params.timezone == "LCT":
            dep_ap_tz = airports.get(s.origin, None)
            tz_off_day = dep_ap_tz.timezone_offset if dep_ap_tz else 7.0
            f_date = lct_flight_date(s.flight_date, s.dep_utc, tz_off_day)
        else:
            f_date = s.flight_date
        if is_dom:
            dom_bm += bt
            dom_sectors += 1
            dom_seats += sector_seats
            dom_flight_dates.add(f_date)
            per_aircraft_dom_bm[s.aircraft_id] += bt
        else:
            intl_bm += bt
            intl_sectors += 1
            intl_seats += sector_seats
            intl_flight_dates.add(f_date)
            per_aircraft_intl_bm[s.aircraft_id] += bt

    # Build aircraft rows
    period_days = max(
        1,
        (datetime.strptime(params.period_end, "%Y-%m-%d") - datetime.strptime(params.period_start, "%Y-%m-%d")).days + 1,
    )

    aircraft_rows = []
    for ac in aircraft_list:
        data = per_aircraft.get(ac.id, {"block_minutes": 0, "sector_count": 0})
        bm = data["block_minutes"]
        reg = reg_map.get(ac.registration_id) if ac.registration_id else None
        ac_seats = reg.seats if reg else 0
        aircraft_rows.append({
            "line_order": ac.line_order,
            "aircraft_id": ac.id,
            "registration": ac.registration,
            "name": ac.name or "",
            "total_block_hours": round(bm / 60, 2),
            "total_block_minutes": bm,
            "sector_count": data["sector_count"],
            "avg_daily_block_hours": round(bm / 60 / period_days, 2),
            "seats": ac_seats,
            "total_seats": ac_seats * data["sector_count"],
        })

    # Averages
    total_bm = sum(r["total_block_minutes"] for r in aircraft_rows)
    avg_bh = round(total_bm / 60 / max(1, len(aircraft_rows)), 2)
    grand_total_seats = sum(r["total_seats"] for r in aircraft_rows)
    grand_total_sectors = sum(r["sector_count"] for r in aircraft_rows)

    # Route rows
    route_rows = []
    for rk, data in per_route.items():
        orig, dest = rk.split("-", 1)
        route_rows.append({
            "route": rk,
            "origin": orig,
            "destination": dest,
            "total_block_hours": round(data["block_minutes"] / 60, 2),
            "sector_count": data["sector_count"],
            "unique_dates": len(data["dates"]),
            "total_seats": data["total_seats"],
        })

    def _pair_sort_key(r):
        pair = "-".join(sorted([r["origin"], r["destination"]]))
        outbound = 0 if r["origin"] < r["destination"] else 1
        return (pair, outbound)
    route_rows.sort(key=_pair_sort_key)

    # Domestic / International breakdown for summary
    num_ac = max(1, len(aircraft_rows))
    dom_intl_breakdown = {
        "domestic": {
            "total_block_hours": round(dom_bm / 60, 2),
            "total_sectors": dom_sectors,
            "total_seats": dom_seats,
            "avg_per_aircraft_block_hours": round(dom_bm / 60 / num_ac, 2),
            "flight_days": len(dom_flight_dates),
        },
        "international": {
            "total_block_hours": round(intl_bm / 60, 2),
            "total_sectors": intl_sectors,
            "total_seats": intl_seats,
            "avg_per_aircraft_block_hours": round(intl_bm / 60 / num_ac, 2),
            "flight_days": len(intl_flight_dates),
        },
    }

    if params.sort_by == "route":
        return {
            "period_start": params.period_start,
            "period_end": params.period_end,
            "timezone": params.timezone,
            "period_days": period_days,
            "sort_by": "route",
            "route_rows": route_rows,
            "summary": {
                "total_block_hours": round(total_bm / 60, 2),
                "avg_per_aircraft_block_hours": avg_bh,
                "total_seats": grand_total_seats,
                "total_sectors": grand_total_sectors,
                "breakdown": dom_intl_breakdown,
            },
        }

    return {
        "period_start": params.period_start,
        "period_end": params.period_end,
        "timezone": params.timezone,
        "period_days": period_days,
        "sort_by": "aircraft",
        "aircraft_rows": aircraft_rows,
        "summary": {
            "total_block_hours": round(total_bm / 60, 2),
            "avg_per_aircraft_block_hours": avg_bh,
            "total_seats": grand_total_seats,
            "total_sectors": grand_total_sectors,
            "breakdown": dom_intl_breakdown,
        },
    }


# ── Full schedule export (JSON for file download/import) ────────────────────
@router.get("/schedule")
def export_schedule(request: Request, db: Session = Depends(get_db)):
    require_can_save(request)
    sess = get_session(request)
    # Password hashes are only ever exported for admins (viewers can now save too).
    include_users = bool(sess and sess.get("role") in ("admin", "semi_admin"))
    airports = [{"code": a.code, "name": a.name, "timezone_offset": a.timezone_offset,
                 "is_domestic": a.is_domestic, "curfew_open": a.curfew_open, "curfew_close": a.curfew_close}
                for a in db.query(Airport).all()]
    aircraft = [{"id": a.id, "registration": a.registration, "name": a.name,
                 "ac_type": a.ac_type, "line_order": a.line_order,
                 "color": a.color, "registration_id": a.registration_id}
                for a in db.query(Aircraft).order_by(Aircraft.line_order).all()]
    sectors = [
        {
            "id": s.id, "aircraft_id": s.aircraft_id, "flight_date": s.flight_date,
            "origin": s.origin, "destination": s.destination,
            "dep_utc": s.dep_utc, "arr_utc": s.arr_utc,
            "flight_number": s.flight_number, "status": s.status,
            "sequence": s.sequence, "color": s.color,
        }
        for s in db.query(FlightSector).all()
    ]
    bt_rules = [{"origin": r.origin, "destination": r.destination,
                 "block_time_minutes": r.block_time_minutes, "ats": r.ats}
                for r in db.query(BlockTimeRule).all()]
    tat_rules = [{"station": r.station, "min_tat_minutes": r.min_tat_minutes,
                  "is_domestic": r.is_domestic}
                 for r in db.query(TATRule).all()]
    registrations = [{"id": r.id, "registration": r.registration,
                      "aircraft_model": r.aircraft_model, "seats": r.seats,
                      "dw_type": r.dw_type, "mtow": r.mtow, "default_svc": r.default_svc}
                     for r in db.query(Registration).all()]
    seasons = [{"name": s.name, "season_type": s.season_type, "year": s.year,
                "start_date": s.start_date, "end_date": s.end_date}
               for s in db.query(Season).all()]
    maintenance = [{"aircraft_id": m.aircraft_id, "label": m.label,
                    "start_date": m.start_date, "end_date": m.end_date,
                    "start_time": m.start_time, "end_time": m.end_time,
                    "color": m.color}
                   for m in db.query(MaintenanceBlock).all()]
    calendar_notes = [{"note_date": n.note_date, "note_end_date": n.note_end_date,
                       "start_time": n.start_time, "end_time": n.end_time,
                       "content": n.content, "color": n.color}
                      for n in db.query(CalendarNote).all()]
    route_colors = [{"origin": rc.origin, "destination": rc.destination, "color": rc.color}
                    for rc in db.query(RouteColor).all()]
    app_settings = [{"key": s.key, "value": s.value}
                    for s in db.query(AppSetting).all()]
    users = [{"id": u.id, "username": u.username, "password_hash": u.password_hash,
              "role": u.role, "display_name": u.display_name}
             for u in db.query(User).all()] if include_users else []

    return {
        "version": "2.0",
        "exported_at": datetime.utcnow().isoformat() + "Z",
        "airports": airports,
        "registrations": registrations,
        "aircraft": aircraft,
        "sectors": sectors,
        "block_time_rules": bt_rules,
        "tat_rules": tat_rules,
        "seasons": seasons,
        "maintenance": maintenance,
        "calendar_notes": calendar_notes,
        "route_colors": route_colors,
        "app_settings": app_settings,
        "users": users,
    }


# ── Import ─────────────────────────────────────────────────────────────────────
@router.post("/import")
def import_schedule(request: Request, payload: dict = Body(...), db: Session = Depends(get_db)):
    require_sector_editor(request)
    replace_all = payload.get("replace_all", False)

    if replace_all:
        # Delete in FK-safe order: sectors/maintenance first, then aircraft, then registrations
        db.query(FlightSector).delete()
        db.query(MaintenanceBlock).delete()
        db.query(Aircraft).delete()
        db.query(Registration).delete()
        db.query(BlockTimeRule).delete()
        db.query(TATRule).delete()
        db.query(Season).delete()
        db.query(CalendarNote).delete()
        db.query(RouteColor).delete()
        db.query(AppSetting).delete()
        # Delete all users EXCEPT the default admin (username='admin')
        db.query(User).filter(User.username != "admin").delete()
        db.commit()

    # Airports (always merge, never delete)
    for ap_data in payload.get("airports", []):
        code = ap_data["code"].upper()
        existing = db.query(Airport).filter(Airport.code == code).first()
        if not existing:
            db.add(Airport(code=code, name=ap_data.get("name", ""),
                           timezone_offset=ap_data.get("timezone_offset", 7.0),
                           is_domestic=ap_data.get("is_domestic", True),
                           curfew_open=ap_data.get("curfew_open"),
                           curfew_close=ap_data.get("curfew_close")))
        else:
            existing.name = ap_data.get("name") or existing.name
            existing.timezone_offset = ap_data.get("timezone_offset") if ap_data.get("timezone_offset") is not None else existing.timezone_offset
            if ap_data.get("is_domestic") is not None:
                existing.is_domestic = ap_data["is_domestic"]
            if ap_data.get("curfew_open") is not None:
                existing.curfew_open = ap_data["curfew_open"]
            if ap_data.get("curfew_close") is not None:
                existing.curfew_close = ap_data["curfew_close"]
    db.commit()

    # Registrations (must come before aircraft for registration_id mapping)
    old_to_new_reg: dict = {}  # old_id → new_id
    for reg_data in payload.get("registrations", []):
        old_id = reg_data.get("id")
        existing = db.query(Registration).filter(
            Registration.registration == reg_data["registration"]).first()
        if not existing:
            new_reg = Registration(
                registration=reg_data["registration"],
                aircraft_model=reg_data.get("aircraft_model", ""),
                seats=reg_data.get("seats", 0),
                dw_type=reg_data.get("dw_type"),
                mtow=reg_data.get("mtow"),
                default_svc=reg_data.get("default_svc") or "Regular",
            )
            db.add(new_reg)
            db.flush()
            if old_id is not None:
                old_to_new_reg[old_id] = new_reg.id
        else:
            existing.aircraft_model = reg_data.get("aircraft_model") or existing.aircraft_model
            existing.seats = reg_data.get("seats") if reg_data.get("seats") is not None else existing.seats
            if reg_data.get("dw_type") is not None:
                existing.dw_type = reg_data["dw_type"]
            if reg_data.get("mtow") is not None:
                existing.mtow = reg_data["mtow"]
            if old_id is not None:
                old_to_new_reg[old_id] = existing.id
    db.commit()

    # Aircraft (build id mapping from old→new)
    old_to_new_ac: dict = {}  # old_id → new_id
    for ac_data in payload.get("aircraft", []):
        old_id = ac_data.get("id")
        # Map registration_id through old→new mapping
        old_reg_id = ac_data.get("registration_id")
        new_reg_id = old_to_new_reg.get(old_reg_id, old_reg_id) if old_reg_id else None

        existing = db.query(Aircraft).filter(
            Aircraft.registration == ac_data["registration"]).first()
        if not existing:
            new_ac = Aircraft(
                registration=ac_data["registration"],
                name=ac_data.get("name"),
                ac_type=ac_data.get("ac_type"),
                line_order=ac_data.get("line_order", 0),
                color=ac_data.get("color"),
                registration_id=new_reg_id,
            )
            db.add(new_ac)
            db.flush()
            if old_id is not None:
                old_to_new_ac[old_id] = new_ac.id
        else:
            # Only overwrite fields that are explicitly provided and non-None
            if ac_data.get("name") is not None:
                existing.name = ac_data["name"]
            if ac_data.get("ac_type") is not None:
                existing.ac_type = ac_data["ac_type"]
            if ac_data.get("line_order") is not None:
                existing.line_order = ac_data["line_order"]
            if ac_data.get("color") is not None:
                existing.color = ac_data["color"]
            if new_reg_id is not None:
                existing.registration_id = new_reg_id
            if old_id is not None:
                old_to_new_ac[old_id] = existing.id
    db.commit()

    # Sectors (map aircraft_id through old→new)
    for s_data in payload.get("sectors", []):
        old_ac_id = s_data.get("aircraft_id")
        ac_id = old_to_new_ac.get(old_ac_id, old_ac_id)
        origin = s_data["origin"].upper()
        dest   = s_data["destination"].upper()
        # In merge mode, skip duplicates
        if not replace_all:
            dup = db.query(FlightSector).filter(
                FlightSector.aircraft_id == ac_id,
                FlightSector.flight_date == s_data["flight_date"],
                FlightSector.origin == origin,
                FlightSector.destination == dest,
                FlightSector.dep_utc == s_data["dep_utc"],
            ).first()
            if dup:
                continue
        db.add(FlightSector(
            aircraft_id=ac_id,
            flight_date=s_data["flight_date"],
            origin=origin,
            destination=dest,
            dep_utc=s_data["dep_utc"],
            arr_utc=s_data["arr_utc"],
            flight_number=s_data.get("flight_number"),
            status=s_data.get("status", "active"),
            sequence=s_data.get("sequence", 0),
            color=s_data.get("color"),
        ))
    db.commit()

    # Block-time rules
    for r_data in payload.get("block_time_rules", []):
        orig, dest = r_data["origin"].upper(), r_data["destination"].upper()
        existing = db.query(BlockTimeRule).filter(
            BlockTimeRule.origin == orig, BlockTimeRule.destination == dest).first()
        if existing:
            existing.block_time_minutes = r_data["block_time_minutes"]
            if r_data.get("ats") is not None:
                existing.ats = r_data["ats"]
        else:
            db.add(BlockTimeRule(origin=orig, destination=dest,
                                 block_time_minutes=r_data["block_time_minutes"],
                                 ats=r_data.get("ats")))

    # TAT rules
    for r_data in payload.get("tat_rules", []):
        station = r_data["station"].upper()
        existing = db.query(TATRule).filter(TATRule.station == station).first()
        if existing:
            if r_data.get("min_tat_minutes") is not None:
                existing.min_tat_minutes = r_data["min_tat_minutes"]
            if r_data.get("is_domestic") is not None:
                existing.is_domestic = r_data["is_domestic"]
        else:
            db.add(TATRule(station=station,
                           min_tat_minutes=r_data.get("min_tat_minutes", 40),
                           is_domestic=r_data.get("is_domestic")))

    # Seasons
    for s_data in payload.get("seasons", []):
        existing = db.query(Season).filter(
            Season.name == s_data["name"], Season.year == s_data["year"]).first()
        if not existing:
            db.add(Season(name=s_data["name"], season_type=s_data["season_type"],
                          year=s_data["year"], start_date=s_data["start_date"],
                          end_date=s_data["end_date"]))

    # Maintenance blocks (map aircraft_id)
    for m_data in payload.get("maintenance", []):
        old_ac_id = m_data.get("aircraft_id")
        ac_id = old_to_new_ac.get(old_ac_id, old_ac_id)
        db.add(MaintenanceBlock(
            aircraft_id=ac_id, label=m_data.get("label", "Maintenance"),
            start_date=m_data["start_date"], end_date=m_data["end_date"],
            start_time=m_data.get("start_time"), end_time=m_data.get("end_time"),
            color=m_data.get("color", "#f59e0b"),
        ))

    # Calendar notes
    for n_data in payload.get("calendar_notes", []):
        db.add(CalendarNote(
            note_date=n_data["note_date"],
            note_end_date=n_data.get("note_end_date"),
            start_time=n_data.get("start_time"),
            end_time=n_data.get("end_time"),
            content=n_data["content"],
            color=n_data.get("color", "#3b82f6"),
        ))

    # Route colors
    for rc_data in payload.get("route_colors", []):
        orig, dest = rc_data["origin"].upper(), rc_data["destination"].upper()
        existing = db.query(RouteColor).filter(
            RouteColor.origin == orig, RouteColor.destination == dest).first()
        if not existing:
            db.add(RouteColor(origin=orig, destination=dest, color=rc_data["color"]))
        else:
            existing.color = rc_data["color"]

    # App settings
    for s_data in payload.get("app_settings", []):
        existing = db.query(AppSetting).filter(AppSetting.key == s_data["key"]).first()
        if existing:
            existing.value = s_data.get("value")
        else:
            db.add(AppSetting(key=s_data["key"], value=s_data.get("value")))

    # Users (skip default admin user)
    for u_data in payload.get("users", []):
        username = u_data["username"]
        # Skip admin user to prevent overwriting default credentials
        if username == "admin":
            continue
        existing = db.query(User).filter(User.username == username).first()
        if not existing:
            db.add(User(
                username=username,
                password_hash=u_data["password_hash"],
                role=u_data.get("role", "viewer"),
                display_name=u_data.get("display_name")
            ))
        else:
            # Update existing user (preserve password_hash from imported data)
            existing.password_hash = u_data["password_hash"]
            existing.role = u_data.get("role", existing.role)
            if u_data.get("display_name") is not None:
                existing.display_name = u_data["display_name"]

    db.commit()

    cnt_sectors = len(payload.get("sectors", []))
    cnt_aircraft = len(payload.get("aircraft", []))
    cnt_users = len([u for u in payload.get("users", []) if u["username"] != "admin"])
    return {"ok": True, "message": f"Import successful: {cnt_aircraft} aircraft, {cnt_sectors} sectors, {cnt_users} users"}
#-- help excel----
def _write_sheet(wb: openpyxl.Workbook, title: str, headers: list[str], rows: list[dict]):
    ws = wb.create_sheet(title=title)
    ws.append(headers)
    for row in rows:
        ws.append([row.get(h) for h in headers])


def _route_pair_suffix(registration: str) -> str:
    """Derive the short suffix used in route-pair labels, e.g. 'VN-A289' -> 'A289'."""
    if not registration:
        return ""
    if "-" in registration:
        return registration.rsplit("-", 1)[-1]
    return registration


def compute_route_pairs(sectors: list, aircraft_reg_by_id: dict) -> dict:
    """Group a line's sectors (per aircraft + flight day) into round-trip route
    pairs (A->B then B->A), labelling each pair "<suffix>-<n>" (e.g. "A289-1").
    Any leftover/odd sector that doesn't form a round-trip pair is labelled
    "0-<registration>" (e.g. "0-VN-A289"). Returns {sector_id: label}.
    """
    groups: dict = defaultdict(list)
    for s in sectors:
        groups[(s.aircraft_id, s.flight_date)].append(s)

    labels: dict = {}
    for (ac_id, _flight_date), group_sectors in groups.items():
        ordered = sorted(group_sectors, key=lambda s: s.dep_utc)
        reg = aircraft_reg_by_id.get(ac_id, "")
        suffix = _route_pair_suffix(reg)
        pair_num = 1
        i = 0
        n = len(ordered)
        while i < n:
            if i + 1 < n:
                s1, s2 = ordered[i], ordered[i + 1]
                if s1.origin == s2.destination and s1.destination == s2.origin:
                    labels[s1.id] = f"{pair_num}-{reg}"
                    labels[s2.id] = f"{pair_num}-{reg}"
                    pair_num += 1
                    i += 2
                    continue
            labels[ordered[i].id] = f"0-{reg}"
            i += 1
    return labels


def _read_sheet(wb: openpyxl.Workbook, title: str) -> list[dict]:
    if title not in wb.sheetnames:
        return []
    ws = wb[title]
    rows = list(ws.iter_rows(values_only=True))
    if not rows:
        return []
    headers = [str(h) if h is not None else "" for h in rows[0]]
    result = []
    for row in rows[1:]:
        if all(v is None for v in row):
            continue  # skip empty rows
        result.append(dict(zip(headers, row)))
    return result


def _read_sheet_indexed(wb: openpyxl.Workbook, title: str) -> list:
    """Like _read_sheet, but also returns the original Excel row number for
    each record, so import errors can point the user to the exact row."""
    if title not in wb.sheetnames:
        return []
    ws = wb[title]
    rows = list(ws.iter_rows(values_only=True))
    if not rows:
        return []
    headers = [str(h) if h is not None else "" for h in rows[0]]
    result = []
    for i, row in enumerate(rows[1:], start=2):
        if all(v is None for v in row):
            continue  # skip empty rows
        result.append((i, dict(zip(headers, row))))
    return result


import datetime as _dt


def _norm_date(value):
    """Normalize a date cell to 'YYYY-MM-DD'.

    Excel/openpyxl often returns date cells as `datetime.datetime` or
    `datetime.date` objects (especially after a user manually edits/re-saves
    the exported file), which previously got stored as-is (e.g.
    "2026-01-15 00:00:00") and broke code elsewhere that expects a plain
    "YYYY-MM-DD" string (e.g. `datetime.strptime(..., "%Y-%m-%d")`).
    """
    if value is None or value == "":
        return None
    if isinstance(value, _dt.datetime):
        return value.strftime("%Y-%m-%d")
    if isinstance(value, _dt.date):
        return value.strftime("%Y-%m-%d")
    text = str(value).strip()
    if " " in text:
        text = text.split(" ")[0]
    if "T" in text:
        text = text.split("T")[0]
    return text


def _norm_time(value):
    """Normalize a time cell to 'HH:MM'."""
    if value is None or value == "":
        return None
    if isinstance(value, _dt.datetime):
        return value.strftime("%H:%M")
    if isinstance(value, _dt.time):
        return value.strftime("%H:%M")
    text = str(value).strip()
    # Handle "HH:MM:SS" by trimming seconds
    parts = text.split(":")
    if len(parts) >= 2:
        return f"{parts[0].zfill(2)}:{parts[1].zfill(2)}"
    return text


# ── Export ─────────────────────────────────────────────────────────────────────

@router.get("/schedulexlsx")
def export_schedule_xlsx(request: Request, db: Session = Depends(get_db)):
    require_can_save(request)
    sess = get_session(request)
    include_users = bool(sess and sess.get("role") in ("admin", "semi_admin"))
    buf = _build_schedule_xlsx(db, include_users)
    date_str = datetime.now().strftime('%d%b%y').upper()

    filename = f"Pika_{date_str}.xlsx"
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f"attachment; filename={filename}"}
    )


@router.get("/all-databases")
def export_all_databases(request: Request):
    """Admin only: save the schedule of EVERY registered database (main + demos)
    in one ZIP, one Excel file per database (same format as "Lưu lịch")."""
    require_admin(request)
    import zipfile
    import re as _re
    from ..database import get_session_factory, SessionLocal
    from ..models import AppDatabase

    master = SessionLocal()
    try:
        dbs = master.query(AppDatabase).order_by(AppDatabase.is_default.desc(), AppDatabase.id).all()
        entries = [(d.name, d.filename, bool(d.is_default)) for d in dbs]
    finally:
        master.close()

    date_str = datetime.now().strftime('%d%b%y').upper()
    zbuf = io.BytesIO()
    used = set()
    with zipfile.ZipFile(zbuf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, filename, is_default in entries:
            session = get_session_factory(filename)()
            try:
                xbuf = _build_schedule_xlsx(session, include_users=True)
            finally:
                session.close()
            safe = _re.sub(r'[\\/:*?"<>|]+', "_", name).strip() or filename
            base = f"Pika_{safe}{'_LIVE' if is_default else ''}_{date_str}"
            fname, n = f"{base}.xlsx", 2
            while fname in used:
                fname, n = f"{base}_{n}.xlsx", n + 1
            used.add(fname)
            zf.writestr(fname, xbuf.getvalue())
    zbuf.seek(0)
    return StreamingResponse(
        zbuf,
        media_type="application/zip",
        headers={"Content-Disposition": f"attachment; filename=Pika_ALL_{date_str}.zip"},
    )


def _build_schedule_xlsx(db: Session, include_users: bool = True) -> io.BytesIO:
    wb = openpyxl.Workbook()
    wb.remove(wb.active)  # remove default sheet

    # Airports
    airports = db.query(Airport).all()
    _write_sheet(wb, "airports",
                 ["code", "name", "timezone_offset", "is_domestic", "curfew_open", "curfew_close"],
                 [{"code": a.code, "name": a.name, "timezone_offset": a.timezone_offset,
                   "is_domestic": a.is_domestic, "curfew_open": a.curfew_open, "curfew_close": a.curfew_close}
                  for a in airports])

    # Registrations
    registrations = db.query(Registration).all()
    _write_sheet(wb, "registrations",
                 ["id", "registration", "aircraft_model", "seats", "dw_type", "mtow", "default_svc"],
                 [{"id": r.id, "registration": r.registration,
                   "aircraft_model": r.aircraft_model, "seats": r.seats,
                   "dw_type": r.dw_type, "mtow": r.mtow, "default_svc": r.default_svc or "Regular"}
                  for r in registrations])

    # Aircraft
    aircraft = db.query(Aircraft).order_by(Aircraft.line_order).all()
    _write_sheet(wb, "aircraft",
                 ["id", "registration", "name", "ac_type", "line_order", "color", "registration_id"],
                 [{"id": a.id, "registration": a.registration, "name": a.name,
                   "ac_type": a.ac_type, "line_order": a.line_order,
                   "color": a.color, "registration_id": a.registration_id}
                  for a in aircraft])

    # Sectors
    sectors = db.query(FlightSector).all()
    aircraft_reg_by_id = {a.id: a.registration for a in aircraft}
    aircraft_type_by_id = {a.id: (a.ac_type or "") for a in aircraft}
    route_pair_by_sector_id = compute_route_pairs(sectors, aircraft_reg_by_id)
    _write_sheet(wb, "sectors",
                 ["id", "aircraft_id", "registration", "aircraft_type", "flight_date", "origin",
                  "destination", "dep_utc", "arr_utc", "flight_number", "status", "sequence",
                  "color", "service_code", "route_pair"],
                 [{"id": s.id, "aircraft_id": s.aircraft_id,
                   "registration": aircraft_reg_by_id.get(s.aircraft_id, ""),
                   "aircraft_type": aircraft_type_by_id.get(s.aircraft_id, ""),
                   "flight_date": s.flight_date,
                   "origin": s.origin, "destination": s.destination,
                   "dep_utc": s.dep_utc, "arr_utc": s.arr_utc,
                   "flight_number": s.flight_number, "status": s.status,
                   "sequence": s.sequence, "color": s.color,
                   "service_code": s.service_code or "J",
                   "route_pair": route_pair_by_sector_id.get(s.id, "")}
                  for s in sectors])


    # Block-time rules
    bt_rules = db.query(BlockTimeRule).all()
    _write_sheet(wb, "block_time_rules",
                 ["origin", "destination", "block_time_minutes", "ats"],
                 [{"origin": r.origin, "destination": r.destination,
                   "block_time_minutes": r.block_time_minutes, "ats": r.ats}
                  for r in bt_rules])

    # TAT rules
    tat_rules = db.query(TATRule).all()
    _write_sheet(wb, "tat_rules",
                 ["station", "min_tat_minutes", "is_domestic"],
                 [{"station": r.station, "min_tat_minutes": r.min_tat_minutes,
                   "is_domestic": r.is_domestic}
                  for r in tat_rules])

    # Service codes
    service_codes = db.query(ServiceCode).all()
    _write_sheet(wb, "service_codes",
                 ["code", "status"],
                 [{"code": sc.code, "status": sc.status} for sc in service_codes])

    # Seasons
    seasons = db.query(Season).all()
    _write_sheet(wb, "seasons",
                 ["name", "season_type", "year", "start_date", "end_date"],
                 [{"name": s.name, "season_type": s.season_type, "year": s.year,
                   "start_date": s.start_date, "end_date": s.end_date}
                  for s in seasons])

    # Maintenance
    maintenance = db.query(MaintenanceBlock).all()
    _write_sheet(wb, "maintenance",
                 ["aircraft_id", "registration", "label", "start_date", "end_date", "start_time", "end_time", "color"],
                 [{"aircraft_id": m.aircraft_id,
                   "registration": aircraft_reg_by_id.get(m.aircraft_id, ""),
                   "label": m.label,
                   "start_date": m.start_date, "end_date": m.end_date,
                   "start_time": m.start_time, "end_time": m.end_time,
                   "color": m.color}
                  for m in maintenance])

    # Calendar notes
    calendar_notes = db.query(CalendarNote).all()
    _write_sheet(wb, "calendar_notes",
                 ["note_date", "note_end_date", "start_time", "end_time", "content", "color"],
                 [{"note_date": n.note_date, "note_end_date": n.note_end_date,
                   "start_time": n.start_time, "end_time": n.end_time,
                   "content": n.content, "color": n.color}
                  for n in calendar_notes])

    # Route colors
    route_colors = db.query(RouteColor).all()
    _write_sheet(wb, "route_colors",
                 ["origin", "destination", "color"],
                 [{"origin": rc.origin, "destination": rc.destination, "color": rc.color}
                  for rc in route_colors])

    # App settings
    app_settings = db.query(AppSetting).all()
    _write_sheet(wb, "app_settings",
                 ["key", "value"],
                 [{"key": s.key, "value": s.value} for s in app_settings])

    # Users (password hashes) — only included for admins
    users = db.query(User).all() if include_users else []
    _write_sheet(wb, "users",
                 ["id", "username", "password_hash", "role", "display_name"],
                 [{"id": u.id, "username": u.username, "password_hash": u.password_hash,
                   "role": u.role, "display_name": u.display_name}
                  for u in users])

    # Stream file
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return buf


# ── Import ─────────────────────────────────────────────────────────────────────

@router.post("/importxlsx")
async def import_schedule(
    request: Request,
    file: UploadFile = File(...),
    replace_all: bool = Form(False),
    db: Session = Depends(get_db),
):
    require_sector_editor(request)
    content = await file.read()
    wb = openpyxl.load_workbook(io.BytesIO(content), data_only=True)

    if replace_all:
        db.query(FlightSector).delete()
        db.query(MaintenanceBlock).delete()
        db.query(Aircraft).delete()
        db.query(Registration).delete()
        db.query(BlockTimeRule).delete()
        db.query(TATRule).delete()
        db.query(Season).delete()
        db.query(CalendarNote).delete()
        db.query(RouteColor).delete()
        db.query(AppSetting).delete()
        # Delete all users EXCEPT the default admin (username='admin')
        db.query(User).filter(User.username != "admin").delete()
        db.commit()

    # ── Airports ──────────────────────────────────────────────────────────────
    for ap in _read_sheet(wb, "airports"):
        code = str(ap["code"]).upper() if ap.get("code") else None
        if not code:
            continue
        existing = db.query(Airport).filter(Airport.code == code).first()
        if not existing:
            db.add(Airport(
                code=code,
                name=ap.get("name", ""),
                timezone_offset=ap.get("timezone_offset", 7.0),
                is_domestic=ap.get("is_domestic", True),
                curfew_open=ap.get("curfew_open"),
                curfew_close=ap.get("curfew_close"),
            ))
        else:
            if ap.get("name"):
                existing.name = ap["name"]
            if ap.get("timezone_offset") is not None:
                existing.timezone_offset = ap["timezone_offset"]
            if ap.get("is_domestic") is not None:
                existing.is_domestic = ap["is_domestic"]
            if ap.get("curfew_open") is not None:
                existing.curfew_open = ap["curfew_open"]
            if ap.get("curfew_close") is not None:
                existing.curfew_close = ap["curfew_close"]
    db.commit()

    # ── Registrations ─────────────────────────────────────────────────────────
    old_to_new_reg: dict = {}
    for reg in _read_sheet(wb, "registrations"):
        old_id = reg.get("id")
        reg_str = str(reg["registration"]) if reg.get("registration") else None
        if not reg_str:
            continue
        existing = db.query(Registration).filter(Registration.registration == reg_str).first()
        if not existing:
            new_reg = Registration(
                registration=reg_str,
                aircraft_model=reg.get("aircraft_model", ""),
                seats=int(reg["seats"]) if reg.get("seats") is not None else 0,
                dw_type=reg.get("dw_type"),
                mtow=reg.get("mtow"),
                default_svc=reg.get("default_svc") or "Regular",
            )
            db.add(new_reg)
            db.flush()
            if old_id is not None:
                old_to_new_reg[int(old_id)] = new_reg.id
        else:
            if reg.get("aircraft_model"):
                existing.aircraft_model = reg["aircraft_model"]
            if reg.get("seats") is not None:
                existing.seats = int(reg["seats"])
            if reg.get("dw_type") is not None:
                existing.dw_type = reg["dw_type"]
            if reg.get("mtow") is not None:
                existing.mtow = reg["mtow"]
            if reg.get("default_svc") is not None:
                existing.default_svc = reg["default_svc"]
            if old_id is not None:
                old_to_new_reg[int(old_id)] = existing.id
    db.commit()

    # ── Aircraft ──────────────────────────────────────────────────────────────
    old_to_new_ac: dict = {}
    for ac in _read_sheet(wb, "aircraft"):
        old_id = ac.get("id")
        reg_str = str(ac["registration"]) if ac.get("registration") else None
        if not reg_str:
            continue
        old_reg_id = ac.get("registration_id")
        new_reg_id = old_to_new_reg.get(int(old_reg_id), int(old_reg_id)) if old_reg_id else None

        existing = db.query(Aircraft).filter(Aircraft.registration == reg_str).first()
        if not existing:
            new_ac = Aircraft(
                registration=reg_str,
                name=ac.get("name"),
                ac_type=ac.get("ac_type"),
                line_order=int(ac["line_order"]) if ac.get("line_order") is not None else 0,
                color=ac.get("color"),
                registration_id=new_reg_id,
            )
            db.add(new_ac)
            db.flush()
            if old_id is not None:
                old_to_new_ac[int(old_id)] = new_ac.id
        else:
            if ac.get("name") is not None:
                existing.name = ac["name"]
            if ac.get("ac_type") is not None:
                existing.ac_type = ac["ac_type"]
            if ac.get("line_order") is not None:
                existing.line_order = int(ac["line_order"])
            if ac.get("color") is not None:
                existing.color = ac["color"]
            if new_reg_id is not None:
                existing.registration_id = new_reg_id
            if old_id is not None:
                old_to_new_ac[int(old_id)] = existing.id
    db.commit()

    # ── Sectors ───────────────────────────────────────────────────────────────
    # Build a registration -> aircraft_id lookup so manually added rows can
    # reference an aircraft by its tail number (registration) instead of the
    # internal numeric id, which the user editing the exported file typically
    # doesn't know or gets wrong.
    aircraft_id_by_reg = {
        a.registration.upper(): a.id
        for a in db.query(Aircraft).all()
        if a.registration
    }

    sector_imported = 0
    sector_errors = []
    for row_num, s in _read_sheet_indexed(wb, "sectors"):
        try:
            origin_val = s.get("origin")
            dest_val = s.get("destination")
            flight_date = _norm_date(s.get("flight_date"))
            dep_utc = _norm_time(s.get("dep_utc"))
            arr_utc = _norm_time(s.get("arr_utc"))
            if not origin_val or not dest_val or not flight_date or not dep_utc or not arr_utc:
                missing = [name for name, v in [
                    ("origin", origin_val), ("destination", dest_val),
                    ("flight_date", flight_date), ("dep_utc", dep_utc), ("arr_utc", arr_utc),
                ] if not v]
                raise ValueError(f"Thiếu dữ liệu bắt buộc: {', '.join(missing)}")

            origin = str(origin_val).upper().strip()
            dest = str(dest_val).upper().strip()

            # Resolve aircraft: prefer remapped old id, fall back to the
            # human-friendly "registration" column for manually added rows.
            ac_id = None
            old_ac_id = s.get("aircraft_id")
            if old_ac_id not in (None, ""):
                try:
                    old_ac_id_int = int(float(old_ac_id))
                    ac_id = old_to_new_ac.get(old_ac_id_int, old_ac_id_int)
                except (TypeError, ValueError):
                    ac_id = None
            if ac_id is None:
                reg_val = s.get("registration")
                if reg_val:
                    ac_id = aircraft_id_by_reg.get(str(reg_val).upper().strip())
            if ac_id is None:
                raise ValueError(
                    f"Không tìm thấy máy bay (aircraft_id={old_ac_id!r}, registration={s.get('registration')!r}). "
                    "Điền đúng số đăng bạ (registration) đã tồn tại."
                )

            # In merge mode, skip sectors that already exist to avoid duplicates
            if not replace_all:
                dup = db.query(FlightSector).filter(
                    FlightSector.aircraft_id == ac_id,
                    FlightSector.flight_date == flight_date,
                    FlightSector.origin == origin,
                    FlightSector.destination == dest,
                    FlightSector.dep_utc == dep_utc,
                ).first()
                if dup:
                    continue
            db.add(FlightSector(
                aircraft_id=ac_id,
                flight_date=flight_date,
                origin=origin,
                destination=dest,
                dep_utc=dep_utc,
                arr_utc=arr_utc,
                flight_number=s.get("flight_number"),
                status=s.get("status") or "active",
                sequence=int(s["sequence"]) if s.get("sequence") is not None else 0,
                color=s.get("color"),
                service_code=(str(s.get("service_code")).upper().strip() if s.get("service_code") else "J"),
            ))
            sector_imported += 1
        except Exception as e:
            sector_errors.append({"row": row_num, "error": str(e)})
    db.commit()

    # ── Block-time rules ──────────────────────────────────────────────────────
    for r in _read_sheet(wb, "block_time_rules"):
        orig = str(r["origin"]).upper()
        dest = str(r["destination"]).upper()
        existing = db.query(BlockTimeRule).filter(
            BlockTimeRule.origin == orig, BlockTimeRule.destination == dest).first()
        if existing:
            existing.block_time_minutes = r["block_time_minutes"]
            if r.get("ats") is not None:
                existing.ats = r["ats"]
        else:
            db.add(BlockTimeRule(origin=orig, destination=dest,
                                 block_time_minutes=r["block_time_minutes"],
                                 ats=r.get("ats")))

    # ── TAT rules ─────────────────────────────────────────────────────────────
    for r in _read_sheet(wb, "tat_rules"):
        station = str(r["station"]).upper()
        existing = db.query(TATRule).filter(TATRule.station == station).first()
        if existing:
            if r.get("min_tat_minutes") is not None:
                existing.min_tat_minutes = r["min_tat_minutes"]
            if r.get("is_domestic") is not None:
                existing.is_domestic = r["is_domestic"]
        else:
            db.add(TATRule(station=station,
                           min_tat_minutes=r.get("min_tat_minutes", 40),
                           is_domestic=r.get("is_domestic")))

    # ── Service codes ─────────────────────────────────────────────────────────
    for r in _read_sheet(wb, "service_codes"):
        code_val = r.get("code")
        if not code_val:
            continue
        code = str(code_val).upper().strip()
        existing = db.query(ServiceCode).filter(ServiceCode.code == code).first()
        if existing:
            if r.get("status"):
                existing.status = r["status"]
        else:
            db.add(ServiceCode(code=code, status=r.get("status") or code))

    # ── Seasons ───────────────────────────────────────────────────────────────
    for s in _read_sheet(wb, "seasons"):
        existing = db.query(Season).filter(
            Season.name == s["name"], Season.year == s["year"]).first()
        if not existing:
            db.add(Season(name=s["name"], season_type=s.get("season_type"),
                          year=s["year"], start_date=_norm_date(s["start_date"]),
                          end_date=_norm_date(s["end_date"])))

    # ── Maintenance ───────────────────────────────────────────────────────────
    maintenance_errors = []
    maintenance_imported = 0
    for row_num, m in _read_sheet_indexed(wb, "maintenance"):
        try:
            if not m.get("start_date") or not m.get("end_date"):
                raise ValueError("Thiếu start_date hoặc end_date")
            ac_id = None
            old_ac_id = m.get("aircraft_id")
            if old_ac_id not in (None, ""):
                try:
                    old_ac_id_int = int(float(old_ac_id))
                    ac_id = old_to_new_ac.get(old_ac_id_int, old_ac_id_int)
                except (TypeError, ValueError):
                    ac_id = None
            if ac_id is None:
                reg_val = m.get("registration")
                if reg_val:
                    ac_id = aircraft_id_by_reg.get(str(reg_val).upper().strip())
            if ac_id is None:
                raise ValueError(
                    f"Không tìm thấy máy bay (aircraft_id={old_ac_id!r}, registration={m.get('registration')!r})."
                )
            db.add(MaintenanceBlock(
                aircraft_id=ac_id,
                label=m.get("label") or "Maintenance",
                start_date=_norm_date(m["start_date"]),
                end_date=_norm_date(m["end_date"]),
                start_time=_norm_time(m.get("start_time")),
                end_time=_norm_time(m.get("end_time")),
                color=m.get("color") or "#f59e0b",
            ))
            maintenance_imported += 1
        except Exception as e:
            maintenance_errors.append({"row": row_num, "error": str(e)})

    # ── Calendar notes ────────────────────────────────────────────────────────
    calendar_note_errors = []
    for row_num, n in _read_sheet_indexed(wb, "calendar_notes"):
        try:
            if not n.get("note_date") or not n.get("content"):
                raise ValueError("Thiếu note_date hoặc content")
            db.add(CalendarNote(
                note_date=_norm_date(n["note_date"]),
                note_end_date=_norm_date(n.get("note_end_date")),
                start_time=_norm_time(n.get("start_time")),
                end_time=_norm_time(n.get("end_time")),
                content=n["content"],
                color=n.get("color") or "#3b82f6",
            ))
        except Exception as e:
            calendar_note_errors.append({"row": row_num, "error": str(e)})

    # ── Route colors ──────────────────────────────────────────────────────────
    for rc in _read_sheet(wb, "route_colors"):
        orig = str(rc["origin"]).upper()
        dest = str(rc["destination"]).upper()
        existing = db.query(RouteColor).filter(
            RouteColor.origin == orig, RouteColor.destination == dest).first()
        if not existing:
            db.add(RouteColor(origin=orig, destination=dest, color=rc["color"]))
        else:
            existing.color = rc["color"]

    # ── App settings ──────────────────────────────────────────────────────────
    for s in _read_sheet(wb, "app_settings"):
        existing = db.query(AppSetting).filter(AppSetting.key == s["key"]).first()
        if existing:
            existing.value = s.get("value")
        else:
            db.add(AppSetting(key=s["key"], value=s.get("value")))

    # ── Users ─────────────────────────────────────────────────────────────────
    cnt_users = 0
    for u in _read_sheet(wb, "users"):
        username = u.get("username")
        if not username or username == "admin":
            continue  # Skip admin user
        existing = db.query(User).filter(User.username == username).first()
        if not existing:
            db.add(User(
                username=username,
                password_hash=u.get("password_hash", ""),
                role=u.get("role", "viewer"),
                display_name=u.get("display_name")
            ))
            cnt_users += 1
        else:
            # Update existing user
            if u.get("password_hash"):
                existing.password_hash = u["password_hash"]
            if u.get("role"):
                existing.role = u["role"]
            if u.get("display_name") is not None:
                existing.display_name = u["display_name"]
            cnt_users += 1

    db.commit()

    cnt_aircraft = len(_read_sheet(wb, "aircraft"))
    message = f"Import successful: {cnt_aircraft} aircraft, {sector_imported} sectors, {cnt_users} users"
    if sector_errors:
        message += f" — {len(sector_errors)} dòng sector bị bỏ qua do lỗi (xem chi tiết bên dưới)."
    if maintenance_errors:
        message += f" — {len(maintenance_errors)} dòng bảo dưỡng bị bỏ qua do lỗi."
    if calendar_note_errors:
        message += f" — {len(calendar_note_errors)} dòng ghi chú bị bỏ qua do lỗi."
    return {
        "ok": True,
        "message": message,
        "sectors_imported": sector_imported,
        "sector_errors": sector_errors,
        "maintenance_imported": maintenance_imported,
        "maintenance_errors": maintenance_errors,
        "calendar_note_errors": calendar_note_errors,
    }