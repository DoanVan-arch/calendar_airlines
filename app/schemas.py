from pydantic import BaseModel, field_validator
from typing import Optional, List
from datetime import datetime
import re


# ── Line Swap ──────────────────────────────────────────────────────────────────
class SwapAircraftPayload(BaseModel):
    aircraft_a_id: int
    aircraft_b_id: int
    date: Optional[str] = None         # YYYY-MM-DD; single day swap (legacy)
    start_date: Optional[str] = None   # YYYY-MM-DD; date range start
    end_date: Optional[str] = None     # YYYY-MM-DD; date range end
    # If date is provided, swap only that day
    # If start_date and end_date are provided, swap date range
    # If none provided, swap ALL dates


class BulkCancelPayload(BaseModel):
    sector_ids: List[int]


# ── Airport ────────────────────────────────────────────────────────────────────
class AirportBase(BaseModel):
    code: str
    name: str
    timezone_offset: float = 7.0
    is_domestic: bool = True
    curfew_open: Optional[str] = None    # HH:MM local time, e.g. "06:00"
    curfew_close: Optional[str] = None   # HH:MM local time, e.g. "23:00"


class AirportCreate(AirportBase):
    pass


class AirportOut(AirportBase):
    model_config = {"from_attributes": True}


# ── Aircraft ───────────────────────────────────────────────────────────────────
class AircraftBase(BaseModel):
    registration: str
    name: Optional[str] = None
    ac_type: Optional[str] = None
    line_order: int = 0
    color: Optional[str] = None
    registration_id: Optional[int] = None  # FK to registrations.id; None = TẠM


class AircraftCreate(AircraftBase):
    pass


class AircraftUpdate(BaseModel):
    registration: Optional[str] = None
    name: Optional[str] = None
    ac_type: Optional[str] = None
    line_order: Optional[int] = None
    color: Optional[str] = None
    registration_id: Optional[int] = None  # FK to registrations.id; None = TẠM


class AircraftOut(AircraftBase):
    id: int
    registration_info: Optional[dict] = None  # {aircraft_model, seats} from Registration table
    model_config = {"from_attributes": True}


# ── Flight Sector ──────────────────────────────────────────────────────────────
_TIME_RE = re.compile(r"^\d{2}:\d{2}$")


class FlightSectorBase(BaseModel):
    aircraft_id: int
    flight_date: str       # YYYY-MM-DD
    origin: str
    destination: str
    dep_utc: str           # HH:MM
    arr_utc: str           # HH:MM
    flight_number: Optional[str] = None
    status: str = "active"
    sequence: int = 0
    color: Optional[str] = None
    service_code: str = "J"   # J=Regular, C=Charter, P=Ferry (see ServiceCode table)

    @field_validator("dep_utc", "arr_utc")
    @classmethod
    def validate_time(cls, v: str) -> str:
        if not _TIME_RE.match(v):
            raise ValueError("Time must be HH:MM")
        return v


class FlightSectorCreate(FlightSectorBase):
    pass


class FlightSectorUpdate(BaseModel):
    aircraft_id: Optional[int] = None
    flight_date: Optional[str] = None
    origin: Optional[str] = None
    destination: Optional[str] = None
    dep_utc: Optional[str] = None
    arr_utc: Optional[str] = None
    flight_number: Optional[str] = None
    status: Optional[str] = None
    sequence: Optional[int] = None
    color: Optional[str] = None
    service_code: Optional[str] = None


class FlightSectorOut(FlightSectorBase):
    id: int
    # UTC timestamp when the sector was moved to the "HUỶ" row. Cancelled
    # sectors are permanently deleted 24h after this unless restored.
    cancelled_at: Optional[datetime] = None
    model_config = {"from_attributes": True}


# ── Block-time rule ────────────────────────────────────────────────────────────
class BlockTimeRuleBase(BaseModel):
    origin: str
    destination: str
    block_time_minutes: int
    ats: Optional[str] = None  # ATS route (đường bay không lưu)
    distance_km: Optional[int] = None  # Khoảng cách (km)


class BlockTimeRuleCreate(BlockTimeRuleBase):
    pass


class BlockTimeRuleOut(BlockTimeRuleBase):
    id: int
    model_config = {"from_attributes": True}


# ── TAT rule ───────────────────────────────────────────────────────────────────
class TATRuleBase(BaseModel):
    station: str
    min_tat_minutes: int = 40
    is_domestic: Optional[bool] = None  # True=nội địa, False=quốc tế, None=chưa xác định


class TATRuleCreate(TATRuleBase):
    pass


class TATRuleOut(TATRuleBase):
    id: int
    model_config = {"from_attributes": True}


# ── Service code ───────────────────────────────────────────────────────────────
class ServiceCodeBase(BaseModel):
    code: str
    status: str


class ServiceCodeCreate(ServiceCodeBase):
    pass


class ServiceCodeOut(ServiceCodeBase):
    id: int
    model_config = {"from_attributes": True}


# ── User ───────────────────────────────────────────────────────────────────────
class UserCreate(BaseModel):
    username: str
    password: str
    role: str = "viewer"  # "admin" | "semi_admin" | "mod" | "viewer"
    display_name: Optional[str] = None


class UserOut(BaseModel):
    id: int
    username: str
    role: str
    display_name: Optional[str] = None
    can_save: bool = False
    can_edit_live: bool = False
    model_config = {"from_attributes": True}


class UserFlagsUpdate(BaseModel):
    can_save: Optional[bool] = None
    can_edit_live: Optional[bool] = None


# ── App database (multi-db) ─────────────────────────────────────────────────────
class AppDatabaseCreate(BaseModel):
    name: str


