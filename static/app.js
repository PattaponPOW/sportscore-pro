// SportScore Pro - Frontend Application

const state = {
  sports: [],
  schools: [],
  matches: [],
  standings: {},
  referees: [],
  selectedDate: null,
  activeTab: "live",
  // Auth states
  refAuth: null,       // { id, name, pin }
  selectedMatchId: null,
  schoolAuth: null,    // { id, name, short_name, code }
  adminPwd: null,
};

function esc(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(msg, type = "info") {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = `toast ${type}`;
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => el.classList.add("hidden"), 3200);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || "เกิดข้อผิดพลาดในการเชื่อมต่อ");
  }
  return data;
}

// ==================== NAVIGATION ====================
document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.tab;
    state.activeTab = tab;
    document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    document.getElementById(`tab-${tab}`).classList.add("active");

    if (tab === "live" || tab === "schedule") loadPublicOverview();
    if (tab === "referee") loadRefereesList();
    if (tab === "admin" && state.adminPwd) loadAdminData();
  });
});

// ==================== PUBLIC DATA & LIVE SCORE ====================
async function loadPublicOverview() {
  const sportId = document.getElementById("scheduleSportFilter")?.value || 1;
  const data = await api(`/api/public/overview?sport_id=${sportId}`);
  state.sports = data.sports;
  state.schools = data.schools;
  state.matches = data.matches;
  state.standings = data.standings;
  state.certConfig = data.cert_config || {};
  state.coordinators = data.coordinators || [];

  syncAdminCertFormFromConfig();
  populateSportFilters();
  populateCertOptions();
  applyCertTemplateStyle();
  renderLiveTab();
  renderScheduleTab();
  renderContactsTab();
  if (state.refAuth) {
    renderRefMatchList();
    if (state.selectedMatchId) syncActiveRefConsole();
  }
  if (state.adminPwd) renderAdminMatchesTable();
}

function populateSportFilters() {
  const liveSel = document.getElementById("liveSportFilter");
  const prevLive = liveSel.value || "ALL";
  liveSel.innerHTML = `<option value="ALL">ทุกชนิดกีฬา</option>` +
    state.sports.map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`).join("");
  liveSel.value = prevLive;

  const schedSel = document.getElementById("scheduleSportFilter");
  const prevSched = schedSel.value || (state.sports[0]?.id ?? 1);
  schedSel.innerHTML = state.sports
    .map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`)
    .join("");
  schedSel.value = prevSched;

  const athSel = document.getElementById("athSport");
  if (athSel) {
    athSel.innerHTML = state.sports
      .map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`)
      .join("");
  }

  const refSportSel = document.getElementById("refSportFilter");
  if (refSportSel) {
    const prevRef = refSportSel.value || "ALL";
    refSportSel.innerHTML =
      `<option value="ALL">ทุกชนิดกีฬา</option>` +
      state.sports.map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`).join("");
    if ([...refSportSel.options].some((o) => o.value === prevRef)) refSportSel.value = prevRef;
  }

  const schoolLoginSel = document.getElementById("schoolLoginSelect");
  if (schoolLoginSel) {
    const prevSchool = schoolLoginSel.value;
    schoolLoginSel.innerHTML =
      `<option value="">-- เลือกชื่อโรงเรียนของคุณ --</option>` +
      state.schools.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join("");
    if (prevSchool && [...schoolLoginSel.options].some((o) => o.value === prevSchool)) {
      schoolLoginSel.value = prevSchool;
    }
  }
}

function teamLabel(m, side) {
  if (side === "A") return m.school_a_name || m.placeholder_a || "รอผลสาย";
  return m.school_b_name || m.placeholder_b || "รอผลสาย";
}

function statusBadge(status) {
  if (status === "LIVE") return `<span class="badge badge-live">🔴 กำลังแข่ง LIVE</span>`;
  if (status === "FINISHED") return `<span class="badge badge-finished">✅ จบการแข่งขัน</span>`;
  return `<span class="badge badge-upcoming">🕒 รอแข่งขัน</span>`;
}

function renderLiveTab() {
  const sportFilter = document.getElementById("liveSportFilter").value;
  const statusFilter = document.getElementById("liveStatusFilter").value;

  const liveCount = state.matches.filter((m) => m.status === "LIVE").length;
  const upcomingCount = state.matches.filter((m) => m.status === "UPCOMING").length;
  const finishedCount = state.matches.filter((m) => m.status === "FINISHED").length;

  document.getElementById("liveStatsBar").innerHTML = `
    <div class="stat-card"><div><div class="stat-lbl">กำลังแข่งขัน (LIVE)</div><div class="stat-val" style="color:#dc2626">${liveCount}</div></div><span>🔴</span></div>
    <div class="stat-card"><div><div class="stat-lbl">รอแข่งขัน</div><div class="stat-val" style="color:#d97706">${upcomingCount}</div></div><span>🕒</span></div>
    <div class="stat-card"><div><div class="stat-lbl">จบการแข่งขันแล้ว</div><div class="stat-val" style="color:#16a34a">${finishedCount}</div></div><span>✅</span></div>
    <div class="stat-card"><div><div class="stat-lbl">โรงเรียนเข้าร่วม</div><div class="stat-val">${state.schools.length}</div></div><span>🏫</span></div>
  `;

  const filtered = state.matches.filter((m) => {
    if (sportFilter !== "ALL" && String(m.sport_id) !== sportFilter) return false;
    if (statusFilter !== "ALL" && m.status !== statusFilter) return false;
    return true;
  });

  const grid = document.getElementById("matchesGrid");
  if (!filtered.length) {
    grid.innerHTML = `<div class="card empty-state">ไม่พบคู่แข่งขันตามเงื่อนไขที่เลือก</div>`;
    return;
  }

  grid.innerHTML = filtered
    .map((m) => {
      const winA = m.status === "FINISHED" && m.winner_school_id && m.winner_school_id === m.school_a_id;
      const winB = m.status === "FINISHED" && m.winner_school_id && m.winner_school_id === m.school_b_id;
      return `
      <div class="match-card ${m.status === "LIVE" ? "is-live" : ""}">
        <div class="match-top">
          <span class="match-sport">${esc(m.sport_icon)} ${esc(m.sport_name)} • <span class="badge badge-info">${esc(m.stage)}</span></span>
          ${statusBadge(m.status)}
        </div>
        <div class="match-teams">
          <div class="match-team ${winA ? "winner" : ""}">
            <div class="name">${esc(teamLabel(m, "A"))}</div>
            ${winA ? `<span class="badge badge-finished">🏆 ชนะ</span>` : ""}
          </div>
          <div class="match-score-box">
            <span>${m.status === "UPCOMING" ? "-" : m.score_a}</span>
            <span class="sep">:</span>
            <span>${m.status === "UPCOMING" ? "-" : m.score_b}</span>
          </div>
          <div class="match-team ${winB ? "winner" : ""}">
            <div class="name">${esc(teamLabel(m, "B"))}</div>
            ${winB ? `<span class="badge badge-finished">🏆 ชนะ</span>` : ""}
          </div>
        </div>
        <div class="match-footer">
          <span>📍 ${esc(m.venue || "ยังไม่ระบุสนาม")} (${esc(m.match_date)} ${esc(m.match_time)}${m.approx_time ? ` • ${esc(m.approx_time)}` : ""})</span>
          <span>${esc(m.period_info || m.notes || m.score_unit)}</span>
        </div>
        ${
          m.last_updated_by_name && m.status !== "UPCOMING"
            ? `<div class="muted" style="font-size:0.75rem;margin-top:4px;">${
                m.active_referee_name && m.last_updated_by_name !== m.active_referee_name
                  ? `🤝 ช่วยบันทึกคะแนนโดย: <strong>${esc(m.last_updated_by_name)}</strong> (ผู้ตัดสินหลัก: ${esc(m.active_referee_name)})`
                  : `👤 บันทึกคะแนนโดย: ${esc(m.last_updated_by_name)}`
              }</div>`
            : ""
        }
        ${
          m.conflicts && m.conflicts.length
            ? `<div class="conflict-banner">⚠️ นักกีฬาติดแข่งกีฬาอื่นอยู่:<br>${m.conflicts.map(esc).join("<br>")}</div>`
            : ""
        }
      </div>`;
    })
    .join("");
  renderMedalTally();
}

