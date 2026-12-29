
// ─── State ───────────────────────────────────────────────────────────────────
const state = {
  currentDate : todayStr(),
  timezone    : "LCT",
  viewMode    : "day",   // "day" | "week" | "month"
  aircraft    : [],
  sectors     : [],
  airports    : {},             // keyed by code
  blockTimeRules: {},           // keyed by "ORIG-DEST"
  tatRules    : {},             // keyed by station
  massTAT     : { domestic: 40, international: 60, dom_to_intl: 60, intl_to_dom: 60 },
  warnings    : [],
  seasons     : [],             // Season objects from API
  registrations: [],            // Registration objects from API
  serviceCodes: [],             // ServiceCode objects from API ({id, code, status})
  maintenance : [],             // MaintenanceBlock objects
  currentSeason: null,          // currently active Season or null
  lastExportData : null,
  lastReportData : null,
  userRole    : "viewer",       // "admin" | "semi_admin" | "mod" | "viewer" — loaded from /api/auth/me
  isMasterDb  : true,           // true if currently selected DB is the default/master one
  canSave     : false,          // viewer: admin granted "Lưu lịch" (demo DBs only)
  canEditLive : false,          // semi_admin: admin granted sector edits on the LIVE DB
  autoPurge   : true,           // per-DB: cancelled sectors auto-deleted after 24h
  username    : "",
  clipboard   : null,           // { type:'sectors'|'line', sectors:[...], sourceAcId, sourceDate }
  routeColors : {},             // keyed by "ORIG-DEST" → color string
  routeColorEnabled : false,    // toggle for route-based coloring
};

const history = new HistoryManager();

// ─── Sector modal TZ mode ────────────────────────────────────────────────────
// Tracks whether the sector modal time inputs are in UTC or LCT mode.
let sectorModalTZ = "UTC";

// ─── Gantt instance ──────────────────────────────────────────────────────────
let gantt;

// ─── Helpers ─────────────────────────────────────────────────────────────────
function todayStr() {
  return dateToStr(new Date());
}

function timeToMin(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function minToTime(m) {
  m = ((m % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/** Convert minutes to decimal hours string, e.g. 90 → "01.50", 165 → "02.75" */
function minToDecimal(m) {
  const hours = Math.floor(m / 60);
  const frac  = Math.round((m % 60) / 60 * 100);
  return `${String(hours).padStart(2, "0")}.${String(frac).padStart(2, "0")}`;
}

function blockMin(dep, arr) {
  let d = timeToMin(dep), a = timeToMin(arr);
  if (a <= d) a += 1440;
  return a - d;
}

function applyTZ(hhmm, offset) {
  return minToTime(timeToMin(hhmm) + Math.round(offset * 60));
}

function formatBH(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}h${String(m).padStart(2,"0")}m`;
}

function minToHHMM(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}`;
}

/**
 * Check if a proposed sector overlaps any existing active sector
 * on the same aircraft & date. Returns true if overlap found.
 */
function _checkSectorOverlap(acId, date, depUtc, arrUtc, excludeId) {
  const pool = state.allSectors || state.sectors || [];
  const depMin = timeToMin(depUtc);
  let arrMin = timeToMin(arrUtc);
  if (arrMin <= depMin) arrMin += 1440;

  for (const s of pool) {
    if (s.aircraft_id !== acId) continue;
    if (s.status !== "active") continue;
    if (s.flight_date !== date) continue;
    if (excludeId && s.id === excludeId) continue;

    const sDep = timeToMin(s.dep_utc);
    let sArr = timeToMin(s.arr_utc);
    if (sArr <= sDep) sArr += 1440;

    if (depMin < sArr && sDep < arrMin) return true;
  }
  return false;
}

function downloadJSON(data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}
function downloadXLSX(data, filename = "schedule.xlsx") {
  // data = { sheetName: [ {col1: val, col2: val}, ... ], ... }
  const wb = XLSX.utils.book_new();

  for (const [sheetName, rows] of Object.entries(data)) {
    const ws = XLSX.utils.json_to_sheet(rows);
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
  }

  XLSX.writeFile(wb, filename);
}

// Ví dụ gọi:

/**
 * Group a line's sectors (per aircraft + flight day) into round-trip route
 * pairs (A→B then B→A), labelling each pair "<suffix>-<n>" (e.g. "A289-1").
 * Any leftover/odd sector that doesn't form a round-trip pair is labelled
 * "0-<registration>" (e.g. "0-VN-A289"). Returns a Map keyed by sector id.
 */
function computeRoutePairLabels(rows) {
  const groups = new Map(); // key: aircraftReg|flightDate -> array of rows
  for (const r of rows) {
    const key = `${r.aircraft_reg || ""}|${r.flight_date || ""}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const labels = new Map();
  for (const groupRows of groups.values()) {
    const ordered = [...groupRows].sort((a, b) => (a.dep_utc || "").localeCompare(b.dep_utc || ""));
    const reg = ordered[0] ? (ordered[0].aircraft_reg || "") : "";
    const suffix = reg.includes("-") ? reg.split("-").pop() : reg;
    let pairNum = 1;
    let i = 0;
    while (i < ordered.length) {
      if (i + 1 < ordered.length) {
        const s1 = ordered[i], s2 = ordered[i + 1];
        if (s1.origin === s2.destination && s1.destination === s2.origin) {
          labels.set(s1.id, `${suffix}-${pairNum}`);
          labels.set(s2.id, `${suffix}-${pairNum}`);
          pairNum++;
          i += 2;
          continue;
        }
      }
      labels.set(ordered[i].id, `0-${reg}`);
      i += 1;
    }
  }
  return labels;
}

function downloadExcel(data, filename) {
  if (typeof XLSX === "undefined") { alert("Thư viện XLSX chưa tải xong."); return; }

  // Apply same dom/intl filter as the web table
  const domIntlFilter = doc("expDomIntl") ? doc("expDomIntl").value : "all";
  const displayMode   = doc("expDisplay") ? doc("expDisplay").value : "flat";

  let filteredRows = data.rows || [];
  if (domIntlFilter !== "all") {
    filteredRows = filteredRows.filter(r => {
      const orig = state.airports && state.airports[r.origin];
      const dest = state.airports && state.airports[r.destination];
      const isDom = (orig && orig.is_domestic) && (dest && dest.is_domestic);
      return domIntlFilter === "domestic" ? isDom : !isDom;
    });
  }

  const wb = XLSX.utils.book_new();
  let rows = [];
  const tz = data.timezone || "LCT";
  // Extra timezone columns (opposite of the main display timezone) — see
  // same logic in _renderTTRows().
  const extraTzLabel = tz === "UTC" ? "Local Time" : "UTC";
  const extraTzDep = (r) => (tz === "UTC" ? r.dep_lct : r.dep_utc) || "";
  const extraTzArr = (r) => (tz === "UTC" ? r.arr_lct : r.arr_utc) || "";

  if (displayMode === "slot") {
    const sorted = _sortTTRows([...filteredRows], "default");
    const acMap = _buildAcMap();
    const stationSet = new Set();
    for (const r of sorted) {
      if (r.origin) stationSet.add(r.origin);
      if (r.destination) stationSet.add(r.destination);
    }
    const hubs = ["SGN", "HAN"].filter(h => stationSet.has(h));
    const rest = [...stationSet].filter(s => !hubs.includes(s)).sort();
    const stations = [...hubs, ...rest];
    const fmtSlot = (hhmm) => (hhmm || "").replace(":", "");

    sorted.forEach((r, idx) => {
      const row = {
        "Note": "",
        "No.": idx + 1,
        "AC": acMap[r.aircraft_reg] || r.aircraft_reg || "",
        "Flt No.": r.flight_number || "",
        "Sector": `${r.origin || ""}${r.destination || ""}`,
      };
      for (const st of stations) {
        if (st === r.origin) row[st] = fmtSlot(r.dep_display);
        else if (st === r.destination) row[st] = fmtSlot(r.arr_display);
        else row[st] = "";
      }
      rows.push(row);
    });
  } else if (displayMode === "grouped") {
    // Sort same as web grouped view
    const sorted = _sortTTRows([...filteredRows], "route");
    let lastRoute = "";
    for (const r of sorted) {
      const route = r.route || (r.origin + "-" + r.destination);
      const showRoute = route !== lastRoute;
      lastRoute = route;
      const acDisplay = r.aircraft_reg || (r.aircraft ? r.aircraft.join(", ") : "");
      rows.push({
        "Tàu":              acDisplay,
        "Chặng bay":        showRoute ? route : "",
        "Chuyến":           r.flight_number || "",
        "SVC":              r.service_code || "J",
        [`Cất (${tz})`]:   r.dep_display,
        [`Hạ (${tz})`]:    r.arr_display,
        [`Cất (${extraTzLabel})`]: extraTzDep(r),
        [`Hạ (${extraTzLabel})`]:  extraTzArr(r),
        "Block":            minToHHMM(r.block_time_minutes),
        
        "Ngày bay":         r.date_range || r.flight_date || "",
        "Day":              r.day_of_week || "",
        "Số CB":            r.flight_count || 1,
        "Ghế":              r.total_seats || r.seats || 0,
        "Distance (km)":    r.distance_km || "",
      });
    }
  } else if (data.mode === "daily") {
    const rosterRows = state._lastRosterRows;
    const routePairLabels = computeRoutePairLabels(filteredRows);
    for (let i = 0; i < filteredRows.length; i++) {
      const r = filteredRows[i];
      const row = {
        "Tàu":              r.aircraft_reg,
        "Chặng bay":        r.route || (r.origin + "-" + r.destination),
        "Chuyến":           r.flight_number || "",
        "SVC":              r.service_code || "J",
        [`Cất (${tz})`]:   r.dep_display,
        [`Hạ (${tz})`]:    r.arr_display,
        [`Cất (${extraTzLabel})`]: extraTzDep(r),
        [`Hạ (${extraTzLabel})`]:  extraTzArr(r),
        "Block":            minToHHMM(r.block_time_minutes),
       
        "Ngày bay":         r.date_range || r.flight_date || "",
        "Day":              r.day_of_week || "",
        "Số CB":            r.flight_count || 1,
        "Ghế":              r.total_seats || 0,
        "Route Pair":       routePairLabels.get(r.id) || "",
        "Distance (km)":    r.distance_km || "",
      };
      if (rosterRows) {
        const rd = rosterRows[i];
        row["Crew Set"]    = rd ? rd.crewSet      : "";
        row["AC"]          = rd ? rd.acLabel      : "";
        row["Flight Time"] = rd ? rd.ft           : "";
        row["Sign On"]     = rd ? rd.signOn       : "";
        row["Sign Off"]    = rd ? rd.signOff      : "";
        row["FDP"]         = rd ? rd.fdp          : "";
        row["Duty Time"]   = rd ? rd.dutyTime     : "";
        row["Type"]        = rd ? rd.crewRestType : "";
        row["Crew Rest"]   = rd ? rd.crewRest     : "";
      }
      rows.push(row);
    }
  } else {
    // group mode (flat display)
    for (const r of filteredRows) {
      rows.push({
        "Tàu":              r.aircraft ? r.aircraft.join(", ") : "",
        "Chặng bay":        r.route || (r.origin + "-" + r.destination),
        "Chuyến":           r.flight_number || "",
        "SVC":              r.service_code || "J",
        [`Cất (${tz})`]:   r.dep_display,
        [`Hạ (${tz})`]:    r.arr_display,
        [`Cất (${extraTzLabel})`]: extraTzDep(r),
        [`Hạ (${extraTzLabel})`]:  extraTzArr(r),
        "Block":            minToHHMM(r.block_time_minutes),
       
        "Ngày bay":         r.date_range || r.flight_date || "",
        "Day":              r.day_of_week || "",
        "Số CB":            r.flight_count || 1,
        "Ghế":              r.total_seats || 0,
        "Distance (km)":    r.distance_km || "",
      });
    }
  }

  if (rows.length === 0) { alert("Không có dữ liệu để xuất."); return; }

  const ws = XLSX.utils.json_to_sheet(rows);
  // Auto-size columns
  const colWidths = Object.keys(rows[0]).map(k => {
    const maxLen = Math.max(k.length, ...rows.map(r => String(r[k] || "").length));
    return { wch: Math.min(maxLen + 2, 40) };
  });
  ws["!cols"] = colWidths;
  const sheetName = displayMode === "slot" ? "Timetable (Slot)"
    : displayMode === "grouped" ? "Timetable (Grouped)"
    : (data.mode === "daily" ? "Timetable (Daily)" : "Timetable");
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  XLSX.writeFile(wb, filename);
}

function downloadReportExcel(data, filename) {
  if (typeof XLSX === "undefined") { alert("Thư viện XLSX chưa tải xong."); return; }
  const wb = XLSX.utils.book_new();
  let rows;
  if (data.sort_by === "aircraft" && data.aircraft_rows) {
    rows = data.aircraft_rows.map(r => ({
      "#":            r.line_order,
      "Tàu":         r.registration,
      "Loại":        r.name,
      "Total BH":    r.total_block_hours,
      "BH/ngày":     r.avg_daily_block_hours,
      "Số chặng":    r.sector_count,
      "Ghế/chặng":   r.seats || 0,
      "Tổng ghế":    r.total_seats || 0,
    }));
  } else if (data.route_rows) {
    rows = data.route_rows.map(r => ({
      "Đường bay":   r.route,
      "Total BH":    r.total_block_hours,
      "Số chặng":    r.sector_count,
      "Ngày bay":    r.unique_dates,
      "Ghế":         r.total_seats || 0,
    }));
  }
  if (!rows || rows.length === 0) { alert("Không có dữ liệu."); return; }
  const ws = XLSX.utils.json_to_sheet(rows);
  const colWidths = Object.keys(rows[0] || {}).map(k => {
    const maxLen = Math.max(k.length, ...rows.map(r => String(r[k] || "").length));
    return { wch: Math.min(maxLen + 2, 30) };
  });
  ws["!cols"] = colWidths;
  XLSX.utils.book_append_sheet(wb, ws, data.sort_by === "aircraft" ? "Aircraft" : "Routes");
  XLSX.writeFile(wb, filename);
}

// ─── Modal Draggable ──────────────────────────────────────────────────────────
function makeModalsDraggable() {
  document.querySelectorAll('.modal').forEach(modal => {
    const header = modal.querySelector('.modal-header');
    if (!header) return;
    
    let isDragging = false;
    let currentX, currentY, initialX, initialY;
    
    header.addEventListener('mousedown', (e) => {
      // Don't drag if clicking on buttons/inputs in header
      if (e.target.closest('button') || e.target.closest('input')) return;
      
      isDragging = true;
      modal.classList.add('modal-dragging');
      
      // Get current position
      const rect = modal.getBoundingClientRect();
      initialX = e.clientX - rect.left;
      initialY = e.clientY - rect.top;
      
      // Switch to absolute positioning if not already
      if (modal.style.position !== 'absolute') {
        modal.style.position = 'absolute';
        modal.style.left = rect.left + 'px';
        modal.style.top = rect.top + 'px';
        modal.style.margin = '0';
      }
    });
    
    document.addEventListener('mousemove', (e) => {
      if (!isDragging) return;
      
      e.preventDefault();
      currentX = e.clientX - initialX;
      currentY = e.clientY - initialY;
      
      modal.style.left = currentX + 'px';
      modal.style.top = currentY + 'px';
    });
    
    document.addEventListener('mouseup', () => {
      if (isDragging) {
        isDragging = false;
        modal.classList.remove('modal-dragging');
      }
    });
  });
}

// ─── Init ─────────────────────────────────────────────────────────────────────
async function init() {
  try {
  gantt = new GanttChart({
    labelCol   : document.getElementById("ganttLabelCol"),
    scrollArea : document.getElementById("ganttScrollArea"),
    ruler      : document.getElementById("ganttRuler"),
    rows       : document.getElementById("ganttRows"),
    onSectorClick      : handleSectorClick,
    onSectorRightClick : handleSectorRightClick,
    onDrop             : handleSectorDrop,
    onTimeChange       : handleSectorTimeChange,
    onReorder          : handleAircraftReorder,
    onRowDrop          : handleRowDrop,
  });
  gantt.onSelectionChange = (count) => {
    const info  = doc("footerSelectionInfo");
    const countEl = doc("footerSelectionCount");
    if (count > 0) {
      countEl.textContent = count;
      info.classList.remove("hidden");
    } else {
      info.classList.add("hidden");
    }
  };
  doc("btnCancelSelected").addEventListener("click", () => cancelSelectedSectors());
  doc("btnClearSelected").addEventListener("click", () => gantt._clearSelection());

  history.onchange = (canUndo, canRedo) => {
    document.getElementById("btnUndo").disabled = !canUndo;
    document.getElementById("btnRedo").disabled = !canRedo;
  };

  // Set today
  document.getElementById("currentDate").value = state.currentDate;
  updateDateLabel();

  await loadCurrentUser();
  await loadDatabaseSwitcher();
  await loadReferenceData();
  await refreshView();

  bindUI();
  makeModalsDraggable(); // Enable drag on all modals
  } catch (err) {
    console.error("INIT CRASH:", err);
    alert("Lỗi khởi động ứng dụng: " + err.message);
  }
}

// ─── Auto-delete (24h) switch for cancelled sectors (per database) ───────────
function _renderAutoPurgeBtn() {
  const el = doc("autoPurgeState");
  if (el) {
    el.textContent = state.autoPurge ? "BẬT" : "TẮT";
    el.style.color = state.autoPurge ? "#22c55e" : "#ef4444";
  }
  AUTO_PURGE_ON = !!state.autoPurge;
}

async function loadAutoPurge() {
  try {
    const r = await fetch("/api/sectors/auto-purge").then(x => x.json());
    state.autoPurge = r.enabled !== false;
  } catch { state.autoPurge = true; }
  _renderAutoPurgeBtn();
}

async function toggleAutoPurge() {
  if (!requireSectorEdit()) return;
  const want = !state.autoPurge;
  const msg = want
    ? "BẬT chế độ tự xoá: chặng ở dòng HUỶ sẽ bị xoá vĩnh viễn sau 24h (đếm lại 24h từ bây giờ cho các chặng đang ở dòng HUỶ). Tiếp tục?"
    : "TẮT chế độ tự xoá: chặng ở dòng HUỶ sẽ được giữ lại cho đến khi bạn tự xoá. Tiếp tục?";
  if (!confirm(msg)) return;
  try {
    const res = await fetch("/api/sectors/auto-purge", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: want }),
    });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.detail || "Lỗi"); }
    state.autoPurge = want;
    _renderAutoPurgeBtn();
    showToast(want ? "Đã BẬT tự xoá chặng HUỶ sau 24h" : "Đã TẮT tự xoá chặng HUỶ", "success");
    await refreshView();
  } catch (e) {
    alert("Lỗi: " + e.message);
  }
}

// ─── Data loading ─────────────────────────────────────────────────────────────
async function loadCurrentUser() {
  try {
    const me = await fetch("/api/auth/me").then(r => r.json());
    state.userRole = me.role || "viewer";
    state.username = me.username || "";
    state.currentDbFilename = me.db_filename || "";
    state.isMasterDb = me.is_master_db !== false; // default true (safe/restrictive) if missing
    state.canSave = !!me.can_save;
    state.canEditLive = !!me.can_edit_live;
    applyRoleUI();
    await loadAutoPurge();
  } catch {}
}

// ─── Database switcher (all roles) ───────────────────────────────────────────
async function loadDatabaseSwitcher() {
  try {
    const dbs = await fetch("/api/auth/databases").then(r => r.json());
    state.databases = dbs;
    const sel = doc("dbSwitcher");
    if (!sel) return;
    sel.innerHTML = "";
    for (const d of dbs) {
      const opt = document.createElement("option");
      opt.value = d.id;
      let text = (d.is_default ? `${d.name} (LIVE)` : d.name) + (d.has_password ? ' 🔒' : '');
      
      // Thêm \ trước dấu ngoặc để Regex hiểu đó là ký tự text bình thường
      // Thêm \s* để xóa luôn các khoảng trắng thừa xung quanh (nếu có)
      opt.textContent = text.replace(/\s*\(\s*mặc định\s*\)\s*/gi, ' ').trim();
    
      if (d.filename === state.currentDbFilename) opt.selected = true;
      sel.appendChild(opt);
    }
  } catch {}
}

async function switchDatabase(databaseId) {
  const dbInfo = (state.databases || []).find(d => String(d.id) === String(databaseId));
  let db_password = null;
  if (dbInfo && dbInfo.has_password) {
    db_password = prompt(`Nhập mật khẩu cho cơ sở dữ liệu "${dbInfo.name}":`);
    if (db_password === null) { await loadDatabaseSwitcher(); return; } // cancelled
  }
  try {
    const res = await fetch("/api/auth/select-database", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ database_id: parseInt(databaseId, 10), db_password }),
    });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.detail || "Lỗi"); }
    window.location.reload();
  } catch (err) {
    alert("Lỗi: " + err.message);
    await loadDatabaseSwitcher();
  }
}

// "Editor" = full content write access (aircraft/sectors edits/rules/maintenance/
// seasons/notes/imports). Admin always. Mod only when NOT on the master/default
// database. Used both by applyRoleUI() (for element visibility) and by inline
// action gates (context menu clicks, delete buttons, etc.) throughout the app.
function isAdminLike() {
  return state.userRole === "admin" || state.userRole === "semi_admin";
}

function isEditorRole() {
  const isMod = state.userRole === "mod";
  return isAdminLike() || (isMod && !state.isMasterDb);
}

// Can this user add / edit / delete / move flight sectors in the CURRENT database?
//  - admin: always. mod: only on demo DBs (on LIVE mod may only create/paste).
//  - semi_admin: demo DBs always; on LIVE only if an admin ticked the grant.
function canEditSectorsHere() {
  if (state.userRole === "admin") return true;
  if (state.userRole === "semi_admin") return !state.isMasterDb || state.canEditLive;
  if (state.userRole === "mod") return !state.isMasterDb;
  return false;
}

// "canCreateSector" = mod can always create sectors (covers copy/paste of
// chặng bay), even on the master database. semi_admin follows canEditSectorsHere().
function canCreateSectorRole() {
  if (state.userRole === "admin" || state.userRole === "mod") return true;
  if (state.userRole === "semi_admin") return canEditSectorsHere();
  return false;
}

/** Friendly guard for UI actions that change existing sectors */
function requireSectorEdit() {
  if (canEditSectorsHere()) return true;
  showToast(state.userRole === "semi_admin"
    ? "Semi admin không được sửa chặng bay ở DB LIVE (cần admin cấp quyền)"
    : "Bạn không có quyền sửa chặng bay ở database này", "warn");
  return false;
}

function applyRoleUI() {
  const isAdmin = isAdminLike();
  const isEditor = isEditorRole();
  const canCreateSector = canCreateSectorRole();
  const canEditSectors = canEditSectorsHere();

  // Show/hide all .admin-only elements (rules CRUD, aircraft/season/maintenance
  // add buttons, user & database management, etc.)
  document.querySelectorAll(".admin-only").forEach(el => {
    el.style.display = isEditor ? "" : "none";
  });

  // Users & Database management stay admin-level only (admin + semi admin),
  // regardless of the selected database or mod's editor status on demo DBs.
  document.querySelectorAll('[data-tab="tabUsers"], [data-tab="tabDatabases"]').forEach(el => {
    el.style.display = isAdmin ? "" : "none";
  });

  // Show/hide toolbar buttons that require write access.
  const el1 = doc("btnAddAircraft");
  if (el1) el1.style.display = isEditor ? "" : "none";
  const el1b = doc("btnDeleteAllAircraft");
  if (el1b) el1b.style.display = (isEditor && canEditSectors) ? "" : "none";   // deletes sectors too
  // "Lưu lịch": admin/semi admin/mod anywhere; viewer only on demo DBs AND only if admin ticked it.
  const canSave = isAdmin || state.userRole === "mod" ||
                  (state.userRole === "viewer" && !state.isMasterDb && state.canSave);
  const elSave = doc("btnSaveFile");
  if (elSave) elSave.style.display = canSave ? "" : "none";
  // "Lưu toàn bộ" (all databases): admin / semi admin.
  const elSaveAll = doc("btnSaveAll");
  if (elSaveAll) elSaveAll.style.display = isAdmin ? "" : "none";
  const elCmp = doc("btnCompare");
  if (elCmp) elCmp.style.display = canSave ? "" : "none";
  const el2 = doc("btnAddSector");
  if (el2) el2.style.display = canCreateSector ? "" : "none";
  const el2b = doc("btnAddChain");
  if (el2b) el2b.style.display = canCreateSector ? "" : "none";
  const el2c = doc("btnImportPattern");
  if (el2c) el2c.style.display = canCreateSector ? "" : "none";
  const el3 = doc("btnClearSchedule");
  if (el3) el3.style.display = (isEditor && canEditSectors) ? "" : "none";
  // Auto-delete (24h) switch for the HUỶ row: editors only
  const elAp = doc("btnAutoPurge");
  if (elAp) elAp.style.display = (isEditor && canEditSectors) ? "" : "none";
}

async function loadReferenceData() {
  const [aircraft, airports, btRules, tatRules, massTAT, seasons, registrations, routeColors, rcEnabledSetting, serviceCodes] = await Promise.all([
    API.getAircraft(),
    API.getAirports(),
    API.getBlockTimeRules(),
    API.getTATRules(),
    API.getMassTAT().catch(() => ({ domestic: 40, international: 60 })),
    API.getSeasons().catch(() => []),
    API.getRegistrations().catch(() => []),
    API.getRouteColors().catch(() => []),
    API.getSetting("route_color_enabled").catch(() => ({ key: "route_color_enabled", value: null })),
    fetch("/api/rules/service-codes").then(r => r.json()).catch(() => []),
  ]);

  state.aircraft = aircraft;

  state.airports = {};
  for (const ap of airports) state.airports[ap.code] = ap;

  state.blockTimeRules = {};
  for (const r of btRules) state.blockTimeRules[`${r.origin}-${r.destination}`] = r;

  state.tatRules = {};
  for (const r of tatRules) state.tatRules[r.station] = r;

  state.massTAT = massTAT;
  state.seasons = seasons;
  state.registrations = registrations;
  state.serviceCodes = serviceCodes;
  populateServiceCodeSelects();

  // Route colors map: "ORIG-DEST" → color (only enabled ones)
  state.routeColors = {};
  for (const rc of routeColors) {
    if (rc.enabled !== false) {
      state.routeColors[`${rc.origin}-${rc.destination}`] = rc.color;
    }
  }
  state.routeColorEnabled = rcEnabledSetting.value === "true";
  doc("chkRouteColorEnabled").checked = state.routeColorEnabled;

  updateSeasonBadge();
}

async function refreshGantt() {
  // Build date strings for all days shown in the ruler
  const datesToFetch = [];
  const baseD = new Date(state.currentDate + "T00:00:00");
  for (let i = 0; i < DAYS_SHOWN; i++) {
    const d = new Date(baseD);
    d.setDate(d.getDate() + i);
    const y = d.getFullYear(), mo = String(d.getMonth()+1).padStart(2,"0"), dy = String(d.getDate()).padStart(2,"0");
    datesToFetch.push(`${y}-${mo}-${dy}`);
  }

  // Previous day (for showing connection from previous day's last sector)
  const prevD = new Date(baseD);
  prevD.setDate(prevD.getDate() - 1);
  const prevDateStr = `${prevD.getFullYear()}-${String(prevD.getMonth()+1).padStart(2,"0")}-${String(prevD.getDate()).padStart(2,"0")}`;

  const endDate = datesToFetch[datesToFetch.length - 1];

  // Fetch sectors (prevDay..endDate) and warnings (day0..endDate) each in a
  // SINGLE batched request, instead of one HTTP round-trip per visible day
  // (previously 2×DAYS_SHOWN+2 requests — the main cause of slow Gantt
  // refreshes after every sector change, especially with more days shown).
  const [periodSectors, warningsPeriod, maintenance] = await Promise.all([
    API.getSectorsPeriod(prevDateStr, endDate).catch(() => []),
    API.getWarningsPeriod(state.currentDate, endDate).catch(() => ({ by_date: {} })),
    API.getMaintenance({ start: state.currentDate, end: endDate }).catch(() => []),
  ]);

  // Split the flat period result back into per-date buckets
  const sectorsByDate = {};
  for (const s of periodSectors) {
    (sectorsByDate[s.flight_date] || (sectorsByDate[s.flight_date] = [])).push(s);
  }
  const sectorsByDay = datesToFetch.map(d => sectorsByDate[d] || []);
  const prevDaySectors = sectorsByDate[prevDateStr] || [];
  const warningsByDay = datesToFetch.map(d => (warningsPeriod.by_date || {})[d] || []);

  // Merge and deduplicate warnings across all days (by sector_id + type)
  const seenWarnings = new Set();
  const mergedWarnings = [];
  for (let i = 0; i < warningsByDay.length; i++) {
    for (const w of warningsByDay[i]) {
      const key = `${w.type}|${w.sector_id || ""}|${w.next_sector_id || ""}`;
      if (!seenWarnings.has(key)) {
        seenWarnings.add(key);
        mergedWarnings.push({ ...w, _date: datesToFetch[i] });
      }
    }
  }

  // Tag each sector with its _dayOffset
  const allSectors = [];
  for (let i = 0; i < datesToFetch.length; i++) {
    for (const s of sectorsByDay[i]) {
      allSectors.push({ ...s, _dayOffset: i });
    }
  }

  // Build prevDayLastSector map: aircraft_id → last sector of previous day
  const prevDayLast = {};
  for (const s of prevDaySectors) {
    if (s.status !== "active") continue;
    const existing = prevDayLast[s.aircraft_id];
    if (!existing || s.arr_utc > existing.arr_utc) {
      prevDayLast[s.aircraft_id] = s;
    }
  }

  state.sectors    = sectorsByDay[0];   // day-0 sectors for clipboard/paste logic
  state.allSectors = allSectors;       // all visible sectors (all days) for drag-drop/lookup
  state.warnings   = mergedWarnings;
  state.maintenance= maintenance;

  gantt.render({
    aircraft      : state.aircraft,
    sectors       : allSectors,
    airports      : state.airports,
    timezone      : state.timezone,
    warnings      : state.warnings,
    maintenance   : state.maintenance,
    currentDate   : state.currentDate,
    prevDayLast   : prevDayLast,
    routeColors   : state.routeColorEnabled ? state.routeColors : null,
  });

  renderWarnings();
}

// ─── Warnings panel ───────────────────────────────────────────────────────────
function renderWarnings() {
  const list  = document.getElementById("warningList");
  const badge = document.getElementById("warningBadge");
  const toggleBadge = document.getElementById("warningBadgeToggle");
  badge.textContent = state.warnings.length;
  toggleBadge.textContent = state.warnings.length;

  if (state.warnings.length === 0) {
    list.innerHTML = '<div class="no-warnings">Không có cảnh báo</div>';
    return;
  }
  list.innerHTML = "";

  if (DAYS_SHOWN > 1) {
    // Group warnings by date
    const grouped = {};
    for (const w of state.warnings) {
      const d = w._date || "unknown";
      if (!grouped[d]) grouped[d] = [];
      grouped[d].push(w);
    }
    // Render each day group with a header
    for (const [date, warnings] of Object.entries(grouped)) {
      const header = document.createElement("div");
      header.className = "warning-day-header";
      header.innerHTML = `<span class="warning-day-label">${date}</span><span class="badge warning-day-badge">${warnings.length}</span>`;
      list.appendChild(header);

      for (const w of warnings) {
        const div = document.createElement("div");
        div.className = "warning-item" + (w.severity === "error" ? " error" : "");
        div.innerHTML = `<div class="w-type">${w.type}</div>${w.message}`;
        div.addEventListener("click", () => highlightSector(w.sector_id));
        list.appendChild(div);
      }
    }
  } else {
    // Single day — flat list (no headers)
    for (const w of state.warnings) {
      const div = document.createElement("div");
      div.className = "warning-item" + (w.severity === "error" ? " error" : "");
      div.innerHTML = `<div class="w-type">${w.type}</div>${w.message}`;
      div.addEventListener("click", () => highlightSector(w.sector_id));
      list.appendChild(div);
    }
  }
}

function highlightSector(sectorId) {
  // Scroll Gantt to bring the sector into view
  const el = document.querySelector(`.sector-block[data-sector-id="${sectorId}"]`);
  if (el) el.scrollIntoView({ behavior: "smooth", inline: "center" });
}

// ─── Season badge ─────────────────────────────────────────────────────────────
function updateSeasonBadge() {
  const badge = doc("seasonBadge");
  const label = doc("seasonLabel");
  const icon  = doc("seasonIcon");
  if (!badge) return;

  const d = state.currentDate;
  const season = state.seasons.find(s => s.start_date <= d && s.end_date >= d);
  state.currentSeason = season || null;

  if (season) {
    label.textContent = season.name;
    icon.className = season.season_type === "summer" ? "fas fa-sun" : "fas fa-snowflake";
    badge.title = `${season.name}: ${season.start_date} → ${season.end_date}`;
  } else {
    label.textContent = "--";
    icon.className = "fas fa-calendar";
    badge.title = "Không có mùa bay được định nghĩa cho ngày này";
  }
}

// ─── Help / user guide modal ──────────────────────────────────────────────────
function _showHelpSection(key) {
  document.querySelectorAll(".help-tab").forEach(t => t.classList.toggle("active", t.dataset.help === key));
  document.querySelectorAll(".help-section").forEach(s => s.classList.toggle("hidden", s.dataset.helpSection !== key));
}

function openHelpModal() {
  const role = state.userRole || "viewer";
  const roleName = { admin: "Admin (Quản trị)", semi_admin: "Semi Admin", mod: "Mod (Điều phối)", viewer: "Viewer (Xem)" }[role] || role;
  const dbNote = role === "mod"
    ? (state.isMasterDb ? " — đang ở DB chính: chỉ được thêm/paste chặng." : " — đang ở DB demo: có quyền chỉnh sửa nội dung.")
    : "";
  doc("helpYourRole").innerHTML = `<i class="fas fa-user-shield"></i> Tài khoản của bạn: <b>${roleName}</b>${dbNote}`;
  _showHelpSection("overview");
  doc("helpModalOverlay").classList.remove("hidden");
}

// ─── Audit log modal ──────────────────────────────────────────────────────────
async function openAuditModal() {
  doc("auditModalOverlay").classList.remove("hidden");
  // History always belongs to the database currently selected in the header
  const cur = (state.databases || []).find(d => d.filename === state.currentDbFilename);
  doc("auditDbName").textContent = cur ? cur.name : (state.currentDbFilename || "");
  await _loadAuditUsers();
  await renderAuditLog();
}

/** Fill the user combobox from the user database (+ names found in this DB's history) */
async function _loadAuditUsers() {
  const sel = doc("auditFilterUser");
  const keep = sel.value;
  let names = [];
  try { names = await fetch("/api/audit/users").then(r => r.json()); } catch {}
  sel.innerHTML = `<option value="">-- Tất cả người dùng --</option>` +
    names.map(n => `<option value="${_escHtml(n)}">${_escHtml(n)}</option>`).join("");
  if (keep && names.includes(keep)) sel.value = keep;
}

const AUDIT_ACTION_LABELS = {
  CREATE:  { label: "Tạo mới",          cls: "audit-act-create" },
  UPDATE:  { label: "Sửa",              cls: "audit-act-update" },
  CANCEL:  { label: "Huỷ → dòng HUỶ",   cls: "audit-act-cancel" },
  RESTORE: { label: "Khôi phục",        cls: "audit-act-restore" },
  DELETE:  { label: "Xoá vĩnh viễn",    cls: "audit-act-delete" },
  PURGE:   { label: "Tự xoá (24h)",     cls: "audit-act-delete" },
  IMPORT:  { label: "Import mẫu",       cls: "audit-act-create" },
  SWAP:    { label: "Đổi line tàu",     cls: "audit-act-update" },
  OPTIMIZE:{ label: "Tối ưu bảo trì",   cls: "audit-act-update" },
};
const AUDIT_ENTITY_LABELS = { sector: "Chặng bay", aircraft: "Tàu bay", maintenance: "Bảo dưỡng" };

function _escHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

async function renderAuditLog() {
  const params = { limit: 500 };
  const entity = doc("auditFilterEntity").value;
  const action = doc("auditFilterAction") ? doc("auditFilterAction").value : "";
  const user   = doc("auditFilterUser") ? doc("auditFilterUser").value.trim() : "";
  const search = doc("auditSearch") ? doc("auditSearch").value.trim().toLowerCase() : "";
  if (entity) params.entity = entity;
  if (action) params.action = action;
  if (user)   params.username = user;

  try {
    let logs = await API.getAuditLog(params);
    if (search) logs = logs.filter(l => (l.detail || "").toLowerCase().includes(search));
    const tbody = doc("auditTableBody");
    tbody.innerHTML = "";
    if (!logs.length) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;color:var(--text-muted)">Không có lịch sử</td></tr>`;
      return;
    }
    tbody.innerHTML = logs.map(log => {
      // Server stores naive UTC timestamps — mark as UTC so the browser converts to local time.
      const raw = String(log.timestamp);
      const ts = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : raw + "Z").toLocaleString("vi-VN");
      const act = AUDIT_ACTION_LABELS[(log.action || "").toUpperCase()] || { label: log.action, cls: "" };
      const ent = AUDIT_ENTITY_LABELS[log.entity] || log.entity || "";
      const detail = _escHtml(log.detail || "");
      return `<tr>
        <td style="white-space:nowrap">${ts}</td>
        <td>${_escHtml(log.username || "—")}</td>
        <td><span class="audit-act ${act.cls}">${_escHtml(act.label)}</span></td>
        <td style="white-space:nowrap">${_escHtml(ent)}${log.entity_id ? " #" + log.entity_id : ""}</td>
        <td style="font-size:11px;color:var(--text-muted);white-space:normal;word-break:break-word">${detail}</td></tr>`;
    }).join("");
  } catch (e) {
    doc("auditTableBody").innerHTML = `<tr><td colspan="5" style="color:var(--danger)">Lỗi: ${_escHtml(e.message)}</td></tr>`;
  }
}

// ─── Maintenance modal ────────────────────────────────────────────────────────
function openMaintenanceModal(block = null) {
  // Populate aircraft select
  const sel = doc("mxAircraft");
  sel.innerHTML = state.aircraft.map(ac =>
    `<option value="${ac.id}">${ac.registration}${ac.name ? " – " + ac.name : ""}</option>`
  ).join("");

  doc("mxId").value        = block ? block.id : "";
  doc("mxLabel").value     = block ? (block.label || "") : "";
  doc("mxStartDate").value = block ? block.start_date : state.currentDate;
  doc("mxEndDate").value   = block ? (block.end_date || state.currentDate) : state.currentDate;
  doc("mxStartTime").value = block ? (block.start_time || "") : "";
  doc("mxEndTime").value   = block ? (block.end_time || "") : "";
  doc("mxColor").value     = block ? (block.color || "#f59e0b") : "#f59e0b";
  if (block) sel.value     = block.aircraft_id;

  doc("maintenanceModalTitle").innerHTML = block
    ? '<i class="fas fa-wrench"></i> Chỉnh sửa bảo dưỡng'
    : '<i class="fas fa-wrench"></i> Thêm bảo dưỡng';

  const delBtn = doc("btnDeleteMaintenance");
  if (block) delBtn.classList.remove("hidden");
  else delBtn.classList.add("hidden");

  doc("maintenanceModalOverlay").classList.remove("hidden");
}

async function saveMaintenance() {
  const id       = doc("mxId").value;
  const acId     = parseInt(doc("mxAircraft").value, 10);
  const label    = doc("mxLabel").value.trim() || "Maintenance";
  const startDate= doc("mxStartDate").value;
  const endDate  = doc("mxEndDate").value;
  const startTime= doc("mxStartTime").value || null;
  const endTime  = doc("mxEndTime").value || null;
  const color    = doc("mxColor").value;

  if (!acId || !startDate || !endDate) {
    alert("Vui lòng điền đầy đủ thông tin bắt buộc."); return;
  }
  if (endDate < startDate) {
    alert("Ngày kết thúc phải sau ngày bắt đầu."); return;
  }

  try {
    const payload = { aircraft_id: acId, label, start_date: startDate, end_date: endDate, start_time: startTime, end_time: endTime, color };
    if (id) await API.updateMaintenance(parseInt(id, 10), payload);
    else    await API.createMaintenance(payload);
    closeModal("maintenanceModalOverlay");
    await refreshView();
  } catch (e) {
    alert("Lỗi: " + e.message);
  }
}

async function deleteMaintenance() {
  const id = doc("mxId").value;
  if (!id) return;
  if (!confirm("Xoá block bảo dưỡng này?")) return;
  try {
    await API.deleteMaintenance(parseInt(id, 10));
    closeModal("maintenanceModalOverlay");
    await refreshView();
  } catch (e) {
    alert("Lỗi: " + e.message);
  }
}

// ─── Season management (inside Rules modal) ────────────────────────────────────
async function renderSeasonTable() {
  const seasons = await API.getSeasons().catch(() => []);
  state.seasons = seasons;
  updateSeasonBadge();

  const isAdmin = isEditorRole();
  const tbody = doc("seasonTableBody");
  tbody.innerHTML = "";
  if (!seasons.length) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;color:var(--text-muted)">Chưa có mùa nào. Dùng "Tải mùa IATA" để tạo tự động.</td></tr>`;
    return;
  }
  for (const s of seasons) {
    const typeLabel = s.season_type === "summer" ? "Hè" : "Đông";
    const typeClass = s.season_type === "summer" ? "tag-domestic" : "tag-intl";
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><strong>${s.name}</strong></td>
      <td>${s.start_date}</td>
      <td>${s.end_date}</td>
      <td><span class="${typeClass}">${typeLabel}</span></td>
      <td class="action-cell">
        <button class="btn btn-secondary btn-sm" onclick="editSeason(${s.id},'${s.name}','${s.season_type}','${s.start_date}','${s.end_date}')">Sửa</button>
        <button class="btn btn-danger btn-sm" onclick="deleteSeason(${s.id})">Xoá</button>
      </td>`;
    tbody.appendChild(tr);
  }
}

function editSeason(id, name, type, start, end) {
  doc("seasonId").value    = id;
  doc("seasonName").value  = name;
  doc("seasonType").value  = type;
  doc("seasonStart").value = start;
  doc("seasonEnd").value   = end;
  doc("seasonFormTitle").textContent = "Chỉnh sửa mùa bay";
  doc("seasonFormModal").classList.remove("hidden");
}

async function deleteSeason(id) {
  if (!confirm("Xoá mùa bay này?")) return;
  await API.deleteSeason(id).catch(e => alert("Lỗi: " + e.message));
  await renderSeasonTable();
}

async function saveSeason() {
  const id    = doc("seasonId").value;
  const name  = doc("seasonName").value.trim();
  const type  = doc("seasonType").value;
  const start = doc("seasonStart").value;
  const end   = doc("seasonEnd").value;
  if (!name || !start || !end) { alert("Điền đầy đủ thông tin"); return; }
  if (end < start) { alert("Ngày kết thúc phải sau ngày bắt đầu"); return; }
  const year = parseInt(start.slice(0, 4), 10);
  const payload = { name, season_type: type, start_date: start, end_date: end, year };
  try {
    if (id) await API.updateSeason(parseInt(id,10), payload);
    else    await API.createSeason(payload);
    doc("seasonFormModal").classList.add("hidden");
    await renderSeasonTable();
  } catch (e) { alert("Lỗi: " + e.message); }
}

async function loadDefaultSeasons() {
  try {
    const defaults = await API.getSeasonDefaults();
    if (!defaults.length) { alert("Không tìm thấy mùa IATA mặc định."); return; }
    // defaults = [{year, summer:{...}, winter:{...}}, ...]
    const items = [];
    for (const d of defaults) {
      if (d.summer) items.push(d.summer);
      if (d.winter) items.push(d.winter);
    }
    if (!confirm(`Tạo ${items.length} mùa IATA? Nếu trùng tên sẽ bỏ qua.`)) return;
    let created = 0;
    for (const s of items) {
      try {
        await API.createSeason(s);
        created++;
      } catch { /* skip duplicates */ }
    }
    alert(`Đã tạo ${created} mùa IATA.`);
    await renderSeasonTable();
  } catch (e) { alert("Lỗi: " + e.message); }
}

// ─── Date navigation ─────────────────────────────────────────────────────────
function updateDateLabel() {
  const d = new Date(state.currentDate + "T00:00:00");
  if (state.viewMode === "day") {
    document.getElementById("dateLabel").textContent =
      d.toLocaleDateString("vi-VN", { weekday: "long", day: "2-digit", month: "2-digit", year: "numeric" });
  } else if (state.viewMode === "week") {
    const weekDates = getWeekDates(state.currentDate);
    const first = weekDates[0];
    const last  = weekDates[6];
    document.getElementById("dateLabel").textContent =
      `${first.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit" })} – ${last.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit", year: "numeric" })}`;
  } else {
    document.getElementById("dateLabel").textContent =
      d.toLocaleDateString("vi-VN", { month: "long", year: "numeric" });
  }
}

function navigateDate(delta) {
  const d = new Date(state.currentDate + "T00:00:00");
  if (state.viewMode === "day")   d.setDate(d.getDate() + delta);
  else if (state.viewMode === "week")  d.setDate(d.getDate() + delta * 7);
  else if (state.viewMode === "month") d.setMonth(d.getMonth() + delta);
  // Use local date parts to avoid UTC offset shifting the day
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const dy = String(d.getDate()).padStart(2, "0");
  state.currentDate = `${y}-${mo}-${dy}`;
  document.getElementById("currentDate").value = state.currentDate;
  updateDateLabel();
  updateSeasonBadge();
  refreshView();
}

// ─── View mode switching ──────────────────────────────────────────────────────
function setViewMode(mode) {
  state.viewMode = mode;

  // Toggle panel visibility
  doc("ganttWrapper").classList.toggle("hidden", mode !== "day");
  doc("weekView").classList.toggle("hidden",  mode !== "week");
  doc("monthView").classList.toggle("hidden", mode !== "month");

  // Days-shown selector only relevant in day view
  const daysCtrl = doc("daysShownCtrl");
  if (daysCtrl) daysCtrl.style.display = mode === "day" ? "" : "none";

  // Toggle button active state
  ["day", "week", "month"].forEach(m => {
    doc(`btnView${m.charAt(0).toUpperCase() + m.slice(1)}`).classList.toggle("active", m === mode);
  });

  updateDateLabel();
  refreshView();
}

async function refreshView() {
  if (state.viewMode === "day") {
    await refreshGantt();
  } else if (state.viewMode === "week") {
    await refreshWeekView();
  } else if (state.viewMode === "month") {
    await refreshMonthView();
  }
}

// ─── Week helpers ─────────────────────────────────────────────────────────────
function getWeekDates(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  // Start from Monday
  const dow = (d.getDay() + 6) % 7;  // Mon=0 ... Sun=6
  const monday = new Date(d);
  monday.setDate(d.getDate() - dow);
  return Array.from({ length: 7 }, (_, i) => {
    const day = new Date(monday);
    day.setDate(monday.getDate() + i);
    return day;
  });
}

function dateToStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// ─── Week view renderer ───────────────────────────────────────────────────────
async function refreshWeekView() {
  const weekDates = getWeekDates(state.currentDate);
  const start = dateToStr(weekDates[0]);
  const end   = dateToStr(weekDates[6]);
  const today = todayStr();

  // Fetch sectors, maintenance, and notes for the week
  const [sectors, maintenance, notes] = await Promise.all([
    API.getSectorsPeriod(start, end),
    API.getMaintenance({ start, end }).catch(() => []),
    API.getNotes({ start, end }).catch(() => []),
  ]);

  // Index maintenance by aircraft_id
  const mxByAc = {};
  for (const mx of maintenance) {
    if (!mxByAc[mx.aircraft_id]) mxByAc[mx.aircraft_id] = [];
    mxByAc[mx.aircraft_id].push(mx);
  }

  // Index notes by date (expand range notes across all days they span)
  const notesByDate = {};
  for (const n of notes) {
    const endDate = n.note_end_date || n.note_date;
    let cur = new Date(n.note_date + "T00:00:00");
    const last = new Date(endDate + "T00:00:00");
    while (cur <= last) {
      const ds2 = dateToStr(cur);
      if (!notesByDate[ds2]) notesByDate[ds2] = [];
      notesByDate[ds2].push(n);
      cur.setDate(cur.getDate() + 1);
    }
  }

  const grid = doc("weekGrid");
  grid.innerHTML = "";

  const DOW_NAMES = ["Thứ 2", "Thứ 3", "Thứ 4", "Thứ 5", "Thứ 6", "Thứ 7", "CN"];

  // Header row: empty label + 7 day headers
  const emptyHdr = document.createElement("div");
  emptyHdr.className = "week-header-cell";
  emptyHdr.textContent = "Tàu";
  grid.appendChild(emptyHdr);

  weekDates.forEach((d, i) => {
    const cell = document.createElement("div");
    cell.className = "week-header-cell" + (dateToStr(d) === today ? " today" : "");
    cell.innerHTML = `
      <div style="font-size:11px;color:var(--text-muted)">${DOW_NAMES[i]}</div>
      <div class="wh-date">${d.getDate()}</div>
      <div style="font-size:10px;color:var(--text-muted)">${d.toLocaleDateString("vi-VN",{month:"short"})}</div>
    `;
    // Day header notes chips
    const dayNotes = notesByDate[dateToStr(d)] || [];
    for (const note of dayNotes) {
      const chip = document.createElement("div");
      chip.className = "week-note-chip";
      if (note.note_end_date && note.note_end_date !== note.note_date) chip.classList.add("note-range");
      chip.style.background = (note.color || "#3b82f6") + "cc";
      chip.style.borderLeft = `3px solid ${note.color || "#3b82f6"}`;
      const timePrefix = note.start_time ? `${note.start_time} ` : "";
      chip.textContent = timePrefix + note.content;
      const dateInfo = note.note_end_date && note.note_end_date !== note.note_date
        ? `\n${note.note_date} → ${note.note_end_date}` : "";
      chip.title = note.content + (note.start_time ? `\n${note.start_time}–${note.end_time || ""}` : "") + dateInfo;
      chip.addEventListener("click", e => {
        e.stopPropagation();
        openNoteModal(note, dateToStr(d));
      });
      cell.appendChild(chip);
    }
    cell.addEventListener("click", () => {
      state.currentDate = dateToStr(d);
      doc("currentDate").value = state.currentDate;
      setViewMode("day");
    });
    grid.appendChild(cell);
  });

  // One row per aircraft
  for (const ac of state.aircraft) {
    // Label
    const lbl = document.createElement("div");
    lbl.className = "week-ac-label";
    lbl.textContent = ac.registration;
    grid.appendChild(lbl);

    // 7 day cells
    weekDates.forEach(d => {
      const ds = dateToStr(d);
      const cell = document.createElement("div");
      cell.className = "week-cell" + (ds === today ? " today-col" : "");
      cell.addEventListener("click", () => {
        state.currentDate = ds;
        doc("currentDate").value = ds;
        setViewMode("day");
      });

      // Maintenance bars for this aircraft on this day
      const acMx = (mxByAc[ac.id] || []).filter(mx => mx.start_date <= ds && mx.end_date >= ds);
      for (const mx of acMx) {
        const bar = document.createElement("div");
        bar.className = "week-mx-bar";
        bar.style.background = (mx.color || "#f59e0b") + "33";
        bar.style.borderLeft = `3px solid ${mx.color || "#f59e0b"}`;
        bar.textContent = mx.label || "MX";
        bar.title = `Bảo dưỡng: ${mx.label || "Maintenance"} (${mx.start_date}→${mx.end_date})`;
        if (isEditorRole()) {
          bar.addEventListener("click", e => {
            e.stopPropagation();
            openMaintenanceModal(mx);
          });
        }
        cell.appendChild(bar);
      }

      const daySectors = sectors.filter(s => s.aircraft_id === ac.id && s.flight_date === ds && s.status === "active");
      if (daySectors.length === 0) {
        // Empty
      } else {
        const sorted = [...daySectors].sort((a, b) => a.dep_utc.localeCompare(b.dep_utc));
        for (const s of sorted) {
          const pill = document.createElement("div");
          pill.className = "week-sector-pill";
          const depDisp = state.timezone === "LCT"
            ? applyTZDisplay(s.dep_utc, s.origin)
            : s.dep_utc;
          const sColor = routeColorFromSector(s);
          pill.style.borderLeft = `4px solid ${sColor}`;
          pill.style.background = sColor;
          const pillTxt = getContrastColor(sColor);
          pill.style.color = pillTxt;
          pill.style.textShadow = pillTxt === "#000"
            ? "0 1px 2px rgba(255,255,255,0.3)"
            : "0 1px 2px rgba(0,0,0,0.5)";
          pill.textContent = `${s.origin}→${s.destination} ${depDisp}`;
          pill.title = `${s.origin}→${s.destination}  ${s.dep_utc}–${s.arr_utc} UTC${s.flight_number ? "  " + s.flight_number : ""}`;
          pill.addEventListener("click", e => {
            e.stopPropagation();
            // Navigate to that day and open sector
            state.currentDate = ds;
            doc("currentDate").value = ds;
            setViewMode("day");
          });
          cell.appendChild(pill);
        }
      }
      grid.appendChild(cell);
    });
  }

  grid.style.gridTemplateColumns = `var(--label-w) repeat(7, 1fr)`;
  updateDateLabel();
}

// ─── Month view renderer ──────────────────────────────────────────────────
async function refreshMonthView() {
  const d     = new Date(state.currentDate + "T00:00:00");
  const year  = d.getFullYear();
  const month = d.getMonth();
  const today = todayStr();

  // First day of month, last day
  const firstDay = new Date(year, month, 1);
  const lastDay  = new Date(year, month + 1, 0);

  // Pad to Monday start
  const startPad = (firstDay.getDay() + 6) % 7;  // Mon=0
  const totalCells = startPad + lastDay.getDate();
  const rows = Math.ceil(totalCells / 7);

  const calStart = new Date(firstDay);
  calStart.setDate(calStart.getDate() - startPad);
  const calEnd   = new Date(calStart);
  calEnd.setDate(calStart.getDate() + rows * 7 - 1);

  const startStr = dateToStr(calStart);
  const endStr   = dateToStr(calEnd);
  const monthStr = `${year}-${String(month+1).padStart(2,"0")}`;

  // Fetch maintenance blocks + notes + sectors for this month range
  const [maintenance, notes, periodSectors] = await Promise.all([
    API.getMaintenance({ start: startStr, end: endStr }).catch(() => []),
    API.getNotes({ month: monthStr }).catch(() => []),
    API.getSectorsPeriod(startStr, endStr).catch(() => []),
  ]);

  // Active sectors grouped by date (for the per-day flight badge/popover)
  const sectorsByDate = {};
  for (const s of periodSectors) {
    if (s.status !== "active") continue;
    (sectorsByDate[s.flight_date] || (sectorsByDate[s.flight_date] = [])).push(s);
  }
  const acRegById = {};
  for (const ac of state.aircraft) acRegById[ac.id] = ac.registration;

  // Index maintenance by aircraft_id
  const mxByAc = {};
  for (const mx of maintenance) {
    if (!mxByAc[mx.aircraft_id]) mxByAc[mx.aircraft_id] = [];
    mxByAc[mx.aircraft_id].push(mx);
  }

  // Index notes by date (expand range notes across all days they span)
  const notesByDate = {};
  for (const n of notes) {
    const endDate = n.note_end_date || n.note_date;
    let cur = new Date(n.note_date + "T00:00:00");
    const last = new Date(endDate + "T00:00:00");
    while (cur <= last) {
      const ds2 = dateToStr(cur);
      if (!notesByDate[ds2]) notesByDate[ds2] = [];
      notesByDate[ds2].push(n);
      cur.setDate(cur.getDate() + 1);
    }
  }

  const grid = doc("monthGrid");
  grid.innerHTML = "";

  const DOW_NAMES = ["Th 2", "Th 3", "Th 4", "Th 5", "Th 6", "Th 7", "CN"];
  DOW_NAMES.forEach(name => {
    const hdr = document.createElement("div");
    hdr.className = "month-dow-header";
    hdr.textContent = name;
    grid.appendChild(hdr);
  });

  // Calendar cells
  for (let i = 0; i < rows * 7; i++) {
    const cellDate = new Date(calStart);
    cellDate.setDate(calStart.getDate() + i);
    const ds = dateToStr(cellDate);
    const isThisMonth = cellDate.getMonth() === month;

    const cell = document.createElement("div");
    cell.className = "month-day" +
      (!isThisMonth ? " other-month" : "") +
      (ds === today ? " is-today" : "");

    const numDiv = document.createElement("div");
    numDiv.className = "month-day-num";
    numDiv.textContent = cellDate.getDate();
    cell.appendChild(numDiv);

    // Flight badge: only on days that have flights; click → popover with the list
    const daySectors = sectorsByDate[ds] || [];
    if (daySectors.length > 0) {
      const badge = document.createElement("div");
      badge.className = "month-flight-badge";
      badge.innerHTML = `<i class="fas fa-plane"></i> ${daySectors.length} chặng`;
      badge.title = "Bấm để xem danh sách chặng bay";
      badge.addEventListener("click", e => {
        e.stopPropagation();
        showMonthFlightsPopover(badge, ds, daySectors, acRegById);
      });
      cell.appendChild(badge);
    }

    // Maintenance bars: one bar per aircraft that has active maintenance this day
    const mxBarsDiv = document.createElement("div");
    mxBarsDiv.className = "month-mx-bars";
    for (const ac of state.aircraft) {
      const acMx = (mxByAc[ac.id] || []).filter(mx => mx.start_date <= ds && mx.end_date >= ds);
      for (const mx of acMx) {
        const bar = document.createElement("div");
        bar.className = "month-mx-bar";
        bar.style.background = (mx.color || "#f59e0b") + "cc";
        bar.style.borderLeft  = `3px solid ${mx.color || "#f59e0b"}`;
        bar.title = `${ac.registration}: ${mx.label || "Maintenance"} (${mx.start_date}→${mx.end_date})`;
        bar.textContent = `${ac.registration} – ${mx.label || "MX"}`;
        if (isEditorRole()) {
          bar.addEventListener("click", e => {
            e.stopPropagation();
            openMaintenanceModal(mx);
          });
        }
        mxBarsDiv.appendChild(bar);
      }
    }
    if (mxBarsDiv.children.length > 0) cell.appendChild(mxBarsDiv);

    // Notes chips
    const dayNotes = notesByDate[ds] || [];
    for (const note of dayNotes) {
      const chip = document.createElement("div");
      chip.className = "month-note-chip";
      if (note.note_end_date && note.note_end_date !== note.note_date) chip.classList.add("note-range");
      chip.style.background = (note.color || "#3b82f6") + "cc";
      chip.style.borderLeft  = `3px solid ${note.color || "#3b82f6"}`;
      const timePrefix = note.start_time ? `${note.start_time} ` : "";
      chip.textContent = timePrefix + note.content;
      const dateInfo = note.note_end_date && note.note_end_date !== note.note_date
        ? `\n${note.note_date} → ${note.note_end_date}` : "";
      chip.title = note.content + (note.start_time ? `\n${note.start_time}–${note.end_time || ""}` : "") + dateInfo;
      chip.addEventListener("click", e => {
        e.stopPropagation();
        openNoteModal(note, ds);
      });
      cell.appendChild(chip);
    }

    // Add note button (always visible)
    const addNoteBtn = document.createElement("div");
    addNoteBtn.className = "month-add-note";
    addNoteBtn.innerHTML = `<i class="fas fa-plus"></i>`;
    addNoteBtn.title = "Thêm ghi chú";
    addNoteBtn.addEventListener("click", e => {
      e.stopPropagation();
      openNoteModal(null, ds);
    });
    cell.appendChild(addNoteBtn);

    cell.addEventListener("click", () => {
      state.currentDate = ds;
      doc("currentDate").value = ds;
      setViewMode("day");
    });

    grid.appendChild(cell);
  }

  updateDateLabel();
}

// ─── Month view: per-day flight list popover ─────────────────────────────────
function closeMonthFlightsPopover() {
  const old = doc("monthFlightsPopover");
  if (old) old.remove();
}

function showMonthFlightsPopover(anchor, ds, sectors, acRegById) {
  const wasOpenForSame = doc("monthFlightsPopover") && doc("monthFlightsPopover").dataset.date === ds;
  closeMonthFlightsPopover();
  if (wasOpenForSame) return;   // second click on the same badge toggles it closed

  const useLCT = state.timezone === "LCT";
  const tzLabel = useLCT ? "LCT" : "UTC";
  const sorted = [...sectors].sort((a, b) =>
    (acRegById[a.aircraft_id] || "").localeCompare(acRegById[b.aircraft_id] || "") ||
    (a.dep_utc || "").localeCompare(b.dep_utc || ""));
  const t = (hhmm, code) => useLCT ? applyTZDisplay(hhmm, code) : hhmm;

  const rows = sorted.map(s => `<tr data-sid="${s.id}">
      <td>${_escHtml(acRegById[s.aircraft_id] || "?")}</td>
      <td>${_escHtml(s.flight_number || "—")}</td>
      <td>${_escHtml(s.origin)}→${_escHtml(s.destination)}</td>
      <td>${t(s.dep_utc, s.origin)}–${t(s.arr_utc, s.destination)}</td>
      <td>${_escHtml(s.service_code || "J")}</td></tr>`).join("");

  const pop = document.createElement("div");
  pop.id = "monthFlightsPopover";
  pop.className = "month-flights-popover";
  pop.dataset.date = ds;
  pop.innerHTML = `
    <div class="mfp-head">
      <b>${ds}</b> — ${sorted.length} chặng bay <span class="mfp-tz">(${tzLabel})</span>
      <button class="mfp-close" title="Đóng">&times;</button>
    </div>
    <div class="mfp-body"><table>
      <thead><tr><th>Tàu</th><th>Số hiệu</th><th>Chặng</th><th>Giờ</th><th>SVC</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    <div class="mfp-foot"><button class="btn btn-secondary btn-sm" id="mfpOpenDay"><i class="fas fa-calendar-day"></i> Mở ngày này</button></div>`;
  document.body.appendChild(pop);

  // Position next to the badge, kept inside the viewport
  const r = anchor.getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  let left = r.left;
  let top = r.bottom + 4;
  if (left + pw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - pw - 8);
  if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 4);
  pop.style.left = left + "px";
  pop.style.top = top + "px";

  pop.addEventListener("click", e => e.stopPropagation());
  pop.querySelector(".mfp-close").addEventListener("click", closeMonthFlightsPopover);
  pop.querySelector("#mfpOpenDay").addEventListener("click", () => {
    closeMonthFlightsPopover();
    state.currentDate = ds;
    doc("currentDate").value = ds;
    setViewMode("day");
  });
}

document.addEventListener("click", closeMonthFlightsPopover);
document.addEventListener("keydown", e => { if (e.key === "Escape") closeMonthFlightsPopover(); });

// ─── Display helpers (used by week/month views) ───────────────────────────────
function applyTZDisplay(utcTime, airportCode) {
  const ap = state.airports[airportCode];
  const offset = ap ? ap.timezone_offset : 7;
  return applyTZ(utcTime, offset);
}

// Simple route color (shared with gantt.js palette)
const _PALETTE = [
  "#2563eb","#16a34a","#d97706","#9333ea","#0891b2",
  "#be123c","#0f766e","#b45309","#1d4ed8","#15803d",
  "#0369a1","#7c3aed","#b91c1c","#047857","#92400e",
];
function _hashRouteColor(origin, dest) {
  const key = [origin, dest].sort().join("");
  let h = 0;
  for (const c of key) h = (Math.imul(31, h) + c.charCodeAt(0)) | 0;
  return _PALETTE[Math.abs(h) % _PALETTE.length];
}
function routeColorFromSector(s) {
  // When route coloring is enabled, route color takes top priority
  if (state.routeColorEnabled) {
    const rc = state.routeColors[`${s.origin}-${s.destination}`];
    if (rc) return rc;
  }
  // Per-sector color override
  if (s.color) return s.color;
  // Per-aircraft/line color
  const ac = state.aircraft.find(a => a.id === s.aircraft_id);
  if (ac && ac.color) return ac.color;
  // Hash fallback
  return _hashRouteColor(s.origin, s.destination);
}

// ─── Sector modal ─────────────────────────────────────────────────────────────

/** Default SVC (service code) for a given aircraft, taken from its linked
 * Registration's "SVC mặc định" (Rules → Registration). Falls back to "J". */
function getDefaultSvcForAircraft(acId) {
  const ac = state.aircraft.find(a => a.id === acId);
  if (!ac || !ac.registration_id) return "J";
  const reg = (state.registrations || []).find(r => r.id === ac.registration_id);
  return (reg && reg.default_svc) || "J";
}

function openSectorModal(sector = null) {
  const modal  = document.getElementById("sectorModalOverlay");
  const title  = document.getElementById("sectorModalTitle");
  const acSel  = document.getElementById("sectorAircraftId");

  // Populate aircraft select
  acSel.innerHTML = state.aircraft.map(ac =>
    `<option value="${ac.id}">${ac.registration}${ac.name ? " – " + ac.name : ""}</option>`
  ).join("");

  document.getElementById("sectorId").value       = sector ? sector.id : "";
  document.getElementById("sectorDate").value     = sector ? sector.flight_date : state.currentDate;
  document.getElementById("sectorOrigin").value   = sector ? sector.origin  : "";
  document.getElementById("sectorDest").value     = sector ? sector.destination : "";
  // Pre-fill flight number: strip VU prefix for the number-only field
  const rawFN = sector ? (sector.flight_number || "") : "";
  const fnDigits = rawFN.toUpperCase().startsWith("VU") ? rawFN.slice(2) : rawFN;
  document.getElementById("sectorFlightNum").value = fnDigits;
  document.getElementById("sectorWarningBox").classList.add("hidden");
  document.getElementById("sectorWarningBox").textContent = "";

  // Service code (SVC) select
  const svcSel = document.getElementById("sectorServiceCode");
  if (svcSel) {
    svcSel.innerHTML = (state.serviceCodes || []).map(sc =>
      `<option value="${sc.code}">${sc.code} - ${sc.status}</option>`
    ).join("") || `<option value="J">J - Regular</option>`;
    svcSel.value = sector
      ? (sector.service_code || "J")
      : getDefaultSvcForAircraft(parseInt(acSel.value, 10));
  }

  // Repeat panel — only available when adding a new sector
  const repeatMode = document.getElementById("sectorRepeatMode");
  const repeatPanel = document.getElementById("sectorRepeatPanel");
  const repeatToggleRow = document.getElementById("sectorRepeatToggleRow");
  if (sector) {
    // Editing existing: hide repeat controls entirely
    repeatToggleRow.classList.add("hidden");
    repeatPanel.classList.add("hidden");
    repeatMode.checked = false;
  } else {
    // New sector: show toggle, hide panel, pre-fill date range from current date
    repeatToggleRow.classList.remove("hidden");
    repeatMode.checked = false;
    repeatPanel.classList.add("hidden");
    document.getElementById("sectorDateFrom").value = state.currentDate;
    document.getElementById("sectorDateTo").value   = state.currentDate;
    // Reset DOW checkboxes to all checked
    document.querySelectorAll(".dow-cb").forEach(cb => { cb.checked = true; });
  }

  // Color picker — use sector color, or aircraft color, or default
  const sectorColorEl = doc("sectorColor");
  if (sector && sector.color) {
    sectorColorEl.value = sector.color;
    sectorColorEl.dataset.hasColor = "1";
  } else {
    // Default to aircraft color if available
    const acId = sector ? sector.aircraft_id : parseInt(acSel.value, 10);
    const ac = state.aircraft.find(a => a.id === acId);
    sectorColorEl.value = (ac && ac.color) ? ac.color : "#2563eb";
    sectorColorEl.dataset.hasColor = "0";
  }

  // Reset to UTC first so setSectorModalTZ can convert correctly
  sectorModalTZ = "UTC";

  if (sector) {
    acSel.value = sector.aircraft_id;
    // Always populate as UTC, then let setSectorModalTZ convert if needed
    document.getElementById("sectorDep").value = sector.dep_utc;
    document.getElementById("sectorArr").value = sector.arr_utc;
    const bt = blockMin(sector.dep_utc, sector.arr_utc);
    document.getElementById("sectorBlockTime").value = bt > 0 ? minToTime(bt) : "";
    title.textContent = "Chỉnh sửa chặng bay";
  } else {
    document.getElementById("sectorDep").value = "";
    document.getElementById("sectorArr").value = "";
    document.getElementById("sectorBlockTime").value = "";
    title.textContent = "Thêm chặng bay";
  }

  // Always default to UTC when opening the sector modal (UTC is the base)
  setSectorModalTZ("UTC");

  modal.classList.remove("hidden");
}

// Auto-fill arrival based on block time rule or entered block time
function autoFillArr() {
  const dep  = document.getElementById("sectorDep").value;
  const orig = document.getElementById("sectorOrigin").value.toUpperCase();
  const dest = document.getElementById("sectorDest").value.toUpperCase();
  const btInput = document.getElementById("sectorBlockTime").value;

  if (!dep) { updateTimeHints(); return; }

  // Convert dep to UTC for rule lookup (rules always stored in UTC)
  const depUTC = sectorModalTZ === "LCT" ? applyTZ(dep, -getOriginOffset()) : dep;

  let btMin = btInput ? timeToMin(btInput) : 0;
  const ruleKey = `${orig}-${dest}`;
  const rule = state.blockTimeRules[ruleKey];

  if (!btMin && rule) {
    btMin = rule.block_time_minutes;
    document.getElementById("sectorBlockTime").value = minToTime(btMin);
  }

  if (btMin > 0) {
    const arrUTC  = minToTime(timeToMin(depUTC) + btMin);
    const arrDisp = sectorModalTZ === "LCT" ? applyTZ(arrUTC, getDestOffset()) : arrUTC;
    document.getElementById("sectorArr").value = arrDisp;
  }

  // Warn if arr differs from rule (compare in UTC)
  if (rule && doc("sectorArr").value) {
    const arrVal   = doc("sectorArr").value;
    const arrUTC2  = sectorModalTZ === "LCT" ? applyTZ(arrVal, -getDestOffset()) : arrVal;
    const enteredBT = blockMin(depUTC, arrUTC2);
    const diff = enteredBT - rule.block_time_minutes;
    if (diff !== 0) {
      const box = document.getElementById("sectorWarningBox");
      box.classList.remove("hidden");
      box.textContent = `⚠ Block time nhập ${Math.abs(diff)} phút ${diff > 0 ? "dài hơn" : "ngắn hơn"} kế hoạch ` +
                        `(${minToTime(enteredBT)} vs ${minToTime(rule.block_time_minutes)})`;
    } else {
      document.getElementById("sectorWarningBox").classList.add("hidden");
    }
  }
  updateTimeHints();
}

function doc(id) { return document.getElementById(id); }

// ─── Sector modal TZ helpers ─────────────────────────────────────────────────
function getOriginOffset() {
  const ap = state.airports[(doc("sectorOrigin").value || "").toUpperCase().trim()];
  return ap ? ap.timezone_offset : 7;
}

function getDestOffset() {
  const ap = state.airports[(doc("sectorDest").value || "").toUpperCase().trim()];
  return ap ? ap.timezone_offset : 7;
}

function setSectorModalTZ(tz) {
  // Convert existing dep/arr inputs to the new timezone before switching
  const prevDep = doc("sectorDep").value;
  const prevArr = doc("sectorArr").value;

  if (prevDep && prevDep !== sectorModalTZ) {
    if (tz === "LCT" && sectorModalTZ === "UTC") {
      // UTC → LCT
      doc("sectorDep").value = applyTZ(prevDep, getOriginOffset());
      if (prevArr) doc("sectorArr").value = applyTZ(prevArr, getDestOffset());
    } else if (tz === "UTC" && sectorModalTZ === "LCT") {
      // LCT → UTC
      doc("sectorDep").value = applyTZ(prevDep, -getOriginOffset());
      if (prevArr) doc("sectorArr").value = applyTZ(prevArr, -getDestOffset());
    }
  }

  sectorModalTZ = tz;
  doc("sectorTZUtc").classList.toggle("active", tz === "UTC");
  doc("sectorTZLct").classList.toggle("active", tz === "LCT");
  doc("sectorDepLabel").textContent = tz === "UTC" ? "Gi\u1EDD c\u1EA5t c\u00E1nh (UTC) *" : "Gi\u1EDD c\u1EA5t c\u00E1nh (LCT) *";
  doc("sectorArrLabel").textContent = tz === "UTC" ? "Gi\u1EDD h\u1EA1 c\u00E1nh (UTC)" : "Gi\u1EDD h\u1EA1 c\u00E1nh (LCT)";
  updateTimeHints();
}

function updateTimeHints() {
  const dep = doc("sectorDep").value;
  const arr = doc("sectorArr").value;
  const depHint = doc("sectorDepHint");
  const arrHint = doc("sectorArrHint");

  if (!dep) { depHint.textContent = ""; arrHint.textContent = ""; return; }

  if (sectorModalTZ === "UTC") {
    const depOff = getOriginOffset();
    const arrOff = getDestOffset();
    depHint.textContent = `= ${applyTZ(dep, depOff)} LCT (+${depOff}h)`;
    if (arr) {
      const bt = blockMin(dep, arr);
      arrHint.textContent = `= ${applyTZ(arr, arrOff)} LCT (+${arrOff}h) \u2502 Block: ${bt} ph\u00fat`;
    } else {
      arrHint.textContent = "";
    }
  } else {
    const depOff = getOriginOffset();
    const arrOff = getDestOffset();
    const depUTC = applyTZ(dep, -depOff);
    depHint.textContent = `= ${depUTC} UTC`;
    if (arr) {
      const arrUTC = applyTZ(arr, -arrOff);
      const bt = blockMin(depUTC, arrUTC);
      arrHint.textContent = `= ${arrUTC} UTC \u2502 Block: ${bt} ph\u00fat`;
    } else {
      arrHint.textContent = "";
    }
  }
}

async function saveSector() {
  const id       = doc("sectorId").value;
  if (id ? !requireSectorEdit() : !canCreateSectorRole()) { if (!id) showToast("Bạn không có quyền thêm chặng bay ở database này", "warn"); return; }
  const acId     = parseInt(doc("sectorAircraftId").value, 10);
  const date     = doc("sectorDate").value;
  const origin   = doc("sectorOrigin").value.toUpperCase().trim();
  const dest     = doc("sectorDest").value.toUpperCase().trim();
  let   dep      = doc("sectorDep").value;
  let   arr      = doc("sectorArr").value;
  const fnRaw   = doc("sectorFlightNum").value.trim();
  const fn       = fnRaw ? ("VU" + fnRaw.toUpperCase()) : null;
  const serviceCode = doc("sectorServiceCode") ? (doc("sectorServiceCode").value || "J") : "J";

  if (!acId || !origin || !dest || !dep || !arr) {
    alert("Vui l\u00F2ng \u0111i\u1EC1n \u0111\u1EA7y \u0111\u1EE7 th\u00F4ng tin b\u1EAFt bu\u1ED9c."); return;
  }

  // If modal is in LCT mode, convert times back to UTC before saving
  if (sectorModalTZ === "LCT") {
    dep = applyTZ(dep, -getOriginOffset());
    arr = applyTZ(arr, -getDestOffset());
  }

  const sectorColor = doc("sectorColor").dataset.hasColor === "1" ? doc("sectorColor").value : null;

  // ── Overlap check (frontend) ──────────────────────────────────────────
  const editId = id ? parseInt(id, 10) : null;
  if (_checkSectorOverlap(acId, date, dep, arr, editId)) {
    alert("Chặng bay bị trùng thời gian với chặng khác trên cùng tàu bay. Không thể lưu.");
    return;
  }

  try {
    if (id) {
      // ── Edit existing sector ────────────────────────────────────────
      if (!date) { alert("Vui lòng chọn ngày bay."); return; }
      const payload = { aircraft_id: acId, flight_date: date, origin, destination: dest,
                        dep_utc: dep, arr_utc: arr, flight_number: fn, color: sectorColor,
                        service_code: serviceCode };
      const prev = state.sectors.find(s => s.id === parseInt(id, 10))
                 || (state.allSectors && state.allSectors.find(s => s.id === parseInt(id, 10)));
      const updated = await API.updateSector(parseInt(id, 10), payload);
      history.push({
        label: `Edit sector ${origin}→${dest}`,
        undo: async () => { await API.updateSector(updated.id, prev); await refreshGantt(); },
        redo: async () => { await API.updateSector(updated.id, payload); await refreshGantt(); },
      });
      closeModal("sectorModalOverlay");
      await refreshGantt();
    } else {
      // ── New sector(s) ───────────────────────────────────────────────
      const repeatMode = doc("sectorRepeatMode").checked;

      if (repeatMode) {
        // Date-range + DOW repeat
        const dateFrom = doc("sectorDateFrom").value;
        const dateTo   = doc("sectorDateTo").value;
        if (!dateFrom || !dateTo) { alert("Vui lòng chọn khoảng ngày."); return; }
        if (dateTo < dateFrom)    { alert("Ngày kết thúc phải sau ngày bắt đầu."); return; }

        const selectedDOWs = new Set(
          [...document.querySelectorAll(".dow-cb:checked")].map(cb => parseInt(cb.value, 10))
        );
        if (selectedDOWs.size === 0) { alert("Chọn ít nhất một ngày trong tuần."); return; }

        // Iterate through date range
        const createdIds = [];
        let cur = new Date(dateFrom + "T00:00:00");
        const end = new Date(dateTo   + "T00:00:00");
        while (cur <= end) {
          const dow = cur.getDay();  // 0=Sun, 1=Mon, ..., 6=Sat
          if (selectedDOWs.has(dow)) {
            const flightDate = dateToStr(cur);
            const payload = { aircraft_id: acId, flight_date: flightDate, origin, destination: dest,
                              dep_utc: dep, arr_utc: arr, flight_number: fn, color: sectorColor,
                              service_code: serviceCode };
            try {
              const created = await API.createSector(payload);
              createdIds.push(created.id);
            } catch (e) {
              console.warn(`Skip ${flightDate}:`, e.message);
            }
          }
          cur.setDate(cur.getDate() + 1);
        }

        if (createdIds.length === 0) {
          showToast("Không có ngày nào phù hợp trong khoảng đã chọn.", "warn");
          return;
        }

        history.push({
          label: `Add ${createdIds.length} sectors ${origin}→${dest}`,
          undo: async () => {
            for (const sid of createdIds) { try { await API.deleteSector(sid); } catch {} }
            await refreshGantt();
          },
          redo: async () => {
            // best-effort redo
            let cur2 = new Date(dateFrom + "T00:00:00");
            const end2 = new Date(dateTo + "T00:00:00");
            while (cur2 <= end2) {
              if (selectedDOWs.has(cur2.getDay())) {
                const fd = dateToStr(cur2);
                try { await API.createSector({ aircraft_id: acId, flight_date: fd, origin, destination: dest, dep_utc: dep, arr_utc: arr, flight_number: fn, color: sectorColor, service_code: serviceCode }); } catch {}
              }
              cur2.setDate(cur2.getDate() + 1);
            }
            await refreshGantt();
          },
        });

        showToast(`Đã tạo ${createdIds.length} chặng bay ${origin}→${dest}.`, "success");
        closeModal("sectorModalOverlay");
        await refreshGantt();
      } else {
        // Single sector
        if (!date) { alert("Vui lòng chọn ngày bay."); return; }
        const payload = { aircraft_id: acId, flight_date: date, origin, destination: dest,
                          dep_utc: dep, arr_utc: arr, flight_number: fn, color: sectorColor,
                          service_code: serviceCode };
        const created = await API.createSector(payload);
        history.push({
          label: `Add sector ${origin}→${dest}`,
          undo: async () => { await API.deleteSector(created.id); await refreshGantt(); state.aircraft = await API.getAircraft(); },
          redo: async () => { await API.createSector(payload); await refreshGantt(); },
        });
        closeModal("sectorModalOverlay");
        await refreshGantt();
      }
    }
  } catch (e) {
    alert("Lỗi: " + e.message);
  }
}

// ─── Chain flight entry ───────────────────────────────────────────────────────
let _chainCalPicker = null;   // calendar picker instance for chain modal
function openChainModal() {
  const acSel = doc("chainAircraftId");
  acSel.innerHTML = state.aircraft.map(ac =>
    `<option value="${ac.id}">${ac.registration}${ac.name ? " – " + ac.name : ""}</option>`
  ).join("");
  doc("chainDepTime").value = "";
  doc("chainRoutes").value = "";
  doc("chainDateFrom").value = state.currentDate;
  doc("chainDateTo").value = state.currentDate;
  document.querySelectorAll(".chain-dow-cb").forEach(cb => { cb.checked = true; });
  doc("chainPreviewBox").classList.add("hidden");
  doc("chainPreviewError").classList.add("hidden");

  // Reset date mode to "range"
  document.querySelectorAll('input[name="chainDateMode"]').forEach(r => {
    r.checked = (r.value === "range");
  });
  doc("chainRangeSection").classList.remove("hidden");
  doc("chainCalendarSection").classList.add("hidden");

  // Destroy previous calendar picker if any
  if (_chainCalPicker) { _chainCalPicker.destroy(); _chainCalPicker = null; }

  // Wire up date mode radios
  document.querySelectorAll('input[name="chainDateMode"]').forEach(radio => {
    const nr = radio.cloneNode(true);
    radio.parentNode.replaceChild(nr, radio);
    nr.addEventListener("change", () => {
      const mode = document.querySelector('input[name="chainDateMode"]:checked').value;
      doc("chainRangeSection").classList.toggle("hidden", mode !== "range");
      doc("chainCalendarSection").classList.toggle("hidden", mode !== "calendar");
      if (mode === "calendar" && !_chainCalPicker) {
        _chainCalPicker = createCalendarPicker(doc("chainCalendarPicker"), state.currentDate, () => {});
      }
    });
  });

  doc("chainModalOverlay").classList.remove("hidden");
}

function _parseChainRoutes() {
  const text = doc("chainRoutes").value.trim();
  if (!text) return [];
  return text.split(/\n/).map(line => {
    const clean = line.trim().toUpperCase();
    if (!clean) return null;
    // Format: SGN-HAN.VU101  or  SGN-HAN  (flight number optional, separated by .)
    const parts = clean.split(/\./);
    const routePart = parts[0].trim();
    const fnPart = parts[1] ? parts[1].trim() : null;
    const m = routePart.match(/^([A-Z]{3})\s*[-–→>]\s*([A-Z]{3})$/);
    if (!m) return null;
    return { origin: m[1], destination: m[2], flightNumber: fnPart || null };
  }).filter(Boolean);
}

/**
 * Get TAT for a turnaround at `station`.
 * @param {string} station     – The turnaround airport (where aircraft is on the ground)
 * @param {string} [prevOrigin]  – Origin of the inbound (previous) sector
 * @param {string} [nextDest]    – Destination of the outbound (next) sector
 * If both prevOrigin and nextDest are provided and the inbound/outbound legs have
 * different domestic/international types, use the transition TAT.
 */
function _getTATForStation(station, prevOrigin, nextDest) {
  const mass = state.massTAT || { domestic: 40, international: 60, dom_to_intl: 60, intl_to_dom: 60 };

  // Helper: unknown airports default to domestic to avoid false positives
  function apIsDom(code) {
    const ap = state.airports && state.airports[code];
    return ap ? !!ap.is_domestic : true;
  }

  // 1. Transition TAT takes priority (INTL→DOM or DOM→INTL)
  // prevOrigin = origin of inbound leg, station = turnaround, nextDest = destination of outbound
  // A flight is domestic only if BOTH endpoints are domestic
  if (prevOrigin && nextDest) {
    const inboundDom  = apIsDom(prevOrigin) && apIsDom(station);
    const outboundDom = apIsDom(station)    && apIsDom(nextDest);
    if (inboundDom !== outboundDom) {
      if (inboundDom && !outboundDom) return mass.dom_to_intl || mass.international;
      if (!inboundDom && outboundDom) return mass.intl_to_dom || mass.domestic;
    }
  }

  // 2. Station-specific rule
  if (state.tatRules && state.tatRules[station]) {
    return state.tatRules[station].min_tat_minutes;
  }

  // 3. Fallback: station-based domestic/international mass TAT
  return apIsDom(station) ? mass.domestic : mass.international;
}

function _buildChainPreview() {
  const routes = _parseChainRoutes();
  const depStr = doc("chainDepTime").value.trim();

  if (routes.length === 0) return { error: "Chưa có chặng bay hợp lệ.", rows: [] };
  if (!depStr) return { error: "Chưa nhập giờ khởi hành.", rows: [] };

  const rows = [];
  let errors = [];
  let currentTimeMin = timeToMin(depStr); // in UTC minutes (may exceed 1440 for next-day)

  for (let i = 0; i < routes.length; i++) {
    const r = routes[i];
    const ruleKey = `${r.origin}-${r.destination}`;
    const rule = state.blockTimeRules[ruleKey];

    if (!rule) {
      errors.push(`Chặng ${r.origin}-${r.destination}: chưa có block time rule.`);
      break;
    }

    const depMin = currentTimeMin;
    const arrMin = depMin + rule.block_time_minutes;
    const depUTC = minToTime(depMin);
    const arrUTC = minToTime(arrMin);

    // TAT for this station (after arrival)
    let tatMin = 0;
    if (i < routes.length - 1) {
      tatMin = _getTATForStation(r.destination, r.origin, routes[i + 1].destination);
    }

    rows.push({
      origin: r.origin,
      destination: r.destination,
      flightNumber: r.flightNumber || null,
      depUTC,
      arrUTC,
      blockMin: rule.block_time_minutes,
      tatMin,
      _depAbsMin: depMin,
      _arrAbsMin: arrMin,
    });

    // Next sector starts after arrival + TAT
    currentTimeMin = arrMin + tatMin;
  }

  // Continuity check: each sector's origin must match previous destination
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].origin !== rows[i - 1].destination) {
      errors.push(`Chặng #${i + 1} ${rows[i].origin}-${rows[i].destination}: điểm đi không khớp với điểm đến chặng trước (${rows[i - 1].destination}).`);
    }
  }

  // Check if flights extend past 24h — informational only
  if (rows.length > 0 && rows[rows.length - 1]._arrAbsMin > 1440) {
    const extraDays = Math.floor(rows[rows.length - 1]._arrAbsMin / 1440);
    errors.push(`Lưu ý: chuỗi bay kéo dài sang +${extraDays} ngày kế tiếp.`);
  }

  return { rows, errors };
}

function previewChain() {
  const { rows, errors } = _buildChainPreview();
  const tbody = doc("chainPreviewBody");
  const errBox = doc("chainPreviewError");
  tbody.innerHTML = "";

  if (rows.length === 0 && errors.length > 0) {
    errBox.textContent = errors.join(" ");
    errBox.classList.remove("hidden");
    doc("chainPreviewBox").classList.remove("hidden");
    return;
  }

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const dayOff = Math.floor(r._depAbsMin / 1440);
    const dayTag = dayOff > 0 ? ` <span style="color:#fbbf24;font-size:10px;font-weight:600;">+${dayOff}d</span>` : "";
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${i + 1}</td>
      <td>${r.origin}→${r.destination}</td>
      <td>${r.flightNumber || "—"}</td>
      <td>${r.depUTC}${dayTag}</td>
      <td>${r.arrUTC}</td>
      <td>${minToTime(r.blockMin)} (${r.blockMin}')</td>
      <td>${r.tatMin > 0 ? r.tatMin + "'" : "—"}</td>`;
    tbody.appendChild(tr);
  }

  if (errors.length > 0) {
    errBox.innerHTML = errors.map(e => `<div>${e}</div>`).join("");
    errBox.classList.remove("hidden");
  } else {
    errBox.classList.add("hidden");
  }

  doc("chainPreviewBox").classList.remove("hidden");
}

async function saveChain() {
  const { rows, errors } = _buildChainPreview();

  // Filter out informational notes, only block on hard errors (missing block time rules)
  const hardErrors = errors.filter(e => !e.startsWith("Cảnh báo:") && !e.startsWith("Lưu ý:"));
  if (hardErrors.length > 0) {
    alert(hardErrors.join("\n"));
    return;
  }
  if (rows.length === 0) {
    alert("Không có chặng bay hợp lệ để tạo.");
    return;
  }

  const acId = parseInt(doc("chainAircraftId").value, 10);
  if (!acId) { alert("Vui lòng chọn tàu bay."); return; }

  const chainDateMode = (document.querySelector('input[name="chainDateMode"]:checked') || {}).value || "range";

  // Build list of target dates
  let targetDates = [];
  if (chainDateMode === "calendar") {
    targetDates = _chainCalPicker ? _chainCalPicker.getSelectedDates() : [];
    if (targetDates.length === 0) {
      alert("Chưa chọn ngày nào trên lịch."); return;
    }
  } else {
    const dateFrom = doc("chainDateFrom").value;
    const dateTo   = doc("chainDateTo").value;
    if (!dateFrom || !dateTo) {
      alert("Vui lòng điền đầy đủ thông tin."); return;
    }
    if (dateTo < dateFrom) {
      alert("Ngày kết thúc phải sau ngày bắt đầu."); return;
    }
    const selectedDOWs = new Set(
      [...document.querySelectorAll(".chain-dow-cb:checked")].map(cb => parseInt(cb.value, 10))
    );
    if (selectedDOWs.size === 0) {
      alert("Chọn ít nhất một ngày trong tuần."); return;
    }
    let cur = new Date(dateFrom + "T00:00:00");
    const end = new Date(dateTo + "T00:00:00");
    while (cur <= end) {
      if (selectedDOWs.has(cur.getDay())) targetDates.push(dateToStr(cur));
      cur.setDate(cur.getDate() + 1);
    }
    if (targetDates.length === 0) {
      alert("Không có ngày nào phù hợp với điều kiện đã chọn."); return;
    }
  }

  // New sectors inherit aircraft color dynamically — don't persist it on the sector
  const sectorColor = null;

  const createdIds = [];
  for (const baseDate of targetDates) {
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      // Compute which day this leg falls on relative to chain start
      const dayOffset = Math.floor(r._depAbsMin / 1440);
      const sectorDate = _addDaysStr(baseDate, dayOffset);
      const payload = {
        aircraft_id: acId,
        flight_date: sectorDate,
        origin: r.origin,
        destination: r.destination,
        dep_utc: r.depUTC,
        arr_utc: r.arrUTC,
        flight_number: r.flightNumber || null,
        color: sectorColor,
      };
      try {
        const created = await API.createSector(payload);
        createdIds.push(created.id);
      } catch (e) {
        console.warn(`Skip chain sector ${r.origin}-${r.destination} on ${sectorDate}:`, e.message);
      }
    }
  }

  if (createdIds.length === 0) {
    showToast("Không tạo được chặng bay nào.", "warn");
    return;
  }

  history.push({
    label: `Add chain ${rows.length} legs x ${targetDates.length} days`,
    undo: async () => {
      for (const sid of createdIds) { try { await API.deleteSector(sid); } catch {} }
      await refreshGantt();
    },
    redo: async () => { /* complex redo - skip */ await refreshGantt(); },
  });

  showToast(`Đã tạo ${createdIds.length} chặng bay (${rows.length} chặng × ${targetDates.length} ngày).`, "success");
  closeModal("chainModalOverlay");
  await refreshGantt();
}
function openAircraftModal(ac = null) {
  doc("aircraftId").value    = ac ? ac.id : "";
  doc("aircraftName").value  = ac ? (ac.name || "") : "";
  doc("aircraftColor").value = (ac && ac.color) ? ac.color : "#2563eb";
  doc("aircraftColor").dataset.hasColor = (ac && ac.color) ? "1" : "0";
  doc("aircraftModalTitle").textContent = ac ? "Chỉnh sửa tàu bay" : "Thêm tàu bay";

  // Populate registration select dropdown
  const sel = doc("aircraftRegSelect");
  sel.innerHTML = '<option value="">TẠM (không liên kết)</option>';
  for (const r of (state.registrations || [])) {
    const opt = document.createElement("option");
    opt.value = r.id;
    opt.textContent = `${r.registration} — ${r.aircraft_model} (${r.seats} ghế)${r.dw_type ? " [" + r.dw_type + "]" : ""}`;
    sel.appendChild(opt);
  }
  sel.value = (ac && ac.registration_id) ? ac.registration_id : "";

  // Sync type field and free-text reg field based on current selection
  _syncAircraftModalFromRegSelect(ac);

  doc("aircraftModalOverlay").classList.remove("hidden");

  // Show reset-sector-colors button only when editing (ac exists) and admin or mod
  const btnReset = doc("btnResetSectorColors");
  if (btnReset) {
    const showReset = ac && (isEditorRole());
    btnReset.classList.toggle("hidden", !showReset);
  }
}

/** Sync AC Type and free-text reg field from the current aircraftRegSelect value */
function _syncAircraftModalFromRegSelect(ac) {
  const sel = doc("aircraftRegSelect");
  const regId = sel.value ? parseInt(sel.value, 10) : null;
  const reg = regId ? (state.registrations || []).find(r => r.id === regId) : null;
  const typeEl = doc("aircraftType");
  if (reg) {
    typeEl.value = reg.aircraft_model || "";
    typeEl.readOnly = true;
    typeEl.style.background = "var(--bg-surface2)";
    typeEl.style.cursor = "default";
    doc("regFreeTextGroup").style.display = "none";
    doc("aircraftReg").value = "";
  } else {
    // TẠM: show free-text field, pre-fill with existing reg string if editing
    typeEl.value = (ac && ac.ac_type) ? ac.ac_type : "";
    typeEl.readOnly = false;
    typeEl.style.background = "";
    typeEl.style.cursor = "";
    doc("regFreeTextGroup").style.display = "";
    doc("aircraftReg").value = ac ? (ac.registration || "") : "";
  }
}

async function saveAircraft() {
  const id   = doc("aircraftId").value;
  const nm   = doc("aircraftName").value.trim() || null;
  const color = doc("aircraftColor").dataset.hasColor === "1" ? doc("aircraftColor").value : null;
  const regSelVal = doc("aircraftRegSelect").value;
  const registration_id = regSelVal ? parseInt(regSelVal, 10) : null;

  // Derive registration string and ac_type from linked Registration, or free-text when TẠM
  let reg, type;
  if (registration_id) {
    const linked = (state.registrations || []).find(r => r.id === registration_id);
    if (!linked) { alert("Không tìm thấy Registration đã chọn."); return; }
    reg  = linked.registration;
    type = linked.aircraft_model || null;
  } else {
    reg  = doc("aircraftReg").value.toUpperCase().trim();
    type = doc("aircraftType").value.trim() || null;
    if (!reg) { alert("Vui lòng nhập số hiệu tàu hoặc chọn một Registration."); return; }
  }

  try {
    if (id) {
      await API.updateAircraft(parseInt(id, 10), { registration: reg, ac_type: type, name: nm, color, registration_id });
    } else {
      const created = await API.createAircraft({ registration: reg, ac_type: type, name: nm, color, line_order: state.aircraft.length, registration_id });
      history.push({
        label: `Add aircraft ${reg}`,
        undo: async () => { await API.deleteAircraft(created.id); state.aircraft = await API.getAircraft(); await refreshGantt(); },
        redo: async () => { await API.createAircraft({ registration: reg, ac_type: type, name: nm, color, registration_id }); state.aircraft = await API.getAircraft(); await refreshGantt(); },
      });
    }
    state.aircraft = await API.getAircraft();
    closeModal("aircraftModalOverlay");
    await refreshGantt();
  } catch (e) {
    alert("Lỗi: " + e.message);
  }
}

// ─── Sector right-click context menu ─────────────────────────────────────────
let _ctxSector = null;

function handleSectorClick(sector) {
  openSectorModal(sector);
}

function handleSectorRightClick(sector, x, y) {
  _ctxSector = sector;
  const cm = doc("contextMenu");
  // Temporarily show to measure height
  cm.classList.remove("hidden");
  cm.style.left = "-9999px";
  cm.style.top  = "-9999px";

  doc("cmEdit").classList.remove("hidden");
  doc("cmDelete").classList.remove("hidden");
  if (sector.status === "cancelled") {
    doc("cmCancel").classList.add("hidden");
    doc("cmRestore").classList.remove("hidden");
    doc("cmDelete").innerHTML = `<i class="fas fa-trash"></i> Xoá vĩnh viễn`;
  } else {
    doc("cmCancel").classList.remove("hidden");
    doc("cmCancel").innerHTML = `<i class="fas fa-ban"></i> Huỷ chuyến (vào dòng HUỶ)`;
    doc("cmRestore").classList.add("hidden");
    doc("cmDelete").innerHTML = `<i class="fas fa-trash"></i> Xoá`;
  }

  // Position: prefer below-right, but flip if near edge
  const cmW = cm.offsetWidth || 170;
  const cmH = cm.offsetHeight || 160;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const posX = (x + cmW > vw) ? x - cmW : x;
  const posY = (y + cmH > vh) ? y - cmH : y;
  cm.style.left = posX + "px";
  cm.style.top  = posY + "px";
}

document.addEventListener("click", () => doc("contextMenu").classList.add("hidden"));

// ─── Row reorder (change aircraft line order) ──────────────────────────────────
async function handleAircraftReorder(orderedAcIds) {
  const order = orderedAcIds.map((id, i) => ({ id, line_order: i }));
  try {
    await API.reorderAircraft(order);
    // Update local state to match new order
    state.aircraft.sort((a, b) => {
      const ai = orderedAcIds.indexOf(a.id);
      const bi = orderedAcIds.indexOf(b.id);
      return ai - bi;
    });
  } catch (e) {
    console.error("Reorder failed:", e);
    alert("Lỗi đổi vị trí: " + e.message);
    await refreshGantt();
  }
}

// ─── Row drop (move ALL sectors from one aircraft to another) ────────────────
async function handleRowDrop(fromAcId, toAcId) {
  if (!requireSectorEdit()) return;
  const fromAc = state.aircraft.find(a => a.id === fromAcId);
  const toAc   = state.aircraft.find(a => a.id === toAcId);
  const nameA  = fromAc ? fromAc.registration : fromAcId;
  const nameB  = toAc   ? toAc.registration   : toAcId;

  // Get all sectors of source aircraft across all visible days
  const pool = state.allSectors || state.sectors;
  const sectorsToMove = pool.filter(s => s.aircraft_id === fromAcId && s.status === "active");
  if (sectorsToMove.length === 0) {
    showToast(`${nameA} không có chặng bay nào để di chuyển.`, "warn");
    return;
  }

  const ok = await showConfirm(
    `Di chuyển ${sectorsToMove.length} chặng bay của ${nameA} sang ${nameB}?`,
    "Chuyển cả line"
  );
  if (!ok) return;

  const ids = sectorsToMove.map(s => s.id);
  await handleSectorDrop(ids, fromAcId, toAcId);
}

// ─── Drag-and-drop (cross-row: change aircraft) ───────────────────────────────
async function handleSectorDrop(sectorIds, fromAcId, toAcId) {
  if (!requireSectorEdit()) return;
  // sectorIds is now always an array (from multi-select support)
  const ids = Array.isArray(sectorIds) ? sectorIds : [sectorIds];
  const moved = [];
  const failed = [];

  for (const sectorId of ids) {
    const sector = state.sectors.find(s => s.id === sectorId)
                || (state.allSectors && state.allSectors.find(s => s.id === sectorId));
    if (!sector) continue;
    try {
      await API.updateSector(sectorId, { aircraft_id: toAcId });
      moved.push({ sectorId, prevAcId: sector.aircraft_id, sector });
    } catch (e) {
      failed.push(`${sector.origin}→${sector.destination}: ${e.message}`);
    }
  }

  if (moved.length > 0) {
    const label = moved.length === 1
      ? `Move sector ${moved[0].sector.origin}→${moved[0].sector.destination}`
      : `Move ${moved.length} sectors to another aircraft`;
    history.push({
      label,
      undo: async () => {
        for (const { sectorId, prevAcId } of moved) await API.updateSector(sectorId, { aircraft_id: prevAcId });
        await refreshGantt();
      },
      redo: async () => {
        for (const { sectorId } of moved) await API.updateSector(sectorId, { aircraft_id: toAcId });
        await refreshGantt();
      },
    });
    await refreshGantt();
  }

  if (failed.length > 0) {
    alert("Lỗi kéo thả:\n" + failed.join("\n"));
  }
}

// ─── Time drag (same-row: change departure/arrival time) ─────────────────────
async function handleSectorTimeChange(sectorIdOrIds, newDepUtc, newArrUtc, deltaMin, newFlightDate) {
  if (!requireSectorEdit()) return;
  // Multi-select time shift: sectorIdOrIds is an array, deltaMin is provided
  if (Array.isArray(sectorIdOrIds)) {
    const ids = sectorIdOrIds;
    if (!deltaMin) return;
    const updates = [];
    for (const sectorId of ids) {
      const sector = state.sectors.find(s => s.id === sectorId)
                  || (state.allSectors && state.allSectors.find(s => s.id === sectorId));
      if (!sector) continue;
      const dayOff = sector._dayOffset || 0;
      const dep = timeToMin(sector.dep_utc) + dayOff * 1440;
      let   arr = timeToMin(sector.arr_utc) + dayOff * 1440;
      if (arr <= dep) arr += 1440;
      const bt = arr - dep;
      const newDep = Math.max(0, Math.min(MINUTES_TOTAL() - bt, dep + deltaMin));
      const newArr = newDep + bt;
      const newDayOff = Math.floor(newDep / 1440);
      // Compute flight_date from base date + newDayOff
      const baseD = new Date(state.currentDate + "T00:00:00");
      baseD.setDate(baseD.getDate() + newDayOff);
      const fd = `${baseD.getFullYear()}-${String(baseD.getMonth()+1).padStart(2,"0")}-${String(baseD.getDate()).padStart(2,"0")}`;
      updates.push({
        sectorId,
        prevDep: sector.dep_utc,
        prevArr: sector.arr_utc,
        prevDate: sector.flight_date,
        newDep: minToTime(newDep),
        newArr: minToTime(newArr),
        newDate: fd,
      });
    }
    if (updates.length === 0) return;
    try {
      for (const u of updates) {
        await API.updateSector(u.sectorId, { dep_utc: u.newDep, arr_utc: u.newArr, flight_date: u.newDate });
      }
      history.push({
        label: `Đổi giờ ${updates.length} chuyến: ${deltaMin > 0 ? "+" : ""}${deltaMin} phút`,
        undo: async () => {
          for (const u of updates) await API.updateSector(u.sectorId, { dep_utc: u.prevDep, arr_utc: u.prevArr, flight_date: u.prevDate });
          await refreshGantt();
        },
        redo: async () => {
          for (const u of updates) await API.updateSector(u.sectorId, { dep_utc: u.newDep, arr_utc: u.newArr, flight_date: u.newDate });
          await refreshGantt();
        },
      });
      await refreshGantt();
    } catch (e) {
      alert("Lỗi cập nhật giờ bay: " + e.message);
      await refreshGantt();
    }
    return;
  }

  // Single sector time shift
  const sectorId = sectorIdOrIds;
  const sector = state.sectors.find(s => s.id === sectorId)
              || (state.allSectors && state.allSectors.find(s => s.id === sectorId));
  if (!sector) return;
  const prevDep = sector.dep_utc;
  const prevArr = sector.arr_utc;
  const prevDate = sector.flight_date;
  const payload = { dep_utc: newDepUtc, arr_utc: newArrUtc };
  if (newFlightDate && newFlightDate !== sector.flight_date) {
    payload.flight_date = newFlightDate;
  }
  try {
    await API.updateSector(sectorId, payload);
    history.push({
      label: `Đổi giờ ${sector.origin}→${sector.destination}: ${newDepUtc}–${newArrUtc}${newFlightDate && newFlightDate !== prevDate ? " (" + newFlightDate + ")" : ""}`,
      undo: async () => { await API.updateSector(sectorId, { dep_utc: prevDep, arr_utc: prevArr, flight_date: prevDate }); await refreshGantt(); },
      redo: async () => { await API.updateSector(sectorId, payload); await refreshGantt(); },
    });
    await refreshGantt();
  } catch (e) {
    alert("Lỗi cập nhật giờ bay: " + e.message);
    await refreshGantt(); // reset visual
  }
}

// ─── Rules modal ──────────────────────────────────────────────────────────────
async function openRulesModal() {
  doc("rulesModalOverlay").classList.remove("hidden");
  applyRoleUI();
  optRefreshAircraft();
  await loadMassTAT();
  await Promise.all([
    renderTATTable(),
    renderBTTable(),
    renderRegTable(),
    renderAirportTable(),
    renderRosterTable(),
    renderServiceCodeTable(),
  ]);
  if (isAdminLike()) {
    await Promise.all([renderUserTable(), renderDatabaseTable()]);
  }
  if (isEditorRole()) {
    await renderSeasonTable();
  }
}

async function loadMassTAT() {
  try {
    const mass = await API.getMassTAT();
    doc("massTATDomestic").value = minToTime(mass.domestic);
    doc("massTATIntl").value = minToTime(mass.international);
    doc("massTATDomToIntl").value = minToTime(mass.dom_to_intl ?? 60);
    doc("massTATIntlToDom").value = minToTime(mass.intl_to_dom ?? 60);
  } catch { /* defaults from HTML */ }
}

async function saveMassTAT() {
  const domTime = doc("massTATDomestic").value;
  const intlTime = doc("massTATIntl").value;
  const d2iTime = doc("massTATDomToIntl").value;
  const i2dTime = doc("massTATIntlToDom").value;
  if (!domTime || !intlTime || !d2iTime || !i2dTime) { alert("Điền đầy đủ thông tin"); return; }
  try {
    await API.setMassTAT({
      domestic: timeToMin(domTime),
      international: timeToMin(intlTime),
      dom_to_intl: timeToMin(d2iTime),
      intl_to_dom: timeToMin(i2dTime)
    });
    state.massTAT = {
      domestic: timeToMin(domTime),
      international: timeToMin(intlTime),
      dom_to_intl: timeToMin(d2iTime),
      intl_to_dom: timeToMin(i2dTime)
    };
    alert("Đã lưu rule mặc định!");
  } catch (err) {
    alert("Lỗi: " + err.message);
  }
}

async function renderTATTable() {
  const rules = await API.getTATRules();
  state.tatRules = {};
  for (const r of rules) state.tatRules[r.station] = r;

  const isAdmin = isEditorRole();
  const tbody = doc("tatTableBody");
  tbody.innerHTML = "";

  // Auto-sync is_domestic from airports for any mismatches (silently, admin only)
  if (isAdmin) {
    const syncPromises = [];
    for (const r of rules) {
      const ap = state.airports[r.station];
      if (ap) {
        const shouldBeDom = ap.is_domestic;
        if (r.is_domestic !== shouldBeDom) {
          syncPromises.push(
            API.updateTATRule(r.id, { station: r.station, min_tat_minutes: r.min_tat_minutes, is_domestic: shouldBeDom }).catch(() => {})
          );
          r.is_domestic = shouldBeDom; // update local copy immediately
        }
      }
    }
    if (syncPromises.length > 0) await Promise.all(syncPromises);
  }

  for (const r of rules) {
    const timeStr = minToTime(r.min_tat_minutes);
    // Prefer airport-derived type if airport is known
    const ap = state.airports[r.station];
    let resolvedDomestic = r.is_domestic;
    if (ap) resolvedDomestic = ap.is_domestic;

    let typeLabel, typeClass;
    if (resolvedDomestic === true) {
      typeLabel = "Nội địa"; typeClass = "tag-domestic";
    } else if (resolvedDomestic === false) {
      typeLabel = "Quốc tế"; typeClass = "tag-intl";
    } else {
      typeLabel = "Chưa xác định"; typeClass = "tag-unknown";
    }
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${r.station}</td>
      <td><span class="${typeClass}">${typeLabel}</span></td>
      <td>${timeStr}</td>
      <td class="action-cell admin-only" style="display:${isAdmin ? "" : "none"}">
        <button class="btn btn-secondary btn-sm" onclick="editTAT(${r.id},'${r.station}',${r.min_tat_minutes},${resolvedDomestic})">Sửa</button>
        <button class="btn btn-danger btn-sm" onclick="deleteTAT(${r.id})">Xoá</button>
      </td>`;
    tbody.appendChild(tr);
  }
}

async function renderBTTable() {
  const rules = await API.getBlockTimeRules();
  state.blockTimeRules = {};
  for (const r of rules) state.blockTimeRules[`${r.origin}-${r.destination}`] = r;

  const isAdmin = isEditorRole();
  const tbody = doc("btTableBody");
  tbody.innerHTML = "";
  for (const r of rules) {
    const timeStr = minToTime(r.block_time_minutes);
    const decStr  = minToDecimal(r.block_time_minutes);
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${r.origin}</td>
      <td>${r.destination}</td>
      <td>${timeStr}</td>
      <td class="decimal-cell">${decStr}</td>
      <td>${r.ats || ""}</td>
      <td>${r.distance_km || ""}</td>
      <td class="action-cell admin-only" style="display:${isAdmin ? "" : "none"}">
        <button class="btn btn-secondary btn-sm" onclick="editBT(${r.id},'${r.origin}','${r.destination}',${r.block_time_minutes},'${(r.ats || "").replace(/'/g, "\\'")}',${r.distance_km ?? 'null'})">Sửa</button>
        <button class="btn btn-danger btn-sm" onclick="deleteBT(${r.id})">Xoá</button>
      </td>
      
      `;
    tbody.appendChild(tr);
  }
}

function editTAT(id, station, min, isDomestic) {
  doc("tatId").value = id;
  doc("tatStation").value = station;
  doc("tatTime").value = minToTime(min);
  // Auto-derive from airport if known; otherwise use DB value
  const sel = doc("tatIsDomestic");
  const ap = state.airports[station];
  if (ap) {
    const derived = ap.is_domestic;
    sel.value = derived ? "true" : "false";
    sel.disabled = true;
    sel.title = "Tự động từ múi giờ sân bay";
  } else {
    if (isDomestic === true || isDomestic === "true") sel.value = "true";
    else if (isDomestic === false || isDomestic === "false") sel.value = "false";
    else sel.value = "";
    sel.disabled = false;
    sel.title = "";
  }
  doc("tatFormTitle").textContent = "Chỉnh sửa TAT Rule";
  doc("tatFormModal").classList.remove("hidden");
}

function editBT(id, orig, dest, min, ats, distKm) {
  doc("btId").value = id;
  doc("btOrigin").value = orig;
  doc("btDest").value = dest;
  doc("btTime").value = minToTime(min);
  doc("btATS").value = ats || "";
  doc("btDistKm").value = distKm != null ? distKm : "";
  doc("btFormTitle").textContent = "Chỉnh sửa Block Time Rule";
  doc("btRoundWrap").classList.add("hidden");      // round trip is only offered when adding
  doc("btFormModal").classList.remove("hidden");
}

async function deleteTAT(id) {
  if (!confirm("Xoá TAT rule này?")) return;
  await API.deleteTATRule(id).catch(e => { alert("Lỗi: " + e.message); return; });
  await renderTATTable();
  await refreshGantt(); // re-render TAT gap indicators
}

async function deleteBT(id) {
  if (!confirm("Xoá block time rule này?")) return;
  await API.deleteBlockTimeRule(id);
  await renderBTTable();
}

async function saveTAT() {
  const id  = doc("tatId").value;
  const st  = doc("tatStation").value.toUpperCase().trim();
  const timeStr = doc("tatTime").value;
  if (!st || !timeStr) { alert("Điền đầy đủ thông tin"); return; }
  const min = timeToMin(timeStr);
  // Auto-derive is_domestic from airport data
  const ap = state.airports[st];
  let is_domestic;
  const isDomRaw = doc("tatIsDomestic").value;
  if (ap) {
    is_domestic = ap.is_domestic;
  } else if (isDomRaw !== "") {
    is_domestic = isDomRaw === "true";
  } else {
    alert("Sân bay chưa có trong hệ thống. Vui lòng chọn phân loại Nội địa/Quốc tế."); return;
  }
  try {
    if (id) await API.updateTATRule(parseInt(id,10), { station: st, min_tat_minutes: min, is_domestic });
    else    await API.createTATRule({ station: st, min_tat_minutes: min, is_domestic });
    doc("tatFormModal").classList.add("hidden");
    await renderTATTable();
    await refreshGantt();
  } catch (e) { alert("Lỗi: " + e.message); }
}

// ── Round trip (khứ hồi) helpers for the Block Time form ───────────────────
let _btRetDirty = { time: false, ats: false, dist: false };   // true once the user typed in that return field

function _btUpdateRound() {
  const o = doc("btOrigin").value.toUpperCase().trim() || "—", d = doc("btDest").value.toUpperCase().trim() || "—";
  doc("btRetLabel").textContent = `${d} → ${o}`;
  doc("btRoundFields").classList.toggle("hidden", !doc("btRound").checked);
  // keep the return fields in sync with the outward ones until the user edits them
  if (!_btRetDirty.time) doc("btTimeR").value = doc("btTime").value;
  if (!_btRetDirty.ats)  doc("btATSR").value = doc("btATS").value;
  if (!_btRetDirty.dist) doc("btDistKmR").value = doc("btDistKm").value;
}

async function saveBT() {
  const id   = doc("btId").value;
  const orig = doc("btOrigin").value.toUpperCase().trim();
  const dest = doc("btDest").value.toUpperCase().trim();
  const timeStr = doc("btTime").value;
  const ats  = doc("btATS").value.trim();
  const distKmRaw = doc("btDistKm").value.trim();
  if (!orig || !dest || !timeStr) { alert("Điền đầy đủ thông tin"); return; }
  const min = timeToMin(timeStr);
  const distKm = distKmRaw ? parseInt(distKmRaw, 10) : null;
  const data = { origin: orig, destination: dest, block_time_minutes: min, ats: ats || null, distance_km: distKm };

  // optional return leg (only when adding a new rule)
  let ret = null;
  if (!id && doc("btRound").checked) {
    if (orig === dest) { alert("Điểm đi và điểm đến trùng nhau, không thể thêm chặng về"); return; }
    const timeR = doc("btTimeR").value;
    if (!timeR) { alert("Nhập block time chặng về"); return; }
    const distR = doc("btDistKmR").value.trim();
    ret = { origin: dest, destination: orig, block_time_minutes: timeToMin(timeR), ats: doc("btATSR").value.trim() || null,
            distance_km: distR ? parseInt(distR, 10) : null };
    const existing = state.blockTimeRules[`${ret.origin}-${ret.destination}`];
    if (existing && !confirm(`Chặng về ${ret.origin}-${ret.destination} đã có quy tắc (${minToTime(existing.block_time_minutes)}). Ghi đè bằng giá trị mới?`)) return;
    ret._existingId = existing ? existing.id : null;
  }
  try {
    if (id) await API.updateBlockTimeRule(parseInt(id,10), data);
    else    await API.createBlockTimeRule(data);
    if (ret) {
      const eid = ret._existingId; delete ret._existingId;
      if (eid) await API.updateBlockTimeRule(eid, ret);
      else     await API.createBlockTimeRule(ret);
    }
    doc("btFormModal").classList.add("hidden");
    await renderBTTable();
    if (ret) showToast(`Đã thêm ${orig}-${dest} và chặng về ${ret.origin}-${ret.destination}`, "success");
  } catch (e) {
    alert("Lỗi: " + e.message + (ret ? "\n(Chặng đi có thể đã được lưu — kiểm tra lại bảng Block Time.)" : ""));
    await renderBTTable();
  }
}

// ─── Excel export/import for TAT ──────────────────────────────────────────────
async function exportTATExcel() {
  window.location.href = "/api/rules/tat/export";
}

// ─── Shared helper for Excel import result feedback ──────────────────────────
function reportImportResult(label, result) {
  const errs = result.errors || [];
  let msg = `Đã nhập ${result.imported} ${label} từ Excel.`;
  if (errs.length) {
    msg += `\n\n${errs.length} dòng bị bỏ qua do lỗi:\n` +
      errs.slice(0, 20).map(e => `- Dòng ${e.row}: ${e.error}`).join("\n");
    if (errs.length > 20) msg += `\n... và ${errs.length - 20} dòng khác`;
  }
  alert(msg);
}

async function importTATExcel(e) {
  const file = e.target.files[0];
  if (!file) return;
  
  const formData = new FormData();
  formData.append("file", file);
  
  try {
    const response = await fetch("/api/rules/tat/import", {
      method: "POST",
      body: formData
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.detail || "Import failed");
    reportImportResult("TAT rules", result);
    await renderTATTable();
  } catch (err) {
    alert("Lỗi: " + err.message);
  }
  e.target.value = "";
}

// ─── Excel export/import for Block Time ───────────────────────────────────────
async function exportBTExcel() {
  window.location.href = "/api/rules/blocktime/export";
}

async function importBTExcel(e) {
  const file = e.target.files[0];
  if (!file) return;
  
  const formData = new FormData();
  formData.append("file", file);
  
  try {
    const response = await fetch("/api/rules/blocktime/import", {
      method: "POST",
      body: formData
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.detail || "Import failed");
    reportImportResult("Block Time rules", result);
    await renderBTTable();
  } catch (err) {
    alert("Lỗi: " + err.message);
  }
  e.target.value = "";
}

// ─── Registration management ──────────────────────────────────────────────────

/** Populate the Registration form's "SVC mặc định" <select> from the Service
 * Code rules (Rules → Service Code tab), selecting `selectedCode` if given. */
function populateRegSvcSelect(selectedCode) {
  const sel = doc("regSVC");
  if (!sel) return;
  const codes = state.serviceCodes || [];
  sel.innerHTML = codes.map(sc =>
    `<option value="${sc.code}">${sc.code} - ${sc.status}</option>`
  ).join("") || `<option value="J">J - Regular</option>`;
  sel.value = selectedCode || "J";
}

/** Human-readable label for a Registration's default_svc code, e.g. "J - Regular". */
function _svcCodeLabel(code) {
  if (!code) return "J - Regular";
  const sc = (state.serviceCodes || []).find(s => s.code === code);
  return sc ? `${sc.code} - ${sc.status}` : code;
}

async function renderRegTable() {
  const registrations = await API.getRegistrations();
  state.registrations = registrations;  // keep state in sync for aircraft modal dropdown
  const tbody = doc("regTableBody");
  tbody.innerHTML = "";

  // Statistics: total + count per aircraft model (case-insensitive)
  const groups = new Map();
  for (const r of registrations) {
    const key = (r.aircraft_model || "—").trim().toLowerCase();
    if (!groups.has(key)) groups.set(key, { label: (r.aircraft_model || "—").trim(), n: 0 });
    groups.get(key).n++;
  }
  const stats = doc("regStats");
  if (stats) {
    stats.innerHTML = `<div class="reg-stat reg-stat-total">Tổng: <b>${registrations.length}</b> tàu</div>` +
      [...groups.values()].sort((a, b) => a.label.localeCompare(b.label, "vi", { numeric: true }))
        .map(g => `<div class="reg-stat">${_escHtml(g.label)}: <b>${g.n}</b> tàu</div>`).join("");
  }

  let stt = 0;
  for (const reg of registrations) {
    stt++;
    const dwLabel = reg.dw_type || "-";
    const mtowLabel = reg.mtow != null ? reg.mtow : "-";
    const svcCode = reg.default_svc || "J";
    const svcLabel = _svcCodeLabel(svcCode);
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td class="reg-stt">${stt}</td>
      <td>${reg.registration}</td>
      <td>${reg.aircraft_model}</td>
      <td>${reg.seats}</td>
      <td>${dwLabel}</td>
      <td>${mtowLabel}</td>
      <td>${svcLabel}</td>
      <td class="action-cell admin-only">
        <button class="btn btn-secondary btn-sm" onclick="editReg(${reg.id},'${reg.registration}','${reg.aircraft_model}',${reg.seats},'${reg.dw_type || ''}',${reg.mtow != null ? reg.mtow : 'null'},'${svcCode}')">Sửa</button>
        <button class="btn btn-danger btn-sm" onclick="deleteReg(${reg.id})">Xoá</button>
      </td>`;
    tbody.appendChild(tr);
  }
}

function editReg(id, registration, model, seats, dw, mtow, svc) {
  doc("regId").value = id;
  doc("regNumber").value = registration;
  doc("regModel").value = model;
  doc("regSeats").value = seats;
  doc("regDW").value = dw || "";
  doc("regMTOW").value = mtow != null ? mtow : "";
  populateRegSvcSelect(svc || "J");
  doc("regFormTitle").textContent = "Chỉnh sửa Registration";
  doc("regFormModal").classList.remove("hidden");
}

async function deleteReg(id) {
  if (!confirm("Xoá registration này?")) return;
  await API.deleteRegistration(id);
  await renderRegTable();
}

async function saveReg() {
  try {
    const id = doc("regId").value;
    const registration = doc("regNumber").value.toUpperCase().trim();
    const aircraft_model = doc("regModel").value.trim();
    const seats = parseInt(doc("regSeats").value, 10);
    const dw_type = doc("regDW").value || null;
    const mtowStr = doc("regMTOW").value.trim();
    const mtow = mtowStr ? parseFloat(mtowStr) : null;
    const default_svc = doc("regSVC").value || "J";
    
    if (!registration || !aircraft_model || !seats) {
      alert("Điền đầy đủ thông tin");
      return;
    }
    
    const data = { registration, aircraft_model, seats, dw_type, mtow, default_svc };
    if (id) await API.updateRegistration(parseInt(id, 10), data);
    else await API.createRegistration(data);
    
    doc("regFormModal").classList.add("hidden");
    doc("regId").value = "";
    doc("regNumber").value = "";
    doc("regModel").value = "";
    doc("regSeats").value = "";
    doc("regDW").value = "";
    doc("regMTOW").value = "";
    doc("regSVC").value = "Regular";
    await renderRegTable();
  } catch (err) {
    alert("Lỗi: " + err.message);
  }
}

// ─── Excel import for Registration ────────────────────────────────────────────
async function importRegExcel(e) {
  const file = e.target.files[0];
  if (!file) return;

  const formData = new FormData();
  formData.append("file", file);

  try {
    const response = await fetch("/api/rules/registration/import/excel", {
      method: "POST",
      body: formData
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.detail || "Import failed");
    reportImportResult("registrations", result);
    await renderRegTable();
  } catch (err) {
    alert("Lỗi: " + err.message);
  }
  e.target.value = "";
}

// ─── User management (admin only) ────────────────────────────────────────────
async function renderUserTable() {
  try {
    const users = await fetch("/api/auth/users").then(r => r.json());
    const tbody = doc("userTableBody");
    tbody.innerHTML = "";
    const isTrueAdmin = state.userRole === "admin";   // only a full admin can tick the checkboxes
    for (const u of users) {
      const roleLabel =
        u.role === "admin" ? '<span class="tag-domestic">Admin</span>'
        : u.role === "semi_admin" ? '<span class="tag-domestic" style="opacity:.8">Semi Admin</span>'
        : u.role === "mod" ? '<span class="tag-mod">Mod</span>'
        : '<span class="tag-intl">Viewer</span>';
      const isSelf = u.username === state.username;
      // Extra-permission checkbox (one per role that has one)
      let extra = '<span class="tag-unknown">—</span>';
      const dis = isTrueAdmin ? "" : "disabled";
      if (u.role === "viewer") {
        extra = `<label class="checkbox-label" title="Cho phép viewer này dùng nút Lưu lịch ở các database demo (không áp dụng cho DB LIVE)">
          <input type="checkbox" ${u.can_save ? "checked" : ""} ${dis} onchange="toggleUserFlag(${u.id}, 'can_save', this)" /> Được lưu lịch (DB demo)</label>`;
      } else if (u.role === "semi_admin") {
        extra = `<label class="checkbox-label" title="Cho phép semi admin này thêm/sửa/xoá/thay đổi chặng bay ở database LIVE">
          <input type="checkbox" ${u.can_edit_live ? "checked" : ""} ${dis} onchange="toggleUserFlag(${u.id}, 'can_edit_live', this)" /> Được sửa chặng ở DB LIVE</label>`;
      }
      const canManage = isTrueAdmin || (u.role !== "admin" && u.role !== "semi_admin");
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${_escHtml(u.username)}${isSelf ? ' <span class="tag-unknown">(bạn)</span>' : ""}</td>
        <td>${_escHtml(u.display_name || "")}</td>
        <td>${roleLabel}</td>
        <td>${extra}</td>
        <td class="action-cell">
          ${canManage ? `<button class="btn btn-secondary btn-sm" onclick="editUser(${u.id},'${u.username.replace(/'/g, "\\'")}','${(u.display_name || "").replace(/'/g, "\\'")}','${u.role}')">Sửa</button>` : ""}
          ${!isSelf && canManage ? `<button class="btn btn-danger btn-sm" onclick="deleteUser(${u.id})">Xoá</button>` : ""}
        </td>`;
      tbody.appendChild(tr);
    }
  } catch {}
}

/** Tick / untick a per-user permission checkbox (admin only) */
async function toggleUserFlag(id, flag, el) {
  const want = el.checked;
  try {
    const res = await fetch(`/api/auth/users/${id}/flags`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [flag]: want }),
    });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.detail || "Lỗi"); }
    showToast(want ? "Đã cấp quyền" : "Đã thu hồi quyền", "success");
  } catch (err) {
    el.checked = !want;
    alert("Lỗi: " + err.message);
  }
}

function editUser(id, username, displayName, role) {
  doc("userId").value = id;
  doc("userUsername").value = username;
  doc("userPassword").value = "";
  doc("userDisplayName").value = displayName;
  doc("userRole").value = role;
  doc("userFormTitle").textContent = "Chỉnh sửa tài khoản";
  doc("userFormModal").classList.remove("hidden");
}

async function deleteUser(id) {
  if (!confirm("Xoá tài khoản này?")) return;
  try {
    const res = await fetch(`/api/auth/users/${id}`, { method: "DELETE" });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.detail || "Lỗi"); }
    await renderUserTable();
  } catch (err) { alert("Lỗi: " + err.message); }
}

async function saveUser() {
  const id = doc("userId").value;
  const username = doc("userUsername").value.trim();
  const password = doc("userPassword").value;
  const display_name = doc("userDisplayName").value.trim();
  const role = doc("userRole").value;
  if (!username || !role) { alert("Điền đầy đủ thông tin"); return; }
  if (!id && !password) { alert("Mật khẩu không được để trống khi tạo tài khoản mới"); return; }
  try {
    const body = { username, password: password || "UNCHANGED__placeholder", display_name, role };
    const method = id ? "PUT" : "POST";
    const url = id ? `/api/auth/users/${id}` : "/api/auth/users";
    const res = await fetch(url, {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.detail || "Lỗi"); }
    doc("userFormModal").classList.add("hidden");
    await renderUserTable();
  } catch (err) { alert("Lỗi: " + err.message); }
}

// ─── Database management (admin only) ────────────────────────────────────────
const MAX_DATABASES = 10; // must match backend MAX_DATABASES in app/routers/auth.py

async function renderDatabaseTable() {
  try {
    const dbs = await fetch("/api/auth/databases").then(r => r.json());
    state.databases = dbs;
    const tbody = doc("databaseTableBody");
    tbody.innerHTML = "";
    for (const d of dbs) {
      const tr = document.createElement("tr");
      const nameEscaped = d.name.replace(/'/g, "\\'");
      const passwordBadge = d.has_password
        ? '<span class="tag-domestic"><i class="fas fa-lock"></i> Có mật khẩu</span>'
        : '<span class="tag-unknown">Không có</span>';
      tr.innerHTML = `
        <td>${d.name}</td>
        <td><code>${d.filename}</code></td>
        <td>${d.is_default ? '<span class="tag-domestic">LIVE</span>' : '<span class="tag-intl">Demo</span>'}</td>
        <td>${passwordBadge}</td>
        <td class="action-cell">
          ${!d.is_default ? `
            <button class="btn btn-secondary btn-sm" onclick="editDatabase(${d.id},'${nameEscaped}')">Sửa</button>
            <button class="btn btn-danger btn-sm" onclick="deleteDatabase(${d.id})">Xoá</button>
          ` : ""}
          <button class="btn btn-secondary btn-sm" onclick="openDatabasePassword(${d.id},'${nameEscaped}')">${d.has_password ? "Đổi mật khẩu" : "Đặt mật khẩu"}</button>
          ${d.has_password ? `<button class="btn btn-danger btn-sm" onclick="clearDatabasePassword(${d.id})">Xoá mật khẩu</button>` : ""}
        </td>`;
      tbody.appendChild(tr);
    }

    // Enforce/display the max-database limit (non-default databases only)
    const nonDefaultCount = dbs.filter(d => !d.is_default).length;
    const addBtn = doc("btnAddDatabase");
    if (addBtn) {
      const atLimit = nonDefaultCount >= MAX_DATABASES;
      addBtn.disabled = atLimit;
      addBtn.title = atLimit ? `Đã đạt giới hạn tối đa ${MAX_DATABASES} database` : "";
    }
    const limitInfo = doc("databaseLimitInfo");
    if (limitInfo) {
      limitInfo.textContent = `${nonDefaultCount}/${MAX_DATABASES} database đã dùng`;
    }
  } catch {}
  await loadDatabaseSwitcher();
}

function editDatabase(id, name) {
  doc("databaseId").value = id;
  doc("databaseName").value = name;
  doc("databaseFormTitle").textContent = "Đổi tên database";
  doc("databaseFormModal").classList.remove("hidden");
}

async function deleteDatabase(id) {
  if (!confirm("Xoá database này? Toàn bộ dữ liệu bên trong sẽ mất vĩnh viễn.")) return;
  try {
    const res = await fetch(`/api/auth/databases/${id}`, { method: "DELETE" });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.detail || "Lỗi"); }
    await renderDatabaseTable();
  } catch (err) { alert("Lỗi: " + err.message); }
}

async function saveDatabase() {
  const id = doc("databaseId").value;
  const name = doc("databaseName").value.trim();
  if (!name) { alert("Điền tên database"); return; }
  try {
    const method = id ? "PUT" : "POST";
    const url = id ? `/api/auth/databases/${id}` : "/api/auth/databases";
    const res = await fetch(url, {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }),
    });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.detail || "Lỗi"); }
    doc("databaseFormModal").classList.add("hidden");
    await renderDatabaseTable();
  } catch (err) { alert("Lỗi: " + err.message); }
}

// ─── Database password protection (admin only) ───────────────────────────────
function openDatabasePassword(id, name) {
  doc("databasePasswordId").value = id;
  doc("databasePasswordValue").value = "";
  doc("databasePasswordTitle").textContent = `Đặt mật khẩu cho "${name}"`;
  doc("databasePasswordModal").classList.remove("hidden");
}

async function saveDatabasePassword() {
  const id = doc("databasePasswordId").value;
  const password = doc("databasePasswordValue").value;
  if (!password) { alert("Điền mật khẩu"); return; }
  try {
    const res = await fetch(`/api/auth/databases/${id}/password`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }),
    });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.detail || "Lỗi"); }
    doc("databasePasswordModal").classList.add("hidden");
    await renderDatabaseTable();
  } catch (err) { alert("Lỗi: " + err.message); }
}

async function clearDatabasePassword(id) {
  if (!confirm("Xoá mật khẩu của database này? Bất kỳ ai cũng có thể chọn database này sau đó.")) return;
  try {
    const res = await fetch(`/api/auth/databases/${id}/password`, { method: "DELETE" });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.detail || "Lỗi"); }
    await renderDatabaseTable();
  } catch (err) { alert("Lỗi: " + err.message); }
}

// ─── Service Code management ──────────────────────────────────────────────────
// ─── Telex / mã điện: parse, compare with schedule, kho mã bay ────────────────
let _tx = null;          // last compare result
let _txInput = null;     // {text, name, start_date, end_date} of the last analysis (used to save into the kho)
let _txFilter = "all";
const TX_LABEL = { khop: "Khớp", lech: "Lệch", khong_co: "Chưa có" };
const TX_CELL  = { K: "khớp", L: "lệch", C: "chưa có" };

function openTelexModal() {
  // default window = the current calendar year (the years of the telex dates come from these two boxes)
  const _y = (state.currentDate || todayStr()).slice(0, 4);
  doc("telexFrom").value = `${_y}-01-01`;
  doc("telexTo").value = `${_y}-12-31`;
  doc("telexSummary").textContent = "";
  doc("telexErrors").textContent = "";
  doc("telexResult").innerHTML = "";
  doc("telexFilter").classList.add("hidden");
  doc("telexViews").classList.add("hidden");
  doc("telexActions").classList.add("hidden");
  // only mod / admin / semi admin may write to the kho
  const canStore = isAdminLike() || state.userRole === "mod";
  doc("telexSave").checked = canStore;
  doc("telexSave").disabled = !canStore;
  doc("telexModalOverlay").classList.remove("hidden");
}

async function runTelexCompare() {
  const text = doc("telexText").value;
  const sd = doc("telexFrom").value, ed = doc("telexTo").value;
  if (!text.trim()) { alert("Dán mã điện vào ô nhập trước"); return; }
  if (!sd || !ed) { alert("Chọn Từ ngày và Đến ngày (năm của mã điện lấy theo hai ô này)"); return; }
  if (ed < sd) { alert("Đến ngày phải sau Từ ngày"); return; }
  const btn = doc("btnTelexRun");
  btn.disabled = true;
  try {
    const res = await fetch("/api/telex/compare", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, save: doc("telexSave").checked, name: doc("telexName").value.trim(), start_date: sd, end_date: ed }),
    });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(r.detail || `HTTP ${res.status}`);
    _tx = r;
    _txInput = { text, name: doc("telexName").value.trim(), start_date: sd, end_date: ed };
    if (r.batch_id) showToast("Đã lưu lô mã điện vào kho mã bay", "success");
    _renderTelex("all", "decode");
  } catch (e) {
    alert("Lỗi: " + e.message);
  } finally {
    btn.disabled = false;
  }
}

function _txDates() {
  const out = [];
  if (!_tx || !_tx.date_from) return out;
  const cur = new Date(_tx.date_from + "T00:00:00"), end = new Date(_tx.date_to + "T00:00:00");
  while (cur <= end) { out.push(dateToStr(cur)); cur.setDate(cur.getDate() + 1); }
  return out;
}

const _MON3 = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const _ddmon = iso => `${iso.slice(8, 10)}${_MON3[parseInt(iso.slice(5, 7), 10) - 1]}`;
let _txView = "decode";

/** Does the telex line operate on this date? (period + weekday digits) */
function _txOperates(l, iso) {
  if (iso < l.start_date || iso > l.end_date) return false;
  const w = new Date(iso + "T00:00:00").getDay(); const iw = w === 0 ? 7 : w;
  return l.dow[iw - 1] !== "0";
}
const _dowOf = iso => { const w = new Date(iso + "T00:00:00").getDay(); return w === 0 ? 7 : w; };

function _monthHeader(dates) {
  // one header cell per month spanning its date columns
  const MN = ["Th1", "Th2", "Th3", "Th4", "Th5", "Th6", "Th7", "Th8", "Th9", "Th10", "Th11", "Th12"];
  let html = "", i = 0;
  while (i < dates.length) {
    const key = dates[i].slice(0, 7); let j = i;
    while (j < dates.length && dates[j].slice(0, 7) === key) j++;
    html += `<th class="tx-month" colspan="${j - i}">${MN[parseInt(key.slice(5), 10) - 1]}/${key.slice(0, 4)}</th>`;
    i = j;
  }
  return html;
}
const _dateTh = d => { const w = _dowOf(d); return `<th class="${w >= 6 ? "tx-we" : ""}" title="${d}"><span class="tx-dw">${w}</span><br>${d.slice(8)}</th>`; };
const _chip = k => k === "D" ? `<span class="tx-pill tx-dep">Cất (DEP)</span>` : `<span class="tx-pill tx-arr">Hạ (ARR)</span>`;
const _stat = (cls, label, n, tf) => `<div class="tx-card tx-card-${cls}" ${tf ? `data-goto="${tf}"` : ""}><div class="tx-card-n">${n}</div><div class="tx-card-l">${label}</div></div>`;

/** Continuous date columns covering every day that has a result (or the lines' own periods as a fallback) */
function _dateSpan(lines) {
  let lo = null, hi = null;
  const upd = d => { if (!lo || d < lo) lo = d; if (!hi || d > hi) hi = d; };
  for (const l of lines) for (const d of Object.keys(l.cells || {})) upd(d);
  if (!lo) for (const l of lines) { upd(l.start_date); upd(l.end_date); }
  const out = [];
  if (!lo) return out;
  const cur = new Date(lo + "T00:00:00"), end = new Date(hi + "T00:00:00");
  while (cur <= end && out.length < 400) { out.push(dateToStr(cur)); cur.setDate(cur.getDate() + 1); }
  return out;
}

function _htmlDecode(lines) {
  const rows = lines.map((l, i) => `<tr><td class="tx-c">${i + 1}</td><td>${_chip(l.kind)}</td><td class="tx-c">${l.hour}</td>
      <td class="tx-left tx-fn">${_escHtml(l.flight_number)}</td><td class="tx-c">${_ddmon(l.start_date)}</td><td class="tx-c">${_ddmon(l.end_date)}</td>
      <td class="tx-c tx-mono">${l.dow}</td><td class="tx-c tx-strong">${l.time_utc.replace(":", "")}</td>
      <td class="tx-c" title="Mã 6 số trong dòng điện văn">${_escHtml(l.issued)}</td><td class="tx-c tx-mono">${_escHtml(l.mid)}</td><td class="tx-c">${_escHtml(l.svc)}</td>
      <td class="tx-left tx-mono tx-raw">${_escHtml(l.normalized)}</td></tr>`).join("");
  return `<table class="tx-matrix tx-decode"><thead><tr><th>STT</th><th>Chiều</th><th>Khung giờ</th><th>Số hiệu</th><th>Từ ngày</th><th>Đến ngày</th><th>DOW</th>
      <th>Giờ slot</th><th>Tàu</th><th>Chặng/Giờ</th><th>SVC</th><th>Dòng điện văn SCR</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function _htmlSlot(lines, dates) {
  const rows = lines.map(l => `<tr><td class="tx-c">${_escHtml(l.web_reg || "")}</td><td class="tx-c">${_escHtml(l.web_sector || l.sector_telex || "")}</td>
      <td class="tx-left tx-fn">${_escHtml(l.flight_number)}</td><td class="tx-c tx-mono">${l.dow}</td><td class="tx-c tx-strong">${l.time_utc.replace(":", "")}</td>
      ${dates.map(d => _txOperates(l, d) ? `<td class="tx-one">1</td>` : `<td class="tx-zero">0</td>`).join("")}</tr>`).join("");
  return `<table class="tx-matrix tx-slot"><thead>
      <tr><th colspan="5" class="tx-corner">Trạng thái slot (1 = có bay)</th>${_monthHeader(dates)}</tr>
      <tr><th>REG</th><th>Sector</th><th>Flt No</th><th>DOW</th><th>Slot</th>${dates.map(_dateTh).join("")}</tr></thead><tbody>${rows}</tbody></table>`;
}

function _htmlCompare(lines, dates) {
  if (lines.length === 0) return `<div class="hint-text" style="padding:14px;">Không có dòng nào.</div>`;
  const rows = lines.map(l => `<tr>
      <td class="tx-left tx-fn">${_escHtml(l.flight_number)}</td><td>${_chip(l.kind)}</td>
      <td class="tx-c">${_escHtml(l.paired ? l.orig_code + "→" + l.dest_code : (l.kind === "D" ? "đến " : "từ ") + l.station)}</td><td class="tx-c tx-strong">${l.time_utc}</td>
      <td class="tx-c tx-mono">${l.dow}</td><td class="tx-c">${_escHtml(l.web_reg || "")}</td><td class="tx-c">${_escHtml(l.web_sector || "")}</td>
      <td class="tx-c"><span class="tx-badge tx-b-${l.result}">${TX_LABEL[l.result]}</span></td>
      <td class="tx-c" title="khớp / lệch / chưa có">${l.n_match}/${l.n_mismatch}/${l.n_missing}</td>
      ${dates.map(d => { const c = (l.cells || {})[d]; return c ? `<td class="tx-${c.s}" ${c.s !== "K" ? `title="${_escHtml(c.t)}"` : ""}>${c.s === "L" ? "lệch" : _escHtml(c.t)}</td>` : "<td></td>"; }).join("")}</tr>`).join("");
  return `<table class="tx-matrix tx-cmp"><thead>
      <tr><th colspan="9" class="tx-corner">So sánh với lịch bay trên web</th>${_monthHeader(dates)}</tr>
      <tr><th>Flt No</th><th>Chiều</th><th>Điểm đến/đi</th><th>Giờ UTC</th><th>DOW</th><th>REG (web)</th><th>Sector (web)</th><th>Kết quả</th><th title="khớp/lệch/chưa có">K/L/C</th>${dates.map(_dateTh).join("")}</tr></thead><tbody>${rows}</tbody></table>`;
}

function _renderTelex(filter, view) {
  if (filter) _txFilter = filter;
  if (view) _txView = view;
  document.querySelectorAll("#telexFilter .help-tab").forEach(b => b.classList.toggle("active", b.dataset.tf === _txFilter));
  document.querySelectorAll("#telexViews .help-tab").forEach(b => b.classList.toggle("active", b.dataset.tv === _txView));
  if (!_tx) return;
  const sm = _tx.summary;
  doc("telexSummary").innerHTML = `<div class="tx-cards">
      ${_stat("all", "Tổng số dòng", sm.lines)}${_stat("khop", "Khớp", sm.khop, "khop")}${_stat("lech", "Lệch", sm.lech, "lech")}${_stat("khong_co", "Chưa có", sm.khong_co, "khong_co")}
      ${sm.errors ? _stat("err", "Không đọc được", sm.errors) : ""}</div>
    <div class="tx-legend">Khớp = đúng chặng và <b>cùng khung giờ</b> (hiện giờ UTC trên web) · Lệch = <b>rê chuột vào ô để xem nội dung lệch</b> · Chưa có = không có chuyến trên web.
      Dòng <b>cất</b> ("K " + giờ trước): mã sân bay là <b>điểm đến</b>. Dòng <b>hạ</b> ("K" liền): mã sân bay là <b>điểm cất cánh</b>. Chặng ghi 2 mã khác nhau: mã 1 = cất, mã 2 = hạ.
      ${(_tx.range && (_tx.range.start || _tx.range.end)) ? `<br>Khoảng ngày so sánh: <b>${_tx.range.start || "…"} → ${_tx.range.end || "…"}</b>` + (sm.skipped ? ` — bỏ qua ${sm.skipped} dòng nằm ngoài khoảng` : "") : ""}</div>`;
  doc("telexSummary").querySelectorAll("[data-goto]").forEach(el => el.addEventListener("click", () => _renderTelex(el.dataset.goto, "compare")));
  doc("telexErrors").innerHTML = (_tx.errors || []).slice(0, 8).map(e => `Dòng ${e.line}: ${_escHtml(e.error)} — <code>${_escHtml(e.raw)}</code>`).join("<br>");
  doc("telexViews").classList.remove("hidden");
  doc("telexFilter").classList.toggle("hidden", _txView !== "compare");
  doc("telexActions").classList.remove("hidden");
  const canStore = isAdminLike() || state.userRole === "mod";
  doc("btnTelexSaveKho").classList.toggle("hidden", !(canStore && _txInput && !_tx.batch_id));
  doc("telexSavedBadge").classList.toggle("hidden", !_tx.batch_id);

  const dates = _txDates();
  const box = doc("telexResult");
  if (_txView === "decode") box.innerHTML = _htmlDecode(_tx.lines);
  else if (_txView === "slot") box.innerHTML = _htmlSlot(_tx.lines, dates);
  else box.innerHTML = _htmlCompare(_tx.lines.filter(l => _txFilter === "all" || l.result === _txFilter), dates);
}

function _txSheets(only) {
  const dates = _txDates();
  const hd = d => { const x = new Date(d + "T00:00:00"); return `${String(x.getDate()).padStart(2, "0")}-Thg${x.getMonth() + 1}`; };
  const out = [];
  out.push(["decode", "Giải mã điện", XLSX.utils.json_to_sheet(_tx.lines.map((l, i) => ({
    "STT": i + 1, "Chiều": l.kind === "D" ? "Cất (DEP)" : "Hạ (ARR)", "Khung giờ": l.hour, "Số hiệu": l.flight_number,
    "Từ ngày": _ddmon(l.start_date), "Đến ngày": _ddmon(l.end_date), "DOW": l.dow, "Giờ slot": l.time_utc.replace(":", ""),
    "Tàu": l.issued, "Chặng/Giờ": l.mid, "SVC": l.svc, "Dòng điện văn SCR": l.normalized,
  })))]);
  const aoa = [
    ["DOO", "", "", "", "", ...dates.map(_dowOf)],
    ["REG", "Sector", "Flt No", "DOW", "Slot", ...dates.map(hd)],
    ..._tx.lines.map(l => [l.web_reg || "", l.web_sector || l.sector_telex || "", l.flight_number, l.dow, l.time_utc.replace(":", ""),
                           ...dates.map(d => _txOperates(l, d) ? 1 : 0)]),
  ];
  out.push(["slot", "Trạng thái slot", XLSX.utils.aoa_to_sheet(aoa)]);
  const base = l => ({
    "DOO": l.dow, "REG (web)": l.web_reg || "", "Sector (web)": l.web_sector || "", "Flt No": l.flight_number,
    "Chiều": l.kind === "D" ? "Cất" : "Hạ", "Điểm đến/đi": l.paired ? `${l.orig_code}-${l.dest_code}` : (l.kind === "D" ? `đến ${l.station}` : `từ ${l.station}`), "Giờ UTC (mã điện)": l.time_utc,
    "Từ ngày": l.start_date, "Đến ngày": l.end_date, "SVC": l.svc, "Kết quả": TX_LABEL[l.result],
    "Số ngày khớp": l.n_match, "Số ngày lệch": l.n_mismatch, "Số ngày chưa có": l.n_missing, "Mã điện": l.raw,
  });
  out.push(["compare", "So sánh với web", XLSX.utils.json_to_sheet(_tx.lines.map(l => {
    const r = base(l);
    for (const d of dates) r[hd(d)] = l.cells[d] ? l.cells[d].t : "";
    return r;
  }))]);
  for (const [name, key] of [["Khớp", "khop"], ["Lệch", "lech"], ["Chưa có", "khong_co"]]) {
    const arr = _tx.lines.filter(l => l.result === key).map(l => ({ ...base(l), "Ghi chú lệch": (l.notes || []).join("; ") }));
    out.push(["compare", name, XLSX.utils.json_to_sheet(arr.length ? arr : [{ "Thông báo": "Không có" }])]);
  }
  if ((_tx.errors || []).length) {
    out.push(["decode", "Không đọc được", XLSX.utils.json_to_sheet(_tx.errors.map(e => ({ "Dòng": e.line, "Nội dung": e.raw, "Lỗi": e.error })))]);
  }
  return out.filter(x => !only || x[0] === only);
}

/** only = "decode" | "slot" | "compare" → just that table; omitted → all tables */
function downloadTelexExcel(only) {
  if (!_tx) return;
  const wb = XLSX.utils.book_new();
  for (const [, name, ws] of _txSheets(only)) XLSX.utils.book_append_sheet(wb, ws, name);
  const tag = { decode: "GiaiMa", slot: "Slot", compare: "SoSanh" }[only] || "TatCa";
  XLSX.writeFile(wb, `MaDien_${tag}_${getCurrentFormattedDate()}.xlsx`);
}

async function copyTelexTable() {
  const t = document.querySelector("#telexResult table");
  if (!t) return;
  const tsv = [...t.rows].map(r => [...r.cells].map(c => {
    const txt = c.innerText.replace(/\s+/g, " ").trim();
    return c.colSpan > 1 ? [txt, ...Array(c.colSpan - 1).fill("")].join("\t") : txt;
  }).join("\t")).join("\n");
  try { await navigator.clipboard.writeText(tsv); showToast("Đã sao chép bảng — dán vào Excel/Word", "success"); }
  catch { alert("Không sao chép được (trình duyệt chặn clipboard)"); }
}

async function saveTelexToKho() {
  if (!_txInput) return;
  const btn = doc("btnTelexSaveKho"); btn.disabled = true;
  try {
    const res = await fetch("/api/telex/compare", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: _txInput.text, save: true, name: doc("telexName").value.trim() || _txInput.name,
                             start_date: _txInput.start_date, end_date: _txInput.end_date }),
    });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(r.detail || `HTTP ${res.status}`);
    _tx = r;
    showToast("Đã lưu lô mã điện và kết quả vào kho mã bay", "success");
    _renderTelex(null, null);
  } catch (e) { alert("Lỗi lưu: " + e.message); }
  finally { btn.disabled = false; }
}

// ─── Kho mã bay (own window, separate from the telex compare window) ─────────
let _kho = null;          // {batch, lines} currently opened
let _khoFilter = "all";

function openKhoModal() {
  _kho = null; _khoView = "list";
  doc("khoDetail").classList.add("hidden");
  doc("khoModalOverlay").classList.remove("hidden");
  loadKhoList();
}

async function loadKhoList() {
  const tb = doc("khoListBody");
  tb.innerHTML = `<tr><td colspan="10" class="hint-text">Đang tải...</td></tr>`;
  try {
    const rows = await fetch("/api/telex/batches").then(r => r.json());
    if (!rows.length) { tb.innerHTML = `<tr><td colspan="10" class="hint-text" style="text-align:center">Kho đang trống — phân tích mã điện và tick "Lưu vào kho mã bay"</td></tr>`; return; }
    const canDel = isAdminLike() || state.userRole === "mod";
    tb.innerHTML = rows.map(b => `<tr data-bid="${b.id}" class="${_kho && _kho.batch.id === b.id ? "tx-sel" : ""}">
      <td><a href="#" onclick="openKhoBatch(${b.id});return false;">${_escHtml(b.name)}</a></td><td>${new Date(b.created_at).toLocaleString("vi-VN")}</td>
      <td>${_escHtml(b.username || "")}</td><td>${(b.range_start || b.range_end) ? `${b.range_start || "…"} → ${b.range_end || "…"}` : "—"}</td>
      <td>${b.n_lines}</td><td class="tx-res-khop">${b.n_match}</td><td class="tx-res-lech">${b.n_mismatch}</td><td class="tx-res-khong_co">${b.n_missing}</td>
      <td style="white-space:nowrap"><button class="btn btn-secondary btn-sm" onclick="openKhoBatch(${b.id})">Xem</button>
        ${canDel ? `<button class="btn btn-danger btn-sm" onclick="deleteTelexBatch(${b.id})">Xoá</button>` : ""}</td></tr>`).join("");
  } catch (e) {
    tb.innerHTML = `<tr><td colspan="10" style="color:var(--danger)">Lỗi: ${_escHtml(e.message)}</td></tr>`;
  }
}

let _khoView = "list";

function _khoNorm(l) {
  return { ...l, notes: l.notes ? l.notes.split(" | ") : [], cells: l.cells || {},
           sector_telex: l.paired ? `${l.orig_code}-${l.dest_code}` : (l.kind === "D" ? `?-${l.station}` : `${l.station}-?`) };
}

async function openKhoBatch(id) {
  try {
    const res = await fetch(`/api/telex/batches/${id}`);
    const r = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(r.detail || `HTTP ${res.status}`);
    r.lines = r.lines.map(_khoNorm);
    _kho = r; _khoFilter = "all";
    doc("khoSearch").value = "";
    doc("khoDetail").classList.remove("hidden");
    document.querySelectorAll("#khoListBody tr").forEach(tr => tr.classList.toggle("tx-sel", tr.dataset.bid == id));
    _renderKho();
  } catch (e) { alert("Lỗi: " + e.message); }
}

function _khoNote(l) {
  if (l.result === "khop") return "Khớp tất cả các ngày";
  if (l.result === "khong_co") return "Chưa có trên web";
  const first = (l.notes[0] || "").replace(/^\d{4}-\d{2}-\d{2}: lệch: /, "");
  return `${l.n_mismatch} ngày lệch${l.n_missing ? `, ${l.n_missing} chưa có` : ""}: ${first}${l.notes.length > 1 ? ` (+${l.notes.length - 1})` : ""}`;
}

function _renderKho() {
  if (!_kho) return;
  const b = _kho.batch, all = _kho.lines;
  const cnt = k => all.filter(l => l.result === k).length;
  doc("khoDetailTitle").innerHTML = `${_escHtml(b.name)} <span class="hint-text">— ${new Date(b.created_at).toLocaleString("vi-VN")} · ${_escHtml(b.username || "")} · năm ${b.year}` +
    `${(b.range_start || b.range_end) ? ` · so sánh ${b.range_start || "…"} → ${b.range_end || "…"}` : ""}</span>`;
  doc("khoCards").innerHTML = _stat("all", "Tổng số mã", all.length, "all") + _stat("khop", "Khớp", cnt("khop"), "khop") +
    _stat("lech", "Lệch", cnt("lech"), "lech") + _stat("khong_co", "Chưa có", cnt("khong_co"), "khong_co");
  doc("khoCards").querySelectorAll("[data-goto]").forEach(el => el.addEventListener("click", () => { _khoFilter = el.dataset.goto; _renderKho(); }));
  document.querySelectorAll("#khoFilter .help-tab").forEach(x => x.classList.toggle("active", x.dataset.kf === _khoFilter));
  document.querySelectorAll("#khoViews .help-tab").forEach(x => x.classList.toggle("active", x.dataset.kv === _khoView));

  const canApply = canEditSectorsHere();
  const nLech = cnt("lech");
  doc("btnKhoApplyAll").classList.toggle("hidden", !(canApply && nLech > 0));
  doc("khoApplyN").textContent = nLech;
  const showFilter = _khoView === "list" || _khoView === "matrix";
  doc("khoFilter").classList.toggle("hidden", !showFilter);
  doc("khoSearch").classList.toggle("hidden", !showFilter);
  doc("khoCompactWrap").classList.toggle("hidden", _khoView !== "list");

  const q = doc("khoSearch").value.trim().toUpperCase();
  const match = l => (_khoFilter === "all" || l.result === _khoFilter) &&
    (!q || l.flight_number.includes(q) || (l.station || "").includes(q) || (l.web_reg || "").toUpperCase().includes(q));
  const rows = showFilter ? all.filter(match) : all;
  const box = doc("khoLines");
  if (_khoView === "decode") { box.innerHTML = _htmlDecode(all); return; }
  if (_khoView === "slot")   { box.innerHTML = _htmlSlot(all, _dateSpan(all)); return; }
  if (_khoView === "matrix") {
    const hasCells = all.some(l => Object.keys(l.cells).length);
    box.innerHTML = (hasCells ? "" : `<div class="hint-text" style="padding:8px;color:#f59e0b;">Lô này lưu trước khi có ma trận ngày — bấm <b>So sánh lại</b> để tạo.</div>`) +
      _htmlCompare(rows, _dateSpan(all));
    return;
  }
  // list view
  if (!rows.length) { box.innerHTML = `<div class="hint-text" style="padding:14px;">Không có mã nào.</div>`; return; }
  const applyBtn = l => (canApply && l.result === "lech")
    ? ` <button class="btn btn-warning btn-sm tx-apply" data-apply="${l.id}" title="Sửa các chặng bay trên web cho giống mã điện này">Áp dụng</button>` : "";
  const noteTitle = l => _escHtml(l.notes.length ? l.notes.join("\n") : _khoNote(l));
  if (doc("khoCompact").checked) {
    box.innerHTML = `<table class="tx-matrix tx-kho-compact"><thead><tr><th>Mã điện</th><th>Trạng thái</th><th>Ghi chú</th></tr></thead><tbody>` +
      rows.map(l => `<tr><td class="tx-left tx-mono tx-raw" style="font-size:12px">${_escHtml(l.raw)}</td>
        <td class="tx-c" style="white-space:nowrap"><span class="tx-badge tx-b-${l.result}">${TX_LABEL[l.result]}</span>${applyBtn(l)}</td>
        <td class="tx-left tx-note" title="${noteTitle(l)}">${_escHtml(_khoNote(l))}</td></tr>`).join("") + `</tbody></table>`;
  } else {
    box.innerHTML = `<table class="tx-matrix"><thead><tr><th>STT</th><th>Chiều</th><th>Số hiệu</th><th>Từ ngày</th><th>Đến ngày</th><th>DOW</th><th>Giờ UTC</th>
      <th>Điểm đến/đi</th><th>SVC</th><th>Kết quả</th><th title="khớp/lệch/chưa có">K/L/C</th><th>REG (web)</th><th>Sector (web)</th><th>Ghi chú</th></tr></thead><tbody>` +
      rows.map(l => `<tr><td class="tx-c">${l.line_no}</td><td>${_chip(l.kind)}</td><td class="tx-left tx-fn">${_escHtml(l.flight_number)}</td>
        <td class="tx-c">${_ddmon(l.start_date)}</td><td class="tx-c">${_ddmon(l.end_date)}</td><td class="tx-c tx-mono">${l.dow}</td><td class="tx-c tx-strong">${l.time_utc}</td>
        <td class="tx-c">${_escHtml(l.paired ? l.orig_code + "→" + l.dest_code : (l.kind === "D" ? "đến " : "từ ") + l.station)}</td><td class="tx-c">${_escHtml(l.svc)}</td>
        <td class="tx-c" style="white-space:nowrap"><span class="tx-badge tx-b-${l.result}">${TX_LABEL[l.result]}</span>${applyBtn(l)}</td>
        <td class="tx-c">${l.n_match}/${l.n_mismatch}/${l.n_missing}</td><td class="tx-c">${_escHtml(l.web_reg)}</td><td class="tx-c">${_escHtml(l.web_sector)}</td>
        <td class="tx-left tx-note" title="${noteTitle(l)}">${_escHtml(_khoNote(l))}</td></tr>`).join("") + `</tbody></table>`;
  }
}

/** Make the web schedule follow the telex for the mismatching days (one line, or every lệch line) */
async function applyKho(lineIds) {
  if (!_kho || !requireSectorEdit()) return;
  const targets = lineIds ? _kho.lines.filter(l => lineIds.includes(l.id)) : _kho.lines.filter(l => l.result === "lech");
  if (!targets.length) return;
  const nDays = targets.reduce((a, l) => a + l.n_mismatch, 0);
  if (!confirm(`Áp dụng ${targets.length} mã lệch (${nDays} ngày) vào lịch bay trên web?\n\n` +
               `Giờ cất/hạ, sân bay của các chặng đó sẽ được SỬA cho giống mã điện (giữ nguyên thời gian bay). ` +
               `Ngày chưa có chuyến trên web không bị đụng tới. Thao tác được ghi vào Lịch sử và không có nút Undo.`)) return;
  try {
    const res = await fetch(`/api/telex/batches/${_kho.batch.id}/apply`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(lineIds ? { line_ids: lineIds } : {}),
    });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(r.detail || `HTTP ${res.status}`);
    showToast(`Đã cập nhật ${r.updated.length} chặng bay trên web` + (r.failed.length ? `, ${r.failed.length} chặng không áp dụng được` : ""), r.failed.length ? "warn" : "success");
    if (r.failed.length) alert("Không áp dụng được:\n" + r.failed.slice(0, 15).map(f => `- ${f.flight} ${f.date}: ${f.reason}`).join("\n") + (r.failed.length > 15 ? `\n... và ${r.failed.length - 15} chặng khác` : ""));
    await openKhoBatch(_kho.batch.id);
    loadKhoList();
    refreshView();
  } catch (e) { alert("Lỗi áp dụng: " + e.message); }
}

async function recompareKho() {
  if (!_kho) return;
  const id = _kho.batch.id;
  try {
    const res = await fetch(`/api/telex/batches/${id}/recompare`, { method: "POST" });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(r.detail || `HTTP ${res.status}`);
    showToast("Đã so sánh lại với lịch bay hiện tại và cập nhật phân loại", "success");
    await openKhoBatch(id); loadKhoList();
  } catch (e) { alert("Lỗi: " + e.message); }
}

function downloadKhoExcel() {
  if (!_kho) return;
  const row = l => ({
    "STT": l.line_no, "Chiều": l.kind === "D" ? "Cất (DEP)" : "Hạ (ARR)", "Số hiệu": l.flight_number, "Từ ngày": l.start_date, "Đến ngày": l.end_date,
    "DOW": l.dow, "Giờ UTC": l.time_utc, "Điểm đến/đi": l.paired ? `${l.orig_code}-${l.dest_code}` : (l.kind === "D" ? `đến ${l.station}` : `từ ${l.station}`),
    "SVC": l.svc, "Kết quả": TX_LABEL[l.result], "Ngày khớp": l.n_match, "Ngày lệch": l.n_mismatch, "Ngày chưa có": l.n_missing,
    "REG (web)": l.web_reg, "Sector (web)": l.web_sector, "Nội dung lệch": l.notes.join("; "), "Mã điện": l.raw,
  });
  const wb = XLSX.utils.book_new();
  const add = (name, arr) => XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(arr.length ? arr.map(row) : [{ "Thông báo": "Không có" }]), name);
  add("Tất cả", _kho.lines);
  add("Khớp", _kho.lines.filter(l => l.result === "khop"));
  add("Lệch", _kho.lines.filter(l => l.result === "lech"));
  add("Chưa có", _kho.lines.filter(l => l.result === "khong_co"));
  XLSX.writeFile(wb, `KhoMaBay_${(_kho.batch.name || "lo").replace(/[^\w\-]+/g, "_")}_${getCurrentFormattedDate()}.xlsx`);
}

async function deleteTelexBatch(id) {
  if (!confirm("Xoá lô mã điện này khỏi kho?")) return;
  const res = await fetch(`/api/telex/batches/${id}`, { method: "DELETE" });
  if (!res.ok) { const d = await res.json().catch(() => ({})); alert("Lỗi: " + (d.detail || res.status)); return; }
  if (_kho && _kho.batch.id === id) { _kho = null; doc("khoDetail").classList.add("hidden"); }
  loadKhoList();
}

// ─── Optimized: move flights out of a maintenance window ─────────────────────
let _optLast = null;   // last result {moved, unresolved, errors} (for the warning modal / Excel)

/** Strict "HH:MM" (e.g. 07:00, 7:05) → "HH:MM", otherwise null */
function parseHM(v) {
  const m = String(v || "").trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  return m ? `${m[1].padStart(2, "0")}:${m[2]}` : null;
}

/** Auto-insert ":" while typing digits (0700 → 07:00) */
function _hmAutoFormat(inp) {
  inp.addEventListener("input", () => {
    let d = inp.value.replace(/[^\d]/g, "").slice(0, 4);
    inp.value = d.length > 2 ? d.slice(0, 2) + ":" + d.slice(2) : d;
  });
}

function optAddRow(pre) {
  const tbody = doc("optTableBody");
  const tr = document.createElement("tr");
  const opts = state.aircraft.map(a => `<option value="${_escHtml(a.registration)}">${_escHtml(a.registration)}</option>`).join("");
  tr.innerHTML = `
    <td><select class="opt-reg" style="min-width:130px;">${opts}</select></td>
    <td><input type="text" class="opt-from" placeholder="hh:mm" maxlength="5" inputmode="numeric" style="width:90px;" /></td>
    <td><input type="text" class="opt-to" placeholder="hh:mm" maxlength="5" inputmode="numeric" style="width:90px;" /></td>
    <td><input type="date" class="opt-date" /></td>
    <td><button class="btn btn-danger btn-sm" title="Xoá dòng"><i class="fas fa-trash"></i></button></td>`;
  tr.querySelector("button").addEventListener("click", () => tr.remove());
  _hmAutoFormat(tr.querySelector(".opt-from")); _hmAutoFormat(tr.querySelector(".opt-to"));
  tbody.appendChild(tr);
  tr.querySelector(".opt-date").value = (pre && pre.date) || state.currentDate;
  if (pre && pre.reg) tr.querySelector(".opt-reg").value = pre.reg;
  if (pre && pre.from) tr.querySelector(".opt-from").value = pre.from;
  if (pre && pre.to) tr.querySelector(".opt-to").value = pre.to;
}

function optRefreshAircraft() {
  const opts = state.aircraft.map(a => `<option value="${_escHtml(a.registration)}">${_escHtml(a.registration)}</option>`).join("");
  document.querySelectorAll("#optTableBody .opt-reg").forEach(sel => { const v = sel.value; sel.innerHTML = opts; if (v) sel.value = v; });
  if (doc("optTableBody") && !doc("optTableBody").children.length) optAddRow();
}

async function applyOptimize() {
  if (!requireSectorEdit()) return;
  const items = [];
  for (const tr of document.querySelectorAll("#optTableBody tr")) {
    const reg = tr.querySelector(".opt-reg").value;
    const st = parseHM(tr.querySelector(".opt-from").value);
    const en = parseHM(tr.querySelector(".opt-to").value);
    const date = tr.querySelector(".opt-date").value;
    if (!reg || !st || !en || !date) { alert("Mỗi dòng cần: tàu bay, giờ bắt đầu, giờ kết thúc (định dạng hh:mm, VD 07:00) và ngày."); return; }
    items.push({ registration: reg, start_time: st, end_time: en, date });
  }
  if (items.length === 0) { alert("Chưa có dòng bảo trì nào."); return; }
  if (!confirm(`Áp dụng Optimized cho ${items.length} dòng bảo trì?\nCác chặng bay trong khung giờ bảo trì sẽ được chuyển sang tàu bay phù hợp.`)) return;

  const btn = doc("btnOptApply");
  btn.disabled = true;
  try {
    const res = await fetch("/api/tools/optimize-maintenance", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items }),
    });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(r.detail || `HTTP ${res.status}`);
    _optLast = r;

    const moved = r.moved || [];
    if (moved.length > 0) {
      history.push({
        label: `Optimized: chuyển ${moved.length} chặng sang tàu khác`,
        undo: async () => { for (const m of moved) await API.updateSector(m.sector_id, { aircraft_id: m.from_aircraft_id }).catch(() => {}); await refreshGantt(); },
        redo: async () => { for (const m of moved) await API.updateSector(m.sector_id, { aircraft_id: m.to_aircraft_id }).catch(() => {}); await refreshGantt(); },
      });
    }
    doc("optResult").textContent = `Đã chuyển ${moved.length} chặng; ${(r.unresolved || []).length} nhóm chặng không có tàu phù hợp.`;
    closeModal("rulesModalOverlay");
    await refreshView();
    _updateOptWarnBadge();
    if ((r.unresolved || []).length > 0 || (r.errors || []).length > 0 || moved.length > 0) showOptWarnModal();
    showToast(`Optimized: đã chuyển ${moved.length} chặng` + ((r.unresolved || []).length ? `, ${(r.unresolved || []).length} nhóm chưa chuyển được` : ""),
              (r.unresolved || []).length ? "warn" : "success");
  } catch (e) {
    alert("Lỗi Optimized: " + e.message);
  } finally {
    btn.disabled = false;
  }
}

function _updateOptWarnBadge() {
  const n = _optLast ? (_optLast.unresolved || []).length : 0;
  const b = doc("btnOptWarn");
  if (!b) return;
  b.style.display = n > 0 ? "" : "none";
  doc("optWarnCount").textContent = n;
}

function showOptWarnModal() {
  if (!_optLast) return;
  const un = _optLast.unresolved || [], mv = _optLast.moved || [], er = _optLast.errors || [];
  doc("optWarnSummary").innerHTML =
    `Đã chuyển <b>${mv.length}</b> chặng · <b style="color:#f59e0b">${un.length}</b> nhóm chặng <b>chưa chuyển được</b> (giữ nguyên)` +
    (er.length ? ` · <span style="color:#ef4444">${er.length} dòng nhập lỗi</span>` : "");
  const rows = un.map(u => `<tr>
      <td>${_escHtml(u.registration)}</td>
      <td style="white-space:nowrap">${_escHtml(u.window)}</td>
      <td>${u.sectors.map(s => `${_escHtml(s.flight_number || "—")} ${_escHtml(s.origin)}→${_escHtml(s.destination)} ${s.dep_utc}–${s.arr_utc}`).join("<br>")}</td>
      <td style="white-space:normal">${_escHtml(u.reason)}</td></tr>`).join("") +
    er.map(e => `<tr><td colspan="4" style="color:#ef4444">Dòng ${e.row}: ${_escHtml(e.error)}</td></tr>`).join("");
  doc("optWarnBody").innerHTML = rows || `<tr><td colspan="4" style="text-align:center;color:var(--text-muted)">Tất cả chặng đã được chuyển thành công.</td></tr>`;
  const box = doc("optMovedBox");
  box.classList.toggle("hidden", mv.length === 0);
  doc("optMovedList").innerHTML = mv.map(m =>
    `${_escHtml(m.flight_date)} ${_escHtml(m.flight_number || "—")} ${_escHtml(m.origin)}→${_escHtml(m.destination)} ${m.dep_utc}–${m.arr_utc}: <b>${_escHtml(m.from_registration)}</b> → <b>${_escHtml(m.to_registration)}</b>`).join("<br>");
  doc("optWarnModalOverlay").classList.remove("hidden");
}

function downloadOptWarnExcel() {
  if (!_optLast) return;
  const un = (_optLast.unresolved || []).map(u => ({
    "Tàu bảo trì": u.registration, "Khung bảo trì (UTC)": u.window,
    "Chặng bay chưa chuyển được": u.sectors.map(s => `${s.flight_number || "—"} ${s.origin}-${s.destination} ${s.dep_utc}-${s.arr_utc}`).join(" | "),
    "Lý do": u.reason,
  }));
  const mv = (_optLast.moved || []).map(m => ({
    "Ngày": m.flight_date, "Số hiệu": m.flight_number || "", "Chặng": `${m.origin}-${m.destination}`,
    "Giờ đi (UTC)": m.dep_utc, "Giờ đến (UTC)": m.arr_utc, "Từ tàu": m.from_registration, "Sang tàu": m.to_registration, "Khung bảo trì": m.window,
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(un.length ? un : [{ "Thông báo": "Không có chặng nào chưa chuyển được" }]), "Chưa chuyển được");
  if (mv.length) XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(mv), "Đã chuyển");
  XLSX.writeFile(wb, `Optimized_${getCurrentFormattedDate()}.xlsx`);
}

// ─── Compare current schedule with a saved file ──────────────────────────────
let _cmp = null;        // last comparison result
let _cmpTab = "added";

function openCompareModal() {
  doc("compareFileInput").value = "";
  doc("compareFrom").value = "";
  doc("compareTo").value = "";
  doc("compareSummary").textContent = "";
  doc("compareResult").innerHTML = "";
  doc("compareTabs").classList.add("hidden");
  doc("btnCompareExcel").classList.add("hidden");
  _cmp = null;
  doc("compareModalOverlay").classList.remove("hidden");
}

async function runCompare() {
  const file = doc("compareFileInput").files[0];
  if (!file) { alert("Chọn file lịch đã lưu cũ trước"); return; }
  const fd = new FormData();
  fd.append("file", file);
  if (doc("compareFrom").value) fd.append("start_date", doc("compareFrom").value);
  if (doc("compareTo").value) fd.append("end_date", doc("compareTo").value);
  const btn = doc("btnRunCompare");
  btn.disabled = true;
  try {
    const res = await fetch("/api/tools/compare", { method: "POST", body: fd });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(r.detail || `HTTP ${res.status}`);
    _cmp = r;
    const s = r.summary;
    doc("compareSummary").innerHTML =
      `File cũ: <b>${s.old_total}</b> chặng · Hiện tại: <b>${s.current_total}</b> chặng · Giống nhau: <b>${s.unchanged}</b> — ` +
      `<span style="color:#22c55e">Không có trong file cũ: <b>${s.added}</b></span> · ` +
      `<span style="color:#ef4444">Bị mất: <b>${s.missing}</b></span> · ` +
      `<span style="color:#f59e0b">Bị chỉnh sửa: <b>${s.modified}</b></span>`;
    doc("compareTabs").classList.remove("hidden");
    doc("btnCompareExcel").classList.remove("hidden");
    _renderCompareTab(s.added ? "added" : s.missing ? "missing" : s.modified ? "modified" : "added");
  } catch (e) {
    alert("Lỗi so sánh: " + e.message);
  } finally {
    btn.disabled = false;
  }
}

function _renderCompareTab(tab) {
  _cmpTab = tab;
  document.querySelectorAll("#compareTabs .help-tab").forEach(b => b.classList.toggle("active", b.dataset.cmp === tab));
  if (!_cmp) return;
  const LIMIT = 500;
  const rows = _cmp[tab] || [];
  if (rows.length === 0) { doc("compareResult").innerHTML = `<div class="hint-text" style="padding:10px;">Không có chặng nào.</div>`; return; }
  let head, body;
  if (tab === "modified") {
    head = "<th>Ngày</th><th>Tàu</th><th>Số hiệu</th><th>Chặng</th><th>Thay đổi (cũ → mới)</th>";
    body = rows.slice(0, LIMIT).map(m => `<tr><td>${m.new.flight_date}</td><td>${_escHtml(m.new.registration)}</td><td>${_escHtml(m.new.flight_number)}</td>
      <td>${_escHtml(m.new.origin)}→${_escHtml(m.new.destination)}</td><td style="white-space:normal">${m.changes.map(_escHtml).join("<br>")}</td></tr>`).join("");
  } else {
    head = "<th>Ngày</th><th>Tàu</th><th>Số hiệu</th><th>Chặng</th><th>Giờ đi</th><th>Giờ đến</th><th>SVC</th><th>Trạng thái</th>";
    body = rows.slice(0, LIMIT).map(r => `<tr><td>${r.flight_date}</td><td>${_escHtml(r.registration)}</td><td>${_escHtml(r.flight_number)}</td>
      <td>${_escHtml(r.origin)}→${_escHtml(r.destination)}</td><td>${r.dep_utc}</td><td>${r.arr_utc}</td><td>${_escHtml(r.service_code)}</td><td>${_escHtml(r.status)}</td></tr>`).join("");
  }
  doc("compareResult").innerHTML = `<table class="data-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>` +
    (rows.length > LIMIT ? `<div class="hint-text" style="padding:6px;">Hiển thị ${LIMIT}/${rows.length} dòng — tải Excel để xem đầy đủ.</div>` : "");
}

function downloadCompareExcel() {
  if (!_cmp) return;
  const s = _cmp.summary;
  const flat = r => ({ "Ngày": r.flight_date, "Tàu": r.registration, "Số hiệu": r.flight_number, "Điểm đi": r.origin, "Điểm đến": r.destination,
                       "Giờ đi (UTC)": r.dep_utc, "Giờ đến (UTC)": r.arr_utc, "SVC": r.service_code, "Trạng thái": r.status });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([
    { "Mục": "File cũ", "Giá trị": _cmp.file },
    { "Mục": "Khoảng ngày so sánh", "Giá trị": `${_cmp.range.start || "—"} → ${_cmp.range.end || "—"}` },
    { "Mục": "Số chặng trong file cũ", "Giá trị": s.old_total },
    { "Mục": "Số chặng hiện tại", "Giá trị": s.current_total },
    { "Mục": "Giống nhau", "Giá trị": s.unchanged },
    { "Mục": "Không có trong file cũ (mới)", "Giá trị": s.added },
    { "Mục": "Bị mất (có trong file cũ, nay không còn)", "Giá trị": s.missing },
    { "Mục": "Bị chỉnh sửa", "Giá trị": s.modified },
  ]), "Tổng hợp");
  const add = (name, arr, empty) => XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(arr.length ? arr : [{ "Thông báo": empty }]), name);
  add("Không có trong file cũ", _cmp.added.map(flat), "Không có");
  add("Bị mất", _cmp.missing.map(flat), "Không có");
  add("Bị chỉnh sửa", _cmp.modified.map(m => ({
    "Ngày (mới)": m.new.flight_date, "Tàu (mới)": m.new.registration, "Số hiệu": m.new.flight_number,
    "Chặng": `${m.new.origin}-${m.new.destination}`, "Thay đổi": m.changes.join("; "),
    "Ngày (cũ)": m.old.flight_date, "Tàu (cũ)": m.old.registration, "Giờ đi cũ": m.old.dep_utc, "Giờ đến cũ": m.old.arr_utc,
    "Giờ đi mới": m.new.dep_utc, "Giờ đến mới": m.new.arr_utc, "SVC cũ": m.old.service_code, "SVC mới": m.new.service_code,
    "Trạng thái cũ": m.old.status, "Trạng thái mới": m.new.status,
  })), "Không có");
  XLSX.writeFile(wb, `SoSanhLich_${getCurrentFormattedDate()}.xlsx`);
}

// ─── Mass SVC by flight number (Quy tắc → SVC theo số hiệu) ──────────────────
async function runSvcMass(dryRun) {
  const payload = {
    flight_number: doc("svcMassFlight").value.trim(),
    service_code : doc("svcMassCode").value,
    start_date   : doc("svcMassFrom").value,
    end_date     : doc("svcMassTo").value,
    dry_run      : !!dryRun,
  };
  const out = doc("svcMassResult");
  if (!payload.flight_number || !payload.start_date || !payload.end_date || !payload.service_code) {
    alert("Nhập đủ số hiệu, service code và khoảng ngày"); return;
  }
  if (payload.end_date < payload.start_date) { alert("Ngày kết thúc phải sau ngày bắt đầu"); return; }
  if (!dryRun && !confirm(`Đổi Service Code của số hiệu ${payload.flight_number} từ ${payload.start_date} đến ${payload.end_date} thành ${payload.service_code}?`)) return;
  try {
    const res = await fetch("/api/sectors/bulk-service-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
    const dates = (data.dates || []);
    const dateTxt = dates.length ? ` (${dates.slice(0, 10).join(", ")}${dates.length > 10 ? "…" : ""})` : "";
    out.innerHTML = dryRun
      ? `Tìm thấy <b>${data.matched}</b> chặng${dateTxt}; <b>${data.would_change}</b> chặng sẽ được đổi sang <b>${payload.service_code}</b>.`
      : `Đã đổi <b>${data.changed}</b>/${data.matched} chặng sang <b>${payload.service_code}</b>.`;
    if (!dryRun) {
      showToast(`Đã cập nhật SVC cho ${data.changed} chặng`, "success");
      await refreshView();
    }
  } catch (e) {
    out.textContent = "Lỗi: " + e.message;
  }
}

function populateServiceCodeSelects() {
  const codes = state.serviceCodes || [];
  const opts = codes.map(sc => `<option value="${sc.code}">${sc.code} - ${sc.status}</option>`).join("")
    || `<option value="J">J - Regular</option>`;

  const svcSel = doc("sectorServiceCode");
  if (svcSel) {
    const prevVal = svcSel.value;
    svcSel.innerHTML = opts;
    if (prevVal) svcSel.value = prevVal;
  }

  const regSvcSel = doc("regSVC");
  if (regSvcSel) {
    const prevVal = regSvcSel.value;
    regSvcSel.innerHTML = opts;
    if (prevVal) regSvcSel.value = prevVal;
  }

  const massSvcSel = doc("svcMassCode");
  if (massSvcSel) {
    const prevVal = massSvcSel.value;
    massSvcSel.innerHTML = opts;
    if (prevVal) massSvcSel.value = prevVal;
  }

  // Timetable export filter: multi-select (no selection = "Tất cả")
  const expSel = doc("expServiceCode");
  if (expSel) {
    const prevSelected = new Set([...expSel.selectedOptions].map(o => o.value));
    expSel.innerHTML = opts;
    for (const opt of expSel.options) {
      if (prevSelected.has(opt.value)) opt.selected = true;
    }
  }
}

async function renderServiceCodeTable() {
  try {
    const codes = await fetch("/api/rules/service-codes").then(r => r.json());
    state.serviceCodes = codes;
    populateServiceCodeSelects();
    const tbody = doc("svcCodeTableBody");
    tbody.innerHTML = "";
    for (const sc of codes) {
      const statusEscaped = sc.status.replace(/'/g, "\\'");
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${sc.code}</td>
        <td>${sc.status}</td>
        <td class="action-cell admin-only">
          <button class="btn btn-secondary btn-sm" onclick="editServiceCode(${sc.id},'${sc.code}','${statusEscaped}')">Sửa</button>
          <button class="btn btn-danger btn-sm" onclick="deleteServiceCode(${sc.id})">Xoá</button>
        </td>`;
      tbody.appendChild(tr);
    }
  } catch {}
}

function editServiceCode(id, code, status) {
  doc("svcCodeId").value = id;
  doc("svcCodeCode").value = code;
  doc("svcCodeStatus").value = status;
  doc("svcCodeFormTitle").textContent = "Chỉnh sửa Service Code";
  doc("svcCodeFormModal").classList.remove("hidden");
}

async function deleteServiceCode(id) {
  if (!confirm("Xoá service code này?")) return;
  try {
    const res = await fetch(`/api/rules/service-codes/${id}`, { method: "DELETE" });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.detail || "Lỗi"); }
    await renderServiceCodeTable();
  } catch (err) { alert("Lỗi: " + err.message); }
}

async function saveServiceCode() {
  const id = doc("svcCodeId").value;
  const code = doc("svcCodeCode").value.toUpperCase().trim();
  const status = doc("svcCodeStatus").value.trim();
  if (!code || !status) { alert("Điền đầy đủ thông tin"); return; }
  try {
    const method = id ? "PUT" : "POST";
    const url = id ? `/api/rules/service-codes/${id}` : "/api/rules/service-codes";
    const res = await fetch(url, {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, status }),
    });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.detail || "Lỗi"); }
    doc("svcCodeFormModal").classList.add("hidden");
    await renderServiceCodeTable();
  } catch (err) { alert("Lỗi: " + err.message); }
}

// ─── Airports tab (inside Rules modal) ───────────────────────────────────────
async function renderAirportTable() {
  const isAdmin = isEditorRole();
  const tbody = doc("airportTableBody");
  tbody.innerHTML = "";
  for (const ap of Object.values(state.airports)) {
    const isDom = ap.is_domestic;
    const typeLabel = isDom ? "Nội địa" : "Quốc tế";
    const typeClass = isDom ? "tag-domestic" : "tag-intl";
    const curfewLabel = (ap.curfew_open && ap.curfew_close)
      ? `${ap.curfew_open} – ${ap.curfew_close}`
      : "24/24";
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><strong>${ap.code}</strong></td>
      <td>${ap.name}</td>
      <td>+${ap.timezone_offset}</td>
      <td>${curfewLabel}</td>
      <td><span class="${typeClass}">${typeLabel}</span></td>
      <td class="action-cell admin-only" style="display:${isAdmin ? "" : "none"}">
        <button class="btn btn-secondary btn-sm" onclick="editAirport('${ap.code}')">Sửa</button>
        <button class="btn btn-danger btn-sm" onclick="deleteAirport('${ap.code}')">Xoá</button>
      </td>`;
    tbody.appendChild(tr);
  }
}

function editAirport(code) {
  const ap = state.airports[code];
  if (!ap) return;
  doc("apCode").value = code;
  doc("apCodeInput").value = code;
  doc("apCodeInput").disabled = true;
  doc("apName").value = ap.name;
  doc("apTZ").value = ap.timezone_offset;
  doc("apType").value = ap.is_domestic ? "domestic" : "international";
  doc("apCurfewOpen").value = ap.curfew_open || "";
  doc("apCurfewClose").value = ap.curfew_close || "";
  doc("airportFormTitle").textContent = "Chỉnh sửa sân bay";
  doc("airportFormModal").classList.remove("hidden");
}

async function deleteAirport(code) {
  if (!confirm(`Xoá sân bay ${code}?`)) return;
  await API.deleteAirport(code).catch(e => { alert("Lỗi: " + e.message); return; });
  state.airports = Object.fromEntries((await API.getAirports()).map(ap => [ap.code, ap]));
  await renderAirportTable();
  await refreshGantt();
}

async function saveAirport() {
  const code = doc("apCodeInput").value.toUpperCase().trim();
  const name = doc("apName").value.trim();
  const tz   = parseFloat(doc("apTZ").value);
  const apType = doc("apType").value;
  const isDom = apType === "domestic";
  const curfewOpen  = doc("apCurfewOpen").value || null;
  const curfewClose = doc("apCurfewClose").value || null;
  if (!code || !name || isNaN(tz)) { alert("Điền đầy đủ thông tin"); return; }
  const existing = doc("apCode").value;
  const payload = { code, name, timezone_offset: tz, is_domestic: isDom, curfew_open: curfewOpen, curfew_close: curfewClose };
  try {
    if (existing) await API.updateAirport(existing, payload);
    else          await API.createAirport(payload);
    doc("airportFormModal").classList.add("hidden");
    doc("apCodeInput").disabled = false;
    doc("apCode").value = "";
    doc("apCurfewOpen").value = "";
    doc("apCurfewClose").value = "";
    state.airports = Object.fromEntries((await API.getAirports()).map(ap => [ap.code, ap]));
    // Sync TAT rules: update is_domestic for ALL TAT rules matching this airport code
    const allTatRules = await API.getTATRules().catch(() => []);
    const syncPromises = [];
    for (const r of allTatRules) {
      if (r.station === code && r.is_domestic !== isDom) {
        syncPromises.push(
          API.updateTATRule(r.id, { station: r.station, min_tat_minutes: r.min_tat_minutes, is_domestic: isDom }).catch(() => {})
        );
      }
    }
    if (syncPromises.length > 0) await Promise.all(syncPromises);
    await Promise.all([renderAirportTable(), renderTATTable()]);
    await refreshGantt();
  } catch (e) { alert("Lỗi: " + e.message); }
}

// ─── Export timetable modal ───────────────────────────────────────────────────
async function openExportModal() {
  const today = state.currentDate;
  const firstOfMonth = today.slice(0, 8) + "01";
  const lastOfMonth  = dateToStr(new Date(new Date(today).getFullYear(), new Date(today).getMonth() + 1, 0));
  doc("expStart").value = firstOfMonth;
  doc("expEnd").value   = lastOfMonth;
  // Populate aircraft multi-select
  const acSel = doc("expAircraft");
  if (acSel) {
    acSel.innerHTML = ''; // No "all" option needed for multi-select
    const acList = (state.aircraft || []).filter(a => a.registration_id); // exclude TẠM
    acList.sort((a, b) => (a.line_order || 0) - (b.line_order || 0));
    for (const ac of acList) {
      const opt = document.createElement("option");
      opt.value = ac.registration;
      opt.textContent = ac.registration + (ac.name ? ` (${ac.name})` : "");
      acSel.appendChild(opt);
    }
  }
  doc("exportModalOverlay").classList.remove("hidden");
  doc("exportResult").innerHTML = "";
  populateServiceCodeSelects();
}

async function runExport() {
  const svcSel = doc("expServiceCode");
  const selectedSvcCodes = svcSel ? [...svcSel.selectedOptions].map(o => o.value) : [];
  const displayMode = doc("expDisplay").value;

  // "Theo Slot" only supports a single day — force period_end = period_start.
  if (displayMode === "slot" && doc("expEnd").value !== doc("expStart").value) {
    doc("expEnd").value = doc("expStart").value;
  }

  const params = {
    period_start: doc("expStart").value,
    period_end  : displayMode === "slot" ? doc("expStart").value : doc("expEnd").value,
    mode        : displayMode === "slot" ? "daily" : doc("expMode").value,
    timezone    : doc("expTZ").value,
    service_codes: selectedSvcCodes.length > 0 ? selectedSvcCodes : null,
  };
  try {
    const data = await API.exportTimetable(params);
    state.lastExportData = data;
    data.period_start = params.period_start;
    data.period_end   = params.period_end;
    data.displayMode = displayMode;   // "flat" | "grouped" | "slot"
    renderTimetableTable(data);
  } catch (e) {
    alert("Lỗi: " + e.message);
  }
}

function renderTimetableTable(data) {
  const el = doc("exportResult");
  el.innerHTML = "";

  // Sort buttons bar — placed in its own container OUTSIDE the scrollable result area
  const sortContainer = doc("ttSortBarContainer");
  sortContainer.innerHTML = "";
  const sortBar = document.createElement("div");
  sortBar.style.cssText = "margin:8px 0;display:flex;gap:6px;align-items:center;flex-wrap:wrap;";
  const overrideCount = Object.keys(state._crewSetOverrides || {}).length;
  const overrideBadge = overrideCount > 0
    ? `<span class="tt-override-badge" title="Có gán Crew Set thủ công">${overrideCount} gán thủ công</span>
       <button class="btn btn-danger btn-sm" id="btnClearAllOverrides">✕ Xóa tất cả gán</button>`
    : "";
  sortBar.innerHTML = `
    <span style="font-size:11px;color:var(--text-muted);">Sắp xếp:</span>
    <button class="btn btn-secondary btn-sm tt-sort-btn" data-sort="default">Mặc định (Tàu → Chặng)</button>
    <button class="btn btn-secondary btn-sm tt-sort-btn" data-sort="route">Theo đường bay</button>
    ${overrideBadge}
  `;
  sortContainer.appendChild(sortBar);
  if (overrideCount > 0) {
    sortBar.querySelector("#btnClearAllOverrides").addEventListener("click", () => {
      state._crewSetOverrides = {};
      renderTimetableTable(state.lastExportData);
    });
  }

  // Store original data for re-sorting / re-filtering
  state._ttDisplayData = data;
  state._ttAllRows = data.rows;          // unfiltered master copy
  state._ttActiveRoutes = new Set();     // empty = show all

  // ── Build route filter chips ───────────────────────────────────────
  const routeSet = new Set();
  for (const r of data.rows) {
    const rt = r.route || (r.origin + "-" + r.destination);
    routeSet.add(rt);
  }
  const routes = [...routeSet].sort();
  const filterWrap = doc("ttRouteFilterWrap");
  const chipsEl    = doc("ttRouteFilterChips");
  chipsEl.innerHTML = "";
  if (routes.length > 0) {
    filterWrap.classList.remove("hidden");
    filterWrap.style.display = "flex";
    for (const rt of routes) {
      const chip = document.createElement("button");
      chip.className = "btn btn-secondary btn-sm tt-route-chip";
      chip.dataset.route = rt;
      chip.textContent = rt;
      chip.style.cssText = "font-size:10px;padding:2px 8px;border-radius:12px;";
      chip.addEventListener("click", () => {
        const parts = rt.split("-");
        const reverseRt = parts.length === 2 ? (parts[1] + "-" + parts[0]) : null;
        const isActive = chip.classList.contains("active");
        // Toggle this chip + its reverse pair
        if (isActive) {
          chip.classList.remove("active");
          state._ttActiveRoutes.delete(rt);
          if (reverseRt) {
            state._ttActiveRoutes.delete(reverseRt);
            const revChip = chipsEl.querySelector(`[data-route="${reverseRt}"]`);
            if (revChip) revChip.classList.remove("active");
          }
        } else {
          chip.classList.add("active");
          state._ttActiveRoutes.add(rt);
          if (reverseRt) {
            state._ttActiveRoutes.add(reverseRt);
            const revChip = chipsEl.querySelector(`[data-route="${reverseRt}"]`);
            if (revChip) revChip.classList.add("active");
          }
        }
        _applyTTFilter(el, sortBar);
      });
      chipsEl.appendChild(chip);
    }
    doc("btnTTFilterClear").onclick = () => {
      state._ttActiveRoutes.clear();
      chipsEl.querySelectorAll(".tt-route-chip").forEach(c => c.classList.remove("active"));
      _applyTTFilter(el, sortBar);
    };
  } else {
    filterWrap.classList.add("hidden");
  }

  // Bind sort buttons
  sortBar.querySelectorAll(".tt-sort-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      sortBar.querySelectorAll(".tt-sort-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      _applyTTSort(btn.dataset.sort, el, sortBar);
    });
  });
  // Mark default as active
  sortBar.querySelector('[data-sort="default"]').classList.add("active");

  // Apply all filters to initial render
  const filteredRows = _applyAllTTFilters(data.rows);
  _renderTTRows(el, { ...data, rows: filteredRows });
}

/** Classify a timetable row as domestic or international.
 *  Domestic = both origin and destination have is_domestic === true */
function _isTTRowDomestic(r) {
  const orig = r.origin || (r.route && r.route.split("-")[0]);
  const dest = r.destination || (r.route && r.route.split("-")[1]);
  const apO = state.airports[orig];
  const apD = state.airports[dest];
  const oDom = apO && apO.is_domestic;
  const dDom = apD && apD.is_domestic;
  return oDom && dDom;
}

/** Apply dom/intl filter to rows */
function _applyDomIntlFilter(rows) {
  const filter = doc("expDomIntl") ? doc("expDomIntl").value : "all";
  if (filter === "domestic") return rows.filter(r => _isTTRowDomestic(r));
  if (filter === "international") return rows.filter(r => !_isTTRowDomestic(r));
  return rows;
}

/** Apply all UI filters (dom/intl + aircraft) to rows */
function _applyAllTTFilters(rows) {
  rows = _applyDomIntlFilter(rows);
  
  // Multi-select aircraft filter
  const acSel = doc("expAircraft");
  if (acSel) {
    const selectedAircraft = Array.from(acSel.selectedOptions).map(o => o.value);
    if (selectedAircraft.length > 0) {
      rows = rows.filter(r =>
        selectedAircraft.includes(r.aircraft_reg || "") ||
        selectedAircraft.some(ac => (r.aircraft || "").includes(ac))
      );
    }
  }
  
  return rows;
}

/** Apply current route filter, then re-sort and render */
function _applyTTFilter(el, sortBar) {
  const d = state._ttDisplayData;
  if (!d) return;
  let rows = _applyAllTTFilters(state._ttAllRows);
  if (state._ttActiveRoutes && state._ttActiveRoutes.size > 0) {
    // Build pair-aware set: for each selected route, also include its reverse
    const pairSet = new Set();
    for (const rt of state._ttActiveRoutes) {
      pairSet.add(rt);
      const parts = rt.split("-");
      if (parts.length === 2) pairSet.add(parts[1] + "-" + parts[0]);
    }
    rows = rows.filter(r => {
      const rt = r.route || (r.origin + "-" + r.destination);
      return pairSet.has(rt);
    });
  }
  const activeBtn = sortBar.querySelector(".tt-sort-btn.active");
  const mode = activeBtn ? activeBtn.dataset.sort : "default";
  const sorted = _sortTTRows([...rows], mode);
  _renderTTRows(el, { ...d, rows: sorted });
}

/** Sort + render triggered by sort button click */
function _applyTTSort(sortMode, el, sortBar) {
  const d = state._ttDisplayData;
  if (!d) return;
  let rows = _applyAllTTFilters(state._ttAllRows);
  if (state._ttActiveRoutes && state._ttActiveRoutes.size > 0) {
    // Build pair-aware set: for each selected route, also include its reverse
    const pairSet = new Set();
    for (const rt of state._ttActiveRoutes) {
      pairSet.add(rt);
      const parts = rt.split("-");
      if (parts.length === 2) pairSet.add(parts[1] + "-" + parts[0]);
    }
    rows = rows.filter(r => {
      const rt = r.route || (r.origin + "-" + r.destination);
      return pairSet.has(rt);
    });
  }
  const sorted = _sortTTRows([...rows], sortMode);
  _renderTTRows(el, { ...d, rows: sorted });
}

/** Pure sort function for timetable rows */
function _sortTTRows(sorted, sortMode) {
  if (sortMode === "route") {
    const _pairKey = (r) => {
      const o = r.origin || r.route.split("-")[0];
      const d = r.destination || r.route.split("-")[1];
      return [o, d].sort().join("-");
    };
    const _isOutbound = (r) => {
      const o = r.origin || r.route.split("-")[0];
      const d = r.destination || r.route.split("-")[1];
      return o < d ? 0 : 1;
    };
    const _sortDate = (r) => r.date_range || r.flight_date || "";
    sorted.sort((a, b) => {
      const pkA = _pairKey(a); const pkB = _pairKey(b);
      if (pkA !== pkB) return pkA.localeCompare(pkB);
      const obA = _isOutbound(a); const obB = _isOutbound(b);
      if (obA !== obB) return obA - obB;
      const dA = _sortDate(a); const dB = _sortDate(b);
      if (dA !== dB) return dA.localeCompare(dB);
      const depA = a.dep_display || a.dep_utc || "";
      const depB = b.dep_display || b.dep_utc || "";
      return depA.localeCompare(depB);
    });
  } else {
    sorted.sort((a, b) => {
      const loA = a.line_order ?? 0; const loB = b.line_order ?? 0;
      if (loA !== loB) return loA - loB;
      const acA = a.aircraft_reg || (a.aircraft ? a.aircraft.join(",") : "");
      const acB = b.aircraft_reg || (b.aircraft ? b.aircraft.join(",") : "");
      if (acA !== acB) return acA.localeCompare(acB);
      const dateA = a.date_range || a.flight_date || "";
      const dateB = b.date_range || b.flight_date || "";
      if (dateA !== dateB) return dateA.localeCompare(dateB);
      const depA = a.dep_display || "";
      const depB = b.dep_display || "";
      if (depA !== depB) return depA.localeCompare(depB);
      const rtA = a.route || (a.origin + "-" + a.destination);
      const rtB = b.route || (b.origin + "-" + b.destination);
      return rtA.localeCompare(rtB);
    });
  }
  return sorted;
}

function _renderTTRows(container, data) {
  // Remove existing table and summary if any
  const oldTable = container.querySelector(".tt-table");
  if (oldTable) oldTable.remove();
  const oldSummaryTop = container.querySelector(".roster-summary");
  if (oldSummaryTop) oldSummaryTop.remove();

  const displayMode = data.displayMode || "flat";
  const showRoster = !!state._rosterColsVisible;

  // AC label map: aircraft registration → "AC1", "AC2", ...
  const acMap = _buildAcMap();

  // ── "Theo Slot" matrix view (single day only) ────────────────────────────
  if (displayMode === "slot") {
    _renderSlotTable(container, data.rows || [], acMap);
    return;
  }

  // ── Roster eligibility checks ────────────────────────────────────────────
  const activeSortBtn = document.querySelector("#ttSortBarContainer .tt-sort-btn.active");
  const currentSort = activeSortBtn ? activeSortBtn.dataset.sort : "default";
  const isSingleDate = data.period_start && data.period_end
    ? data.period_start === data.period_end
    : new Set((data.rows || []).map(r => r.flight_date).filter(Boolean)).size === 1;
  const isDefaultSort = currentSort === "default";

  // rosterBlocked: roster button is ON but conditions not met → show warning, hide cols
  let rosterBlockReason = "";
  if (showRoster && !isSingleDate) rosterBlockReason = "Không thể tính Roster: vui lòng chọn cùng một ngày (Từ ngày = Đến ngày).";
  else if (showRoster && !isDefaultSort) rosterBlockReason = "Không thể tính Roster: vui lòng chọn chế độ sắp xếp Mặc định (Tàu → Chặng).";

  const isDailyRoster = showRoster && !rosterBlockReason && data.mode === "daily";

  // For daily-roster mode, sort rows by (aircraft_reg, dep_display) so crew sets are consecutive
  let displayRows = data.rows;
  if (isDailyRoster) {
    displayRows = [...data.rows].sort((a, b) => {
      const ac = (a.aircraft_reg || "").localeCompare(b.aircraft_reg || "");
      if (ac !== 0) return ac;
      return timeToMin(a.dep_display || "00:00") - timeToMin(b.dep_display || "00:00");
    });
  }

  // Compute per-row roster data (pair-step FDP algorithm)
  let rosterData = showRoster ? _computeRosterForRows(displayRows) : null;

  // Apply any manual crew-set overrides on top of auto-computed data
  if (isDailyRoster && rosterData && state._crewSetOverrides && Object.keys(state._crewSetOverrides).length > 0) {
    rosterData = applyCrewSetOverrides(displayRows, rosterData, state._crewSetOverrides);
  }

  // ── Build rowspan spans for daily-roster mode ──────────────────────────────
  // spans[i] = { rowspan, isFirst, totalBlock, info, reg }
  // rowspan=0 means this row's roster cells are covered by a previous rowspan → emit nothing
  const spans = [];
  if (isDailyRoster && rosterData) {
    let i = 0;
    while (i < displayRows.length) {
      const r = displayRows[i];
      const info = rosterData[i];
      const reg = r.aircraft_reg || "";
      if (!info || !reg) {
        spans.push({ rowspan: 1, isFirst: true, totalBlock: r.block_time_minutes || 0, info: null, reg });
        i++;
        continue;
      }
      // Find consecutive run with same (aircraft_reg, crewSet)
      let j = i + 1;
      while (j < displayRows.length) {
        const ij = rosterData[j];
        if (!ij || displayRows[j].aircraft_reg !== reg || ij.crewSet !== info.crewSet) break;
        j++;
      }
      const runLen = j - i;
      let totalBlock = 0;
      for (let k = i; k < j; k++) totalBlock += (displayRows[k].block_time_minutes || 0);
      spans.push({ rowspan: runLen, isFirst: true, totalBlock, info, reg });
      for (let k = i + 1; k < j; k++) {
        spans.push({ rowspan: 0, isFirst: false, totalBlock: 0, info, reg });
      }
      i = j;
    }
  }

  // Roster extra header cells — Crew Set first so grouping is visually clear
  // When blocked, hide all roster columns
  const rHdr = (showRoster && !rosterBlockReason)
    ? `<th class="roster-col">Crew Set</th><th class="roster-col">AC</th><th class="roster-col">Flight Time</th><th class="roster-col">Sign On</th><th class="roster-col">Sign Off</th><th class="roster-col">FDP</th><th class="roster-col">Duty Time</th><th class="roster-col">Type</th><th class="roster-col">Crew Rest</th>`
    : "";

  // Extra timezone column: when the main display is UTC, show an additional
  // "Local Time" column (and vice-versa when main display is LCT, show UTC).
  // flight_date / Day are NOT affected by this — they always follow the main
  // selected timezone (data.timezone), per the existing override logic in
  // export.py (LCT mode overrides flight_date/day_of_week to the LCT date).
  const extraTzLabel = data.timezone === "UTC" ? "Local Time" : "UTC";
  const extraTzHdr = `<th>Cất (${extraTzLabel})</th><th>Hạ (${extraTzLabel})</th>`;
  function extraTzCells(r) {
    const dep = data.timezone === "UTC" ? r.dep_lct : r.dep_utc;
    const arr = data.timezone === "UTC" ? r.arr_lct : r.arr_utc;
    return `<td>${dep || ""}</td><td>${arr || ""}</td>`;
  }


  // Cache flat per-row roster data for Excel export
  // Each entry: { crewSet, acLabel, ft, signOn, signOff, fdp, dutyTime, crewRestType, crewRest } or null
  if (isDailyRoster && spans.length > 0) {
    state._lastRosterRows = spans.map((sp, i) => {
      if (!sp.info) return null;
      const info = sp.info;
      // dutyTime = signOff - signOn (minutes)
      let dutyMin = info.signOffAbsMin - info.signOnMin;
      if (dutyMin < 0) dutyMin += 1440;
      // base vs out-base
      const isBase = info.firstOrigin && info.lastDest
        ? info.firstOrigin === info.lastDest
        : true;  // assume base if unknown
      // Crew Rest
      let crewRestMin;
      if (isBase) {
        // base: max(dutyTime, 12h)
        crewRestMin = Math.max(dutyMin, 720);
      } else {
        // out-base: clamp(dutyTime, 10h, 12h)
        crewRestMin = Math.min(Math.max(dutyMin, 600), 720);
      }
      return {
        crewSet:      info.crewSet,
        acLabel:      acMap[displayRows[i] && displayRows[i].aircraft_reg] || (displayRows[i] && displayRows[i].aircraft_reg) || "",
        ft:           minToHHMM(sp.totalBlock),
        signOn:       minToHHMM((info.signOnMin + 1440) % 1440),
        signOff:      minToHHMM(info.signOffAbsMin % 1440),
        fdp:          minToHHMM(info.fdp),
        dutyTime:     minToHHMM(dutyMin),
        crewRestType: isBase ? "Base" : "Out-base",
        crewRest:     minToHHMM(crewRestMin),
      };
    });
  } else {
    state._lastRosterRows = null;
  }

  /** Emit warning banner if roster is blocked */
  function maybeRosterWarning() {
    if (rosterBlockReason) {
      container.insertAdjacentHTML("beforeend",
        `<div class="roster-warning">${rosterBlockReason}</div>`);
    }
  }

  /** Build roster cells.  For daily-roster mode uses pre-built spans (with rowspan + merged block time).
   *  For other modes falls back to per-row estimate. */
  function rosterCells(r, idx) {
    if (!showRoster || rosterBlockReason) return "";

    // ── Daily mode: use spans ─────────────────────────────────────────────
    if (spans.length > 0) {
      const span = spans[idx];
      if (!span || !span.isFirst) return ""; // covered by rowspan above
      const acLabel = acMap[span.reg] || "—";
      const flightTime = minToHHMM(span.totalBlock);
      const rs = span.rowspan > 1 ? ` rowspan="${span.rowspan}"` : "";
      const info = span.info;
      if (info) {
        const signOnTime  = minToHHMM((info.signOnMin + 1440) % 1440);
        const signOffTime = minToHHMM(info.signOffAbsMin % 1440);
        const fdpStr      = minToHHMM(info.fdp);
        let dutyMin = info.signOffAbsMin - info.signOnMin;
        if (dutyMin < 0) dutyMin += 1440;
        const dutyStr = minToHHMM(dutyMin);
        const isBase = info.firstOrigin && info.lastDest ? info.firstOrigin === info.lastDest : true;
        const crewRestMin = isBase ? Math.max(dutyMin, 720) : Math.min(Math.max(dutyMin, 600), 720);
        const crewRestStr = minToHHMM(crewRestMin);
        const crewRestType = isBase ? "Base" : "Out-base";
        return `<td${rs} class="roster-col">${info.crewSet}</td><td${rs} class="roster-col">${acLabel}</td><td${rs} class="roster-col">${flightTime}</td><td${rs} class="roster-col">${signOnTime}</td><td${rs} class="roster-col">${signOffTime}</td><td${rs} class="roster-col">${fdpStr}</td><td${rs} class="roster-col">${dutyStr}</td><td${rs} class="roster-col roster-col-type">${crewRestType}</td><td${rs} class="roster-col">${crewRestStr}</td>`;
      }
      return `<td${rs} class="roster-col">—</td><td${rs} class="roster-col">${acLabel}</td><td${rs} class="roster-col">${flightTime}</td><td${rs} class="roster-col">—</td><td${rs} class="roster-col">—</td><td${rs} class="roster-col">—</td><td${rs} class="roster-col">—</td><td${rs} class="roster-col">—</td><td${rs} class="roster-col">—</td>`;
    }

    // ── Fallback: non-daily or no span data ──────────────────────────────
    const reg = r.aircraft_reg || (r.aircraft ? r.aircraft[0] : "");
    const acLabel = acMap[reg] || "—";
    const flightTime = r.block_time_minutes ? minToHHMM(r.block_time_minutes) : "—";
    const info = rosterData && rosterData[idx];
    if (info) {
      const signOnTime  = minToHHMM((info.signOnMin + 1440) % 1440);
      const signOffTime = minToHHMM(info.signOffAbsMin % 1440);
      const fdpStr      = minToHHMM(info.fdp);
      let dutyMin = info.signOffAbsMin - info.signOnMin;
      if (dutyMin < 0) dutyMin += 1440;
      const dutyStr = minToHHMM(dutyMin);
      const isBase = info.firstOrigin && info.lastDest ? info.firstOrigin === info.lastDest : true;
      const crewRestMin = isBase ? Math.max(dutyMin, 720) : Math.min(Math.max(dutyMin, 600), 720);
      return `<td class="roster-col">${info.crewSet}</td><td class="roster-col">${acLabel}</td><td class="roster-col">${flightTime}</td><td class="roster-col">${signOnTime}</td><td class="roster-col">${signOffTime}</td><td class="roster-col">${fdpStr}</td><td class="roster-col">${dutyStr}</td><td class="roster-col roster-col-type">${isBase ? "Base" : "Out-base"}</td><td class="roster-col">${minToHHMM(crewRestMin)}</td>`;
    }
    const rule = _getRosterRule(r.dep_display || r.dep_utc || "06:00", 1);
    const soMin = rule ? rule.sign_on_minutes : 60;
    const sfMin = rule ? rule.sign_off_minutes : 30;
    const depMin = timeToMin(r.dep_display || r.dep_utc || "00:00");
    const arrMin_ = timeToMin(r.arr_display || r.arr_utc || "00:00");
    const signOnTime  = minToHHMM((depMin - soMin + 1440) % 1440);
    const signOffTime = minToHHMM((arrMin_ + sfMin) % 1440);
    let fdpMin = (arrMin_ + sfMin) - (depMin - soMin);
    if (fdpMin < 0) fdpMin += 1440;
    const dutyStr2 = minToHHMM(fdpMin);
    const crewRestMin2 = Math.max(fdpMin, 720);
    return `<td class="roster-col">1</td><td class="roster-col">${acLabel}</td><td class="roster-col">${flightTime}</td><td class="roster-col">${signOnTime}</td><td class="roster-col">${signOffTime}</td><td class="roster-col">${minToHHMM(fdpMin)}</td><td class="roster-col">${dutyStr2}</td><td class="roster-col roster-col-type">Base</td><td class="roster-col">${minToHHMM(crewRestMin2)}</td>`;
  }

  if (displayMode === "grouped") {
    maybeRosterWarning();
    // ── Grouped display: route shown once, sub-rows for each flight ──
    const sorted = _sortTTRows([...displayRows], "route");
    const hdr = `<tr>
      <th>Tàu</th><th>Chặng bay</th><th>Chuyến</th><th>SVC</th>
      <th>Cất (${data.timezone})</th><th>Hạ (${data.timezone})</th>${extraTzHdr}
      <th>Block</th><th>Ngày bay</th><th>Day</th><th>Số CB</th><th>Ghế</th><th>Distance</th>${rHdr}</tr>`;
    let rowsHtml = "";
    let lastRoute = "";
    sorted.forEach((r, idx) => {
      const route = r.route || (r.origin + "-" + r.destination);
      const showRoute = route !== lastRoute;
      lastRoute = route;
      const acDisplay = r.aircraft_reg || (r.aircraft ? r.aircraft.join(", ") : "");
      rowsHtml += `<tr>
        <td>${acDisplay}</td>
        <td style="font-weight:${showRoute ? "bold" : "normal"}">${showRoute ? route : ""}</td>
        <td>${r.flight_number || ""}</td>
        <td>${r.service_code || "J"}</td>
        <td>${r.dep_display}</td><td>${r.arr_display}</td>${extraTzCells(r)}
        <td>${minToHHMM(r.block_time_minutes)}</td>
        
        <td>${r.date_range || r.flight_date || ""}</td>
        <td>${r.day_of_week || ""}</td>
        <td>${r.flight_count || 1}</td>
        <td>${r.total_seats || r.seats || 0}</td>
        <td>${r.distance_km || ""}</td>
        ${rosterCells(r, idx)}</tr>`;
    });
    container.insertAdjacentHTML("beforeend",
      `<table class="tt-table"><thead>${hdr}</thead><tbody>${rowsHtml}</tbody></table>`);
  } else if (data.mode === "daily") {
    // ── Roster summary boxes (rendered BEFORE the table) ─────────────────────
    if (isDailyRoster && spans.length > 0) {
      const csStats = {};
      for (const span of spans) {
        if (span.isFirst && span.info) {
          const cs = span.info.crewSet;
          if (!csStats[cs]) csStats[cs] = { ft: 0, fdp: span.info.fdp };
          csStats[cs].ft += span.totalBlock;
        }
      }
      const csCount  = Object.keys(csStats).length;
      const totalFT  = Object.values(csStats).reduce((s, v) => s + v.ft,  0);
      const totalFDP = Object.values(csStats).reduce((s, v) => s + v.fdp, 0);
      const avgFT    = csCount > 0 ? Math.round(totalFT / csCount) : 0;
      container.insertAdjacentHTML("beforeend",
        `<div class="roster-summary">
          <div class="roster-stat-box">
            <div class="roster-stat-label">Average FT</div>
            <div class="roster-stat-value">${minToHHMM(avgFT)}</div>
          </div>
          <div class="roster-stat-box">
            <div class="roster-stat-label">Số Crew Set</div>
            <div class="roster-stat-value">${csCount}</div>
          </div>
          <div class="roster-stat-box">
            <div class="roster-stat-label">Tổng FDP</div>
            <div class="roster-stat-value">${minToHHMM(totalFDP)}</div>
          </div>
        </div>`);
    } else {
      maybeRosterWarning();
    }
    const hdr = `<tr>
      <th>Tàu</th><th>Chặng bay</th><th>Chuyến</th><th>SVC</th>
      <th>Cất (${data.timezone})</th><th>Hạ (${data.timezone})</th>${extraTzHdr}
      <th>Block</th><th>Ngày bay</th><th>Day</th><th>Số CB</th><th>Ghế</th><th>Distance</th>${rHdr}</tr>`;
    const rowsHtml = displayRows.map((r, idx) => {
      const isManual = state._crewSetOverrides && state._crewSetOverrides[_rowKey(r)] !== undefined;
      return `<tr data-row-idx="${idx}" data-row-key="${_rowKey(r)}"${isManual ? ' class="tt-row-manual"' : ""}>
      <td>${r.aircraft_reg}</td>
      <td>${r.route || r.origin + "-" + r.destination}</td>
      <td>${r.flight_number || ""}</td>
      <td>${r.service_code || "J"}</td>
      <td>${r.dep_display}</td><td>${r.arr_display}</td>${extraTzCells(r)}
      <td>${minToHHMM(r.block_time_minutes)}</td>
     
      <td>${r.date_range || r.flight_date || ""}</td><td>${r.day_of_week}</td>
      <td>${r.flight_count || 1}</td>
      <td>${r.total_seats || 0}</td>
       <td>${r.distance_km || ""}</td>
      ${rosterCells(r, idx)}</tr>`;
    }).join("");
    container.insertAdjacentHTML("beforeend",
      `<table class="tt-table"><thead>${hdr}</thead><tbody>${rowsHtml}</tbody></table>`);
    // Bind row selection + context menu for manual crew-set editing
    if (isDailyRoster) {
      _bindTTRowSelection(container, displayRows);
    }
  } else {
    const hdr = `<tr>
      <th>Tàu</th><th>Chặng bay</th><th>Chuyến</th><th>SVC</th>
      <th>Cất (${data.timezone})</th><th>Hạ (${data.timezone})</th>${extraTzHdr}
      <th>Block</th><th>Ngày bay</th><th>Day</th><th>Số CB</th><th>Ghế</th><th>Distance</th>${rHdr}</tr>`;
    const rowsHtml = displayRows.map((r, idx) => `<tr>
      <td>${r.aircraft ? r.aircraft.join(", ") : ""}</td>
      <td>${r.route || r.origin + "-" + r.destination}</td>
      <td>${r.flight_number || ""}</td>
      <td>${r.service_code || "J"}</td>
      <td>${r.dep_display}</td><td>${r.arr_display}</td>${extraTzCells(r)}
      <td>${minToHHMM(r.block_time_minutes)}</td>
      
      <td>${r.date_range}</td><td>${r.day_of_week}</td>
      <td>${r.flight_count}</td>
      <td>${r.total_seats || 0}</td>
      <td>${r.distance_km || ""}</td>
      ${rosterCells(r, idx)}</tr>`).join("");
    container.insertAdjacentHTML("beforeend",
      `<table class="tt-table"><thead>${hdr}</thead><tbody>${rowsHtml}</tbody></table>`);
  }
}

// ─── Report modal ─────────────────────────────────────────────────────────────
async function openReportModal() {
  const today = state.currentDate;
  const firstOfMonth = today.slice(0, 8) + "01";
  const lastOfMonth  = dateToStr(new Date(new Date(today).getFullYear(), new Date(today).getMonth() + 1, 0));
  doc("rptStart").value = firstOfMonth;
  doc("rptEnd").value   = lastOfMonth;
  doc("reportModalOverlay").classList.remove("hidden");
  doc("reportResult").innerHTML = "";
}

async function runReport() {
  const params = {
    period_start: doc("rptStart").value,
    period_end  : doc("rptEnd").value,
    sort_by     : doc("rptSortBy").value,
    timezone    : doc("rptTZ").value,
  };
  try {
    const data = await API.exportReport(params);
    state.lastReportData = data;
    renderReport(data);
  } catch (e) {
    alert("Lỗi: " + e.message);
  }
}

function renderReport(data) {
  const el = doc("reportResult");
  el.innerHTML = "";

  const bd = data.summary.breakdown || {};
  const dom = bd.domestic || {};
  const intl = bd.international || {};

  const summary = `
    <div class="report-summary">
      <div class="stat-item">
        <div class="stat-value">${data.summary.total_block_hours}h</div>
        <div class="stat-label">Tổng Block Hours</div>
        <div class="stat-breakdown">
          <span class="tag-domestic">NĐ: ${dom.total_block_hours || 0}h</span>
          <span class="tag-intl">QT: ${intl.total_block_hours || 0}h</span>
        </div>
      </div>
      <div class="stat-item">
        <div class="stat-value">${data.summary.avg_per_aircraft_block_hours}h</div>
        <div class="stat-label">Trung bình / tàu</div>
        <div class="stat-breakdown">
          <span class="tag-domestic">NĐ: ${dom.avg_per_aircraft_block_hours || 0}h</span>
          <span class="tag-intl">QT: ${intl.avg_per_aircraft_block_hours || 0}h</span>
        </div>
      </div>
      <div class="stat-item">
        <div class="stat-value">${data.period_days}</div>
        <div class="stat-label">Số ngày</div>
        <div class="stat-breakdown">
          <span class="tag-domestic">NĐ: ${dom.flight_days || 0}</span>
          <span class="tag-intl">QT: ${intl.flight_days || 0}</span>
        </div>
      </div>
      <div class="stat-item">
        <div class="stat-value">${data.summary.total_sectors || 0}</div>
        <div class="stat-label">Tổng chặng</div>
        <div class="stat-breakdown">
          <span class="tag-domestic">NĐ: ${dom.total_sectors || 0}</span>
          <span class="tag-intl">QT: ${intl.total_sectors || 0}</span>
        </div>
      </div>
      <div class="stat-item">
        <div class="stat-value">${(data.summary.total_seats || 0).toLocaleString()}</div>
        <div class="stat-label">Tổng ghế</div>
        <div class="stat-breakdown">
          <span class="tag-domestic">NĐ: ${(dom.total_seats || 0).toLocaleString()}</span>
          <span class="tag-intl">QT: ${(intl.total_seats || 0).toLocaleString()}</span>
        </div>
      </div>
    </div>`;

  let table = "";
  if (data.sort_by === "aircraft" && data.aircraft_rows) {
    const hdr = `<tr><th>#</th><th>Tàu</th><th>Loại</th>
      <th>Total BH</th><th>BH/ngày</th><th>Số chặng</th><th>Ghế/chặng</th><th>Tổng ghế</th></tr>`;
    const rows = data.aircraft_rows.map((r, i) => `<tr>
      <td>${i + 1}</td><td><strong>${r.registration}</strong></td><td>${r.name}</td>
      <td>${r.total_block_hours}h</td><td>${r.avg_daily_block_hours}</td>
      <td>${r.sector_count}</td><td>${r.seats || 0}</td><td>${r.total_seats || 0}</td></tr>`).join("");
    table = `<table class="tt-table"><thead>${hdr}</thead><tbody>${rows}</tbody></table>`;
  } else if (data.route_rows) {
    const hdr = `<tr><th>Đường bay</th><th>Total BH</th><th>Số chặng</th><th>Ngày bay</th><th>Ghế</th></tr>`;
    const rows = data.route_rows.map(r => `<tr>
      <td><strong>${r.route}</strong></td><td>${r.total_block_hours}</td>
      <td>${r.sector_count}</td><td>${r.unique_dates}</td><td>${r.total_seats || 0}</td></tr>`).join("");
    table = `<table class="tt-table"><thead>${hdr}</thead><tbody>${rows}</tbody></table>`;
  }

  el.innerHTML = summary + table;
}

// ─── Import / Export file ─────────────────────────────────────────────────────
// Hàm lấy ngày hiện tại và định dạng sang DDMMMYY (VD: 08AUG26)
function getCurrentFormattedDate() {
  const date = new Date(); // Lấy ngày giờ hiện tại của máy tính
  
  const day = String(date.getDate()).padStart(2, '0');
  const monthNames = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
  const month = monthNames[date.getMonth()];
  const year = String(date.getFullYear()).slice(-2); // Lấy 2 số cuối của năm
  
  return `${day}${month}${year}`;
}

async function saveScheduleFile() {
  try {
    const data = await API.exportSchedule();
    const dateStr = getCurrentFormattedDate(); // Tự động lấy ngày hôm nay
    downloadJSON(data, `Pika_${dateStr}.json`);
  } catch (e) {
    alert("Lỗi xuất lịch: " + e.message);
  }
}

async function saveScheduleXLSXFile() {
  try {
    const data = await API.exportSchedule();
    const dateStr = getCurrentFormattedDate(); // Tự động lấy ngày hôm nay
    downloadXLSX(data, `Pika_${dateStr}.xlsx`);
  } catch (e) {
    alert("Lỗi xuất lịch: " + e.message);
  }
}
// ─── Import / Export file ─────────────────────────────────────────────────────

/** Mở modal chọn định dạng Export */
function openExportFile() {
  _openFormatPicker("export");
}

/** Admin: save every database (main + demos) as one ZIP of Excel files */
async function saveAllDatabases() {
  if (!isAdminLike()) return;
  const btn = doc("btnSaveAll");
  if (btn) btn.disabled = true;
  try {
    showToast("Đang xuất tất cả database...", "info");
    const res = await fetch("/api/export/all-databases");
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      throw new Error(d.detail || `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `Pika_ALL_${getCurrentFormattedDate()}.zip`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("Đã lưu toàn bộ database (file ZIP)", "success");
  } catch (e) {
    alert("Lỗi lưu toàn bộ: " + e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

/** Mở modal chọn định dạng Import */
function openImportFile() {
  _openFormatPicker("import");
}

/**
 * Hiển thị modal chọn định dạng (Excel / JSON)
 * @param {"import"|"export"} mode
 */
function _openFormatPicker(mode) {
  const titleEl  = doc("formatPickerTitle");
  const descEl   = doc("formatPickerDesc");
  const excelBtn = doc("formatPickerExcel");
  const jsonBtn  = doc("formatPickerJSON");

  // Clone buttons để xoá event listener cũ
  const newExcel = excelBtn.cloneNode(true);
  const newJSON  = jsonBtn.cloneNode(true);
  excelBtn.parentNode.replaceChild(newExcel, excelBtn);
  jsonBtn.parentNode.replaceChild(newJSON, jsonBtn);

  if (mode === "export") {
    titleEl.innerHTML = '<i class="fas fa-file-export"></i> Xuất lịch bay';
    descEl.textContent = "Chọn định dạng file để xuất toàn bộ dữ liệu lịch bay:";

    newExcel.addEventListener("click", async () => {
      closeModal("formatPickerOverlay");
      await _exportScheduleExcel();
    });
    newJSON.addEventListener("click", async () => {
      closeModal("formatPickerOverlay");
      await _exportScheduleJSON();
    });
  } else {
    titleEl.innerHTML = '<i class="fas fa-file-import"></i> Nhập lịch bay';
    descEl.textContent = "Chọn định dạng file để nhập dữ liệu lịch bay:";

    newExcel.addEventListener("click", () => {
      closeModal("formatPickerOverlay");
      doc("importFileInputXLSX").click();
    });
    newJSON.addEventListener("click", () => {
      closeModal("formatPickerOverlay");
      doc("importFileInputJSON").click();
    });
  }

  doc("formatPickerOverlay").classList.remove("hidden");
}

// ── Export handlers ───────────────────────────────────────────────────────────

/** Export → Excel (fetch blob từ backend) */
async function _exportScheduleExcel() {
  try {
    showToast("Đang xuất file Excel...", "info");
    const res = await fetch("/api/export/schedulexlsx");
    if (!res.ok) throw new Error(await res.text());
    const blob = await res.blob();
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement("a");
    a.href     = url;
    const dateStr = getCurrentFormattedDate();
    a.download = `Pika_${dateStr}.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("Xuất Excel thành công!", "success");
  } catch (e) {
    alert("Lỗi xuất Excel: " + e.message);
  }
}

/** Export → JSON (fetch data từ backend rồi download) */
async function _exportScheduleJSON() {
  try {
    showToast("Đang xuất file JSON...", "info");
    const data = await API.exportSchedule();
    const dateStr = getCurrentFormattedDate();
    downloadJSON(data, `Pika_${dateStr}.json`);
    showToast("Xuất JSON thành công!", "success");
  } catch (e) {
    alert("Lỗi xuất JSON: " + e.message);
  }
}

// ── Import handlers ───────────────────────────────────────────────────────────

/** Import từ file Excel (.xlsx) */
async function handleImportFileXLSX(e) {
  if (!requireSectorEdit()) { e.target.value = ""; return; }
  const file = e.target.files[0];
  if (!file) return;

  const replace = confirm(
    "Thay thế toàn bộ dữ liệu hiện tại?\n(Chọn Cancel để gộp dữ liệu)"
  );

  const formData = new FormData();
  formData.append("file", file);
  formData.append("replace_all", replace ? "true" : "false");

  try {
    showToast("Đang nhập dữ liệu Excel...", "info");
    const res = await fetch("/api/export/importxlsx", {
      method: "POST",
      body: formData,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || "Import thất bại");
    }
    const result = await res.json();
    history.clear();
    await loadReferenceData();
    await refreshView();
    showToast("Import Excel thành công!", "success");
    let msg = `Import thành công!\n${result.message || ""}`;
    const allErrors = [...(result.sector_errors || []), ...(result.maintenance_errors || []), ...(result.calendar_note_errors || [])];
    if (allErrors.length) {
      msg += `\n\nCác dòng bị bỏ qua:\n` +
        allErrors.slice(0, 20).map(e => `- Dòng ${e.row}: ${e.error}`).join("\n");
      if (allErrors.length > 20) msg += `\n... và ${allErrors.length - 20} dòng khác`;
    }
    alert(msg);
  } catch (err) {
    alert("Lỗi import Excel: " + err.message);
  }
  e.target.value = "";
}

/** Import từ file JSON */
async function handleImportFileJSON(e) {
  if (!requireSectorEdit()) { e.target.value = ""; return; }
  const file = e.target.files[0];
  if (!file) return;

  try {
    const text = await file.text();
    const data = JSON.parse(text);
    const replace = confirm(
      "Thay thế toàn bộ dữ liệu hiện tại?\n(Chọn Cancel để gộp dữ liệu)"
    );
    data.replace_all = replace;

    showToast("Đang nhập dữ liệu JSON...", "info");
    await API.importSchedule(data);
    history.clear();
    await loadReferenceData();
    await refreshView();
    showToast("Import JSON thành công!", "success");
    alert(
      `Import thành công!\n${data.sectors?.length || 0} chặng bay, ${data.aircraft?.length || 0} tàu bay`
    );
  } catch (err) {
    alert("Lỗi import JSON: " + err.message);
  }
  e.target.value = "";
}





// ─── Modal helpers ────────────────────────────────────────────────────────────
function closeModal(overlayId) {
  doc(overlayId).classList.add("hidden");
}

/**
 * Custom confirm dialog (replaces native confirm() to avoid ghost-click /
 * focus bugs that cause the rules modal to open after drag-drop).
 * Returns a Promise<boolean>.
 */
function showConfirm(msg, title = "Xác nhận") {
  return new Promise(resolve => {
    doc("confirmModalTitle").innerHTML = `<i class="fas fa-question-circle"></i> ${title}`;
    doc("confirmModalMsg").textContent = msg;
    doc("confirmModalOverlay").classList.remove("hidden");

    function cleanup(result) {
      doc("confirmModalOverlay").classList.add("hidden");
      doc("btnConfirmModalOk").removeEventListener("click", onOk);
      doc("btnConfirmModalCancel").removeEventListener("click", onCancel);
      doc("confirmModalOverlay").removeEventListener("click", onBackdrop);
      resolve(result);
    }
    function onOk()       { cleanup(true);  }
    function onCancel()   { cleanup(false); }
    function onBackdrop(e) { if (e.target === doc("confirmModalOverlay")) cleanup(false); }

    doc("btnConfirmModalOk").addEventListener("click", onOk);
    doc("btnConfirmModalCancel").addEventListener("click", onCancel);
    doc("confirmModalOverlay").addEventListener("click", onBackdrop);
  });
}

function bindCloseButtons() {
  document.querySelectorAll("[data-close]").forEach(btn => {
    btn.addEventListener("click", () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll(".modal-overlay").forEach(overlay => {
    // confirmModalOverlay manages its own backdrop click via showConfirm()
    if (overlay.id === "confirmModalOverlay") return;
    overlay.addEventListener("click", e => {
      if (e.target === overlay) closeModal(overlay.id);
    });
  });
}

// ─── Tabs ─────────────────────────────────────────────────────────────────────
function bindTabs() {
  document.querySelectorAll(".tab-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const tabId = btn.dataset.tab;
      btn.closest(".modal-body, .tabs")
         .closest(".modal-body")
         .querySelectorAll(".tab-content").forEach(tc => tc.classList.remove("active"));
      btn.closest(".modal-body")
         .querySelectorAll(".tab-btn").forEach(b => b.classList.remove("active"));
      doc(tabId).classList.add("active");
      btn.classList.add("active");
    });
  });
}

// ─── Context-menu actions ─────────────────────────────────────────────────────
/** Cancel a list of sectors (bulk-aware), pushing a single undo/redo history entry. */
async function cancelSectorsList(toCancel) {
  if (!requireSectorEdit()) return;
  if (!toCancel || toCancel.length === 0) return;
  const ids = toCancel.map(s => s.id);
  const label = toCancel.length > 1
    ? `Huỷ ${toCancel.length} chặng đã chọn`
    : `Cancel sector ${toCancel[0].origin}→${toCancel[0].destination}`;
  if (toCancel.length > 1) {
    await API.bulkCancelSectors(ids);
  } else {
    await API.cancelSector(ids[0]);
  }
  history.push({
    label,
    undo: async () => {
      if (ids.length > 1) await API.bulkRestoreSectors(ids);
      else await API.restoreSector(ids[0]);
      await refreshGantt();
    },
    redo: async () => {
      if (ids.length > 1) await API.bulkCancelSectors(ids);
      else await API.cancelSector(ids[0]);
      await refreshGantt();
    },
  });
  await refreshGantt();
}

/** Cancel whatever sectors are currently multi-selected in the Gantt (footer "Huỷ đã chọn" button). */
async function cancelSelectedSectors() {
  if (!requireSectorEdit()) return;
  const selectedIds = gantt.getSelectedSectorIds();
  if (selectedIds.length === 0) return;
  const toCancel = (state.allSectors || state.sectors).filter(s => selectedIds.includes(s.id) && s.status !== "cancelled");
  if (toCancel.length === 0) {
    showToast("Các chặng đã chọn đều đã bị huỷ", "warn");
    return;
  }
  if (!confirm(`Huỷ ${toCancel.length} chặng bay đã chọn?\nCác chặng sẽ được chuyển vào dòng HUỶ` + (state.autoPurge ? ", có thể khôi phục trong 24h, sau đó tự động xoá vĩnh viễn." : " (chế độ tự xoá 24h đang TẮT — giữ lại đến khi bạn xoá).") )) return;
  await cancelSectorsList(toCancel);
  gantt._clearSelection();
}

function bindContextMenu() {
  doc("cmEdit").addEventListener("click", () => {
    if (_ctxSector) openSectorModal(_ctxSector);
  });

  doc("cmCopy").addEventListener("click", () => {
    if (!_ctxSector) return;
    // Copy either the multi-selection or just this sector
    const selectedIds = gantt.getSelectedSectorIds();
    if (selectedIds.length > 1 && selectedIds.includes(_ctxSector.id)) {
      copySelectedSectors();
    } else {
      state.clipboard = {
        type      : "sectors",
        sectors   : _normalizeClipboardSectors([{ ..._ctxSector }]),
        sourceAcId: _ctxSector.aircraft_id,
        sourceDate: state.currentDate,
      };
      showToast("Đã copy 1 chặng bay", "info");
    }
  });

  doc("cmCancel").addEventListener("click", async () => {
    if (!_ctxSector) return;
    const selectedIds = gantt.getSelectedSectorIds();
    const toCancel = (selectedIds.length > 1 && selectedIds.includes(_ctxSector.id))
      ? (state.allSectors || state.sectors).filter(s => selectedIds.includes(s.id) && s.status !== "cancelled")
      : [_ctxSector];
    await cancelSectorsList(toCancel);
  });

  doc("cmRestore").addEventListener("click", async () => {
    if (!_ctxSector) return;
    if (!requireSectorEdit()) return;
    const selectedIds = gantt.getSelectedSectorIds();
    const toRestore = (selectedIds.length > 1 && selectedIds.includes(_ctxSector.id))
      ? (state.allSectors || state.sectors).filter(s => selectedIds.includes(s.id) && s.status === "cancelled")
      : [_ctxSector];
    const ids = toRestore.map(s => s.id);
    const label = toRestore.length > 1
      ? `Khôi phục ${toRestore.length} chặng đã chọn`
      : `Khôi phục ${toRestore[0].origin}→${toRestore[0].destination}`;
    try {
      if (toRestore.length > 1) {
        await API.bulkRestoreSectors(ids);
      } else {
        await API.restoreSector(ids[0]);
      }
    } catch (e) {
      alert("Không thể khôi phục: " + e.message);
      return;
    }
    history.push({
      label,
      undo: async () => {
        if (ids.length > 1) await API.bulkCancelSectors(ids);
        else await API.cancelSector(ids[0]);
        await refreshGantt();
      },
      redo: async () => {
        if (ids.length > 1) await API.bulkRestoreSectors(ids);
        else await API.restoreSector(ids[0]);
        await refreshGantt();
      },
    });
    await refreshGantt();
  });

  doc("cmDelete").addEventListener("click", async () => {
    if (!_ctxSector) return;
    const selectedIds = gantt.getSelectedSectorIds();
    const pool = state.allSectors || state.sectors;
    const targets = (selectedIds.length > 1 && selectedIds.includes(_ctxSector.id))
      ? pool.filter(s => selectedIds.includes(s.id))
      : [_ctxSector];
    await permanentDeleteSectors(targets);
    gantt._clearSelection();
  });
}

/**
 * Two-step deletion:
 *  - ACTIVE sectors are not deleted right away — they are moved to the "HUỶ"
 *    row (soft-cancel). From there they can be restored within 24h, otherwise
 *    the server permanently deletes them automatically.
 *  - Sectors ALREADY in the HUỶ row are permanently deleted (after confirm).
 */
async function deleteOrCancelSectors(targets) {
  if (!requireSectorEdit()) return;
  if (!targets || targets.length === 0) return;
  const active    = targets.filter(s => s.status !== "cancelled");
  const cancelled = targets.filter(s => s.status === "cancelled");

  if (active.length > 0) {
    await cancelSectorsList(active);
    showToast(`Đã chuyển ${active.length} chặng vào dòng HUỶ` + (state.autoPurge ? " (tự xoá sau 24h nếu không khôi phục)" : ""), "info");
  }
  if (cancelled.length === 0) return;
  await permanentDeleteSectors(cancelled);
}

/** Permanently delete the given sectors (active OR cancelled) after a confirmation. Undo-able. */
async function permanentDeleteSectors(list) {
  if (!requireSectorEdit()) return;
  if (!list || list.length === 0) return;
  const inCancelRow = list.every(s => s.status === "cancelled");
  const label = list.length > 1
    ? `${list.length} chặng đã chọn`
    : `${list[0].origin}→${list[0].destination} ${list[0].flight_date}`;
  const ok = await showConfirm(
    `Xoá VĨNH VIỄN ${label}?` + (inCancelRow ? " Không thể khôi phục từ dòng HUỶ nữa" : " Chặng sẽ biến mất ngay, không qua dòng HUỶ") + " (vẫn có thể Undo ngay sau đó).",
    "Xoá vĩnh viễn");
  if (!ok) return;
  const deletedCopy = list.map(s => ({ ...s }));
  for (const s of list) await API.deleteSector(s.id).catch(() => {});
  history.push({
    label: `Xoá vĩnh viễn ${list.length} chặng`,
    undo: async () => {
      for (const s of deletedCopy) {
        await API.createSector({ aircraft_id: s.aircraft_id, flight_date: s.flight_date,
          origin: s.origin, destination: s.destination, dep_utc: s.dep_utc, arr_utc: s.arr_utc,
          flight_number: s.flight_number, status: s.status, color: s.color || null, service_code: s.service_code || "J" }).catch(() => {});
      }
      await refreshGantt();
    },
    redo: async () => {
      const pool = state.allSectors || [];
      for (const s of deletedCopy) {
        const m = pool.find(x => x.aircraft_id === s.aircraft_id && x.flight_date === s.flight_date &&
          x.origin === s.origin && x.destination === s.destination && x.dep_utc === s.dep_utc && x.status === s.status);
        if (m) await API.deleteSector(m.id).catch(() => {});
      }
      await refreshGantt();
    },
  });
  await refreshGantt();
}

// ─── Copy / Paste ─────────────────────────────────────────────────────────────

/** Show a brief toast message at the bottom of the screen */
function showToast(msg, type = "info") {
  let toast = doc("_ganttToast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "_ganttToast";
    toast.className = "gantt-toast";
    document.body.appendChild(toast);
  }
  toast.textContent = msg;
  toast.className = "gantt-toast gantt-toast-" + type + " visible";
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    toast.classList.add("hiding");
    toast._timer2 = setTimeout(() => {
      toast.classList.remove("visible", "hiding");
    }, 220);
  }, 2500);
}

// ═══════════════════════════════════════════════════════════════════════════════
// Mini Calendar Date Picker — reusable widget for selecting specific dates
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Render a mini calendar into `container`.
 * Returns an object { getSelectedDates, setMonth, destroy }.
 * @param {HTMLElement} container — where to render
 * @param {string} initialDate — "YYYY-MM-DD" to start month view on
 * @param {function} onChange — called with sorted array of "YYYY-MM-DD" strings whenever selection changes
 */
function createCalendarPicker(container, initialDate, onChange) {
  let viewYear, viewMonth;                     // currently displayed month
  const selected = new Set();                  // set of "YYYY-MM-DD"
  const today = dateToStr(new Date());

  const init = initialDate || state.currentDate || today;
  const d0 = new Date(init + "T00:00:00");
  viewYear = d0.getFullYear();
  viewMonth = d0.getMonth();

  const MONTH_NAMES = ["Tháng 1","Tháng 2","Tháng 3","Tháng 4","Tháng 5","Tháng 6",
    "Tháng 7","Tháng 8","Tháng 9","Tháng 10","Tháng 11","Tháng 12"];
  const DOW_LABELS = ["CN","T2","T3","T4","T5","T6","T7"];
  // ISO weekday number per column, aligned to DOW_LABELS order (T2=Monday=1 ... CN=Sunday=7),
  // matching the day-of-week convention used elsewhere in the app (export.py's
  // isoweekday(), the paste "Khoảng ngày + Thứ" checkboxes, etc.)
  const DOW_NUMBERS = [7, 1, 2, 3, 4, 5, 6];

  function render() {
    // Header
    let html = `<div class="cal-picker-hdr">
      <button class="cal-prev" title="Tháng trước"><i class="fas fa-chevron-left"></i></button>
      <span class="cal-month-label">${MONTH_NAMES[viewMonth]} ${viewYear}</span>
      <button class="cal-next" title="Tháng sau"><i class="fas fa-chevron-right"></i></button>
    </div>`;

    // Grid
    html += `<div class="cal-picker-grid">`;
    for (const dn of DOW_NUMBERS) html += `<div class="cal-dow-num">${dn}</div>`;
    for (const dl of DOW_LABELS) html += `<div class="cal-dow-hdr">${dl}</div>`;
   

    // First day of month and fill
    const first = new Date(viewYear, viewMonth, 1);
    const startDow = first.getDay(); // 0=Sun
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();

    // Fill previous month
    const prevMonthDays = new Date(viewYear, viewMonth, 0).getDate();
    for (let i = startDow - 1; i >= 0; i--) {
      const day = prevMonthDays - i;
      const m = viewMonth === 0 ? 11 : viewMonth - 1;
      const y = viewMonth === 0 ? viewYear - 1 : viewYear;
      const ds = `${y}-${String(m + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const cls = selected.has(ds) ? "cal-day other-month selected" : "cal-day other-month";
      html += `<div class="${cls}" data-date="${ds}">${day}</div>`;
    }
    // Current month days
    for (let day = 1; day <= daysInMonth; day++) {
      const ds = `${viewYear}-${String(viewMonth + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      let cls = "cal-day";
      if (selected.has(ds)) cls += " selected";
      if (ds === today) cls += " today";
      html += `<div class="${cls}" data-date="${ds}">${day}</div>`;
    }
    // Fill next month
    const totalCells = startDow + daysInMonth;
    const remaining = (7 - totalCells % 7) % 7;
    for (let i = 1; i <= remaining; i++) {
      const m = viewMonth === 11 ? 0 : viewMonth + 1;
      const y = viewMonth === 11 ? viewYear + 1 : viewYear;
      const ds = `${y}-${String(m + 1).padStart(2, "0")}-${String(i).padStart(2, "0")}`;
      const cls = selected.has(ds) ? "cal-day other-month selected" : "cal-day other-month";
      html += `<div class="${cls}" data-date="${ds}">${i}</div>`;
    }
    html += `</div>`;

    // Info + selected tags
    html += `<div class="cal-picker-info">Đã chọn: <strong>${selected.size}</strong> ngày. Click để chọn/bỏ.</div>`;
    if (selected.size > 0) {
      const sorted = [...selected].sort();
      html += `<div class="cal-selected-tags">`;
      for (const ds of sorted) {
        const dt = new Date(ds + "T00:00:00");
        const label = `${dt.getDate()}/${dt.getMonth() + 1}`;
        html += `<span class="cal-selected-tag" data-date="${ds}" title="Bỏ chọn ${ds}">${label}</span>`;
      }
      html += `</div>`;
    }

    container.innerHTML = html;

    // Event listeners
    container.querySelector(".cal-prev").addEventListener("click", () => {
      viewMonth--; if (viewMonth < 0) { viewMonth = 11; viewYear--; }
      render();
    });
    container.querySelector(".cal-next").addEventListener("click", () => {
      viewMonth++; if (viewMonth > 11) { viewMonth = 0; viewYear++; }
      render();
    });
    container.querySelectorAll(".cal-day").forEach(el => {
      el.addEventListener("click", () => {
        const ds = el.getAttribute("data-date");
        if (selected.has(ds)) selected.delete(ds); else selected.add(ds);
        render();
        if (onChange) onChange([...selected].sort());
      });
    });
    container.querySelectorAll(".cal-selected-tag").forEach(el => {
      el.addEventListener("click", () => {
        const ds = el.getAttribute("data-date");
        selected.delete(ds);
        render();
        if (onChange) onChange([...selected].sort());
      });
    });
  }

  render();

  return {
    getSelectedDates: () => [...selected].sort(),
    setMonth: (y, m) => { viewYear = y; viewMonth = m; render(); },
    clearSelection: () => { selected.clear(); render(); if (onChange) onChange([]); },
    destroy: () => { container.innerHTML = ""; },
  };
}

/** Day difference (a - b) in whole days, both "YYYY-MM-DD" strings. */
function _dateDiffDays(a, b) {
  const da = new Date(a + "T00:00:00");
  const db_ = new Date(b + "T00:00:00");
  return Math.round((da - db_) / 86400000);
}

/**
 * Normalize a group of sectors right when they're copied to the clipboard:
 *  - Recomputes `_dayOffset` as the number of days after the EARLIEST
 *    flight_date in the group (instead of whatever day-index the Gantt chart
 *    happened to render them under, e.g. day 0/1/2 in a multi-day view —
 *    using that raw render offset caused pasted sectors to land on the wrong
 *    calendar day when pasting into a date range or specific dates).
 *  - Ensures `service_code` always has an explicit value so it can never be
 *    silently dropped/reset to the default "J" by a later `|| "J"` fallback
 *    on an unexpected falsy value.
 */
function _normalizeClipboardSectors(sectors) {
  if (!sectors || sectors.length === 0) return sectors || [];
  const minDate = sectors.reduce((m, s) => (s.flight_date < m ? s.flight_date : m), sectors[0].flight_date);
  return sectors.map(s => ({
    ...s,
    _dayOffset: _dateDiffDays(s.flight_date, minDate),
    service_code: s.service_code || "J",
  }));
}

/** Ctrl+C: copy selected sectors or last clicked sector */
function copySelectedSectors() {
  if (!canCreateSectorRole()) return;
  const selectedIds = gantt.getSelectedSectorIds();
  let sectors;
  if (selectedIds.length > 0) {
    sectors = (state.allSectors || state.sectors).filter(s => selectedIds.includes(s.id) && s.status === "active");
  } else if (_ctxSector && _ctxSector.status === "active") {
    sectors = [_ctxSector];
  } else {
    showToast("Chưa chọn chặng nào để copy (Ctrl+Click để chọn)", "warn");
    return;
  }
  if (sectors.length === 0) return;
  state.clipboard = {
    type      : "sectors",
    sectors   : _normalizeClipboardSectors(sectors),
    sourceAcId: sectors[0].aircraft_id,
    sourceDate: state.currentDate,
  };
  showToast(`Đã copy ${sectors.length} chặng bay`, "info");
}

/**
 * Keeps the "Paste nhanh" button's tooltip in sync with the currently selected
 * date mode in the Paste modal. The button itself now honors whichever mode
 * is selected (single date / range+weekday / specific dates) — see
 * quickPasteFromModal().
 */
function _updateQuickPasteAvailability(mode) {
  const btn = doc("btnQuickPaste");
  if (!btn) return;
  btn.disabled = false;
  btn.classList.remove("hidden");
  const base = "Dán nhanh: lấy tàu bay đích đầu tiên đang chọn làm hàng gốc, các chặng copy từ nhiều hàng khác nhau sẽ dán vào các hàng kế tiếp tương ứng.";
  btn.title = mode === "range"
    ? base + " Sẽ dán vào TẤT CẢ các ngày phù hợp với khoảng ngày + thứ đã chọn."
    : mode === "calendar"
    ? base + " Sẽ dán vào TẤT CẢ các ngày cụ thể đã chọn trên lịch."
    : base + " Sẽ dán vào NGÀY ĐANG XEM trên lịch (chế độ Một ngày).";
}

/**
 * "Paste nhanh" button inside the Paste modal: uses the first selected target
 * aircraft in #pasteAircraftId as the anchor row and delegates to
 * quickPasteRows() to paste every copied sector shifted by the same relative
 * row offset (e.g. copy from rows 1,2,3 → quick-paste onto row 4 → lands on
 * rows 4,5,6). Honors whichever date mode is selected in the modal — single
 * date, range+weekday, or specific dates — same as the regular "Paste" button.
 * Not available for the "lines" clipboard type, which already has its own
 * explicit per-line aircraft mapping UI.
 */
async function quickPasteFromModal() {
  if (!state.clipboard) {
    showToast("Clipboard trống (dùng Ctrl+C để copy chặng trước)", "warn");
    return;
  }
  if (state.clipboard.type === "lines") {
    alert("Paste nhanh không áp dụng cho copy nhiều line (đã có ánh xạ tàu nguồn → đích riêng).");
    return;
  }
  const selected = [...doc("pasteAircraftId").selectedOptions];
  if (selected.length === 0) {
    alert("Chọn tàu bay đích trước (hàng đầu tiên được chọn sẽ là hàng gốc để paste nhanh)."); return;
  }
  const targetAcId = parseInt(selected[0].value, 10);
  const targetAc = state.aircraft.find(a => a.id === targetAcId);
  if (!targetAc) return;

  // Determine target date(s) — same logic as the regular "Paste" button.
  const dateMode = (document.querySelector('input[name="pasteDateMode"]:checked') || {}).value || "single";
  let targetDates;
  if (dateMode === "range") {
    targetDates = _pasteMultiDates();
    if (targetDates.length === 0) {
      alert("Không có ngày nào phù hợp với điều kiện đã chọn."); return;
    }
  } else if (dateMode === "calendar") {
    targetDates = _pasteCalPicker ? _pasteCalPicker.getSelectedDates() : [];
    if (targetDates.length === 0) {
      alert("Chưa chọn ngày nào trên lịch."); return;
    }
  } else {
    targetDates = [state.currentDate];
  }

  closeModal("pasteModalOverlay");
  await quickPasteRows(targetAc, targetDates);
}

/**
 * "Paste nhanh" (quick paste by row offset): takes the sectors currently in
 * the clipboard (copied via Ctrl+C, possibly spanning several different
 * aircraft rows — e.g. rows 1, 2, 3) and pastes them starting at `targetAc`'s
 * row, preserving each sector's *relative* row offset from the first copied
 * row. E.g. if sectors were copied from rows 1, 2, 3 and the user quick-pastes
 * onto row 4, the result lands on rows 4, 5, 6 respectively.
 *
 * `targetDates` is the list of anchor dates to paste onto (defaults to the
 * date currently being viewed, for call sites outside the Paste modal — e.g.
 * the aircraft row's right-click "Paste nhanh" menu item). Each date in the
 * list is used as its own anchor (day 0); relative day spacing between
 * copied sectors (via the normalized `_dayOffset`) is preserved against
 * EACH anchor date, same as the regular "Paste" button.
 */
async function quickPasteRows(targetAc, targetDates) {
  if (!canCreateSectorRole()) return;
  if (!targetAc) return;
  if (!state.clipboard || !state.clipboard.sectors || state.clipboard.sectors.length === 0) {
    showToast("Clipboard trống (dùng Ctrl+C để copy chặng trước)", "warn");
    return;
  }
  if (!targetDates || targetDates.length === 0) targetDates = [state.currentDate];
  const sectors = state.clipboard.sectors;
  const acOrder = state.aircraft.map(a => a.id);
  const srcIndices = sectors
    .map(s => acOrder.indexOf(s.aircraft_id))
    .filter(idx => idx >= 0);
  if (srcIndices.length === 0) {
    showToast("Không xác định được hàng (tàu bay) nguồn của các chặng đã copy", "warn");
    return;
  }
  const baseIdx = Math.min(...srcIndices);
  const targetBaseIdx = acOrder.indexOf(targetAc.id);
  if (targetBaseIdx < 0) return;
  const rowOffset = targetBaseIdx - baseIdx;

  const buildPayload = (s, acId, anchorDate) => ({
    aircraft_id : acId,
    flight_date : _addDaysStr(anchorDate, s._dayOffset || 0),
    origin      : s.origin,
    destination : s.destination,
    dep_utc     : s.dep_utc,
    arr_utc     : s.arr_utc,
    flight_number: s.flight_number || null,
    color       : s.color || null,
    service_code: s.service_code || "J",
  });

  const created = [];
  const failed  = [];
  for (const anchorDate of targetDates) {
    for (const s of sectors) {
      const srcIdx = acOrder.indexOf(s.aircraft_id);
      if (srcIdx < 0) { failed.push(`${s.origin}→${s.destination}: không xác định tàu nguồn`); continue; }
      const targetIdx = srcIdx + rowOffset;
      if (targetIdx < 0 || targetIdx >= acOrder.length) {
        failed.push(`${s.origin}→${s.destination}: vượt quá số hàng tàu bay hiện có`);
        continue;
      }
      try {
        const result = await API.createSector(buildPayload(s, acOrder[targetIdx], anchorDate));
        created.push(result);
      } catch (e) {
        failed.push(`${s.origin}→${s.destination}: ${e.message}`);
      }
    }
  }

  if (created.length > 0) {
    const createdCopy = [...created];
    const dateLabel = targetDates.length === 1 ? targetDates[0] : `${targetDates.length} ngày`;
    history.push({
      label: `Paste nhanh ${created.length} chặng vào ${targetAc.registration} (+${rowOffset} hàng, ${dateLabel})`,
      undo: async () => {
        for (const c of createdCopy) await API.deleteSector(c.id).catch(() => {});
        await refreshGantt();
      },
      redo: async () => {
        for (const anchorDate of targetDates) {
          for (const s of sectors) {
            const srcIdx = acOrder.indexOf(s.aircraft_id);
            if (srcIdx < 0) continue;
            const targetIdx = srcIdx + rowOffset;
            if (targetIdx < 0 || targetIdx >= acOrder.length) continue;
            await API.createSector(buildPayload(s, acOrder[targetIdx], anchorDate)).catch(() => {});
          }
        }
        await refreshGantt();
      },
    });
    await refreshGantt();
    showToast(`Paste nhanh: đã tạo ${created.length} chặng bắt đầu từ ${targetAc.registration} (${dateLabel})`, "success");
  }
  if (failed.length > 0) {
    alert("Một số chặng không paste được:\n" + failed.join("\n"));
  }
}

/**
 * Like _normalizeClipboardSectors(), but groups by aircraft_id first so each
 * copied LINE keeps its own internal day spacing relative to its own first
 * day (rather than being skewed by a different aircraft's earliest date).
 * Used for "Copy cả line" (single or multiple aircraft).
 */
function _normalizeClipboardSectorsGrouped(sectors) {
  if (!sectors || sectors.length === 0) return sectors || [];
  const groups = new Map();
  for (const s of sectors) {
    if (!groups.has(s.aircraft_id)) groups.set(s.aircraft_id, []);
    groups.get(s.aircraft_id).push(s);
  }
  const result = [];
  for (const groupSectors of groups.values()) {
    const minDate = groupSectors.reduce((m, s) => (s.flight_date < m ? s.flight_date : m), groupSectors[0].flight_date);
    for (const s of groupSectors) {
      result.push({ ...s, _dayOffset: _dateDiffDays(s.flight_date, minDate), service_code: s.service_code || "J" });
    }
  }
  return result;
}

/** Copy all sectors of a given aircraft (for "Copy line") */
function copyAircraftLine(acId, acName) {
  if (!canCreateSectorRole()) return;
  const sectors = (state.allSectors || state.sectors).filter(s => s.aircraft_id === acId && s.status === "active");
  if (sectors.length === 0) {
    showToast(`${acName} không có chặng nào để copy`, "warn");
    return;
  }
  state.clipboard = {
    type      : "line",
    sectors   : _normalizeClipboardSectorsGrouped(sectors),
    sourceAcId: acId,
    sourceDate: state.currentDate,
  };
  showToast(`Đã copy ${sectors.length} chặng của ${acName}`, "info");
}

/** Copy the lines of MULTIPLE aircraft at once (for "copy nhiều tàu → nhiều tàu") */
function copyMultipleAircraftLines(acIds) {
  if (!canCreateSectorRole()) return;
  if (!acIds || acIds.length === 0) return;
  const pool = state.allSectors || state.sectors;
  const sectors = pool.filter(s => acIds.includes(s.aircraft_id) && s.status === "active").map(s => ({ ...s }));
  if (sectors.length === 0) {
    showToast("Các tàu đã chọn không có chặng nào để copy", "warn");
    return;
  }
  state.clipboard = {
    type       : "lines",
    sectors    : _normalizeClipboardSectorsGrouped(sectors),
    sourceAcIds: [...acIds],
    sourceAcId : acIds[0],
    sourceDate : state.currentDate,
  };
  const names = acIds.map(id => {
    const ac = state.aircraft.find(a => a.id === id);
    return ac ? ac.registration : id;
  }).join(", ");
  showToast(`Đã copy ${sectors.length} chặng của ${acIds.length} tàu (${names})`, "info");
  if (gantt.clearAircraftSelection) gantt.clearAircraftSelection();
}

/** Open paste modal (Ctrl+V) */
let _pasteCalPicker = null;   // calendar picker instance for paste modal
function openPasteModal() {
  if (!canCreateSectorRole()) return;
  if (!state.clipboard) {
    showToast("Chưa có dữ liệu trong clipboard (dùng Ctrl+C trước)", "warn");
    return;
  }
  const { type, sectors, sourceAcId, sourceDate } = state.clipboard;

  // Single-date default
  doc("pasteDate").value = state.currentDate;
  doc("pasteMultiFrom").value = state.currentDate;
  doc("pasteMultiTo").value   = state.currentDate;

  // Reset date mode to "single"
  document.querySelectorAll('input[name="pasteDateMode"]').forEach(r => {
    r.checked = (r.value === "single");
  });
  doc("pasteSingleDateSection").classList.remove("hidden");
  doc("pasteMultiSection").classList.add("hidden");
  doc("pasteCalendarSection").classList.add("hidden");
  _updateQuickPasteAvailability("single");

  // Destroy previous calendar picker if any
  if (_pasteCalPicker) { _pasteCalPicker.destroy(); _pasteCalPicker = null; }

  // Wire up date mode radios
  document.querySelectorAll('input[name="pasteDateMode"]').forEach(radio => {
    const nr = radio.cloneNode(true);
    radio.parentNode.replaceChild(nr, radio);
    nr.addEventListener("change", () => {
      const mode = document.querySelector('input[name="pasteDateMode"]:checked').value;
      doc("pasteSingleDateSection").classList.toggle("hidden", mode !== "single");
      doc("pasteMultiSection").classList.toggle("hidden", mode !== "range");
      doc("pasteCalendarSection").classList.toggle("hidden", mode !== "calendar");
      if (mode === "calendar" && !_pasteCalPicker) {
        _pasteCalPicker = createCalendarPicker(doc("pasteCalendarPicker"), state.currentDate, () => {});
      }
      _updateQuickPasteAvailability(mode);
      _updatePasteMultiPreview();
    });
  });

  // Wire range+DOW changes to update preview count
  ["pasteMultiFrom","pasteMultiTo"].forEach(id => {
    const el = doc(id);
    const nel = el.cloneNode(true);
    el.parentNode.replaceChild(nel, el);
    nel.addEventListener("change", _updatePasteMultiPreview);
  });
  document.querySelectorAll(".paste-dow-cb").forEach(cb => {
    const nc = cb.cloneNode(true);
    cb.parentNode.replaceChild(nc, cb);
    nc.addEventListener("change", _updatePasteMultiPreview);
  });

  // Aircraft select — show all aircraft
  const sel = doc("pasteAircraftId");
  sel.innerHTML = state.aircraft.map(ac =>
    `<option value="${ac.id}"${ac.id === sourceAcId ? " selected" : ""}>${ac.registration}${ac.ac_type ? " (" + ac.ac_type + ")" : ""}</option>`
  ).join("");

  // "lines" clipboard (multi-aircraft copy) — show per-source-aircraft target mapping instead
  const singleAcGroup = doc("pasteSingleAcGroup");
  const mapGroup = doc("pasteLinesMapGroup");
  if (type === "lines") {
    singleAcGroup.classList.add("hidden");
    mapGroup.classList.remove("hidden");
    const sourceAcIds = state.clipboard.sourceAcIds || [sourceAcId];
    const mapList = doc("pasteLinesMapList");
    mapList.innerHTML = sourceAcIds.map((srcId, idx) => {
      const srcAcObj = state.aircraft.find(a => a.id === srcId);
      const srcLabel = srcAcObj ? srcAcObj.registration : srcId;
      const options = state.aircraft.map(ac =>
        `<option value="${ac.id}"${ac.id === srcId ? " selected" : ""}>${ac.registration}${ac.ac_type ? " (" + ac.ac_type + ")" : ""}</option>`
      ).join("");
      return `<div style="display:flex;align-items:center;gap:6px;">
        <span style="min-width:90px;font-size:12px;">${srcLabel} →</span>
        <select class="paste-line-target-sel" data-src-ac-id="${srcId}" style="flex:1;">${options}</select>
      </div>`;
    }).join("");
  } else {
    singleAcGroup.classList.remove("hidden");
    mapGroup.classList.add("hidden");
  }

  // Summary of what will be pasted
  const srcAc = state.aircraft.find(a => a.id === sourceAcId);
  const label = type === "line"
    ? `Cả line của ${srcAc ? srcAc.registration : sourceAcId} (${sectors.length} chặng)`
    : type === "lines"
    ? `${(state.clipboard.sourceAcIds || []).length} line tàu (${sectors.length} chặng)`
    : `${sectors.length} chặng bay`;
  doc("pasteSummary").textContent = `Sắp paste: ${label} — nguồn: ${sourceDate}`;

  // Build preview list
  const list = doc("pastePreviewList");
  list.innerHTML = sectors.map(s => {
    const dayTag = (s._dayOffset > 0) ? `<span class="paste-day-offset">+${s._dayOffset}d</span>` : "";
    const acTag = type === "lines" ? `<span class="paste-day-offset">${(state.aircraft.find(a=>a.id===s.aircraft_id)||{}).registration || s.aircraft_id}</span>` : "";
    return `<div class="paste-preview-row">${acTag}<span class="paste-sector-route">${s.origin}→${s.destination}</span>` +
      `<span class="paste-sector-time">${s.dep_utc}–${s.arr_utc} UTC</span>${dayTag}</div>`;
  }).join("");

  // Show "replace" option when copying a full line (single or multi)
  const replaceRow = doc("pasteReplaceRow");
  if (type === "line" || type === "lines") {
    replaceRow.classList.remove("hidden");
    doc("pasteReplace").checked = true;   // default: replace existing on target date
  } else {
    replaceRow.classList.add("hidden");
    doc("pasteReplace").checked = false;
  }

  doc("pasteModalOverlay").classList.remove("hidden");
  _updatePasteMultiPreview();
}

/** Compute the list of dates that match the multi-date paste settings */
function _pasteMultiDates() {
  const from = doc("pasteMultiFrom").value;
  const to   = doc("pasteMultiTo").value;
  if (!from || !to || to < from) return [];
  const selectedDOW = new Set(
    [...document.querySelectorAll(".paste-dow-cb")]
      .filter(cb => cb.checked)
      .map(cb => parseInt(cb.value, 10))
  );
  const dates = [];
  const cur = new Date(from + "T00:00:00");
  const end = new Date(to + "T00:00:00");
  while (cur <= end) {
    if (selectedDOW.has(cur.getDay())) {
      dates.push(dateToStr(cur));
    }
    cur.setDate(cur.getDate() + 1);
  }
  return dates;
}

function _updatePasteMultiPreview() {
  const preview = doc("pasteMultiPreviewCount");
  if (!preview) return;
  const dates = _pasteMultiDates();
  preview.textContent = dates.length > 0
    ? `Sẽ paste vào ${dates.length} ngày: ${dates.slice(0, 5).join(", ")}${dates.length > 5 ? "…" : ""}`
    : "Không có ngày nào phù hợp";
}

/** Add N days to a "YYYY-MM-DD" string and return "YYYY-MM-DD" */
function _addDaysStr(dateStr, n) {
  if (!n) return dateStr;
  const d = new Date(dateStr + "T00:00:00");
  d.setDate(d.getDate() + n);
  return dateToStr(d);
}

/** Execute the paste operation */
async function confirmPaste() {
  if (!state.clipboard) return;
  const { type, sectors } = state.clipboard;
  const doReplace   = doc("pasteReplace").checked;
  const dateMode    = (document.querySelector('input[name="pasteDateMode"]:checked') || {}).value || "single";

  // Build source-aircraft → target-aircraft mapping
  let acMap = {};              // sourceAcId -> targetAcId (type === "lines" only)
  let multiTargetAcIds = [];   // list of target aircraft ids (type !== "lines")
  if (type === "lines") {
    document.querySelectorAll(".paste-line-target-sel").forEach(sel => {
      const srcId = parseInt(sel.dataset.srcAcId, 10);
      acMap[srcId] = parseInt(sel.value, 10);
    });
    if (Object.values(acMap).some(v => !v)) { alert("Chọn đầy đủ tàu đích cho mỗi line"); return; }
  } else {
    multiTargetAcIds = [...doc("pasteAircraftId").selectedOptions].map(o => parseInt(o.value, 10));
    if (multiTargetAcIds.length === 0) { alert("Chọn ít nhất một tàu bay đích"); return; }
  }
  const allTargetAcIds = type === "lines" ? [...new Set(Object.values(acMap))] : [...multiTargetAcIds];

  // Determine target date(s)
  let targetDates;
  if (dateMode === "range") {
    targetDates = _pasteMultiDates();
    if (targetDates.length === 0) {
      alert("Không có ngày nào phù hợp với điều kiện đã chọn."); return;
    }
  } else if (dateMode === "calendar") {
    targetDates = _pasteCalPicker ? _pasteCalPicker.getSelectedDates() : [];
    if (targetDates.length === 0) {
      alert("Chưa chọn ngày nào trên lịch."); return;
    }
  } else {
    const singleDate = doc("pasteDate").value;
    if (!singleDate) { alert("Chọn ngày đích"); return; }
    targetDates = [singleDate];
  }

  // Each picked date acts as the ANCHOR (day 0) for the pasted line — sectors
  // that originally span multiple days (via s._dayOffset, e.g. a redeye whose
  // arrival is "+1d") must keep their relative spacing to the anchor date,
  // otherwise a multi-day line copy would incorrectly collapse onto a single
  // date when pasted via "Khoảng ngày + Thứ" / "Chọn ngày cụ thể".
  const ignoreOffset = false;
  const maxOffset = Math.max(0, ...sectors.map(s => s._dayOffset || 0));

  const created  = [];
  const failed   = [];
  const deleted  = [];

  // For "lines" (multi-aircraft copy), each sector already carries its own source
  // aircraft_id, mapped via acMap. For "sectors"/"line" (single group of sectors),
  // paste the SAME group into EVERY selected target aircraft.
  const targetLoop = type === "lines" ? [null] : multiTargetAcIds;

  for (const loopTargetAcId of targetLoop) {
    const resolveTargetAcId = (s) => type === "lines" ? acMap[s.aircraft_id] : loopTargetAcId;

    for (const targetDate of targetDates) {
      // If "replace" is checked (only available for type=line/lines), delete existing active
      // sectors on target date(s) AND any offset dates (next-day sectors), for this target ac
      if ((type === "line" || type === "lines") && doReplace) {
        const datesToClear = new Set();
        for (let off = 0; off <= maxOffset; off++) {
          datesToClear.add(_addDaysStr(targetDate, off));
        }
        const relevantAcIds = type === "lines" ? allTargetAcIds : [loopTargetAcId];
        const existing = (state.allSectors || state.sectors).filter(
          s => relevantAcIds.includes(s.aircraft_id) && datesToClear.has(s.flight_date) && s.status === "active"
        );
        for (const s of existing) {
          try {
            await API.deleteSector(s.id);
            deleted.push(s);
          } catch (e) {
            console.warn("Could not delete sector", s.id, e);
          }
        }
      }

      for (const s of sectors) {
        const dayOffset  = ignoreOffset ? 0 : (s._dayOffset || 0);
        const sectorDate = _addDaysStr(targetDate, dayOffset);
        const tgtAcId = resolveTargetAcId(s);
        const payload = {
          aircraft_id : tgtAcId,
          flight_date : sectorDate,
          origin      : s.origin,
          destination : s.destination,
          dep_utc     : s.dep_utc,
          arr_utc     : s.arr_utc,
          flight_number: s.flight_number || null,
          color       : s.color || null,
          service_code: s.service_code || "J",
        };
        try {
          const result = await API.createSector(payload);
          created.push(result);
        } catch (e) {
          failed.push(`${dayOffset}|| ${JSON.stringify(payload)}|| ${sectorDate} ${s.origin}→${s.destination}: ${e.message}`);
        }
      }
    }

    // Avoid double-processing the "lines" case (targetLoop has a single dummy entry)
    if (type === "lines") break;
  }

  closeModal("pasteModalOverlay");

  if (created.length > 0) {
    const deletedCopy = [...deleted];
    const dateLabel = targetDates.length === 1 ? targetDates[0] : `${targetDates.length} ngày`;
    const targetLabel = allTargetAcIds.length > 1
      ? `${allTargetAcIds.length} tàu`
      : (state.aircraft.find(a => a.id === allTargetAcIds[0]) || {}).registration || allTargetAcIds[0];
    history.push({
      label: `Paste ${created.length} chặng vào ${targetLabel} (${dateLabel})`,
      undo: async () => {
        for (const c of created) await API.deleteSector(c.id).catch(() => {});
        for (const s of deletedCopy) await API.createSector({
          aircraft_id: s.aircraft_id, flight_date: s.flight_date,
          origin: s.origin, destination: s.destination,
          dep_utc: s.dep_utc, arr_utc: s.arr_utc,
          flight_number: s.flight_number || null, color: s.color || null, service_code: s.service_code || "J",

        }).catch(() => {});
        await refreshGantt();
      },
      redo: async () => {
        for (const s of deletedCopy) await API.deleteSector(s.id).catch(() => {});
        const redoLoop = type === "lines" ? [null] : multiTargetAcIds;
        for (const loopTargetAcId of redoLoop) {
          const resolveTargetAcId = (s) => type === "lines" ? acMap[s.aircraft_id] : loopTargetAcId;
          for (const date of targetDates) {
            for (const s of sectors) {
              const dayOff = ignoreOffset ? 0 : (s._dayOffset || 0);
              await API.createSector({
                aircraft_id: resolveTargetAcId(s), flight_date: _addDaysStr(date, dayOff),
                origin: s.origin, destination: s.destination,
                dep_utc: s.dep_utc, arr_utc: s.arr_utc,
                flight_number: s.flight_number || null, color: s.color || null, service_code: s.service_code || "J",

              }).catch(() => {});
            }
          }
          if (type === "lines") break;
        }
        await refreshGantt();
      },
    });

    // Navigate to the first pasted date if different
    const firstDate = targetDates[0];
    if (firstDate !== state.currentDate) {
      state.currentDate = firstDate;
      doc("currentDate").value = firstDate;
      updateDateLabel();
      updateSeasonBadge();
    }
    await refreshGantt();
    const replaceMsg = deleted.length > 0 ? ` (đã xóa ${deleted.length} chặng cũ)` : "";
    showToast(`Đã paste ${created.length} chặng bay vào ${dateLabel}${replaceMsg}`, "success");
  }

  if (failed.length > 0) {
    alert("Paste thất bại:\n" + failed.join("\n"));
  }
}

// ─── Import sectors from Excel template (date range + day-of-week pattern) ───
function openImportPatternModal() {
  doc("importPatternFileInput").value = "";
  doc("importPatternModalOverlay").classList.remove("hidden");
}

function downloadImportPatternTemplate() {
  const rows = [
    ["Ngày", "FLT", "TYPE", "REG", "AC", "DEP", "ARR", "STD", "STA"],
    ["01/12/2026", 203,  "J", "VN-A129", "321", "HAN", "DAD", "3:05", "4:30"],
    ["01/12/2026", 8567, "C", "VN-A129", "321", "DAD", "MFM", "5:50", "7:20"],
    ["02/12/2026", 254,  "J", "VN-A129", "321", "SGN", "DAD", "6:20", "7:45"],
  ];
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws["!cols"] = rows[0].map((h, i) => {
    const maxLen = Math.max(h.length, ...rows.slice(1).map(r => String(r[i] || "").length));
    return { wch: Math.min(maxLen + 2, 30) };
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Mau");
  XLSX.writeFile(wb, "mau_import_chuyen_bay.xlsx");
}

async function confirmImportPattern() {
  const fileInput = doc("importPatternFileInput");
  const file = fileInput.files[0];
  if (!file) { alert("Chọn file Excel mẫu trước"); return; }

  const formData = new FormData();
  formData.append("file", file);

  try {
    showToast("Đang import chuyến bay...", "info");
    const res = await fetch("/api/sectors/import-pattern", {
      method: "POST",
      body: formData,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || "Import thất bại");
    }
    const result = await res.json();
    closeModal("importPatternModalOverlay");
    history.clear();
    // Jump to the first imported date so the new sectors are visible
    if (result.first_date && result.first_date !== state.currentDate) {
      state.currentDate = result.first_date;
      doc("currentDate").value = result.first_date;
      updateDateLabel();
      updateSeasonBadge();
    }
    await refreshView();
    let msg = `Đã tạo ${result.created} chuyến bay` +
      (result.skipped > 0 ? `, bỏ qua ${result.skipped} chuyến đã tồn tại` : "") + ".";
    if (result.errors && result.errors.length > 0) {
      msg += `\n\nCác dòng bị lỗi:\n` +
        result.errors.slice(0, 20).map(e => `- Dòng ${e.row}: ${e.error}`).join("\n");
      if (result.errors.length > 20) msg += `\n... và ${result.errors.length - 20} dòng khác`;
    }
    showToast(`Import mẫu: đã tạo ${result.created} chuyến bay`, "success");
    alert(msg);
  } catch (err) {
    alert("Lỗi import: " + err.message);
  }
}

// ─── Clear schedule (xoá lịch theo giai đoạn / ngày cụ thể / line tàu) ───────
let _clearCalPicker = null;
let _clearPreviewSectors = null; // cached matching sectors from last preview

function openClearModal() {
  if (!isEditorRole()) return;

  // Aircraft multi-select
  const sel = doc("clearAircraftIds");
  sel.innerHTML = state.aircraft.map(ac =>
    `<option value="${ac.id}">${ac.registration}${ac.ac_type ? " (" + ac.ac_type + ")" : ""}</option>`
  ).join("");

  // Reset date mode to "range"
  document.querySelectorAll('input[name="clearDateMode"]').forEach(r => { r.checked = (r.value === "range"); });
  doc("clearRangeSection").classList.remove("hidden");
  doc("clearCalendarSection").classList.add("hidden");
  doc("clearDateFrom").value = state.currentDate;
  doc("clearDateTo").value   = state.currentDate;

  if (_clearCalPicker) { _clearCalPicker.destroy(); _clearCalPicker = null; }

  doc("clearPreviewBox").classList.add("hidden");
  doc("clearPreviewList").innerHTML = "";
  _clearPreviewSectors = null;

  doc("clearModalOverlay").classList.remove("hidden");
}

/** Returns the set of target dates based on the selected date mode in the Clear modal */
function _clearSelectedDates() {
  const mode = (document.querySelector('input[name="clearDateMode"]:checked') || {}).value || "range";
  if (mode === "calendar") {
    return _clearCalPicker ? _clearCalPicker.getSelectedDates() : [];
  }
  const from = doc("clearDateFrom").value;
  const to   = doc("clearDateTo").value;
  if (!from || !to || to < from) return [];
  const dates = [];
  const cur = new Date(from + "T00:00:00");
  const end = new Date(to + "T00:00:00");
  while (cur <= end) {
    dates.push(dateToStr(cur));
    cur.setDate(cur.getDate() + 1);
  }
  return dates;
}

/** Finds sectors matching the selected aircraft + dates, returns them (active only) */
async function _clearFindMatchingSectors() {
  const dates = _clearSelectedDates();
  if (dates.length === 0) { alert("Chưa chọn ngày hợp lệ."); return null; }

  const selAcIds = [...doc("clearAircraftIds").selectedOptions].map(o => parseInt(o.value, 10));
  const dateSet = new Set(dates);
  const minDate = dates.reduce((a, b) => a < b ? a : b);
  const maxDate = dates.reduce((a, b) => a > b ? a : b);

  const allSectors = await API.getSectorsPeriod(minDate, maxDate);
  return allSectors.filter(s =>
    s.status === "active" &&
    dateSet.has(s.flight_date) &&
    (selAcIds.length === 0 || selAcIds.includes(s.aircraft_id))
  );
}

async function runClearPreview() {
  try {
    const matched = await _clearFindMatchingSectors();
    if (matched === null) return;
    _clearPreviewSectors = matched;
    const box = doc("clearPreviewBox");
    const summary = doc("clearPreviewSummary");
    const list = doc("clearPreviewList");
    box.classList.remove("hidden");
    summary.textContent = `Tìm thấy ${matched.length} chặng bay khớp điều kiện.`;
    list.innerHTML = matched.slice(0, 300).map(s => {
      const ac = state.aircraft.find(a => a.id === s.aircraft_id);
      return `<div class="paste-preview-row">` +
        `<span class="paste-day-offset">${ac ? ac.registration : s.aircraft_id}</span>` +
        `<span class="paste-sector-route">${s.origin}→${s.destination}</span>` +
        `<span class="paste-sector-time">${s.flight_date} ${s.dep_utc}–${s.arr_utc} UTC</span></div>`;
    }).join("") + (matched.length > 300 ? `<div class="hint-text">... và ${matched.length - 300} chặng khác</div>` : "");
  } catch (e) {
    alert("Lỗi xem trước: " + e.message);
  }
}

async function confirmClearSchedule() {
  if (!isEditorRole()) return;
  let matched = _clearPreviewSectors;
  if (!matched) {
    matched = await _clearFindMatchingSectors();
    if (matched === null) return;
  }
  if (matched.length === 0) {
    alert("Không có chặng bay nào khớp điều kiện để xoá.");
    return;
  }
  if (!confirm(`Bạn có chắc muốn xoá vĩnh viễn ${matched.length} chặng bay đã chọn? Hành động này có thể Undo (Ctrl+Z) ngay sau đó.`)) return;

  // Guard against double-click/double-submit: deleting many sectors one by
  // one can take a moment, and firing the delete loop twice concurrently for
  // the same sector ids causes a backend race (ObjectDeletedError) since the
  // second request tries to delete a row the first one already removed.
  const btn = doc("btnConfirmClear");
  if (btn) btn.disabled = true;

  try {
    const deletedCopy = matched.map(s => ({ ...s }));
    const failedIds = [];
    for (const s of matched) {
      try {
        await API.deleteSector(s.id);
      } catch (e) {
        failedIds.push(s.id);
      }
    }

    closeModal("clearModalOverlay");

    history.push({
      label: `Xoá ${deletedCopy.length} chặng bay theo giai đoạn`,
      undo: async () => {
        for (const s of deletedCopy) {
          await API.createSector({
            aircraft_id: s.aircraft_id, flight_date: s.flight_date,
            origin: s.origin, destination: s.destination,
            dep_utc: s.dep_utc, arr_utc: s.arr_utc,
            flight_number: s.flight_number || null, color: s.color || null, service_code: s.service_code || "J",

          }).catch(() => {});
        }
        await refreshGantt();
      },
      redo: async () => {
        for (const s of deletedCopy) {
          const pool = state.allSectors || [];
          const match = pool.find(x => x.aircraft_id === s.aircraft_id && x.flight_date === s.flight_date &&
            x.origin === s.origin && x.destination === s.destination && x.dep_utc === s.dep_utc);
          if (match) await API.deleteSector(match.id).catch(() => {});
        }
        await refreshGantt();
      },
    });

    await refreshView();
    const msg = failedIds.length > 0
      ? `Đã xoá ${deletedCopy.length - failedIds.length}/${deletedCopy.length} chặng (một số thất bại).`
      : `Đã xoá ${deletedCopy.length} chặng bay.`;
    showToast(msg, failedIds.length > 0 ? "warn" : "success");
  } finally {
    if (btn) btn.disabled = false;
  }
}



function bindAcContextMenu() {
  // Right-click handler is attached in gantt.js via dispatch event
  document.addEventListener("ac-rightclick", e => {
    _ctxAircraft = e.detail.ac;
    const cm = doc("acContextMenu");
    cm.style.left = e.detail.x + "px";
    cm.style.top  = e.detail.y + "px";
    cm.classList.remove("hidden");
  });

  document.addEventListener("click", () => {
    const cm = doc("acContextMenu");
    if (cm) cm.classList.add("hidden");
  });

  doc("acCmSwap").addEventListener("click", () => {
    if (_ctxAircraft) openSwapModal(_ctxAircraft);
  });
  doc("acCmEdit").addEventListener("click", () => {
    if (_ctxAircraft) openAircraftModal(_ctxAircraft);
  });
  doc("acCmCopy").addEventListener("click", () => {
    const selIds = gantt.getSelectedAircraftIds ? gantt.getSelectedAircraftIds() : [];
    if (selIds.length > 1) {
      copyMultipleAircraftLines(selIds);
    } else if (_ctxAircraft) {
      copyAircraftLine(_ctxAircraft.id, _ctxAircraft.registration);
    }
  });
  doc("acCmQuickPaste").addEventListener("click", () => {
    if (_ctxAircraft) quickPasteRows(_ctxAircraft, [state.currentDate]);
  });
  doc("acCmDelete").addEventListener("click", async () => {
    if (!_ctxAircraft) return;
    const ac = _ctxAircraft;
    const sectorCount = state.sectors.filter(s => s.aircraft_id === ac.id).length;
    const label = sectorCount > 0
      ? `${ac.registration} và ${sectorCount} chặng bay sẽ bị xoá vĩnh viễn.`
      : `${ac.registration}`;
    if (!confirm(`Xoá tàu bay ${label}?`)) return;
    try {
      await API.deleteAircraft(ac.id);
      state.aircraft = await API.getAircraft();
      await refreshGantt();
    } catch (e) {
      alert("Lỗi xoá tàu bay: " + e.message);
    }
  });
}

async function deleteAllAircraft() {
  if (!isEditorRole()) return;
  const n = state.aircraft.length;
  if (n === 0) { showToast("Không có tàu bay nào để xoá", "warn"); return; }
  if (!confirm(`XOÁ TOÀN BỘ ${n} tàu bay?\n\nTất cả chặng bay và lịch bảo dưỡng của các tàu này cũng sẽ bị xoá vĩnh viễn và KHÔNG thể hoàn tác.`)) return;
  const typed = prompt(`Để xác nhận, nhập số lượng tàu sẽ bị xoá (${n}):`);
  if (typed === null) return;
  if (String(typed).trim() !== String(n)) { alert("Số nhập không khớp — đã huỷ thao tác."); return; }
  try {
    const r = await API.deleteAllAircraft();
    history.clear();
    state.aircraft = await API.getAircraft();
    await refreshView();
    showToast(`Đã xoá ${r.aircraft_deleted} tàu và ${r.sectors_deleted} chặng bay`, "success");
  } catch (e) {
    alert("Lỗi xoá tàu bay: " + e.message);
  }
}

function openSwapModal(ac) {
  // Close any open modal overlays, inline forms, and context menus first
  document.querySelectorAll(".modal-overlay:not(.hidden)").forEach(m => m.classList.add("hidden"));
  document.querySelectorAll(".inline-form:not(.hidden)").forEach(f => f.classList.add("hidden"));
  const cm = doc("acContextMenu");
  if (cm) cm.classList.add("hidden");

  doc("swapAcAId").value   = ac.id;
  doc("swapAcAName").value = ac.registration + (ac.ac_type ? ` (${ac.ac_type})` : "");
  doc("swapDateScope").value = "day";
  
  // Initialize date range inputs with current date
  doc("swapStartDate").value = state.currentDate;
  doc("swapEndDate").value = state.currentDate;

  // Populate target aircraft dropdown (exclude self)
  const sel = doc("swapAcBId");
  sel.innerHTML = "";
  for (const a of state.aircraft) {
    if (a.id === ac.id || a.id === -1) continue;
    const opt = document.createElement("option");
    opt.value = a.id;
    opt.textContent = a.registration + (a.ac_type ? ` (${a.ac_type})` : "");
    sel.appendChild(opt);
  }

  const updateHint = () => {
    const scope = doc("swapDateScope").value;
    const dateRangeGroup = doc("swapDateRangeGroup");
    
    // Show/hide date range inputs
    dateRangeGroup.style.display = scope === "range" ? "" : "none";
    
    let hint = "";
    if (scope === "day") {
      hint = `Sẽ hoán đổi tất cả chuyến bay của ${ac.registration} và tàu được chọn trong ngày ${state.currentDate}.`;
    } else if (scope === "range") {
      const start = doc("swapStartDate").value || "?";
      const end = doc("swapEndDate").value || "?";
      hint = `Sẽ hoán đổi tất cả chuyến bay từ ${start} đến ${end}.`;
    } else {
      hint = `Sẽ hoán đổi tất cả chuyến bay trong TOÀN BỘ lịch bay của hai tàu.`;
    }
    doc("swapHintText").textContent = hint;
  };
  updateHint();
  doc("swapDateScope").onchange = updateHint;
  doc("swapStartDate").onchange = updateHint;
  doc("swapEndDate").onchange = updateHint;

  doc("swapAircraftModal").classList.remove("hidden");
}

async function confirmSwap() {
  if (!requireSectorEdit()) return;
  const acAId = parseInt(doc("swapAcAId").value, 10);
  const acBId = parseInt(doc("swapAcBId").value, 10);
  const scope = doc("swapDateScope").value;
  
  let date = null;
  let startDate = null;
  let endDate = null;
  
  if (scope === "day") {
    date = state.currentDate;
  } else if (scope === "range") {
    startDate = doc("swapStartDate").value;
    endDate = doc("swapEndDate").value;
    if (!startDate || !endDate) {
      alert("Vui lòng chọn ngày bắt đầu và kết thúc");
      return;
    }
    if (startDate > endDate) {
      alert("Ngày bắt đầu phải trước hoặc bằng ngày kết thúc");
      return;
    }
  }

  const acA = state.aircraft.find(a => a.id === acAId);
  const acB = state.aircraft.find(a => a.id === acBId);
  const nameA = acA ? acA.registration : acAId;
  const nameB = acB ? acB.registration : acBId;
  
  let confirmMsg = `Hoán đổi toàn bộ tuyến bay giữa ${nameA} và ${nameB}`;
  if (date) {
    confirmMsg += ` (ngày ${date})`;
  } else if (startDate && endDate) {
    confirmMsg += ` (từ ${startDate} đến ${endDate})`;
  } else {
    confirmMsg += ` (tất cả ngày)`;
  }
  confirmMsg += "?";
  
  if (!confirm(confirmMsg)) return;

  try {
    const payload = { aircraft_a_id: acAId, aircraft_b_id: acBId };
    if (date) {
      payload.date = date;
    } else if (startDate && endDate) {
      payload.start_date = startDate;
      payload.end_date = endDate;
    }
    
    const result = await API.swapAircraft(payload);
    doc("swapAircraftModal").classList.add("hidden");
    await refreshGantt();
    showToast(`Đã hoán đổi: ${result.swapped_a} chuyến của ${result.aircraft_a} ↔ ${result.swapped_b} chuyến của ${result.aircraft_b}`, "success");
  } catch (err) {
    alert("Lỗi hoán đổi: " + err.message);
  }
}

// ─── Edit aircraft from Gantt label ──────────────────────────────────────────
document.addEventListener("edit-aircraft", e => openAircraftModal(e.detail));

// ─── Table search helper ─────────────────────────────────────────────────────
function _bindTableSearch(inputId, tbodyId) {
  const input = doc(inputId);
  if (!input) return;
  input.addEventListener("input", () => {
    const query = input.value.toLowerCase().trim();
    const tbody = doc(tbodyId);
    if (!tbody) return;
    const rows = tbody.querySelectorAll("tr");
    for (const row of rows) {
      const text = row.textContent.toLowerCase();
      row.style.display = (!query || text.includes(query)) ? "" : "none";
    }
  });
}

// ─── Main UI bindings ─────────────────────────────────────────────────────────
function bindUI() {
  // ── 24h time input auto-format for all .time-input-24h fields ────────────
  document.querySelectorAll(".time-input-24h").forEach(inp => {
    inp.addEventListener("input", e => {
      let v = e.target.value.replace(/[^\d]/g, ""); // digits only
      if (v.length >= 3) v = v.slice(0, 2) + ":" + v.slice(2, 4);
      if (v.length > 5) v = v.slice(0, 5);
      e.target.value = v;
    });
    inp.addEventListener("blur", e => {
      const v = e.target.value.trim();
      if (!v) return;
      const prev = e.target.value;
      const m = v.match(/^(\d{1,2}):?(\d{2})$/);
      if (m) {
        const h = Math.min(23, parseInt(m[1], 10));
        const min = Math.min(59, parseInt(m[2], 10));
        e.target.value = String(h).padStart(2, "0") + ":" + String(min).padStart(2, "0");
      } else {
        e.target.value = "";
      }
      // Always fire change so autoFillArr / updateTimeHints pick up the value
      if (e.target.value !== prev || e.target.value) {
        e.target.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
  });

  // Header navigation
  doc("btnPrevPeriod").addEventListener("click", () => navigateDate(-1));
  doc("btnNextPeriod").addEventListener("click", () => navigateDate(+1));
  doc("currentDate").addEventListener("change", e => {
    state.currentDate = e.target.value;
    updateDateLabel();
    updateSeasonBadge();
    refreshView();
  });

  // View mode toggle
  doc("btnViewDay").addEventListener("click",   () => setViewMode("day"));
  doc("btnViewWeek").addEventListener("click",  () => setViewMode("week"));
  doc("btnViewMonth").addEventListener("click", () => setViewMode("month"));

  // Days-shown selector (Gantt day count)
  const daysSelect = doc("daysShownSelect");
  if (daysSelect) {
    daysSelect.addEventListener("change", e => {
      DAYS_SHOWN = parseInt(e.target.value, 10) || 7;
      if (state.viewMode === "day") refreshGantt();
    });
  }

  // Timezone toggle
  doc("btnLCT").addEventListener("click", () => {
    state.timezone = "LCT";
    doc("btnLCT").classList.add("active");
    doc("btnUTC").classList.remove("active");
    refreshView();
  });
  doc("btnUTC").addEventListener("click", () => {
    state.timezone = "UTC";
    doc("btnUTC").classList.add("active");
    doc("btnLCT").classList.remove("active");
    refreshView();
  });

  // Undo / Redo
  doc("btnUndo").addEventListener("click", () => history.undo().then(refreshGantt));
  doc("btnRedo").addEventListener("click", () => history.redo().then(refreshGantt));

  // Zoom buttons
  doc("btnZoomIn").addEventListener("click", () => {
    PX_PER_MIN = Math.min(8, PX_PER_MIN * 1.3);
    if (gantt._aircraft) gantt._reRender();
    gantt._updateZoomIndicator();
  });
  doc("btnZoomOut").addEventListener("click", () => {
    PX_PER_MIN = Math.max(0.3, PX_PER_MIN / 1.3);
    if (gantt._aircraft) gantt._reRender();
    gantt._updateZoomIndicator();
  });
  doc("btnZoomReset").addEventListener("click", () => gantt.resetZoom());

  // Logout
  doc("btnLogout").addEventListener("click", async () => {
    if (!confirm("Đăng xuất khỏi hệ thống?")) return;
    await fetch("/api/auth/logout", { method: "POST" });
    window.location.href = "/login";
  });

  // Keyboard shortcuts
  document.addEventListener("keydown", e => {
    // Ignore shortcuts when typing in inputs/textareas/selects
    const tag = e.target.tagName;
    const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

    if ((e.ctrlKey || e.metaKey) && e.key === "z" && !e.shiftKey) {
      e.preventDefault(); history.undo().then(refreshGantt);
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === "y" || (e.key === "z" && e.shiftKey))) {
      e.preventDefault(); history.redo().then(refreshGantt);
    }

    // Copy (Ctrl+C): copy selected sectors
    if ((e.ctrlKey || e.metaKey) && e.key === "c" && !inInput) {
      copySelectedSectors();
    }

    // Delete key: active → move to HUỶ row; already-cancelled → delete permanently
    if ((e.key === "Delete" || e.key === "Backspace") && !inInput) {
      const selectedIds = gantt.getSelectedSectorIds();
      if (selectedIds.length > 0) {
        e.preventDefault();
        const pool = state.allSectors || state.sectors;
        const targets = pool.filter(s => selectedIds.includes(s.id));
        if (targets.length === 0) return;
        deleteOrCancelSectors(targets).then(() => gantt._clearSelection());
      }
    }

    // Paste (Ctrl+V): open paste modal
    if ((e.ctrlKey || e.metaKey) && e.key === "v" && !inInput) {
      e.preventDefault();
      openPasteModal();
    }

    if (e.key === "Escape") {
      document.querySelectorAll(".modal-overlay:not(.hidden)").forEach(m => m.classList.add("hidden"));
      doc("contextMenu").classList.add("hidden");
      const _acCm = doc("acContextMenu");
      if (_acCm) _acCm.classList.add("hidden");
    }
  });

  // Toolbar buttons
  doc("btnAddAircraft").addEventListener("click", () => openAircraftModal());
  doc("btnAddSector").addEventListener("click",   () => openSectorModal());
  doc("btnAddChain").addEventListener("click",    openChainModal);
  doc("btnChainPreview").addEventListener("click", previewChain);
  doc("btnSaveChain").addEventListener("click",   saveChain);
  doc("btnRules").addEventListener("click",       openRulesModal);
  doc("btnReport").addEventListener("click",      openReportModal);
  doc("btnExport").addEventListener("click",      openExportModal);
  doc("btnSaveFile").addEventListener("click",   openExportFile);
  const _btnAutoPurge = doc("btnAutoPurge");
  if (_btnAutoPurge) _btnAutoPurge.addEventListener("click", toggleAutoPurge);
  const _btnSaveAll = doc("btnSaveAll");
  if (_btnSaveAll) _btnSaveAll.addEventListener("click", saveAllDatabases);
  doc("btnImportFile").addEventListener("click", openImportFile);
  doc("importFileInputXLSX").addEventListener("change", handleImportFileXLSX);
  doc("importFileInputJSON").addEventListener("change",  handleImportFileJSON);

  doc("btnAuditLog").addEventListener("click",    openAuditModal);
  if (doc("btnAddMaintenance")) {
    doc("btnAddMaintenance").addEventListener("click", () => openMaintenanceModal());
  }

  // Route color modal & toggle
  doc("btnRouteColors").addEventListener("click", openRouteColorModal);
  doc("chkRouteColorEnabled").addEventListener("change", async (e) => {
    state.routeColorEnabled = e.target.checked;
    // Sync modal checkbox
    const modalChk = doc("chkRouteColorEnabledModal");
    if (modalChk) modalChk.checked = e.target.checked;
    await API.setSetting("route_color_enabled", e.target.checked ? "true" : "false");
    refreshView();
  });
  // Modal checkbox syncs back to toolbar toggle
  const _modalRCChk = doc("chkRouteColorEnabledModal");
  if (_modalRCChk) {
    _modalRCChk.addEventListener("change", async (e) => {
      state.routeColorEnabled = e.target.checked;
      doc("chkRouteColorEnabled").checked = e.target.checked;
      await API.setSetting("route_color_enabled", e.target.checked ? "true" : "false");
      refreshView();
    });
  }
  doc("btnAddRouteColor").addEventListener("click", addRouteColor);
  // Clear all route colors
  const _btnClearRC = doc("btnClearAllRouteColors");
  if (_btnClearRC) {
    _btnClearRC.addEventListener("click", async () => {
      if (!isEditorRole()) return;
      const ok = await showConfirm("Xóa toàn bộ quy tắc màu chặng bay?", "Xóa hết màu chặng");
      if (!ok) return;
      try {
        const colors = await API.getRouteColors();
        for (const rc of colors) await API.deleteRouteColor(rc.id);
        state.routeColors = {};
        await renderRouteColorList();
        if (state.routeColorEnabled) refreshView();
        showToast("Đã xóa tất cả màu chặng bay.", "success");
      } catch (err) {
        alert("Lỗi: " + err.message);
      }
    });
  }

  // Sector modal
  doc("btnSaveSector").addEventListener("click", saveSector);
  doc("sectorRepeatMode").addEventListener("change", () => {
    const checked = doc("sectorRepeatMode").checked;
    doc("sectorRepeatPanel").classList.toggle("hidden", !checked);
    // When switching to repeat mode, sync dateFrom to current sectorDate value
    if (checked) {
      const d = doc("sectorDate").value || state.currentDate;
      doc("sectorDateFrom").value = d;
      if (!doc("sectorDateTo").value || doc("sectorDateTo").value < d) {
        doc("sectorDateTo").value = d;
      }
    }
  });
  doc("sectorColor").addEventListener("input", () => {
    doc("sectorColor").dataset.hasColor = "1";
  });
  doc("sectorColor").addEventListener("change", () => {
    doc("sectorColor").dataset.hasColor = "1";
  });
  doc("sectorAircraftId").addEventListener("change", () => {
    // Only auto-update the SVC default when adding a NEW sector (not editing
    // an existing one, whose service_code should stay whatever it already is).
    if (doc("sectorId").value) return;
    const svcSel = doc("sectorServiceCode");
    if (svcSel) svcSel.value = getDefaultSvcForAircraft(parseInt(doc("sectorAircraftId").value, 10));
  });
  doc("btnResetSectorColor").addEventListener("click", () => {
    // Clear the per-sector color override so it inherits the aircraft's color
    // (or, if the aircraft itself has no explicit color, the same auto
    // route-based color the Gantt chart would compute — see gantt.js:routeColor).
    const acId = parseInt(doc("sectorAircraftId").value, 10);
    const ac = state.aircraft.find(a => a.id === acId);
    const origin = doc("sectorOrigin").value.trim().toUpperCase();
    const dest   = doc("sectorDest").value.trim().toUpperCase();
    let previewColor = "#2563eb";
    if (ac && ac.color) {
      previewColor = ac.color;
    } else if (origin && dest && typeof routeColor === "function") {
      previewColor = routeColor(origin, dest);
    }
    doc("sectorColor").value = previewColor;
    doc("sectorColor").dataset.hasColor = "0";
  });
  doc("sectorDep").addEventListener("change",    autoFillArr);
  doc("sectorDep").addEventListener("input",     updateTimeHints);
  doc("sectorBlockTime").addEventListener("input",autoFillArr);
  doc("sectorOrigin").addEventListener("change", () => { autoFillArr(); updateTimeHints(); });
  doc("sectorDest").addEventListener("change",   () => { autoFillArr(); updateTimeHints(); });
  doc("sectorArr").addEventListener("change",    () => {
    const dep  = doc("sectorDep").value;
    const arr  = doc("sectorArr").value;
    if (dep && arr) {
      // Compute block time in UTC
      const depUTC = sectorModalTZ === "LCT" ? applyTZ(dep, -getOriginOffset()) : dep;
      const arrUTC = sectorModalTZ === "LCT" ? applyTZ(arr, -getDestOffset())   : arr;
      doc("sectorBlockTime").value = minToTime(blockMin(depUTC, arrUTC));
    }
    autoFillArr();
  });
  doc("sectorArr").addEventListener("input", updateTimeHints);
  // TZ toggle buttons in sector modal
  doc("sectorTZUtc").addEventListener("click", () => setSectorModalTZ("UTC"));
  doc("sectorTZLct").addEventListener("click", () => setSectorModalTZ("LCT"));

  // Aircraft modal
  doc("btnSaveAircraft").addEventListener("click", saveAircraft);
  doc("btnResetSectorColors").addEventListener("click", async () => {
    const acId = parseInt(doc("aircraftId").value, 10);
    if (!acId) return;
    const ac = state.aircraft.find(a => a.id === acId);
    const reg = ac ? ac.registration : `ID ${acId}`;
    const ok = await showConfirm(
      `Xóa màu cứng trên tất cả chặng của tàu ${reg}?\nCác chặng sẽ tự kế thừa màu tàu.`,
      "Reset màu sectors"
    );
    if (!ok) return;
    try {
      await API.clearSectorColors(acId);
      await refreshGantt();
      showToast(`Đã reset màu sectors của ${reg}.`, "success");
    } catch (err) {
      alert("Lỗi: " + err.message);
    }
  });
  doc("aircraftRegSelect").addEventListener("change", () => _syncAircraftModalFromRegSelect(null));
  doc("aircraftColor").addEventListener("input", () => {
    doc("aircraftColor").dataset.hasColor = "1";
  });
  doc("aircraftColor").addEventListener("change", () => {
    doc("aircraftColor").dataset.hasColor = "1";
  });
  doc("btnResetAircraftColor").addEventListener("click", () => {
    doc("aircraftColor").value = "#2563eb";
    doc("aircraftColor").dataset.hasColor = "0";
  });

  // Rules modal buttons
  doc("btnSaveMassTAT").addEventListener("click", saveMassTAT);
  doc("btnAddTAT").addEventListener("click", () => {
    doc("tatId").value = "";
    doc("tatStation").value = "";
    doc("tatTime").value = "00:40";
    doc("tatIsDomestic").value = "";
    doc("tatIsDomestic").disabled = false;
    doc("tatIsDomestic").title = "";
    doc("tatFormTitle").textContent = "Thêm TAT Rule";
    doc("tatFormModal").classList.remove("hidden");
  });
  doc("btnSaveTAT").addEventListener("click", saveTAT);
  // Auto-fill is_domestic when station matches a known airport
  doc("tatStation").addEventListener("input", () => {
    const code = doc("tatStation").value.toUpperCase().trim();
    const ap = state.airports[code];
    const sel = doc("tatIsDomestic");
    if (ap) {
      sel.value = ap.is_domestic ? "true" : "false";
      sel.disabled = true;
      sel.title = "Tự động từ múi giờ sân bay";
    } else {
      sel.disabled = false;
      sel.title = "";
    }
  });
  doc("btnExportTAT").addEventListener("click", exportTATExcel);
  doc("btnImportTAT").addEventListener("click", () => doc("tatFileInput").click());
  doc("tatFileInput").addEventListener("change", importTATExcel);

  doc("btnAddBT").addEventListener("click", () => {
    doc("btId").value = "";
    doc("btOrigin").value = "";
    doc("btDest").value = "";
    doc("btTime").value = "01:30";
    doc("btATS").value = "";
    doc("btDistKm").value = "";
    doc("btFormTitle").textContent = "Thêm Block Time Rule";
    doc("btRoundWrap").classList.remove("hidden");
    doc("btRound").checked = true;
    doc("btTimeR").value = "01:30"; doc("btATSR").value = ""; doc("btDistKmR").value = "";
    _btRetDirty = { time: false, ats: false, dist: false };
    _btUpdateRound();
    doc("btFormModal").classList.add("hidden");
    doc("btFormModal").classList.remove("hidden");
  });
  doc("btnSaveBT").addEventListener("click", saveBT);
  ["btOrigin", "btDest", "btTime", "btATS", "btDistKm"].forEach(id => doc(id).addEventListener("input", _btUpdateRound));
  doc("btRound").addEventListener("change", _btUpdateRound);
  doc("btTimeR").addEventListener("input", () => { _btRetDirty.time = true; });
  doc("btATSR").addEventListener("input", () => { _btRetDirty.ats = true; });
  doc("btDistKmR").addEventListener("input", () => { _btRetDirty.dist = true; });
  doc("btnExportBT").addEventListener("click", exportBTExcel);
  doc("btnImportBT").addEventListener("click", () => doc("btFileInput").click());
  doc("btFileInput").addEventListener("change", importBTExcel);

  doc("btnAddReg").addEventListener("click", () => {
    doc("regId").value = "";
    doc("regNumber").value = "";
    doc("regModel").value = "";
    doc("regSeats").value = "";
    doc("regDW").value = "";
    doc("regMTOW").value = "";
    populateRegSvcSelect("J");
    doc("regFormTitle").textContent = "Thêm Registration";
    doc("regFormModal").classList.remove("hidden");
  });
  doc("btnSaveReg").addEventListener("click", saveReg);
  doc("btnExportRegExcel").addEventListener("click", () => { window.location.href = "/api/rules/registration/export/excel"; });
  doc("btnImportRegExcel").addEventListener("click", () => doc("regFileInput").click());
  doc("regFileInput").addEventListener("change", importRegExcel);
  doc("btnExportRegCsv").addEventListener("click",   () => { window.location.href = "/api/rules/registration/export/csv"; });

  // ── Warning panel collapse/expand ─────────────────────────────────────────
  const warningPanel = doc("warningPanel");
  const toggleBtn    = doc("btnToggleWarnings");
  const collapseBtn  = doc("btnCollapseWarnings");

  // Restore saved state
  if (localStorage.getItem("warningPanelCollapsed") === "true") {
    warningPanel.classList.add("collapsed");
    toggleBtn.classList.add("visible");
  }

  collapseBtn.addEventListener("click", () => {
    warningPanel.classList.add("collapsed");
    toggleBtn.classList.add("visible");
    localStorage.setItem("warningPanelCollapsed", "true");
  });

  toggleBtn.addEventListener("click", () => {
    warningPanel.classList.remove("collapsed");
    toggleBtn.classList.remove("visible");
    localStorage.setItem("warningPanelCollapsed", "false");
  });

  // User management
  doc("btnAddUser").addEventListener("click", () => {
    doc("userId").value = "";
    doc("userUsername").value = "";
    doc("userPassword").value = "";
    doc("userDisplayName").value = "";
    doc("userRole").value = "viewer";
    doc("userFormTitle").textContent = "Thêm tài khoản";
    doc("userFormModal").classList.remove("hidden");
  });
  doc("btnSaveUser").addEventListener("click", saveUser);

  // Database management
  doc("btnAddDatabase").addEventListener("click", () => {
    doc("databaseId").value = "";
    doc("databaseName").value = "";
    doc("databaseFormTitle").textContent = "Thêm database";
    doc("databaseFormModal").classList.remove("hidden");
  });
  doc("btnSaveDatabase").addEventListener("click", saveDatabase);
  doc("btnSaveDatabasePassword").addEventListener("click", saveDatabasePassword);

  // Service Code management
  doc("btnAddServiceCode").addEventListener("click", () => {
    doc("svcCodeId").value = "";
    doc("svcCodeCode").value = "";
    doc("svcCodeStatus").value = "";
    doc("svcCodeFormTitle").textContent = "Thêm Service Code";
    doc("svcCodeFormModal").classList.remove("hidden");
  });
  doc("btnSaveServiceCode").addEventListener("click", saveServiceCode);

  // Database switcher (all roles)
  const dbSwitcherEl = doc("dbSwitcher");
  if (dbSwitcherEl) {
    dbSwitcherEl.addEventListener("change", (e) => switchDatabase(e.target.value));
  }

  // Airport modal
  doc("btnAddAirport").addEventListener("click", () => {
    doc("apCode").value = "";
    doc("apCodeInput").value = "";
    doc("apCodeInput").disabled = false;
    doc("apName").value = "";
    doc("apTZ").value = "7";
    doc("apType").value = "domestic";
    doc("apCurfewOpen").value = "";
    doc("apCurfewClose").value = "";
    doc("airportFormTitle").textContent = "Thêm sân bay";
    doc("airportFormModal").classList.remove("hidden");
  });
  doc("btnSaveAirport").addEventListener("click", saveAirport);

  // Export modal
  doc("btnRunExport").addEventListener("click", runExport);
  doc("expDisplay").addEventListener("change", () => {
    const isSlot = doc("expDisplay").value === "slot";
    const expEndEl = doc("expEnd");
    const expModeEl = doc("expMode");
    const hintEl = doc("expSlotHint");
    if (isSlot) {
      // "Theo Slot" only supports viewing a single day at a time.
      expEndEl.value = doc("expStart").value;
      expEndEl.disabled = true;
      expModeEl.value = "daily";
      expModeEl.disabled = true;
      if (hintEl) hintEl.classList.remove("hidden");
    } else {
      expEndEl.disabled = false;
      expModeEl.disabled = false;
      if (hintEl) hintEl.classList.add("hidden");
    }
    if (state.lastExportData) {
      state.lastExportData.displayMode = doc("expDisplay").value;
      renderTimetableTable(state.lastExportData);
    }
  });
  doc("expStart").addEventListener("change", () => {
    // Keep "Đến ngày" locked to "Từ ngày" while in Slot mode.
    if (doc("expDisplay").value === "slot") {
      doc("expEnd").value = doc("expStart").value;
    }
  });
  doc("expDomIntl").addEventListener("change", () => {
    if (state.lastExportData) {
      state.lastExportData.displayMode = doc("expDisplay").value;
      renderTimetableTable(state.lastExportData);
    }
  });
  if (doc("expAircraft")) {
    doc("expAircraft").addEventListener("change", () => {
      if (state.lastExportData) {
        state.lastExportData.displayMode = doc("expDisplay").value;
        renderTimetableTable(state.lastExportData);
      }
    });
  }
  if (doc("btnToggleRosterCols")) {
    doc("btnToggleRosterCols").addEventListener("click", async () => {
      state._rosterColsVisible = !state._rosterColsVisible;
      doc("btnToggleRosterCols").classList.toggle("active", state._rosterColsVisible);
      // Ensure roster rules are loaded before calculating
      if (state._rosterColsVisible && (!state._rosterRules || state._rosterRules.length === 0)) {
        state._rosterRules = await API.getRosterRules().catch(() => []);
      }
      if (state.lastExportData) {
        state.lastExportData.displayMode = doc("expDisplay").value;
        renderTimetableTable(state.lastExportData);
      }
    });
  }
  doc("btnDownloadTT").addEventListener("click", () => {
    if (state.lastExportData) downloadJSON(state.lastExportData, "timetable.json");
    else alert("Hãy xem trước rồi tải.");
  });
  doc("btnDownloadExcel").addEventListener("click", () => {
    if (state.lastExportData) downloadExcel(state.lastExportData, "timetable.xlsx");
    else alert("Hãy xem trước rồi tải.");
  });

  // Report modal
  doc("btnRunReport").addEventListener("click", runReport);
  doc("btnDownloadReport").addEventListener("click", () => {
    if (state.lastReportData) downloadJSON(state.lastReportData, "report.json");
    else alert("Hãy xem trước rồi tải.");
  });
  doc("btnDownloadReportExcel").addEventListener("click", () => {
    if (state.lastReportData) downloadReportExcel(state.lastReportData, "report.xlsx");
    else alert("Hãy xem trước rồi tải.");
  });



  // Kho mã bay
  const _bKho = doc("btnKho"); if (_bKho) _bKho.addEventListener("click", openKhoModal);
  const _bKR = doc("btnKhoRecompare"); if (_bKR) _bKR.addEventListener("click", recompareKho);
  const _bKA = doc("btnKhoApplyAll"); if (_bKA) _bKA.addEventListener("click", () => applyKho(null));
  document.querySelectorAll("#khoViews .help-tab").forEach(b => b.addEventListener("click", () => { _khoView = b.dataset.kv; _renderKho(); }));
  const _kCompact = doc("khoCompact"); if (_kCompact) _kCompact.addEventListener("change", _renderKho);
  const _kLines = doc("khoLines"); if (_kLines) _kLines.addEventListener("click", e => {
    const btn = e.target.closest("[data-apply]"); if (btn) applyKho([parseInt(btn.dataset.apply, 10)]);
  });
  const _bKX = doc("btnKhoExcel"); if (_bKX) _bKX.addEventListener("click", downloadKhoExcel);
  document.querySelectorAll("#khoFilter .help-tab").forEach(b => b.addEventListener("click", () => { _khoFilter = b.dataset.kf; _renderKho(); }));
  const _kSearch = doc("khoSearch"); if (_kSearch) _kSearch.addEventListener("input", _renderKho);

  // Telex
  const _bTx = doc("btnTelex"); if (_bTx) _bTx.addEventListener("click", openTelexModal);
  const _bTxRun = doc("btnTelexRun"); if (_bTxRun) _bTxRun.addEventListener("click", runTelexCompare);
  const _bTxXls = doc("btnTelexExcel"); if (_bTxXls) _bTxXls.addEventListener("click", () => downloadTelexExcel());
  const _bTxXlsV = doc("btnTelexExcelView"); if (_bTxXlsV) _bTxXlsV.addEventListener("click", () => downloadTelexExcel(_txView));
  const _bTxCopy = doc("btnTelexCopy"); if (_bTxCopy) _bTxCopy.addEventListener("click", copyTelexTable);
  const _bTxSave = doc("btnTelexSaveKho"); if (_bTxSave) _bTxSave.addEventListener("click", saveTelexToKho);
  document.querySelectorAll("#telexFilter .help-tab").forEach(b => b.addEventListener("click", () => _renderTelex(b.dataset.tf, null)));
  document.querySelectorAll("#telexViews .help-tab").forEach(b => b.addEventListener("click", () => _renderTelex(null, b.dataset.tv)));

  // Optimized + Compare
  const _bOptAdd = doc("btnOptAddRow"); if (_bOptAdd) _bOptAdd.addEventListener("click", () => optAddRow());
  const _bOptApply = doc("btnOptApply"); if (_bOptApply) _bOptApply.addEventListener("click", applyOptimize);
  const _bOptWarn = doc("btnOptWarn"); if (_bOptWarn) _bOptWarn.addEventListener("click", showOptWarnModal);
  const _bOptHide = doc("btnOptWarnHide"); if (_bOptHide) _bOptHide.addEventListener("click", () => closeModal("optWarnModalOverlay"));
  const _bOptClear = doc("btnOptWarnClear"); if (_bOptClear) _bOptClear.addEventListener("click", () => {
    if (_optLast) _optLast.unresolved = [];
    _updateOptWarnBadge(); closeModal("optWarnModalOverlay");
  });
  const _bOptXls = doc("btnOptWarnExcel"); if (_bOptXls) _bOptXls.addEventListener("click", downloadOptWarnExcel);
  const _bCmp = doc("btnCompare"); if (_bCmp) _bCmp.addEventListener("click", openCompareModal);
  const _bRunCmp = doc("btnRunCompare"); if (_bRunCmp) _bRunCmp.addEventListener("click", runCompare);
  const _bCmpXls = doc("btnCompareExcel"); if (_bCmpXls) _bCmpXls.addEventListener("click", downloadCompareExcel);
  document.querySelectorAll("#compareTabs .help-tab").forEach(b => b.addEventListener("click", () => _renderCompareTab(b.dataset.cmp)));
  optRefreshAircraft();

  // Mass SVC by flight number
  const _btnDelAllAc = doc("btnDeleteAllAircraft");
  if (_btnDelAllAc) _btnDelAllAc.addEventListener("click", deleteAllAircraft);
  const _btnSvcMassPreview = doc("btnSvcMassPreview");
  if (_btnSvcMassPreview) _btnSvcMassPreview.addEventListener("click", () => runSvcMass(true));
  const _btnSvcMassApply = doc("btnSvcMassApply");
  if (_btnSvcMassApply) _btnSvcMassApply.addEventListener("click", () => runSvcMass(false));
  if (doc("svcMassFrom") && !doc("svcMassFrom").value) {
    const t = state.currentDate || dateToStr(new Date());
    doc("svcMassFrom").value = t;
    doc("svcMassTo").value = t;
  }

  // Help modal
  const _btnHelp = doc("btnHelp");
  if (_btnHelp) _btnHelp.addEventListener("click", openHelpModal);
  document.querySelectorAll(".help-tab").forEach(tab => {
    tab.addEventListener("click", () => _showHelpSection(tab.dataset.help));
  });
  const _btnRefreshAudit = doc("btnRefreshAudit");
  if (_btnRefreshAudit) _btnRefreshAudit.addEventListener("click", renderAuditLog);
  const _auditFilterEntity = doc("auditFilterEntity");
  if (_auditFilterEntity) _auditFilterEntity.addEventListener("change", renderAuditLog);
  const _auditFilterAction = doc("auditFilterAction");
  if (_auditFilterAction) _auditFilterAction.addEventListener("change", renderAuditLog);
  const _auditUserSel = doc("auditFilterUser");
  if (_auditUserSel) _auditUserSel.addEventListener("change", renderAuditLog);
  let _auditDebounce = null;
  ["auditSearch"].forEach(id => {
    const el = doc(id);
    if (el) el.addEventListener("input", () => {
      clearTimeout(_auditDebounce);
      _auditDebounce = setTimeout(renderAuditLog, 300);
    });
  });

  // Maintenance modal
  const _btnSaveMx = doc("btnSaveMaintenance");
  if (_btnSaveMx) _btnSaveMx.addEventListener("click", saveMaintenance);
  const _btnDelMx = doc("btnDeleteMaintenance");
  if (_btnDelMx) _btnDelMx.addEventListener("click", deleteMaintenance);

  // Season form modal
  if (doc("btnSaveSeason")) doc("btnSaveSeason").addEventListener("click", saveSeason);
  if (doc("btnAddSeason")) doc("btnAddSeason").addEventListener("click", () => {
    doc("seasonId").value    = "";
    doc("seasonName").value  = "";
    doc("seasonType").value  = "summer";
    doc("seasonStart").value = "";
    doc("seasonEnd").value   = "";
    doc("seasonFormTitle").textContent = "Thêm mùa bay";
    doc("seasonFormModal").classList.remove("hidden");
  });
  if (doc("btnLoadDefaultSeasons")) doc("btnLoadDefaultSeasons").addEventListener("click", loadDefaultSeasons);

  // Context menu
  bindContextMenu();
  bindAcContextMenu();
  bindCloseButtons();
  bindTabs();

  // Swap modal confirm
  const _btnConfirmSwap = doc("btnConfirmSwap");
  if (_btnConfirmSwap) _btnConfirmSwap.addEventListener("click", confirmSwap);

  // Paste modal confirm
  const _btnConfirmPaste = doc("btnConfirmPaste");
  if (_btnConfirmPaste) _btnConfirmPaste.addEventListener("click", confirmPaste);
  const _btnQuickPaste = doc("btnQuickPaste");
  if (_btnQuickPaste) _btnQuickPaste.addEventListener("click", quickPasteFromModal);

  // Clear schedule modal
  const _btnClearSchedule = doc("btnClearSchedule");
  if (_btnClearSchedule) _btnClearSchedule.addEventListener("click", openClearModal);
  const _btnClearPreview = doc("btnClearPreview");
  if (_btnClearPreview) _btnClearPreview.addEventListener("click", runClearPreview);
  const _btnConfirmClear = doc("btnConfirmClear");
  if (_btnConfirmClear) _btnConfirmClear.addEventListener("click", confirmClearSchedule);

  // Import pattern modal (import chuyến bay từ Excel theo khoảng ngày + Day)
  const _btnImportPattern = doc("btnImportPattern");
  if (_btnImportPattern) _btnImportPattern.addEventListener("click", openImportPatternModal);
  const _btnDownloadImportPatternTemplate = doc("btnDownloadImportPatternTemplate");
  if (_btnDownloadImportPatternTemplate) _btnDownloadImportPatternTemplate.addEventListener("click", downloadImportPatternTemplate);
  const _btnConfirmImportPattern = doc("btnConfirmImportPattern");
  if (_btnConfirmImportPattern) _btnConfirmImportPattern.addEventListener("click", confirmImportPattern);

  document.querySelectorAll('input[name="clearDateMode"]').forEach(radio => {
    radio.addEventListener("change", () => {
      const mode = document.querySelector('input[name="clearDateMode"]:checked').value;
      doc("clearRangeSection").classList.toggle("hidden", mode !== "range");
      doc("clearCalendarSection").classList.toggle("hidden", mode !== "calendar");
      if (mode === "calendar" && !_clearCalPicker) {
        _clearCalPicker = createCalendarPicker(doc("clearCalendarPicker"), state.currentDate, () => {});
      }
    });
  });

  // Note modal
  const _btnSaveNote = doc("btnSaveNote");
  if (_btnSaveNote) _btnSaveNote.addEventListener("click", saveNote);
  const _btnDeleteNote = doc("btnDeleteNote");
  if (_btnDeleteNote) _btnDeleteNote.addEventListener("click", deleteNoteById);

  // Footer info popup toggle
  const _btnFooterInfo = doc("btnFooterInfo");
  const _footerPopup = doc("footerInfoPopup");
  if (_btnFooterInfo && _footerPopup) {
    _btnFooterInfo.addEventListener("click", (e) => {
      e.stopPropagation();
      _footerPopup.classList.toggle("hidden");
    });
    document.addEventListener("click", (e) => {
      if (!_footerPopup.classList.contains("hidden") && !_footerPopup.contains(e.target) && e.target !== _btnFooterInfo) {
        _footerPopup.classList.add("hidden");
      }
    });
  }

  // Table search filters
  _bindTableSearch("searchTAT", "tatTableBody");
  _bindTableSearch("searchBT", "btTableBody");
  _bindTableSearch("searchAirport", "airportTableBody");
  _bindTableSearch("searchReg", "regTableBody");
  _bindTableSearch("searchRoster", "rosterTableBody");

  // Roster Rule buttons
  if (doc("btnAddRoster")) {
    doc("btnAddRoster").addEventListener("click", () => {
      doc("rosterRuleId").value = "";
      doc("rosterFdpFrom").value = "";
      doc("rosterFdpTo").value = "";
      doc("rosterFdp12").value = "";
      doc("rosterFdp3").value = "";
      doc("rosterFdp4").value = "";
      doc("rosterFdp5").value = "";
      doc("rosterFdp6").value = "";
      doc("rosterFdp7").value = "";
      doc("rosterSignOn").value = 60;
      doc("rosterSignOff").value = 30;
      doc("rosterNoCrewSet").value = 1;
      doc("rosterFormTitle").textContent = "Thêm Roster Rule";
      doc("rosterFormModal").classList.remove("hidden");
    });
  }
  if (doc("btnSaveRoster")) doc("btnSaveRoster").addEventListener("click", saveRosterRule);
}

// ─── Note modal ──────────────────────────────────────────────────────────────

function openNoteModal(note, dateStr) {
  // note: existing CalendarNote object, or null for new
  // dateStr: "YYYY-MM-DD"
  const isEdit = !!note;
  doc("noteModalTitle").innerHTML = isEdit
    ? '<i class="fas fa-sticky-note"></i> Sửa ghi chú'
    : '<i class="fas fa-sticky-note"></i> Thêm ghi chú';
  doc("noteId").value        = isEdit ? note.id        : "";
  doc("noteDate").value      = isEdit ? note.note_date : (dateStr || "");
  doc("noteEndDate").value   = isEdit ? (note.note_end_date || "") : "";
  doc("noteContent").value   = isEdit ? note.content   : "";
  doc("noteStartTime").value = isEdit ? (note.start_time || "") : "";
  doc("noteEndTime").value   = isEdit ? (note.end_time   || "") : "";
  doc("noteColor").value     = isEdit ? (note.color || "#3b82f6") : "#3b82f6";

  const btnDel = doc("btnDeleteNote");
  if (btnDel) {
    btnDel.classList.toggle("hidden", !isEdit || !isAdminLike());
  }

  doc("noteModalOverlay").classList.remove("hidden");
  doc("noteContent").focus();
}

async function saveNote() {
  const content = (doc("noteContent").value || "").trim();
  if (!content) { alert("Vui lòng nhập nội dung ghi chú."); return; }

  const id            = doc("noteId").value;
  const note_date     = doc("noteDate").value;
  const note_end_date = doc("noteEndDate").value || null;
  const start_time    = doc("noteStartTime").value || null;
  const end_time      = doc("noteEndTime").value   || null;
  const color         = doc("noteColor").value || "#3b82f6";

  if (!note_date) { alert("Vui lòng chọn ngày bắt đầu."); return; }
  if (note_end_date && note_end_date < note_date) {
    alert("Ngày kết thúc phải sau ngày bắt đầu."); return;
  }

  try {
    if (id) {
      // Always send note_end_date so it can be cleared (set to "" means clear)
      const payload = { note_date, content, start_time, end_time, color };
      payload.note_end_date = note_end_date;  // can be null to clear
      await API.updateNote(Number(id), payload);
    } else {
      await API.createNote({ note_date, note_end_date, content, start_time, end_time, color });
    }
    doc("noteModalOverlay").classList.add("hidden");
    refreshView();
  } catch (e) {
    alert("Lỗi khi lưu ghi chú: " + (e.message || e));
  }
}

async function deleteNoteById() {
  if (!isEditorRole()) return;
  const id = doc("noteId").value;
  if (!id) return;
  const ok = await showConfirm("Bạn có chắc muốn xoá ghi chú này?");
  if (!ok) return;
  try {
    await API.deleteNote(Number(id));
    doc("noteModalOverlay").classList.add("hidden");
    refreshView();
  } catch (e) {
    alert("Lỗi khi xoá ghi chú: " + (e.message || e));
  }
}

// ─── Route Color Management ───────────────────────────────────────────────────
async function openRouteColorModal() {
  doc("routeColorModalOverlay").classList.remove("hidden");
  // Sync modal checkbox with current state
  const modalChk = doc("chkRouteColorEnabledModal");
  if (modalChk) modalChk.checked = state.routeColorEnabled;
  await renderRouteColorList();
}

async function renderRouteColorList() {
  const list = doc("routeColorList");
  let colors;
  try {
    colors = await API.getRouteColors();
  } catch {
    list.innerHTML = '<p style="color:var(--text-secondary);">Lỗi tải dữ liệu</p>';
    return;
  }

  if (colors.length === 0) {
    list.innerHTML = '<p style="color:var(--text-secondary); text-align:center; padding:24px 0;">Chưa có màu chặng nào. Thêm mới ở trên.</p>';
    return;
  }

  const isAdmin = isEditorRole();
  list.innerHTML = `
    <table class="data-table" style="width:100%;">
      <thead><tr>
        <th>Áp dụng</th>
        <th>Chặng</th>
        <th>Màu</th>
        ${isAdmin ? "<th>Thao tác</th>" : ""}
      </tr></thead>
      <tbody>
        ${colors.map(rc => `
          <tr>
            <td style="text-align:center;">
              <input type="checkbox" class="rc-enabled-chk" data-id="${rc.id}"
                ${rc.enabled !== false ? "checked" : ""}
                ${isAdmin ? "" : "disabled"}
                title="Bật/tắt màu chặng này"
                style="width:16px;height:16px;cursor:${isAdmin ? "pointer" : "default"};">
            </td>
            <td><strong>${rc.origin}</strong> → <strong>${rc.destination}</strong></td>
            <td>
              <span style="display:inline-block;width:32px;height:18px;border-radius:3px;background:${rc.color};vertical-align:middle;opacity:${rc.enabled !== false ? 1 : 0.4};"></span>
              <code style="margin-left:4px;font-size:12px;">${rc.color}</code>
            </td>
            ${isAdmin ? `
              <td>
                <button class="btn btn-danger btn-sm" onclick="deleteRouteColor(${rc.id})">
                  <i class="fas fa-trash"></i>
                </button>
              </td>
            ` : ""}
          </tr>
        `).join("")}
      </tbody>
    </table>
  `;

  // Attach checkbox change handlers
  list.querySelectorAll(".rc-enabled-chk").forEach(chk => {
    chk.addEventListener("change", async () => {
      const id = parseInt(chk.dataset.id, 10);
      try {
        await API.patchRouteColor(id, { enabled: chk.checked });
        await _reloadRouteColorState();
        if (state.routeColorEnabled) refreshView();
      } catch (err) {
        alert("Lỗi: " + err.message);
        chk.checked = !chk.checked; // revert
      }
    });
  });
}

async function _reloadRouteColorState() {
  const rcList = await API.getRouteColors();
  state.routeColors = {};
  for (const rc of rcList) {
    if (rc.enabled !== false) {
      state.routeColors[`${rc.origin}-${rc.destination}`] = rc.color;
    }
  }
}

async function addRouteColor() {
  if (!isEditorRole()) return;
  const origin = doc("rcOrigin").value.trim().toUpperCase();
  const dest = doc("rcDest").value.trim().toUpperCase();
  const color = doc("rcColor").value;
  if (!origin || !dest) {
    alert("Vui lòng nhập sân bay đi và đến");
    return;
  }
  try {
    await API.createRouteColor({ origin, destination: dest, color });
    doc("rcOrigin").value = "";
    doc("rcDest").value = "";

    // Ask about reverse route (if it doesn't already exist)
    const existingColors = await API.getRouteColors();
    const reverseExists = existingColors.some(rc => rc.origin === dest && rc.destination === origin);
    if (!reverseExists) {
      const addReverse = await showConfirm(
        `Thêm chặng ngược ${dest} → ${origin} với cùng màu không?`,
        "Thêm chặng ngược"
      );
      if (addReverse) {
        await API.createRouteColor({ origin: dest, destination: origin, color });
      }
    }

    // Reload state
    await _reloadRouteColorState();
    await renderRouteColorList();
    if (state.routeColorEnabled) refreshView();
  } catch (err) {
    alert("Lỗi: " + err.message);
  }
}

async function deleteRouteColor(id) {
  if (!isEditorRole()) return;
  if (!confirm("Xoá màu chặng này?")) return;
  try {
    await API.deleteRouteColor(id);
    // Reload state
    await _reloadRouteColorState();
    await renderRouteColorList();
    if (state.routeColorEnabled) refreshView();
  } catch (err) {
    alert("Lỗi: " + err.message);
  }
}

// ─── Expose helpers used from inline onclick attributes ───────────────────────
window.editTAT      = editTAT;
window.deleteTAT    = deleteTAT;
window.editBT       = editBT;
window.deleteBT     = deleteBT;
window.editReg      = editReg;
window.deleteReg    = deleteReg;
window.editAirport  = editAirport;
window.deleteAirport= deleteAirport;
window.editUser     = editUser;
window.deleteUser   = deleteUser;
window.editDatabase   = editDatabase;
window.deleteDatabase = deleteDatabase;
window.openDatabasePassword  = openDatabasePassword;
window.clearDatabasePassword = clearDatabasePassword;
window.editServiceCode   = editServiceCode;
window.deleteServiceCode = deleteServiceCode;
window.editSeason   = editSeason;
window.deleteSeason = deleteSeason;
window.openMaintenanceModal = openMaintenanceModal;
window.openSwapModal        = openSwapModal;
window.openPasteModal       = openPasteModal;
window.openNoteModal        = openNoteModal;
window.deleteRouteColor     = deleteRouteColor;
window.editRosterRule       = editRosterRule;
window.deleteRosterRule     = deleteRosterRule;

// ─── Roster Rule CRUD ────────────────────────────────────────────────────────
async function renderRosterTable() {
  const rules = await API.getRosterRules().catch(() => []);
  const tbody = doc("rosterTableBody");
  if (!tbody) return;
  tbody.innerHTML = "";
  for (const r of rules) {
    const fdpStr = (min) => min != null ? minToHHMM(min) : "—";
    tbody.insertAdjacentHTML("beforeend", `<tr>
      <td>${r.fdp_start_from}</td>
      <td>${r.fdp_start_to}</td>
      <td>${fdpStr(r.max_fdp_1_2)}</td>
      <td>${fdpStr(r.max_fdp_3)}</td>
      <td>${fdpStr(r.max_fdp_4)}</td>
      <td>${fdpStr(r.max_fdp_5)}</td>
      <td>${fdpStr(r.max_fdp_6)}</td>
      <td>${fdpStr(r.max_fdp_7)}</td>
      <td class="admin-only">
        <button class="btn btn-secondary btn-sm" onclick="editRosterRule(${r.id})">Sửa</button>
        <button class="btn btn-danger btn-sm" onclick="deleteRosterRule(${r.id})">Xoá</button>
      </td>
    </tr>`);
  }
  state._rosterRules = rules;
}

async function editRosterRule(id) {
  const rules = state._rosterRules || await API.getRosterRules().catch(() => []);
  const r = rules.find(x => x.id === id);
  if (!r) return;
  doc("rosterRuleId").value = r.id;
  doc("rosterFdpFrom").value = r.fdp_start_from;
  doc("rosterFdpTo").value = r.fdp_start_to;
  doc("rosterFdp12").value = r.max_fdp_1_2 != null ? minToHHMM(r.max_fdp_1_2) : "";
  doc("rosterFdp3").value  = r.max_fdp_3  != null ? minToHHMM(r.max_fdp_3)  : "";
  doc("rosterFdp4").value  = r.max_fdp_4  != null ? minToHHMM(r.max_fdp_4)  : "";
  doc("rosterFdp5").value  = r.max_fdp_5  != null ? minToHHMM(r.max_fdp_5)  : "";
  doc("rosterFdp6").value  = r.max_fdp_6  != null ? minToHHMM(r.max_fdp_6)  : "";
  doc("rosterFdp7").value  = r.max_fdp_7  != null ? minToHHMM(r.max_fdp_7)  : "";
  doc("rosterSignOn").value  = r.sign_on_minutes;
  doc("rosterSignOff").value = r.sign_off_minutes;
  doc("rosterNoCrewSet").value = r.no_crew_set;
  doc("rosterFormTitle").textContent = "Chỉnh sửa Roster Rule";
  doc("rosterFormModal").classList.remove("hidden");
}

async function deleteRosterRule(id) {
  if (!confirm("Xoá roster rule này?")) return;
  await API.deleteRosterRule(id).catch(e => { alert("Lỗi: " + e.message); return; });
  await renderRosterTable();
}

async function saveRosterRule() {
  const id = doc("rosterRuleId").value;
  const parseOpt = (v) => v.trim() ? timeToMin(v) : null;
  const payload = {
    fdp_start_from: doc("rosterFdpFrom").value.trim(),
    fdp_start_to:   doc("rosterFdpTo").value.trim(),
    max_fdp_1_2:    parseOpt(doc("rosterFdp12").value),
    max_fdp_3:      parseOpt(doc("rosterFdp3").value),
    max_fdp_4:      parseOpt(doc("rosterFdp4").value),
    max_fdp_5:      parseOpt(doc("rosterFdp5").value),
    max_fdp_6:      parseOpt(doc("rosterFdp6").value),
    max_fdp_7:      parseOpt(doc("rosterFdp7").value),
    sign_on_minutes:  parseInt(doc("rosterSignOn").value) || 60,
    sign_off_minutes: parseInt(doc("rosterSignOff").value) || 30,
    no_crew_set:      parseInt(doc("rosterNoCrewSet").value) || 1,
  };
  if (!payload.fdp_start_from || !payload.fdp_start_to) {
    alert("Vui lòng nhập khoảng thời gian FDP."); return;
  }
  try {
    if (id) await API.updateRosterRule(parseInt(id), payload);
    else    await API.createRosterRule(payload);
    doc("rosterFormModal").classList.add("hidden");
    await renderRosterTable();
  } catch (e) { alert("Lỗi: " + e.message); }
}

// ─── Roster column helpers ────────────────────────────────────────────────────

/** Build AC label map: {registration → "AC1", "AC2", ...} sorted by line_order */
function _buildAcMap() {
  const acs = (state.aircraft || []).filter(a => a.registration_id);
  acs.sort((a, b) => (a.line_order || 0) - (b.line_order || 0));
  const map = {};
  acs.forEach((a, i) => { map[a.registration] = `AC${i + 1}`; });
  return map;
}

/** "Theo Slot" matrix view — rows = flights (sorted by aircraft line_order →
 * departure time, same as the default Timetable sort), columns = every
 * station (airport) flown that day. Each row shows the departure time under
 * its origin column and the arrival time under its destination column.
 * Only makes sense for a single day (enforced by the caller/UI). */
function _renderSlotTable(container, rows, acMap) {
  const sorted = _sortTTRows([...rows], "default");

  // Station columns: every airport used today. Pin common hubs (SGN, HAN)
  // first if present, then the rest alphabetically — matches the usual
  // VN domestic/regional timetable layout.
  const stationSet = new Set();
  for (const r of sorted) {
    if (r.origin) stationSet.add(r.origin);
    if (r.destination) stationSet.add(r.destination);
  }
  const hubOrder = ["SGN", "HAN"];
  const hubs = hubOrder.filter(h => stationSet.has(h));
  const rest = [...stationSet].filter(s => !hubs.includes(s)).sort();
  const stations = [...hubs, ...rest];

  const fmtSlot = (hhmm) => (hhmm || "").replace(":", "");

  const hdr = `<tr>
    <th>Note</th><th>No.</th><th>AC</th><th>Flt No.</th><th>Sector</th>
    ${stations.map(s => `<th>${s}</th>`).join("")}
  </tr>`;

  const rowsHtml = sorted.map((r, idx) => {
    const acLabel = acMap[r.aircraft_reg] || r.aircraft_reg || "";
    const sector = `${r.origin || ""}${r.destination || ""}`;
    const cells = stations.map(st => {
      if (st === r.origin) return `<td>${fmtSlot(r.dep_display)}</td>`;
      if (st === r.destination) return `<td>${fmtSlot(r.arr_display)}</td>`;
      return `<td></td>`;
    }).join("");
    return `<tr>
      <td></td>
      <td>${idx + 1}</td>
      <td>${acLabel}</td>
      <td>${r.flight_number || ""}</td>
      <td>${sector}</td>
      ${cells}
    </tr>`;
  }).join("");

  container.insertAdjacentHTML("beforeend",
    `<table class="tt-table tt-slot-table"><thead>${hdr}</thead><tbody>${rowsHtml}</tbody></table>`);
}

/** Look up the applicable roster rule for a given FDP start time (HH:MM local) and sector count.
 *  Returns the roster rule object or null. */
function _getRosterRule(fdpStartHHMM, sectorCount) {
  const rules = state._rosterRules || [];
  const startMin = timeToMin(fdpStartHHMM);
  for (const r of rules) {
    const from = timeToMin(r.fdp_start_from);
    let   to   = timeToMin(r.fdp_start_to);
    // Handle overnight bands (e.g. 17:00 – 04:59)
    let matches;
    if (to < from) {
      matches = startMin >= from || startMin <= to;
    } else {
      matches = startMin >= from && startMin <= to;
    }
    if (matches) return r;
  }
  return null;
}

/** Get max FDP minutes for a given rule and sector count */
function _maxFdpForCount(rule, count) {
  if (!rule) return null;
  if (count <= 2) return rule.max_fdp_1_2;
  if (count === 3) return rule.max_fdp_3;
  if (count === 4) return rule.max_fdp_4;
  if (count === 5) return rule.max_fdp_5;
  if (count === 6) return rule.max_fdp_6;
  return rule.max_fdp_7;
}

// ─── Roster FDP helpers ───────────────────────────────────────────────────────

/** Sign-on offset (minutes before departure) per station */
function _getSignOnOffset(station) {
  if (station === "SGN") return 75;
  if (station === "HAN") return 60;
  const rules = state._rosterRules || [];
  return rules.length > 0 ? (rules[0].sign_on_minutes || 60) : 60;
}

/** Sign-off offset (minutes after arrival) per station */
function _getSignOffOffset(station) {
  if (station === "SGN") return 15;
  if (station === "HAN") return 30;
  const rules = state._rosterRules || [];
  return rules.length > 0 ? (rules[0].sign_off_minutes || 30) : 30;
}

/** Compute crew-set assignments for a set of sectors belonging to one aircraft.
 *  Processes sectors in PAIRS. After adding each pair the FDP is checked against
 *  the roster rule (using the crew-set sign-on time and cumulative sector count).
 *  If FDP exceeds the limit the crew set is closed at the PREVIOUS pair boundary,
 *  and a new crew set starts at the current pair.
 *  All sectors in a crew set share the same sign-on / sign-off / FDP values.
 *  @param {Array} sectors - row objects sorted by dep_display ascending
 *  @returns {Array} parallel array of { crewSet, signOnMin, signOffAbsMin, fdp, noCrewSet }
 */
function _computeCrewSetsForAircraft(sectors) {
  if (!sectors.length) return [];

  function depStation(r) { return r.origin || (r.route && r.route.split("-")[0]) || ""; }
  function arrStation(r) { return r.destination || (r.route && r.route.split("-")[1]) || ""; }

  function evalSet(firstSec, lastSec, sectorCount) {
    const rawSignOn = timeToMin(firstSec.dep_display || "06:00") - _getSignOnOffset(depStation(firstSec));
    const signOnMin = (rawSignOn + 1440) % 1440;
    const depMin = timeToMin(lastSec.dep_display || "06:00");
    let arrMin = timeToMin(lastSec.arr_display || "06:00");
    if (arrMin < depMin) arrMin += 1440;
    const signOffAbsMin = arrMin + _getSignOffOffset(arrStation(lastSec));
    let fdp = signOffAbsMin - signOnMin;
    if (fdp < 0) fdp += 1440;
    const rule = _getRosterRule(minToHHMM(signOnMin), sectorCount);
    return { signOnMin, signOffAbsMin, fdp, rule, maxFdp: _maxFdpForCount(rule, sectorCount) };
  }

  const n = sectors.length;
  const result = new Array(n);

  let crewSet = 1;
  let setStart = 0;
  let lastGoodInfo = null;
  let pairStart = 0;

  while (pairStart < n) {
    const pairEnd = Math.min(pairStart + 1, n - 1);
    const sectorCount = pairEnd - setStart + 1;
    const info = evalSet(sectors[setStart], sectors[pairEnd], sectorCount);
    const exceedsFDP = info.maxFdp !== null && info.fdp > info.maxFdp;

    if (exceedsFDP && pairStart > setStart) {
      for (let i = setStart; i < pairStart; i++) {
        result[i] = { crewSet,
          signOnMin: lastGoodInfo.signOnMin, signOffAbsMin: lastGoodInfo.signOffAbsMin,
          fdp: lastGoodInfo.fdp, noCrewSet: lastGoodInfo.rule ? lastGoodInfo.rule.no_crew_set : 1 };
      }
      crewSet++;
      setStart = pairStart;
      lastGoodInfo = null;
    } else {
      lastGoodInfo = info;
      pairStart += 2;
    }
  }

  if (lastGoodInfo) {
    for (let i = setStart; i < n; i++) {
      result[i] = { crewSet,
        signOnMin: lastGoodInfo.signOnMin, signOffAbsMin: lastGoodInfo.signOffAbsMin,
        fdp: lastGoodInfo.fdp, noCrewSet: lastGoodInfo.rule ? lastGoodInfo.rule.no_crew_set : 1 };
    }
  } else {
    const info = evalSet(sectors[setStart], sectors[n - 1], n - setStart);
    for (let i = setStart; i < n; i++) {
      result[i] = { crewSet,
        signOnMin: info.signOnMin, signOffAbsMin: info.signOffAbsMin,
        fdp: info.fdp, noCrewSet: info.rule ? info.rule.no_crew_set : 1 };
    }
  }

  // Post-pass: annotate each entry with firstOrigin / lastDest of its crew set
  // (needed to determine base vs out-base for Crew Rest calculation)
  const csMap = {};   // crewSet → { firstOrigin, lastDest }
  for (let i = 0; i < n; i++) {
    const entry = result[i];
    if (!entry) continue;
    const cs = entry.crewSet;
    if (!csMap[cs]) {
      csMap[cs] = { firstOrigin: depStation(sectors[i]), lastDest: arrStation(sectors[i]) };
    } else {
      csMap[cs].lastDest = arrStation(sectors[i]);
    }
  }
  for (let i = 0; i < n; i++) {
    if (result[i] && csMap[result[i].crewSet]) {
      result[i].firstOrigin = csMap[result[i].crewSet].firstOrigin;
      result[i].lastDest    = csMap[result[i].crewSet].lastDest;
    }
  }

  return result;
}

/** Compute roster info for all rows in a timetable (daily mode).
 *  Groups by aircraft_reg, sorts by dep time, computes crew sets.
 *  Crew Set numbers are GLOBAL — continuous across all ACs in line_order.
 *  FDP / Sign On / Sign Off are computed first in isolation, then crewSet offset applied.
 *  @returns {Array} parallel array to rows; each element is roster info or null */
function _computeRosterForRows(rows) {
  // Guard: if roster rules not loaded, skip calculation
  if (!state._rosterRules || state._rosterRules.length === 0) return new Array(rows.length).fill(null);
  const out = new Array(rows.length).fill(null);

  const groups = {};
  rows.forEach((r, idx) => {
    const reg = r.aircraft_reg || "";
    if (!reg) return;
    if (!groups[reg]) groups[reg] = [];
    groups[reg].push({ r, idx });
  });

  // --- Phase 1: v53 calculation per AC (FDP/Sign On/Sign Off untouched) ---
  const perAC = {};
  for (const reg of Object.keys(groups)) {
    const items = [...groups[reg]].sort((a, b) =>
      timeToMin(a.r.dep_display || "00:00") - timeToMin(b.r.dep_display || "00:00")
    );
    perAC[reg] = { items, crewResults: _computeCrewSetsForAircraft(items.map(it => it.r)) };
  }

  // --- Phase 2: apply global offset to crewSet only ---
  const orderedRegs = (state.aircraft || [])
    .filter(a => a.registration_id && perAC[a.registration])
    .sort((a, b) => (a.line_order || 0) - (b.line_order || 0))
    .map(a => a.registration);
  for (const reg of Object.keys(perAC)) {
    if (!orderedRegs.includes(reg)) orderedRegs.push(reg);
  }

  let offset = 0;
  for (const reg of orderedRegs) {
    const { items, crewResults } = perAC[reg];
    let maxLocal = 0;
    crewResults.forEach(cr => { if (cr && cr.crewSet > maxLocal) maxLocal = cr.crewSet; });
    items.forEach((it, i) => {
      if (crewResults[i]) out[it.idx] = { ...crewResults[i], crewSet: crewResults[i].crewSet + offset };
    });
    offset += maxLocal;
  }

  return out;
}

// ─── Manual Crew Set Override ─────────────────────────────────────────────────

/** Stable key for a timetable row (used as override map key) */
function _rowKey(r) {
  return `${r.aircraft_reg || ""}|${r.flight_date || ""}|${r.flight_number || ""}|${r.dep_display || ""}`;
}

/**
 * Apply manual crew-set overrides on top of auto-computed rosterData.
 * For each unique (aircraft_reg, crewSet) group after overrides, recalculate
 * signOnMin / signOffAbsMin / fdp / firstOrigin / lastDest from actual sectors.
 */
function applyCrewSetOverrides(displayRows, rosterData, overrides) {
  // Clone rosterData entries to avoid mutating originals
  const result = rosterData.map(r => r ? { ...r } : null);

  // 1. Apply crewSet overrides
  displayRows.forEach((r, i) => {
    const key = _rowKey(r);
    if (overrides[key] !== undefined) {
      if (result[i]) {
        result[i] = { ...result[i], crewSet: overrides[key], _manual: true };
      } else {
        result[i] = { crewSet: overrides[key], signOnMin: null, signOffAbsMin: null, fdp: null, _manual: true };
      }
    }
  });

  // 2. For each (aircraft_reg, crewSet) group, recompute timing from its actual sectors
  const groups = {};
  displayRows.forEach((r, i) => {
    if (!result[i]) return;
    const gKey = `${r.aircraft_reg || ""}|${result[i].crewSet}`;
    if (!groups[gKey]) groups[gKey] = [];
    groups[gKey].push(i);
  });

  for (const indices of Object.values(groups)) {
    // Sort within group by dep time
    const sorted = [...indices].sort((a, b) =>
      timeToMin(displayRows[a].dep_display || "00:00") - timeToMin(displayRows[b].dep_display || "00:00")
    );
    const firstRow = displayRows[sorted[0]];
    const lastRow  = displayRows[sorted[sorted.length - 1]];

    // Origin / destination helpers (same as _computeCrewSetsForAircraft)
    function dep(row) { return row.origin || (row.route && row.route.split("-")[0]) || ""; }
    function arr(row) { return row.destination || (row.route && row.route.split("-")[1]) || ""; }

    const firstOrigin = dep(firstRow);
    const lastDest    = arr(lastRow);

    // Sign on
    const soOffset  = _getSignOnOffset(firstOrigin);
    const depMin0   = timeToMin(firstRow.dep_display || "06:00");
    const signOnMin = (depMin0 - soOffset + 1440) % 1440;

    // Sign off (account for overnight last sector)
    const sfOffset     = _getSignOffOffset(lastDest);
    const lastDepMin   = timeToMin(lastRow.dep_display || "06:00");
    let   lastArrMin   = timeToMin(lastRow.arr_display || "06:00");
    if (lastArrMin <= lastDepMin) lastArrMin += 1440;
    const signOffAbsMin = lastArrMin + sfOffset;

    let fdp = signOffAbsMin - signOnMin;
    if (fdp < 0) fdp += 1440;

    for (const i of indices) {
      result[i] = { ...result[i], signOnMin, signOffAbsMin, fdp, firstOrigin, lastDest };
    }
  }

  return result;
}

// ─── Timetable Row Selection + Context Menu ───────────────────────────────────

/** State for manual selections inside the timetable */
const _ttSel = {
  rows:    new Set(),   // selected row indices (within current displayRows)
  lastIdx: -1,          // last clicked index for shift-range
};

function _ttClearSelection() {
  _ttSel.rows.clear();
  _ttSel.lastIdx = -1;
  document.querySelectorAll(".tt-table tr.tt-selected").forEach(r => r.classList.remove("tt-selected"));
}

/** Bind click-to-select and right-click context-menu on the timetable container */
function _bindTTRowSelection(container, displayRows) {
  const table = container.querySelector(".tt-table");
  if (!table) return;

  // Highlight helpers
  function applyHighlight() {
    table.querySelectorAll("tbody tr[data-row-idx]").forEach(tr => {
      const idx = parseInt(tr.dataset.rowIdx, 10);
      tr.classList.toggle("tt-selected", _ttSel.rows.has(idx));
    });
  }

  // Click on tbody rows
  table.querySelector("tbody").addEventListener("click", e => {
    const tr = e.target.closest("tr[data-row-idx]");
    if (!tr) return;
    const idx = parseInt(tr.dataset.rowIdx, 10);

    if (e.shiftKey && _ttSel.lastIdx >= 0) {
      // Range select
      const lo = Math.min(idx, _ttSel.lastIdx);
      const hi = Math.max(idx, _ttSel.lastIdx);
      for (let i = lo; i <= hi; i++) _ttSel.rows.add(i);
    } else if (e.ctrlKey || e.metaKey) {
      // Toggle
      if (_ttSel.rows.has(idx)) _ttSel.rows.delete(idx);
      else _ttSel.rows.add(idx);
    } else {
      // Single select (if already selected and alone, deselect)
      if (_ttSel.rows.has(idx) && _ttSel.rows.size === 1) {
        _ttSel.rows.clear();
        _ttSel.lastIdx = -1;
        applyHighlight();
        return;
      }
      _ttSel.rows.clear();
      _ttSel.rows.add(idx);
    }
    _ttSel.lastIdx = idx;
    applyHighlight();
  });

  // Right-click context menu
  table.querySelector("tbody").addEventListener("contextmenu", e => {
    const tr = e.target.closest("tr[data-row-idx]");
    if (!tr) return;
    e.preventDefault();

    // Auto-select clicked row if not already selected
    const idx = parseInt(tr.dataset.rowIdx, 10);
    if (!_ttSel.rows.has(idx)) {
      _ttSel.rows.clear();
      _ttSel.rows.add(idx);
      _ttSel.lastIdx = idx;
      applyHighlight();
    }

    _showTTContextMenu(e.clientX, e.clientY, displayRows);
  });
}

/** Show the floating context menu */
function _showTTContextMenu(x, y, displayRows) {
  _hideTTContextMenu();

  const menu = document.createElement("div");
  menu.id = "ttContextMenu";
  menu.className = "tt-ctx-menu";

  const selCount = _ttSel.rows.size;
  const hasOverrides = Object.keys(state._crewSetOverrides || {}).length > 0;

  // Determine current crew set of selection (if uniform)
  let currentCS = null;
  let uniform = true;
  for (const idx of _ttSel.rows) {
    const key = _rowKey(displayRows[idx]);
    const cs  = (state._crewSetOverrides || {})[key];
    if (currentCS === null) currentCS = cs;
    else if (currentCS !== cs) { uniform = false; break; }
  }

  menu.innerHTML = `
    <div class="tt-ctx-header">${selCount} dòng được chọn</div>
    <div class="tt-ctx-item" id="ttCtxSetCS">✎ Gán Crew Set...</div>
    ${selCount > 0 ? `<div class="tt-ctx-item tt-ctx-danger" id="ttCtxClearSel">✕ Xóa gán (dòng đã chọn)</div>` : ""}
    ${hasOverrides ? `<div class="tt-ctx-item tt-ctx-danger" id="ttCtxClearAll">✕ Xóa tất cả gán thủ công</div>` : ""}
  `;

  document.body.appendChild(menu);

  // Position — keep within viewport
  const mw = 220, mh = menu.offsetHeight || 120;
  menu.style.left = (x + mw > window.innerWidth  ? window.innerWidth  - mw - 8 : x) + "px";
  menu.style.top  = (y + mh > window.innerHeight ? window.innerHeight - mh - 8 : y) + "px";

  // Gán Crew Set
  menu.querySelector("#ttCtxSetCS").addEventListener("click", () => {
    _hideTTContextMenu();
    const val = prompt(`Nhập số Crew Set cho ${selCount} dòng đã chọn:`, currentCS != null ? currentCS : "");
    if (val === null || val.trim() === "") return;
    const csNum = parseInt(val.trim(), 10);
    if (isNaN(csNum) || csNum < 1) { alert("Số Crew Set không hợp lệ."); return; }

    if (!state._crewSetOverrides) state._crewSetOverrides = {};
    for (const idx of _ttSel.rows) {
      state._crewSetOverrides[_rowKey(displayRows[idx])] = csNum;
    }
    _ttClearSelection();
    renderTimetableTable(state.lastExportData);
  });

  // Xóa gán (dòng đã chọn)
  const clearSelEl = menu.querySelector("#ttCtxClearSel");
  if (clearSelEl) clearSelEl.addEventListener("click", () => {
    _hideTTContextMenu();
    if (!state._crewSetOverrides) return;
    for (const idx of _ttSel.rows) {
      delete state._crewSetOverrides[_rowKey(displayRows[idx])];
    }
    _ttClearSelection();
    renderTimetableTable(state.lastExportData);
  });

  // Xóa tất cả
  const clearAllEl = menu.querySelector("#ttCtxClearAll");
  if (clearAllEl) clearAllEl.addEventListener("click", () => {
    _hideTTContextMenu();
    state._crewSetOverrides = {};
    _ttClearSelection();
    renderTimetableTable(state.lastExportData);
  });

  // Close on outside click
  setTimeout(() => document.addEventListener("click", _hideTTContextMenu, { once: true }), 0);
}

function _hideTTContextMenu() {
  const m = document.getElementById("ttContextMenu");
  if (m) m.remove();
}

// ─── Boot ─────────────────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", init);
