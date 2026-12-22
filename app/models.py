from sqlalchemy import Column, Integer, String, Float, Boolean, UniqueConstraint, DateTime, Index, Text
from datetime import datetime
from .database import Base


class Airport(Base):
    __tablename__ = "airports"
    code = Column(String(10), primary_key=True)
    name = Column(String(200))
    timezone_offset = Column(Float, default=7.0)  # Hours from UTC
    is_domestic = Column(Boolean, default=True)    # True=Nội địa (VN), False=Quốc tế
    curfew_open = Column(String(5), nullable=True)   # HH:MM local time, e.g. "06:00"
    curfew_close = Column(String(5), nullable=True)  # HH:MM local time, e.g. "23:00"


class Aircraft(Base):
    __tablename__ = "aircraft"
    id = Column(Integer, primary_key=True, autoincrement=True)
    registration = Column(String(20), unique=True, nullable=False)
    name = Column(String(50), nullable=True)
    ac_type = Column(String(50), nullable=True)   # e.g. A320, B737-800
    line_order = Column(Integer, default=0)
    color = Column(String(20), nullable=True)      # hex color e.g. "#2563eb"
    registration_id = Column(Integer, nullable=True)  # FK to registrations.id; None = TẠM (no link)


class Registration(Base):
    """Aircraft registration details - stores aircraft specs"""
    __tablename__ = "registrations"
    id = Column(Integer, primary_key=True, autoincrement=True)
    registration = Column(String(20), unique=True, nullable=False)  # VN-A123
    aircraft_model = Column(String(100), nullable=False)  # Airbus 321
    seats = Column(Integer, nullable=False)  # 200
    dw_type = Column(String(10), nullable=True)  # "Dry", "Wet", or None
    mtow = Column(Float, nullable=True)  # Maximum Take-Off Weight (tonnes)
    default_svc = Column(String(20), nullable=True, default="J")  # Default service class, e.g. "Regular"


class FlightSector(Base):
    __tablename__ = "flight_sectors"
    __table_args__ = (
        Index("ix_sectors_ac_date_status", "aircraft_id", "flight_date", "status"),
        Index("ix_sectors_flight_date", "flight_date"),
    )
    id = Column(Integer, primary_key=True, autoincrement=True)
    aircraft_id = Column(Integer, nullable=False)
    flight_date = Column(String(10), nullable=False)  # YYYY-MM-DD
    origin = Column(String(10), nullable=False)
    destination = Column(String(10), nullable=False)
    dep_utc = Column(String(5), nullable=False)   # HH:MM in UTC
    arr_utc = Column(String(5), nullable=False)   # HH:MM in UTC
    flight_number = Column(String(20), nullable=True)
    status = Column(String(20), default="active")  # active | cancelled
    sequence = Column(Integer, default=0)
    color = Column(String(20), nullable=True)      # override color for this sector
    service_code = Column(String(10), default="J", nullable=True)  # J=Regular, C=Charter, P=Ferry (references service_codes.code)
    cancelled_at = Column(DateTime, nullable=True)  # UTC time moved to "HUỶ" row; auto-deleted after 24h


class ServiceCode(Base):
    """Service code (loại chuyến bay): J=Regular, C=Charter, P=Ferry, etc."""
    __tablename__ = "service_codes"
    id = Column(Integer, primary_key=True, autoincrement=True)
    code = Column(String(10), unique=True, nullable=False)     # e.g. "J"
    status = Column(String(100), nullable=False)               # e.g. "Regular"


class BlockTimeRule(Base):
    __tablename__ = "block_time_rules"
    __table_args__ = (UniqueConstraint("origin", "destination"),)
    id = Column(Integer, primary_key=True, autoincrement=True)
    origin = Column(String(10), nullable=False)
    destination = Column(String(10), nullable=False)
    block_time_minutes = Column(Integer, nullable=False)
    ats = Column(String(100), nullable=True)  # ATS route (đường bay không lưu)
    distance_km = Column(Integer, nullable=True)  # Khoảng cách (km)


class TATRule(Base):
    __tablename__ = "tat_rules"
    __table_args__ = (UniqueConstraint("station"),)
    id = Column(Integer, primary_key=True, autoincrement=True)
    station = Column(String(10), nullable=False)
    min_tat_minutes = Column(Integer, default=40)
    is_domestic = Column(Boolean, nullable=True)  # True=nội địa, False=quốc tế, None=chưa xác định