function renderMedalTally() {
  const tbody = document.getElementById("medalTallyBody");
  if (!tbody) return;
  const counts = {};
  const ensure = (id, name) => {
    if (!id) return null;
    if (!counts[id]) counts[id] = { id, name: name || "ไม่ระบุ", gold: 0, silver: 0, bronze: 0 };
    return counts[id];
  };
  state.schools.forEach((s) => ensure(s.id, s.short_name || s.name));

  state.matches.forEach((m) => {
    if (m.status !== "FINISHED") return;
    const stage = (m.stage || "").trim();
    if (stage.includes("ชิงชนะเลิศ") && !stage.includes("อันดับ 3") && !stage.includes("ที่ 3")) {
      if (m.winner_school_id) {
        const winId = m.winner_school_id;
        const loseId = winId === m.school_a_id ? m.school_b_id : m.school_a_id;
        const winName = winId === m.school_a_id ? m.school_a_name : m.school_b_name;
        const loseName = loseId === m.school_a_id ? m.school_a_name : m.school_b_name;
        const w = ensure(winId, winName);
        if (w) w.gold += 1;
        const l = ensure(loseId, loseName);
        if (l) l.silver += 1;
      }
    } else if (stage.includes("อันดับ 3") || stage.includes("ที่ 3")) {
      if (m.winner_school_id) {
        const winId = m.winner_school_id;
        const winName = winId === m.school_a_id ? m.school_a_name : m.school_b_name;
        const w = ensure(winId, winName);
        if (w) w.bronze += 1;
      }
    }
  });

  const rows = Object.values(counts)
    .filter((r) => r.gold + r.silver + r.bronze > 0)
    .sort((a, b) => b.gold - a.gold || b.silver - a.silver || b.bronze - a.bronze);

  tbody.innerHTML = rows.length
    ? rows
        .map(
          (r, i) => `
      <tr>
        <td><strong>#${i + 1}</strong></td>
        <td><strong>${esc(r.name)}</strong></td>
        <td style="text-align:center;font-weight:700;color:#b45309;">${r.gold}</td>
        <td style="text-align:center;font-weight:700;color:#475569;">${r.silver}</td>
        <td style="text-align:center;font-weight:700;color:#9a3412;">${r.bronze}</td>
        <td style="text-align:center;font-weight:800;">${r.gold + r.silver + r.bronze}</td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="6" class="empty-state">ยังไม่มีผลการแข่งขันรอบชิงชนะเลิศ / ชิงอันดับ 3</td></tr>`;
}

document.getElementById("liveSportFilter").addEventListener("change", renderLiveTab);
document.getElementById("liveStatusFilter").addEventListener("change", renderLiveTab);
document.getElementById("refreshBtn").addEventListener("click", () => {
  loadPublicOverview();
  showToast("อัปเดตข้อมูลล่าสุดแล้ว", "success");
});

// ==================== SCHEDULE & BRACKET ====================
document.getElementById("scheduleSportFilter").addEventListener("change", loadPublicOverview);

function renderScheduleTab() {
  const sportId = Number(document.getElementById("scheduleSportFilter").value || 1);
  const sportMatches = state.matches.filter((m) => m.sport_id === sportId);

  // Date pills
  const dates = [...new Set(state.matches.map((m) => m.match_date))].sort();
  if (!state.selectedDate || !dates.includes(state.selectedDate)) {
    state.selectedDate = dates[0] || "";
  }

  document.getElementById("dateTabs").innerHTML = dates
    .map(
      (d) => `<button class="pill-btn ${d === state.selectedDate ? "active" : ""}" onclick="selectDate('${esc(d)}')">${esc(d)}</button>`
    )
    .join("");

  const dayMatches = state.matches.filter((m) => m.match_date === state.selectedDate);
  const tbody = document.getElementById("dailyScheduleBody");
  tbody.innerHTML = dayMatches.length
    ? dayMatches
        .map(
          (m) => `
      <tr>
        <td><strong>${esc(m.match_time)}</strong>${m.approx_time ? `<br><span class="muted" style="font-size:0.78rem;">🕒 ${esc(m.approx_time)}</span>` : ""}</td>
        <td>${esc(m.sport_icon)} ${esc(m.sport_name)}</td>
        <td><span class="badge badge-info">${esc(m.stage)}</span></td>
        <td><strong>${esc(teamLabel(m, "A"))}</strong> vs <strong>${esc(teamLabel(m, "B"))}</strong></td>
        <td>${esc(m.venue || "-")}</td>
        <td>${
          m.status === "UPCOMING"
            ? statusBadge("UPCOMING")
            : `<strong>${m.score_a} - ${m.score_b}</strong> ${statusBadge(m.status)}`
        }</td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="6" class="empty-state">ไม่มีตารางแข่งในวันนี้</td></tr>`;

  // Standings
  const standingsEl = document.getElementById("standingsContainer");
  const groups = Object.keys(state.standings || {});
  if (!groups.length) {
    standingsEl.innerHTML = `<div class="empty-state">ยังไม่มีข้อมูลตารางแบ่งกลุ่มสำหรับกีฬานี้</div>`;
  } else {
    standingsEl.innerHTML = groups
      .map((grp) => {
        const rows = state.standings[grp];
        return `
        <h4 style="margin: 10px 0 6px; color: var(--primary);">${esc(grp)}</h4>
        <div class="table-wrap" style="margin-bottom:14px;">
          <table class="data-table">
            <thead>
              <tr><th>#</th><th>โรงเรียน</th><th>แข่ง</th><th>ชนะ</th><th>เสมอ</th><th>แพ้</th><th>ได้-เสีย</th><th>แต้ม</th></tr>
            </thead>
            <tbody>
              ${rows
                .map(
                  (r, i) => `
                <tr>
                  <td>${i + 1}</td>
                  <td><strong>${esc(r.school_name)}</strong></td>
                  <td>${r.played}</td>
                  <td>${r.won}</td>
                  <td>${r.drawn}</td>
                  <td>${r.lost}</td>
                  <td>${r.gd >= 0 ? "+" + r.gd : r.gd}</td>
                  <td><strong>${r.points}</strong></td>
                </tr>`
                )
                .join("")}
            </tbody>
          </table>
        </div>`;
      })
      .join("");
  }

  // Crossover Bracket
  const bracketEl = document.getElementById("bracketContainer");
  const koMatches = sportMatches.filter((m) => !m.stage.startsWith("สาย "));
  if (!koMatches.length) {
    bracketEl.innerHTML = `<div class="empty-state">ยังไม่มีผังรอบไขว้สำหรับกีฬานี้</div>`;
  } else {
    const byStage = {};
    koMatches.forEach((m) => {
      if (!byStage[m.stage]) byStage[m.stage] = [];
      byStage[m.stage].push(m);
    });
    bracketEl.innerHTML = Object.entries(byStage)
      .map(
        ([stage, list]) => `
      <div>
        <div class="bracket-round-title">${esc(stage)}</div>
        ${list
          .map(
            (m) => `
          <div class="bracket-match">
            <div class="muted" style="font-size:0.78rem;margin-bottom:4px;">📅 ${esc(m.match_date)} ${esc(m.match_time)}${m.approx_time ? ` (${esc(m.approx_time)})` : ""}${m.venue ? ` • ${esc(m.venue)}` : ""}</div>
            <div class="bracket-row"><span>${esc(teamLabel(m, "A"))}</span><span>${m.status === "UPCOMING" ? "-" : m.score_a}</span></div>
            <div class="bracket-row"><span>${esc(teamLabel(m, "B"))}</span><span>${m.status === "UPCOMING" ? "-" : m.score_b}</span></div>
          </div>`
          )
          .join("")}
      </div>`
      )
      .join("");
  }
}

window.selectDate = (dateStr) => {
  state.selectedDate = dateStr;
  renderScheduleTab();
};

// ==================== REFEREE PORTAL ====================
async function loadRefereesList() {
  const data = await api("/api/referees");
  state.referees = data.referees;
  document.getElementById("refSelect").innerHTML = state.referees
    .map((r) => `<option value="${r.id}">${esc(r.name)} (${esc(r.specialty)})</option>`)
    .join("");
}

document.getElementById("refLoginBtn").addEventListener("click", async () => {
  const refId = document.getElementById("refSelect").value;
  const pin = document.getElementById("refPinInput").value.trim();
  try {
    const res = await api("/api/referee/login", {
      method: "POST",
      body: JSON.stringify({ referee_id: Number(refId), pin }),
    });
    state.refAuth = { ...res.referee, pin };
    document.getElementById("refLoginBox").classList.add("hidden");
    document.getElementById("refWorkspace").classList.remove("hidden");
    document.getElementById("refNameDisplay").textContent = `${res.referee.name} (${res.referee.specialty})`;
    await loadPublicOverview();
    renderRefMatchList();
    showToast("เข้าสู่ระบบกรรมการสำเร็จ", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
});

document.getElementById("refLogoutBtn").addEventListener("click", () => {
  state.refAuth = null;
  state.selectedMatchId = null;
  document.getElementById("refLoginBox").classList.remove("hidden");
  document.getElementById("refWorkspace").classList.add("hidden");
  document.getElementById("refPinInput").value = "";
});

function renderRefMatchList() {
  const listEl = document.getElementById("refMatchList");
  const sportFilter = document.getElementById("refSportFilter")?.value || "ALL";
  const statusFilter = document.getElementById("refStatusFilter")?.value || "ACTIVE";
  const filtered = state.matches.filter((m) => {
    if (sportFilter !== "ALL" && String(m.sport_id) !== sportFilter) return false;
    if (statusFilter === "ACTIVE" && m.status === "FINISHED") return false;
    if (statusFilter === "FINISHED" && m.status !== "FINISHED") return false;
    return true;
  });
  listEl.innerHTML = filtered.length
    ? filtered
        .map((m) => {
          const isMe = state.refAuth && m.active_referee_id && Number(m.active_referee_id) === Number(state.refAuth.id);
          const lockedByOther = m.status === "LIVE" && m.active_referee_id && !isMe;
          return `
    <div class="ref-match-item ${m.id === state.selectedMatchId ? "selected" : ""}" onclick="selectRefMatch(${m.id})">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
        <span style="font-size:0.8rem;font-weight:700;">${esc(m.sport_icon)} ${esc(m.sport_name)} • ${esc(m.stage)}</span>
        ${statusBadge(m.status)}
      </div>
      <div style="font-weight:700;">${esc(teamLabel(m, "A"))} (${m.score_a}) vs (${m.score_b}) ${esc(teamLabel(m, "B"))}</div>
      <div class="muted" style="font-size:0.78rem;">${esc(m.match_date)} ${esc(m.match_time)}${m.approx_time ? ` (${esc(m.approx_time)})` : ""}${m.venue ? ` • ${esc(m.venue)}` : ""}</div>
      ${
        m.status === "LIVE" && m.active_referee_id
          ? `<div style="margin-top:5px;">${
              isMe
                ? `<span class="badge" style="background:#dcfce7;color:#166534;">🟢 คุณกำลังตัดสินคู่นี้</span>`
                : `<span class="badge" style="background:#fee2e2;color:#991b1b;">🔒 กำลังตัดสินโดย: ${esc(m.active_referee_name || "กรรมการท่านอื่น")}</span>`
            }</div>`
          : m.referee_name
          ? `<div class="muted" style="font-size:0.74rem;margin-top:3px;">ผู้รับผิดชอบ: ${esc(m.referee_name)}</div>`
          : ""
      }
      ${m.conflicts && m.conflicts.length ? `<div style="margin-top:4px;"><span class="badge badge-upcoming">⚠️ นักกีฬาติดแข่ง ${m.conflicts.length} คน</span></div>` : ""}
    </div>`;
        })
        .join("")
    : `<div class="empty-state">ไม่พบคู่แข่งขันในหมวดที่เลือก</div>`;
}

document.getElementById("refSportFilter")?.addEventListener("change", renderRefMatchList);
document.getElementById("refStatusFilter")?.addEventListener("change", renderRefMatchList);

window.selectRefMatch = async (matchId) => {
  let m = state.matches.find((x) => x.id === matchId);
  if (!m) return;

  if (state.selectedMatchId !== matchId) {
    state.assistingMatchId = null;
  }

  if (
    m.status === "UPCOMING" &&
    m.referee_id &&
    state.refAuth &&
    Number(m.referee_id) !== Number(state.refAuth.id)
  ) {
    const assignedName = m.referee_name || "กรรมการท่านอื่น";
    const ok = confirm(
      `⚠️ แจ้งเตือน: คู่นี้ถูกมอบหมายให้ "${assignedName}"\n\nคุณต้องการเปิดดูหรือเข้าทำหน้าที่แทนหรือไม่?`
    );
    if (!ok) return;
  }

  state.selectedMatchId = matchId;
  document.getElementById("refNoMatchSelected").classList.add("hidden");
  document.getElementById("refActiveConsole").classList.remove("hidden");
  document.getElementById("consoleScoreA").textContent = m.score_a;
  document.getElementById("consoleScoreB").textContent = m.score_b;
  document.getElementById("consolePeriod").value = m.period_info || "";
  document.getElementById("consoleNotes").value = m.notes || "";
  syncActiveRefConsole(m);
  renderRefMatchList();
};

function syncActiveRefConsole(matchObj) {
  const m = matchObj || state.matches.find((x) => x.id === state.selectedMatchId);
  if (!m) return;
  document.getElementById("consoleSport").textContent = `${m.sport_icon} ${m.sport_name}`;
  document.getElementById("consoleStage").textContent = m.stage;
  document.getElementById("consoleVenue").textContent = `${m.venue ? `${m.venue} ` : ""}(${m.match_time}${m.approx_time ? ` • ${m.approx_time}` : ""})`;

  const activeRefEl = document.getElementById("consoleActiveRef");
  if (activeRefEl) {
    if (m.status === "LIVE" && m.active_referee_name) {
      const extra =
        m.last_updated_by_name && m.last_updated_by_name !== m.active_referee_name
          ? ` | 🤝 ช่วยกดล่าสุด: ${m.last_updated_by_name}`
          : "";
      activeRefEl.textContent = `👤 ผู้ตัดสิน: ${m.active_referee_name}${extra}`;
      activeRefEl.style.background = "#dcfce7";
      activeRefEl.style.color = "#166534";
      activeRefEl.classList.remove("hidden");
    } else if (m.referee_name) {
      activeRefEl.textContent = `👤 ผู้รับผิดชอบ: ${m.referee_name}`;
      activeRefEl.style.background = "#e0f2fe";
      activeRefEl.style.color = "#0369a1";
      activeRefEl.classList.remove("hidden");
    } else {
      activeRefEl.classList.add("hidden");
    }
  }

  document.getElementById("consoleTeamA").textContent = teamLabel(m, "A");
  document.getElementById("consoleTeamB").textContent = teamLabel(m, "B");

  const alertEl = document.getElementById("consoleConflictAlert");
  if (m.conflicts && m.conflicts.length) {
    alertEl.innerHTML = `⚠️ <strong>แจ้งเตือนนักกีฬาติดแข่งกีฬาอื่น:</strong><br>${m.conflicts.map(esc).join("<br>")}`;
    alertEl.classList.remove("hidden");
  } else {
    alertEl.classList.add("hidden");
  }

  const isLockedByOther =
    m.status === "LIVE" &&
    m.active_referee_id &&
    state.refAuth &&
    Number(m.active_referee_id) !== Number(state.refAuth.id);
  const isAssisting = isLockedByOther && state.assistingMatchId === m.id;
  const isUpcoming = m.status === "UPCOMING";

  const lockBanner = document.getElementById("consoleLockBanner");
  if (lockBanner) {
    if (isAssisting) {
      lockBanner.style.background = "#fffbeb";
      lockBanner.style.borderColor = "#fcd34d";
      lockBanner.style.color = "#92400e";
      lockBanner.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <span>🤝 <strong>โหมดช่วยเหลือผู้ตัดสิน</strong> (ผู้ตัดสินหลัก: <strong>${esc(m.active_referee_name || "กรรมการหลัก")}</strong>) • ระบบจะบันทึกชื่อ <strong>${esc(state.refAuth.name)}</strong> กำกับทุกครั้ง</span>
          <button type="button" class="btn btn-outline btn-sm" onclick="exitAssistMode()">🔒 ออกจากโหมดช่วย</button>
        </div>`;
      lockBanner.classList.remove("hidden");
    } else if (isLockedByOther) {
      document.getElementById("consoleScoreA").textContent = m.score_a;
      document.getElementById("consoleScoreB").textContent = m.score_b;
      lockBanner.style.background = "#fef2f2";
      lockBanner.style.borderColor = "#fca5a5";
      lockBanner.style.color = "#991b1b";
      lockBanner.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <span>🔒 คู่นี้กำลังถูกตัดสินโดย <strong>${esc(m.active_referee_name || "กรรมการท่านอื่น")}</strong></span>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" class="btn btn-primary btn-sm" onclick="enableAssistMode()">🤝 ช่วยเหลือผู้ตัดสิน</button>
            <button type="button" class="btn btn-warning btn-sm" onclick="takeoverCurrentMatch()">🔄 ขอรับช่วงต่อ</button>
          </div>
        </div>`;
      lockBanner.classList.remove("hidden");
    } else if (isUpcoming) {
      const assignedOther = m.referee_id && state.refAuth && Number(m.referee_id) !== Number(state.refAuth.id);
      lockBanner.style.background = "#eff6ff";
      lockBanner.style.borderColor = "#93c5fd";
      lockBanner.style.color = "#1e40af";
      lockBanner.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <span>${
            assignedOther
              ? `👤 คู่นี้ถูกมอบหมายให้ <strong>${esc(m.referee_name || "กรรมการท่านอื่น")}</strong> — กดปุ่มเพื่อเข้าทำหน้าที่แทน`
              : `⏳ คู่นี้ยังไม่เริ่มแข่งขัน — กด <strong>"เริ่มตัดสินคู่นี้"</strong> เพื่อเปิดปุ่มนับคะแนนและล็อคสิทธิ์ผู้ตัดสิน`
          }</span>
          <button type="button" class="btn btn-primary btn-sm" onclick="startJudgingMatch()">▶️ เริ่มตัดสินคู่นี้ (LIVE)</button>
        </div>`;
      lockBanner.classList.remove("hidden");
    } else {
      lockBanner.classList.add("hidden");
    }
  }

  const blockControls = (isLockedByOther && !isAssisting) || isUpcoming;
  const blockEdit = isLockedByOther && !isAssisting;
  document.querySelectorAll("#refActiveConsole .score-btns button").forEach((btn) => {
    btn.disabled = blockControls;
    btn.style.opacity = blockControls ? "0.45" : "1";
    btn.style.cursor = blockControls ? "not-allowed" : "pointer";
  });
  const periodEl = document.getElementById("consolePeriod");
  const notesEl = document.getElementById("consoleNotes");
  if (periodEl) periodEl.disabled = blockEdit;
  if (notesEl) notesEl.disabled = blockEdit;
  document.querySelectorAll("#refActiveConsole .console-actions button").forEach((btn) => {
    const onclickAttr = btn.getAttribute("onclick") || "";
    if (onclickAttr.includes("closeRefConsole")) return;
    if (onclickAttr.includes("saveMatchScore('FINISHED')") || onclickAttr.includes("resetMatchToUpcoming")) {
      btn.disabled = blockControls;
      btn.style.opacity = blockControls ? "0.45" : "1";
    } else if (onclickAttr.includes("saveMatchScore('LIVE')")) {
      btn.disabled = blockEdit;
      btn.style.opacity = blockEdit ? "0.45" : "1";
    }
  });
}

window.enableAssistMode = () => {
  if (!state.selectedMatchId || !state.refAuth) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  const activeName = m?.active_referee_name || "กรรมการหลัก";
  if (
    !confirm(
      `🤝 ยืนยันเข้าสู่โหมด "ช่วยเหลือผู้ตัดสิน"?\n\nผู้ตัดสินหลักยังคงเป็น: ${activeName}\nระบบจะบันทึกชื่อของคุณ (${state.refAuth.name}) กำกับไว้เป็นหลักฐานทุกครั้งที่อัปเดตคะแนน`
    )
  ) {
    return;
  }
  state.assistingMatchId = state.selectedMatchId;
  syncActiveRefConsole();
  showToast("เปิดโหมดช่วยเหลือผู้ตัดสินแล้ว", "info");
};

window.exitAssistMode = () => {
  state.assistingMatchId = null;
  syncActiveRefConsole();
  showToast("ออกจากโหมดช่วยเหลือผู้ตัดสินแล้ว", "info");
};

window.startJudgingMatch = async () => {
  await saveMatchScore("LIVE");
  syncActiveRefConsole();
};

window.takeoverCurrentMatch = async () => {
  if (!state.selectedMatchId || !state.refAuth) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  const activeName = m?.active_referee_name || "กรรมการท่านอื่น";
  if (!confirm(`⚠️ ยืนยันขอรับช่วงต่อการตัดสินจาก "${activeName}" ?`)) return;
  try {
    await api("/api/referee/takeover", {
      method: "POST",
      body: JSON.stringify({
        referee_id: state.refAuth.id,
        pin: state.refAuth.pin,
        match_id: state.selectedMatchId,
      }),
    });
    await loadPublicOverview();
    syncActiveRefConsole();
    showToast(`รับช่วงต่อการตัดสินจาก ${activeName} เรียบร้อย`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
};

window.adjustScore = (side, delta) => {
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  if (!m) return;
  if (m.status === "UPCOMING") {
    return showToast("กรุณากดปุ่ม 'เริ่มตัดสินคู่นี้ (LIVE)' ก่อนเพิ่มคะแนน", "error");
  }
  if (
    m.status === "LIVE" &&
    m.active_referee_id &&
    state.refAuth &&
    Number(m.active_referee_id) !== Number(state.refAuth.id) &&
    state.assistingMatchId !== m.id
  ) {
    return showToast(`คู่นี้กำลังถูกตัดสินโดย ${m.active_referee_name || "กรรมการท่านอื่น"} กรุณากด 'ช่วยเหลือผู้ตัดสิน' ก่อน`, "error");
  }
  const el = document.getElementById(side === "A" ? "consoleScoreA" : "consoleScoreB");
  const next = Math.max(0, Number(el.textContent) + delta);
  el.textContent = next;
};

function askTiebreakerDecision(m, scoreA, scoreB) {
  return new Promise((resolve) => {
    const modal = document.getElementById("tiebreakerModal");
    if (!modal) return resolve({ cancelled: false, winnerId: null, noteAppend: "" });
    const nameA = teamLabel(m, "A");
    const nameB = teamLabel(m, "B");
    document.getElementById("tiebreakerDesc").textContent = `${nameA} (${scoreA}) - (${scoreB}) ${nameB}`;
    const btnA = document.getElementById("tieBtnA");
    const btnB = document.getElementById("tieBtnB");
    const btnDraw = document.getElementById("tieBtnDraw");
    const btnCancel = document.getElementById("tieBtnCancel");
    btnA.textContent = `🏆 ${nameA} ชนะจุดโทษ / ชี้ขาด`;
    btnB.textContent = `🏆 ${nameB} ชนะจุดโทษ / ชี้ขาด`;
    btnA.disabled = !m.school_a_id;
    btnB.disabled = !m.school_b_id;

    const cleanup = (res) => {
      modal.classList.add("hidden");
      resolve(res);
    };
    btnA.onclick = () => cleanup({ cancelled: false, winnerId: m.school_a_id, noteAppend: `[ชนะชี้ขาด: ${nameA}]` });
    btnB.onclick = () => cleanup({ cancelled: false, winnerId: m.school_b_id, noteAppend: `[ชนะชี้ขาด: ${nameB}]` });
    btnDraw.onclick = () => cleanup({ cancelled: false, winnerId: null, noteAppend: "" });
    btnCancel.onclick = () => cleanup({ cancelled: true });
    modal.classList.remove("hidden");
  });
}

window.saveMatchScore = async (status) => {
  if (!state.refAuth || !state.selectedMatchId) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  const score_a = Number(document.getElementById("consoleScoreA").textContent);
  const score_b = Number(document.getElementById("consoleScoreB").textContent);
  const period_info = document.getElementById("consolePeriod").value;
  let notes = document.getElementById("consoleNotes").value;
  let winner_school_id = null;
  const isAssisting =
    m &&
    m.status === "LIVE" &&
    m.active_referee_id &&
    Number(m.active_referee_id) !== Number(state.refAuth.id) &&
    state.assistingMatchId === m.id;

  if (isAssisting && status === "FINISHED") {
    if (
      !confirm(
        `⚠️ คุณกำลังยืนยัน "จบการแข่งขัน" ในฐานะผู้ช่วยผู้ตัดสิน\n(ผู้ตัดสินหลัก: ${m.active_referee_name || "กรรมการหลัก"})\n\nยืนยันจบการแข่งขันหรือไม่?`
      )
    ) {
      return;
    }
  }
  if (isAssisting) {
    const assistTag = `[ผู้ช่วยบันทึก: ${state.refAuth.name}]`;
    if (!notes.includes(assistTag)) {
      notes = notes ? `${notes} ${assistTag}` : assistTag;
      document.getElementById("consoleNotes").value = notes;
    }
  }

  if (status === "FINISHED" && score_a === score_b && m && (m.school_a_id || m.school_b_id)) {
    const decision = await askTiebreakerDecision(m, score_a, score_b);
    if (decision.cancelled) return;
    winner_school_id = decision.winnerId;
    if (decision.noteAppend && !notes.includes(decision.noteAppend)) {
      notes = notes ? `${notes} ${decision.noteAppend}` : decision.noteAppend;
      document.getElementById("consoleNotes").value = notes;
    }
  }

  try {
    await api("/api/referee/score", {
      method: "POST",
      body: JSON.stringify({
        referee_id: state.refAuth.id,
        pin: state.refAuth.pin,
        match_id: state.selectedMatchId,
        score_a,
        score_b,
        status,
        period_info,
        notes,
        winner_school_id,
        assist: isAssisting,
      }),
    });
    if (status === "FINISHED") state.assistingMatchId = null;
    await loadPublicOverview();
    if (state.selectedMatchId) syncActiveRefConsole();
    showToast(
      status === "FINISHED"
        ? "ยืนยันจบการแข่งขันเรียบร้อย!"
        : isAssisting
        ? `อัปเดตคะแนนแทนในฐานะผู้ช่วย (${state.refAuth.name}) แล้ว!`
        : "อัปเดตคะแนนสดแล้ว!",
      "success"
    );
  } catch (err) {
    showToast(err.message, "error");
  }
};

window.resetMatchToUpcoming = async () => {
  if (!state.refAuth || !state.selectedMatchId) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  const matchDesc = m ? `${teamLabel(m, 'A')} พบ ${teamLabel(m, 'B')}` : "คู่นี้";
  if (!confirm(`⚠️ ยืนยันยกเลิกการตัดสิน ${matchDesc} ?\n\nระบบจะล้างคะแนนเป็น 0-0 และเปลี่ยนสถานะกลับเป็น 'รอแข่งขัน' (UPCOMING)`)) {
    return;
  }
  try {
    await api("/api/referee/score", {
      method: "POST",
      body: JSON.stringify({
        referee_id: state.refAuth.id,
        pin: state.refAuth.pin,
        match_id: state.selectedMatchId,
        score_a: 0,
        score_b: 0,
        status: "UPCOMING",
        period_info: "",
        notes: "",
      }),
    });
    document.getElementById("consoleScoreA").textContent = "0";
    document.getElementById("consoleScoreB").textContent = "0";
    document.getElementById("consolePeriod").value = "";
    document.getElementById("consoleNotes").value = "";
    await loadPublicOverview();
    closeRefConsole();
    showToast("ยกเลิกการตัดสินและรีเซ็ตคู่นี้กลับเป็นรอแข่งเรียบร้อย", "info");
  } catch (err) {
    showToast(err.message, "error");
  }
};

window.closeRefConsole = () => {
  state.selectedMatchId = null;
  document.getElementById("refActiveConsole").classList.add("hidden");
  document.getElementById("refNoMatchSelected").classList.remove("hidden");
  renderRefMatchList();
};

// ==================== SCHOOL PORTAL (ISOLATED) ====================
window.fillSchoolCode = (schoolId, code) => {
  document.getElementById("schoolLoginSelect").value = String(schoolId);
  document.getElementById("schoolPwdInput").value = code;
};

document.getElementById("schoolLoginBtn").addEventListener("click", async () => {
  const schoolId = document.getElementById("schoolLoginSelect").value;
  const code = document.getElementById("schoolPwdInput").value.trim().toUpperCase();
  if (!schoolId) return showToast("กรุณาเลือกชื่อโรงเรียน", "error");
  if (!code) return showToast("กรุณากรอกรหัสผ่าน", "error");
  try {
    const res = await api("/api/school/login", {
      method: "POST",
      body: JSON.stringify({ school_id: Number(schoolId), code }),
    });
    state.schoolAuth = { ...res.school, code };
    document.getElementById("schoolLoginBox").classList.add("hidden");
    document.getElementById("schoolWorkspace").classList.remove("hidden");
    document.getElementById("schoolNameDisplay").textContent = res.school.name;
    await loadPublicOverview();
    await loadSchoolAthletes();
    showToast(`เข้าสู่ระบบ ${res.school.short_name} สำเร็จ`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
});

document.getElementById("schoolLogoutBtn").addEventListener("click", () => {
  state.schoolAuth = null;
  state.ownAthletes = [];
  document.getElementById("schoolLoginBox").classList.remove("hidden");
  document.getElementById("schoolWorkspace").classList.add("hidden");
  document.getElementById("schoolPwdInput").value = "";
  document.getElementById("certRecipient").value = "กรุณาเลือกนักกีฬาด้านบน";
  document.getElementById("certSportDisplay").value = "";
  document.getElementById("certAward").value = "เข้าร่วมการแข่งขัน";
  populateCertOptions();
});

async function loadSchoolAthletes() {
  if (!state.schoolAuth) return;
  const data = await api(`/api/school/athletes?code=${encodeURIComponent(state.schoolAuth.code)}`);
  state.ownAthletes = data.athletes || [];
  populateCertOptions();
  document.getElementById("ownAthleteCount").textContent = data.athletes.length;
  const tbody = document.getElementById("ownAthletesBody");
  tbody.innerHTML = data.athletes.length
    ? data.athletes
        .map(
          (a) => `
      <tr>
        <td>${esc(a.sport_icon)} ${esc(a.sport_name)}</td>
        <td><strong>${esc(a.full_name)}</strong>
          ${a.multi_sport_count > 1 ? `<span class="badge badge-info">ลง ${a.multi_sport_count} กีฬา</span>` : ""}
          ${a.live_now && a.live_now.length ? `<br><span class="badge badge-live">🔴 กำลังแข่ง: ${esc(a.live_now.join(", "))}</span>` : ""}
          <br><span class="muted" style="font-size:0.78rem;">${esc(a.position)}</span></td>
        <td>${esc(a.grade)}</td>
        <td>${esc(a.jersey_no || "-")}</td>
        <td><button class="btn btn-danger btn-sm" onclick="deleteOwnAthlete(${a.id})">ลบ</button></td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="5" class="empty-state">ยังไม่มีรายชื่อนักกีฬาของโรงเรียน</td></tr>`;
}

document.getElementById("addAthleteForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.schoolAuth) return;
  try {
    await api("/api/school/athletes", {
      method: "POST",
      body: JSON.stringify({
        code: state.schoolAuth.code,
        sport_id: document.getElementById("athSport").value,
        full_name: document.getElementById("athName").value,
        grade: document.getElementById("athGrade").value,
        jersey_no: document.getElementById("athJersey").value,
        position: document.getElementById("athPosition").value,
      }),
    });
    e.target.reset();
    await loadSchoolAthletes();
    showToast("เพิ่มรายชื่อนักกีฬาเรียบร้อย", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
});

function parseBulkAthletes(rawText) {
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];
  for (const line of lines) {
    const cols = (line.includes("\t") ? line.split("\t") : line.split(",")).map((c) => c.trim().replace(/^"|"$/g, ""));
    if (!cols[0] || cols[0].startsWith("ชื่อ")) continue;
    items.push({
      full_name: cols[0],
      grade: cols[1] || "ช่วงชั้นที่ 2",
      jersey_no: cols[2] || "",
      position: cols[3] || "",
    });
  }
  return items;
}

document.getElementById("downloadCsvTplBtn")?.addEventListener("click", () => {
  const csv = "\uFEFFชื่อ-นามสกุล,ช่วงชั้น,เบอร์เสื้อ,ตำแหน่ง\nด.ช.สมชาย ใจสู้,ช่วงชั้นที่ 2,10,กองหน้า\nด.ช.สมศักดิ์ รักเรียน,ช่วงชั้นที่ 2,7,กองกลาง\n";
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "athlete_template.csv";
  a.click();
  URL.revokeObjectURL(url);
});

document.getElementById("csvAthleteFile")?.addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    document.getElementById("bulkAthleteText").value = ev.target.result || "";
    showToast("โหลดข้อมูลจากไฟล์แล้ว กรุณากด 'นำเข้าข้อมูลทั้งหมด'", "info");
  };
  reader.readAsText(file, "UTF-8");
  e.target.value = "";
});

document.getElementById("bulkImportBtn")?.addEventListener("click", async () => {
  if (!state.schoolAuth) return;
  const sportId = document.getElementById("athSport").value;
  const items = parseBulkAthletes(document.getElementById("bulkAthleteText").value);
  if (!items.length) return showToast("กรุณาวางรายชื่อนักกีฬาหรือเลือกไฟล์ CSV ก่อน", "error");
  try {
    const res = await api("/api/school/athletes/bulk", {
      method: "POST",
      body: JSON.stringify({ code: state.schoolAuth.code, sport_id: sportId, athletes: items }),
    });
    document.getElementById("bulkAthleteText").value = "";
    await loadSchoolAthletes();
    showToast(`นำเข้านักกีฬาสำเร็จ ${res.inserted} คน!`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
});

window.deleteOwnAthlete = async (id) => {
  if (!state.schoolAuth) return;
  if (!confirm("⚠️ ยืนยันการลบรายชื่อนักกีฬาคนนี้ใช่หรือไม่?\n(หากลบแล้วจะไม่สามารถกู้คืนได้)")) return;
  try {
    await api(`/api/school/athletes/${id}?code=${encodeURIComponent(state.schoolAuth.code)}`, {
      method: "DELETE",
    });
    await loadSchoolAthletes();
    showToast("ลบรายชื่อเรียบร้อย", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
};

// ==================== ADMIN DASHBOARD ====================
document.getElementById("adminLoginBtn").addEventListener("click", async () => {
  const pwd = document.getElementById("adminPwdInput").value;
  try {
    await api("/api/admin/login", {
      method: "POST",
      body: JSON.stringify({ password: pwd }),
    });
    state.adminPwd = pwd;
    document.getElementById("adminLoginBox").classList.add("hidden");
    document.getElementById("adminWorkspace").classList.remove("hidden");
    renderContactsTab();
    await loadAdminData();
    showToast("เข้าสู่ระบบผู้ดูแลระบบสำเร็จ", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
});

document.getElementById("adminLogoutBtn").addEventListener("click", () => {
  state.adminPwd = null;
  document.getElementById("adminLoginBox").classList.remove("hidden");
  document.getElementById("adminWorkspace").classList.add("hidden");
  document.getElementById("adminPwdInput").value = "";
  renderContactsTab();
});

document.querySelectorAll("#adminSubTabs .pill-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const sub = btn.dataset.subtab;
    document.querySelectorAll("#adminSubTabs .pill-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    document.querySelectorAll(".admin-subpanel").forEach((p) => p.classList.remove("active"));
    document.getElementById(`admin-sub-${sub}`).classList.add("active");
  });
});

function adminHeaders() {
  return { "X-Admin-Password": state.adminPwd || "" };
}

async function loadAdminData() {
  const data = await api("/api/admin/data", { headers: adminHeaders() });
  await loadPublicOverview();

  // Populate Admin Match Creation dropdowns
  document.getElementById("admMatchSport").innerHTML = data.sports
    .map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`)
    .join("");
  const schoolOpts = `<option value="">-- รอผลสาย / ไม่ระบุ --</option>` +
    data.schools.map((s) => `<option value="${s.id}">${esc(s.short_name)}</option>`).join("");
  state.adminSchools = data.schools;
  renderMatchTeamSelects();
  document.getElementById("admMatchRef").innerHTML =
    `<option value="">-- ไม่ระบุ --</option>` +
    data.referees.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join("");

  // Render Schools table
  state.adminSchools = data.schools;
  document.getElementById("admSchoolsBody").innerHTML = data.schools
    .map(
      (s) => `
    <tr>
      <td><strong>${esc(s.name)}</strong> (${esc(s.short_name)})</td>
      <td><span class="code-pill">${esc(s.access_code)}</span></td>
      <td>${esc(s.coordinator)} ${esc(s.phone)}</td>
      <td style="display:flex;gap:6px;">
        <button class="btn btn-outline btn-sm" onclick="editSchool(${s.id})">✏️ แก้ไข</button>
        <button class="btn btn-danger btn-sm" onclick="adminDelete('schools', ${s.id})">ลบ</button>
      </td>
    </tr>`
    )
    .join("");

  // Render Sports table
  document.getElementById("admSportsBody").innerHTML = data.sports
    .map(
      (s) => `
    <tr>
      <td>${esc(s.icon)} <strong>${esc(s.name)}</strong></td>
      <td>${esc(s.category)}</td>
      <td>${esc(s.score_unit)}</td>
      <td><button class="btn btn-danger btn-sm" onclick="adminDelete('sports', ${s.id})">ลบ</button></td>
    </tr>`
    )
    .join("");

  // Render Referees table
  state.adminReferees = data.referees;
  document.getElementById("admRefsBody").innerHTML = data.referees
    .map(
      (r) => `
    <tr>
      <td><strong>${esc(r.name)}</strong></td>
      <td>${esc(r.specialty)}</td>
      <td><span class="code-pill">${esc(r.pin)}</span></td>
      <td style="display:flex;gap:6px;">
        <button class="btn btn-outline btn-sm" onclick="editReferee(${r.id})">✏️ แก้ไข</button>
        <button class="btn btn-danger btn-sm" onclick="adminDelete('referees', ${r.id})">ลบ</button>
      </td>
    </tr>`
    )
    .join("");

  // Populate Admin Athletes Filters & Render Table
  state.adminAthletes = data.athletes || [];
  const scFilter = document.getElementById("admAthSchoolFilter");
  if (scFilter) {
    const prev = scFilter.value || "ALL";
    scFilter.innerHTML = `<option value="ALL">ทุกโรงเรียน</option>` +
      data.schools.map((s) => `<option value="${s.id}">${esc(s.short_name)}</option>`).join("");
    if ([...scFilter.options].some((o) => o.value === prev)) scFilter.value = prev;
  }
  const spFilter = document.getElementById("admAthSportFilter");
  if (spFilter) {
    const prev = spFilter.value || "ALL";
    spFilter.innerHTML = `<option value="ALL">ทุกชนิดกีฬา</option>` +
      data.sports.map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`).join("");
    if ([...spFilter.options].some((o) => o.value === prev)) spFilter.value = prev;
  }
  renderAdminAthletesTable();

  renderAdminMatchesTable();
}

function getFilteredAdminAthletes() {
  const q = (document.getElementById("admAthSearch")?.value || "").trim().toLowerCase();
  const scId = document.getElementById("admAthSchoolFilter")?.value || "ALL";
  const spId = document.getElementById("admAthSportFilter")?.value || "ALL";
  return (state.adminAthletes || []).filter((a) => {
    if (scId !== "ALL" && String(a.school_id) !== scId) return false;
    if (spId !== "ALL" && String(a.sport_id) !== spId) return false;
    if (q && !(a.full_name || "").toLowerCase().includes(q) && !(a.school_name || "").toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderAdminAthletesTable() {
  const list = getFilteredAdminAthletes();
  document.getElementById("admAthleteTotal").textContent = list.length;
  document.getElementById("admAthletesBody").innerHTML = list.length
    ? list
        .map(
          (a) => `
    <tr>
      <td><strong>${esc(a.school_name)}</strong></td>
      <td>${esc(a.sport_name)} (${esc(a.sport_category)})</td>
      <td>${esc(a.full_name)}</td>
      <td>${esc(a.grade)}</td>
      <td>${esc(a.jersey_no || "-")}</td>
      <td>${esc(a.position || "-")}</td>
      <td><button class="btn btn-danger btn-sm" onclick="adminDelete('athletes', ${a.id})">ลบ</button></td>
    </tr>`
        )
        .join("")
    : `<tr><td colspan="7" class="empty-state">ไม่พบรายชื่อนักกีฬาตามเงื่อนไขที่เลือก</td></tr>`;
}

["admAthSearch", "admAthSchoolFilter", "admAthSportFilter"].forEach((id) => {
  document.getElementById(id)?.addEventListener("input", renderAdminAthletesTable);
  document.getElementById(id)?.addEventListener("change", renderAdminAthletesTable);
});

document.getElementById("admExportAthletesBtn")?.addEventListener("click", () => {
  const list = getFilteredAdminAthletes();
  if (!list.length) return showToast("ไม่มีรายชื่อนักกีฬาให้ส่งออก", "error");
  const lines = ["\uFEFFโรงเรียน,กีฬา/ช่วงชั้น,ชื่อ-นามสกุล,ช่วงชั้น,เบอร์เสื้อ,ตำแหน่ง"];
  list.forEach((a) => {
    const row = [a.school_name, `${a.sport_name} (${a.sport_category})`, a.full_name, a.grade, a.jersey_no || "", a.position || ""]
      .map((v) => `"${String(v).replace(/"/g, '""')}"`)
      .join(",");
    lines.push(row);
  });
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "athletes_export.csv";
  a.click();
  URL.revokeObjectURL(url);
});

function renderAdminMatchesTable() {
  const el = document.getElementById("admMatchesBody");
  if (!el) return;
  el.innerHTML = state.matches
    .map(
      (m) => `
    <tr>
      <td>${esc(m.match_date)}<br><span class="muted">${esc(m.match_time)}${m.approx_time ? ` • ${esc(m.approx_time)}` : ""}</span></td>
      <td>${esc(m.sport_icon)} ${esc(m.sport_name)}<br><span class="badge badge-info">${esc(m.stage)}</span></td>
      <td><strong>${esc(teamLabel(m, "A"))}</strong> (${m.score_a}-${m.score_b}) <strong>${esc(teamLabel(m, "B"))}</strong><br>${statusBadge(m.status)}</td>
      <td>
        ${esc(m.referee_name || "-")}
        ${
          m.status === "LIVE" && m.active_referee_id
            ? `<div style="margin-top:4px;"><span class="badge" style="background:#fee2e2;color:#991b1b;">🔒 ${esc(m.active_referee_name || "ล็อค")}</span></div>`
            : ""
        }
        ${
          m.last_updated_by_name && m.last_updated_by_name !== m.active_referee_name
            ? `<div class="muted" style="font-size:0.74rem;margin-top:2px;">🤝 ช่วยกดล่าสุด: ${esc(m.last_updated_by_name)}</div>`
            : ""
        }
      </td>
      <td style="display:flex;gap:6px;flex-wrap:wrap;">
        ${
          m.status === "LIVE" && m.active_referee_id
            ? `<button class="btn btn-warning btn-sm" onclick="adminUnlockMatch(${m.id})" title="ปลดล็อคสิทธิ์ผู้ตัดสิน">🔓 ปลดล็อค</button>`
            : ""
        }
        <button class="btn btn-outline btn-sm" onclick="editMatch(${m.id})">✏️ แก้ไข</button>
        <button class="btn btn-danger btn-sm" onclick="adminDelete('matches', ${m.id})">ลบ</button>
      </td>
    </tr>`
    )
    .join("");
}

window.adminUnlockMatch = async (matchId) => {
  if (!confirm("ยืนยันปลดล็อคสิทธิ์ผู้ตัดสินสำหรับคู่นี้? (คะแนนและสถานะ LIVE จะยังคงอยู่)")) return;
  try {
    await api("/api/admin/matches/unlock", {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({ match_id: matchId }),
    });
    await loadAdminData();
    showToast("ปลดล็อคสิทธิ์ผู้ตัดสินเรียบร้อย", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
};

document.getElementById("exportMatchesCsvBtn")?.addEventListener("click", () => {
  if (!state.matches.length) return showToast("ยังไม่มีคู่แข่งขันให้ส่งออก", "error");
  const header = ["กีฬา", "ประเภท", "สาย/รอบ", "วันที่", "ลำดับคู่", "เวลาโดยประมาณ", "สนาม", "ทีม A", "คะแนน A", "คะแนน B", "ทีม B", "สถานะ", "ผู้ชนะ", "ผู้ตัดสิน", "หมายเหตุ"];
  const escCsv = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = state.matches.map((m) => {
    const winName = m.winner_school_id
      ? m.winner_school_id === m.school_a_id
        ? teamLabel(m, "A")
        : teamLabel(m, "B")
      : m.status === "FINISHED" && m.score_a === m.score_b
      ? "เสมอ"
      : "-";
    return [
      m.sport_name,
      m.sport_category,
      m.stage,
      m.match_date,
      m.match_time,
      m.approx_time || "-",
      m.venue || "-",
      teamLabel(m, "A"),
      m.score_a,
      m.score_b,
      teamLabel(m, "B"),
      m.status,
      winName,
      m.active_referee_name || m.referee_name || "-",
      m.notes || "",
    ]
      .map(escCsv)
      .join(",");
  });
  const csv = "\uFEFF" + [header.map(escCsv).join(","), ...rows].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "matches_results_export.csv";
  a.click();
  showToast("ส่งออกสรุปผลแข่งขันเรียบร้อย", "success");
});

document.getElementById("exportSchoolsCsvBtn")?.addEventListener("click", () => {
  const schools = state.adminSchools || [];
  if (!schools.length) return showToast("ยังไม่มีรายชื่อโรงเรียนให้ส่งออก", "error");
  const header = ["ชื่อโรงเรียน", "ชื่อย่อ", "รหัสลับ (Access Code)", "ผู้ประสานงาน", "เบอร์โทร"];
  const escCsv = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = schools.map((s) =>
    [s.name, s.short_name, s.access_code, s.coordinator || "", s.phone || ""].map(escCsv).join(",")
  );
  const csv = "\uFEFF" + [header.map(escCsv).join(","), ...rows].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "schools_access_codes.csv";
  a.click();
  showToast("ส่งออกรายชื่อโรงเรียนพร้อมรหัสลับเรียบร้อย", "success");
});

document.getElementById("adminAddSchoolForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const res = await api("/api/admin/schools", {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({
        name: document.getElementById("admSchoolName").value,
        short_name: document.getElementById("admSchoolShort").value,
        access_code: document.getElementById("admSchoolCode").value,
        coordinator: document.getElementById("admSchoolCoord").value,
        phone: document.getElementById("admSchoolPhone").value,
      }),
    });
    e.target.reset();
    await loadAdminData();
    showToast(`เพิ่มโรงเรียนสำเร็จ รหัส: ${res.access_code}`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
});