class AppDatabaseUpdate(BaseModel):
    name: str


class AppDatabaseOut(BaseModel):
    id: int
    name: str
    filename: str
    is_default: bool
    has_password: bool = False
    model_config = {"from_attributes": True}


class SetDatabasePasswordPayload(BaseModel):
    password: str


# ── Registration ───────────────────────────────────────────────────────────────
class RegistrationBase(BaseModel):
    registration: str
    aircraft_model: str
    seats: int
    dw_type: Optional[str] = None  # "Dry", "Wet", or None
    mtow: Optional[float] = None   # Maximum Take-Off Weight (tonnes)
    default_svc: Optional[str] = "J"  # Default service code, e.g. "J" (matches ServiceCode.code)


class RegistrationCreate(RegistrationBase):
    pass


class RegistrationUpdate(BaseModel):
    registration: Optional[str] = None
    aircraft_model: Optional[str] = None
    seats: Optional[int] = None
    dw_type: Optional[str] = None  # "Dry", "Wet", or None
    mtow: Optional[float] = None   # Maximum Take-Off Weight (tonnes)
    default_svc: Optional[str] = None  # Default service class, e.g. "Regular"


class RegistrationOut(RegistrationBase):
    id: int
    model_config = {"from_attributes": True}


# ── Export / Report params ─────────────────────────────────────────────────────
class TimetableExportParams(BaseModel):
    mode: str = "daily"          # "daily" | "group"
    period_start: str            # YYYY-MM-DD
    period_end: str              # YYYY-MM-DD
    timezone: str = "LCT"        # "LCT" | "UTC"
    service_codes: Optional[List[str]] = None   # filter by service codes (J/C/P/...), None/empty = all


class ReportParams(BaseModel):
    period_start: str
    period_end: str
    timezone: str = "LCT"
    sort_by: str = "aircraft"    # "aircraft" | "route"


class ImportPayload(BaseModel):
    version: str = "1.0"
    airports: List[AirportBase] = []
    aircraft: List[AircraftBase] = []
    sectors: List[FlightSectorBase] = []
    block_time_rules: List[BlockTimeRuleBase] = []
    tat_rules: List[TATRuleBase] = []
    replace_all: bool = False


# ── Season ─────────────────────────────────────────────────────────────────────
class SeasonBase(BaseModel):
    name: str
    season_type: str          # "summer" | "winter"
    year: int
    start_date: str           # YYYY-MM-DD
    end_date: str             # YYYY-MM-DD


class SeasonCreate(SeasonBase):
    pass


class SeasonOut(SeasonBase):
    id: int
    model_config = {"from_attributes": True}


# ── Maintenance block ──────────────────────────────────────────────────────────
class MaintenanceBase(BaseModel):
    aircraft_id: int
    label: str = "Maintenance"
    start_date: str           # YYYY-MM-DD
    end_date: str             # YYYY-MM-DD
    start_time: Optional[str] = None   # HH:MM UTC (None = full day)
    end_time: Optional[str] = None     # HH:MM UTC (None = full day)
    color: Optional[str] = "#f59e0b"


class MaintenanceCreate(MaintenanceBase):
    pass


class MaintenanceUpdate(BaseModel):
    label: Optional[str] = None
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    start_time: Optional[str] = None
    end_time: Optional[str] = None
    color: Optional[str] = None


class MaintenanceOut(MaintenanceBase):
    id: int
    model_config = {"from_attributes": True}


# ── Audit log ──────────────────────────────────────────────────────────────────
class AuditLogOut(BaseModel):
    id: int
    timestamp: datetime
    username: str
    action: str
    entity: str
    entity_id: Optional[int] = None
    detail: Optional[str] = None
    model_config = {"from_attributes": True}


# ── Calendar notes ──────────────────────────────────────────────────────────────
class CalendarNoteBase(BaseModel):
    note_date: str               # YYYY-MM-DD (start date)
    note_end_date: Optional[str] = None  # YYYY-MM-DD (end date, None = single day)
    start_time: Optional[str] = None   # HH:MM
    end_time: Optional[str] = None     # HH:MM
    content: str
    color: Optional[str] = "#3b82f6"


class CalendarNoteCreate(CalendarNoteBase):
    pass


class CalendarNoteUpdate(BaseModel):
    note_date: Optional[str] = None
    note_end_date: Optional[str] = None
    start_time: Optional[str] = None
    end_time: Optional[str] = None
    content: Optional[str] = None
    color: Optional[str] = None


class CalendarNoteOut(CalendarNoteBase):
    id: int
    model_config = {"from_attributes": True}


# ── Route colors ───────────────────────────────────────────────────────────────
class RouteColorBase(BaseModel):
    origin: str
    destination: str
    color: str


class RouteColorCreate(RouteColorBase):
    pass


class RouteColorOut(RouteColorBase):
    id: int
    enabled: bool = True
    model_config = {"from_attributes": True}


# ── Roster Rule ────────────────────────────────────────────────────────────────
class RosterRuleBase(BaseModel):
    fdp_start_from: str
    fdp_start_to: str
    max_fdp_1_2: Optional[int] = None
    max_fdp_3: Optional[int] = None
    max_fdp_4: Optional[int] = None
    max_fdp_5: Optional[int] = None
    max_fdp_6: Optional[int] = None
    max_fdp_7: Optional[int] = None
    sign_on_minutes: int = 60
    sign_off_minutes: int = 30
    no_crew_set: int = 1


class RosterRuleCreate(RosterRuleBase):
    pass


class RosterRuleOut(RosterRuleBase):
    id: int
    model_config = {"from_attributes": True}