class User(Base):
    """Application user with role-based access control."""
    __tablename__ = "users"
    id = Column(Integer, primary_key=True, autoincrement=True)
    username = Column(String(50), unique=True, nullable=False)
    password_hash = Column(String(200), nullable=False)  # bcrypt hash
    role = Column(String(20), default="viewer")  # "admin" | "semi_admin" | "mod" | "viewer"
    display_name = Column(String(100), nullable=True)
    # Viewer may "Lưu lịch" on demo databases (never on the LIVE/main one) — set by admin
    can_save = Column(Boolean, default=False, nullable=False, server_default="0")
    # semi_admin may add/edit/delete/change flight sectors on the LIVE database — set by admin
    can_edit_live = Column(Boolean, default=False, nullable=False, server_default="0")


class Season(Base):
    """IATA season definition (Summer/Winter), admin-editable."""
    __tablename__ = "seasons"
    id = Column(Integer, primary_key=True, autoincrement=True)
    name = Column(String(100), nullable=False)      # e.g. "Mùa hè 2026"
    season_type = Column(String(10), nullable=False) # "summer" | "winter"
    year = Column(Integer, nullable=False)
    start_date = Column(String(10), nullable=False)  # YYYY-MM-DD
    end_date = Column(String(10), nullable=False)    # YYYY-MM-DD


class MaintenanceBlock(Base):
    """A maintenance / ground block for an aircraft spanning multiple days."""
    __tablename__ = "maintenance_blocks"
    __table_args__ = (
        Index("ix_maintenance_ac_dates", "aircraft_id", "start_date", "end_date"),
    )
    id = Column(Integer, primary_key=True, autoincrement=True)
    aircraft_id = Column(Integer, nullable=False)
    label = Column(String(100), nullable=False, default="Maintenance")
    start_date = Column(String(10), nullable=False)  # YYYY-MM-DD
    end_date = Column(String(10), nullable=False)    # YYYY-MM-DD
    start_time = Column(String(5), nullable=True)    # HH:MM UTC (optional)
    end_time = Column(String(5), nullable=True)      # HH:MM UTC (optional)
    color = Column(String(20), nullable=True, default="#f59e0b")


class AuditLog(Base):
    """Immutable log of changes made to flight sectors and aircraft."""
    __tablename__ = "audit_log"
    __table_args__ = (
        Index("ix_audit_log_timestamp", "timestamp"),
    )
    id = Column(Integer, primary_key=True, autoincrement=True)
    timestamp = Column(DateTime, default=datetime.utcnow, nullable=False)
    username = Column(String(50), nullable=False)
    action = Column(String(50), nullable=False)   # CREATE | UPDATE | DELETE | CANCEL | RESTORE
    entity = Column(String(50), nullable=False)   # sector | aircraft | maintenance
    entity_id = Column(Integer, nullable=True)
    detail = Column(String(500), nullable=True)   # human-readable summary


class CalendarNote(Base):
    """A note attached to a calendar date or date range (shown in month/week view)."""
    __tablename__ = "calendar_notes"
    __table_args__ = (
        Index("ix_calendar_notes_date", "note_date"),
    )
    id = Column(Integer, primary_key=True, autoincrement=True)
    note_date = Column(String(10), nullable=False)   # YYYY-MM-DD (start date)
    note_end_date = Column(String(10), nullable=True)  # YYYY-MM-DD (end date, NULL = single day)
    start_time = Column(String(5), nullable=True)    # HH:MM (optional)
    end_time = Column(String(5), nullable=True)      # HH:MM (optional)
    content = Column(String(1000), nullable=False)
    color = Column(String(20), nullable=True, default="#3b82f6")


class RouteColor(Base):
    """Color override per route (origin-destination pair)."""
    __tablename__ = "route_colors"
    __table_args__ = (UniqueConstraint("origin", "destination"),)
    id = Column(Integer, primary_key=True, autoincrement=True)
    origin = Column(String(10), nullable=False)
    destination = Column(String(10), nullable=False)
    color = Column(String(20), nullable=False)  # hex color e.g. "#ef4444"
    enabled = Column(Boolean, default=True, nullable=False)  # per-row enable/disable