function parseBulkSchools(rawText) {
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];
  for (const line of lines) {
    const cols = (line.includes("\t") ? line.split("\t") : line.split(",")).map((c) => c.trim().replace(/^"|"$/g, ""));
    if (!cols[0] || cols[0].startsWith("ชื่อโรงเรียน")) continue;
    items.push({
      name: cols[0],
      short_name: cols[1] || cols[0],
      access_code: cols[2] || "",
      coordinator: cols[3] || "",
      phone: cols[4] || "",
    });
  }
  return items;
}

document.getElementById("downloadSchoolCsvBtn")?.addEventListener("click", () => {
  const csv = "\uFEFFชื่อโรงเรียนเต็ม,ชื่อย่อ,รหัสผ่าน(เว้นว่าง=สุ่ม),ผู้ประสานงาน,เบอร์โทร\nโรงเรียนสาธิตจุฬา,สาธิตจุฬา,,อ.สมศรี,081-999-1111\nโรงเรียนหอวัง,หอวัง,HW-808,อ.มานพ,081-888-2222\n";
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "school_template.csv";
  a.click();
  URL.revokeObjectURL(url);
});

document.getElementById("csvSchoolFile")?.addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    document.getElementById("bulkSchoolText").value = ev.target.result || "";
    showToast("โหลดรายชื่อโรงเรียนจากไฟล์แล้ว กด 'นำเข้าโรงเรียนทั้งหมด'", "info");
  };
  reader.readAsText(file, "UTF-8");
  e.target.value = "";
});

