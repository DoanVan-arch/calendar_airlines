from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session
from typing import List

from ..database import get_db
from ..models import Aircraft, FlightSector, Registration
from ..schemas import AircraftCreate, AircraftUpdate, AircraftOut
from .auth import require_editor, require_sector_editor

router = APIRouter()


@router.get("/", response_model=List[AircraftOut])
def list_aircraft(db: Session = Depends(get_db)):
    aircraft_list = db.query(Aircraft).order_by(Aircraft.line_order, Aircraft.id).all()
    # Bulk-load all registrations once instead of querying per aircraft (N+1 fix).
    all_regs = db.query(Registration).all()
    reg_by_id = {r.id: r for r in all_regs}
    reg_by_name = {r.registration: r for r in all_regs}
    result = []
    for ac in aircraft_list:
        ac_dict = {
            "id": ac.id,
            "registration": ac.registration,
            "name": ac.name,
            "ac_type": ac.ac_type,
            "line_order": ac.line_order,
            "color": ac.color,
            "registration_id": ac.registration_id,
            "registration_info": None,
        }
        # If registration_id is set, look up by id; otherwise fall back to matching by registration string
        reg = None
        if ac.registration_id:
            reg = reg_by_id.get(ac.registration_id)
        if not reg:
            reg = reg_by_name.get(ac.registration)
        if reg:
            ac_dict["registration_info"] = {
                "aircraft_model": reg.aircraft_model,
                "seats": reg.seats,
                "dw_type": reg.dw_type,
                "mtow": reg.mtow,
            }
        result.append(ac_dict)
    return result


@router.post("/", response_model=AircraftOut, status_code=201)
def create_aircraft(request: Request, payload: AircraftCreate, db: Session = Depends(get_db)):
    require_editor(request)
    existing = db.query(Aircraft).filter(Aircraft.registration == payload.registration).first()
    if existing:
        raise HTTPException(400, f"Registration '{payload.registration}' already exists")
    # Auto-assign line_order if not provided
    max_order = db.query(Aircraft).count()
    ac = Aircraft(
        registration=payload.registration,
        name=payload.name,
        ac_type=payload.ac_type,
        line_order=payload.line_order if payload.line_order else max_order,
        color=payload.color,
        registration_id=payload.registration_id,
    )
    db.add(ac)
    db.commit()
    db.refresh(ac)
    return ac


@router.put("/{aircraft_id}", response_model=AircraftOut)
def update_aircraft(request: Request, aircraft_id: int, payload: AircraftUpdate, db: Session = Depends(get_db)):
    require_editor(request)
    ac = db.query(Aircraft).filter(Aircraft.id == aircraft_id).first()
    if not ac:
        raise HTTPException(404, "Aircraft not found")
    data = payload.model_dump(exclude_unset=True)
    # Prevent duplicate registration on rename
    if "registration" in data and data["registration"] != ac.registration:
        dup = db.query(Aircraft).filter(
            Aircraft.registration == data["registration"],
            Aircraft.id != aircraft_id,
        ).first()
        if dup:
            raise HTTPException(400, f"Registration '{data['registration']}' already exists")
    for field, value in data.items():
        setattr(ac, field, value)
    db.commit()
    db.refresh(ac)
    return ac


@router.delete("/{aircraft_id}", status_code=204)
def delete_aircraft(request: Request, aircraft_id: int, db: Session = Depends(get_db)):
    require_sector_editor(request)
    ac = db.query(Aircraft).filter(Aircraft.id == aircraft_id).first()
    if not ac:
        raise HTTPException(404, "Aircraft not found")
    # Delete all sectors belonging to this aircraft first
    db.query(FlightSector).filter(FlightSector.aircraft_id == aircraft_id).delete()
    db.delete(ac)
    db.commit()


@router.delete("/", status_code=200)
def delete_all_aircraft(request: Request, db: Session = Depends(get_db)):
    """Delete EVERY aircraft together with all their flight sectors and
    maintenance blocks. Irreversible — the UI asks for explicit confirmation."""
    require_sector_editor(request)
    from ..models import MaintenanceBlock, AuditLog
    from datetime import datetime
    from .auth import get_session
    n_ac = db.query(Aircraft).count()
    n_sec = db.query(FlightSector).count()
    db.query(FlightSector).delete()
    db.query(MaintenanceBlock).delete()
    db.query(Aircraft).delete()
    sess = get_session(request)
    db.add(AuditLog(
        timestamp=datetime.utcnow(),
        username=sess["username"] if sess else "system",
        action="DELETE",
        entity="aircraft",
        entity_id=None,
        detail=f"Xoá toàn bộ tàu bay: {n_ac} tàu, {n_sec} chặng bay",
    ))
    db.commit()
    return {"ok": True, "aircraft_deleted": n_ac, "sectors_deleted": n_sec}


@router.put("/reorder/batch", status_code=200)
def reorder_aircraft(request: Request, order: List[dict], db: Session = Depends(get_db)):
    """Accepts [{id, line_order}, ...] and updates line_order for each aircraft."""
    require_editor(request)
    for item in order:
        ac = db.query(Aircraft).filter(Aircraft.id == item["id"]).first()
        if ac:
            ac.line_order = item["line_order"]
    db.commit()
    return {"ok": True}