class AppSetting(Base):
    """Simple key-value app settings."""
    __tablename__ = "app_settings"
    key = Column(String(100), primary_key=True)
    value = Column(String(500), nullable=True)


class AppDatabase(Base):
    """Registry of business databases available for selection (multi-db support).

    Lives only in the master database (airline_schedule.db). The default row
    (is_default=True, filename="airline_schedule.db") can never be renamed or
    deleted.
    """
    __tablename__ = "app_databases"
    id = Column(Integer, primary_key=True, autoincrement=True)
    name = Column(String(100), nullable=False)
    filename = Column(String(200), unique=True, nullable=False)
    is_default = Column(Boolean, default=False, nullable=False)
    password_hash = Column(String(200), nullable=True)  # optional access password (SHA-256)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)


class RosterRule(Base):
    """Roster rules: sign-on/sign-off offsets and crew set size for a given number of sectors."""
    __tablename__ = "roster_rules"
    id = Column(Integer, primary_key=True, autoincrement=True)
    # FDP start-time band (local time HH:MM)
    fdp_start_from = Column(String(5), nullable=False)   # e.g. "06:00"
    fdp_start_to   = Column(String(5), nullable=False)   # e.g. "13:29"
    # Max FDP in minutes for each sector count (NULL = not applicable)
    max_fdp_1_2    = Column(Integer, nullable=True)      # 1-2 sectors
    max_fdp_3      = Column(Integer, nullable=True)
    max_fdp_4      = Column(Integer, nullable=True)
    max_fdp_5      = Column(Integer, nullable=True)
    max_fdp_6      = Column(Integer, nullable=True)
    max_fdp_7      = Column(Integer, nullable=True)
    # Sign-on / sign-off offsets (minutes before dep / after arr)
    sign_on_minutes  = Column(Integer, default=60, nullable=False)   # e.g. 60 = 1h before first dep
    sign_off_minutes = Column(Integer, default=30, nullable=False)   # e.g. 30 = 30 min after last arr
    # Number of crew sets
    no_crew_set      = Column(Integer, default=1, nullable=False)


class TelexBatch(Base):
    """A pasted batch of schedule telex / SSIM-style lines stored in the "kho mã bay"."""
    __tablename__ = "telex_batches"
    id = Column(Integer, primary_key=True, autoincrement=True)
    name = Column(String(200), nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    username = Column(String(50), nullable=True)
    year = Column(Integer, nullable=False)
    raw_text = Column(Text, nullable=False)
    range_start = Column(String(10), nullable=True)   # optional compare window
    range_end = Column(String(10), nullable=True)
    n_lines = Column(Integer, default=0)
    n_match = Column(Integer, default=0)       # lines fully matching the schedule
    n_mismatch = Column(Integer, default=0)    # lines with differences
    n_missing = Column(Integer, default=0)     # lines not found in the schedule at all


class TelexLine(Base):
    __tablename__ = "telex_lines"
    __table_args__ = (Index("ix_telex_lines_batch", "batch_id"),)
    id = Column(Integer, primary_key=True, autoincrement=True)
    batch_id = Column(Integer, nullable=False)
    line_no = Column(Integer, default=0)
    raw = Column(String(200), nullable=True)
    flight_number = Column(String(20), nullable=True)
    kind = Column(String(1), nullable=True)          # D = departure (cất), A = arrival (hạ)
    station = Column(String(10), nullable=True)
    time_utc = Column(String(5), nullable=True)
    start_date = Column(String(10), nullable=True)
    end_date = Column(String(10), nullable=True)
    dow = Column(String(7), nullable=True)
    svc = Column(String(5), nullable=True)
    result = Column(String(10), nullable=True)       # khop | lech | khong_co
    n_match = Column(Integer, default=0)
    n_mismatch = Column(Integer, default=0)
    n_missing = Column(Integer, default=0)
    # details kept in the kho so a stored line shows its classification without recomputing
    notes = Column(Text, nullable=True)              # compact "what differs" text (lệch)
    web_reg = Column(String(20), nullable=True)
    web_sector = Column(String(20), nullable=True)
    orig_code = Column(String(5), nullable=True)
    dest_code = Column(String(5), nullable=True)
    paired = Column(Boolean, default=False)
    cells = Column(Text, nullable=True)              # JSON {date: {s, t, sid}} day-by-day result