document.getElementById("bulkSchoolImportBtn")?.addEventListener("click", async () => {
  const items = parseBulkSchools(document.getElementById("bulkSchoolText").value);
  if (!items.length) return showToast("กรุณาวางรายชื่อโรงเรียนหรือเลือกไฟล์ CSV ก่อน", "error");
  try {
    const res = await api("/api/admin/schools/bulk", {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({ schools: items }),
    });
    document.getElementById("bulkSchoolText").value = "";
    await loadAdminData();
    showToast(`นำเข้าโรงเรียนสำเร็จ ${res.inserted} แห่ง` + (res.skipped ? ` (ข้ามซ้ำ ${res.skipped})` : ""), "success");
  } catch (err) {
    showToast(err.message, "error");
  }
});

document.getElementById("admAddStageBtn").addEventListener("click", () => {
  const input = document.getElementById("admCustomStageInput");
  const val = input.value.trim();
  if (!val) return showToast("กรุณาพิมพ์ชื่อสายหรือรอบที่ต้องการเพิ่ม", "error");
  const sel = document.getElementById("admMatchStage");
  if (![...sel.options].some((o) => o.value === val)) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = val;
    sel.insertBefore(opt, sel.firstChild);
  }
  sel.value = val;
  input.value = "";
  showToast(`เพิ่ม "${val}" ในตัวเลือกสายแล้ว`, "success");
});

document.getElementById("adminAddSportForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = document.getElementById("admSportName").value.trim();
  const cat = document.getElementById("admSportCat").value.trim();
  const gender = document.getElementById("admSportGender").value;
  const scoreUnit = document.getElementById("admSportUnit").value.trim() || "คะแนน";
  const icon = document.getElementById("admSportIcon").value.trim() || "🏅";
  const gendersToCreate = gender === "BOTH" ? ["ชาย", "หญิง"] : [gender];
  try {
    for (const g of gendersToCreate) {
      await api("/api/admin/sports", {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({
          name,
          category: `${cat} (${g})`,
          score_unit: scoreUnit,
          icon,
        }),
      });
    }
    e.target.reset();
    await loadAdminData();
    showToast(gender === "BOTH" ? "เพิ่มชนิดกีฬาทั้งประเภทชายและหญิงเรียบร้อย" : "เพิ่มชนิดกีฬาเรียบร้อย", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
});

document.getElementById("adminAddRefForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/admin/referees", {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({
        name: document.getElementById("admRefName").value,
        pin: document.getElementById("admRefPin").value,
        specialty: document.getElementById("admRefSpec").value,
      }),
    });
    e.target.reset();
    await loadAdminData();
    showToast("เพิ่มกรรมการเรียบร้อย", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
});

function parseBulkReferees(rawText) {
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];
  for (const line of lines) {
    const cols = (line.includes("\t") ? line.split("\t") : line.split(",")).map((c) => c.trim().replace(/^"|"$/g, ""));
    if (!cols[0] || cols[0].startsWith("ชื่อ")) continue;
    items.push({
      name: cols[0],
      pin: cols[1] || "1234",
      specialty: cols[2] || "ทั่วไป",
    });
  }
  return items;
}

document.getElementById("downloadRefCsvBtn")?.addEventListener("click", () => {
  const csv = "\uFEFFชื่อ-นามสกุล,รหัสผ่าน/PIN,ความเชี่ยวชาญ\nกรรมการ สมชาย ใจดี,1111,ฟุตบอล\nกรรมการ มานี รักกีฬา,2222,วอลเลย์บอล\n";
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "referee_template.csv";
  a.click();
  URL.revokeObjectURL(url);
});

document.getElementById("csvRefFile")?.addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    document.getElementById("bulkRefText").value = ev.target.result || "";
    showToast("โหลดรายชื่อกรรมการจากไฟล์แล้ว กด 'นำเข้ากรรมการทั้งหมด'", "info");
  };
  reader.readAsText(file, "UTF-8");
  e.target.value = "";
});

document.getElementById("bulkRefImportBtn")?.addEventListener("click", async () => {
  const items = parseBulkReferees(document.getElementById("bulkRefText").value);
  if (!items.length) return showToast("กรุณาวางรายชื่อกรรมการหรือเลือกไฟล์ CSV ก่อน", "error");
  try {
    const res = await api("/api/admin/referees/bulk", {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({ referees: items }),
    });
    document.getElementById("bulkRefText").value = "";
    await loadAdminData();
    showToast(`นำเข้ากรรมการสำเร็จ ${res.inserted} คน!`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
});

function renderMatchTeamSelects() {
  const selA = document.getElementById("admMatchTeamA");
  const selB = document.getElementById("admMatchTeamB");
  if (!selA || !selB) return;
  const schools = state.adminSchools || state.schools || [];
  const qA = (document.getElementById("admMatchSearchA")?.value || "").trim().toLowerCase();
  const qB = (document.getElementById("admMatchSearchB")?.value || "").trim().toLowerCase();
  let valA = selA.value;
  let valB = selB.value;
  if (valA && valA === valB) valB = "";

  const buildOpts = (query, excludeId, currentVal) => {
    const filtered = schools.filter((s) => {
      if (excludeId && String(s.id) === String(excludeId)) return false;
      if (!query) return true;
      return (
        (s.name || "").toLowerCase().includes(query) ||
        (s.short_name || "").toLowerCase().includes(query) ||
        String(s.id) === String(currentVal)
      );
    });
    return (
      `<option value="">-- รอผลสาย / ไม่ระบุ --</option>` +
      filtered
        .map((s) => `<option value="${s.id}">${esc(s.short_name || s.name)}${s.name && s.short_name && s.name !== s.short_name ? ` (${esc(s.name)})` : ""}</option>`)
        .join("")
    );
  };

  selA.innerHTML = buildOpts(qA, valB, valA);
  selA.value = valA;
  selB.innerHTML = buildOpts(qB, valA, valB);
  selB.value = valB;
}

document.getElementById("admMatchSearchA")?.addEventListener("input", renderMatchTeamSelects);
document.getElementById("admMatchSearchB")?.addEventListener("input", renderMatchTeamSelects);
document.getElementById("admMatchTeamA")?.addEventListener("change", renderMatchTeamSelects);
document.getElementById("admMatchTeamB")?.addEventListener("change", renderMatchTeamSelects);

window.editMatch = (id) => {
  const m = state.matches.find((x) => x.id === id);
  if (!m) return;
  state.editingMatchId = id;
  document.getElementById("admMatchSport").value = m.sport_id;
  document.getElementById("admMatchDate").value = m.match_date;
  document.getElementById("admMatchTime").value = m.match_time;
  if (document.getElementById("admMatchApproxTime")) document.getElementById("admMatchApproxTime").value = m.approx_time || "";
  document.getElementById("admMatchVenue").value = m.venue || "";
  const stageSel = document.getElementById("admMatchStage");
  if (![...stageSel.options].some((o) => o.value === m.stage)) {
    const opt = document.createElement("option");
    opt.value = m.stage;
    opt.textContent = m.stage;
    stageSel.insertBefore(opt, stageSel.firstChild);
  }
  stageSel.value = m.stage;
  if (document.getElementById("admMatchSearchA")) document.getElementById("admMatchSearchA").value = "";
  if (document.getElementById("admMatchSearchB")) document.getElementById("admMatchSearchB").value = "";
  renderMatchTeamSelects();
  document.getElementById("admMatchTeamA").value = m.school_a_id || "";
  document.getElementById("admMatchTeamB").value = m.school_b_id || "";
  renderMatchTeamSelects();
  document.getElementById("admMatchRef").value = m.referee_id || "";

  document.getElementById("admMatchFormTitle").textContent = `✏️ แก้ไขคู่แข่งขัน (${teamLabel(m, "A")} vs ${teamLabel(m, "B")})`;
  document.getElementById("admMatchSubmitBtn").textContent = "💾 บันทึกการแก้ไข";
  document.getElementById("admMatchCancelEditBtn").classList.remove("hidden");
  document.getElementById("admMatchFormTitle")?.scrollIntoView({ behavior: "smooth", block: "start" });
  showToast(`กำลังแก้ไข: ${teamLabel(m, "A")} vs ${teamLabel(m, "B")} (เลื่อนขึ้นฟอร์มให้แล้ว)`, "info");
};

function resetAdminMatchForm() {
  state.editingMatchId = null;
  document.getElementById("admMatchFormTitle").textContent = "➕ สร้างคู่การแข่งขันใหม่";
  document.getElementById("admMatchSubmitBtn").textContent = "เพิ่มคู่แข่งขัน";
  document.getElementById("admMatchCancelEditBtn").classList.add("hidden");
  document.getElementById("adminAddMatchForm").reset();
  renderMatchTeamSelects();
}

document.getElementById("admMatchCancelEditBtn")?.addEventListener("click", resetAdminMatchForm);

function incrementMatchOrderInput() {
  const input = document.getElementById("admMatchTime");
  if (!input) return;
  const val = input.value.trim();
  const m = val.match(/^(.*?)(\d+)(\D*)$/);
  if (m) {
    input.value = `${m[1]}${parseInt(m[2], 10) + 1}${m[3]}`;
  } else if (!val) {
    input.value = "คู่ที่ 1";
  }
}

document.getElementById("admNextMatchOrderBtn")?.addEventListener("click", incrementMatchOrderInput);

function applyQuickTimePart({ hour, min, clear }) {
  const input = document.getElementById("admMatchApproxTime");
  if (!input) return;
  if (clear) {
    input.value = "";
    document.querySelectorAll("#admQuickTimeChips .chip-btn, #admQuickMinChips .chip-btn").forEach((b) => b.classList.remove("active"));
    return;
  }
  const m = input.value.trim().match(/(\d{1,2}):(\d{2})/);
  const curH = hour || (m ? m[1].padStart(2, "0") : "09");
  const curM = min || (m ? m[2] : "00");
  input.value = `${curH}:${curM} น.`;
  document.querySelectorAll("#admQuickTimeChips .chip-btn").forEach((b) => b.classList.toggle("active", b.dataset.hour === curH));
  document.querySelectorAll("#admQuickMinChips .chip-btn").forEach((b) => b.classList.toggle("active", b.dataset.min === curM));
}

document.getElementById("admQuickTimeChips")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".chip-btn");
  if (btn?.dataset.hour) applyQuickTimePart({ hour: btn.dataset.hour });
});

document.getElementById("admQuickMinChips")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".chip-btn");
  if (!btn) return;
  if (btn.dataset.clear) applyQuickTimePart({ clear: true });
  else if (btn.dataset.min) applyQuickTimePart({ min: btn.dataset.min });
});

document.getElementById("admQuickVenueChips")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".chip-btn");
  if (!btn) return;
  const venueVal = btn.dataset.venue ?? "";
  const input = document.getElementById("admMatchVenue");
  if (input) input.value = venueVal;
  document.querySelectorAll("#admQuickVenueChips .chip-btn").forEach((b) => b.classList.remove("active"));
  if (venueVal) btn.classList.add("active");
});

document.getElementById("adminAddMatchForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const payload = {
    sport_id: document.getElementById("admMatchSport").value,
    match_date: document.getElementById("admMatchDate").value,
    match_time: document.getElementById("admMatchTime").value,
    approx_time: (document.getElementById("admMatchApproxTime")?.value || "").trim(),
    venue: document.getElementById("admMatchVenue").value,
    stage: document.getElementById("admMatchStage").value,
    school_a_id: document.getElementById("admMatchTeamA").value,
    school_b_id: document.getElementById("admMatchTeamB").value,
    referee_id: document.getElementById("admMatchRef").value,
  };
  if (payload.school_a_id && payload.school_a_id === payload.school_b_id) {
    return showToast("ไม่สามารถเลือกโรงเรียนเดียวกันทั้งฝั่ง A และฝั่ง B ได้", "error");
  }
  try {
    if (state.editingMatchId) {
      await api(`/api/admin/matches/${state.editingMatchId}`, {
        method: "PUT",
        headers: adminHeaders(),
        body: JSON.stringify(payload),
      });
      resetAdminMatchForm();
      await loadAdminData();
      showToast("บันทึกการแก้ไขคู่แข่งขันเรียบร้อย", "success");
    } else {
      await api("/api/admin/matches", {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify(payload),
      });
      await loadAdminData();
      showToast("สร้างคู่การแข่งขันเรียบร้อย", "success");
      incrementMatchOrderInput();
    }
  } catch (err) {
    showToast(err.message, "error");
  }
});

window.editSchool = async (id) => {
  const sc = (state.adminSchools || []).find((s) => s.id === id);
  if (!sc) return;
  const newName = prompt("แก้ไขชื่อโรงเรียนเต็ม:", sc.name);
  if (newName === null) return;
  const trimmedName = newName.trim();
  if (!trimmedName) return showToast("ชื่อโรงเรียนห้ามว่าง", "error");
  const newShort = prompt("แก้ไขชื่อย่อ:", sc.short_name || trimmedName);
  if (newShort === null) return;
  const newCoord = prompt("แก้ไขชื่อผู้ประสานงาน:", sc.coordinator || "");
  if (newCoord === null) return;
  const newPhone = prompt("แก้ไขเบอร์โทร:", sc.phone || "");
  if (newPhone === null) return;
  const newCode = prompt("แก้ไขรหัสเข้าใช้งาน (เว้นว่างถ้าใช้รหัสเดิม):", sc.access_code || "");
  if (newCode === null) return;
  try {
    await api(`/api/admin/schools/${id}`, {
      method: "PUT",
      headers: adminHeaders(),
      body: JSON.stringify({
        name: trimmedName,
        short_name: newShort.trim() || trimmedName,
        coordinator: newCoord.trim(),
        phone: newPhone.trim(),
        access_code: newCode.trim().toUpperCase(),
      }),
    });
    await loadAdminData();
    showToast("แก้ไขข้อมูลโรงเรียนเรียบร้อย", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
};

window.editReferee = async (id) => {
  const ref = (state.adminReferees || []).find((r) => r.id === id);
  if (!ref) return;
  const newName = prompt("แก้ไขชื่อ-นามสกุล กรรมการ:", ref.name);
  if (newName === null) return;
  const trimmedName = newName.trim();
  if (!trimmedName) return showToast("ชื่อกรรมการห้ามว่าง", "error");
  const newSpec = prompt("แก้ไขความเชี่ยวชาญ (กีฬา):", ref.specialty || "ทั่วไป");
  if (newSpec === null) return;
  const newPin = prompt("แก้ไข PIN (เว้นว่างถ้าใช้ PIN เดิม):", ref.pin || "");
  if (newPin === null) return;
  try {
    await api(`/api/admin/referees/${id}`, {
      method: "PUT",
      headers: adminHeaders(),
      body: JSON.stringify({
        name: trimmedName,
        specialty: newSpec.trim() || "ทั่วไป",
        pin: newPin.trim(),
      }),
    });
    await loadAdminData();
    showToast("แก้ไขข้อมูลกรรมการเรียบร้อย", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
};

window.adminDelete = async (resource, id) => {
  const labelMap = { schools: "โรงเรียน", sports: "ชนิดกีฬา", referees: "กรรมการ", matches: "คู่แข่งขัน", athletes: "นักกีฬา" };
  const label = labelMap[resource] || "รายการ";
  if (!confirm(`⚠️ ยืนยันการลบข้อมูล${label}นี้ใช่หรือไม่?\n(หากลบแล้วจะไม่สามารถกู้คืนได้)`)) return;
  try {
    await api(`/api/admin/${resource}/${id}`, {
      method: "DELETE",
      headers: adminHeaders(),
    });
    await loadAdminData();
    showToast("ลบข้อมูลเรียบร้อย", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
};

// ==================== 6. CERTIFICATES (เกียรติบัตร) ====================
function getSchoolAwardForSport(schoolId, sportId) {
  const finished = state.matches.filter((m) => m.sport_id === sportId && m.status === "FINISHED");
  const finalMatch = finished.find((m) => m.stage.includes("ชิงชนะเลิศ"));
  if (finalMatch) {
    if (finalMatch.winner_school_id === schoolId) return "🥇 รางวัลชนะเลิศ (ที่ 1)";
    if (finalMatch.school_a_id === schoolId || finalMatch.school_b_id === schoolId) {
      return "🥈 รางวัลรองชนะเลิศอันดับ 1 (ที่ 2)";
    }
  }
  const thirdMatch = finished.find((m) => m.stage.includes("อันดับ 3"));
  if (thirdMatch && thirdMatch.winner_school_id === schoolId) {
    return "🥉 รางวัลรองชนะเลิศอันดับ 2 (ที่ 3)";
  }
  if (!thirdMatch) {
    const semiLost = finished.find(
      (m) =>
        m.stage.includes("รองชนะเลิศ") &&
        (m.school_a_id === schoolId || m.school_b_id === schoolId) &&
        m.winner_school_id &&
        m.winner_school_id !== schoolId
    );
    if (semiLost) return "🥉 รางวัลรองชนะเลิศอันดับ 2 (ที่ 3)";
  }
  return "🎖️ เข้าร่วมการแข่งขัน";
}

function populateCertOptions() {
  const gate = document.getElementById("certAuthGate");
  const controls = document.getElementById("certSchoolControls");
  const titleEl = document.querySelector("#certificatePreview .cert-title");
  if (!gate || !controls) return;

  if (!state.schoolAuth) {
    gate.classList.remove("hidden");
    controls.classList.add("hidden");
    if (titleEl) titleEl.textContent = "เกียรติบัตร (ตัวอย่าง)";
    updateCertPreview(true);
    return;
  }

  gate.classList.add("hidden");
  controls.classList.remove("hidden");
  if (titleEl) titleEl.textContent = "เกียรติบัตร";
  document.getElementById("certSchoolTitle").textContent = state.schoolAuth.short_name;
  document.getElementById("certSchoolName").value = state.schoolAuth.name;

  const athList = state.ownAthletes || [];
  const certSpFilter = document.getElementById("certFilterSport");
  if (certSpFilter) {
    const prevF = certSpFilter.value || "ALL";
    certSpFilter.innerHTML =
      `<option value="ALL">ทุกชนิดกีฬา</option>` +
      state.sports.map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`).join("");
    if ([...certSpFilter.options].some((o) => o.value === prevF)) certSpFilter.value = prevF;
  }
  const activeSportFilter = certSpFilter?.value || "ALL";
  const visibleAthletes = athList
    .map((a, idx) => ({ a, idx }))
    .filter(({ a }) => activeSportFilter === "ALL" || String(a.sport_id) === activeSportFilter);

  const tbody = document.getElementById("certAthleteList");
  tbody.innerHTML = visibleAthletes.length
    ? visibleAthletes
        .map(({ a, idx }) => {
          const award = getSchoolAwardForSport(state.schoolAuth.id, a.sport_id);
          return `
      <tr>
        <td><input type="checkbox" class="cert-ath-chk" data-idx="${idx}" onchange="updateCertSelectedCount()" /></td>
        <td><strong>${esc(a.full_name)}</strong></td>
        <td>${esc(a.sport_icon)} ${esc(a.sport_name)}</td>
        <td><span class="badge">${esc(award)}</span></td>
        <td><button type="button" class="btn btn-outline btn-sm" onclick="selectAthleteForCert(${idx})">ดู</button></td>
      </tr>`;
        })
        .join("")
    : `<tr><td colspan="5" class="empty-state">ยังไม่มีรายชื่อนักกีฬาในหมวดนี้</td></tr>`;

  if (document.getElementById("certSelectAllChk")) document.getElementById("certSelectAllChk").checked = false;
  updateCertSelectedCount();

  const currentRec = document.getElementById("certRecipient").value;
  if (athList.length > 0) {
    if (!athList.some((a) => a.full_name === currentRec)) {
      selectAthleteForCert(0);
      return;
    }
  } else {
    document.getElementById("certRecipient").value = "ยังไม่มีรายชื่อนักกีฬา";
    document.getElementById("certSportDisplay").value = "";
    document.getElementById("certAward").value = "🎖️ เข้าร่วมการแข่งขัน";
  }

  updateCertPreview(false);
}

window.updateCertSelectedCount = () => {
  const count = document.querySelectorAll(".cert-ath-chk:checked").length;
  const el = document.getElementById("certSelectedCount");
  if (el) el.textContent = count;
};

document.getElementById("certFilterSport")?.addEventListener("change", populateCertOptions);
document.getElementById("certSelectAllChk")?.addEventListener("change", (e) => {
  document.querySelectorAll(".cert-ath-chk").forEach((chk) => { chk.checked = e.target.checked; });
  updateCertSelectedCount();
});

window.printSingleCert = () => {
  document.body.classList.remove("batch-printing");
  window.print();
};

document.getElementById("certBatchPrintBtn")?.addEventListener("click", () => {
  if (!state.schoolAuth) return;
  const checked = [...document.querySelectorAll(".cert-ath-chk:checked")];
  if (!checked.length) return showToast("กรุณาติ๊กเลือกนักกีฬาอย่างน้อย 1 คน (หรือติ๊กเลือกทั้งหมดด้านบน)", "error");

  const container = document.getElementById("certBatchPrintContainer");
  const cfg = state.certConfig || {};
  const mode = cfg.mode || "DEFAULT";
  const modeClass = mode === "CUSTOM_BG" ? "custom-bg" : mode === "PRINT_ONLY" ? "print-only" : "";
  const bgStyle = mode === "CUSTOM_BG" && cfg.bg_data ? `background-image:url(${cfg.bg_data});` : "";
  const offset = Number(cfg.offset_y || 0);
  const hideHeader = !!cfg.hide_header;
  const ev = cfg.event_name || "การแข่งขันกีฬานักเรียน ประจำปีการศึกษา 2569";
  const dt = cfg.cert_date || "27 พฤศจิกายน 2569";
  const sg = cfg.signer_name || "ประธานคณะกรรมการจัดการแข่งขัน";

  container.innerHTML = checked
    .map((chk) => {
      const a = state.ownAthletes[Number(chk.dataset.idx)];
      if (!a) return "";
      const award = getSchoolAwardForSport(state.schoolAuth.id, a.sport_id);
      const spText = `${a.sport_name} (${a.sport_category})`;
      return `
      <div class="certificate-sheet ${modeClass}" style="${bgStyle}">
        <div style="transform:translateY(${offset}px)">
          ${hideHeader ? "" : `<div class="cert-emblem">🏆</div><div class="cert-title">เกียรติบัตร</div><div class="cert-subtitle">ขอมอบเกียรติบัตรฉบับนี้ให้ไว้เพื่อแสดงว่า</div>`}
          <div class="cert-recipient">${esc(a.full_name)}</div>
          <div class="cert-school">${esc(state.schoolAuth.name)}</div>
          <div class="cert-award-box">${esc(award)}</div>
          <div class="cert-detail">การแข่งขันกีฬา ${esc(spText)}</div>
          <div class="cert-detail">${esc(ev)}</div>
          <div class="cert-date">${dt ? `ให้ไว้ ณ วันที่ ${esc(dt)}` : ""}</div>
          <div class="cert-sign"><div class="cert-sign-line">${esc(sg)}</div></div>
        </div>
      </div>`;
    })
    .join("");

  document.body.classList.add("batch-printing");
  window.print();
});

window.addEventListener("afterprint", () => {
  document.body.classList.remove("batch-printing");
});

window.selectAthleteForCert = (idx) => {
  const a = (state.ownAthletes || [])[idx];
  if (!a || !state.schoolAuth) return;
  document.getElementById("certRecipient").value = a.full_name;
  document.getElementById("certSportDisplay").value = `${a.sport_name} (${a.sport_category})`;
  document.getElementById("certAward").value = getSchoolAwardForSport(state.schoolAuth.id, a.sport_id);
  updateCertPreview(false);
};

function updateCertPreview(isSample = !state.schoolAuth) {
  if (isSample) {
    document.getElementById("prevCertRecipient").textContent = "ด.ช.ตัวอย่าง นักกีฬา";
    document.getElementById("prevCertSchool").textContent = "โรงเรียนตัวอย่าง";
    document.getElementById("prevCertAward").textContent = "รางวัลชนะเลิศ (ที่ 1)";
    document.getElementById("prevCertSport").textContent = "การแข่งขันกีฬา ฟุตบอล 7 คน (ช่วงชั้นที่ 3 - ชาย)";
    return;
  }
  const rec = document.getElementById("certRecipient")?.value || "";
  const sc = document.getElementById("certSchoolName")?.value || "";
  const sp = document.getElementById("certSportDisplay")?.value || "";
  const aw = document.getElementById("certAward")?.value || "";
  const cfg = state.certConfig || {};
  const ev = cfg.event_name || document.getElementById("certEvent")?.value || "การแข่งขันกีฬานักเรียน ประจำปีการศึกษา 2569";
  const dt = cfg.cert_date || document.getElementById("certDate")?.value || "27 พฤศจิกายน 2569";
  const sg = cfg.signer_name || document.getElementById("certSigner")?.value || "ประธานคณะกรรมการจัดการแข่งขัน";

  document.getElementById("prevCertRecipient").textContent = rec || "-";
  document.getElementById("prevCertSchool").textContent = sc || "-";
  document.getElementById("prevCertAward").textContent = aw || "-";
  document.getElementById("prevCertSport").textContent = sp ? `การแข่งขันกีฬา ${sp}` : "-";
  document.getElementById("prevCertEvent").textContent = ev || "-";
  document.getElementById("prevCertDate").textContent = dt ? `ให้ไว้ ณ วันที่ ${dt}` : "";
  document.getElementById("prevCertSigner").textContent = sg || "-";
}

["certSportSelect", "certAward"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", () => updateCertPreview(false));
});

function syncAdminCertFormFromConfig() {
  const cfg = state.certConfig || {};
  if (document.getElementById("certTemplateMode")) document.getElementById("certTemplateMode").value = cfg.mode || "DEFAULT";
  if (document.getElementById("certOffsetY")) document.getElementById("certOffsetY").value = cfg.offset_y ?? 0;
  if (document.getElementById("certHideStaticHeader")) document.getElementById("certHideStaticHeader").checked = !!cfg.hide_header;
  if (cfg.event_name && document.getElementById("certEvent")) document.getElementById("certEvent").value = cfg.event_name;
  if (cfg.cert_date && document.getElementById("certDate")) document.getElementById("certDate").value = cfg.cert_date;
  if (cfg.signer_name && document.getElementById("certSigner")) document.getElementById("certSigner").value = cfg.signer_name;
  const urlInput = document.getElementById("certBgUrlInput");
  if (urlInput && cfg.bg_data && cfg.bg_data.startsWith("http")) urlInput.value = cfg.bg_data;
  const st = document.getElementById("certBgStatus");
  if (st) st.textContent = cfg.bg_data ? "✅ มีรูปแม่แบบบันทึกไว้แล้ว" : "ยังไม่มีรูปแม่แบบ";
  document.getElementById("certCustomBgBox")?.classList.toggle("hidden", (cfg.mode || "DEFAULT") !== "CUSTOM_BG");
  const offsetLbl = document.getElementById("certOffsetVal");
  if (offsetLbl) offsetLbl.textContent = cfg.offset_y ?? 0;
  updateAdminCertPreview();
}

function applyStyleToSheet(sheetId, innerId, headerIds, cfg) {
  const sheet = document.getElementById(sheetId);
  if (!sheet) return;
  const mode = cfg.mode || "DEFAULT";
  const offset = Number(cfg.offset_y || 0);
  const hideHeader = !!cfg.hide_header;

  sheet.classList.remove("custom-bg", "print-only");
  sheet.style.backgroundImage = "";

  if (mode === "CUSTOM_BG") {
    sheet.classList.add("custom-bg");
    if (cfg.bg_data) sheet.style.backgroundImage = `url(${cfg.bg_data})`;
  } else if (mode === "PRINT_ONLY") {
    sheet.classList.add("print-only");
  }

  const inner = document.getElementById(innerId);
  if (inner) inner.style.transform = `translateY(${offset}px)`;

  headerIds.forEach((elId) => {
    document.getElementById(elId)?.classList.toggle("hidden", hideHeader);
  });
}

function applyCertTemplateStyle() {
  const cfg = state.certConfig || {};
  applyStyleToSheet("certificatePreview", "certInnerBox", ["certEmblemEl", "certTitleEl", "certSubtitleEl"], cfg);
  updateAdminCertPreview();
}

function updateAdminCertPreview() {
  const urlVal = (document.getElementById("certBgUrlInput")?.value || "").trim();
  const draftCfg = {
    mode: document.getElementById("certTemplateMode")?.value || "DEFAULT",
    bg_data: urlVal || state.certConfig?.bg_data || "",
    offset_y: Number(document.getElementById("certOffsetY")?.value || 0),
    hide_header: document.getElementById("certHideStaticHeader")?.checked || false,
  };
  applyStyleToSheet("adminCertPreview", "admCertInnerBox", ["admCertEmblemEl", "admCertTitleEl", "admCertSubtitleEl"], draftCfg);

  const ev = document.getElementById("certEvent")?.value || "";
  const dt = document.getElementById("certDate")?.value || "";
  const sg = document.getElementById("certSigner")?.value || "";
  if (document.getElementById("admPrevCertEvent")) document.getElementById("admPrevCertEvent").textContent = ev || "-";
  if (document.getElementById("admPrevCertDate")) document.getElementById("admPrevCertDate").textContent = dt ? `ให้ไว้ ณ วันที่ ${dt}` : "";
  if (document.getElementById("admPrevCertSigner")) document.getElementById("admPrevCertSigner").textContent = sg || "-";
}

document.getElementById("certTemplateMode")?.addEventListener("change", (e) => {
  document.getElementById("certCustomBgBox")?.classList.toggle("hidden", e.target.value !== "CUSTOM_BG");
  updateAdminCertPreview();
});
document.getElementById("certOffsetY")?.addEventListener("input", (e) => {
  const lbl = document.getElementById("certOffsetVal");
  if (lbl) lbl.textContent = e.target.value;
  updateAdminCertPreview();
});
["certHideStaticHeader", "certEvent", "certDate", "certSigner", "certBgUrlInput"].forEach((id) => {
  document.getElementById(id)?.addEventListener("input", updateAdminCertPreview);
  document.getElementById(id)?.addEventListener("change", updateAdminCertPreview);
});

function compressImageToDataUrl(file, maxWidth = 1600, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("ไม่สามารถอ่านไฟล์รูปภาพได้"));
    reader.onload = (ev) => {
      const img = new Image();
      img.onerror = () => reject(new Error("ไฟล์ไม่ใช่รูปภาพที่รองรับ"));
      img.onload = () => {
        let { width, height } = img;
        if (width > maxWidth) {
          height = Math.round((height * maxWidth) / width);
          width = maxWidth;
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
  });
}

document.getElementById("certBgUpload")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const dataUrl = await compressImageToDataUrl(file);
    const kb = Math.round((dataUrl.length * 3) / 4 / 1024);
    state.certConfig = { ...(state.certConfig || {}), bg_data: dataUrl };
    const urlInput = document.getElementById("certBgUrlInput");
    if (urlInput) urlInput.value = "";
    const st = document.getElementById("certBgStatus");
    if (st) st.textContent = `✅ เลือกรูปใหม่แล้ว (~${kb} KB — กดบันทึกด้านล่าง)`;
    updateAdminCertPreview();
    showToast(`อัปโหลดและบีบอัดรูปแล้ว (~${kb} KB) อย่าลืมกดบันทึก`, "info");
  } catch (err) {
    showToast(err.message, "error");
  }
  e.target.value = "";
});

document.getElementById("certClearBgBtn")?.addEventListener("click", () => {
  state.certConfig = { ...(state.certConfig || {}), bg_data: "" };
  const urlInput = document.getElementById("certBgUrlInput");
  if (urlInput) urlInput.value = "";
  const st = document.getElementById("certBgStatus");
  if (st) st.textContent = "ลบรูปแล้ว (กดบันทึกเพื่อยืนยัน)";
  updateAdminCertPreview();
});

document.getElementById("saveCertConfigBtn")?.addEventListener("click", async () => {
  if (!state.adminPwd) return showToast("เฉพาะแอดมินเท่านั้นที่บันทึกได้", "error");
  const urlVal = (document.getElementById("certBgUrlInput")?.value || "").trim();
  const payload = {
    mode: document.getElementById("certTemplateMode").value,
    bg_data: urlVal || state.certConfig?.bg_data || "",
    offset_y: Number(document.getElementById("certOffsetY").value || 0),
    hide_header: document.getElementById("certHideStaticHeader").checked,
    event_name: document.getElementById("certEvent").value.trim(),
    cert_date: document.getElementById("certDate").value.trim(),
    signer_name: document.getElementById("certSigner").value.trim(),
  };
  try {
    await api("/api/admin/cert-config", {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify(payload),
    });
    state.certConfig = payload;
    applyCertTemplateStyle();
    updateCertPreview();
    showToast("บันทึกการตั้งค่าเกียรติบัตรเรียบร้อย!", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
});

// ==================== 7. COORDINATORS (ผู้ประสานงาน) ====================
function renderContactsTab() {
  const centralEl = document.getElementById("centralCoordsBody");
  if (centralEl) {
    const list = state.coordinators || [];
    centralEl.innerHTML = list.length
      ? list
          .map(
            (c) => `
      <tr>
        <td><strong>${esc(c.name)}</strong><br><span class="muted" style="font-size:0.78rem;">${esc(c.role_title)}${c.note ? " • " + esc(c.note) : ""}</span></td>
        <td><strong>${esc(c.phone)}</strong>${c.line_id ? `<br><span class="muted" style="font-size:0.78rem;">LINE: ${esc(c.line_id)}</span>` : ""}</td>
        <td><a class="btn btn-primary btn-sm" href="tel:${esc(c.phone)}">📞 โทร</a></td>
      </tr>`
          )
          .join("")
      : `<tr><td colspan="3" class="empty-state">ยังไม่มีรายชื่อผู้ประสานงาน</td></tr>`;
  }

  const admEl = document.getElementById("admCoordsBody");
  if (admEl) {
    const list = state.coordinators || [];
    admEl.innerHTML = list.length
      ? list
          .map(
            (c) => `
      <tr>
        <td><strong>${esc(c.name)}</strong><br><span class="muted" style="font-size:0.78rem;">${esc(c.role_title)}</span></td>
        <td>${esc(c.phone)}${c.line_id ? `<br><span class="muted" style="font-size:0.78rem;">LINE: ${esc(c.line_id)}</span>` : ""}</td>
        <td style="display:flex;gap:6px;">
          <button class="btn btn-outline btn-sm" onclick="editCoordinator(${c.id})">✏️ แก้ไข</button>
          <button class="btn btn-danger btn-sm" onclick="adminDelete('coordinators', ${c.id})">ลบ</button>
        </td>
      </tr>`
          )
          .join("")
      : `<tr><td colspan="3" class="empty-state">ยังไม่มีรายชื่อผู้ประสานงาน</td></tr>`;
  }

  const schoolEl = document.getElementById("schoolCoordsBody");
  if (schoolEl) {
    schoolEl.innerHTML = state.schools.length
      ? state.schools
          .map(
            (s) => `
      <tr>
        <td><strong>${esc(s.short_name)}</strong><br><span class="muted" style="font-size:0.78rem;">${esc(s.name)}</span></td>
        <td>${esc(s.coordinator || "-")}</td>
        <td>${s.phone ? `<a class="btn btn-outline btn-sm" href="tel:${esc(s.phone)}">📞 ${esc(s.phone)}</a>` : `<span class="muted">-</span>`}</td>
      </tr>`
          )
          .join("")
      : `<tr><td colspan="3" class="empty-state">ยังไม่มีข้อมูลโรงเรียน</td></tr>`;
  }
}

document.getElementById("addCoordForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/admin/coordinators", {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({
        name: document.getElementById("coordName").value,
        role_title: document.getElementById("coordRole").value,
        phone: document.getElementById("coordPhone").value,
        line_id: document.getElementById("coordLine").value,
        note: document.getElementById("coordNote").value,
      }),
    });
    e.target.reset();
    await loadPublicOverview();
    showToast("เพิ่มผู้ประสานงานเรียบร้อย", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
});

window.editCoordinator = async (id) => {
  const c = (state.coordinators || []).find((x) => x.id === id);
  if (!c) return;
  const name = prompt("แก้ไขชื่อผู้ประสานงาน:", c.name);
  if (name === null || !name.trim()) return;
  const role_title = prompt("แก้ไขหน้าที่/ตำแหน่ง:", c.role_title || "");
  if (role_title === null) return;
  const phone = prompt("แก้ไขเบอร์โทร:", c.phone || "");
  if (phone === null || !phone.trim()) return;
  const line_id = prompt("แก้ไข LINE ID:", c.line_id || "");
  if (line_id === null) return;
  const note = prompt("แก้ไขหมายเหตุ:", c.note || "");
  if (note === null) return;
  try {
    await api(`/api/admin/coordinators/${id}`, {
      method: "PUT",
      headers: adminHeaders(),
      body: JSON.stringify({
        name: name.trim(),
        role_title: role_title.trim(),
        phone: phone.trim(),
        line_id: line_id.trim(),
        note: note.trim(),
      }),
    });
    await loadPublicOverview();
    showToast("แก้ไขข้อมูลผู้ประสานงานเรียบร้อย", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
};

// ==================== 8. STAFF CHAT (ประสานงานเฉพาะเจ้าหน้าที่) ====================
let lastChatCount = 0;

function getStaffIdentity() {
  if (state.adminPwd) {
    return { role: "admin", name: "👑 ฝ่ายจัดการแข่งขัน (แอดมิน)", token: state.adminPwd, id: "admin" };
  }
  if (state.refAuth) {
    return { role: "referee", name: `🧑‍⚖️ ${state.refAuth.name}`, token: state.refAuth.pin, id: state.refAuth.id };
  }
  if (state.schoolAuth) {
    return { role: "school", name: `🏫 ${state.schoolAuth.short_name || state.schoolAuth.name}`, token: state.schoolAuth.code, id: state.schoolAuth.id };
  }
  return null;
}

function updateStaffChatUI() {
  const ident = getStaffIdentity();
  const noticeEl = document.getElementById("staffChatLoginNotice");
  const inputEl = document.getElementById("staffChatInput");
  const btnEl = document.getElementById("staffChatSendBtn");
  const roleDisplay = document.getElementById("staffChatRoleDisplay");

  if (ident) {
    if (noticeEl) noticeEl.classList.add("hidden");
    if (inputEl) {
      inputEl.disabled = false;
      inputEl.placeholder = `พิมพ์ในนาม: ${ident.name}...`;
    }
    if (btnEl) btnEl.disabled = false;
    if (roleDisplay) roleDisplay.textContent = `เข้าสู่ระบบเป็น: ${ident.name}`;
  } else {
    if (noticeEl) noticeEl.classList.remove("hidden");
    if (inputEl) {
      inputEl.disabled = true;
      inputEl.placeholder = "กรุณาเข้าสู่ระบบก่อนพิมพ์ประสานงาน";
    }
    if (btnEl) btnEl.disabled = true;
    if (roleDisplay) roleDisplay.textContent = "เฉพาะแอดมิน, กรรมการ, โรงเรียน";
  }
}

async function loadStaffChatMessages() {
  try {
    const res = await api("/api/chat/messages");
    renderStaffChatMessages(res.messages || []);
  } catch (e) {
    // silently catch polling errors
  }
}

function renderStaffChatMessages(messages) {
  const container = document.getElementById("staffChatMessages");
  if (!container) return;
  const isScrolledToBottom = container.scrollHeight - container.clientHeight <= container.scrollTop + 40;

  if (!messages.length) {
    container.innerHTML = `<div class="empty-state" style="margin:auto;font-size:0.82rem;">ยังไม่มีข้อความประสานงาน</div>`;
    return;
  }

  const roleStyles = {
    admin: { bg: "#fef3c7", border: "#f59e0b", badge: "👑 แอดมิน", color: "#92400e" },
    referee: { bg: "#e0f2fe", border: "#38bdf8", badge: "🧑‍⚖️ กรรมการ", color: "#0369a1" },
    school: { bg: "#f0fdf4", border: "#4ade80", badge: "🏫 โรงเรียน", color: "#166534" },
  };

  container.innerHTML = messages
    .map((m) => {
      const conf = roleStyles[m.sender_role] || { bg: "#f1f5f9", border: "#cbd5e1", badge: "เจ้าหน้าที่", color: "#475569" };
      return `
    <div style="background:${conf.bg};border-left:3px solid ${conf.border};border-radius:6px;padding:8px 10px;font-size:0.84rem;box-shadow:0 1px 2px rgba(0,0,0,0.05);">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:3px;">
        <span style="font-weight:700;font-size:0.78rem;color:${conf.color};">${esc(m.sender_name)} <span style="font-size:0.7rem;font-weight:400;opacity:0.85;">(${conf.badge})</span></span>
        <span class="muted" style="font-size:0.7rem;">${esc(m.created_at || "")}</span>
      </div>
      <div style="word-break:break-word;color:#1e293b;line-height:1.4;">${esc(m.message)}</div>
    </div>`;
    })
    .join("");

  if (isScrolledToBottom || messages.length !== lastChatCount) {
    container.scrollTop = container.scrollHeight;
  }

  const badge = document.getElementById("staffChatBadge");
  const modal = document.getElementById("staffChatModal");
  if (badge && modal && modal.classList.contains("hidden")) {
    if (messages.length > lastChatCount && lastChatCount > 0) {
      badge.style.display = "inline-block";
    }
  }
  lastChatCount = messages.length;
}

document.getElementById("staffChatToggleBtn")?.addEventListener("click", () => {
  const modal = document.getElementById("staffChatModal");
  if (!modal) return;
  modal.classList.toggle("hidden");
  if (!modal.classList.contains("hidden")) {
    updateStaffChatUI();
    loadStaffChatMessages();
    const badge = document.getElementById("staffChatBadge");
    if (badge) badge.style.display = "none";
    setTimeout(() => {
      const container = document.getElementById("staffChatMessages");
      if (container) container.scrollTop = container.scrollHeight;
      document.getElementById("staffChatInput")?.focus();
    }, 100);
  }
});

document.getElementById("staffChatCloseBtn")?.addEventListener("click", () => {
  document.getElementById("staffChatModal")?.classList.add("hidden");
});

document.getElementById("staffChatForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("staffChatInput");
  const msg = input.value.trim();
  if (!msg) return;
  const ident = getStaffIdentity();
  if (!ident) {
    return showToast("กรุณาเข้าสู่ระบบในแท็บแอดมิน, กรรมการ หรือโรงเรียนก่อนส่งข้อความ", "error");
  }

  try {
    await api("/api/chat/messages", {
      method: "POST",
      body: JSON.stringify({
        sender_role: ident.role,
        sender_name: ident.name,
        sender_id: ident.id,
        auth_token: ident.token,
        message: msg,
      }),
    });
    input.value = "";
    await loadStaffChatMessages();
  } catch (err) {
    showToast(err.message, "error");
  }
});

// ==================== INITIALIZATION & POLLING ====================
loadPublicOverview();
updateStaffChatUI();
setInterval(() => {
  if (state.activeTab === "live" || state.activeTab === "schedule") {
    loadPublicOverview();
  }
  const modal = document.getElementById("staffChatModal");
  if (modal && !modal.classList.contains("hidden")) {
    loadStaffChatMessages();
  }
  updateStaffChatUI();
}, 4000);
