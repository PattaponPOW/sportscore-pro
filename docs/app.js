import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  EmailAuthProvider,
  reauthenticateWithCredential,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updatePassword,
  signOut,
  onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  onSnapshot,
  query,
  where,
  orderBy,
  limit,
  limitToLast,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { firebaseConfig, isFirebaseConfigured } from "./firebase-config.js";
import {
  debounce,
  ensureXlsxLoaded,
  ensureCertFontsLoaded,
  withButtonLoading,
  initGlobalModalA11y,
  initGlobalErrorBoundary,
  renderSkeletonCards,
  renderSkeletonRows,
} from "./js/utils.js?v=20261220c";
import { registerPwaServiceWorker } from "./js/pwa.js?v=20261214a";
import { generateQrSvgDataUrl } from "./js/qr.js?v=20261214a";

// ==================== STATE ====================
const state = {
  sports: [],
  schools: [],
  referees: [],
  matches: [],
  sportsById: new Map(),
  schoolsById: new Map(),
  refereesById: new Map(),
  loaded: { sports: false, schools: false, matches: false },
  dirtyTabs: new Set(),
  liveVisibleLimit: 60,
  ownAthletes: [],
  allAthletes: [],
  selectedDate: null,
  activeTab: "live",
  selectedMatchId: null,
  user: null,      // Firebase Auth user
  userProfile: null, // { role, name, schoolId, refereeId }
  unsubOwnAthletes: null,
  unsubAllAthletes: null,
  matchesLoadedOnce: false,
  prevMatchStatus: {},
  unreadMatchIds: new Set(),
  adminImpersonatedSchoolId: null,
  staffChatLimit: 80,
  staffChatLoadingOlder: false,
  dailySignoffs: {},
};

function rebuildLookupMaps() {
  state.sportsById = new Map((state.sports || []).map((s) => [s.id, s]));
  state.schoolsById = new Map((state.schools || []).map((s) => [s.id, s]));
  state.refereesById = new Map((state.referees || []).map((r) => [r.id, r]));
}

let _rafRenderId = null;
function flushTabRender(tab) {
  state.dirtyTabs.delete(tab);
  if (tab === "live") {
    renderLiveTab();
  } else if (tab === "medals") {
    renderMedalTally();
  } else if (tab === "schedule") {
    populateSchedStandingsSportOptions();
    renderScheduleTab();
  } else if (tab === "contacts") {
    renderContactsTab();
  } else if (tab === "cert") {
    ensureCertFontsLoaded();
    populateCertOptions();
  } else if (tab === "referee") {
    if (["referee", "admin"].includes(state.userProfile?.role)) {
      populateRefSportFilterOptions();
      renderRefMatchList();
    }
  } else if (tab === "school") {
    if (["school", "admin"].includes(state.userProfile?.role)) {
      renderSchoolMatchesSchedule(getActiveSchoolIdForPortal());
    }
  } else if (tab === "admin") {
    if (state.userProfile?.role === "admin") {
      renderAdminTables();
    }
  }
}

function scheduleTabRender(tabs = []) {
  tabs.forEach((t) => state.dirtyTabs.add(t));
  if (_rafRenderId) return;
  _rafRenderId = requestAnimationFrame(() => {
    _rafRenderId = null;
    if (state.dirtyTabs.has(state.activeTab)) {
      flushTabRender(state.activeTab);
    }
    // Always keep the slim Live Medal Summary banner updated when matches/schools change
    if (state.dirtyTabs.has("medals") && state.activeTab === "live") {
      renderMedalTally();
      state.dirtyTabs.delete("medals");
    }
    if (typeof renderTvBoardIfOpen === "function") {
      renderTvBoardIfOpen();
    }
  });
}

function getActiveSchoolIdForPortal() {
  if (state.userProfile?.role === "school") return state.user?.uid || null;
  if (state.userProfile?.role === "admin") {
    if (state.adminImpersonatedSchoolId && state.schools.some((s) => s.id === state.adminImpersonatedSchoolId)) {
      return state.adminImpersonatedSchoolId;
    }
    return state.schools[0]?.id || null;
  }
  return null;
}

function getActiveSchoolAthletesForPortal() {
  const scId = getActiveSchoolIdForPortal();
  if (!scId) return [];
  if (state.userProfile?.role === "admin") {
    return (state.allAthletes || []).filter((a) => a.schoolId === scId);
  }
  return state.ownAthletes || [];
}

function esc(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sanitizeTelHref(phone) {
  const raw = String(phone || "").trim();
  if (!raw) return "";
  const match = raw.match(/\+?\d[\d\s-]{5,}\d/);
  const base = match ? match[0] : raw;
  const digits = base.replace(/[^\d+]/g, "");
  return digits.startsWith("+") ? "+" + digits.slice(1).replace(/\+/g, "") : digits.replace(/\+/g, "");
}

function formatPhoneLabel(phone) {
  return String(phone || "").replace(/^[\s📞☎️📱]+/, "").trim();
}

function showToast(msg, type = "info") {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = `toast ${type}`;
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => el.classList.add("hidden"), 3400);
}

// ==================== INIT FIREBASE ====================
let app, auth, db, secondaryApp, secondaryAuth;

if (!isFirebaseConfigured) {
  document.getElementById("configWarning").classList.remove("hidden");
} else {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  try {
    db = initializeFirestore(app, {
      localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
    });
  } catch (e) {
    console.warn("Persistent local cache unavailable, falling back to memory cache:", e);
    db = getFirestore(app);
  }
  // Secondary app lets Admin create School/Referee accounts without signing Admin out
  secondaryApp = initializeApp(firebaseConfig, "Secondary");
  secondaryAuth = getAuth(secondaryApp);
  startRealtimePublicListeners();
  listenAuthState();
}

function resetPendingAdminEdits() {
  if (state.editingSchoolId) resetAdminSchoolForm();
  if (state.editingRefId) resetAdminRefForm();
  if (state.editingSportId) resetAdminSportForm();
  if (state.editingMatchId) resetAdminMatchForm();
  if (state.editingCoordId) resetAdminCoordForm();
}

// ==================== NAVIGATION ====================
const STAFF_TABS = new Set(["referee", "school", "cert", "admin"]);

function closeStaffMenuPopover() {
  document.getElementById("staffMenuPopover")?.classList.add("hidden");
  document.getElementById("staffMenuScrim")?.classList.add("hidden");
  document.getElementById("staffMenuToggleBtn")?.setAttribute("aria-expanded", "false");
  document.getElementById("mobileStaffMenuBtn")?.setAttribute("aria-expanded", "false");
}

function toggleStaffMenuPopover(e) {
  e?.stopPropagation();
  const pop = document.getElementById("staffMenuPopover");
  if (!pop) return;
  const isOpen = !pop.classList.contains("hidden");
  if (!isOpen) {
    document.getElementById("notifPopover")?.classList.add("hidden");
    document.getElementById("notifBellBtn")?.setAttribute("aria-expanded", "false");
  }
  pop.classList.toggle("hidden", isOpen);
  document.getElementById("staffMenuScrim")?.classList.toggle("hidden", isOpen);
  document.getElementById("staffMenuToggleBtn")?.setAttribute("aria-expanded", String(!isOpen));
  document.getElementById("mobileStaffMenuBtn")?.setAttribute("aria-expanded", String(!isOpen));
}

document.getElementById("staffMenuToggleBtn")?.addEventListener("click", toggleStaffMenuPopover);
document.getElementById("mobileStaffMenuBtn")?.addEventListener("click", toggleStaffMenuPopover);
document.getElementById("staffMenuScrim")?.addEventListener("click", closeStaffMenuPopover);
document.getElementById("staffMenuCloseBtn")?.addEventListener("click", closeStaffMenuPopover);
document.addEventListener("click", (e) => {
  const pop = document.getElementById("staffMenuPopover");
  if (!pop || pop.classList.contains("hidden")) return;
  if (
    !e.target.closest("#staffMenuPopover") &&
    !e.target.closest("#staffMenuToggleBtn") &&
    !e.target.closest("#mobileStaffMenuBtn")
  ) {
    closeStaffMenuPopover();
  }
});

document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.tab;
    if (!tab) return;
    if (state.activeTab !== tab) resetPendingAdminEdits();
    state.activeTab = tab;
    document.querySelectorAll(".nav-btn").forEach((b) => {
      b.classList.remove("active");
      if (b.getAttribute("role") === "tab") b.setAttribute("aria-selected", "false");
    });
    btn.classList.add("active");
    if (btn.getAttribute("role") === "tab") btn.setAttribute("aria-selected", "true");
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    document.getElementById(`tab-${tab}`)?.classList.add("active");

    const isStaffTab = STAFF_TABS.has(tab);
    document.getElementById("staffMenuToggleBtn")?.classList.toggle("has-active-tab", isStaffTab);
    document.getElementById("mobileStaffMenuBtn")?.classList.toggle("has-active-tab", isStaffTab);
    document.getElementById("mobileStaffMenuBtn")?.classList.toggle("active", isStaffTab);
    closeStaffMenuPopover();

    if (tab === "cert" || tab === "admin") ensureCertFontsLoaded();
    if (state.dirtyTabs.has(tab) || tab === "referee" || tab === "school" || tab === "admin") flushTabRender(tab);
    window.scrollTo({ top: 0, behavior: "instant" });

    try {
      const url = new URL(window.location.href);
      if (tab === "live") url.searchParams.delete("tab");
      else url.searchParams.set("tab", tab);
      window.history.replaceState(null, "", url.toString());
    } catch (_) {}
  });
});

document.querySelectorAll("#schoolSubTabs .pill-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.schooltab || "athletes";
    document.querySelectorAll("#schoolSubTabs .pill-btn").forEach((b) => {
      b.classList.remove("active");
      b.setAttribute("aria-selected", "false");
    });
    btn.classList.add("active");
    btn.setAttribute("aria-selected", "true");
    document.querySelectorAll(".school-subpanel").forEach((p) => p.classList.add("hidden"));
    document.getElementById(`school-sub-${target}`)?.classList.remove("hidden");
    if (target === "conflicts" && typeof renderSchoolConflictsPanel === "function") {
      renderSchoolConflictsPanel();
    }
  });
});

(function applyInitialUrlTab() {
  try {
    const tab = new URLSearchParams(window.location.search).get("tab");
    if (tab) {
      const targetBtn = document.querySelector(`.nav-btn[data-tab="${CSS.escape(tab)}"]`);
      if (targetBtn) targetBtn.click();
    }
  } catch (_) {}
})();

const backToTopBtnEl = document.getElementById("backToTopBtn");
if (backToTopBtnEl) {
  window.addEventListener(
    "scroll",
    () => {
      backToTopBtnEl.classList.toggle("hidden", window.scrollY < 360);
    },
    { passive: true }
  );
  backToTopBtnEl.addEventListener("click", () => {
    window.scrollTo({ top: 0, behavior: "smooth" });
  });
}

  document.querySelectorAll("#adminSubTabs .pill-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    resetPendingAdminEdits();
    const sub = btn.dataset.subtab;
    if (sub === "cert") ensureCertFontsLoaded();
    document.querySelectorAll("#adminSubTabs .pill-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    document.querySelectorAll(".admin-subpanel").forEach((p) => p.classList.remove("active"));
    document.getElementById(`admin-sub-${sub}`).classList.add("active");
    if (sub === "conflicts" && typeof renderAdminConflictsPanel === "function") {
      renderAdminConflictsPanel();
    }
  });
});

// ==================== REAL-TIME PUBLIC LISTENERS ====================
function getSportLevelWeight(cat) {
  const t = String(cat || "");
  if (t.includes("อนุบาล")) return 0;
  const m = t.match(/ช่วงชั้น(?:ที่)?\s*(\d+)/);
  if (m) return Number(m[1]);
  if (t.includes("ป.1") || t.includes("ป.2") || t.includes("ป.3") || t.includes("ประถมต้น")) return 1;
  if (t.includes("ป.4") || t.includes("ป.5") || t.includes("ป.6") || t.includes("ประถมปลาย")) return 2;
  if (t.includes("ม.1") || t.includes("ม.2") || t.includes("ม.3") || t.includes("มัธยมต้น")) return 3;
  if (t.includes("ม.4") || t.includes("ม.5") || t.includes("ม.6") || t.includes("มัธยมปลาย")) return 4;
  return 99;
}

function getSportGenderWeight(sp) {
  const t = `${sp?.category || ""} ${sp?.name || ""}`;
  if (t.includes("ชาย-หญิง") || t.includes("ผสม") || t.includes("รวม")) return 3;
  if (t.includes("ชาย")) return 1;
  if (t.includes("หญิง")) return 2;
  return 4;
}

function sortSportsList(list) {
  return [...list].sort((a, b) => {
    const nameDiff = (a.name || "").localeCompare(b.name || "", "th", { numeric: true });
    if (nameDiff !== 0) return nameDiff;
    const lvlDiff = getSportLevelWeight(a.category) - getSportLevelWeight(b.category);
    if (lvlDiff !== 0) return lvlDiff;
    const genDiff = getSportGenderWeight(a) - getSportGenderWeight(b);
    if (genDiff !== 0) return genDiff;
    return (a.category || "").localeCompare(b.category || "", "th", { numeric: true });
  });
}

function startRealtimePublicListeners() {
  // Show skeleton placeholders immediately before first snapshot resolves
  const initGrid = document.getElementById("matchesGrid");
  if (initGrid && !state.loaded.matches) initGrid.innerHTML = renderSkeletonCards(6);
  const initMedalBody = document.getElementById("medalTallyBody");
  if (initMedalBody && !state.loaded.matches) initMedalBody.innerHTML = renderSkeletonRows(6, 4);

  const onSnapErr = (label) => (err) => {
    console.warn(`[Firestore ${label}]`, err?.message || err);
  };

  onSnapshot(collection(db, "sports"), (snap) => {
    state.sports = sortSportsList(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
    state.loaded.sports = true;
    rebuildLookupMaps();
    populateDropdowns();
    scheduleTabRender(["live", "medals", "schedule", "cert", "contacts", "referee", "admin"]);
  }, onSnapErr("sports"));

  onSnapshot(collection(db, "schools"), (snap) => {
    state.schools = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (a.name || a.shortName || "").localeCompare(b.name || b.shortName || "", "th", { numeric: true }));
    state.loaded.schools = true;
    rebuildLookupMaps();
    populateDropdowns();
    scheduleTabRender(["live", "medals", "schedule", "cert", "contacts", "admin"]);
    renderSchoolMainCoords();
  }, onSnapErr("schools"));

  onSnapshot(collection(db, "referees"), (snap) => {
    state.referees = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    rebuildLookupMaps();
    populateDropdowns();
    scheduleTabRender(["admin"]);
  }, onSnapErr("referees"));

  onSnapshot(collection(db, "matches"), (snap) => {
    const rawLaneFixIds = new Set();
    const liveDocs = snap.docs
      .map((d) => {
        const raw = d.data();
        if (raw.matchType === "TRACK" && Array.isArray(raw.lanes) && raw.lanes.length) {
          const needsLaneNumFix = raw.lanes.some((l) => l && (l.lane == null || l.laneNo !== undefined));
          if (needsLaneNumFix) rawLaneFixIds.add(d.id);
          return {
            id: d.id,
            ...raw,
            lanes: raw.lanes.map((l, idx) => {
              const { laneNo, ...rest } = l || {};
              return { ...rest, lane: Number(l?.lane ?? laneNo ?? idx + 1) };
            }),
          };
        }
        return { id: d.id, ...raw };
      })
      .sort((a, b) => (a.matchDate + " " + a.matchTime).localeCompare(b.matchDate + " " + b.matchTime, undefined, { numeric: true }));
    state.rawTrackLaneFixIds = rawLaneFixIds;
    if (state.simMode) {
      state.simBackupMatches = liveDocs;
      return;
    }
    state.matches = liveDocs;
    const wasLoaded = state.loaded.matches;
    state.loaded.matches = true;
    handleMatchFinishNotifications();
    scheduleTabRender(["live", "medals", "schedule", "cert", "referee", "school", "admin"]);
    if (state.selectedMatchId) {
      const touchedSelected = snap.docChanges().some((c) => c.doc.id === state.selectedMatchId);
      if (touchedSelected) syncActiveRefConsole();
    }
    const hadPendingSim = Boolean(!wasLoaded && state._pendingAutoSimMode);
    if (hadPendingSim) {
      const autoMode = state._pendingAutoSimMode;
      state._pendingAutoSimMode = null;
      setTimeout(() => window.runTournamentSimulation?.(autoMode), 120);
    }
    if (!wasLoaded && state._pendingAutoTvBoard) {
      state._pendingAutoTvBoard = false;
      setTimeout(() => window.openTvBoard?.(true), hadPendingSim ? 360 : 140);
    }
  }, onSnapErr("matches"));

  onSnapshot(doc(db, "settings", "certificate"), (snap) => {
    state.certConfig = snap.exists() ? snap.data() : {};
    syncAdminCertFormFromConfig();
    applyCertTemplateStyle();
    updateCertPreview();
  }, onSnapErr("certificate"));

  onSnapshot(doc(db, "settings", "registration"), (snap) => {
    state.registrationLocked = snap.exists() ? !!snap.data().locked : false;
    updateRegistrationLockUI();
  }, onSnapErr("registration"));

  onSnapshot(doc(db, "settings", "daily_signoffs"), (snap) => {
    state.dailySignoffs = snap.exists() ? (snap.data().records || {}) : {};
    scheduleTabRender(["live", "referee", "admin"]);
    if (state.selectedMatchId) syncActiveRefConsole();
    const dailyModal = document.getElementById("dailyReportModal");
    if (dailyModal && !dailyModal.classList.contains("hidden")) {
      renderDailyReportModalPreview();
    }
  }, onSnapErr("daily_signoffs"));

  onSnapshot(collection(db, "coordinators"), (snap) => {
    state.coordinators = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    scheduleTabRender(["contacts"]);
  }, onSnapErr("coordinators"));

  onSnapshot(doc(db, "settings", "announcement"), (snap) => {
    state.announcementText = snap.exists() ? snap.data().text || "" : "";
    renderAnnouncementUI();
  }, onSnapErr("announcement"));

  onSnapshot(doc(db, "settings", "groupTieDraws"), (snap) => {
    const draws = snap.exists() ? snap.data().draws || {} : {};
    if (state.simMode) {
      state.simBackupTieDraws = draws;
      return;
    }
    state.groupTieDraws = draws;
    scheduleTabRender(["schedule"]);
  }, onSnapErr("groupTieDraws"));

  onSnapshot(doc(db, "settings", "checkin_template"), (snap) => {
    state.checkinTemplate = snap.exists() ? snap.data() || {} : {};
    const modal = document.getElementById("athleteCheckinPrintModal");
    if (modal && !modal.classList.contains("hidden") && checkinPortalRole !== "admin") {
      renderCheckinPreview();
    }
  }, onSnapErr("checkin_template"));

  onSnapshot(collection(db, "sport_coordinators"), (snap) => {
    state.sportCoordinators = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    scheduleTabRender(["contacts", "cert"]);
    renderSchoolSportCoords();
  }, onSnapErr("sport_coordinators"));
}

function getSport(id) {
  return state.sportsById.get(id) || state.sports.find((s) => s.id === id) || { name: "-", category: "", icon: "🏆", scoreUnit: "คะแนน" };
}

function isSetSport(sp) {
  if (!sp) return false;
  const unit = (sp.scoreUnit || "").toLowerCase();
  const name = (sp.name || "").toLowerCase();
  if (unit.includes("เซ็ต") || unit.includes("เซต") || unit.includes("set")) return true;
  const keywords = [
    "วอลเลย์", "วอลเล่ย์", "วอลเล่", "วอลเล", "volley",
    "ตะกร้อ", "เซปัก", "takraw", "sepak",
    "แบดมินตัน", "badminton",
    "เทเบิลเทนนิส", "ปิงปอง", "table tennis", "pingpong",
    "เทนนิส", "tennis",
    "เปตอง", "petanque"
  ];
  return keywords.some((k) => name.includes(k));
}

function isMatchSetMode(m, sp) {
  if (!m || m.matchType === "TRACK") return false;
  if (m.isSetScoring === true) return true;
  if (m.isSetScoring === false) return false;
  if (Array.isArray(m.sets) && m.sets.length > 0) return true;
  if (m.curSetNum && m.curSetNum > 1) return true;
  if (m.curSetPtsA !== undefined && m.curSetPtsA !== null && m.curSetPtsA !== 0) return true;
  if (m.curSetPtsB !== undefined && m.curSetPtsB !== null && m.curSetPtsB !== 0) return true;
  const s = sp || getSport(m.sportId);
  return isSetSport(s);
}

function updateOfflineBanner() {
  const el = document.getElementById("offlineAlertBanner");
  if (!el) return;
  el.classList.toggle("hidden", navigator.onLine !== false);
}
window.addEventListener("online", () => {
  updateOfflineBanner();
  showToast("🟢 อินเทอร์เน็ตกลับมาแล้ว! กำลังซิงค์ข้อมูลอัตโนมัติ", "success");
});
window.addEventListener("offline", () => {
  updateOfflineBanner();
  showToast("⚠️ ขาดการเชื่อมต่ออินเทอร์เน็ต — ระบบจะพักข้อมูลไว้ในเครื่องชั่วคราว", "error");
});
updateOfflineBanner();

function getSchool(id) {
  return state.schoolsById.get(id) || state.schools.find((s) => s.id === id) || null;
}

const SCHOOL_AVATAR_PALETTE = [
  { bg: "#dbeafe", fg: "#1e40af" },
  { bg: "#cffafe", fg: "#155e75" },
  { bg: "#d1fae5", fg: "#065f46" },
  { bg: "#fef3c7", fg: "#92400e" },
  { bg: "#fee2e2", fg: "#991b1b" },
  { bg: "#ede9fe", fg: "#5b21b6" },
  { bg: "#fce7f3", fg: "#9d174d" },
  { bg: "#e0e7ff", fg: "#3730a3" },
  { bg: "#ccfbf1", fg: "#115e59" },
  { bg: "#ffedd5", fg: "#9a3412" },
];

function getSchoolMonogram(rawName) {
  const cleaned = String(rawName || "")
    .replace(/^(โรงเรียน|ร\.ร\.|รร\.)\s*/g, "")
    .replace(/^บ้าน/g, "")
    .trim();
  const base = cleaned || String(rawName || "").trim();
  if (!base) return "?";
  const chars = [...base].filter((ch) => !/[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E\s]/.test(ch));
  const letters = chars.filter((ch) => !/[เแโใไ]/.test(ch));
  const pick = letters.length >= 2 ? letters.slice(0, 2) : chars.slice(0, 2);
  return pick.join("").toUpperCase() || "?";
}

function schoolAvatarHtml(sc, fallbackLabel) {
  const name = sc ? sc.shortName || sc.name : "";
  if (!name) {
    return `<span class="school-avatar" style="background:var(--surface-alt);color:var(--muted);" aria-hidden="true">?</span>`;
  }
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  const tone = SCHOOL_AVATAR_PALETTE[hash % SCHOOL_AVATAR_PALETTE.length];
  const mono = getSchoolMonogram(name || fallbackLabel);
  return `<span class="school-avatar" style="background:${tone.bg};color:${tone.fg};" aria-hidden="true">${esc(mono)}</span>`;
}

function matchOrderBadge(m) {
  const ord = m?.matchTime || "-";
  const approx = m?.approxTime
    ? ` • <svg class="ui-icon" style="width:12px;height:12px;" aria-hidden="true"><use href="#ic-clock"/></svg> ${esc(m.approxTime)}`
    : "";
  return `<span class="match-order-badge ${m?.status === "LIVE" ? "is-live" : ""}">${esc(ord)}${approx}</span>`;
}

function getReferee(id) {
  return state.refereesById.get(id) || state.referees.find((r) => r.id === id) || null;
}

function teamLabel(m, side) {
  if (side === "A") {
    const sc = m.schoolAId ? getSchool(m.schoolAId) : null;
    return sc ? sc.shortName : m.placeholderA || "รอผลสาย";
  }
  const sc = m.schoolBId ? getSchool(m.schoolBId) : null;
  return sc ? sc.shortName : m.placeholderB || "รอผลสาย";
}

function statusBadge(status) {
  if (status === "LIVE") return `<span class="badge badge-live"><span class="live-badge-dot"></span> LIVE</span>`;
  if (status === "FINISHED") {
    return `<span class="badge badge-finished"><svg class="ui-icon" style="width:12px;height:12px;" aria-hidden="true"><use href="#ic-check"/></svg> จบแล้ว</span>`;
  }
  return `<span class="badge badge-upcoming"><svg class="ui-icon" style="width:12px;height:12px;" aria-hidden="true"><use href="#ic-clock"/></svg> รอแข่ง</span>`;
}

function populateSortedLevelOptions(selectEl, allLabel = "🎓 ทุกช่วงชั้น / รุ่น") {
  if (!selectEl) return;
  const prev = selectEl.value || "ALL";
  const levels = [...new Set((state.sports || []).map((s) => extractSportLevel(s.category)).filter(Boolean))].sort((a, b) => {
    const wDiff = getSportLevelWeight(a) - getSportLevelWeight(b);
    return wDiff !== 0 ? wDiff : a.localeCompare(b, "th", { numeric: true });
  });
  selectEl.innerHTML =
    `<option value="ALL">${allLabel}</option>` +
    levels.map((lv) => `<option value="${esc(lv)}">${esc(lv)}</option>`).join("");
  selectEl.value = [...selectEl.options].some((o) => o.value === prev) ? prev : "ALL";
}

function populateLiveSportOptions() {
  const liveSel = document.getElementById("liveSportFilter");
  if (!liveSel) return;
  const liveType = document.querySelector("#liveTypePills .pill-btn.active")?.dataset?.type || "ALL";
  const liveGender = document.getElementById("liveGenderFilter")?.value || "ALL";
  const mainSport = state.liveSelectedMainSport || "ALL";
  const levelFilter = state.liveSelectedLevel || "ALL";
  const prevLive = liveSel.value || "ALL";
  const list = (state.sports || []).filter((s) => {
    if (liveType !== "ALL" && (s.sportType || "TEAM") !== liveType) return false;
    if (mainSport !== "ALL" && s.name !== mainSport) return false;
    if (levelFilter !== "ALL" && extractSportLevel(s.category) !== levelFilter) return false;
    if (!matchesSportGender(s, liveGender)) return false;
    return true;
  });
  liveSel.innerHTML =
    `<option value="ALL">ทุกชนิดกีฬา (${list.length})</option>` +
    list.map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`).join("");
  liveSel.value = [...liveSel.options].some((o) => o.value === prevLive) ? prevLive : "ALL";
}

function populateDailySchedSportOptions() {
  const dailySchedSel = document.getElementById("schedDailySportFilter");
  const explorerEl = document.getElementById("schedDailySportCardExplorer");
  if (!dailySchedSel) return;
  const dailyType = document.querySelector("#schedDailyTypePills .pill-btn.active")?.dataset?.type || "ALL";
  const dailyGender = document.getElementById("schedDailyGenderFilter")?.value || "ALL";
  const prevDaily = dailySchedSel.value || "ALL";

  const typeSports = (state.sports || []).filter((s) => dailyType === "ALL" || (s.sportType || "TEAM") === dailyType);
  const uniqueMain = [];
  const seenNames = new Set();
  typeSports.forEach((s) => {
    if (s.name && !seenNames.has(s.name)) {
      seenNames.add(s.name);
      uniqueMain.push({ name: s.name, icon: s.icon || "🏅" });
    }
  });

  if (state.schedDailyMainSport && state.schedDailyMainSport !== "ALL" && !seenNames.has(state.schedDailyMainSport)) {
    state.schedDailyMainSport = "ALL";
    state.schedDailyLevel = "ALL";
  }
  const activeMain = state.schedDailyMainSport || "ALL";
  const activeLevel = state.schedDailyLevel || "ALL";

  const dateMatches = (state.matches || []).filter(
    (m) => state.selectedDate === "ALL" || !state.selectedDate || m.matchDate === state.selectedDate
  );

  if (explorerEl) {
    if (!uniqueMain.length) {
      explorerEl.innerHTML = `<div class="muted" style="text-align:center;font-size:0.84rem;padding:8px;">ยังไม่มีชนิดกีฬาในหมวดนี้</div>`;
    } else if (activeMain === "ALL") {
      const typeTitle = dailyType === "TRACK" ? "🏃‍♂️ เลือกรายการกรีฑา" : dailyType === "TEAM" ? "⚽ เลือกชนิดกีฬาประเภททีม" : "🏅 เลือกชนิดกีฬาที่ต้องการดู";
      explorerEl.innerHTML = `
        <div class="sport-explorer-header">
          <div class="sport-explorer-title">${typeTitle} <span class="muted" style="font-weight:500;">(${uniqueMain.length} กีฬา)</span></div>
        </div>
        <div class="sport-big-cards-grid">
          ${uniqueMain
            .map((u) => {
              const cnt = dateMatches.filter((m) => getSport(m.sportId).name === u.name).length;
              return `
              <button type="button" class="sport-big-card" data-daily-sport="${esc(u.name)}">
                <div>
                  <div class="sport-big-card-title">${esc(u.name)}</div>
                  <div class="sport-big-card-sub">${cnt} คู่</div>
                </div>
                <span class="sport-big-card-icon">${esc(u.icon)}</span>
              </button>`;
            })
            .join("")}
        </div>`;
    } else {
      const mainInfo = uniqueMain.find((u) => u.name === activeMain);
      const subSports = typeSports.filter((s) => s.name === activeMain);
      const mainMatches = dateMatches.filter((m) => getSport(m.sportId).name === activeMain);
      const availableGenders = ["ชาย", "หญิง", "ผสม"].filter((g) => subSports.some((s) => matchesSportGender(s, g)));
      const genderMeta = {
        ชาย: { label: "ประเภทชาย", icon: "👦", cls: "is-boy" },
        หญิง: { label: "ประเภทหญิง", icon: "👧", cls: "is-girl" },
        ผสม: { label: "ประเภทผสม / รวม", icon: "🤝", cls: "" },
      };

      if (dailyGender === "ALL" && availableGenders.length > 0) {
        explorerEl.innerHTML = `
          <div class="sport-explorer-header">
            <div class="sport-explorer-title">${esc(mainInfo?.icon || "🏅")} ${esc(activeMain)} <span class="muted">› เลือกเพศ</span></div>
            <button type="button" class="btn btn-outline btn-sm" data-daily-back="root" style="background:#fff;">← ทุกกีฬา</button>
          </div>
          <div class="sport-big-cards-grid">
            ${availableGenders
              .map((g) => {
                const gCnt = mainMatches.filter((m) => matchesSportGender(getSport(m.sportId), g)).length;
                const meta = genderMeta[g];
                return `
                <button type="button" class="sport-big-card ${meta.cls}" data-daily-gender="${g}">
                  <div>
                    <div class="sport-big-card-title">${meta.label}</div>
                    <div class="sport-big-card-sub">${gCnt} คู่</div>
                  </div>
                  <span class="sport-big-card-icon">${meta.icon}</span>
                </button>`;
              })
              .join("")}
          </div>`;
      } else {
        const genderSports = dailyGender === "ALL" ? subSports : subSports.filter((s) => matchesSportGender(s, dailyGender));
        const genderMatches = dailyGender === "ALL" ? mainMatches : mainMatches.filter((m) => matchesSportGender(getSport(m.sportId), dailyGender));
        const levels = [...new Set(genderSports.map((s) => extractSportLevel(s.category)).filter(Boolean))].sort((a, b) => {
          const wDiff = getSportLevelWeight(a) - getSportLevelWeight(b);
          return wDiff !== 0 ? wDiff : a.localeCompare(b, "th", { numeric: true });
        });
        if (state.schedDailyLevel && state.schedDailyLevel !== "ALL" && !levels.includes(state.schedDailyLevel)) {
          state.schedDailyLevel = "ALL";
        }
        const curLevel = state.schedDailyLevel || "ALL";
        const gText = genderMeta[dailyGender]?.label || "";
        explorerEl.innerHTML = `
          <div class="sport-explorer-header">
            <div class="sport-explorer-title">${esc(mainInfo?.icon || "🏅")} ${esc(activeMain)}${gText ? ` › ${gText}` : ""} <span class="muted">› เลือกระดับชั้น</span></div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${availableGenders.length > 0 ? `<button type="button" class="btn btn-outline btn-sm" data-daily-back="gender" style="background:#fff;">← เลือกเพศ</button>` : ""}
              <button type="button" class="btn btn-outline btn-sm" data-daily-back="root" style="background:#fff;">🏠 ทุกกีฬา</button>
            </div>
          </div>
          <div class="sport-big-cards-grid">
            <button type="button" class="sport-big-card ${curLevel === "ALL" ? "is-active" : ""}" data-daily-level="ALL">
              <div>
                <div class="sport-big-card-title">ทุกระดับชั้น</div>
                <div class="sport-big-card-sub">${genderMatches.length} คู่</div>
              </div>
              <span class="sport-big-card-icon">🎓</span>
            </button>
            ${levels
              .map((lv) => {
                const lvCnt = genderMatches.filter((m) => extractSportLevel(getSport(m.sportId).category) === lv).length;
                return `
                <button type="button" class="sport-big-card ${curLevel === lv ? "is-active" : ""}" data-daily-level="${esc(lv)}">
                  <div>
                    <div class="sport-big-card-title">${esc(lv)}</div>
                    <div class="sport-big-card-sub">${lvCnt} คู่</div>
                  </div>
                  <span class="sport-big-card-icon">🏷️</span>
                </button>`;
              })
              .join("")}
          </div>`;
      }
    }
  }

  const list = typeSports.filter((s) => {
    if (activeMain !== "ALL" && s.name !== activeMain) return false;
    if (activeLevel !== "ALL" && extractSportLevel(s.category) !== activeLevel) return false;
    if (!matchesSportGender(s, dailyGender)) return false;
    return true;
  });
  const groupedMain = [];
  const seenGrouped = new Set();
  list.forEach((s) => {
    if (s.name && !seenGrouped.has(s.name)) {
      seenGrouped.add(s.name);
      groupedMain.push({ name: s.name, icon: s.icon || "🏅" });
    }
  });
  const groupedHtml = groupedMain.length
    ? `<optgroup label="รวมชาย+หญิง / ตามตัวกรองด้านข้าง">${groupedMain
        .map((u) => `<option value="NAME::${esc(u.name)}">${esc(u.icon)} ${esc(u.name)} (รวมทุกเพศ)</option>`)
        .join("")}</optgroup>`
    : "";
  const specificHtml = list.length
    ? `<optgroup label="เจาะจงรุ่นย่อย">${list
        .map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`)
        .join("")}</optgroup>`
    : "";
  dailySchedSel.innerHTML =
    `<option value="ALL">🏅 ทุกชนิดกีฬา (${groupedMain.length} กีฬา)</option>` +
    groupedHtml +
    specificHtml;
  dailySchedSel.value = [...dailySchedSel.options].some((o) => o.value === prevDaily) ? prevDaily : "ALL";
}

function populateSchedStandingsSportOptions() {
  populateSortedLevelOptions(document.getElementById("schedLevelFilter"));
  const schedSel = document.getElementById("scheduleSportFilter");
  const explorerEl = document.getElementById("schedSportCardExplorer");
  if (!schedSel) return;

  const typeFilter = document.querySelector("#schedTypePills .pill-btn.active")?.dataset?.type || "TEAM";
  const levelFilter = document.getElementById("schedLevelFilter")?.value || "ALL";
  const genderFilter = document.getElementById("schedGenderFilter")?.value || "ALL";

  const typeSports = (state.sports || []).filter((s) => typeFilter === "ALL" || (s.sportType || "TEAM") === typeFilter);
  const uniqueMain = [];
  const seenNames = new Set();
  typeSports.forEach((s) => {
    if (s.name && !seenNames.has(s.name)) {
      seenNames.add(s.name);
      uniqueMain.push({ name: s.name, icon: s.icon || "🏅" });
    }
  });

  if (state.schedSelectedMainSport && state.schedSelectedMainSport !== "ALL" && !seenNames.has(state.schedSelectedMainSport)) {
    state.schedSelectedMainSport = "ALL";
  }
  const activeMain = state.schedSelectedMainSport || "ALL";

  if (explorerEl) {
    if (!uniqueMain.length) {
      explorerEl.innerHTML = `<div class="muted" style="text-align:center;font-size:0.84rem;padding:8px;">ยังไม่มีชนิดกีฬาในหมวดนี้</div>`;
    } else if (activeMain === "ALL") {
      const typeTitle = typeFilter === "TRACK" ? "🏃‍♂️ เลือกรายการกรีฑา" : typeFilter === "TEAM" ? "⚽ เลือกชนิดกีฬาประเภททีม" : "🏅 เลือกชนิดกีฬา";
      explorerEl.innerHTML = `
        <div class="sport-explorer-header">
          <div class="sport-explorer-title">${typeTitle} <span class="muted" style="font-weight:500;">(${uniqueMain.length} กีฬา)</span></div>
        </div>
        <div class="sport-big-cards-grid">
          ${uniqueMain
            .map((u) => {
              const cnt = (state.matches || []).filter((m) => getSport(m.sportId).name === u.name).length;
              return `
              <button type="button" class="sport-big-card" data-sched-sport="${esc(u.name)}">
                <div>
                  <div class="sport-big-card-title">${esc(u.name)}</div>
                  <div class="sport-big-card-sub">${cnt} คู่</div>
                </div>
                <span class="sport-big-card-icon">${esc(u.icon)}</span>
              </button>`;
            })
            .join("")}
        </div>`;
    } else {
      const mainInfo = uniqueMain.find((u) => u.name === activeMain);
      const subSports = typeSports.filter((s) => s.name === activeMain);
      const mainMatches = (state.matches || []).filter((m) => getSport(m.sportId).name === activeMain);
      const availableGenders = ["ชาย", "หญิง", "ผสม"].filter((g) => subSports.some((s) => matchesSportGender(s, g)));
      const genderMeta = {
        ชาย: { label: "ประเภทชาย", icon: "👦", cls: "is-boy" },
        หญิง: { label: "ประเภทหญิง", icon: "👧", cls: "is-girl" },
        ผสม: { label: "ประเภทผสม / รวม", icon: "🤝", cls: "" },
      };

      if (genderFilter === "ALL" && availableGenders.length > 0) {
        explorerEl.innerHTML = `
          <div class="sport-explorer-header">
            <div class="sport-explorer-title">${esc(mainInfo?.icon || "🏅")} ${esc(activeMain)} <span class="muted">› เลือกเพศ</span></div>
            <button type="button" class="btn btn-outline btn-sm" data-sched-back="root" style="background:#fff;">← ทุกกีฬา</button>
          </div>
          <div class="sport-big-cards-grid">
            ${availableGenders
              .map((g) => {
                const gCnt = mainMatches.filter((m) => matchesSportGender(getSport(m.sportId), g)).length;
                const meta = genderMeta[g];
                return `
                <button type="button" class="sport-big-card ${meta.cls}" data-sched-gender="${g}">
                  <div>
                    <div class="sport-big-card-title">${meta.label}</div>
                    <div class="sport-big-card-sub">${gCnt} คู่</div>
                  </div>
                  <span class="sport-big-card-icon">${meta.icon}</span>
                </button>`;
              })
              .join("")}
          </div>`;
      } else {
        const genderSports = genderFilter === "ALL" ? subSports : subSports.filter((s) => matchesSportGender(s, genderFilter));
        const genderMatches = genderFilter === "ALL" ? mainMatches : mainMatches.filter((m) => matchesSportGender(getSport(m.sportId), genderFilter));
        const levels = [...new Set(genderSports.map((s) => extractSportLevel(s.category)).filter(Boolean))].sort((a, b) => {
          const wDiff = getSportLevelWeight(a) - getSportLevelWeight(b);
          return wDiff !== 0 ? wDiff : a.localeCompare(b, "th", { numeric: true });
        });
        const gText = genderMeta[genderFilter]?.label || "";
        explorerEl.innerHTML = `
          <div class="sport-explorer-header">
            <div class="sport-explorer-title">${esc(mainInfo?.icon || "🏅")} ${esc(activeMain)}${gText ? ` › ${gText}` : ""} <span class="muted">› เลือกระดับชั้น</span></div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${availableGenders.length > 0 ? `<button type="button" class="btn btn-outline btn-sm" data-sched-back="gender" style="background:#fff;">← เลือกเพศ</button>` : ""}
              <button type="button" class="btn btn-outline btn-sm" data-sched-back="root" style="background:#fff;">🏠 ทุกกีฬา</button>
            </div>
          </div>
          <div class="sport-big-cards-grid">
            <button type="button" class="sport-big-card ${levelFilter === "ALL" ? "is-active" : ""}" data-sched-level="ALL">
              <div>
                <div class="sport-big-card-title">ทุกระดับชั้น</div>
                <div class="sport-big-card-sub">${genderMatches.length} คู่</div>
              </div>
              <span class="sport-big-card-icon">🎓</span>
            </button>
            ${levels
              .map((lv) => {
                const lvCnt = genderMatches.filter((m) => extractSportLevel(getSport(m.sportId).category) === lv).length;
                return `
                <button type="button" class="sport-big-card ${levelFilter === lv ? "is-active" : ""}" data-sched-level="${esc(lv)}">
                  <div>
                    <div class="sport-big-card-title">${esc(lv)}</div>
                    <div class="sport-big-card-sub">${lvCnt} คู่</div>
                  </div>
                  <span class="sport-big-card-icon">🏷️</span>
                </button>`;
              })
              .join("")}
          </div>`;
      }
    }
  }

  const finalSports = typeSports.filter((s) => {
    if (activeMain !== "ALL" && s.name !== activeMain) return false;
    if (levelFilter !== "ALL" && extractSportLevel(s.category) !== levelFilter) return false;
    if (!matchesSportGender(s, genderFilter)) return false;
    return true;
  });
  const prevSched = schedSel.value;
  if (!finalSports.length) {
    schedSel.innerHTML = `<option value="">-- ไม่พบกีฬาที่ตรงกับเงื่อนไข --</option>`;
  } else if (finalSports.length === 1) {
    const s = finalSports[0];
    schedSel.innerHTML = `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`;
  } else {
    schedSel.innerHTML =
      `<option value="ALL">📊 แสดงทั้งหมดตามตัวกรอง (${finalSports.length} รายการ)</option>` +
      finalSports.map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`).join("");
  }
  if (prevSched && [...schedSel.options].some((o) => o.value === prevSched)) {
    schedSel.value = prevSched;
  } else if (finalSports.length > 1) {
    schedSel.value = "ALL";
  }
}

function updateAthSelectedSportDisplay(preserveGender = false) {
  const athSel = document.getElementById("athSport");
  const iconEl = document.getElementById("athSelectedSportIcon");
  const titleEl = document.getElementById("athSelectedSportTitle");
  const subEl = document.getElementById("athSelectedSportSub");
  if (!athSel) return;
  const sp = (state.sports || []).find((s) => s.id === athSel.value);
  if (sp) {
    const cnt = getActiveSchoolAthletesForPortal().filter((a) => a.sportId === sp.id).length;
    if (iconEl) iconEl.textContent = sp.icon || "🏅";
    if (titleEl) titleEl.textContent = sp.name || "ไม่ระบุกีฬา";
    if (subEl) subEl.textContent = `${sp.category || ""}${cnt > 0 ? ` • ส่งแล้ว ${cnt} คน` : " • ยังไม่ส่งรายชื่อ"}`;
  } else {
    if (iconEl) iconEl.textContent = "🏅";
    if (titleEl) titleEl.textContent = "แตะเพื่อเลือกชนิดกีฬา";
    if (subEl) subEl.textContent = "เลือกชนิดกีฬา ➜ เพศ ➜ ระดับชั้น";
  }
  if (typeof syncAthGenderRequirement === "function") {
    syncAthGenderRequirement(athSel.value, "athGender", "athGenderReqTag", "athSportMixedHint", preserveGender);
  }
}

function renderAthSportPickerExplorer() {
  const explorerEl = document.getElementById("athSportPickerExplorer");
  if (!explorerEl) return;
  const typeFilter = document.querySelector("#athTypePills .pill-btn.active")?.dataset?.type || "ALL";
  const searchQ = (document.getElementById("athSportPickerSearch")?.value || "").trim().toLowerCase();
  const currentSportId = document.getElementById("athSport")?.value || "";
  const currentSportObj = (state.sports || []).find((s) => s.id === currentSportId);
  const schoolAthletes = getActiveSchoolAthletesForPortal();

  const typeSports = (state.sports || []).filter((s) => {
    const sType = s.sportType || "TEAM";
    return typeFilter === "ALL" || sType === typeFilter;
  });

  if (searchQ) {
    const matched = typeSports
      .filter((s) => `${s.name || ""} ${s.category || ""}`.toLowerCase().includes(searchQ))
      .sort((a, b) => {
        const nDiff = (a.name || "").localeCompare(b.name || "", "th", { numeric: true });
        if (nDiff !== 0) return nDiff;
        const wDiff = getSportLevelWeight(extractSportLevel(a.category)) - getSportLevelWeight(extractSportLevel(b.category));
        return wDiff !== 0 ? wDiff : (a.category || "").localeCompare(b.category || "", "th", { numeric: true });
      });
    explorerEl.innerHTML = matched.length
      ? `
        <div class="sport-explorer-header">
          <div class="sport-explorer-title">🔍 ผลการค้นหา "${esc(searchQ)}" (${matched.length} รุ่น)</div>
        </div>
        <div class="sport-big-cards-grid">
          ${matched
            .map((s) => {
              const athCnt = schoolAthletes.filter((a) => a.sportId === s.id).length;
              return `
              <button type="button" class="sport-big-card ${s.id === currentSportId ? "is-active" : ""}" data-athpick-sportid="${esc(s.id)}">
                <div>
                  <div class="sport-big-card-title">${esc(s.name)}</div>
                  <div class="sport-big-card-sub">${esc(s.category)}${athCnt > 0 ? ` • ส่งแล้ว ${athCnt} คน` : ""}</div>
                </div>
                <span class="sport-big-card-icon">${esc(s.icon || "🏅")}</span>
              </button>`;
            })
            .join("")}
        </div>`
      : `<div class="empty-state">ไม่พบชนิดกีฬาที่ตรงกับ "${esc(searchQ)}"</div>`;
    return;
  }

  const uniqueMain = [];
  const seenNames = new Set();
  typeSports.forEach((s) => {
    if (s.name && !seenNames.has(s.name)) {
      seenNames.add(s.name);
      uniqueMain.push({ name: s.name, icon: s.icon || "🏅" });
    }
  });
  uniqueMain.sort((a, b) => a.name.localeCompare(b.name, "th", { numeric: true }));

  if (!state.athPickerMainSport) state.athPickerMainSport = "ALL";
  if (!state.athPickerGender) state.athPickerGender = "ALL";
  if (state.athPickerMainSport !== "ALL" && !uniqueMain.some((u) => u.name === state.athPickerMainSport)) {
    state.athPickerMainSport = "ALL";
    state.athPickerGender = "ALL";
  }

  const activeMain = state.athPickerMainSport;
  const activeGender = state.athPickerGender;

  if (activeMain === "ALL") {
    explorerEl.innerHTML = uniqueMain.length
      ? `
        <div class="sport-explorer-header">
          <div class="sport-explorer-title">1️⃣ เลือกชนิดกีฬา</div>
          <span class="muted" style="font-size:0.78rem;">แตะการ์ดกีฬาเพื่อเลือกเพศและระดับชั้น</span>
        </div>
        <div class="sport-big-cards-grid">
          ${uniqueMain
            .map((u) => {
              const subCnt = typeSports.filter((s) => s.name === u.name).length;
              const athCnt = schoolAthletes.filter((a) => getSport(a.sportId).name === u.name).length;
              const isCur = currentSportObj?.name === u.name;
              return `
              <button type="button" class="sport-big-card ${isCur ? "is-active" : ""}" data-athpick-sport="${esc(u.name)}">
                <div>
                  <div class="sport-big-card-title">${esc(u.name)}</div>
                  <div class="sport-big-card-sub">${subCnt} รุ่น${athCnt > 0 ? ` • ส่งแล้ว ${athCnt} คน` : ""}</div>
                </div>
                <span class="sport-big-card-icon">${esc(u.icon)}</span>
              </button>`;
            })
            .join("")}
        </div>`
      : `<div class="empty-state">ยังไม่มีชนิดกีฬาในหมวดนี้</div>`;
    return;
  }

  const mainInfo = uniqueMain.find((u) => u.name === activeMain);
  const subSports = typeSports.filter((s) => s.name === activeMain);
  const mainAthletes = schoolAthletes.filter((a) => getSport(a.sportId).name === activeMain);
  const availableGenders = ["ชาย", "หญิง", "ผสม"].filter((g) => subSports.some((s) => matchesSportGender(s, g)));
  const genderMeta = {
    ชาย: { label: "ประเภทชาย", icon: "👦", cls: "is-boy" },
    หญิง: { label: "ประเภทหญิง", icon: "👧", cls: "is-girl" },
    ผสม: { label: "ประเภทผสม / รวม", icon: "🤝", cls: "" },
  };

  if (activeGender === "ALL" && availableGenders.length > 1) {
    explorerEl.innerHTML = `
      <div class="sport-explorer-header">
        <div class="sport-explorer-title">2️⃣ ${esc(mainInfo?.icon || "🏅")} ${esc(activeMain)} <span class="muted">› เลือกเพศ</span></div>
        <button type="button" class="btn btn-outline btn-sm" data-athpick-back="root" style="background:#fff;">← ทุกกีฬา</button>
      </div>
      <div class="sport-big-cards-grid">
        ${availableGenders
          .map((g) => {
            const gSportsCnt = subSports.filter((s) => matchesSportGender(s, g)).length;
            const gAthCnt = mainAthletes.filter((a) => matchesSportGender(getSport(a.sportId), g)).length;
            const meta = genderMeta[g];
            return `
            <button type="button" class="sport-big-card ${meta.cls}" data-athpick-gender="${g}">
              <div>
                <div class="sport-big-card-title">${meta.label}</div>
                <div class="sport-big-card-sub">${gSportsCnt} รุ่น${gAthCnt > 0 ? ` • ส่งแล้ว ${gAthCnt} คน` : ""}</div>
              </div>
              <span class="sport-big-card-icon">${meta.icon}</span>
            </button>`;
          })
          .join("")}
      </div>`;
    return;
  }

  const effGender = activeGender !== "ALL" ? activeGender : availableGenders.length === 1 ? availableGenders[0] : "ALL";
  const levelSports = (effGender === "ALL" ? subSports : subSports.filter((s) => matchesSportGender(s, effGender))).sort((a, b) => {
    const wDiff = getSportLevelWeight(extractSportLevel(a.category)) - getSportLevelWeight(extractSportLevel(b.category));
    return wDiff !== 0 ? wDiff : (a.category || "").localeCompare(b.category || "", "th", { numeric: true });
  });
  const gText = genderMeta[effGender]?.label || "";

  explorerEl.innerHTML = `
    <div class="sport-explorer-header">
      <div class="sport-explorer-title">3️⃣ ${esc(mainInfo?.icon || "🏅")} ${esc(activeMain)}${gText ? ` › ${gText}` : ""} <span class="muted">› เลือกระดับชั้น</span></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        ${availableGenders.length > 1 ? `<button type="button" class="btn btn-outline btn-sm" data-athpick-back="gender" style="background:#fff;">← เลือกเพศ</button>` : ""}
        <button type="button" class="btn btn-outline btn-sm" data-athpick-back="root" style="background:#fff;">🏠 ทุกกีฬา</button>
      </div>
    </div>
    <div class="sport-big-cards-grid">
      ${levelSports
        .map((s) => {
          const lv = extractSportLevel(s.category) || s.category || "ทั่วไป";
          const athCnt = schoolAthletes.filter((a) => a.sportId === s.id).length;
          return `
          <button type="button" class="sport-big-card ${s.id === currentSportId ? "is-active" : ""}" data-athpick-sportid="${esc(s.id)}">
            <div>
              <div class="sport-big-card-title">${esc(lv)}</div>
              <div class="sport-big-card-sub">${esc(s.category)}${athCnt > 0 ? ` • ส่งแล้ว ${athCnt} คน` : " • แตะเพื่อเลือก"}</div>
            </div>
            <span class="sport-big-card-icon">🏷️</span>
          </button>`;
        })
        .join("")}
    </div>`;
}

function populateAthSportOptions() {
  const athSel = document.getElementById("athSport");
  if (!athSel) return;
  const prevAth = athSel.value;
  const list = [...(state.sports || [])].sort((a, b) => {
    const nDiff = (a.name || "").localeCompare(b.name || "", "th", { numeric: true });
    if (nDiff !== 0) return nDiff;
    const wDiff = getSportLevelWeight(extractSportLevel(a.category)) - getSportLevelWeight(extractSportLevel(b.category));
    return wDiff !== 0 ? wDiff : (a.category || "").localeCompare(b.category || "", "th", { numeric: true });
  });
  athSel.innerHTML = list.length
    ? list.map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`).join("")
    : `<option value="">-- ยังไม่มีชนิดกีฬา --</option>`;
  if (prevAth && [...athSel.options].some((o) => o.value === prevAth)) {
    athSel.value = prevAth;
  }
  updateAthSelectedSportDisplay(true);
  if (!document.getElementById("athSportPickerModal")?.classList.contains("hidden")) {
    renderAthSportPickerExplorer();
  }
}

function populateAdmMatchSportOptions() {
  populateSortedLevelOptions(document.getElementById("admMatchLevelFilter"));
  const admSport = document.getElementById("admMatchSport");
  if (!admSport) return;
  const typeFilter = document.querySelector("#admMatchTypePills .pill-btn.active")?.dataset?.type || "ALL";
  const levelFilter = document.getElementById("admMatchLevelFilter")?.value || "ALL";
  const genderFilter = document.getElementById("admMatchGenderFilter")?.value || "ALL";
  const prevAdm = admSport.value;
  const list = (state.sports || []).filter((s) => {
    const sType = s.sportType || "TEAM";
    if (typeFilter !== "ALL" && sType !== typeFilter) return false;
    if (levelFilter !== "ALL" && extractSportLevel(s.category) !== levelFilter) return false;
    if (!matchesSportGender(s, genderFilter)) return false;
    return true;
  });
  admSport.innerHTML = list.length
    ? list.map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`).join("")
    : `<option value="">-- ไม่พบชนิดกีฬาที่ตรงเงื่อนไข --</option>`;
  if (prevAdm && [...admSport.options].some((o) => o.value === prevAdm)) {
    admSport.value = prevAdm;
  }
  if (admSport.value) refreshStageOptionsForSport(admSport.value);
}

function populateDropdowns() {
  populateLiveSportOptions();
  populateSchedStandingsSportOptions();
  populateDailySchedSportOptions();
  populateAthSportOptions();
  populateRefSportFilterOptions();

  const scCoordSel = document.getElementById("scCoordSport");
  if (scCoordSel) {
    const prevSc = scCoordSel.value;
    const hasTrack = (state.sports || []).some((s) => (s.sportType || "TEAM") === "TRACK");
    const uniqueMainSports = [];
    const seenNames = new Set();
    (state.sports || []).forEach((s) => {
      if (s.name && !seenNames.has(s.name)) {
        seenNames.add(s.name);
        uniqueMainSports.push({ name: s.name, icon: s.icon || "🏅" });
      }
    });
    scCoordSel.innerHTML =
      (hasTrack ? `<option value="TRACK_ALL">🏃‍♂️ กรีฑา (ทุกรายการวิ่ง)</option>` : "") +
      uniqueMainSports.map((s) => `<option value="${esc(s.name)}">${esc(s.icon)} ${esc(s.name)}</option>`).join("");
    if (prevSc && [...scCoordSel.options].some((o) => o.value === prevSc)) scCoordSel.value = prevSc;
  }

  populateSortedLevelOptions(document.getElementById("scCoordLevel"), "🌟 ทุกระดับชั้น / ทุกรุ่น");

  const contactSportSel = document.getElementById("contactSportFilter");
  if (contactSportSel) {
    const prevCt = contactSportSel.value || "ALL";
    contactSportSel.innerHTML =
      `<option value="ALL">ทุกชนิดกีฬา</option>` +
      state.sports.map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`).join("");
    if ([...contactSportSel.options].some((o) => o.value === prevCt)) contactSportSel.value = prevCt;
  }

  populateAdmMatchSportOptions();

  renderMatchTeamSelects();

  const schoolLoginSel = document.getElementById("schoolLoginSelect");
  if (schoolLoginSel) {
    const prevSchoolLogin = schoolLoginSel.value;
    schoolLoginSel.innerHTML =
      `<option value="">-- เลือกชื่อโรงเรียนของคุณ --</option>` +
      state.schools.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join("");
    if (prevSchoolLogin && [...schoolLoginSel.options].some((o) => o.value === prevSchoolLogin)) {
      schoolLoginSel.value = prevSchoolLogin;
    }
  }

  const refLoginSel = document.getElementById("refLoginSelect");
  if (refLoginSel) {
    const prevRefLogin = refLoginSel.value;
    refLoginSel.innerHTML =
      `<option value="">-- เลือกชื่อกรรมการ --</option>` +
      state.referees.map((r) => `<option value="${r.id}">${esc(r.name)}${r.specialty ? ` (${esc(r.specialty)})` : ""}</option>`).join("");
    if (prevRefLogin && [...refLoginSel.options].some((o) => o.value === prevRefLogin)) {
      refLoginSel.value = prevRefLogin;
    }
  }

  document.getElementById("admMatchRef").innerHTML =
    `<option value="">-- ไม่ระบุ --</option>` +
    state.referees.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join("");
}

function renderAllPublicViews() {
  renderLiveTab();
  renderScheduleTab();
  populateCertOptions();
  renderContactsTab();
  if (typeof renderTvBoardIfOpen === "function") renderTvBoardIfOpen();
}

// ==================== 1. LIVE TAB ====================
function formatShortThaiDate(dateStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr || "";
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("th-TH", { day: "numeric", month: "short" });
}

function getInitialRefFilterState() {
  try {
    const raw = localStorage.getItem("sportscore_ref_filters_v1");
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        type: parsed.type || "ALL",
        mainSport: parsed.mainSport || "ALL",
        level: parsed.level || "ALL",
        gender: parsed.gender || "ALL",
        status: parsed.status || "ACTIVE",
        onlyMine: Boolean(parsed.onlyMine),
      };
    }
  } catch (_) {}
  return { type: "ALL", mainSport: "ALL", level: "ALL", gender: "ALL", status: "ACTIVE", onlyMine: false };
}

const refSavedFilters = getInitialRefFilterState();

window.setLiveStatusQuickFilter = (nextStatus, resetDate = false) => {
  const sel = document.getElementById("liveStatusFilter");
  if (!sel) return;
  if (nextStatus === "ALL") {
    sel.value = "ALL";
    const spSel = document.getElementById("liveSportFilter");
    const genSel = document.getElementById("liveGenderFilter");
    const qEl = document.getElementById("liveSearchInput");
    if (genSel) genSel.value = "ALL";
    if (spSel) spSel.value = "ALL";
    if (qEl) qEl.value = "";
    state.liveSelectedSchoolId = "ALL";
    state.liveSelectedMainSport = "ALL";
    state.liveSelectedLevel = "ALL";
    if (resetDate) state.liveSelectedDate = "ALL";
    populateLiveSportOptions();
  } else {
    sel.value = sel.value === nextStatus ? "ALL" : nextStatus;
  }
  renderLiveTab();
};

function matchInvolvesSchool(m, schoolId) {
  if (!schoolId || schoolId === "ALL") return true;
  if (m.matchType === "TRACK") {
    return (m.lanes || []).some((l) => l.schoolId === schoolId);
  }
  return m.schoolAId === schoolId || m.schoolBId === schoolId;
}

function getLocalTodayISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function renderLiveDatePills() {
  const container = document.getElementById("liveDatePills");
  if (!container) return;
  const dates = [...new Set((state.matches || []).map((m) => m.matchDate).filter(Boolean))].sort();
  const todayStr = getLocalTodayISO();
  if (state.liveSelectedDate === undefined || state.liveSelectedDate === null) {
    state.liveSelectedDate = dates.includes(todayStr) ? todayStr : "ALL";
  } else if (state.liveSelectedDate !== "ALL" && !dates.includes(state.liveSelectedDate)) {
    state.liveSelectedDate = "ALL";
  }
  if (!dates.length) {
    container.innerHTML = "";
    return;
  }
  container.innerHTML =
    `<button type="button" class="pill-btn ${state.liveSelectedDate === "ALL" ? "active" : ""}" data-date="ALL">ทุกวัน</button>` +
    dates
      .map((d) => {
        const label = d === todayStr ? `${formatShortThaiDate(d)} (วันนี้)` : formatShortThaiDate(d);
        return `<button type="button" class="pill-btn ${state.liveSelectedDate === d ? "active" : ""}" data-date="${esc(d)}">${esc(label)}</button>`;
      })
      .join("");
}

window.openLiveSchoolPicker = () => {
  const modal = document.getElementById("liveSchoolPickerModal");
  if (!modal) return;
  const searchEl = document.getElementById("liveSchoolPickerSearch");
  if (searchEl) searchEl.value = "";
  renderLiveSchoolPickerList();
  modal.classList.remove("hidden");
  if (!window.matchMedia?.("(pointer: coarse)")?.matches) {
    searchEl?.focus();
  }
};

function renderLiveSchoolPickerList() {
  const listEl = document.getElementById("liveSchoolPickerList");
  if (!listEl) return;
  const q = (document.getElementById("liveSchoolPickerSearch")?.value || "").trim().toLowerCase();
  const schools = (state.schools || []).filter((s) => {
    if (!q) return true;
    return `${s.name || ""} ${s.shortName || ""}`.toLowerCase().includes(q);
  });
  const activeId = state.liveSelectedSchoolId || "ALL";
  listEl.innerHTML = schools.length
    ? schools
        .map(
          (s) => `
      <button type="button" class="btn ${activeId === s.id ? "btn-primary" : "btn-outline"} btn-sm" style="justify-content:flex-start;text-align:left;padding:9px 10px;" onclick="selectLiveSchoolFilter('${esc(s.id)}')">
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">🏫 <strong>${esc(s.shortName || s.name)}</strong>${s.shortName && s.name !== s.shortName ? ` <span style="opacity:0.75;font-weight:400;">(${esc(s.name)})</span>` : ""}</span>
      </button>`
        )
        .join("")
    : `<div class="empty-state" style="grid-column:1/-1;">ไม่พบโรงเรียนที่ค้นหา</div>`;
}

window.selectLiveSchoolFilter = (schoolId) => {
  state.liveSelectedSchoolId = schoolId || "ALL";
  document.getElementById("liveSchoolPickerModal")?.classList.add("hidden");
  renderLiveTab();
};

document.getElementById("liveDatePills")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".pill-btn");
  if (!btn) return;
  state.liveSelectedDate = btn.dataset.date || "ALL";
  renderLiveTab();
});

document.getElementById("liveSchoolPickerCloseBtn")?.addEventListener("click", () => {
  document.getElementById("liveSchoolPickerModal")?.classList.add("hidden");
});
document.getElementById("liveSchoolPickerModal")?.addEventListener("click", (e) => {
  if (e.target.id === "liveSchoolPickerModal") e.target.classList.add("hidden");
});
document.getElementById("liveSchoolPickerSearch")?.addEventListener("input", renderLiveSchoolPickerList);
document.getElementById("liveSchoolPickerShowAllBtn")?.addEventListener("click", () => window.selectLiveSchoolFilter("ALL"));

function renderSportCategoryBadge(sp) {
  const cat = sp?.category || "";
  if (!cat) return "";
  const full = `${cat} ${sp?.name || ""}`;
  const isMixed = full.includes("ชาย-หญิง") || full.includes("ผสม") || full.includes("รวม");
  if (full.includes("ชาย") && !isMixed) {
    return `<span class="badge" style="background:#dbeafe;color:#1e40af;font-size:0.74rem;">👦 ${esc(cat)}</span>`;
  }
  if (full.includes("หญิง") && !isMixed) {
    return `<span class="badge" style="background:#fce7f3;color:#9d174d;font-size:0.74rem;">👧 ${esc(cat)}</span>`;
  }
  return `<span class="badge" style="background:#f1f5f9;color:#334155;font-size:0.74rem;">🎓 ${esc(cat)}</span>`;
}

function renderLiveSportDrilldownPills(dateAndSchoolMatches) {
  const explorerEl = document.getElementById("liveSportCardExplorer");
  if (!explorerEl) return;

  const liveType = document.querySelector("#liveTypePills .pill-btn.active")?.dataset?.type || "ALL";
  const typeSports = (state.sports || []).filter((s) => liveType === "ALL" || (s.sportType || "TEAM") === liveType);

  const uniqueMain = [];
  const seenNames = new Set();
  typeSports.forEach((s) => {
    if (s.name && !seenNames.has(s.name)) {
      seenNames.add(s.name);
      uniqueMain.push({ name: s.name, icon: s.icon || "🏅" });
    }
  });

  if (state.liveSelectedMainSport && state.liveSelectedMainSport !== "ALL" && !seenNames.has(state.liveSelectedMainSport)) {
    state.liveSelectedMainSport = "ALL";
    state.liveSelectedLevel = "ALL";
  }
  const activeMain = state.liveSelectedMainSport || "ALL";

  if (!uniqueMain.length) {
    explorerEl.innerHTML = `<div class="muted" style="text-align:center;font-size:0.85rem;padding:8px;">ยังไม่มีชนิดกีฬาในหมวดนี้</div>`;
    return;
  }

  // STEP 1: Choose Main Sport (Big Cards)
  if (activeMain === "ALL") {
    const typeTitle = liveType === "TRACK" ? "🏃‍♂️ เลือกรายการกรีฑา" : liveType === "TEAM" ? "⚽ เลือกชนิดกีฬาประเภททีม" : "🏅 เลือกชนิดกีฬาที่ต้องการดู";
    explorerEl.innerHTML = `
      <div class="sport-explorer-header">
        <div class="sport-explorer-title">${typeTitle} <span class="muted" style="font-weight:500;">(${uniqueMain.length} กีฬา)</span></div>
      </div>
      <div class="sport-big-cards-grid">
        ${uniqueMain
          .map((u) => {
            const spMatches = dateAndSchoolMatches.filter((m) => getSport(m.sportId).name === u.name);
            const cnt = spMatches.length;
            const liveCnt = spMatches.filter((m) => m.status === "LIVE").length;
            return `
            <button type="button" class="sport-big-card" data-drill-sport="${esc(u.name)}">
              <div>
                <div class="sport-big-card-title">${esc(u.name)}</div>
                <div class="sport-big-card-sub">${liveCnt > 0 ? `<span style="color:#dc2626;">🔴 แข่งสด ${liveCnt}</span> • ` : ""}${cnt} คู่</div>
              </div>
              <span class="sport-big-card-icon">${esc(u.icon)}</span>
            </button>`;
          })
          .join("")}
      </div>`;
    return;
  }

  const mainInfo = uniqueMain.find((u) => u.name === activeMain);
  const subSports = typeSports.filter((s) => s.name === activeMain);
  const mainMatches = dateAndSchoolMatches.filter((m) => getSport(m.sportId).name === activeMain);
  const curGender = document.getElementById("liveGenderFilter")?.value || "ALL";
  const availableGenders = ["ชาย", "หญิง", "ผสม"].filter((g) => subSports.some((s) => matchesSportGender(s, g)));
  const genderMeta = {
    ชาย: { label: "ประเภทชาย", icon: "👦", cls: "is-boy" },
    หญิง: { label: "ประเภทหญิง", icon: "👧", cls: "is-girl" },
    ผสม: { label: "ประเภทผสม / รวม", icon: "🤝", cls: "" },
  };

  // STEP 2: Choose Gender (Big Cards)
  if (curGender === "ALL" && availableGenders.length > 0) {
    explorerEl.innerHTML = `
      <div class="sport-explorer-header">
        <div class="sport-explorer-title">${esc(mainInfo?.icon || "🏅")} ${esc(activeMain)} <span class="muted">› เลือกประเภทเพศ</span></div>
        <button type="button" class="btn btn-outline btn-sm" data-drill-back="root" style="background:#fff;">← กลับหน้ากีฬาทั้งหมด</button>
      </div>
      <div class="sport-big-cards-grid">
        ${availableGenders
          .map((g) => {
            const gMatches = mainMatches.filter((m) => matchesSportGender(getSport(m.sportId), g));
            const liveCnt = gMatches.filter((m) => m.status === "LIVE").length;
            const meta = genderMeta[g];
            return `
            <button type="button" class="sport-big-card ${meta.cls}" data-drill-gender="${g}">
              <div>
                <div class="sport-big-card-title">${meta.label}</div>
                <div class="sport-big-card-sub">${liveCnt > 0 ? `<span style="color:#dc2626;">🔴 สด ${liveCnt}</span> • ` : ""}${gMatches.length} คู่</div>
              </div>
              <span class="sport-big-card-icon">${meta.icon}</span>
            </button>`;
          })
          .join("")}
      </div>`;
    return;
  }

  // STEP 3: Choose Grade Level (Big Cards)
  const genderSports = curGender === "ALL" ? subSports : subSports.filter((s) => matchesSportGender(s, curGender));
  const genderMatches = curGender === "ALL" ? mainMatches : mainMatches.filter((m) => matchesSportGender(getSport(m.sportId), curGender));
  const levels = [...new Set(genderSports.map((s) => extractSportLevel(s.category)).filter(Boolean))].sort((a, b) => {
    const wDiff = getSportLevelWeight(a) - getSportLevelWeight(b);
    return wDiff !== 0 ? wDiff : a.localeCompare(b, "th", { numeric: true });
  });
  if (state.liveSelectedLevel && state.liveSelectedLevel !== "ALL" && !levels.includes(state.liveSelectedLevel)) {
    state.liveSelectedLevel = "ALL";
  }
  const curLevel = state.liveSelectedLevel || "ALL";
  const gText = genderMeta[curGender]?.label || "";

  explorerEl.innerHTML = `
    <div class="sport-explorer-header">
      <div class="sport-explorer-title">${esc(mainInfo?.icon || "🏅")} ${esc(activeMain)}${gText ? ` › ${gText}` : ""} <span class="muted">› เลือกระดับชั้น</span></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        ${availableGenders.length > 0 ? `<button type="button" class="btn btn-outline btn-sm" data-drill-back="gender" style="background:#fff;">← เลือกเพศ</button>` : ""}
        <button type="button" class="btn btn-outline btn-sm" data-drill-back="root" style="background:#fff;">🏠 ทุกกีฬา</button>
      </div>
    </div>
    <div class="sport-big-cards-grid">
      <button type="button" class="sport-big-card ${curLevel === "ALL" ? "is-active" : ""}" data-drill-level="ALL">
        <div>
          <div class="sport-big-card-title">ทุกระดับชั้น</div>
          <div class="sport-big-card-sub">${genderMatches.length} คู่</div>
        </div>
        <span class="sport-big-card-icon">🎓</span>
      </button>
      ${levels
        .map((lv) => {
          const lvMatches = genderMatches.filter((m) => extractSportLevel(getSport(m.sportId).category) === lv);
          const liveCnt = lvMatches.filter((m) => m.status === "LIVE").length;
          return `
          <button type="button" class="sport-big-card ${curLevel === lv ? "is-active" : ""}" data-drill-level="${esc(lv)}">
            <div>
              <div class="sport-big-card-title">${esc(lv)}</div>
              <div class="sport-big-card-sub">${liveCnt > 0 ? `<span style="color:#dc2626;">🔴 สด ${liveCnt}</span> • ` : ""}${lvMatches.length} คู่</div>
            </div>
            <span class="sport-big-card-icon">🏷️</span>
          </button>`;
        })
        .join("")}
    </div>`;
}

function normalizeVenueKey(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  return s
    .replace(/สนามที่\s*/g, "สนาม ")
    .replace(/[()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function populateVenueFilterSelect(selectEl, allLabel = "📍 ทุกสนาม") {
  if (!selectEl) return;
  const prev = selectEl.value || "ALL";
  const venueMap = new Map();
  (state.matches || []).forEach((m) => {
    const key = normalizeVenueKey(m.venue);
    if (!key || venueMap.has(key)) return;
    venueMap.set(key, key);
  });
  const sorted = [...venueMap.keys()].sort((a, b) => a.localeCompare(b, "th", { numeric: true }));
  selectEl.innerHTML =
    `<option value="ALL">${allLabel}</option>` +
    sorted.map((v) => `<option value="${esc(v)}">📍 ${esc(v)}</option>`).join("");
  selectEl.value = venueMap.has(prev) ? prev : "ALL";
}

function populateSchedDailySchoolOptions() {
  const sel = document.getElementById("schedDailySchoolFilter");
  if (!sel) return;
  const prev = sel.value || "ALL";
  const sorted = [...(state.schools || [])].sort((a, b) =>
    (a.shortName || a.name || "").localeCompare(b.shortName || b.name || "", "th")
  );
  sel.innerHTML =
    `<option value="ALL">🏫 ทุกโรงเรียน (ทีมที่แข่ง)</option>` +
    sorted
      .map((s) => `<option value="${esc(s.id)}">🏫 ${esc(s.shortName || s.name)}</option>`)
      .join("");
  sel.value = sorted.some((s) => s.id === prev) ? prev : "ALL";
}

function renderLiveTab() {
  renderLiveDatePills();
  populateVenueFilterSelect(document.getElementById("liveVenueFilter"), "📍 ทุกสนาม");
  const sportFilter = document.getElementById("liveSportFilter").value;
  const genderFilter = document.getElementById("liveGenderFilter")?.value || "ALL";
  const statusFilter = document.getElementById("liveStatusFilter").value;
  const venueFilter = document.getElementById("liveVenueFilter")?.value || "ALL";
  const searchQuery = (document.getElementById("liveSearchInput")?.value || "").trim().toLowerCase();
  const selectedDate = state.liveSelectedDate || "ALL";
  const selectedSchoolId = state.liveSelectedSchoolId || "ALL";
  const selectedSchool = selectedSchoolId !== "ALL" ? getSchool(selectedSchoolId) : null;

  const dateAndSchoolMatches = state.matches.filter((m) => {
    if (selectedDate !== "ALL" && m.matchDate !== selectedDate) return false;
    if (!matchInvolvesSchool(m, selectedSchoolId)) return false;
    return true;
  });

  renderLiveSportDrilldownPills(dateAndSchoolMatches);
  const mainSportFilter = state.liveSelectedMainSport || "ALL";
  const levelFilter = state.liveSelectedLevel || "ALL";

  const liveCount = dateAndSchoolMatches.filter((m) => m.status === "LIVE").length;
  const upcomingCount = dateAndSchoolMatches.filter((m) => m.status === "UPCOMING").length;
  const finishedCount = dateAndSchoolMatches.filter((m) => m.status === "FINISHED").length;

  document.getElementById("liveStatsBar").innerHTML = `
    <div class="stat-card stat-card--live is-clickable ${statusFilter === "LIVE" ? "is-active" : ""}" onclick="setLiveStatusQuickFilter('LIVE')" title="แตะเพื่อกรองเฉพาะคู่ที่กำลังแข่งสด">
      <div style="min-width:0;"><div class="stat-lbl">กำลังแข่ง LIVE</div><div class="stat-val" style="color:var(--danger);">${liveCount}</div></div>
      <span class="stat-icon-badge" aria-hidden="true"><svg class="ui-icon"><use href="#ic-live"/></svg></span>
    </div>
    <div class="stat-card stat-card--upcoming is-clickable ${statusFilter === "UPCOMING" ? "is-active" : ""}" onclick="setLiveStatusQuickFilter('UPCOMING')" title="แตะเพื่อกรองเฉพาะคู่ที่รอแข่งขัน">
      <div style="min-width:0;"><div class="stat-lbl">รอแข่งขัน</div><div class="stat-val" style="color:var(--warning);">${upcomingCount}</div></div>
      <span class="stat-icon-badge" aria-hidden="true"><svg class="ui-icon"><use href="#ic-clock"/></svg></span>
    </div>
    <div class="stat-card stat-card--finished is-clickable ${statusFilter === "FINISHED" ? "is-active" : ""}" onclick="setLiveStatusQuickFilter('FINISHED')" title="แตะเพื่อกรองเฉพาะคู่ที่แข่งจบแล้ว">
      <div style="min-width:0;"><div class="stat-lbl">จบการแข่งขัน</div><div class="stat-val" style="color:var(--success);">${finishedCount}</div></div>
      <span class="stat-icon-badge" aria-hidden="true"><svg class="ui-icon"><use href="#ic-check"/></svg></span>
    </div>
    <div class="stat-card stat-card--all is-clickable ${selectedSchool ? "is-active" : ""}" onclick="openLiveSchoolPicker()" title="แตะเพื่อเลือกดูเฉพาะโรงเรียนที่ต้องการ">
      <div style="min-width:0;"><div class="stat-lbl">${selectedSchool ? "กรองโรงเรียน (แตะเปลี่ยน)" : "โรงเรียนทั้งหมด"}</div><div class="stat-val" style="${selectedSchool ? "font-size:1rem;color:var(--primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" : ""}">${selectedSchool ? esc(selectedSchool.shortName || selectedSchool.name) : state.schools.length}</div></div>
      <span class="stat-icon-badge" aria-hidden="true"><svg class="ui-icon"><use href="#ic-users"/></svg></span>
    </div>
  `;

  const statusOrder = { LIVE: 0, UPCOMING: 1, FINISHED: 2 };
  const liveType = document.querySelector("#liveTypePills .pill-btn.active")?.dataset?.type || "ALL";
  const filtered = dateAndSchoolMatches
    .filter((m) => {
      const sp = getSport(m.sportId);
      const mType = m.matchType || sp.sportType || "TEAM";
      if (liveType !== "ALL" && mType !== liveType) return false;
      if (mainSportFilter !== "ALL" && sp.name !== mainSportFilter) return false;
      if (levelFilter !== "ALL" && extractSportLevel(sp.category) !== levelFilter) return false;
      if (!matchesSportGender(sp, genderFilter)) return false;
      if (sportFilter !== "ALL" && m.sportId !== sportFilter) return false;
      if (statusFilter !== "ALL" && m.status !== statusFilter) return false;
      if (venueFilter !== "ALL" && normalizeVenueKey(m.venue) !== venueFilter) return false;
      if (searchQuery) {
        const sp = getSport(m.sportId);
        const scA = m.schoolAId ? getSchool(m.schoolAId) : null;
        const scB = m.schoolBId ? getSchool(m.schoolBId) : null;
        const laneText =
          m.matchType === "TRACK"
            ? (m.lanes || [])
                .map((l) => {
                  const sc = l.schoolId ? getSchool(l.schoolId) : null;
                  return `${sc?.name || ""} ${sc?.shortName || ""} ${l.athleteName || ""}`;
                })
                .join(" ")
            : "";
        const hay = `${teamLabel(m, "A")} ${teamLabel(m, "B")} ${scA?.name || ""} ${scB?.name || ""} ${sp.name || ""} ${sp.category || ""} ${m.stage || ""} ${m.matchTime || ""} ${laneText}`.toLowerCase();
        if (!hay.includes(searchQuery)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const ra = statusOrder[a.status] ?? 9;
      const rb = statusOrder[b.status] ?? 9;
      if (ra !== rb) return ra - rb;
      return `${a.matchDate || ""} ${a.matchTime || ""}`.localeCompare(`${b.matchDate || ""} ${b.matchTime || ""}`, undefined, { numeric: true });
    });

  const grid = document.getElementById("matchesGrid");
  const loadMoreWrap = document.getElementById("liveLoadMoreWrap");
  const loadMoreBtn = document.getElementById("liveLoadMoreBtn");

  // Update active sport/gender/level chip on compact Live toolbar
  const activeBar = document.getElementById("liveActiveFilterBar");
  const activeChip = document.getElementById("liveActiveFilterChip");
  if (activeBar && activeChip) {
    const chipParts = [];
    if (mainSportFilter !== "ALL") chipParts.push(mainSportFilter);
    if (genderFilter !== "ALL") chipParts.push(genderFilter === "ชาย" ? "👦 ชาย" : genderFilter === "หญิง" ? "👧 หญิง" : "🤝 ผสม");
    if (levelFilter !== "ALL") chipParts.push(levelFilter);
    if (chipParts.length) {
      activeChip.textContent = `🎯 ${chipParts.join(" › ")}`;
      activeBar.classList.remove("hidden");
    } else {
      activeBar.classList.add("hidden");
    }
  }

  if (!state.loaded.matches) {
    grid.innerHTML = renderSkeletonCards(6);
    if (loadMoreWrap) loadMoreWrap.classList.add("hidden");
    return;
  }

  if (!filtered.length) {
    if (loadMoreWrap) loadMoreWrap.classList.add("hidden");
    const hasMatchesInSystem = state.matches.length > 0;
    grid.innerHTML = hasMatchesInSystem
      ? `<div class="card empty-state">
          <div>ไม่พบคู่แข่งขันที่ตรงกับเงื่อนไขที่เลือก</div>
          <button type="button" class="btn btn-outline btn-sm" style="margin-top:10px;" onclick="setLiveStatusQuickFilter('ALL', true)">🔄 แสดงคู่แข่งขันทั้งหมด</button>
        </div>`
      : `<div class="card empty-state">ยังไม่มีรายการแข่งขันในระบบ</div>`;
    return;
  }

  const limitCount = Math.max(40, Number(state.liveVisibleLimit || 60));
  const visibleMatches = filtered.slice(0, limitCount);
  if (loadMoreWrap && loadMoreBtn) {
    const remaining = filtered.length - visibleMatches.length;
    loadMoreWrap.classList.toggle("hidden", remaining <= 0);
    if (remaining > 0) {
      loadMoreBtn.textContent = `ดูรายการแข่งขันเพิ่มเติม (เหลืออีก ${remaining} คู่) ▾`;
    }
  }

  grid.innerHTML = visibleMatches
    .map((m) => {
      const sp = getSport(m.sportId);
      if (m.matchType === "TRACK") {
        const lanes = (m.lanes || []).filter((l) => l.schoolId || l.athleteName);
        const sortedLanes = lanes.slice().sort((a, b) => {
          const aOk = (a.dqStatus || "OK") === "OK";
          const bOk = (b.dqStatus || "OK") === "OK";
          if (aOk !== bOk) return aOk ? -1 : 1;
          if (a.rank && b.rank) return a.rank - b.rank;
          if (a.rank) return -1;
          if (b.rank) return 1;
          return a.lane - b.lane;
        });
        const isFinal = (m.stage || "").includes("ชิงชนะเลิศ");
        const trackSignoff = getMatchOfficialSignoff(m);
        return `
        <div id="match-card-${esc(m.id)}" class="match-card ${m.status === "LIVE" ? "is-live" : ""}">
          <div class="match-top">
            <div class="match-sport-wrap">
              <span class="match-sport">${esc(sp.icon)} ${esc(sp.name)}</span>
              ${renderSportCategoryBadge(sp)}
              <span class="match-stage-pill">${esc(m.stage)}</span>
            </div>
            <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;justify-content:flex-end;">
              ${trackSignoff ? `<span class="signoff-official-badge" title="ยืนยันผลทางการโดย ${esc(trackSignoff.chairName || "ประธานชนิดกีฬา")}">✅ ยืนยันผลทางการ</span>` : ""}
              ${statusBadge(m.status)}
            </div>
          </div>
          <div class="track-public-lanes">
            ${sortedLanes
              .map((l) => {
                const sc = l.schoolId ? getSchool(l.schoolId) : null;
                const scName = sc ? sc.shortName || sc.name : "ไม่ระบุโรงเรียน";
                const dq = l.dqStatus || "OK";
                const isSelectedSchoolLane = selectedSchoolId !== "ALL" && l.schoolId === selectedSchoolId;
                const cls = dq !== "OK" ? "is-dq" : isFinal && l.rank >= 1 && l.rank <= 3 ? "is-winner" : l.qualified ? "is-qualified" : "";
                const laneHighlightStyle = isSelectedSchoolLane ? ' style="border:2px solid var(--primary);background:var(--primary-soft);"' : "";
                let badge = `<span class="muted">ลู่ ${l.lane}</span>`;
                if (dq === "DQ") badge = `<span class="badge" style="background:#fee2e2;color:#991b1b;">⚠️ ฟาวล์</span>`;
                else if (dq === "DNF") badge = `<span class="badge" style="background:#fef3c7;color:#92400e;">DNF</span>`;
                else if (dq === "DNS") badge = `<span class="badge" style="background:#e2e8f0;color:#475569;">DNS</span>`;
                else if (l.rank === 1) badge = `<span class="badge badge-finished">🥇 ที่ 1</span>`;
                else if (l.rank === 2) badge = `<span class="badge" style="background:#e2e8f0;color:#1e293b;">🥈 ที่ 2</span>`;
                else if (l.rank === 3) badge = `<span class="badge" style="background:#ffedd5;color:#9a3412;">🥉 ที่ 3</span>`;
                else if (l.rank) badge = `<span class="badge">ที่ ${l.rank}</span>`;
                return `
                <div class="track-public-lane ${cls}"${laneHighlightStyle}>
                  <div>
                    <strong>${isSelectedSchoolLane ? "⭐ " : ""}ลู่ ${l.lane}: ${esc(scName)}</strong>${l.athleteName ? ` <span class="muted">(${esc(l.athleteName)})</span>` : ""}
                    ${dq !== "OK" && l.dqNote ? `<div style="font-size:0.75rem;color:var(--danger);">เหตุผล: ${esc(l.dqNote)}</div>` : ""}
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                    ${l.timeStr ? `<span style="font-weight:700;">${esc(l.timeStr)} วิ</span>` : ""}
                    ${badge}
                    ${!isFinal && l.qualified && dq === "OK" ? `<span class="badge badge-finished">เข้ารอบ</span>` : ""}
                  </div>
                </div>`;
              })
              .join("")}
          </div>
          <div class="match-footer">
            <div class="match-footer-left">
              ${matchOrderBadge(m)}
              <span class="match-venue-chip"><svg class="ui-icon" style="width:13px;height:13px;" aria-hidden="true"><use href="#ic-pin"/></svg> ${esc(m.venue || "ยังไม่ระบุสนาม")} · ${esc(formatShortThaiDate(m.matchDate))}</span>
            </div>
            <span>${esc(m.periodInfo || `${lanes.length} ลู่วิ่ง`)}</span>
          </div>
          ${
            m.notes
              ? `<div style="margin-top:6px;padding:5px 8px;background:var(--warning-soft);border:1px solid rgba(217,119,6,0.3);border-radius:7px;font-size:0.78rem;color:var(--warning);">📝 ${esc(m.notes)}</div>`
              : ""
          }
          ${
            m.lastUpdatedByName && m.status !== "UPCOMING"
              ? `<div class="muted" style="font-size:0.74rem;margin-top:4px;">บันทึกผลโดย: ${esc(m.lastUpdatedByName)}</div>`
              : ""
          }
        </div>`;
      }
      const scA = m.schoolAId ? getSchool(m.schoolAId) : null;
      const scB = m.schoolBId ? getSchool(m.schoolBId) : null;
      const winA = m.status === "FINISHED" && m.winnerSchoolId && m.winnerSchoolId === m.schoolAId;
      const winB = m.status === "FINISHED" && m.winnerSchoolId && m.winnerSchoolId === m.schoolBId;
      const loseA = m.status === "FINISHED" && winB;
      const loseB = m.status === "FINISHED" && winA;
      const setMode = isMatchSetMode(m, sp);
      const setsArr = Array.isArray(m.sets) ? m.sets : [];
      const liveSetHtml =
        setMode && m.status === "LIVE"
          ? `<div style="text-align:center;font-size:0.82rem;font-weight:700;color:var(--danger);margin-top:4px;">เซ็ตที่ ${m.curSetNum || setsArr.length + 1}: ${m.curSetPtsA ?? 0} - ${m.curSetPtsB ?? 0}</div>`
          : "";
      const setHistoryHtml =
        setMode && setsArr.length > 0 && m.status !== "UPCOMING"
          ? `<div style="display:flex;justify-content:center;gap:5px;flex-wrap:wrap;margin-top:6px;">
              ${setsArr
                .map((s) => `<span class="badge" style="font-size:0.72rem;">เซ็ต ${s.set}: ${s.ptsA}-${s.ptsB}</span>`)
                .join("")}
            </div>`
          : "";
      const notesHtml = m.notes
        ? `<div style="margin-top:6px;padding:5px 8px;background:var(--warning-soft);border:1px solid rgba(217,119,6,0.3);border-radius:7px;font-size:0.78rem;color:var(--warning);">📝 ${esc(m.notes)}</div>`
        : "";
      const scoreBoxHtml =
        m.status === "UPCOMING"
          ? `<div class="match-score-box is-upcoming">
              <span class="match-vs-pill">VS</span>
              ${m.approxTime ? `<span class="match-vs-time">${esc(m.approxTime)}</span>` : ""}
            </div>`
          : `<div class="match-score-box ${m.status === "LIVE" ? "is-live" : "is-finished"}">
              <span class="score-num ${winA ? "is-win" : ""}">${m.scoreA ?? 0}</span>
              <span class="sep">:</span>
              <span class="score-num ${winB ? "is-win" : ""}">${m.scoreB ?? 0}</span>
            </div>`;
      const teamSignoff = getMatchOfficialSignoff(m);
      return `
      <div id="match-card-${esc(m.id)}" class="match-card ${m.status === "LIVE" ? "is-live" : ""}">
        <div class="match-top">
          <div class="match-sport-wrap">
            <span class="match-sport">${esc(sp.icon)} ${esc(sp.name)}</span>
            ${renderSportCategoryBadge(sp)}
            <span class="match-stage-pill">${esc(m.stage)}</span>
          </div>
          <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;justify-content:flex-end;">
            ${teamSignoff ? `<span class="signoff-official-badge" title="ยืนยันผลทางการโดย ${esc(teamSignoff.chairName || "ประธานชนิดกีฬา")}">✅ ยืนยันผลทางการ</span>` : ""}
            ${statusBadge(m.status)}
          </div>
        </div>
        <div class="match-teams">
          <div class="match-team ${winA ? "winner is-winner" : ""} ${loseA ? "is-loser" : ""}">
            ${schoolAvatarHtml(scA, teamLabel(m, "A"))}
            <div class="name">${esc(teamLabel(m, "A"))}</div>
            ${winA ? `<span class="badge badge-finished">ชนะ</span>` : ""}
          </div>
          ${scoreBoxHtml}
          <div class="match-team ${winB ? "winner is-winner" : ""} ${loseB ? "is-loser" : ""}">
            ${schoolAvatarHtml(scB, teamLabel(m, "B"))}
            <div class="name">${esc(teamLabel(m, "B"))}</div>
            ${winB ? `<span class="badge badge-finished">ชนะ</span>` : ""}
          </div>
        </div>
        ${liveSetHtml}
        ${setHistoryHtml}
        <div class="match-footer">
          <div class="match-footer-left">
            ${matchOrderBadge(m)}
            <span class="match-venue-chip"><svg class="ui-icon" style="width:13px;height:13px;" aria-hidden="true"><use href="#ic-pin"/></svg> ${esc(m.venue || "ยังไม่ระบุสนาม")} · ${esc(formatShortThaiDate(m.matchDate))}</span>
          </div>
          <span>${esc(m.periodInfo || sp.scoreUnit)}</span>
        </div>
        ${notesHtml}
        ${
          m.status === "UPCOMING" && (m.checkedInA || m.checkedInB)
            ? `<div style="margin-top:6px;">${
                m.checkedInA && m.checkedInB
                  ? `<span class="badge badge-finished">รายงานตัวครบ 2 ทีม</span>`
                  : `<span class="badge badge-upcoming">รายงานตัวแล้ว: ${m.checkedInA ? esc(teamLabel(m, "A")) : esc(teamLabel(m, "B"))}</span>`
              }</div>`
            : ""
        }
        ${
          m.lastUpdatedByName && m.status !== "UPCOMING"
            ? `<div class="muted" style="font-size:0.74rem;margin-top:4px;">${
                m.activeRefereeName && m.lastUpdatedByName !== m.activeRefereeName
                  ? `ช่วยบันทึกคะแนนโดย: <strong>${esc(m.lastUpdatedByName)}</strong> (ผู้ตัดสินหลัก: ${esc(m.activeRefereeName)})`
                  : `บันทึกคะแนนโดย: ${esc(m.lastUpdatedByName)}`
              }</div>`
            : ""
        }
      </div>`;
    })
    .join("");
}

function computeMedalBreakdownData() {
  const counts = {};
  const bySportMap = new Map();
  const ensure = (id, name) => {
    if (!id) return null;
    if (!counts[id]) {
      const sc = getSchool(id);
      counts[id] = {
        id,
        name: name || sc?.shortName || sc?.name || "ไม่ระบุ",
        fullName: sc?.name || name || "ไม่ระบุ",
        gold: 0,
        silver: 0,
        bronze: 0,
        items: [],
      };
    }
    return counts[id];
  };
  const ensureSportEntry = (sportId) => {
    if (!sportId) return null;
    if (!bySportMap.has(sportId)) {
      const sp = getSport(sportId);
      bySportMap.set(sportId, {
        sportId,
        sport: sp,
        gold: [],
        silver: [],
        bronze: [],
      });
    }
    return bySportMap.get(sportId);
  };
  const addAward = (schoolId, medalType, m, extra = {}) => {
    if (!schoolId) return;
    const scObj = getSchool(schoolId);
    const sc = ensure(schoolId, scObj?.shortName || scObj?.name);
    const sp = getSport(m.sportId);
    const spEntry = ensureSportEntry(m.sportId);
    if (!sc || !spEntry) return;
    sc[medalType] += 1;
    const item = {
      medal: medalType,
      sportId: m.sportId,
      sportName: sp?.name || "-",
      sportCategory: sp?.category || "",
      sportIcon: sp?.icon || "🏅",
      schoolId,
      schoolName: sc.name,
      athleteName: extra.athleteName || "",
      shared: Boolean(extra.shared),
    };
    sc.items.push(item);
    spEntry[medalType].push(item);
  };

  state.schools.forEach((s) => ensure(s.id, s.shortName || s.name));

  // Track which team sports have an explicit 3rd-place match; sports without one award shared bronze to both SF losers
  const sportsWithThirdMatch = new Set(
    state.matches
      .filter((m) => m.matchType !== "TRACK" && ((m.stage || "").includes("อันดับ 3") || (m.stage || "").includes("ที่ 3")))
      .map((m) => m.sportId)
  );

  state.matches.forEach((m) => {
    if (m.status !== "FINISHED") return;
    const stage = (m.stage || "").trim();
    if (m.matchType === "TRACK") {
      if (stage.includes("ชิงชนะเลิศ")) {
        (m.lanes || []).forEach((l) => {
          if ((l.dqStatus || "OK") !== "OK" || !l.schoolId) return;
          const athName = (l.athleteName || "").trim();
          if (l.rank === 1) addAward(l.schoolId, "gold", m, { athleteName: athName });
          else if (l.rank === 2) addAward(l.schoolId, "silver", m, { athleteName: athName });
          else if (l.rank === 3) addAward(l.schoolId, "bronze", m, { athleteName: athName });
        });
      }
      return;
    }
    if (stage.includes("ชิงชนะเลิศ") && !stage.includes("อันดับ 3") && !stage.includes("ที่ 3")) {
      if (m.winnerSchoolId) {
        const winId = m.winnerSchoolId;
        const loseId = winId === m.schoolAId ? m.schoolBId : m.schoolAId;
        addAward(winId, "gold", m);
        addAward(loseId, "silver", m);
      }
    } else if (stage.includes("อันดับ 3") || stage.includes("ที่ 3")) {
      if (m.winnerSchoolId) {
        addAward(m.winnerSchoolId, "bronze", m, { shared: false });
      }
    } else if ((stage.includes("รองชนะเลิศ") || stage.includes("4 ทีม")) && !sportsWithThirdMatch.has(m.sportId)) {
      if (m.winnerSchoolId) {
        const loseId = m.winnerSchoolId === m.schoolAId ? m.schoolBId : m.schoolAId;
        addAward(loseId, "bronze", m, { shared: true });
      }
    }
  });

  const medalWeight = { gold: 1, silver: 2, bronze: 3 };
  const rows = Object.values(counts)
    .filter((r) => r.gold + r.silver + r.bronze > 0)
    .sort((a, b) => b.gold - a.gold || b.silver - a.silver || b.bronze - a.bronze)
    .map((r, idx) => {
      r.items.sort(
        (a, b) =>
          (medalWeight[a.medal] || 9) - (medalWeight[b.medal] || 9) ||
          a.sportName.localeCompare(b.sportName, "th") ||
          a.sportCategory.localeCompare(b.sportCategory, "th", { numeric: true })
      );
      return { ...r, rank: idx + 1 };
    });

  const orderedSports = sortSportsList(state.sports || []);
  const sportOrderIdx = new Map(orderedSports.map((s, i) => [s.id, i]));
  const bySport = [...bySportMap.values()]
    .filter((e) => e.gold.length + e.silver.length + e.bronze.length > 0)
    .sort((a, b) => {
      const ia = sportOrderIdx.has(a.sportId) ? sportOrderIdx.get(a.sportId) : 9999;
      const ib = sportOrderIdx.has(b.sportId) ? sportOrderIdx.get(b.sportId) : 9999;
      return ia - ib || (a.sport?.name || "").localeCompare(b.sport?.name || "", "th");
    });

  return { rows, bySport };
}

function computeMedalTallyRows() {
  return computeMedalBreakdownData().rows;
}

let activeMedalSubTab = "schools";
let activeSchoolMedalModalId = "";

function renderMedalBySportTable(bySport) {
  const tbody = document.getElementById("medalBySportBody");
  if (!tbody) return;
  const typeSel = document.getElementById("medalSportTypeFilter");
  if (typeSel) {
    const prev = typeSel.value || "ALL";
    const uniqueNames = [];
    const seen = new Set();
    bySport.forEach((e) => {
      const nm = e.sport?.name || "";
      if (nm && !seen.has(nm)) {
        seen.add(nm);
        uniqueNames.push({ name: nm, icon: e.sport?.icon || "🏅" });
      }
    });
    typeSel.innerHTML =
      `<option value="ALL">🏅 ทุกชนิดกีฬา (${uniqueNames.length})</option>` +
      uniqueNames.map((u) => `<option value="${esc(u.name)}">${esc(u.icon)} ${esc(u.name)}</option>`).join("");
    typeSel.value = [...typeSel.options].some((o) => o.value === prev) ? prev : "ALL";
  }

  const filterName = typeSel?.value || "ALL";
  const q = (document.getElementById("medalSportSearchInput")?.value || "").trim().toLowerCase();
  const filtered = bySport.filter((e) => {
    if (filterName !== "ALL" && (e.sport?.name || "") !== filterName) return false;
    if (!q) return true;
    const hay = [
      e.sport?.name || "",
      e.sport?.category || "",
      ...e.gold.map((x) => `${x.schoolName} ${x.athleteName}`),
      ...e.silver.map((x) => `${x.schoolName} ${x.athleteName}`),
      ...e.bronze.map((x) => `${x.schoolName} ${x.athleteName}`),
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });

  const renderWinnerPills = (list, pillCls) => {
    if (!list.length) return `<span class="muted">-</span>`;
    return `<div class="medal-sport-winners">${list
      .map(
        (x) =>
          `<button type="button" class="medal-winner-pill ${pillCls}" onclick="openSchoolMedalDetail('${esc(x.schoolId)}')" title="ดูสรุปเหรียญทั้งหมดของ ${esc(x.schoolName)}">${esc(x.schoolName)}${x.athleteName ? `<small class="medal-winner-ath"> (${esc(x.athleteName)})</small>` : ""}</button>`
      )
      .join("")}</div>`;
  };

  tbody.innerHTML = filtered.length
    ? filtered
        .map(
          (e) => `
      <tr>
        <td data-label="ชนิดกีฬา / รุ่น">
          <div class="medal-sport-cell">
            <strong>${esc(e.sport?.icon || "🏅")} ${esc(e.sport?.name || "-")}</strong>
            ${e.sport?.category ? `<div class="muted" style="font-size:0.76rem;">${esc(e.sport.category)}</div>` : ""}
          </div>
        </td>
        <td data-label="🥇 ชนะเลิศ">${renderWinnerPills(e.gold, "pill-g")}</td>
        <td data-label="🥈 รองฯ อันดับ 1">${renderWinnerPills(e.silver, "pill-s")}</td>
        <td data-label="🥉 รองฯ อันดับ 2">${renderWinnerPills(e.bronze, "pill-b")}</td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="empty-state">${q || filterName !== "ALL" ? "ไม่พบรายการกีฬาที่ตรงกับคำค้นหา" : "ยังไม่มีผลการแข่งขันรอบชิงชนะเลิศ / รอบรองชนะเลิศ"}</td></tr>`;
}

window.openSchoolMedalDetail = (schoolId) => {
  if (!schoolId) return;
  const { rows } = computeMedalBreakdownData();
  const row = rows.find((r) => r.id === schoolId);
  if (!row) return;
  activeSchoolMedalModalId = schoolId;

  const sc = getSchool(schoolId);
  const total = row.gold + row.silver + row.bronze;
  const avatarWrap = document.getElementById("schoolMedalAvatarWrap");
  if (avatarWrap) avatarWrap.innerHTML = schoolAvatarHtml(sc, row.name);
  const titleEl = document.getElementById("schoolMedalModalName");
  if (titleEl) titleEl.textContent = row.fullName || row.name;
  const subEl = document.getElementById("schoolMedalModalSub");
  if (subEl) subEl.textContent = `${row.rank === 1 ? "👑 " : ""}อันดับ #${row.rank} ของเครือข่ายฯ • รวม ${total} เหรียญรางวัล`;

  const statsEl = document.getElementById("schoolMedalStatsGrid");
  if (statsEl) {
    statsEl.innerHTML = `
      <div class="medal-mstat ms-g"><div class="ms-lbl">🥇 ชนะเลิศ</div><div class="ms-val">${row.gold}</div></div>
      <div class="medal-mstat ms-s"><div class="ms-lbl">🥈 รองฯ 1</div><div class="ms-val">${row.silver}</div></div>
      <div class="medal-mstat ms-b"><div class="ms-lbl">🥉 รองฯ 2</div><div class="ms-val">${row.bronze}</div></div>
      <div class="medal-mstat ms-t"><div class="ms-lbl">🏅 รวม</div><div class="ms-val">${total}</div></div>`;
  }

  const awardMeta = {
    gold: { text: "🥇 ชนะเลิศ", cls: "pill-g" },
    silver: { text: "🥈 รองฯ อันดับ 1", cls: "pill-s" },
    bronze: { text: "🥉 รองฯ อันดับ 2", cls: "pill-b" },
  };
  const listEl = document.getElementById("schoolMedalItemsList");
  if (listEl) {
    listEl.innerHTML = row.items.length
      ? row.items
          .map((it) => {
            const meta = awardMeta[it.medal] || awardMeta.bronze;
            const badgeText = it.medal === "bronze" && it.shared ? "🥉 รองฯ อันดับ 2 ร่วม" : meta.text;
            return `
          <div class="medal-modal-item">
            <div class="medal-modal-item-sport">
              <span class="medal-modal-icon">${esc(it.sportIcon)}</span>
              <div>
                <strong>${esc(it.sportName)}</strong>${it.sportCategory ? ` <span class="muted">(${esc(it.sportCategory)})</span>` : ""}
                ${it.athleteName ? `<div class="muted" style="font-size:0.76rem;">นักกีฬา: ${esc(it.athleteName)}</div>` : ""}
              </div>
            </div>
            <span class="medal-award-tag ${meta.cls}">${badgeText}</span>
          </div>`;
          })
          .join("")
      : `<div class="empty-state">ยังไม่มีรายการเหรียญรางวัล</div>`;
  }

  document.getElementById("schoolMedalDetailModal")?.classList.remove("hidden");
};

function renderMedalTally() {
  const tbody = document.getElementById("medalTallyBody");
  if (!tbody) return;
  const { rows, bySport } = computeMedalBreakdownData();

  const podiumEl = document.getElementById("medalPodiumGrid");
  if (podiumEl) {
    const top3 = rows.slice(0, 3);
    const rankLabels = ["👑 อันดับ 1 · ผู้นำเหรียญรวม", "🥈 อันดับ 2", "🥉 อันดับ 3"];
    podiumEl.innerHTML = top3.length
      ? top3
          .map(
            (r, idx) => `
        <div class="medal-podium-card rank-${idx + 1} is-clickable" onclick="openSchoolMedalDetail('${esc(r.id)}')" role="button" tabindex="0" title="คลิกเพื่อดูรายละเอียดชนิดกีฬาที่ได้เหรียญ">
          <div class="medal-podium-rank">${rankLabels[idx] || `#${r.rank}`}</div>
          <div class="medal-podium-school">${schoolAvatarHtml(getSchool(r.id), r.name)}<span>${esc(r.name)}</span></div>
          <div class="medal-podium-counts">
            <span style="color:#b45309;">🥇 ${r.gold}</span>
            <span style="color:#64748b;">🥈 ${r.silver}</span>
            <span style="color:#c2410c;">🥉 ${r.bronze}</span>
            <span class="medal-podium-total">รวม ${r.gold + r.silver + r.bronze}</span>
          </div>
          <div class="medal-podium-hint">ดูรายการกีฬาที่ได้รับ ›</div>
        </div>`
          )
          .join("")
      : "";
  }

  const q = (document.getElementById("medalSearchInput")?.value || "").trim().toLowerCase();
  const displayRows = q ? rows.filter((r) => (r.name || "").toLowerCase().includes(q) || (r.fullName || "").toLowerCase().includes(q)) : rows;
  const maxMedals = Math.max(1, ...rows.map((r) => r.gold + r.silver + r.bronze));

  tbody.innerHTML = displayRows.length
    ? displayRows
        .map((r) => {
          const total = r.gold + r.silver + r.bronze;
          const pctG = Math.round((r.gold / maxMedals) * 100);
          const pctS = Math.round((r.silver / maxMedals) * 100);
          const pctB = Math.round((r.bronze / maxMedals) * 100);
          return `
      <tr class="medal-row-clickable" onclick="openSchoolMedalDetail('${esc(r.id)}')" title="แตะเพื่อดูรายการกีฬาที่ได้เหรียญของ ${esc(r.name)}">
        <td style="text-align:center;"><strong>#${r.rank}</strong></td>
        <td>
          <div style="display:flex;align-items:center;gap:9px;">
            ${schoolAvatarHtml(getSchool(r.id), r.name)}
            <div style="min-width:0;flex:1;">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                <strong>${esc(r.name)}</strong>
                <span class="medal-row-cue">ดูรายการ ›</span>
              </div>
              <div class="medal-share-bar" aria-hidden="true">
                <span class="medal-share-g" style="width:${pctG}%;"></span>
                <span class="medal-share-s" style="width:${pctS}%;"></span>
                <span class="medal-share-b" style="width:${pctB}%;"></span>
              </div>
            </div>
          </div>
        </td>
        <td style="text-align:center;font-weight:700;color:#b45309;" class="${r.gold ? "" : "medal-zero"}">${r.gold}</td>
        <td style="text-align:center;font-weight:700;color:#64748b;" class="${r.silver ? "" : "medal-zero"}">${r.silver}</td>
        <td style="text-align:center;font-weight:700;color:#c2410c;" class="${r.bronze ? "" : "medal-zero"}">${r.bronze}</td>
        <td style="text-align:center;font-weight:800;">${total}</td>
      </tr>`;
        })
        .join("")
    : `<tr><td colspan="6" class="empty-state">${q ? "ไม่พบโรงเรียนที่ค้นหา" : "ยังไม่มีผลการแข่งขันรอบชิงชนะเลิศ / ชิงอันดับ 3"}</td></tr>`;

  renderMedalBySportTable(bySport);

  const modalEl = document.getElementById("schoolMedalDetailModal");
  if (activeSchoolMedalModalId && modalEl && !modalEl.classList.contains("hidden")) {
    window.openSchoolMedalDetail(activeSchoolMedalModalId);
  }

  const sumSubEl = document.getElementById("liveMedalSummarySub");
  const sumBadgeEl = document.getElementById("liveMedalSummaryBadge");
  if (sumSubEl) {
    if (rows.length > 0) {
      const top = rows[0];
      const totalMedals = rows.reduce((acc, r) => acc + r.gold + r.silver + r.bronze, 0);
      sumSubEl.innerHTML = `👑 อันดับ 1 ตอนนี้: <strong>${esc(top.name)}</strong> (🥇 ${top.gold} • 🥈 ${top.silver} • 🥉 ${top.bronze}) • แจกแล้วรวม ${totalMedals} เหรียญ`;
      if (sumBadgeEl) sumBadgeEl.textContent = `ดูตาราง (${rows.length} รร.) ➜`;
    } else {
      sumSubEl.textContent = "ยังไม่มีผลรอบชิงชนะเลิศ • แตะเพื่อดูตารางสรุปเหรียญทั้งหมด";
      if (sumBadgeEl) sumBadgeEl.textContent = "ดูตารางเหรียญ ➜";
    }
  }
}

document.getElementById("medalSubTabs")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".pill-btn");
  if (!btn) return;
  activeMedalSubTab = btn.dataset.medaltab || "schools";
  document.querySelectorAll("#medalSubTabs .pill-btn").forEach((b) => b.classList.toggle("active", b === btn));
  document.getElementById("medalTallyCard")?.classList.toggle("hidden", activeMedalSubTab !== "schools");
  document.getElementById("medalBySportCard")?.classList.toggle("hidden", activeMedalSubTab !== "sports");
});

document.getElementById("medalSportTypeFilter")?.addEventListener("change", () => {
  renderMedalBySportTable(computeMedalBreakdownData().bySport);
});

const debouncedMedalSportSearch = debounce(() => {
  renderMedalBySportTable(computeMedalBreakdownData().bySport);
}, 180);
document.getElementById("medalSportSearchInput")?.addEventListener("input", debouncedMedalSportSearch);

["schoolMedalCloseBtn", "schoolMedalCloseFooterBtn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    document.getElementById("schoolMedalDetailModal")?.classList.add("hidden");
    activeSchoolMedalModalId = "";
  });
});
document.getElementById("schoolMedalDetailModal")?.addEventListener("click", (e) => {
  if (e.target.id === "schoolMedalDetailModal") {
    e.currentTarget.classList.add("hidden");
    activeSchoolMedalModalId = "";
  }
});
document.getElementById("schoolMedalCopyLineBtn")?.addEventListener("click", async () => {
  if (!activeSchoolMedalModalId) return;
  const { rows } = computeMedalBreakdownData();
  const row = rows.find((r) => r.id === activeSchoolMedalModalId);
  if (!row) return;
  const total = row.gold + row.silver + row.bronze;
  const lines = [
    `🏆 สรุปเหรียญรางวัล ${row.fullName || row.name}`,
    `กีฬาเครือข่ายการศึกษาอำเภอภักดีชุมพล 2569`,
    `อันดับ #${row.rank} • 🥇 ทอง ${row.gold} | 🥈 เงิน ${row.silver} | 🥉 ทองแดง ${row.bronze} (รวม ${total} เหรียญ)`,
  ];
  const groups = [
    { key: "gold", title: "🥇 รางวัลชนะเลิศ (เหรียญทอง)" },
    { key: "silver", title: "🥈 รองชนะเลิศ อันดับ 1 (เหรียญเงิน)" },
    { key: "bronze", title: "🥉 รองชนะเลิศ อันดับ 2 (เหรียญทองแดง)" },
  ];
  groups.forEach((g) => {
    const list = row.items.filter((x) => x.medal === g.key);
    if (!list.length) return;
    lines.push("", `${g.title} (${list.length})`);
    list.forEach((it) => {
      const cat = it.sportCategory ? ` (${it.sportCategory})` : "";
      const ath = it.athleteName ? ` - ${it.athleteName}` : "";
      const shared = it.medal === "bronze" && it.shared ? " [ที่ 3 ร่วม]" : "";
      lines.push(`• ${it.sportName}${cat}${ath}${shared}`);
    });
  });
  const text = lines.join("\n");
  try {
    await navigator.clipboard.writeText(text);
    showToast("📋 คัดลอกสรุปเหรียญรางวัลเรียบร้อย! นำไปวางส่งใน LINE ได้เลย", "success");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast("📋 คัดลอกสรุปเหรียญรางวัลเรียบร้อย!", "success");
  }
});

const debouncedMedalSearch = debounce(renderMedalTally, 180);
const debouncedLiveSearch = debounce(() => {
  state.liveVisibleLimit = 60;
  renderLiveTab();
}, 180);
const debouncedDailySchedSearch = debounce(renderScheduleTab, 180);

document.getElementById("medalSearchInput")?.addEventListener("input", debouncedMedalSearch);

document.getElementById("liveSportFilter").addEventListener("change", () => {
  state.liveVisibleLimit = 60;
  renderLiveTab();
});
document.getElementById("liveStatusFilter").addEventListener("change", () => {
  state.liveVisibleLimit = 60;
  renderLiveTab();
});
document.getElementById("liveVenueFilter")?.addEventListener("change", () => {
  state.liveVisibleLimit = 60;
  renderLiveTab();
});
document.getElementById("liveSearchInput")?.addEventListener("input", debouncedLiveSearch);
document.getElementById("liveLoadMoreBtn")?.addEventListener("click", () => {
  state.liveVisibleLimit = (state.liveVisibleLimit || 60) + 60;
  renderLiveTab();
});

function toggleLiveSportExplorer(forceOpen) {
  const exp = document.getElementById("liveSportCardExplorer");
  const btn = document.getElementById("liveToggleSportExplorerBtn");
  if (!exp) return;
  const open = typeof forceOpen === "boolean" ? forceOpen : exp.classList.contains("hidden");
  exp.classList.toggle("hidden", !open);
  if (btn) {
    btn.setAttribute("aria-expanded", String(open));
    btn.innerHTML = `<svg class="ui-icon" aria-hidden="true"><use href="#ic-filter"/></svg> ${open ? "ซ่อนกีฬา ▴" : "เลือกกีฬา ▾"}`;
  }
}
document.getElementById("liveToggleSportExplorerBtn")?.addEventListener("click", () => toggleLiveSportExplorer());
document.getElementById("liveOpenSportExplorerFromChip")?.addEventListener("click", () => toggleLiveSportExplorer(true));

document.getElementById("scheduleSportFilter").addEventListener("change", renderScheduleTab);
document.getElementById("schedDailySportFilter")?.addEventListener("change", renderScheduleTab);
document.getElementById("schedDailySearch")?.addEventListener("input", debouncedDailySchedSearch);
document.getElementById("printDailyScheduleBtn")?.addEventListener("click", printDailySchedule);
document.getElementById("printHandbookScheduleBtn")?.addEventListener("click", printHandbookSchedule);

document.querySelectorAll("#scheduleSubTabs .pill-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.schedtab || "daily";
    document.querySelectorAll("#scheduleSubTabs .pill-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    document.querySelectorAll(".sched-subpanel").forEach((p) => p.classList.add("hidden"));
    document.getElementById(`sched-sub-${target}`)?.classList.remove("hidden");
    const sportBar = document.getElementById("schedSportSelectorBar");
    if (sportBar) sportBar.classList.toggle("hidden", target === "daily");
  });
});

// ==================== 2. SCHEDULE & STANDINGS ====================
function computeStandings(sportId) {
  const rows = state.matches.filter(
    (m) => m.sportId === sportId && (m.stage || "").startsWith("สาย ") && m.schoolAId && m.schoolBId
  );
  const groups = {};
  for (const r of rows) {
    if (!groups[r.stage]) groups[r.stage] = {};
    for (const sid of [r.schoolAId, r.schoolBId]) {
      if (!groups[r.stage][sid]) {
        const sc = getSchool(sid);
        groups[r.stage][sid] = {
          schoolId: sid,
          schoolName: sc ? sc.shortName : sid,
          played: 0, won: 0, drawn: 0, lost: 0, gf: 0, ga: 0, gd: 0, points: 0,
        };
      }
    }
    if (r.status === "FINISHED") {
      const a = groups[r.stage][r.schoolAId];
      const b = groups[r.stage][r.schoolBId];
      const sa = Number(r.scoreA || 0);
      const sb = Number(r.scoreB || 0);
      a.played++; b.played++;
      a.gf += sa; a.ga += sb;
      b.gf += sb; b.ga += sa;
      a.gd = a.gf - a.ga;
      b.gd = b.gf - b.ga;
      if (r.walkover && r.winnerSchoolId) {
        if (r.winnerSchoolId === r.schoolAId) { a.won++; a.points += 3; b.lost++; }
        else if (r.winnerSchoolId === r.schoolBId) { b.won++; b.points += 3; a.lost++; }
      } else if (sa > sb) { a.won++; a.points += 3; b.lost++; }
      else if (sb > sa) { b.won++; b.points += 3; a.lost++; }
      else { a.drawn++; b.drawn++; a.points += 1; b.points += 1; }
    }
  }
  const res = {};
  Object.keys(groups).sort().forEach((stage) => {
    const drawKey = `${sportId}__${stage}`;
    const drawOrder = state.groupTieDraws?.[drawKey]?.order || [];
    res[stage] = Object.values(groups[stage]).sort((x, y) => {
      const diff = y.points - x.points || y.gd - x.gd || y.gf - x.gf;
      if (diff !== 0) return diff;
      const ix = drawOrder.indexOf(x.schoolId);
      const iy = drawOrder.indexOf(y.schoolId);
      if (ix !== -1 && iy !== -1) return ix - iy;
      if (ix !== -1) return -1;
      if (iy !== -1) return 1;
      return 0;
    });
  });
  return res;
}

function getGroupTiedTeams(rows) {
  const buckets = {};
  (rows || []).forEach((r) => {
    if (r.played <= 0) return;
    const key = `${r.points}|${r.gd}|${r.gf}`;
    if (!buckets[key]) buckets[key] = [];
    buckets[key].push(r);
  });
  return Object.values(buckets).filter((arr) => arr.length >= 2);
}

window.drawGroupTie = async (sportId, stage, mode) => {
  if (state.userProfile?.role !== "admin") return showToast("เฉพาะแอดมินเท่านั้นที่บันทึกผลจับสลากได้", "error");
  const standings = computeStandings(sportId);
  const rows = standings[stage] || [];
  const tiedGroups = getGroupTiedTeams(rows);
  if (!tiedGroups.length) return showToast("ไม่พบทีมที่มีสถิติเท่ากันในสายนี้", "info");

  const tiedTeams = tiedGroups[0];
  let ordered = [...tiedTeams];

  if (mode === "DIGITAL") {
    const names = tiedTeams.map((t) => t.schoolName).join(", ");
    if (!confirm(`🎲 ยืนยันสุ่มจับสลากในระบบสำหรับสาย "${stage}" ?\n\nทีมที่สถิติเท่ากัน: ${names}\n(ระบบจะสุ่มลำดับและบันทึกลง Audit Log ทันที)`)) {
      return;
    }
    for (let i = ordered.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ordered[i], ordered[j]] = [ordered[j], ordered[i]];
    }
  } else {
    const listText = tiedTeams.map((t, i) => `${i + 1}. ${t.schoolName}`).join("\n");
    const ans = prompt(
      `📝 บันทึกผลจับสลากหน้างานจริง (${stage})\nพิมพ์หมายเลขทีมที่จับสลากได้ "อันดับที่ดีกว่า" (ลำดับ 1):\n\n${listText}`,
      "1"
    );
    if (ans === null) return;
    const idx = parseInt(ans.trim(), 10) - 1;
    if (isNaN(idx) || idx < 0 || idx >= tiedTeams.length) {
      return showToast("กรุณากรอกหมายเลขทีมให้ถูกต้อง", "error");
    }
    const chosen = tiedTeams[idx];
    ordered = [chosen, ...tiedTeams.filter((t) => t.schoolId !== chosen.schoolId)];
  }

  const drawKey = `${sportId}__${stage}`;
  const nextDraws = {
    ...(state.groupTieDraws || {}),
    [drawKey]: {
      order: ordered.map((t) => t.schoolId),
      names: ordered.map((t) => t.schoolName),
      method: mode === "DIGITAL" ? "DIGITAL_DRAW" : "MANUAL_ONSITE",
      updatedAt: Date.now(),
      actorName: state.userProfile?.name || state.user?.email || "admin",
    },
  };
  try {
    await setDoc(doc(db, "settings", "groupTieDraws"), { draws: nextDraws }, { merge: true });
    const sp = getSport(sportId);
    const summary = ordered.map((t, i) => `อันดับที่ ${i + 1}: ${t.schoolName}`).join(" > ");
    logAuditEvent("GROUP_TIE_DRAW", "settings", drawKey, `จับสลาก ${sp.name} (${stage}) [${mode === "DIGITAL" ? "สุ่มในระบบ" : "หน้างาน"}]: ${summary}`);
    showToast(`🎲 บันทึกผลจับสลาก ${stage} สำเร็จ! (${ordered[0].schoolName} ได้อันดับดีกว่า)`, "success");
  } catch (err) {
    showToast("บันทึกผลจับสลากไม่สำเร็จ: " + err.message, "error");
  }
};

window.clearGroupTieDraw = async (sportId, stage) => {
  if (state.userProfile?.role !== "admin") return;
  if (!confirm(`↺ ล้างผลจับสลากของ "${stage}" เพื่อจับสลากใหม่ใช่หรือไม่?`)) return;
  const drawKey = `${sportId}__${stage}`;
  const nextDraws = { ...(state.groupTieDraws || {}) };
  delete nextDraws[drawKey];
  try {
    await setDoc(doc(db, "settings", "groupTieDraws"), { draws: nextDraws });
    logAuditEvent("GROUP_TIE_DRAW", "settings", drawKey, `ล้างผลจับสลากของ ${stage}`);
    showToast("ล้างผลจับสลากเรียบร้อย", "info");
  } catch (err) {
    showToast("ล้างผลไม่สำเร็จ: " + err.message, "error");
  }
};

function getFilteredScheduleMatches() {
  const dailySportId = document.getElementById("schedDailySportFilter")?.value || "ALL";
  const dailyType = document.querySelector("#schedDailyTypePills .pill-btn.active")?.dataset?.type || "ALL";
  const dailyGender = document.getElementById("schedDailyGenderFilter")?.value || "ALL";
  const dailySchoolId = document.getElementById("schedDailySchoolFilter")?.value || "ALL";
  const dailyVenueKey = document.getElementById("schedDailyVenueFilter")?.value || "ALL";
  const dailyMainSport = state.schedDailyMainSport || "ALL";
  const dailyLevel = state.schedDailyLevel || "ALL";
  const searchScope = document.getElementById("schedDailySearchScope")?.value || "TEAM";
  const search = (document.getElementById("schedDailySearch")?.value || "").trim().toLowerCase();
  return state.matches.filter((m) => {
    const sp = getSport(m.sportId);
    const mType = m.matchType || sp.sportType || "TEAM";
    if (dailyType !== "ALL" && mType !== dailyType) return false;
    if (dailyMainSport !== "ALL" && sp.name !== dailyMainSport) return false;
    if (dailyLevel !== "ALL" && extractSportLevel(sp.category) !== dailyLevel) return false;
    if (!matchesSportGender(sp, dailyGender)) return false;
    if (state.selectedDate !== "ALL" && m.matchDate !== state.selectedDate) return false;
    if (dailySportId !== "ALL") {
      if (dailySportId.startsWith("NAME::")) {
        if (sp.name !== dailySportId.slice(6)) return false;
      } else if (m.sportId !== dailySportId) {
        return false;
      }
    }
    if (dailySchoolId !== "ALL" && !matchInvolvesSchool(m, dailySchoolId)) return false;
    if (dailyVenueKey !== "ALL" && normalizeVenueKey(m.venue) !== dailyVenueKey) return false;
    if (search) {
      const scA = m.schoolAId ? getSchool(m.schoolAId) : null;
      const scB = m.schoolBId ? getSchool(m.schoolBId) : null;
      const laneText =
        m.matchType === "TRACK"
          ? (m.lanes || [])
              .map((l) => {
                const sc = l.schoolId ? getSchool(l.schoolId) : null;
                return `${sc?.name || ""} ${sc?.shortName || ""} ${l.athleteName || ""}`;
              })
              .join(" ")
          : "";
      const teamHay = `${teamLabel(m, "A")} ${teamLabel(m, "B")} ${scA?.name || ""} ${scB?.name || ""} ${laneText} ${m.stage || ""} ${sp.name || ""} ${sp.category || ""} ${m.matchTime || ""}`.toLowerCase();
      const venueHay = `${m.venue || ""} ${normalizeVenueKey(m.venue)}`.toLowerCase();
      if (searchScope === "VENUE") {
        if (!venueHay.includes(search)) return false;
      } else if (searchScope === "ALL") {
        if (!teamHay.includes(search) && !venueHay.includes(search)) return false;
      } else {
        if (!teamHay.includes(search)) return false;
      }
    }
    return true;
  });
}

function renderTrackBracketNodeHtml(m) {
  const isFinished = m.status === "FINISHED";
  const isLive = m.status === "LIVE";
  const isFinal = (m.stage || "").includes("ชิง");
  const nodeCls = isLive ? "is-live" : isFinished ? "is-finished" : "";
  const statusTag = isLive
    ? `<span class="bracket-status-tag" style="color:var(--danger);font-weight:700;">🔴 LIVE</span>`
    : isFinished
    ? `<span class="bracket-status-tag" style="color:var(--success);font-weight:700;">✅ จบ</span>`
    : `<span class="bracket-status-tag">⏳ รอแข่ง</span>`;
  const activeLanes = (m.lanes || []).filter((l) => l.schoolId || l.athleteName);
  const sortedLanes = isFinished
    ? [...activeLanes].sort((a, b) => (a.rank || 99) - (b.rank || 99))
    : activeLanes;
  const medIcons = { 1: "🥇 ", 2: "🥈 ", 3: "🥉 " };
  const rowsHtml = sortedLanes.length
    ? sortedLanes
        .map((l) => {
          const sc = l.schoolId ? getSchool(l.schoolId) : null;
          const schoolTxt = sc ? sc.shortName : l.athleteName || `ลู่ ${l.lane}`;
          const isMedal = isFinished && isFinal && l.rank >= 1 && l.rank <= 3;
          const isQual = isFinished && !isFinal && l.qualified;
          const isDq = l.dqStatus && l.dqStatus !== "OK";
          const rowCls = isMedal || isQual ? "is-winner" : isDq ? "is-loser" : "";
          const badge = isDq
            ? esc(l.dqStatus)
            : isMedal
            ? `${medIcons[l.rank]}ที่ ${l.rank}${l.timeStr ? ` • ${esc(l.timeStr)}` : ""}`
            : isQual
            ? `✅ เข้ารอบ${l.timeStr ? ` • ${esc(l.timeStr)}` : ""}`
            : l.rank
            ? `ที่ ${l.rank}${l.timeStr ? ` • ${esc(l.timeStr)}` : ""}`
            : `ลู่ ${l.lane}`;
          return `
            <div class="bracket-team-row ${rowCls}">
              <span>${esc(schoolTxt)}${l.athleteName && sc ? ` <small class="muted">(${esc(l.athleteName)})</small>` : ""}</span>
              <span class="bracket-score-pill">${badge}</span>
            </div>`;
        })
        .join("")
    : `<div class="bracket-team-row is-tbd"><span>⏳ รอรายชื่อผู้เข้ารอบ</span><span class="bracket-score-pill">-</span></div>`;

  return `
    <div class="bracket-node bracket-track-node ${nodeCls}">
      <div class="bracket-node-meta">
        <span class="bracket-node-info">🏃 ${esc(m.stage)} • 📅 ${esc(m.matchDate)} ${esc(m.matchTime)}</span>
        ${statusTag}
      </div>
      ${rowsHtml}
    </div>`;
}

function renderBracketNodeHtml(m) {
  const isFinished = m.status === "FINISHED";
  const isLive = m.status === "LIVE";
  const labelA = teamLabel(m, "A");
  const labelB = teamLabel(m, "B");
  const winA = isFinished && m.winnerSchoolId && m.winnerSchoolId === m.schoolAId;
  const winB = isFinished && m.winnerSchoolId && m.winnerSchoolId === m.schoolBId;
  const loseA = isFinished && m.winnerSchoolId && m.winnerSchoolId !== m.schoolAId;
  const loseB = isFinished && m.winnerSchoolId && m.winnerSchoolId !== m.schoolBId;
  const tbdA = !m.schoolAId;
  const tbdB = !m.schoolBId;
  const clsA = winA ? "is-winner" : loseA ? "is-loser" : tbdA ? "is-tbd" : "";
  const clsB = winB ? "is-winner" : loseB ? "is-loser" : tbdB ? "is-tbd" : "";
  const nodeCls = isLive ? "is-live" : isFinished ? "is-finished" : "";
  const statusTag = isLive
    ? `<span class="bracket-status-tag" style="color:var(--danger);font-weight:700;">🔴 LIVE</span>`
    : isFinished
    ? `<span class="bracket-status-tag" style="color:var(--success);font-weight:700;">${m.walkover ? "🏳️ W.O." : "✅ จบ"}</span>`
    : `<span class="bracket-status-tag">⏳ รอแข่ง</span>`;
  return `
    <div class="bracket-node ${nodeCls}">
      <div class="bracket-node-meta">
        <span class="bracket-node-info">📅 ${esc(m.matchDate)} ${esc(m.matchTime)}${m.venue ? ` • ${esc(m.venue)}` : ""}</span>
        ${statusTag}
      </div>
      <div class="bracket-team-row ${clsA}">
        <span>${winA ? "👑 " : ""}${esc(labelA)}</span>
        <span class="bracket-score-pill">${m.status === "UPCOMING" ? "-" : m.scoreA ?? 0}</span>
      </div>
      <div class="bracket-team-row ${clsB}">
        <span>${winB ? "👑 " : ""}${esc(labelB)}</span>
        <span class="bracket-score-pill">${m.status === "UPCOMING" ? "-" : m.scoreB ?? 0}</span>
      </div>
    </div>`;
}

function renderScheduleTab() {
  const schedSel = document.getElementById("scheduleSportFilter");
  const sportId = schedSel && schedSel.options.length > 0 ? schedSel.value : (state.sports[0]?.id ?? "");
  const dates = [...new Set(state.matches.map((m) => m.matchDate))].sort();
  if (!state.selectedDate || (state.selectedDate !== "ALL" && !dates.includes(state.selectedDate))) {
    state.selectedDate = dates[0] || "ALL";
  }

  document.getElementById("dateTabs").innerHTML =
    `<button class="pill-btn ${state.selectedDate === "ALL" ? "active" : ""}" onclick="selectDate('ALL')">📅 ทั้งหมด (ทุกวัน)</button>` +
    dates
      .map((d) => `<button class="pill-btn ${d === state.selectedDate ? "active" : ""}" onclick="selectDate('${esc(d)}')">${esc(d)}</button>`)
      .join("");

  populateDailySchedSportOptions();
  populateSchedDailySchoolOptions();
  populateVenueFilterSelect(document.getElementById("schedDailyVenueFilter"), "📍 ทุกสนามแข่งขัน");
  const schedDailyLevelSel = document.getElementById("schedDailyLevelFilter");
  if (schedDailyLevelSel) {
    populateSortedLevelOptions(schedDailyLevelSel);
    const activeLvl = state.schedDailyLevel || "ALL";
    schedDailyLevelSel.value = [...schedDailyLevelSel.options].some((o) => o.value === activeLvl) ? activeLvl : "ALL";
  }

  const venueLiveEl = document.getElementById("schedVenueLiveBanner");
  if (venueLiveEl) {
    const liveList = state.matches.filter((m) => m.status === "LIVE");
    venueLiveEl.innerHTML = liveList.length
      ? liveList
          .map((m) => {
            const sp = getSport(m.sportId);
            const title = m.matchType === "TRACK" ? `${sp.name} (${m.stage})` : `${teamLabel(m, "A")} vs ${teamLabel(m, "B")}`;
            return `<span class="badge venue-live-chip">🔴 LIVE ${m.venue ? `ที่ ${esc(m.venue)} • ` : ""}${esc(m.matchTime || "-")} : ${esc(title)}</span>`;
          })
          .join("")
      : "";
  }

  const dailySchoolId = document.getElementById("schedDailySchoolFilter")?.value || "ALL";
  const dailyVenueKey = document.getElementById("schedDailyVenueFilter")?.value || "ALL";
  const dailyLevel = state.schedDailyLevel || "ALL";
  const dailyGender = document.getElementById("schedDailyGenderFilter")?.value || "ALL";
  const dailySportId = document.getElementById("schedDailySportFilter")?.value || "ALL";
  const dailySearchRaw = (document.getElementById("schedDailySearch")?.value || "").trim();
  const dailySearchLower = dailySearchRaw.toLowerCase();
  const dailySearchScope = document.getElementById("schedDailySearchScope")?.value || "TEAM";

  const dayMatches = getFilteredScheduleMatches();

  // Result count & removable active filter chips
  const countEl = document.getElementById("schedDailyResultCount");
  if (countEl) {
    countEl.textContent = `แสดง ${dayMatches.length} จาก ${state.matches.length} คู่`;
  }
  const chipsEl = document.getElementById("schedDailyActiveChips");
  if (chipsEl) {
    const chips = [];
    if (dailySchoolId !== "ALL") {
      const sc = getSchool(dailySchoolId);
      chips.push(`<button type="button" class="active-filter-chip" onclick="clearSchedDailyFilter('school')">🏫 ${esc(sc?.shortName || sc?.name || "โรงเรียน")} ✕</button>`);
    }
    if (dailyVenueKey !== "ALL") {
      chips.push(`<button type="button" class="active-filter-chip" onclick="clearSchedDailyFilter('venue')">📍 ${esc(dailyVenueKey)} ✕</button>`);
    }
    if (dailyLevel !== "ALL") {
      chips.push(`<button type="button" class="active-filter-chip" onclick="clearSchedDailyFilter('level')">🎓 ${esc(dailyLevel)} ✕</button>`);
    }
    if (dailyGender !== "ALL") {
      chips.push(`<button type="button" class="active-filter-chip" onclick="clearSchedDailyFilter('gender')">เพศ: ${esc(dailyGender)} ✕</button>`);
    }
    if (dailySportId !== "ALL") {
      if (dailySportId.startsWith("NAME::")) {
        const nm = dailySportId.slice(6);
        const matchSp = (state.sports || []).find((s) => s.name === nm);
        chips.push(`<button type="button" class="active-filter-chip" onclick="clearSchedDailyFilter('sport')">${esc(matchSp?.icon || "🏅")} ${esc(nm)} (รวม) ✕</button>`);
      } else {
        const sp = getSport(dailySportId);
        chips.push(`<button type="button" class="active-filter-chip" onclick="clearSchedDailyFilter('sport')">${esc(sp.icon || "🏅")} ${esc(sp.name)} ✕</button>`);
      }
    }
    if (dailySearchRaw) {
      const scopeLbl = dailySearchScope === "VENUE" ? "สนาม" : dailySearchScope === "ALL" ? "ทั้งหมด" : "ทีม/กีฬา";
      chips.push(`<button type="button" class="active-filter-chip" onclick="clearSchedDailyFilter('search')">🔍 ${scopeLbl}: "${esc(dailySearchRaw)}" ✕</button>`);
    }
    chipsEl.innerHTML = chips.join("");
  }

  const formatTeamName = (m, side) => {
    const label = teamLabel(m, side);
    const scId = side === "A" ? m.schoolAId : m.schoolBId;
    const isMatchedSchool =
      (dailySchoolId !== "ALL" && scId === dailySchoolId) ||
      (dailySearchLower && dailySearchScope !== "VENUE" && label.toLowerCase().includes(dailySearchLower));
    return isMatchedSchool
      ? `<span class="sched-school-highlight">${esc(label)}</span>`
      : `<strong>${esc(label)}</strong>`;
  };

  document.getElementById("dailyScheduleBody").innerHTML = dayMatches.length
    ? dayMatches
        .map((m) => {
          const sp = getSport(m.sportId);
          const datePrefix = state.selectedDate === "ALL" ? `<div class="muted" style="font-size:0.74rem;">${esc(m.matchDate)}</div>` : "";
          const rowStateCls = m.status === "LIVE" ? "is-live" : m.status === "FINISHED" ? "is-finished" : "";
          if (m.matchType === "TRACK") {
            const filled = (m.lanes || []).filter((l) => l.schoolId || l.athleteName);
            const top1 = filled.find((l) => l.rank === 1 && (l.dqStatus || "OK") === "OK");
            const top1Name = top1 ? (getSchool(top1.schoolId)?.shortName || top1.athleteName || "-") : "";
            const myLane = dailySchoolId !== "ALL" ? filled.find((l) => l.schoolId === dailySchoolId) : null;
            const trackTitle = myLane
              ? `🏃‍♂️ ลู่ ${myLane.lane}: <span class="sched-school-highlight">${esc(getSchool(myLane.schoolId)?.shortName || "")}</span> <span class="muted">(${filled.length} ลู่)</span>`
              : `🏃‍♂️ แข่ง ${filled.length} ลู่วิ่ง`;
            return `
            <tr class="${rowStateCls}">
              <td data-label="ลำดับคู่"><div>${datePrefix}<strong>${esc(m.matchTime)}</strong>${m.approxTime ? `<div class="muted" style="font-size:0.76rem;">${esc(m.approxTime)}</div>` : ""}</div></td>
              <td data-label="ชนิดกีฬา"><div>${esc(sp.icon)} ${esc(sp.name)}${sp.category ? `<div class="muted" style="font-size:0.75rem;">${esc(sp.category)}</div>` : ""}</div></td>
              <td data-label="รอบ / สาย"><span class="badge badge-info">${esc(m.stage)}</span></td>
              <td data-label="คู่การแข่งขัน">${trackTitle}</td>
              <td data-label="สนาม">${esc(m.venue || "-")}</td>
              <td data-label="ผล / สถานะ">${m.status === "FINISHED" && top1Name ? `🥇 ${esc(top1Name)} ` : ""}${statusBadge(m.status)}</td>
            </tr>`;
          }
          return `
          <tr class="${rowStateCls}">
            <td data-label="ลำดับคู่"><div>${datePrefix}<strong>${esc(m.matchTime)}</strong>${m.approxTime ? `<div class="muted" style="font-size:0.76rem;">${esc(m.approxTime)}</div>` : ""}</div></td>
            <td data-label="ชนิดกีฬา"><div>${esc(sp.icon)} ${esc(sp.name)}${sp.category ? `<div class="muted" style="font-size:0.75rem;">${esc(sp.category)}</div>` : ""}</div></td>
            <td data-label="รอบ / สาย"><span class="badge badge-info">${esc(m.stage)}</span></td>
            <td data-label="คู่การแข่งขัน">${formatTeamName(m, "A")} <span class="muted">vs</span> ${formatTeamName(m, "B")}</td>
            <td data-label="สนาม">${esc(m.venue || "-")}</td>
            <td data-label="ผล / สถานะ">${m.status === "UPCOMING" ? statusBadge("UPCOMING") : `<strong>${m.scoreA} - ${m.scoreB}</strong>${m.walkover ? ` <span class="badge badge-upcoming">W.O.</span>` : ""} ${statusBadge(m.status)}`}</td>
          </tr>`;
        })
        .join("")
    : `<tr><td colspan="6" class="empty-state">ไม่พบตารางแข่งที่ตรงกับเงื่อนไขที่เลือก</td></tr>`;

  const isAdminUser = state.userProfile?.role === "admin";
  const targetSportIds =
    sportId === "ALL" && schedSel
      ? [...schedSel.options].map((o) => o.value).filter((v) => v && v !== "ALL")
      : sportId
      ? [sportId]
      : [];
  const showSportHeader = targetSportIds.length > 1 || sportId === "ALL";

  const renderStandingsForSport = (spId) => {
    const standings = computeStandings(spId);
    const groups = Object.keys(standings);
    if (!groups.length) return "";
    const sp = getSport(spId);
    const headerHtml = showSportHeader
      ? `<div class="sched-sport-group-banner">${esc(sp.icon)} ${esc(sp.name)}${sp.category ? ` <span class="muted" style="font-weight:500;">(${esc(sp.category)})</span>` : ""}</div>`
      : "";
    return (
      headerHtml +
      groups
        .map((grp) => {
          const rows = standings[grp];
          const tiedGroups = getGroupTiedTeams(rows);
          const tiedIdSet = new Set(tiedGroups.flat().map((t) => t.schoolId));
          const drawInfo = state.groupTieDraws?.[`${spId}__${grp}`];
          const tieAlertHtml = tiedGroups.length
            ? drawInfo
              ? `<div class="tie-alert-resolved">
                  <span>✅ <strong>ตัดสินผลคะแนนเท่ากันแล้ว (${drawInfo.method === "DIGITAL_DRAW" ? "สุ่มในระบบ" : "จับสลากหน้างาน"}):</strong> ${esc((drawInfo.names || []).map((n, i) => `ที่ ${i + 1} ${n}`).join(" • "))}</span>
                  ${isAdminUser ? `<button type="button" class="btn btn-outline btn-sm" onclick="clearGroupTieDraw('${spId}', '${esc(grp)}')">↺ จับสลากใหม่</button>` : ""}
                </div>`
              : `<div class="tie-alert-pending">
                  <div>⚠️ <strong>แจ้งเตือน: มีทีมคะแนนและสถิติเท่ากันทุกประการใน ${esc(grp)}</strong> (${tiedGroups.map((tg) => tg.map((t) => esc(t.schoolName)).join(" เท่ากับ ")).join(" / ")}) → <em>ต้องตัดสินด้วยการจับสลาก</em></div>
                  ${
                    isAdminUser
                      ? `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;">
                          <button type="button" class="btn btn-warning btn-sm" onclick="drawGroupTie('${spId}', '${esc(grp)}', 'DIGITAL')">🎲 สุ่มจับสลากในระบบ</button>
                          <button type="button" class="btn btn-outline btn-sm" onclick="drawGroupTie('${spId}', '${esc(grp)}', 'MANUAL')">📝 บันทึกผลจับสลากหน้างาน</button>
                        </div>`
                      : ""
                  }
                </div>`
            : "";
          return `
      <h4 style="margin: 10px 0 6px; color: var(--primary);">${esc(grp)}</h4>
      <div class="table-wrap" style="margin-bottom:14px;">
        <table class="data-table standings-table">
          <thead><tr><th>#</th><th>โรงเรียน</th><th>แข่ง</th><th>ชนะ</th><th>เสมอ</th><th>แพ้</th><th>ได้-เสีย</th><th>แต้ม</th></tr></thead>
          <tbody>
            ${rows
              .map(
                (r, i) => `
              <tr class="${tiedIdSet.has(r.schoolId) ? "standings-row-tied" : ""}">
                <td>${i + 1}</td><td><strong>${esc(r.schoolName)}</strong>${tiedIdSet.has(r.schoolId) && !drawInfo ? ` <span class="badge standings-tie-badge">⚖️ เท่ากัน</span>` : ""}</td>
                <td>${r.played}</td><td>${r.won}</td><td>${r.drawn}</td><td>${r.lost}</td>
                <td>${r.gd >= 0 ? "+" + r.gd : r.gd}</td><td><strong>${r.points}</strong></td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>${tieAlertHtml}`;
        })
        .join("")
    );
  };

  const standingsHtml = targetSportIds.map(renderStandingsForSport).filter(Boolean).join("");
  document.getElementById("standingsContainer").innerHTML =
    standingsHtml || `<div class="empty-state">ยังไม่มีข้อมูลตารางแบ่งกลุ่มสำหรับกีฬาที่เลือก</div>`;

  const stageOrderWeight = (st) => {
    const s = String(st || "");
    if (s.includes("คัดเลือก") || s.includes("ฮีต") || s.includes("ชุดที่")) return 0.5;
    if (s.includes("16")) return 1;
    if (s.includes("8")) return 2;
    if (s.includes("รอง")) return 3;
    if (s.includes("ชิงชนะเลิศ") || s.includes("ชิง")) return 4;
    if (s.includes("อันดับ 3") || s.includes("ที่ 3")) return 99;
    return 0;
  };

  const renderBracketForSport = (spId) => {
    const koMatches = state.matches.filter((m) => m.sportId === spId && !(m.stage || "").startsWith("สาย "));
    if (!koMatches.length) return "";
    const sp = getSport(spId);
    const byStage = {};
    koMatches.forEach((m) => {
      const stageKey =
        m.matchType === "TRACK"
          ? (m.stage || "").includes("ชิง")
            ? "🏆 รอบชิงชนะเลิศ"
            : "🏃 รอบคัดเลือก"
          : m.stage || "รอบแข่งขัน";
      if (!byStage[stageKey]) byStage[stageKey] = [];
      byStage[stageKey].push(m);
    });
    const mainStages = Object.keys(byStage)
      .filter((st) => !(st.includes("อันดับ 3") || st.includes("ที่ 3")))
      .sort((a, b) => stageOrderWeight(a) - stageOrderWeight(b));
    const thirdStages = Object.keys(byStage).filter((st) => st.includes("อันดับ 3") || st.includes("ที่ 3"));

    const headerHtml = showSportHeader
      ? `<div class="sched-sport-group-banner">${esc(sp.icon)} ${esc(sp.name)}${sp.category ? ` <span class="muted" style="font-weight:500;">(${esc(sp.category)})</span>` : ""}</div>`
      : "";
    const renderNode = (m) => (m.matchType === "TRACK" ? renderTrackBracketNodeHtml(m) : renderBracketNodeHtml(m));
    const treeHtml = mainStages.length
      ? `<div class="bracket-tree">
          ${mainStages
            .map(
              (stage) => `
            <div class="bracket-round-col">
              <div class="bracket-round-title">${esc(stage)}</div>
              <div class="bracket-round-matches">
                ${byStage[stage].map(renderNode).join("")}
              </div>
            </div>`
            )
            .join("")}
        </div>`
      : "";
    const thirdHtml = thirdStages.length
      ? `<div class="bracket-third-section">
          ${thirdStages
            .map(
              (stage) => `
            <div class="bracket-round-title bracket-third-title">🥉 ${esc(stage)}</div>
            <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px;">
              ${byStage[stage].map(renderNode).join("")}
            </div>`
            )
            .join("")}
        </div>`
      : "";
    return `${headerHtml}${treeHtml}${thirdHtml}`;
  };

  const bracketHtml = targetSportIds.map(renderBracketForSport).filter(Boolean).join("");
  document.getElementById("bracketContainer").innerHTML =
    bracketHtml || `<div class="empty-state">ยังไม่มีผังรอบไขว้สำหรับกีฬาที่เลือก</div>`;
}

function printDailySchedule() {
  const area = document.getElementById("officialReportPrintArea");
  if (!area) return;
  const rows = getFilteredScheduleMatches();
  if (!rows.length) return showToast("ไม่มีรายการแข่งขันให้พิมพ์ตามตัวกรองที่เลือก", "error");
  const ev = document.getElementById("certEvent")?.value || "การแข่งขันกีฬานักเรียน";
  const dailySportId = document.getElementById("schedDailySportFilter")?.value || "ALL";
  const dailySchoolId = document.getElementById("schedDailySchoolFilter")?.value || "ALL";
  const dailyVenueKey = document.getElementById("schedDailyVenueFilter")?.value || "ALL";
  const sportLabel = dailySportId === "ALL" ? "ทุกชนิดกีฬา" : `${getSport(dailySportId).name} (${getSport(dailySportId).category || ""})`;
  const schoolLabel = dailySchoolId !== "ALL" ? ` • โรงเรียน: ${getSchool(dailySchoolId)?.name || ""}` : "";
  const venueLabel = dailyVenueKey !== "ALL" ? ` • สนาม: ${dailyVenueKey}` : "";
  const dateLabel = state.selectedDate === "ALL" ? "ทุกวันแข่งขัน" : `วันที่ ${state.selectedDate}`;

  area.innerHTML = `
    <h1>🗓️ ตารางการแข่งขันกีฬา</h1>
    <div class="report-sub">${esc(ev)} • ${esc(dateLabel)} • ชนิดกีฬา: ${esc(sportLabel)}${esc(schoolLabel)}${esc(venueLabel)} (ทั้งหมด ${rows.length} คู่)</div>
    <table>
      <thead>
        <tr>
          <th>วันที่</th>
          <th>ลำดับคู่ / เวลา</th>
          <th>ชนิดกีฬา</th>
          <th>รอบ / สาย</th>
          <th>คู่การแข่งขัน</th>
          <th>สนาม</th>
          <th>ผล / สถานะ</th>
        </tr>
      </thead>
      <tbody>
        ${rows
          .map((m) => {
            const sp = getSport(m.sportId);
            const matchTxt = m.matchType === "TRACK" ? `🏃‍♂️ วิ่ง ${(m.lanes || []).filter((l) => l.schoolId || l.athleteName).length} ลู่วิ่ง` : `${teamLabel(m, "A")} vs ${teamLabel(m, "B")}`;
            const statusTxt = m.matchType === "TRACK" ? m.status : m.status === "UPCOMING" ? "รอแข่ง" : `${m.scoreA ?? 0} - ${m.scoreB ?? 0}${m.walkover ? " (W.O.)" : ""}`;
            return `<tr>
              <td>${esc(m.matchDate)}</td>
              <td>${esc(m.matchTime)}${m.approxTime ? ` (${esc(m.approxTime)})` : ""}</td>
              <td>${esc(sp.name)} (${esc(sp.category || "")})</td>
              <td>${esc(m.stage)}</td>
              <td>${esc(matchTxt)}</td>
              <td>${esc(m.venue || "-")}</td>
              <td>${esc(statusTxt)}</td>
            </tr>`;
          })
          .join("")}
      </tbody>
    </table>
  `;
  document.body.classList.add("printing-official-report");
  window.print();
}

function formatHandbookDate(isoDate) {
  if (!isoDate) return "-";
  const m = String(isoDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return isoDate;
  const months = ["", "ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
  const beShort = String((Number(m[1]) + 543) % 100).padStart(2, "0");
  return `${Number(m[3])} ${months[Number(m[2])] || m[2]} ${beShort}`;
}

function normalizeHandbookVenueName(v) {
  const s = String(v || "").trim();
  if (!s) return "";
  return s.replace(/^สนาม\s*(\d+)\s*\(([^)]+)\)$/, "สนามที่ $1 $2").replace(/\s+/g, " ");
}

function normalizeThaiTimeFormat(t) {
  const s = String(t || "").trim();
  if (!s) return "";
  return s.replace(/(\d{1,2}):(\d{2})/g, "$1.$2");
}

function parseMatchOrderNum(t) {
  const m = String(t || "").match(/(\d+)/);
  return m ? Number(m[1]) : 9999;
}

function printHandbookSchedule() {
  const area = document.getElementById("officialReportPrintArea");
  if (!area) return;
  const allMatches = (state.matches || []).slice();
  if (!allMatches.length) return showToast("ยังไม่มีข้อมูลตารางแข่งขันในระบบ", "error");

  const selectedSportId = document.getElementById("schedDailySportFilter")?.value || "ALL";
  const scopedMatches = selectedSportId === "ALL"
    ? allMatches
    : allMatches.filter((m) => m.sportId === selectedSportId);
  if (!scopedMatches.length) return showToast("ไม่มีรายการแข่งขันในชนิดกีฬาที่เลือก", "error");

  const ev = document.getElementById("certEvent")?.value || "การแข่งขันกีฬา-กรีฑานักเรียน เครือข่ายพัฒนาคุณภาพการศึกษาอำเภอภักดีชุมพล ประจำปีการศึกษา 2569";
  const nowStr = new Date().toLocaleString("th-TH", { dateStyle: "medium", timeStyle: "short" });

  // Build handbook-ordered sections matching the 58-page handbook
  const HANDBOOK_SPECS = [
    { key: "TRACK", title: "🏃 กรีฑา (รายการแข่งขัน 101–120 และจัดช่องวิ่ง)", isTrack: true, match: (m) => m.matchType === "TRACK" },
    { key: "FB_K", title: "⚽ ฟุตบอล 7 คน — อนุบาล ผสม", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("ฟุตบอล") && sp.category.includes("อนุบาล") },
    { key: "FB_L1", title: "⚽ ฟุตบอล 7 คน — ช่วงชั้นที่ 1 ผสม", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("ฟุตบอล") && sp.category.includes("ช่วงชั้นที่ 1") },
    { key: "FB_L2", title: "⚽ ฟุตบอล 7 คน — ช่วงชั้นที่ 2 ชาย-หญิง", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("ฟุตบอล") && sp.category.includes("ช่วงชั้นที่ 2") },
    { key: "FB_L3", title: "⚽ ฟุตบอล 7 คน — ช่วงชั้นที่ 3 ชาย-หญิง", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("ฟุตบอล") && sp.category.includes("ช่วงชั้นที่ 3") },
    { key: "VB_L2M", title: "🏐 วอลเลย์บอล — ช่วงชั้นที่ 2 ชาย", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("วอลเลย์") && sp.category.includes("ช่วงชั้นที่ 2") && sp.category.includes("ชาย") },
    { key: "VB_L2F", title: "🏐 วอลเลย์บอล — ช่วงชั้นที่ 2 หญิง", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("วอลเลย์") && sp.category.includes("ช่วงชั้นที่ 2") && sp.category.includes("หญิง") },
    { key: "VB_L3", title: "🏐 วอลเลย์บอล — ช่วงชั้นที่ 3 ชาย-หญิง", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("วอลเลย์") && sp.category.includes("ช่วงชั้นที่ 3") },
    { key: "TK_L2M", title: "🥎 เซปักตะกร้อ — ช่วงชั้นที่ 2 ชาย", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("ตะกร้อ") && sp.category.includes("ช่วงชั้นที่ 2") && sp.category.includes("ชาย") },
    { key: "TK_L2F", title: "🥎 เซปักตะกร้อ — ช่วงชั้นที่ 2 หญิง", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("ตะกร้อ") && sp.category.includes("ช่วงชั้นที่ 2") && sp.category.includes("หญิง") },
    { key: "TK_L3", title: "🥎 เซปักตะกร้อ — ช่วงชั้นที่ 3 ชาย-หญิง", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("ตะกร้อ") && sp.category.includes("ช่วงชั้นที่ 3") },
    { key: "PT_L2M", title: "🟡 เปตอง — ช่วงชั้นที่ 2 ชาย", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("เปตอง") && sp.category.includes("ช่วงชั้นที่ 2") && sp.category.includes("ชาย") },
    { key: "PT_L2F", title: "🟡 เปตอง — ช่วงชั้นที่ 2 หญิง", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("เปตอง") && sp.category.includes("ช่วงชั้นที่ 2") && sp.category.includes("หญิง") },
    { key: "PT_L3M", title: "🟡 เปตอง — ช่วงชั้นที่ 3 ชาย", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("เปตอง") && sp.category.includes("ช่วงชั้นที่ 3") && sp.category.includes("ชาย") },
    { key: "PT_L3F", title: "🟡 เปตอง — ช่วงชั้นที่ 3 หญิง", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("เปตอง") && sp.category.includes("ช่วงชั้นที่ 3") && sp.category.includes("หญิง") },
    { key: "TT_L2M", title: "🏓 เทเบิลเทนนิส — ช่วงชั้นที่ 2 ชาย", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("เทเบิล") && sp.category.includes("ช่วงชั้นที่ 2") && sp.category.includes("ชาย") },
    { key: "TT_L2F", title: "🏓 เทเบิลเทนนิส — ช่วงชั้นที่ 2 หญิง", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("เทเบิล") && sp.category.includes("ช่วงชั้นที่ 2") && sp.category.includes("หญิง") },
    { key: "TT_L3M", title: "🏓 เทเบิลเทนนิส — ช่วงชั้นที่ 3 ชาย", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("เทเบิล") && sp.category.includes("ช่วงชั้นที่ 3") && sp.category.includes("ชาย") },
    { key: "TT_L3F", title: "🏓 เทเบิลเทนนิส — ช่วงชั้นที่ 3 หญิง", match: (m, sp) => m.matchType !== "TRACK" && sp.name.includes("เทเบิล") && sp.category.includes("ช่วงชั้นที่ 3") && sp.category.includes("หญิง") },
  ];

  const usedIds = new Set();
  const sections = [];

  for (const spec of HANDBOOK_SPECS) {
    const items = scopedMatches.filter((m) => {
      if (usedIds.has(m.id)) return false;
      const sp = getSport(m.sportId);
      return spec.match(m, sp);
    });
    if (items.length) {
      items.forEach((m) => usedIds.add(m.id));
      sections.push({ title: spec.title, isTrack: !!spec.isTrack, items });
    }
  }

  // Append any remaining custom sports grouped by sportId
  const extraBySport = {};
  scopedMatches.forEach((m) => {
    if (usedIds.has(m.id)) return;
    if (!extraBySport[m.sportId]) extraBySport[m.sportId] = [];
    extraBySport[m.sportId].push(m);
  });
  Object.entries(extraBySport).forEach(([sid, items]) => {
    const sp = getSport(sid);
    sections.push({
      title: `${sp.icon || "🏅"} ${sp.name} — ${sp.category || ""}`,
      isTrack: items[0]?.matchType === "TRACK",
      items,
    });
  });

  const renderTrackSection = (sec, isFirst) => {
    const sorted = sec.items.slice().sort((a, b) => parseMatchOrderNum(a.matchTime) - parseMatchOrderNum(b.matchTime));
    const heat1 = sorted.find((m) => (m.stage || "").includes("ฮีทที่ 1") && (m.lanes || []).length);
    const heat2 = sorted.find((m) => (m.stage || "").includes("ฮีทที่ 2") && (m.lanes || []).length);
    const l3 = sorted.find((m) => {
      const sp = getSport(m.sportId);
      return (sp.category || "").includes("ช่วงชั้นที่ 3") && (m.lanes || []).length;
    });
    const renderLaneList = (m) => {
      if (!m) return "-";
      return (m.lanes || [])
        .slice()
        .sort((a, b) => Number(a.lane || 99) - Number(b.lane || 99))
        .map((l) => {
          const sc = l.schoolId ? getSchool(l.schoolId) : null;
          const nm = sc ? sc.shortName || sc.name : l.athleteName || "-";
          return `${l.lane}. ${esc(nm)}`;
        })
        .join("<br>");
    };
    return `
      <div class="hb-section ${isFirst ? "hb-section-first" : ""}">
        <div class="hb-sec-head">
          <h2>${esc(sec.title)} (${sorted.length} รายการ)</h2>
          <div class="hb-sec-meta">สนาม: ${esc(sorted[0]?.venue || "สนามกรีฑา โรงเรียนบ้านพัฒนาสามัคคี")} • วันที่ ${esc(formatHandbookDate(sorted[0]?.matchDate))}</div>
        </div>
        <table class="hb-table">
          <thead>
            <tr>
              <th class="hb-center" style="width:76px;">รายการ</th>
              <th class="hb-center" style="width:70px;">เวลา</th>
              <th>ประเภทการแข่งขัน</th>
              <th>รุ่น / เพศ</th>
              <th>รอบ</th>
              <th class="hb-note-col">หมายเหตุ</th>
            </tr>
          </thead>
          <tbody>
            ${sorted
              .map((m) => {
                const sp = getSport(m.sportId);
                const ord = String(m.matchTime || "").replace("รายการที่ ", "");
                const laneInfo = (m.lanes || []).length ? `${m.lanes.length} ลู่` : "รอผลคัดเลือก";
                return `<tr>
                  <td class="hb-center"><strong>${esc(ord)}</strong></td>
                  <td class="hb-center">${esc(normalizeThaiTimeFormat(m.approxTime) || "-")}</td>
                  <td>${esc(sp.name)}</td>
                  <td>${esc(sp.category || "-")}</td>
                  <td>${esc(m.stage || "-")}</td>
                  <td class="hb-center">${esc(laneInfo)}</td>
                </tr>`;
              })
              .join("")}
          </tbody>
        </table>
        <div class="hb-pools-grid" style="grid-template-columns:repeat(3,1fr);">
          <div class="hb-pool-box">
            <div class="hb-pool-title">ช่องวิ่ง อนุบาล / ช.1 / ช.2 — ฮีทที่ 1</div>
            ${renderLaneList(heat1)}
          </div>
          <div class="hb-pool-box">
            <div class="hb-pool-title">ช่องวิ่ง อนุบาล / ช.1 / ช.2 — ฮีทที่ 2</div>
            ${renderLaneList(heat2)}
          </div>
          <div class="hb-pool-box">
            <div class="hb-pool-title">ช่องวิ่ง ช่วงชั้นที่ 3 (100 ม. ชิงฯ)</div>
            ${renderLaneList(l3)}
          </div>
        </div>
      </div>`;
  };

  const renderTeamSection = (sec, isFirst) => {
    const sorted = sec.items.slice().sort((a, b) => {
      const nDiff = parseMatchOrderNum(a.matchTime) - parseMatchOrderNum(b.matchTime);
      if (nDiff !== 0) return nDiff;
      return String(a.matchDate || "").localeCompare(String(b.matchDate || ""));
    });
    const venues = [...new Set(sorted.map((m) => normalizeHandbookVenueName(m.venue)).filter(Boolean))];
    const sportIdsInSec = [...new Set(sorted.map((m) => m.sportId))];

    // Build pool roster boxes per sportId in this section
    const poolBlocksHtml = sportIdsInSec
      .map((sid) => {
        const sp = getSport(sid);
        const byPool = {};
        sorted
          .filter((m) => m.sportId === sid && (m.stage || "").startsWith("สาย "))
          .forEach((m) => {
            if (!byPool[m.stage]) byPool[m.stage] = new Set();
            const a = m.schoolAId ? getSchool(m.schoolAId)?.shortName || getSchool(m.schoolAId)?.name : m.placeholderA;
            const b = m.schoolBId ? getSchool(m.schoolBId)?.shortName || getSchool(m.schoolBId)?.name : m.placeholderB;
            if (a) byPool[m.stage].add(a);
            if (b) byPool[m.stage].add(b);
          });
        const poolNames = Object.keys(byPool).sort();
        if (!poolNames.length) return "";
        const subTitle = sportIdsInSec.length > 1 ? `<div style="font-weight:700;font-size:11.5px;margin:4px 0 4px;">📌 การแบ่งสาย: ${esc(sp.name)} (${esc(sp.category)})</div>` : "";
        return `${subTitle}<div class="hb-pools-grid">
          ${poolNames
            .map((p) => {
              const teams = [...byPool[p]].sort((x, y) => x.localeCompare(y, "th"));
              return `<div class="hb-pool-box">
                <div class="hb-pool-title">${esc(p)} (${teams.length} ทีม)</div>
                ${teams.map((t, i) => `${i + 1}. ${esc(t)}`).join("<br>")}
              </div>`;
            })
            .join("")}
        </div>`;
      })
      .join("");

    const rowsHtml = sorted
      .map((m) => {
        const sp = getSport(m.sportId);
        const ord = String(m.matchTime || "").replace("คู่ที่ ", "");
        const st = m.stage || "";
        const isGroup = st.startsWith("สาย ");
        const poolCol = isGroup ? st.replace("สาย ", "") : "-";
        const noteCol = m.status === "FINISHED"
          ? `${m.scoreA ?? 0} - ${m.scoreB ?? 0}${m.walkover ? " (W.O.)" : ""}`
          : isGroup
          ? ""
          : st.replace(" (ไขว้สาย)", "");
        return `<tr>
          <td class="hb-center" style="white-space:nowrap;">${esc(formatHandbookDate(m.matchDate))}</td>
          <td class="hb-center"><strong>${esc(ord)}</strong></td>
          <td class="hb-center" style="white-space:nowrap;">${esc(normalizeThaiTimeFormat(m.approxTime) || "-")}</td>
          <td class="hb-center">${esc(poolCol)}</td>
          <td class="hb-center" style="white-space:nowrap;">${esc(sp.category || "-")}</td>
          <td>${esc(teamLabel(m, "A"))} <strong>VS</strong> ${esc(teamLabel(m, "B"))}</td>
          <td class="hb-center hb-note-col">${esc(noteCol)}</td>
        </tr>`;
      })
      .join("");

    return `
      <div class="hb-section ${isFirst ? "hb-section-first" : ""}">
        <div class="hb-sec-head">
          <h2>${esc(sec.title)} (${sorted.length} คู่)</h2>
          <div class="hb-sec-meta">สนาม: ${esc(venues.join(" / ") || "-")}</div>
        </div>
        ${poolBlocksHtml}
        <table class="hb-table">
          <thead>
            <tr>
              <th class="hb-center" style="width:68px;">ว/ด/ป</th>
              <th class="hb-center" style="width:42px;">คู่ที่</th>
              <th class="hb-center" style="width:60px;">เวลา</th>
              <th class="hb-center" style="width:36px;">สาย</th>
              <th class="hb-center" style="width:92px;">ประเภท</th>
              <th>คู่แข่งขัน</th>
              <th class="hb-center hb-note-col">ผลการแข่งขัน / หมายเหตุ</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>`;
  };

  // Summary TOC page when printing ALL sports
  let tocHtml = "";
  if (selectedSportId === "ALL" && sections.length > 1) {
    tocHtml = `
      <div class="hb-section hb-section-first">
        <div class="hb-sec-head" style="text-align:center;">
          <h1 style="margin:0 0 4px;font-size:19px;">📚 ตารางการแข่งขันทั้งหมด (แยกตามชนิดกีฬา — เทียบสูจิบัตร)</h1>
          <div class="hb-sec-meta">${esc(ev)}</div>
          <div class="hb-sec-meta">พิมพ์จากระบบจริงเมื่อ ${esc(nowStr)} • รวมทั้งหมด <strong>${scopedMatches.length} รายการ/คู่</strong> (${sections.length} หมวด)</div>
        </div>
        <table class="hb-table">
          <thead>
            <tr>
              <th class="hb-center" style="width:46px;">ลำดับ</th>
              <th>ชนิดกีฬา / รุ่น</th>
              <th class="hb-center" style="width:82px;">จำนวนคู่</th>
              <th>สนามแข่งขัน</th>
            </tr>
          </thead>
          <tbody>
            ${sections
              .map((sec, idx) => {
                const venues = [...new Set(sec.items.map((m) => normalizeHandbookVenueName(m.venue)).filter(Boolean))].join(", ") || "-";
                return `<tr>
                  <td class="hb-center">${idx + 1}</td>
                  <td><strong>${esc(sec.title)}</strong></td>
                  <td class="hb-center">${sec.items.length}</td>
                  <td>${esc(venues)}</td>
                </tr>`;
              })
              .join("")}
            <tr>
              <td colspan="2" style="text-align:right;font-weight:700;">รวมทั้งหมด</td>
              <td class="hb-center" style="font-weight:700;">${scopedMatches.length}</td>
              <td></td>
            </tr>
          </tbody>
        </table>
      </div>`;
  }

  const bodyHtml = sections
    .map((sec, idx) => {
      const isFirst = !tocHtml && idx === 0;
      return sec.isTrack ? renderTrackSection(sec, isFirst) : renderTeamSection(sec, isFirst);
    })
    .join("");

  area.innerHTML = tocHtml + bodyHtml;
  document.body.classList.add("printing-official-report");
  window.print();
}

window.selectDate = (d) => {
  state.selectedDate = d;
  renderScheduleTab();
};

// ==================== AUTH STATE LISTENER ====================
const ADMIN_SESSION_NONCE_PREFIX = "sportscore_adm_session_nonce_";
let _freshLoginInProgress = false;
let _kickingStaleAdminSession = false;

function getLocalAdminSessionNonce(uid) {
  try {
    return localStorage.getItem(ADMIN_SESSION_NONCE_PREFIX + uid) || "";
  } catch (_) {
    return "";
  }
}

function setLocalAdminSessionNonce(uid, nonce) {
  try {
    if (nonce) localStorage.setItem(ADMIN_SESSION_NONCE_PREFIX + uid, nonce);
    else localStorage.removeItem(ADMIN_SESSION_NONCE_PREFIX + uid);
  } catch (_) {}
}

function generateAdminSessionNonce() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function revokeOtherAdminSessions(user, reason = "MANUAL") {
  if (!user?.uid) return null;
  const newNonce = generateAdminSessionNonce();
  // Persist locally FIRST so this device's live snapshot matches immediately
  setLocalAdminSessionNonce(user.uid, newNonce);
  await setDoc(
    doc(db, "users", user.uid),
    { adminSessionNonce: newNonce, sessionRevokedAtMs: Date.now(), sessionRevokedReason: reason },
    { merge: true }
  );
  logAuditEvent(
    "REVOKE_ADMIN_SESSIONS",
    "users",
    user.uid,
    reason === "PASSWORD_CHANGE"
      ? `บังคับออกจากระบบแอดมินเครื่องอื่นอัตโนมัติหลังเปลี่ยนรหัสผ่าน (${user.email})`
      : `สั่งเตะเครื่องอื่นที่ล็อกอินแอดมินออกทั้งหมด (${user.email})`
  );
  return newNonce;
}

async function kickStaleAdminSessionIfNeeded(uid, remoteNonce) {
  if (!uid || !remoteNonce || _freshLoginInProgress || _kickingStaleAdminSession) return false;
  const localNonce = getLocalAdminSessionNonce(uid);
  if (localNonce === remoteNonce) return false;
  _kickingStaleAdminSession = true;
  try {
    setLocalAdminSessionNonce(uid, "");
    await signOut(auth);
    showToast("🔒 บัญชีแอดมินถูกสั่งออกจากระบบจากเครื่องอื่น (หรือมีการเปลี่ยนรหัสผ่าน) กรุณาเข้าสู่ระบบใหม่", "error");
  } finally {
    _kickingStaleAdminSession = false;
  }
  return true;
}

function listenAuthState() {
  onAuthStateChanged(auth, async (user) => {
    state.user = user;
    if (state.unsubOwnAthletes) { state.unsubOwnAthletes(); state.unsubOwnAthletes = null; }
    if (state.unsubAllAthletes) { state.unsubAllAthletes(); state.unsubAllAthletes = null; }
    if (state.unsubAllUsers) { state.unsubAllUsers(); state.unsubAllUsers = null; }
    if (state.unsubUserPresence) { state.unsubUserPresence(); state.unsubUserPresence = null; }
    if (state.unsubStaffChat) { state.unsubStaffChat(); state.unsubStaffChat = null; }
    if (state.unsubAuditLogs) { state.unsubAuditLogs(); state.unsubAuditLogs = null; }
    clearInterval(window._presenceTimer);
    window._presenceTimer = null;

    if (!user) {
      state.userProfile = null;
      state.ownAthletes = [];
      state.allUsers = [];
      state.userPresenceMap = {};
      renderStaffChatMessages([]);
      updateAuthUI();
      return;
    }

    state.staffChatLimit = 80;
    state.staffChatLoadingOlder = false;
    subscribeStaffChat();

    const snap = await getDoc(doc(db, "users", user.uid));
    state.userProfile = snap.exists() ? snap.data() : null;

    if (state.userProfile?.role === "admin" && state.userProfile.adminSessionNonce) {
      if (_freshLoginInProgress) {
        setLocalAdminSessionNonce(user.uid, state.userProfile.adminSessionNonce);
      } else {
        const kicked = await kickStaleAdminSessionIfNeeded(user.uid, state.userProfile.adminSessionNonce);
        if (kicked) return;
      }
    }

    updateAuthUI();
    startUserPresenceHeartbeat(user);

    if (state.userProfile?.role === "school") {
      const q = query(collection(db, "athletes"), where("schoolId", "==", user.uid));
      state.unsubOwnAthletes = onSnapshot(q, (s) => {
        state.ownAthletes = s.docs.map((d) => ({ id: d.id, ...d.data() }));
        renderOwnAthletes();
        if (typeof renderSchoolConflictsPanel === "function") renderSchoolConflictsPanel();
      });
      renderSchoolSportCoords();
      renderSchoolMainCoords();
    } else if (state.userProfile?.role === "referee") {
      state.unsubAllAthletes = onSnapshot(collection(db, "athletes"), (s) => {
        state.allAthletes = s.docs.map((d) => ({ id: d.id, ...d.data() }));
        renderRefMatchList();
        if (state.selectedMatchId) syncActiveRefConsole();
      }, (err) => {
        console.warn("Referee athletes listener:", err.message);
      });
    } else if (state.userProfile?.role === "admin") {
      state.unsubAllAthletes = onSnapshot(collection(db, "athletes"), (s) => {
        state.allAthletes = s.docs.map((d) => ({ id: d.id, ...d.data() }));
        renderAdminTables();
        renderOwnAthletes();
        if (typeof renderAdminConflictsPanel === "function") renderAdminConflictsPanel();
        if (typeof renderSchoolConflictsPanel === "function") renderSchoolConflictsPanel();
      });
      state.unsubAllUsers = onSnapshot(collection(db, "users"), (s) => {
        state.allUsers = s.docs.map((d) => ({ id: d.id, ...d.data() }));
        const me = state.allUsers.find((u) => u.id === user.uid);
        if (me?.adminSessionNonce) {
          if (_freshLoginInProgress) {
            setLocalAdminSessionNonce(user.uid, me.adminSessionNonce);
          } else if (getLocalAdminSessionNonce(user.uid) !== me.adminSessionNonce) {
            kickStaleAdminSessionIfNeeded(user.uid, me.adminSessionNonce);
            return;
          }
        }
        renderAdminTables();
      });
      state.unsubUserPresence = onSnapshot(collection(db, "user_presence"), (s) => {
        const map = {};
        s.docs.forEach((d) => { map[d.id] = d.data(); });
        state.userPresenceMap = map;
        renderAdminTables();
      }, (err) => {
        console.warn("user_presence listener:", err.message);
      });
      if (state.unsubAuditLogs) state.unsubAuditLogs();
      const auditQ = query(collection(db, "audit_logs"), orderBy("createdAtMs", "desc"), limit(150));
      state.unsubAuditLogs = onSnapshot(auditQ, (s) => {
        state.auditLogs = s.docs.map((d) => ({ id: d.id, ...d.data() }));
        renderAdminAuditLogs();
      }, (err) => {
        console.warn("audit_logs listener:", err.message);
      });
    }
  });
}

function updateAuthUI() {
  const role = state.userProfile?.role;
  const isStaff = !!state.user && ["admin", "referee", "school"].includes(role);
  document.getElementById("staffChatFab")?.classList.toggle("hidden", !isStaff);
  if (!isStaff) document.getElementById("staffChatModal")?.classList.add("hidden");

  const roleShortLbl = role === "admin" ? "แอดมิน" : role === "referee" ? "กรรมการ" : role === "school" ? "โรงเรียน" : "เจ้าหน้าที่";
  const staffMenuLabelEl = document.getElementById("staffMenuLabel");
  if (staffMenuLabelEl) staffMenuLabelEl.textContent = roleShortLbl;
  const mobileStaffMenuLabelEl = document.getElementById("mobileStaffMenuLabel");
  if (mobileStaffMenuLabelEl) mobileStaffMenuLabelEl.textContent = roleShortLbl;

  // Referee UI
  document.getElementById("refLoginBox").classList.toggle("hidden", role === "referee" || role === "admin");
  document.getElementById("refWorkspace").classList.toggle("hidden", role !== "referee" && role !== "admin");
  document.getElementById("refChangePwdBtn")?.classList.toggle("hidden", role !== "referee");
  if (role === "referee" || role === "admin") {
    document.getElementById("refNameDisplay").textContent = `${state.userProfile.name || state.user.email} (${role})`;
    const refGrid = document.getElementById("refWorkspaceGrid");
    if (refGrid && !state.selectedMatchId) {
      refGrid.classList.remove("is-focus-mode", "is-scoring-active");
    }
    if (role === "admin") {
      refSavedFilters.onlyMine = false;
      const onlyMineEl = document.getElementById("refOnlyMineCheckbox");
      if (onlyMineEl) onlyMineEl.checked = false;
    }
    populateRefSportFilterOptions();
    renderRefMatchList();
  }

  // School UI (allow both school and admin impersonation)
  const isSchoolOrAdmin = role === "school" || role === "admin";
  document.getElementById("schoolLoginBox").classList.toggle("hidden", isSchoolOrAdmin);
  document.getElementById("schoolWorkspace").classList.toggle("hidden", !isSchoolOrAdmin);
  document.getElementById("adminSchoolImpersonateBar")?.classList.toggle("hidden", role !== "admin");
  if (role === "school") {
    document.getElementById("schoolNameDisplay").textContent = state.userProfile.name || state.user.email;
  } else if (role === "admin") {
    const sel = document.getElementById("adminSchoolImpersonateSelect");
    const activeScId = getActiveSchoolIdForPortal();
    if (sel) {
      sel.innerHTML = state.schools.length
        ? state.schools.map((s) => `<option value="${s.id}">${esc(s.name)} (${esc(s.shortName)})</option>`).join("")
        : `<option value="">-- ยังไม่มีโรงเรียนในระบบ --</option>`;
      if (activeScId) sel.value = activeScId;
    }
    const activeSc = getSchool(activeScId);
    document.getElementById("schoolNameDisplay").textContent = activeSc
      ? `${activeSc.name} (👑 แอดมินจัดการแทน)`
      : "กรุณาเพิ่มโรงเรียนในหน้าแอดมินก่อน";
    renderOwnAthletes();
    renderSchoolSportCoords();
    renderSchoolMainCoords();
  }

  // Admin UI
  document.getElementById("adminLoginBox").classList.toggle("hidden", role === "admin");
  document.getElementById("adminWorkspace").classList.toggle("hidden", role !== "admin");

  populateCertOptions();
  renderContactsTab();
}

async function handleLogin(email, password, expectedRole) {
  _freshLoginInProgress = true;
  try {
    const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
    const snap = await getDoc(doc(db, "users", cred.user.uid));
    const prof = snap.exists() ? snap.data() : null;
    if (!prof || (expectedRole === "admin" && prof.role !== "admin") ||
        (expectedRole === "school" && prof.role !== "school") ||
        (expectedRole === "referee" && prof.role !== "referee" && prof.role !== "admin")) {
      await signOut(auth);
      showToast("บัญชีนี้ไม่มีสิทธิ์เข้าใช้งานส่วนนี้", "error");
      return;
    }
    if (prof.role === "admin" && prof.adminSessionNonce) {
      setLocalAdminSessionNonce(cred.user.uid, prof.adminSessionNonce);
    }
    showToast("เข้าสู่ระบบสำเร็จ", "success");
  } catch (err) {
    showToast("อีเมลหรือรหัสผ่านไม่ถูกต้อง: " + err.message, "error");
  } finally {
    setTimeout(() => { _freshLoginInProgress = false; }, 1200);
  }
}

document.getElementById("refLoginForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const refId = document.getElementById("refLoginSelect").value;
  const ref = getReferee(refId);
  if (!ref || !ref.loginEmail) {
    showToast("กรุณาเลือกชื่อกรรมการให้ถูกต้อง", "error");
    return;
  }
  handleLogin(ref.loginEmail, document.getElementById("refPwdInput").value, "referee");
});

document.getElementById("schoolLoginForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const schoolId = document.getElementById("schoolLoginSelect").value;
  const school = getSchool(schoolId);
  if (!school || !school.loginEmail) {
    showToast("กรุณาเลือกชื่อโรงเรียนให้ถูกต้อง", "error");
    return;
  }
  handleLogin(school.loginEmail, document.getElementById("schoolPwdInput").value, "school");
});

document.getElementById("adminLoginForm").addEventListener("submit", (e) => {
  e.preventDefault();
  handleLogin(document.getElementById("adminEmailInput").value, document.getElementById("adminPwdInput").value, "admin");
});

["refLogoutBtn", "schoolLogoutBtn", "adminLogoutBtn"].forEach((id) => {
  document.getElementById(id).addEventListener("click", async () => {
    if (state.user) {
      await setDoc(doc(db, "user_presence", state.user.uid), { isOnline: false, lastSeenAtMs: Date.now() }, { merge: true }).catch(() => {});
    }
    await signOut(auth);
    showToast("ออกจากระบบแล้ว", "info");
  });
});

function startUserPresenceHeartbeat(user) {
  if (!user) return;
  window._presenceLastWrittenAt = 0;
  const writePresence = (isLogin = false) => {
    const activeUser = state.user;
    if (!activeUser) return;
    const now = Date.now();
    const payload = {
      role: state.userProfile?.role || "",
      name: state.userProfile?.name || activeUser.email || "",
      isOnline: true,
      lastSeenAtMs: now,
    };
    if (isLogin) payload.lastLoginAtMs = now;
    window._presenceLastWrittenAt = now;
    setDoc(doc(db, "user_presence", activeUser.uid), payload, { merge: true }).catch(() => {});
  };
  writePresence(true);
  clearInterval(window._presenceTimer);
  window._presenceTimer = setInterval(() => {
    if (document.visibilityState !== "hidden") {
      writePresence(false);
    }
  }, 180000);
  if (!window._presenceVisibilityBound) {
    window._presenceVisibilityBound = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && state.user && Date.now() - (window._presenceLastWrittenAt || 0) >= 150000) {
        writePresence(false);
      }
    });
  }
}

function isUserOnlineNow(uid) {
  const p = state.userPresenceMap?.[uid];
  return !!(p && p.isOnline && Date.now() - (p.lastSeenAtMs || 0) < 5 * 60 * 1000);
}

function formatPresenceBadge(uid) {
  const p = state.userPresenceMap?.[uid];
  if (!p) return `<span class="badge" style="background:#f1f5f9;color:#64748b;font-size:0.72rem;">⚫ ยังไม่เคยเข้า</span>`;
  if (isUserOnlineNow(uid)) return `<span class="badge" style="background:#dcfce7;color:#166534;font-size:0.72rem;">🟢 ออนไลน์อยู่</span>`;
  const ts = p.lastSeenAtMs || p.lastLoginAtMs;
  let tStr = "ออฟไลน์";
  if (ts) {
    try {
      const d = new Date(ts);
      tStr = `ล่าสุด ${d.toLocaleDateString("th-TH", { day: "2-digit", month: "2-digit" })} ${d.toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" })}`;
    } catch {}
  }
  return `<span class="badge" style="background:#fef3c7;color:#92400e;font-size:0.72rem;">🕒 ${esc(tStr)}</span>`;
}

// ==================== 3. REFEREE CONSOLE ====================
function getCurrentRefIdentity() {
  return {
    id: state.userProfile?.refereeId || state.user?.uid || null,
    name: state.userProfile?.name || state.user?.email || "กรรมการ",
  };
}

function matchesSportGender(sp, genderFilter) {
  if (!genderFilter || genderFilter === "ALL") return true;
  const text = `${sp?.category || ""} ${sp?.name || ""}`;
  const isMixed = text.includes("ชาย-หญิง") || text.includes("ผสม") || text.includes("รวม");
  if (genderFilter === "ผสม") {
    return isMixed || (!text.includes("ชาย") && !text.includes("หญิง"));
  }
  if (genderFilter === "ชาย") {
    return text.includes("ชาย") && !isMixed;
  }
  if (genderFilter === "หญิง") {
    return text.includes("หญิง") && !isMixed;
  }
  return text.includes(genderFilter);
}

function saveRefFilterState() {
  try {
    refSavedFilters.level = document.getElementById("refLevelFilter")?.value || "ALL";
    refSavedFilters.gender = document.getElementById("refGenderFilter")?.value || "ALL";
    refSavedFilters.status = document.getElementById("refStatusFilter")?.value || "ACTIVE";
    refSavedFilters.onlyMine = Boolean(document.getElementById("refOnlyMineCheckbox")?.checked);
    localStorage.setItem("sportscore_ref_filters_v1", JSON.stringify(refSavedFilters));
  } catch (_) {}
}

let refSavedRestoredOnce = false;

function populateRefSportFilterOptions() {
  if (!refSavedRestoredOnce) {
    refSavedRestoredOnce = true;
    if (document.getElementById("refGenderFilter")) document.getElementById("refGenderFilter").value = refSavedFilters.gender;
    if (document.getElementById("refStatusFilter")) document.getElementById("refStatusFilter").value = refSavedFilters.status;
    if (document.getElementById("refOnlyMineCheckbox")) document.getElementById("refOnlyMineCheckbox").checked = refSavedFilters.onlyMine;
  }

  document.querySelectorAll("#refTypePills .pill-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.type === refSavedFilters.type);
  });

  const refLevelSel = document.getElementById("refLevelFilter");
  if (refLevelSel) {
    const prevLvl = refLevelSel.value !== "ALL" ? refLevelSel.value : refSavedFilters.level || "ALL";
    const levels = [...new Set((state.sports || []).map((s) => extractSportLevel(s.category)).filter(Boolean))].sort((a, b) => {
      const wDiff = getSportLevelWeight(a) - getSportLevelWeight(b);
      return wDiff !== 0 ? wDiff : a.localeCompare(b, "th", { numeric: true });
    });
    refLevelSel.innerHTML =
      `<option value="ALL">🎓 ทุกช่วงชั้น / รุ่น</option>` +
      levels.map((lv) => `<option value="${esc(lv)}">${esc(lv)}</option>`).join("");
    refLevelSel.value = [...refLevelSel.options].some((o) => o.value === prevLvl) ? prevLvl : "ALL";
  }

  const explorerEl = document.getElementById("refSportCardExplorer");
  if (!explorerEl) return;
  const typeFilter = refSavedFilters.type || "ALL";
  const statusFilter = document.getElementById("refStatusFilter")?.value || "ACTIVE";
  const onlyMine = Boolean(document.getElementById("refOnlyMineCheckbox")?.checked);
  const curRef = getCurrentRefIdentity();

  const typeSports = (state.sports || []).filter((s) => typeFilter === "ALL" || (s.sportType || "TEAM") === typeFilter);
  const uniqueMain = [];
  const seenNames = new Set();
  typeSports.forEach((s) => {
    if (s.name && !seenNames.has(s.name)) {
      seenNames.add(s.name);
      uniqueMain.push({ name: s.name, icon: s.icon || "🏅" });
    }
  });

  if (refSavedFilters.mainSport !== "ALL" && !seenNames.has(refSavedFilters.mainSport)) {
    refSavedFilters.mainSport = "ALL";
  }
  const activeMain = refSavedFilters.mainSport || "ALL";

  const baseMatches = (state.matches || []).filter((m) => {
    const sp = getSport(m.sportId);
    const mType = m.matchType || sp.sportType || "TEAM";
    if (typeFilter !== "ALL" && mType !== typeFilter) return false;
    if (statusFilter === "ACTIVE" && m.status === "FINISHED") return false;
    if (statusFilter === "FINISHED" && m.status !== "FINISHED") return false;
    if (onlyMine && curRef.id && m.refereeId !== curRef.id && m.activeRefereeId !== curRef.id) return false;
    return true;
  });

  if (!uniqueMain.length) {
    explorerEl.innerHTML = `<div class="muted" style="text-align:center;font-size:0.84rem;padding:8px;">ยังไม่มีชนิดกีฬาในหมวดนี้</div>`;
    return;
  }

  // STEP 1: Choose Main Sport (Big Cards)
  if (activeMain === "ALL") {
    const typeTitle = typeFilter === "TRACK" ? "🏃‍♂️ เลือกรายการกรีฑา" : typeFilter === "TEAM" ? "⚽ เลือกชนิดกีฬาทีม" : "🏅 เลือกชนิดกีฬาที่ตัดสิน";
    explorerEl.innerHTML = `
      <div class="sport-explorer-header">
        <div class="sport-explorer-title">${typeTitle} <span class="muted" style="font-weight:500;">(${uniqueMain.length})</span></div>
      </div>
      <div class="sport-big-cards-grid">
        ${uniqueMain
          .map((u) => {
            const spMatches = baseMatches.filter((m) => getSport(m.sportId).name === u.name);
            const liveCnt = spMatches.filter((m) => m.status === "LIVE").length;
            return `
            <button type="button" class="sport-big-card" data-ref-sport="${esc(u.name)}">
              <div>
                <div class="sport-big-card-title">${esc(u.name)}</div>
                <div class="sport-big-card-sub">${liveCnt > 0 ? `<span style="color:#dc2626;">🔴 สด ${liveCnt}</span> • ` : ""}${spMatches.length} คู่</div>
              </div>
              <span class="sport-big-card-icon">${esc(u.icon)}</span>
            </button>`;
          })
          .join("")}
      </div>`;
    return;
  }

  const mainInfo = uniqueMain.find((u) => u.name === activeMain);
  const subSports = typeSports.filter((s) => s.name === activeMain);
  const mainMatches = baseMatches.filter((m) => getSport(m.sportId).name === activeMain);
  const curGender = document.getElementById("refGenderFilter")?.value || "ALL";
  const availableGenders = ["ชาย", "หญิง", "ผสม"].filter((g) => subSports.some((s) => matchesSportGender(s, g)));
  const genderMeta = {
    ชาย: { label: "ประเภทชาย", icon: "👦", cls: "is-boy" },
    หญิง: { label: "ประเภทหญิง", icon: "👧", cls: "is-girl" },
    ผสม: { label: "ประเภทผสม / รวม", icon: "🤝", cls: "" },
  };

  // STEP 2: Choose Gender (Big Cards)
  if (curGender === "ALL" && availableGenders.length > 0) {
    explorerEl.innerHTML = `
      <div class="sport-explorer-header">
        <div class="sport-explorer-title">${esc(mainInfo?.icon || "🏅")} ${esc(activeMain)} <span class="muted">› เลือกเพศ</span></div>
        <button type="button" class="btn btn-outline btn-sm" data-ref-back="root" style="background:#fff;">← ทุกกีฬา</button>
      </div>
      <div class="sport-big-cards-grid">
        ${availableGenders
          .map((g) => {
            const gMatches = mainMatches.filter((m) => matchesSportGender(getSport(m.sportId), g));
            const liveCnt = gMatches.filter((m) => m.status === "LIVE").length;
            const meta = genderMeta[g];
            return `
            <button type="button" class="sport-big-card ${meta.cls}" data-ref-gender="${g}">
              <div>
                <div class="sport-big-card-title">${meta.label}</div>
                <div class="sport-big-card-sub">${liveCnt > 0 ? `<span style="color:#dc2626;">🔴 สด ${liveCnt}</span> • ` : ""}${gMatches.length} คู่</div>
              </div>
              <span class="sport-big-card-icon">${meta.icon}</span>
            </button>`;
          })
          .join("")}
      </div>`;
    return;
  }

  // STEP 3: Choose Grade Level (Big Cards)
  const genderSports = curGender === "ALL" ? subSports : subSports.filter((s) => matchesSportGender(s, curGender));
  const genderMatches = curGender === "ALL" ? mainMatches : mainMatches.filter((m) => matchesSportGender(getSport(m.sportId), curGender));
  const levels = [...new Set(genderSports.map((s) => extractSportLevel(s.category)).filter(Boolean))].sort((a, b) => {
    const wDiff = getSportLevelWeight(a) - getSportLevelWeight(b);
    return wDiff !== 0 ? wDiff : a.localeCompare(b, "th", { numeric: true });
  });
  const curLevel = document.getElementById("refLevelFilter")?.value || "ALL";
  const gText = genderMeta[curGender]?.label || "";

  explorerEl.innerHTML = `
    <div class="sport-explorer-header">
      <div class="sport-explorer-title">${esc(mainInfo?.icon || "🏅")} ${esc(activeMain)}${gText ? ` › ${gText}` : ""} <span class="muted">› เลือกระดับชั้น</span></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        ${availableGenders.length > 0 ? `<button type="button" class="btn btn-outline btn-sm" data-ref-back="gender" style="background:#fff;">← เลือกเพศ</button>` : ""}
        <button type="button" class="btn btn-outline btn-sm" data-ref-back="root" style="background:#fff;">🏠 ทุกกีฬา</button>
      </div>
    </div>
    <div class="sport-big-cards-grid">
      <button type="button" class="sport-big-card ${curLevel === "ALL" ? "is-active" : ""}" data-ref-level="ALL">
        <div>
          <div class="sport-big-card-title">ทุกระดับชั้น</div>
          <div class="sport-big-card-sub">${genderMatches.length} คู่</div>
        </div>
        <span class="sport-big-card-icon">🎓</span>
      </button>
      ${levels
        .map((lv) => {
          const lvMatches = genderMatches.filter((m) => extractSportLevel(getSport(m.sportId).category) === lv);
          const liveCnt = lvMatches.filter((m) => m.status === "LIVE").length;
          return `
          <button type="button" class="sport-big-card ${curLevel === lv ? "is-active" : ""}" data-ref-level="${esc(lv)}">
            <div>
              <div class="sport-big-card-title">${esc(lv)}</div>
              <div class="sport-big-card-sub">${liveCnt > 0 ? `<span style="color:#dc2626;">🔴 สด ${liveCnt}</span> • ` : ""}${lvMatches.length} คู่</div>
            </div>
            <span class="sport-big-card-icon">🏷️</span>
          </button>`;
        })
        .join("")}
    </div>`;
}

function renderRefMatchList() {
  const listEl = document.getElementById("refMatchList");
  if (!listEl) return;
  const typeFilter = refSavedFilters.type || "ALL";
  const mainSportFilter = refSavedFilters.mainSport || "ALL";
  const levelFilter = document.getElementById("refLevelFilter")?.value || "ALL";
  const genderFilter = document.getElementById("refGenderFilter")?.value || "ALL";
  const statusFilter = document.getElementById("refStatusFilter")?.value || "ACTIVE";
  const onlyMine = Boolean(document.getElementById("refOnlyMineCheckbox")?.checked);
  const searchQuery = (document.getElementById("refSearchInput")?.value || "").trim().toLowerCase();
  const curRef = getCurrentRefIdentity();
  const filtered = state.matches.filter((m) => {
    const sp = getSport(m.sportId);
    const mType = m.matchType || sp.sportType || "TEAM";
    if (typeFilter !== "ALL" && mType !== typeFilter) return false;
    if (mainSportFilter !== "ALL" && sp.name !== mainSportFilter) return false;
    if (levelFilter !== "ALL" && extractSportLevel(sp.category) !== levelFilter) return false;
    if (!matchesSportGender(sp, genderFilter)) return false;
    if (statusFilter === "ACTIVE" && m.status === "FINISHED") return false;
    if (statusFilter === "FINISHED" && m.status !== "FINISHED") return false;
    if (onlyMine && curRef.id && m.refereeId !== curRef.id && m.activeRefereeId !== curRef.id) return false;
    if (searchQuery) {
      const scA = m.schoolAId ? getSchool(m.schoolAId) : null;
      const scB = m.schoolBId ? getSchool(m.schoolBId) : null;
      const laneTxt = m.matchType === "TRACK"
        ? (m.lanes || []).map((l) => `${getSchool(l.schoolId)?.shortName || ""} ${getSchool(l.schoolId)?.name || ""} ${l.athleteName || ""}`).join(" ")
        : "";
      const hay = `${teamLabel(m, "A")} ${teamLabel(m, "B")} ${scA?.name || ""} ${scA?.shortName || ""} ${scB?.name || ""} ${scB?.shortName || ""} ${m.placeholderA || ""} ${m.placeholderB || ""} ${sp.name || ""} ${sp.category || ""} ${m.stage || ""} ${m.matchTime || ""} ${m.approxTime || ""} ${laneTxt}`.toLowerCase();
      const hayCompact = hay.replace(/โรงเรียน|ร\.ร\.|\s+/g, "");
      const tokens = searchQuery.split(/\s+/).filter(Boolean);
      const matchedAll = tokens.every((tok) => {
        if (hay.includes(tok)) return true;
        const cleanTok = tok.replace(/^(โรงเรียน|ร\.ร\.)/g, "").trim();
        if (cleanTok && (hay.includes(cleanTok) || hayCompact.includes(cleanTok))) return true;
        const noBanTok = cleanTok.replace(/^บ้าน/, "").trim();
        return noBanTok.length >= 3 && (hay.includes(noBanTok) || hayCompact.includes(noBanTok));
      });
      if (!matchedAll) return false;
    }
    return true;
  });
  const countEl = document.getElementById("refMatchCountLabel");
  if (countEl) countEl.textContent = `(${filtered.length} คู่)`;
  listEl.innerHTML = filtered.length
    ? filtered
        .map((m) => {
          const sp = getSport(m.sportId);
          const isMe = curRef.id && m.activeRefereeId && m.activeRefereeId === curRef.id;
          const assignedRef = m.refereeId ? getReferee(m.refereeId) : null;
          const isTrack = m.matchType === "TRACK";
          const trackFilled = isTrack ? (m.lanes || []).filter((l) => l.schoolId || l.athleteName).length : 0;
          const liveConflicts = m.status !== "FINISHED" ? detectMatchLiveConflicts(m) : [];
          return `
      <div class="ref-match-item ${m.id === state.selectedMatchId ? "selected" : ""}" onclick="selectRefMatch('${m.id}')">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:6px;flex-wrap:wrap;">
          ${matchOrderBadge(m)}
          ${statusBadge(m.status)}
        </div>
        <div style="font-size:0.8rem;font-weight:700;color:var(--primary);margin-bottom:3px;">${esc(sp.icon)} ${esc(sp.name)}${sp.category ? ` <span class="muted" style="font-weight:500;">(${esc(sp.category)})</span>` : ""} • ${esc(m.stage)}</div>
        <div style="font-weight:700;">${isTrack ? `🏃‍♂️ กรีฑา ${trackFilled} ลู่วิ่ง` : `${esc(teamLabel(m, "A"))} (${m.scoreA ?? 0}) vs (${m.scoreB ?? 0}) ${esc(teamLabel(m, "B"))}`}</div>
        <div class="muted" style="font-size:0.78rem;">📅 ${esc(m.matchDate)}${m.venue ? ` • 📍 ${esc(m.venue)}` : ""}</div>
        ${
          liveConflicts.length > 0
            ? `<div style="margin-top:4px;"><span class="badge" style="background:#fef3c7;color:#b45309;font-size:0.72rem;border:1px solid #fcd34d;">⚠️ นักกีฬาติดแข่ง LIVE (${liveConflicts.length})</span></div>`
            : ""
        }
        ${
          m.status === "LIVE" && m.activeRefereeId
            ? `<div style="margin-top:5px;">${
                isMe
                  ? `<span class="badge" style="background:#dcfce7;color:#166534;">🟢 คุณกำลังตัดสินคู่นี้</span>`
                  : `<span class="badge" style="background:#fee2e2;color:#991b1b;">🔒 กำลังตัดสินโดย: ${esc(m.activeRefereeName || "กรรมการท่านอื่น")}</span>`
              }</div>`
            : assignedRef
            ? `<div class="muted" style="font-size:0.74rem;margin-top:3px;">ผู้รับผิดชอบ: ${esc(assignedRef.name)}</div>`
            : ""
        }
      </div>`;
        })
        .join("")
    : `<div class="empty-state" style="padding:18px;">
        <div>ไม่พบคู่แข่งขันในหมวดที่เลือก${state.matches.length ? ` (ในระบบมีทั้งหมด ${state.matches.length} คู่)` : ""}</div>
        ${
          state.matches.length > 0
            ? `<div class="muted" style="font-size:0.8rem;margin-top:6px;">
                ${
                  onlyMine
                    ? "💡 คุณติ๊ก <strong>เฉพาะคู่ของฉัน</strong> อยู่ (ยังไม่มีคู่ที่มอบหมายชื่อคุณ)"
                    : statusFilter === "ACTIVE" && state.matches.every((x) => x.status === "FINISHED")
                      ? "💡 ทุกคู่แข่งจบแล้ว (กำลังกรองเฉพาะ <strong>รอแข่ง &amp; LIVE</strong>)"
                      : statusFilter === "FINISHED" && state.matches.every((x) => x.status !== "FINISHED")
                        ? "💡 ยังไม่มีคู่ที่แข่งจบ (กำลังกรองเฉพาะ <strong>เฉพาะที่จบแล้ว</strong>)"
                        : "💡 อาจมีตัวกรองกีฬา / เพศ / ช่วงชั้น / ช่องค้นหาค้างอยู่"
                }
              </div>
              <button type="button" class="btn btn-primary btn-sm" style="margin-top:10px;" onclick="document.getElementById('refFilterResetBtn')?.click()">↺ ล้างตัวกรองทั้งหมด (แสดงครบ ${state.matches.length} คู่)</button>`
            : ""
        }
      </div>`;
}

document.getElementById("liveResetFiltersBtn")?.addEventListener("click", () => {
  document.querySelectorAll("#liveTypePills .pill-btn").forEach((b) => b.classList.toggle("active", b.dataset.type === "ALL"));
  const liveVenueEl = document.getElementById("liveVenueFilter");
  if (liveVenueEl) liveVenueEl.value = "ALL";
  window.setLiveStatusQuickFilter("ALL", true);
});

window.clearSchedDailyFilter = (key) => {
  if (key === "school") {
    const el = document.getElementById("schedDailySchoolFilter");
    if (el) el.value = "ALL";
  } else if (key === "venue") {
    const el = document.getElementById("schedDailyVenueFilter");
    if (el) el.value = "ALL";
  } else if (key === "level") {
    state.schedDailyLevel = "ALL";
    const el = document.getElementById("schedDailyLevelFilter");
    if (el) el.value = "ALL";
    populateDailySchedSportOptions();
  } else if (key === "gender") {
    const el = document.getElementById("schedDailyGenderFilter");
    if (el) el.value = "ALL";
    populateDailySchedSportOptions();
  } else if (key === "sport") {
    const el = document.getElementById("schedDailySportFilter");
    if (el) el.value = "ALL";
    state.schedDailyMainSport = "ALL";
    state.schedDailyLevel = "ALL";
  } else if (key === "search") {
    const el = document.getElementById("schedDailySearch");
    if (el) el.value = "";
  }
  renderScheduleTab();
};

document.getElementById("schedDailySchoolFilter")?.addEventListener("change", renderScheduleTab);
document.getElementById("schedDailyVenueFilter")?.addEventListener("change", renderScheduleTab);
document.getElementById("schedDailySearchScope")?.addEventListener("change", (e) => {
  const inp = document.getElementById("schedDailySearch");
  if (inp) {
    const v = e.target.value;
    inp.placeholder =
      v === "VENUE"
        ? "ค้นหาชื่อสนาม เช่น สนาม 1, เจียงทอง..."
        : v === "ALL"
        ? "ค้นหาทีมที่แข่ง / สนาม / กีฬา / สาย..."
        : "ค้นหาชื่อทีมที่แข่ง / กีฬา / สาย / คู่ที่...";
  }
  renderScheduleTab();
});
document.getElementById("schedDailyResetBtn")?.addEventListener("click", () => {
  state.selectedDate = "ALL";
  state.schedDailyMainSport = "ALL";
  state.schedDailyLevel = "ALL";
  document.querySelectorAll("#schedDailyTypePills .pill-btn").forEach((b) => b.classList.toggle("active", b.dataset.type === "ALL"));
  ["schedDailySchoolFilter", "schedDailyVenueFilter", "schedDailyLevelFilter", "schedDailyGenderFilter", "schedDailySportFilter"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = "ALL";
  });
  const scopeEl = document.getElementById("schedDailySearchScope");
  if (scopeEl) scopeEl.value = "TEAM";
  const searchEl = document.getElementById("schedDailySearch");
  if (searchEl) {
    searchEl.value = "";
    searchEl.placeholder = "ค้นหาชื่อทีมที่แข่ง / กีฬา / สาย / คู่ที่...";
  }
  populateDailySchedSportOptions();
  renderScheduleTab();
});

document.getElementById("schedDailyLevelFilter")?.addEventListener("change", (e) => {
  state.schedDailyLevel = e.target.value || "ALL";
  if (document.getElementById("schedDailySportFilter")) document.getElementById("schedDailySportFilter").value = "ALL";
  populateDailySchedSportOptions();
  renderScheduleTab();
});

document.getElementById("schedDailyGenderFilter")?.addEventListener("change", () => {
  populateDailySchedSportOptions();
  renderScheduleTab();
});

document.getElementById("liveGenderFilter")?.addEventListener("change", () => {
  populateLiveSportOptions();
  renderLiveTab();
});

document.getElementById("liveTypePills")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".pill-btn");
  if (!btn) return;
  document.querySelectorAll("#liveTypePills .pill-btn").forEach((b) => b.classList.remove("active"));
  btn.classList.add("active");
  state.liveSelectedMainSport = "ALL";
  state.liveSelectedLevel = "ALL";
  populateLiveSportOptions();
  renderLiveTab();
});

document.getElementById("liveSportCardExplorer")?.addEventListener("click", (e) => {
  const sportBtn = e.target.closest("[data-drill-sport]");
  if (sportBtn) {
    state.liveSelectedMainSport = sportBtn.dataset.drillSport || "ALL";
    state.liveSelectedLevel = "ALL";
    if (document.getElementById("liveGenderFilter")) document.getElementById("liveGenderFilter").value = "ALL";
    if (document.getElementById("liveSportFilter")) document.getElementById("liveSportFilter").value = "ALL";
    populateLiveSportOptions();
    renderLiveTab();
    return;
  }

  const genderBtn = e.target.closest("[data-drill-gender]");
  if (genderBtn) {
    if (document.getElementById("liveGenderFilter")) document.getElementById("liveGenderFilter").value = genderBtn.dataset.drillGender || "ALL";
    state.liveSelectedLevel = "ALL";
    if (document.getElementById("liveSportFilter")) document.getElementById("liveSportFilter").value = "ALL";
    populateLiveSportOptions();
    renderLiveTab();
    return;
  }

  const levelBtn = e.target.closest("[data-drill-level]");
  if (levelBtn) {
    const nextLvl = levelBtn.dataset.drillLevel || "ALL";
    state.liveSelectedLevel = state.liveSelectedLevel === nextLvl ? "ALL" : nextLvl;
    state.liveVisibleLimit = 60;
    if (document.getElementById("liveSportFilter")) document.getElementById("liveSportFilter").value = "ALL";
    populateLiveSportOptions();
    renderLiveTab();
    toggleLiveSportExplorer(false);
    return;
  }

  const backBtn = e.target.closest("[data-drill-back]");
  if (backBtn) {
    const target = backBtn.dataset.drillBack;
    if (target === "root") {
      state.liveSelectedMainSport = "ALL";
      state.liveSelectedLevel = "ALL";
      if (document.getElementById("liveGenderFilter")) document.getElementById("liveGenderFilter").value = "ALL";
    } else if (target === "gender") {
      state.liveSelectedLevel = "ALL";
      if (document.getElementById("liveGenderFilter")) document.getElementById("liveGenderFilter").value = "ALL";
    }
    if (document.getElementById("liveSportFilter")) document.getElementById("liveSportFilter").value = "ALL";
    populateLiveSportOptions();
    renderLiveTab();
  }
});

document.getElementById("schedDailyTypePills")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".pill-btn");
  if (!btn) return;
  document.querySelectorAll("#schedDailyTypePills .pill-btn").forEach((b) => b.classList.remove("active"));
  btn.classList.add("active");
  state.schedDailyMainSport = "ALL";
  state.schedDailyLevel = "ALL";
  if (document.getElementById("schedDailyGenderFilter")) document.getElementById("schedDailyGenderFilter").value = "ALL";
  if (document.getElementById("schedDailySportFilter")) document.getElementById("schedDailySportFilter").value = "ALL";
  populateDailySchedSportOptions();
  renderScheduleTab();
});

document.getElementById("schedDailySportCardExplorer")?.addEventListener("click", (e) => {
  const sportBtn = e.target.closest("[data-daily-sport]");
  if (sportBtn) {
    state.schedDailyMainSport = sportBtn.dataset.dailySport || "ALL";
    state.schedDailyLevel = "ALL";
    if (document.getElementById("schedDailyGenderFilter")) document.getElementById("schedDailyGenderFilter").value = "ALL";
    if (document.getElementById("schedDailySportFilter")) document.getElementById("schedDailySportFilter").value = "ALL";
    populateDailySchedSportOptions();
    renderScheduleTab();
    return;
  }

  const genderBtn = e.target.closest("[data-daily-gender]");
  if (genderBtn) {
    if (document.getElementById("schedDailyGenderFilter")) document.getElementById("schedDailyGenderFilter").value = genderBtn.dataset.dailyGender || "ALL";
    state.schedDailyLevel = "ALL";
    if (document.getElementById("schedDailySportFilter")) document.getElementById("schedDailySportFilter").value = "ALL";
    populateDailySchedSportOptions();
    renderScheduleTab();
    return;
  }

  const levelBtn = e.target.closest("[data-daily-level]");
  if (levelBtn) {
    const nextLvl = levelBtn.dataset.dailyLevel || "ALL";
    state.schedDailyLevel = state.schedDailyLevel === nextLvl ? "ALL" : nextLvl;
    if (document.getElementById("schedDailySportFilter")) document.getElementById("schedDailySportFilter").value = "ALL";
    populateDailySchedSportOptions();
    renderScheduleTab();
    return;
  }

  const backBtn = e.target.closest("[data-daily-back]");
  if (backBtn) {
    const target = backBtn.dataset.dailyBack;
    if (target === "root") {
      state.schedDailyMainSport = "ALL";
      state.schedDailyLevel = "ALL";
      if (document.getElementById("schedDailyGenderFilter")) document.getElementById("schedDailyGenderFilter").value = "ALL";
    } else if (target === "gender") {
      state.schedDailyLevel = "ALL";
      if (document.getElementById("schedDailyGenderFilter")) document.getElementById("schedDailyGenderFilter").value = "ALL";
    }
    if (document.getElementById("schedDailySportFilter")) document.getElementById("schedDailySportFilter").value = "ALL";
    populateDailySchedSportOptions();
    renderScheduleTab();
  }
});

document.getElementById("schedTypePills")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".pill-btn");
  if (!btn) return;
  document.querySelectorAll("#schedTypePills .pill-btn").forEach((b) => b.classList.remove("active"));
  btn.classList.add("active");
  state.schedSelectedMainSport = "ALL";
  if (document.getElementById("schedGenderFilter")) document.getElementById("schedGenderFilter").value = "ALL";
  if (document.getElementById("schedLevelFilter")) document.getElementById("schedLevelFilter").value = "ALL";
  const schedSel = document.getElementById("scheduleSportFilter");
  if (schedSel) schedSel.value = "ALL";
  populateSchedStandingsSportOptions();
  renderScheduleTab();
});

document.getElementById("schedSportCardExplorer")?.addEventListener("click", (e) => {
  const sportBtn = e.target.closest("[data-sched-sport]");
  if (sportBtn) {
    state.schedSelectedMainSport = sportBtn.dataset.schedSport || "ALL";
    if (document.getElementById("schedGenderFilter")) document.getElementById("schedGenderFilter").value = "ALL";
    if (document.getElementById("schedLevelFilter")) document.getElementById("schedLevelFilter").value = "ALL";
    if (document.getElementById("scheduleSportFilter")) document.getElementById("scheduleSportFilter").value = "ALL";
    populateSchedStandingsSportOptions();
    renderScheduleTab();
    return;
  }

  const genderBtn = e.target.closest("[data-sched-gender]");
  if (genderBtn) {
    if (document.getElementById("schedGenderFilter")) document.getElementById("schedGenderFilter").value = genderBtn.dataset.schedGender || "ALL";
    if (document.getElementById("schedLevelFilter")) document.getElementById("schedLevelFilter").value = "ALL";
    if (document.getElementById("scheduleSportFilter")) document.getElementById("scheduleSportFilter").value = "ALL";
    populateSchedStandingsSportOptions();
    renderScheduleTab();
    return;
  }

  const levelBtn = e.target.closest("[data-sched-level]");
  if (levelBtn) {
    const lvSel = document.getElementById("schedLevelFilter");
    const nextLvl = levelBtn.dataset.schedLevel || "ALL";
    if (lvSel) lvSel.value = lvSel.value === nextLvl ? "ALL" : nextLvl;
    if (document.getElementById("scheduleSportFilter")) document.getElementById("scheduleSportFilter").value = "ALL";
    populateSchedStandingsSportOptions();
    renderScheduleTab();
    return;
  }

  const backBtn = e.target.closest("[data-sched-back]");
  if (backBtn) {
    const target = backBtn.dataset.schedBack;
    if (target === "root") {
      state.schedSelectedMainSport = "ALL";
      if (document.getElementById("schedGenderFilter")) document.getElementById("schedGenderFilter").value = "ALL";
      if (document.getElementById("schedLevelFilter")) document.getElementById("schedLevelFilter").value = "ALL";
    } else if (target === "gender") {
      if (document.getElementById("schedGenderFilter")) document.getElementById("schedGenderFilter").value = "ALL";
      if (document.getElementById("schedLevelFilter")) document.getElementById("schedLevelFilter").value = "ALL";
    }
    if (document.getElementById("scheduleSportFilter")) document.getElementById("scheduleSportFilter").value = "ALL";
    populateSchedStandingsSportOptions();
    renderScheduleTab();
  }
});

["schedLevelFilter", "schedGenderFilter"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", () => {
    const schedSel = document.getElementById("scheduleSportFilter");
    if (schedSel) schedSel.value = "ALL";
    populateSchedStandingsSportOptions();
    renderScheduleTab();
  });
});

document.getElementById("athOpenSportPickerBtn")?.addEventListener("click", () => {
  state.athPickerMainSport = "ALL";
  state.athPickerGender = "ALL";
  const searchEl = document.getElementById("athSportPickerSearch");
  if (searchEl) searchEl.value = "";
  renderAthSportPickerExplorer();
  document.getElementById("athSportPickerModal")?.classList.remove("hidden");
});

document.getElementById("athCloseSportPickerBtn")?.addEventListener("click", () => {
  document.getElementById("athSportPickerModal")?.classList.add("hidden");
});

document.getElementById("athSportPickerModal")?.addEventListener("click", (e) => {
  if (e.target.id === "athSportPickerModal") {
    e.target.classList.add("hidden");
  }
});

document.getElementById("athTypePills")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".pill-btn");
  if (!btn) return;
  document.querySelectorAll("#athTypePills .pill-btn").forEach((b) => b.classList.remove("active"));
  btn.classList.add("active");
  state.athPickerMainSport = "ALL";
  state.athPickerGender = "ALL";
  renderAthSportPickerExplorer();
});

document.getElementById("athSportPickerSearch")?.addEventListener("input", () => {
  renderAthSportPickerExplorer();
});

document.getElementById("athSportPickerExplorer")?.addEventListener("click", (e) => {
  const backBtn = e.target.closest("[data-athpick-back]");
  if (backBtn) {
    const dest = backBtn.dataset.athpickBack;
    if (dest === "root") {
      state.athPickerMainSport = "ALL";
      state.athPickerGender = "ALL";
    } else if (dest === "gender") {
      state.athPickerGender = "ALL";
    }
    renderAthSportPickerExplorer();
    return;
  }
  const sportBtn = e.target.closest("[data-athpick-sport]");
  if (sportBtn) {
    state.athPickerMainSport = sportBtn.dataset.athpickSport || "ALL";
    state.athPickerGender = "ALL";
    renderAthSportPickerExplorer();
    return;
  }
  const genderBtn = e.target.closest("[data-athpick-gender]");
  if (genderBtn) {
    state.athPickerGender = genderBtn.dataset.athpickGender || "ALL";
    renderAthSportPickerExplorer();
    return;
  }
  const finalBtn = e.target.closest("[data-athpick-sportid]");
  if (finalBtn) {
    const sid = finalBtn.dataset.athpickSportid;
    const athSel = document.getElementById("athSport");
    if (athSel && sid) {
      athSel.value = sid;
      updateAthSelectedSportDisplay(false);
      const sp = (state.sports || []).find((s) => s.id === sid);
      const lv = sp ? extractSportLevel(sp.category) : "";
      const gradeEl = document.getElementById("athGrade");
      if (gradeEl && VALID_ATHLETE_GRADES.has(lv)) {
        gradeEl.value = lv;
      }
    }
    document.getElementById("athSportPickerModal")?.classList.add("hidden");
    document.getElementById("athName")?.focus();
  }
});

document.getElementById("admMatchTypePills")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".pill-btn");
  if (!btn) return;
  document.querySelectorAll("#admMatchTypePills .pill-btn").forEach((b) => b.classList.remove("active"));
  btn.classList.add("active");
  populateAdmMatchSportOptions();
});

["admMatchLevelFilter", "admMatchGenderFilter"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", populateAdmMatchSportOptions);
});

document.getElementById("refTypePills")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".pill-btn");
  if (!btn) return;
  refSavedFilters.type = btn.dataset.type || "ALL";
  refSavedFilters.mainSport = "ALL";
  saveRefFilterState();
  populateRefSportFilterOptions();
  renderRefMatchList();
});

document.getElementById("refSportCardExplorer")?.addEventListener("click", (e) => {
  const sportBtn = e.target.closest("[data-ref-sport]");
  if (sportBtn) {
    refSavedFilters.mainSport = sportBtn.dataset.refSport || "ALL";
    if (document.getElementById("refGenderFilter")) document.getElementById("refGenderFilter").value = "ALL";
    if (document.getElementById("refLevelFilter")) document.getElementById("refLevelFilter").value = "ALL";
    saveRefFilterState();
    populateRefSportFilterOptions();
    renderRefMatchList();
    return;
  }

  const genderBtn = e.target.closest("[data-ref-gender]");
  if (genderBtn) {
    if (document.getElementById("refGenderFilter")) document.getElementById("refGenderFilter").value = genderBtn.dataset.refGender || "ALL";
    if (document.getElementById("refLevelFilter")) document.getElementById("refLevelFilter").value = "ALL";
    saveRefFilterState();
    populateRefSportFilterOptions();
    renderRefMatchList();
    return;
  }

  const levelBtn = e.target.closest("[data-ref-level]");
  if (levelBtn) {
    const lvSel = document.getElementById("refLevelFilter");
    const nextLvl = levelBtn.dataset.refLevel || "ALL";
    if (lvSel) lvSel.value = lvSel.value === nextLvl ? "ALL" : nextLvl;
    saveRefFilterState();
    populateRefSportFilterOptions();
    renderRefMatchList();
    return;
  }

  const backBtn = e.target.closest("[data-ref-back]");
  if (backBtn) {
    const target = backBtn.dataset.refBack;
    if (target === "root") {
      refSavedFilters.mainSport = "ALL";
      if (document.getElementById("refGenderFilter")) document.getElementById("refGenderFilter").value = "ALL";
      if (document.getElementById("refLevelFilter")) document.getElementById("refLevelFilter").value = "ALL";
    } else if (target === "gender") {
      if (document.getElementById("refGenderFilter")) document.getElementById("refGenderFilter").value = "ALL";
      if (document.getElementById("refLevelFilter")) document.getElementById("refLevelFilter").value = "ALL";
    }
    saveRefFilterState();
    populateRefSportFilterOptions();
    renderRefMatchList();
  }
});

document.getElementById("refLevelFilter")?.addEventListener("change", () => {
  saveRefFilterState();
  populateRefSportFilterOptions();
  renderRefMatchList();
});
document.getElementById("refGenderFilter")?.addEventListener("change", () => {
  saveRefFilterState();
  populateRefSportFilterOptions();
  renderRefMatchList();
});
document.getElementById("refStatusFilter")?.addEventListener("change", () => {
  saveRefFilterState();
  populateRefSportFilterOptions();
  renderRefMatchList();
});
document.getElementById("refSearchInput")?.addEventListener("input", renderRefMatchList);
document.getElementById("refSearchInput")?.addEventListener("search", renderRefMatchList);
document.getElementById("refOnlyMineCheckbox")?.addEventListener("change", () => {
  saveRefFilterState();
  populateRefSportFilterOptions();
  renderRefMatchList();
});
document.getElementById("refFilterResetBtn")?.addEventListener("click", () => {
  const hasActive = (state.matches || []).some((m) => m.status !== "FINISHED");
  const nextStatus = hasActive ? "ACTIVE" : "ALL";
  refSavedFilters.type = "ALL";
  refSavedFilters.mainSport = "ALL";
  refSavedFilters.level = "ALL";
  refSavedFilters.gender = "ALL";
  refSavedFilters.status = nextStatus;
  refSavedFilters.onlyMine = false;
  if (document.getElementById("refLevelFilter")) document.getElementById("refLevelFilter").value = "ALL";
  if (document.getElementById("refGenderFilter")) document.getElementById("refGenderFilter").value = "ALL";
  if (document.getElementById("refStatusFilter")) document.getElementById("refStatusFilter").value = nextStatus;
  if (document.getElementById("refSearchInput")) document.getElementById("refSearchInput").value = "";
  if (document.getElementById("refOnlyMineCheckbox")) document.getElementById("refOnlyMineCheckbox").checked = false;
  saveRefFilterState();
  populateRefSportFilterOptions();
  renderRefMatchList();
});

window.selectRefMatch = async (matchId) => {
  const m = state.matches.find((x) => x.id === matchId);
  if (!m) return;
  const curRef = getCurrentRefIdentity();

  if (state.selectedMatchId !== matchId) {
    state.assistingMatchId = null;
    clearTimeout(window._scoreAutoSaveTimer);
    window._scoreAutoSaveTimer = null;
    const autoSt = document.getElementById("consoleAutoSaveStatus");
    if (autoSt) autoSt.textContent = "";
  }

  if (m.status === "UPCOMING" && m.refereeId && curRef.id && m.refereeId !== curRef.id) {
    const assignedRef = getReferee(m.refereeId);
    const assignedName = assignedRef?.name || "กรรมการท่านอื่น";
    const ok = confirm(
      `⚠️ แจ้งเตือน: คู่นี้ถูกมอบหมายให้ "${assignedName}"\n\nคุณต้องการเปิดดูหรือเข้าทำหน้าที่แทนหรือไม่?`
    );
    if (!ok) return;
  }

  state.selectedMatchId = matchId;
  document.getElementById("refWorkspaceGrid")?.classList.add("is-scoring-active");
  document.getElementById("refNoMatchSelected").classList.add("hidden");
  document.getElementById("refActiveConsole").classList.remove("hidden");
  const sp = getSport(m.sportId);
  const setMode = isMatchSetMode(m, sp);
  document.getElementById("consoleScoreA").textContent = setMode && m.status !== "FINISHED" ? m.curSetPtsA ?? 0 : m.scoreA ?? 0;
  document.getElementById("consoleScoreB").textContent = setMode && m.status !== "FINISHED" ? m.curSetPtsB ?? 0 : m.scoreB ?? 0;
  document.getElementById("consolePeriod").value = m.periodInfo || "";
  document.getElementById("consoleNotes").value = m.notes || "";
  syncActiveRefConsole(m);
  renderRefMatchList();
  if (window.innerWidth <= 900) {
    document.getElementById("refScoringConsole")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
};

function isRefSchoolInvolvedInMatch(refObj, m) {
  const refScId = refObj?.schoolId || "";
  if (!refScId || !m) return false;
  return (
    m.schoolAId === refScId
    || m.schoolBId === refScId
    || (m.lanes || []).some((l) => l.schoolId === refScId)
  );
}

function updateAdmMatchRefConflictHint() {
  const hintEl = document.getElementById("admMatchRefConflictHint");
  if (!hintEl) return;
  const refId = document.getElementById("admMatchRef")?.value || "";
  const refObj = refId ? getReferee(refId) : null;
  const refScId = refObj?.schoolId || "";
  if (!refScId) {
    hintEl.classList.add("hidden");
    return;
  }
  const teamA = document.getElementById("admMatchTeamA")?.value || "";
  const teamB = document.getElementById("admMatchTeamB")?.value || "";
  const laneSchools = [...document.querySelectorAll("#admTrackLanesBuilder select")].map((s) => s.value);
  const overlap = teamA === refScId || teamB === refScId || laneSchools.includes(refScId);
  if (overlap) {
    const sc = getSchool(refScId);
    hintEl.innerHTML = `⚠️ <strong>แจ้งเตือนความเป็นกลาง:</strong> กรรมการ <strong>${esc(refObj.name)}</strong> สังกัด <strong>${esc(sc ? sc.name : refScId)}</strong> ซึ่งลงแข่งขันในคู่นี้ (แนะนำให้สลับเป็นกรรมการท่านอื่นหากสะดวก)`;
    hintEl.classList.remove("hidden");
  } else {
    hintEl.classList.add("hidden");
  }
}

document.getElementById("admMatchRef")?.addEventListener("change", updateAdmMatchRefConflictHint);
document.getElementById("admMatchTeamA")?.addEventListener("change", updateAdmMatchRefConflictHint);
document.getElementById("admMatchTeamB")?.addEventListener("change", updateAdmMatchRefConflictHint);
document.getElementById("admTrackLanesBuilder")?.addEventListener("change", updateAdmMatchRefConflictHint);

function syncActiveRefConsole(matchObj) {
  const m = matchObj || state.matches.find((x) => x.id === state.selectedMatchId);
  if (!m) return;
  const sp = getSport(m.sportId);
  const curRef = getCurrentRefIdentity();
  document.getElementById("consoleSport").textContent = `${sp.icon} ${sp.name}${sp.category ? ` (${sp.category})` : ""}`;
  document.getElementById("consoleStage").textContent = m.stage;
  const venueEl = document.getElementById("consoleVenue");
  if (venueEl) {
    venueEl.innerHTML = `<span class="match-order-badge ${m.status === "LIVE" ? "is-live" : ""}">🏷️ ${esc(m.matchTime || "-")}${m.approxTime ? ` • 🕒 ${esc(m.approxTime)}` : ""}</span>${m.venue ? ` <span style="margin-left:4px;">📍 ${esc(m.venue)}</span>` : ""}`;
  }
  const activeRefEl = document.getElementById("consoleActiveRef");
  const assignedRef = m.refereeId ? getReferee(m.refereeId) : null;
  if (activeRefEl) {
    if (m.status === "LIVE" && (m.activeRefereeName || curRef.id === m.activeRefereeId)) {
      const mainName = m.activeRefereeName || curRef.name;
      const extra =
        m.lastUpdatedByName && m.lastUpdatedByName !== mainName
          ? ` | 🤝 ช่วยกดล่าสุด: ${m.lastUpdatedByName}`
          : "";
      activeRefEl.textContent = `👤 ผู้ตัดสิน: ${mainName}${extra}`;
      activeRefEl.style.background = "#dcfce7";
      activeRefEl.style.color = "#166534";
      activeRefEl.classList.remove("hidden");
    } else if (assignedRef) {
      activeRefEl.textContent = `👤 ผู้รับผิดชอบ: ${assignedRef.name}`;
      activeRefEl.style.background = "#e0f2fe";
      activeRefEl.style.color = "#0369a1";
      activeRefEl.classList.remove("hidden");
    } else {
      activeRefEl.classList.add("hidden");
    }
  }
  document.getElementById("consoleTeamA").textContent = teamLabel(m, "A");
  document.getElementById("consoleTeamB").textContent = teamLabel(m, "B");

  const refScBanner = document.getElementById("consoleRefSchoolConflictBanner");
  if (refScBanner) {
    const refObj = curRef?.id ? getReferee(curRef.id) : null;
    if (isRefSchoolInvolvedInMatch(refObj, m)) {
      const refSc = getSchool(refObj.schoolId);
      const scLabel = refSc ? refSc.name : refObj.schoolId;
      refScBanner.innerHTML = `⚠️ <strong>หมายเหตุความเป็นกลาง:</strong> คู่นี้มี <strong>${esc(scLabel)}</strong> (โรงเรียนต้นสังกัดของท่าน) ลงแข่งขัน <span style="font-weight:400;">— ระบบไม่ล็อกปุ่ม หากหน้างานจำเป็นสามารถตัดสินต่อได้</span>`;
      refScBanner.classList.remove("hidden");
    } else {
      refScBanner.classList.add("hidden");
    }
  }

  const setMode = isMatchSetMode(m, sp);
  const setsArr = Array.isArray(m.sets) ? m.sets : [];
  const curSetNum = m.curSetNum || setsArr.length + 1;

  if (!window._scoreAutoSaveTimer) {
    document.getElementById("consoleScoreA").textContent = setMode && m.status !== "FINISHED" ? m.curSetPtsA ?? 0 : m.scoreA ?? 0;
    document.getElementById("consoleScoreB").textContent = setMode && m.status !== "FINISHED" ? m.curSetPtsB ?? 0 : m.scoreB ?? 0;
    const pEl = document.getElementById("consolePeriod");
    const nEl = document.getElementById("consoleNotes");
    if (pEl && document.activeElement !== pEl) pEl.value = m.periodInfo || "";
    if (nEl && document.activeElement !== nEl) nEl.value = m.notes || "";
  }

  const unitA = document.getElementById("consoleScoreUnitA");
  const unitB = document.getElementById("consoleScoreUnitB");
  if (unitA) unitA.textContent = setMode && m.status !== "FINISHED" ? `🏐 แต้มเซ็ตที่ ${curSetNum}` : (sp.scoreUnit || "คะแนน");
  if (unitB) unitB.textContent = setMode && m.status !== "FINISHED" ? `🏐 แต้มเซ็ตที่ ${curSetNum}` : (sp.scoreUnit || "คะแนน");

  const toggleHeaderBtn = document.getElementById("refToggleSetModeHeaderBtn");
  if (toggleHeaderBtn) {
    toggleHeaderBtn.textContent = setMode ? "🏐 โหมดเซ็ต: เปิด" : "⚽ โหมดปกติ (นับรวม)";
    toggleHeaderBtn.className = `btn btn-sm ${setMode ? "btn-primary" : "btn-outline"}`;
    toggleHeaderBtn.classList.toggle("hidden", m.matchType === "TRACK");
  }

  const scoreboardConsoleEl = document.getElementById("refScoreboardConsole");
  if (scoreboardConsoleEl) {
    const isMultiPointSport = /บาส|basket/i.test(`${sp.name || ""} ${sp.category || ""}`);
    scoreboardConsoleEl.classList.toggle("hide-extra-scores", !isMultiPointSport);
  }

  const isLockedByOther = m.status === "LIVE" && m.activeRefereeId && curRef.id && m.activeRefereeId !== curRef.id;
  const isAssisting = isLockedByOther && state.assistingMatchId === m.id;
  const isUpcoming = m.status === "UPCOMING";
  const isFinished = m.status === "FINISHED";
  const isTrack = m.matchType === "TRACK";

  const setBar = document.getElementById("refSetControlBar");
  if (setBar) {
    setBar.classList.toggle("hidden", !setMode);
    if (setMode) {
      const lbl = document.getElementById("refSetCurrentLabel");
      const sumEl = document.getElementById("refSetTotalSummary");
      const chipsEl = document.getElementById("refSetHistoryChips");
      const finSetBtn = document.getElementById("refFinishSetBtn");
      if (lbl) lbl.textContent = isFinished ? `🏁 จบการแข่งขัน (${setsArr.length} เซ็ต)` : `🏐 กำลังนับแต้ม: เซ็ตที่ ${curSetNum}`;
      if (sumEl) sumEl.textContent = `ผลเซ็ตรวม: ${teamLabel(m, "A")} (${m.scoreA ?? 0}) - (${m.scoreB ?? 0}) ${teamLabel(m, "B")} เซ็ต`;
      if (chipsEl) {
        chipsEl.innerHTML = setsArr.length
          ? setsArr
              .map(
                (s, idx) =>
                  `<span class="badge" style="background:#fff;border:1px solid #cbd5e1;color:#1e293b;display:inline-flex;align-items:center;gap:6px;">
                    <strong>เซ็ต ${s.set}:</strong> ${s.ptsA} - ${s.ptsB}
                    ${!((isLockedByOther && !isAssisting) || isUpcoming || isFinished) ? `<button type="button" onclick="editCompletedSet(${idx})" style="background:none;border:none;cursor:pointer;padding:0;font-size:0.78rem;" title="แก้ไขคะแนนเซ็ตนี้">✏️</button>` : ""}
                  </span>`
              )
              .join("")
          : `<span class="muted" style="font-size:0.78rem;">ยังไม่มีเซ็ตที่แข่งจบ — กด +1 เพื่อนับแต้มสด แล้วกด "✅ จบเซ็ตนี้" เมื่อจบเซ็ต</span>`;
      }
      if (finSetBtn) {
        const dis = (isLockedByOther && !isAssisting) || isUpcoming || isFinished;
        finSetBtn.disabled = dis;
        finSetBtn.style.opacity = dis ? "0.45" : "1";
      }
    }
  }
  document.querySelectorAll("#refQuickPeriodChips .chip-btn").forEach((b) => {
    const p = b.dataset.period || "";
    if (setMode && (p === "เซ็ต 1" || p === "เซ็ต 2" || p === "เซ็ต 3")) {
      b.classList.add("hidden");
    } else {
      b.classList.remove("hidden");
    }
  });

  document.getElementById("refTeamScoreboardBox")?.classList.toggle("hidden", isTrack);
  document.getElementById("refTrackScoreboardBox")?.classList.toggle("hidden", !isTrack);

  const lockBanner = document.getElementById("consoleLockBanner");
  if (lockBanner) {
    if (isAssisting) {
      lockBanner.style.background = "#fffbeb";
      lockBanner.style.borderColor = "#fcd34d";
      lockBanner.style.color = "#92400e";
      lockBanner.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <span>🤝 <strong>โหมดช่วยเหลือผู้ตัดสิน</strong> (ผู้ตัดสินหลัก: <strong>${esc(m.activeRefereeName || "กรรมการหลัก")}</strong>) • ระบบจะบันทึกชื่อ <strong>${esc(curRef.name)}</strong> กำกับทุกครั้ง</span>
          <button type="button" class="btn btn-outline btn-sm" onclick="exitAssistMode()">🔒 ออกจากโหมดช่วย</button>
        </div>`;
      lockBanner.classList.remove("hidden");
    } else if (isLockedByOther) {
      document.getElementById("consoleScoreA").textContent = setMode ? m.curSetPtsA ?? 0 : m.scoreA ?? 0;
      document.getElementById("consoleScoreB").textContent = setMode ? m.curSetPtsB ?? 0 : m.scoreB ?? 0;
      lockBanner.style.background = "#fef2f2";
      lockBanner.style.borderColor = "#fca5a5";
      lockBanner.style.color = "#991b1b";
      lockBanner.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <span>🔒 คู่นี้กำลังถูกตัดสินโดย <strong>${esc(m.activeRefereeName || "กรรมการท่านอื่น")}</strong></span>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" class="btn btn-primary btn-sm" onclick="enableAssistMode()">🤝 ช่วยเหลือผู้ตัดสิน</button>
            <button type="button" class="btn btn-warning btn-sm" onclick="takeoverCurrentMatch()">🔄 ขอรับช่วงต่อ</button>
          </div>
        </div>`;
      lockBanner.classList.remove("hidden");
    } else if (isUpcoming) {
      const assignedOther = m.refereeId && curRef.id && m.refereeId !== curRef.id;
      const otherLive = getOtherLiveMatchesForRef(m.id);
      const otherLiveHtml = otherLive.length
        ? `<div style="margin-top:8px;padding-top:8px;border-top:1px dashed #93c5fd;color:#9a3412;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <span>⚠️ คุณกำลังตัดสินคู่อื่น (LIVE) ค้างอยู่: <strong>${esc(formatMatchBrief(otherLive[0]))}</strong>${otherLive.length > 1 ? ` (+อีก ${otherLive.length - 1} คู่)` : ""}</span>
            <button type="button" class="btn btn-warning btn-sm" onclick="selectRefMatch('${esc(otherLive[0].id)}')">↩️ กลับไปปิดคู่เดิม</button>
          </div>`
        : "";
      lockBanner.style.background = "#eff6ff";
      lockBanner.style.borderColor = "#93c5fd";
      lockBanner.style.color = "#1e40af";
      lockBanner.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <span>${
            assignedOther
              ? `👤 คู่นี้ถูกมอบหมายให้ <strong>${esc(assignedRef?.name || "กรรมการท่านอื่น")}</strong> — กดปุ่มเพื่อเข้าทำหน้าที่แทน`
              : `⏳ คู่นี้ยังไม่เริ่มแข่งขัน — กด <strong>"เริ่มตัดสินคู่นี้"</strong> เพื่อเปิดปุ่มนับคะแนนและล็อคสิทธิ์ผู้ตัดสิน`
          }</span>
          <button type="button" class="btn btn-primary btn-sm" onclick="startJudgingMatch()">▶️ เริ่มตัดสินคู่นี้ (LIVE)</button>
        </div>${otherLiveHtml}`;
      lockBanner.classList.remove("hidden");
    } else if (isFinished) {
      document.getElementById("consoleScoreA").textContent = m.scoreA ?? 0;
      document.getElementById("consoleScoreB").textContent = m.scoreB ?? 0;
      const finSummary = isTrack
        ? `${esc(sp.name)} • ${esc(m.stage)}`
        : `${esc(teamLabel(m, "A"))} ${m.scoreA ?? 0} - ${m.scoreB ?? 0} ${esc(teamLabel(m, "B"))}`;
      const signoffRec = getMatchOfficialSignoff(m);
      const isAdminRole = state.userProfile?.role === "admin";
      lockBanner.style.background = signoffRec ? "#dcfce7" : "#f0fdf4";
      lockBanner.style.borderColor = signoffRec ? "#22c55e" : "#86efac";
      lockBanner.style.color = "#166534";
      lockBanner.innerHTML = signoffRec
        ? `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
            <span>🔒 <strong>ยืนยันผลอย่างเป็นทางการแล้ว</strong> (${finSummary}) • รับรองโดย: <strong>${esc(signoffRec.chairName || "ประธานชนิดกีฬา")}</strong></span>
            ${
              isAdminRole
                ? `<button type="button" class="btn btn-warning btn-sm" onclick="unlockFinishedMatch()">🔓 แอดมินปลดล็อคแก้ไข</button>`
                : `<span class="badge" style="background:#166534;color:#fff;">ล็อกโดยกองกลาง</span>`
            }
          </div>`
        : `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
            <span>✅ <strong>รายการนี้จบการแข่งขันแล้วอย่างเป็นทางการ</strong> (${finSummary}) — ระบบล็อคคะแนนเรียบร้อย</span>
            <button type="button" class="btn btn-warning btn-sm" onclick="unlockFinishedMatch()">🔓 ปลดล็อคเพื่อแก้ไขผลคะแนน</button>
          </div>`;
      lockBanner.classList.remove("hidden");
    } else {
      lockBanner.classList.add("hidden");
    }
  }

  const blockControls = (isLockedByOther && !isAssisting) || isUpcoming || isFinished;
  const blockEdit = (isLockedByOther && !isAssisting) || isFinished;
  renderConsoleConflictAndCheckIn(m, isLockedByOther && !isAssisting);
  if (isTrack) {
    renderRefTrackConsole(m, blockControls, isLockedByOther && !isAssisting);
  }
  document.querySelectorAll("#refActiveConsole .score-btns button").forEach((btn) => {
    btn.disabled = blockControls;
    btn.style.opacity = blockControls ? "0.45" : "1";
    btn.style.cursor = blockControls ? "not-allowed" : "pointer";
  });
  const woBar = document.getElementById("refWalkoverBar");
  const woBtnA = document.getElementById("refWalkoverABtn");
  const woBtnB = document.getElementById("refWalkoverBBtn");
  if (woBar && woBtnA && woBtnB) {
    woBar.classList.toggle("hidden", isTrack);
    woBtnA.textContent = `🏳️ ${teamLabel(m, "A")} ชนะบาย (W.O.)`;
    woBtnB.textContent = `🏳️ ${teamLabel(m, "B")} ชนะบาย (W.O.)`;
    const disableWo = blockEdit || (!m.schoolAId && !m.schoolBId);
    woBtnA.disabled = disableWo || !m.schoolAId;
    woBtnB.disabled = disableWo || !m.schoolBId;
    woBtnA.style.opacity = woBtnA.disabled ? "0.45" : "1";
    woBtnB.style.opacity = woBtnB.disabled ? "0.45" : "1";
  }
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
  if (!state.selectedMatchId) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  const curRef = getCurrentRefIdentity();
  const activeName = m?.activeRefereeName || "กรรมการหลัก";
  if (
    !confirm(
      `🤝 ยืนยันเข้าสู่โหมด "ช่วยเหลือผู้ตัดสิน"?\n\nผู้ตัดสินหลักยังคงเป็น: ${activeName}\nระบบจะบันทึกชื่อของคุณ (${curRef.name}) กำกับไว้เป็นหลักฐานทุกครั้งที่อัปเดตคะแนน`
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

function getOtherLiveMatchesForRef(targetMatchId) {
  const curRef = getCurrentRefIdentity();
  if (!curRef.id) return [];
  return state.matches.filter(
    (x) => x.id !== targetMatchId && x.status === "LIVE" && x.activeRefereeId === curRef.id
  );
}

function formatMatchBrief(m) {
  const sp = getSport(m.sportId);
  if (m.matchType === "TRACK") {
    return `${sp.icon} ${sp.name} (${m.eventName || m.round || m.stage || "กรีฑา"})`;
  }
  return `${sp.icon} ${sp.name}: ${teamLabel(m, "A")} พบ ${teamLabel(m, "B")}`;
}

function confirmIfRefereeHasOtherLiveMatch(targetMatchId) {
  const others = getOtherLiveMatchesForRef(targetMatchId);
  if (others.length === 0) return true;
  const listText = others.map((x) => `• ${formatMatchBrief(x)}`).join("\n");
  return confirm(
    `⚠️ แจ้งเตือน: คุณยังมีรายการที่กำลังตัดสินค้างอยู่ (LIVE) ${others.length} คู่:\n${listText}\n\nแนะนำให้กลับไปกด "✅ ยืนยันจบการแข่งขัน" คู่เดิมก่อน\nต้องการยืนยันเปิดตัดสินคู่นี้พร้อมกันเลยหรือไม่?`
  );
}

window.startJudgingMatch = async () => {
  if (!state.selectedMatchId) return;
  if (!confirmIfRefereeHasOtherLiveMatch(state.selectedMatchId)) {
    showToast("ยกเลิกการเริ่มคู่ใหม่ — กรุณาปิดการแข่งขันคู่เดิมก่อนครับ", "info");
    return;
  }

  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  if (m) {
    const liveConflicts = detectMatchLiveConflicts(m);
    if (liveConflicts.length > 0) {
      const listTxt = liveConflicts
        .slice(0, 4)
        .map((c) => `• ${c.athleteName} (${c.schoolName}) กำลังแข่ง ${c.liveSport} ที่ ${c.liveVenue}`)
        .join("\n");
      const moreTxt = liveConflicts.length > 4 ? `\n...และอีก ${liveConflicts.length - 4} รายการ` : "";
      const proceed = confirm(
        `⚠️ แจ้งเตือน: พบนักกีฬาในคู่นี้กำลังแข่งรายการอื่น (LIVE) อยู่ในขณะนี้!\n\n${listTxt}${moreTxt}\n\nต้องการยืนยันเริ่มการแข่งขันคู่นี้เลยหรือไม่?`
      );
      if (!proceed) {
        showToast("ยกเลิกการเริ่มแข่ง — สามารถรอนักกีฬาหรือสลับคิวแข่งก่อนได้ครับ", "info");
        return;
      }
    }
  }

  if (m && m.matchType !== "TRACK" && (m.schoolAId || m.schoolBId) && (!m.checkedInA || !m.checkedInB)) {
    const missingTeams = [];
    if (!m.checkedInA) missingTeams.push(teamLabel(m, "A"));
    if (!m.checkedInB) missingTeams.push(teamLabel(m, "B"));
    const ok = confirm(
      `⚠️ แจ้งเตือน: ยังมีทีมที่ไม่ได้กดรายงานตัว (${missingTeams.join(" และ ")})\n\nต้องการยืนยันว่า "รายงานตัวครบแล้ว และเริ่มแข่งทันที" เลยหรือไม่?\n\n• กด ตกลง = ติ๊กรายงานตัวครบทั้ง 2 ทีมและเริ่มแข่งทันที\n• กด ยกเลิก = กลับไปรอนักกีฬามารายงานตัวก่อน`
    );
    if (!ok) {
      showToast("ยกเลิกการเริ่มแข่ง — กรุณารอรายงานตัวให้ครบก่อนครับ", "info");
      return;
    }
    try {
      await updateDoc(doc(db, "matches", m.id), { checkedInA: true, checkedInB: true });
      m.checkedInA = true;
      m.checkedInB = true;
    } catch (err) {
      showToast("อัปเดตรายงานตัวอัตโนมัติไม่สำเร็จ: " + err.message, "error");
      return;
    }
  }

  await saveMatchScore("LIVE");
  const liveRefObj = curRef?.id ? getReferee(curRef.id) : null;
  if (isRefSchoolInvolvedInMatch(liveRefObj, m)) {
    const refSc = getSchool(liveRefObj.schoolId);
    const matchDesc = m.matchType === "TRACK" ? `${getSport(m.sportId).name} (${m.stage || ""})` : `${teamLabel(m, "A")} vs ${teamLabel(m, "B")}`;
    logAuditEvent(
      "REF_SCHOOL_OVERLAP",
      "matches",
      m.id,
      `กรรมการ ${liveRefObj.name} (สังกัด ${refSc ? refSc.name : liveRefObj.schoolId}) เริ่มตัดสินคู่ที่มีโรงเรียนต้นสังกัดลงแข่ง: ${matchDesc}`
    );
  }
  syncActiveRefConsole();
};

window.takeoverCurrentMatch = async () => {
  if (!state.selectedMatchId) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  const curRef = getCurrentRefIdentity();
  const activeName = m?.activeRefereeName || "กรรมการท่านอื่น";
  if (!confirm(`⚠️ ยืนยันขอรับช่วงต่อการตัดสินจาก "${activeName}" ?`)) return;
  if (!confirmIfRefereeHasOtherLiveMatch(state.selectedMatchId)) {
    showToast("ยกเลิกการรับช่วงต่อ — กรุณาปิดการแข่งขันคู่เดิมก่อนครับ", "info");
    return;
  }
  try {
    await updateDoc(doc(db, "matches", state.selectedMatchId), {
      activeRefereeId: curRef.id,
      activeRefereeName: curRef.name,
      refereeId: curRef.id,
    });
    showToast(`รับช่วงต่อการตัดสินจาก ${activeName} เรียบร้อย`, "success");
  } catch (err) {
    showToast("รับช่วงต่อไม่สำเร็จ: " + err.message, "error");
  }
};

window.adjustScore = (side, delta) => {
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  const curRef = getCurrentRefIdentity();
  if (!m) return;
  if (m.status === "UPCOMING") {
    return showToast("กรุณากดปุ่ม 'เริ่มตัดสินคู่นี้ (LIVE)' ก่อนเพิ่มคะแนน", "error");
  }
  if (m.status === "FINISHED") {
    return showToast("คู่นี้จบการแข่งขันแล้ว หากต้องการแก้ไขกรุณากด '🔓 ปลดล็อคเพื่อแก้ไขผลคะแนน' ก่อน", "error");
  }
  if (m.status === "LIVE" && m.activeRefereeId && curRef.id && m.activeRefereeId !== curRef.id && state.assistingMatchId !== m.id) {
    return showToast(`คู่นี้กำลังถูกตัดสินโดย ${m.activeRefereeName || "กรรมการท่านอื่น"} กรุณากด 'ช่วยเหลือผู้ตัดสิน' ก่อน`, "error");
  }
  const el = document.getElementById(side === "A" ? "consoleScoreA" : "consoleScoreB");
  const nextVal = Math.max(0, Number(el.textContent) + delta);
  el.textContent = nextVal;
  el.classList.remove("is-tick");
  void el.offsetWidth;
  el.classList.add("is-tick");

  const sp = getSport(m.sportId);
  const setMode = isMatchSetMode(m, sp);
  if (setMode) {
    if (side === "A") m.curSetPtsA = nextVal;
    else m.curSetPtsB = nextVal;
  } else {
    if (side === "A") m.scoreA = nextVal;
    else m.scoreB = nextVal;
  }

  scheduleScoreAutoSave(m.id);
};

function scheduleScoreAutoSave(targetMatchId) {
  clearTimeout(window._scoreAutoSaveTimer);
  const statusEl = document.getElementById("consoleAutoSaveStatus");
  if (statusEl) {
    statusEl.style.color = "#d97706";
    statusEl.textContent = "⏳ กำลังรออัปเดตคะแนนสดอัตโนมัติใน 3 วินาที...";
  }
  window._scoreAutoSaveTimer = setTimeout(async () => {
    window._scoreAutoSaveTimer = null;
    if (state.selectedMatchId !== targetMatchId) return;
    const latest = state.matches.find((x) => x.id === targetMatchId);
    if (!latest || latest.status !== "LIVE") return;
    await window.saveMatchScore("LIVE", true);
  }, 3000);
}

window.declareWalkover = async (side) => {
  if (!state.selectedMatchId) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  if (!m || m.matchType === "TRACK") return;
  if (m.status === "FINISHED") {
    return showToast("คู่นี้จบการแข่งขันแล้ว กรุณากด '🔓 ปลดล็อคเพื่อแก้ไขผลคะแนน' ก่อน", "error");
  }
  const curRef = getCurrentRefIdentity();
  if (m.status === "LIVE" && m.activeRefereeId && curRef.id && m.activeRefereeId !== curRef.id && state.assistingMatchId !== m.id) {
    return showToast(`คู่นี้กำลังถูกตัดสินโดย ${m.activeRefereeName || "กรรมการท่านอื่น"}`, "error");
  }
  const winnerId = side === "A" ? m.schoolAId : m.schoolBId;
  if (!winnerId) return showToast("ยังไม่ได้ระบุโรงเรียนฝั่งที่ชนะบาย", "error");
  const winnerName = teamLabel(m, side);
  const loserName = teamLabel(m, side === "A" ? "B" : "A");

  if (!confirm(`🏳️ ยืนยันให้ "${winnerName}" ชนะบาย (W.O.)\nเนื่องจาก "${loserName}" ไม่มาแข่งขัน / สละสิทธิ์ ใช่หรือไม่?`)) {
    return;
  }

  const woTag = `[ชนะบาย (W.O.): ${loserName} ไม่มาแข่งขัน/สละสิทธิ์]`;
  let notes = (document.getElementById("consoleNotes")?.value || m.notes || "").trim();
  if (!notes.includes(woTag)) notes = notes ? `${notes} ${woTag}` : woTag;

  const scoreA = Number(document.getElementById("consoleScoreA")?.textContent ?? m.scoreA ?? 0);
  const scoreB = Number(document.getElementById("consoleScoreB")?.textContent ?? m.scoreB ?? 0);

  try {
    await updateDoc(doc(db, "matches", state.selectedMatchId), {
      scoreA,
      scoreB,
      status: "FINISHED",
      winnerSchoolId: winnerId,
      walkover: true,
      walkoverWinner: side,
      periodInfo: "ชนะบาย (W.O.)",
      notes,
      finishedAtMs: Date.now(),
      activeRefereeId: null,
      activeRefereeName: null,
      lastUpdatedById: curRef.id,
      lastUpdatedByName: curRef.name,
    });
    state.assistingMatchId = null;
    logAuditEvent("WALKOVER_MATCH", "matches", state.selectedMatchId, `ปรับชนะบาย (W.O.): ${winnerName} ชนะ ${loserName}`);
    showToast(`🏳️ บันทึก "${winnerName}" ชนะบาย (W.O.) เรียบร้อย!`, "success");
    syncActiveRefConsole();
  } catch (err) {
    showToast("บันทึกชนะบายไม่สำเร็จ: " + err.message, "error");
  }
};

window.unlockFinishedMatch = async () => {
  if (!state.selectedMatchId) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  if (!m) return;
  const signoffRec = getMatchOfficialSignoff(m);
  if (signoffRec && state.userProfile?.role !== "admin") {
    return showToast(
      `🔒 ผลการแข่งขันกีฬานี้ได้รับการยืนยันอย่างเป็นทางการโดย ${signoffRec.chairName || "ประธานชนิดกีฬา"} แล้ว — กรุณาแจ้งแอดมินปลดล็อคหากต้องการแก้ไข`,
      "error"
    );
  }
  const curRef = getCurrentRefIdentity();
  const matchDesc = m.matchType === "TRACK" ? `${getSport(m.sportId).name} (${m.stage})` : `${teamLabel(m, "A")} พบ ${teamLabel(m, "B")}`;
  const signoffWarn = signoffRec
    ? `\n\n⚠️ หมายเหตุ: กีฬานี้ได้รับการยืนยันผลทางการโดย "${signoffRec.chairName || "ประธานชนิดกีฬา"}" แล้ว (คุณกำลังใช้สิทธิ์แอดมินปลดล็อค)`
    : "";
  if (
    !confirm(
      `🔓 ยืนยันปลดล็อคเพื่อแก้ไขผลคะแนน "${matchDesc}" ?${signoffWarn}\n\nระบบจะเปลี่ยนสถานะกลับเป็น "กำลังแข่ง (LIVE)" ชั่วคราวเพื่อให้แก้ไขคะแนนได้ และอย่าลืมกด "✅ ยืนยันจบการแข่งขัน" อีกครั้งเมื่อแก้ไขเสร็จครับ`
    )
  ) {
    return;
  }
  try {
    await updateDoc(doc(db, "matches", state.selectedMatchId), {
      status: "LIVE",
      winnerSchoolId: null,
      finishedAtMs: null,
      activeRefereeId: curRef.id,
      activeRefereeName: curRef.name,
      lastUpdatedById: curRef.id,
      lastUpdatedByName: curRef.name,
    });
    showToast("ปลดล็อคคู่นี้เรียบร้อย สามารถแก้ไขคะแนนได้แล้ว", "success");
    logAuditEvent("UNLOCK_MATCH", "matches", state.selectedMatchId, `ปลดล็อคผลคะแนน: ${matchDesc}`);
    syncActiveRefConsole();
  } catch (err) {
    showToast("ปลดล็อคไม่สำเร็จ: " + err.message, "error");
  }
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
    const stg = String(m?.stage || "");
    const isKnockout = /(รอบ\s*8|รองชนะเลิศ|4\s*ทีม|ชิงชนะเลิศ|อันดับ\s*3|ที่\s*3|ไขว้สาย)/.test(stg);
    if (btnDraw) {
      btnDraw.classList.toggle("hidden", isKnockout);
      btnDraw.disabled = isKnockout;
    }
    btnA.textContent = `🏆 ${nameA} ชนะจุดโทษ / ชี้ขาด`;
    btnB.textContent = `🏆 ${nameB} ชนะจุดโทษ / ชี้ขาด`;
    btnA.disabled = !m.schoolAId;
    btnB.disabled = !m.schoolBId;

    const cleanup = (res) => {
      modal.classList.add("hidden");
      resolve(res);
    };
    btnA.onclick = () => cleanup({ cancelled: false, winnerId: m.schoolAId, noteAppend: `[ชนะชี้ขาด: ${nameA}]` });
    btnB.onclick = () => cleanup({ cancelled: false, winnerId: m.schoolBId, noteAppend: `[ชนะชี้ขาด: ${nameB}]` });
    btnDraw.onclick = () => cleanup({ cancelled: false, winnerId: null, noteAppend: "" });
    btnCancel.onclick = () => cleanup({ cancelled: true });
    modal.classList.remove("hidden");
  });
}

window.saveMatchScore = async (status, isAutoSave = false) => {
  clearTimeout(window._scoreAutoSaveTimer);
  window._scoreAutoSaveTimer = null;
  if (!state.selectedMatchId) return;
  if (state.simMode) {
    return showToast("🧪 อยู่ในโหมดจำลอง (Dry Run) — ระบบป้องกันการบันทึกลงฐานข้อมูลจริง", "info");
  }
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  const curRef = getCurrentRefIdentity();
  if (m && m.status === "FINISHED") {
    return showToast("คู่นี้จบการแข่งขันแล้ว กรุณากด '🔓 ปลดล็อคเพื่อแก้ไขผลคะแนน' ก่อน", "error");
  }

  const isAssisting =
    m &&
    m.status === "LIVE" &&
    m.activeRefereeId &&
    curRef.id &&
    m.activeRefereeId !== curRef.id &&
    state.assistingMatchId === m.id;

  if (m && m.status === "LIVE" && m.activeRefereeId && curRef.id && m.activeRefereeId !== curRef.id && !isAssisting) {
    const activeName = m.activeRefereeName || "กรรมการท่านอื่น";
    if (!confirm(`⚠️ คู่นี้กำลังถูกตัดสินโดย ${activeName}\nต้องการรับช่วงต่อและบันทึกคะแนนหรือไม่?`)) return;
  }

  if (isAssisting && status === "FINISHED") {
    if (
      !confirm(
        `⚠️ คุณกำลังยืนยัน "จบการแข่งขัน" ในฐานะผู้ช่วยผู้ตัดสิน\n(ผู้ตัดสินหลัก: ${m.activeRefereeName || "กรรมการหลัก"})\n\nยืนยันจบการแข่งขันหรือไม่?`
      )
    ) {
      return;
    }
  }

  const domA = Number(document.getElementById("consoleScoreA").textContent);
  const domB = Number(document.getElementById("consoleScoreB").textContent);
  let periodInfo = document.getElementById("consolePeriod").value.trim();
  let notes = document.getElementById("consoleNotes").value.trim();
  if (isAssisting) {
    const assistTag = `[ผู้ช่วยบันทึก: ${curRef.name}]`;
    if (!notes.includes(assistTag)) {
      notes = notes ? `${notes} ${assistTag}` : assistTag;
      document.getElementById("consoleNotes").value = notes;
    }
  }

  if (m && m.matchType === "TRACK") {
    const lanes = collectRefTrackLanesFromDOM(m);
    if (status === "FINISHED" && !isAutoSave) {
      const rankFreq = {};
      lanes.forEach((l) => {
        if ((l.dqStatus || "OK") === "OK" && l.rank) {
          rankFreq[l.rank] = (rankFreq[l.rank] || 0) + 1;
        }
      });
      const dupRanks = Object.keys(rankFreq).filter((r) => rankFreq[r] > 1);
      if (dupRanks.length > 0) {
        if (!confirm(`⚠️ พบอันดับที่ซ้ำกันในฮีทนี้ (อันดับที่ ${dupRanks.join(", ")})\n\nหากไม่ใช่กรณีเข้าเส้นชัยเสมอกัน แนะนำให้กด "ยกเลิก" เพื่อแก้ไขอันดับก่อน\nต้องการยืนยันบันทึกผลเลยหรือไม่?`)) {
          return;
        }
      }
    }
    const qualifyTopN = Number(document.getElementById("refTrackQualifyN")?.value || m.qualifyTopN || 3);
    const isFinalTrack = (m.stage || "").includes("ชิงชนะเลิศ");
    if (status === "FINISHED" && !isAutoSave && !isFinalTrack) {
      const qualifiedCount = lanes.filter((l) => l.qualified && (l.dqStatus || "OK") === "OK").length;
      if (qualifiedCount > qualifyTopN) {
        if (!confirm(`⚠️ แจ้งเตือน: คุณเลือกทีมเข้ารอบไว้ ${qualifiedCount} ทีม ซึ่ง "เกินเกณฑ์ที่กำหนด (${qualifyTopN} ทีม)"\n\nหากไม่ต้องการให้เข้ารอบเกิน แนะนำให้กด "ยกเลิก" แล้วเอาติ๊กออกก่อน\nต้องการยืนยันบันทึกผลเกินเกณฑ์นี้หรือไม่?`)) {
          return;
        }
      }
    }
    const top1 = lanes.find((l) => l.rank === 1 && (l.dqStatus || "OK") === "OK");
    const winnerSchoolId = top1?.schoolId || null;
    const payload = {
      lanes,
      qualifyTopN,
      winnerSchoolId,
      status,
      periodInfo,
      notes,
      lastUpdatedById: curRef.id,
      lastUpdatedByName: curRef.name,
    };
    if (status === "LIVE") {
      if (!isAssisting) {
        payload.activeRefereeId = curRef.id;
        payload.activeRefereeName = curRef.name;
        if (!m?.refereeId) payload.refereeId = curRef.id;
      }
    } else if (status === "FINISHED") {
      payload.activeRefereeId = null;
      payload.activeRefereeName = null;
      payload.finishedAtMs = Date.now();
      if (isAssisting && m?.activeRefereeId) payload.refereeId = m.activeRefereeId;
      else if (curRef.id) payload.refereeId = curRef.id;
    }
    try {
      await updateDoc(doc(db, "matches", state.selectedMatchId), payload);
      if (status === "FINISHED") {
        state.assistingMatchId = null;
        logAuditEvent("FINISH_MATCH", "matches", state.selectedMatchId, `ยืนยันจบฮีทกรีฑา: ${m.eventName || m.round || state.selectedMatchId}`);
      }
      const isFinal = (m.stage || "").includes("ชิงชนะเลิศ");
      showToast(
        status === "FINISHED"
          ? isFinal
            ? "ยืนยันจบการแข่งขันรอบชิงชนะเลิศ และสรุปเหรียญรางวัลเรียบร้อย!"
            : "ยืนยันจบฮีทนี้เรียบร้อย! สามารถดึงผู้เข้ารอบไปรอบชิงชนะเลิศได้ทันที"
          : "บันทึกผลชั่วคราวเรียบร้อย!",
        "success"
      );
    } catch (err) {
      showToast("ไม่มีสิทธิ์บันทึกคู่นี้: " + err.message, "error");
    }
    return;
  }

  const sp = m ? getSport(m.sportId) : null;
  const setMode = isMatchSetMode(m, sp);
  let scoreA = domA;
  let scoreB = domB;
  let extraSetFields = {};

  if (setMode) {
    let setsArr = Array.isArray(m.sets) ? m.sets.map((s) => ({ ...s })) : [];
    const curSetNum = m.curSetNum || setsArr.length + 1;
    if (status === "LIVE") {
      scoreA = setsArr.filter((s) => s.winner === "A").length;
      scoreB = setsArr.filter((s) => s.winner === "B").length;
      extraSetFields = {
        sets: setsArr,
        curSetNum,
        curSetPtsA: domA,
        curSetPtsB: domB,
        isSetScoring: true,
      };
      if (!periodInfo) periodInfo = `เซ็ต ${curSetNum}`;

      m.sets = setsArr;
      m.curSetNum = curSetNum;
      m.curSetPtsA = domA;
      m.curSetPtsB = domB;
      m.scoreA = scoreA;
      m.scoreB = scoreB;
      m.isSetScoring = true;
    } else if (status === "FINISHED") {
      if ((domA > 0 || domB > 0) && confirm(`🏐 แต้มเซ็ตที่ ${curSetNum} (${domA} - ${domB}) ยังไม่ได้กด "จบเซ็ตนี้"\nต้องการบันทึกผลเซ็ตที่ ${curSetNum} นี้รวมเข้าด้วยเลยหรือไม่?`)) {
        const w = domA > domB ? "A" : domB > domA ? "B" : null;
        setsArr = setsArr.filter((s) => s.set !== curSetNum);
        setsArr.push({ set: curSetNum, ptsA: domA, ptsB: domB, winner: w });
        setsArr.sort((a, b) => a.set - b.set);
      }
      scoreA = setsArr.filter((s) => s.winner === "A").length;
      scoreB = setsArr.filter((s) => s.winner === "B").length;
      extraSetFields = {
        sets: setsArr,
        curSetNum,
        curSetPtsA: 0,
        curSetPtsB: 0,
        isSetScoring: true,
      };
      m.sets = setsArr;
      m.curSetNum = curSetNum;
      m.curSetPtsA = 0;
      m.curSetPtsB = 0;
      m.scoreA = scoreA;
      m.scoreB = scoreB;
      m.isSetScoring = true;
    }
  } else if (m) {
    if (status === "LIVE") {
      m.scoreA = scoreA;
      m.scoreB = scoreB;
    }
  }

  let winnerSchoolId = null;
  if (status === "FINISHED" && m) {
    if (scoreA > scoreB) winnerSchoolId = m.schoolAId || null;
    else if (scoreB > scoreA) winnerSchoolId = m.schoolBId || null;
    else if (m.schoolAId || m.schoolBId) {
      const decision = await askTiebreakerDecision(m, scoreA, scoreB);
      if (decision.cancelled) return;
      winnerSchoolId = decision.winnerId;
      if (decision.noteAppend && !notes.includes(decision.noteAppend)) {
        notes = notes ? `${notes} ${decision.noteAppend}` : decision.noteAppend;
        document.getElementById("consoleNotes").value = notes;
      }
    }
  }

  const payload = {
    scoreA,
    scoreB,
    status,
    periodInfo,
    notes,
    winnerSchoolId,
    lastUpdatedById: curRef.id,
    lastUpdatedByName: curRef.name,
    ...extraSetFields,
  };
  if (status === "LIVE") {
    if (!isAssisting) {
      payload.activeRefereeId = curRef.id;
      payload.activeRefereeName = curRef.name;
      if (!m?.refereeId) payload.refereeId = curRef.id;
    }
  } else if (status === "FINISHED") {
    payload.activeRefereeId = null;
    payload.activeRefereeName = null;
    payload.finishedAtMs = Date.now();
    if (isAssisting && m?.activeRefereeId) {
      payload.refereeId = m.activeRefereeId;
    } else if (curRef.id) {
      payload.refereeId = curRef.id;
    }
  }

  try {
    await updateDoc(doc(db, "matches", state.selectedMatchId), payload);
    if (status === "FINISHED") {
      state.assistingMatchId = null;
      logAuditEvent("FINISH_MATCH", "matches", state.selectedMatchId, `ยืนยันจบแมตช์: ${teamLabel(m, "A")} (${scoreA}) - (${scoreB}) ${teamLabel(m, "B")}`);
    }
    const autoSt = document.getElementById("consoleAutoSaveStatus");
    if (autoSt) {
      autoSt.style.color = "#16a34a";
      autoSt.textContent = status === "FINISHED" ? "" : "✅ อัปเดตคะแนนสดบนเว็บแล้ว";
    }
    if (!isAutoSave) {
      showToast(
        status === "FINISHED"
          ? "ยืนยันจบการแข่งขันเรียบร้อย!"
          : isAssisting
          ? `อัปเดตคะแนนแทนในฐานะผู้ช่วย (${curRef.name}) แล้ว!`
          : "อัปเดตคะแนนสด Real-time แล้ว!",
        "success"
      );
    }
  } catch (err) {
    const autoSt = document.getElementById("consoleAutoSaveStatus");
    if (autoSt) {
      autoSt.style.color = "#dc2626";
      autoSt.textContent = "⚠️ อัปเดตอัตโนมัติไม่สำเร็จ";
    }
    showToast("ไม่มีสิทธิ์บันทึกคู่นี้: " + err.message, "error");
  }
};

window.resetMatchToUpcoming = async () => {
  if (!state.selectedMatchId) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  const isTrack = m?.matchType === "TRACK";
  const matchDesc = m
    ? isTrack
      ? `${getSport(m.sportId).name} (${m.stage || "กรีฑา"})`
      : `${teamLabel(m, "A")} พบ ${teamLabel(m, "B")}`
    : "คู่นี้";
  const msgDetail = isTrack
    ? "ระบบจะล้างเวลา, อันดับ, สถานะฟาวล์, และติ๊กถูกเข้ารอบทั้งหมด (คงรายชื่อโรงเรียนและลู่วิ่งเดิมไว้) แล้วเปลี่ยนสถานะกลับเป็น 'รอแข่งขัน' (UPCOMING)"
    : "ระบบจะล้างคะแนนเป็น 0-0 และเปลี่ยนสถานะกลับเป็น 'รอแข่งขัน' (UPCOMING)";
  if (!confirm(`⚠️ ยืนยันยกเลิกการตัดสิน ${matchDesc} ?\n\n${msgDetail}`)) {
    return;
  }
  try {
    const payload = {
      status: "UPCOMING",
      periodInfo: "",
      notes: "",
      winnerSchoolId: null,
      activeRefereeId: null,
      activeRefereeName: null,
      finishedAtMs: null,
    };
    if (isTrack) {
      payload.lanes = (m.lanes || []).map((l) => ({
        ...l,
        timeStr: "",
        timeMs: null,
        rank: null,
        dqStatus: "OK",
        dqNote: "",
        qualified: false,
      }));
    } else {
      payload.scoreA = 0;
      payload.scoreB = 0;
      payload.sets = [];
      payload.curSetNum = 1;
      payload.curSetPtsA = 0;
      payload.curSetPtsB = 0;
      payload.walkover = false;
    }
    await updateDoc(doc(db, "matches", state.selectedMatchId), payload);
    document.getElementById("consoleScoreA").textContent = "0";
    document.getElementById("consoleScoreB").textContent = "0";
    document.getElementById("consolePeriod").value = "";
    document.getElementById("consoleNotes").value = "";
    closeRefConsole();
    showToast("ยกเลิกการตัดสินและรีเซ็ตคู่นี้กลับเป็นรอแข่งเรียบร้อย", "info");
  } catch (err) {
    showToast("รีเซ็ตไม่สำเร็จ: " + err.message, "error");
  }
};

window.closeRefConsole = () => {
  state.selectedMatchId = null;
  document.getElementById("refWorkspaceGrid")?.classList.remove("is-scoring-active");
  document.getElementById("refActiveConsole").classList.add("hidden");
  document.getElementById("refNoMatchSelected").classList.remove("hidden");
  renderRefMatchList();
  if (window.innerWidth <= 900) {
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
};

document.getElementById("refQuickPeriodChips")?.addEventListener("click", async (e) => {
  const btn = e.target.closest(".chip-btn");
  if (!btn || !btn.dataset.period) return;
  const pEl = document.getElementById("consolePeriod");
  if (!pEl || pEl.disabled) return;
  const targetPeriod = btn.dataset.period;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  if (!m) return;
  const sp = getSport(m.sportId);
  const setMode = isMatchSetMode(m, sp);

  const setMatch = targetPeriod.match(/เซ็ต\s*(\d+)/i);
  if (setMode && setMatch && m.status === "LIVE") {
    const clickedSetNum = Number(setMatch[1]);
    const curPtsA = Number(document.getElementById("consoleScoreA")?.textContent ?? 0);
    const curPtsB = Number(document.getElementById("consoleScoreB")?.textContent ?? 0);
    const curSetNum = m.curSetNum || (Array.isArray(m.sets) ? m.sets.length + 1 : 1);

    if (clickedSetNum > curSetNum && (curPtsA > 0 || curPtsB > 0)) {
      if (curPtsA === curPtsB) {
        return showToast(`แต้มเซ็ตที่ ${curSetNum} ยังเสมอกันอยู่ (${curPtsA}-${curPtsB}) กรุณาตัดสินผู้ชนะก่อนขึ้นเซ็ตใหม่`, "error");
      }
      const ok = confirm(`🏐 คุณกด "${targetPeriod}"\n\nต้องการบันทึกจบเซ็ตที่ ${curSetNum} (${curPtsA} - ${curPtsB}) และเริ่มเซ็ตใหม่ที่ 0 - 0 หรือไม่?`);
      if (ok) {
        await finishCurrentSet();
        return;
      }
    }
  }

  pEl.value = targetPeriod;
  if (m.status === "LIVE") scheduleScoreAutoSave(m.id);
});

window.toggleMatchSetScoring = async () => {
  if (!state.selectedMatchId) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  if (!m || m.matchType === "TRACK") return;
  const sp = getSport(m.sportId);
  const currentMode = isMatchSetMode(m, sp);
  const nextMode = !currentMode;
  if (!confirm(`ยืนยัน${nextMode ? "เปิด" : "ปิด"} "โหมดนับคะแนนเป็นเซ็ต" สำหรับคู่นี้?`)) return;

  m.isSetScoring = nextMode;
  if (nextMode && !m.curSetNum) m.curSetNum = 1;
  syncActiveRefConsole(m);

  try {
    await updateDoc(doc(db, "matches", state.selectedMatchId), {
      isSetScoring: nextMode,
      curSetNum: m.curSetNum || 1,
    });
    showToast(nextMode ? "🏐 เปิดโหมดนับคะแนนเป็นเซ็ตแล้ว" : "⚽ เปลี่ยนเป็นโหมดนับคะแนนปกติแล้ว", "success");
  } catch (err) {
    showToast("บันทึกการตั้งค่าไม่สำเร็จ: " + err.message, "error");
  }
};

window.finishCurrentSet = async () => {
  clearTimeout(window._scoreAutoSaveTimer);
  window._scoreAutoSaveTimer = null;
  if (!state.selectedMatchId) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  if (!m || m.status !== "LIVE") return showToast("กรุณากด 'เริ่มตัดสินคู่นี้ (LIVE)' ก่อนจบเซ็ต", "error");

  const curRef = getCurrentRefIdentity();
  const isLockedByOther = m.activeRefereeId && curRef.id && m.activeRefereeId !== curRef.id;
  if (isLockedByOther && state.assistingMatchId !== m.id) {
    return showToast(`คู่นี้กำลังถูกตัดสินโดย ${m.activeRefereeName || "กรรมการท่านอื่น"}`, "error");
  }

  const ptsA = Number(document.getElementById("consoleScoreA")?.textContent ?? 0);
  const ptsB = Number(document.getElementById("consoleScoreB")?.textContent ?? 0);
  if (ptsA === ptsB) {
    return showToast("แต้มในเซ็ตยังเสมอกันอยู่ กรุณาตัดสินผู้ชนะของเซ็ตนี้ก่อนกดจบเซ็ต", "error");
  }

  let setsArr = Array.isArray(m.sets) ? m.sets.map((s) => ({ ...s })) : [];
  const curSetNum = m.curSetNum || setsArr.length + 1;
  const winnerSide = ptsA > ptsB ? "A" : "B";
  const winnerName = teamLabel(m, winnerSide);

  if (!confirm(`✅ ยืนยันจบ "เซ็ตที่ ${curSetNum}" ด้วยคะแนน ${ptsA} - ${ptsB} (${winnerName} ชนะเซ็ตนี้)?\n\nระบบจะบันทึกแต้มเซ็ต, บวกเซ็ตรวมให้อัตโนมัติ, และรีเซ็ตเป็น 0 - 0 เพื่อเริ่มเซ็ตถัดไป`)) {
    return;
  }

  setsArr = setsArr.filter((s) => s.set !== curSetNum);
  setsArr.push({ set: curSetNum, ptsA, ptsB, winner: winnerSide });
  setsArr.sort((a, b) => a.set - b.set);

  const totalA = setsArr.filter((s) => s.winner === "A").length;
  const totalB = setsArr.filter((s) => s.winner === "B").length;
  const nextSetNum = curSetNum + 1;

  // Immediately update in-memory match object
  m.sets = setsArr;
  m.scoreA = totalA;
  m.scoreB = totalB;
  m.curSetNum = nextSetNum;
  m.curSetPtsA = 0;
  m.curSetPtsB = 0;
  m.periodInfo = `เซ็ต ${nextSetNum}`;
  m.isSetScoring = true;

  // Force DOM scores to 0 immediately
  const scoreAEl = document.getElementById("consoleScoreA");
  const scoreBEl = document.getElementById("consoleScoreB");
  if (scoreAEl) scoreAEl.textContent = "0";
  if (scoreBEl) scoreBEl.textContent = "0";
  const periodEl = document.getElementById("consolePeriod");
  if (periodEl) periodEl.value = `เซ็ต ${nextSetNum}`;

  // Sync active referee console immediately
  syncActiveRefConsole(m);

  try {
    await updateDoc(doc(db, "matches", state.selectedMatchId), {
      sets: setsArr,
      scoreA: totalA,
      scoreB: totalB,
      curSetNum: nextSetNum,
      curSetPtsA: 0,
      curSetPtsB: 0,
      periodInfo: `เซ็ต ${nextSetNum}`,
      isSetScoring: true,
      lastUpdatedById: curRef.id,
      lastUpdatedByName: curRef.name,
    });
    const autoSt = document.getElementById("consoleAutoSaveStatus");
    if (autoSt) {
      autoSt.style.color = "#16a34a";
      autoSt.textContent = `✅ บันทึกเซ็ตที่ ${curSetNum} เรียบร้อย (เริ่มเซ็ตที่ ${nextSetNum}: 0 - 0)`;
    }
    showToast(`🏐 จบเซ็ตที่ ${curSetNum} (${ptsA}-${ptsB})! ผลรวมตอนนี้ ${totalA} - ${totalB} เซ็ต`, "success");
  } catch (err) {
    showToast("บันทึกจบเซ็ตไม่สำเร็จ: " + err.message, "error");
  }
};

window.editCompletedSet = async (idx) => {
  clearTimeout(window._scoreAutoSaveTimer);
  window._scoreAutoSaveTimer = null;
  if (!state.selectedMatchId) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  if (!m || m.status === "FINISHED") return;
  const setsArr = Array.isArray(m.sets) ? m.sets.map((s) => ({ ...s })) : [];
  const target = setsArr[idx];
  if (!target) return;

  const ans = prompt(`✏️ แก้ไขคะแนน "เซ็ตที่ ${target.set}" (รูปแบบ: แต้มA-แต้มB เช่น 25-20):`, `${target.ptsA}-${target.ptsB}`);
  if (ans === null) return;
  const parts = ans.trim().split(/[-:,\s]+/).map(Number);
  if (parts.length !== 2 || parts.some((n) => isNaN(n) || n < 0 || n > 999)) {
    return showToast("รูปแบบไม่ถูกต้อง กรุณากรอกเช่น 25-20", "error");
  }
  if (parts[0] === parts[1]) {
    return showToast("แต้มในเซ็ตต้องไม่เสมอกัน", "error");
  }
  setsArr[idx] = { set: target.set, ptsA: parts[0], ptsB: parts[1], winner: parts[0] > parts[1] ? "A" : "B" };
  const totalA = setsArr.filter((s) => s.winner === "A").length;
  const totalB = setsArr.filter((s) => s.winner === "B").length;
  const curRef = getCurrentRefIdentity();

  m.sets = setsArr;
  m.scoreA = totalA;
  m.scoreB = totalB;
  syncActiveRefConsole(m);

  try {
    await updateDoc(doc(db, "matches", state.selectedMatchId), {
      sets: setsArr,
      scoreA: totalA,
      scoreB: totalB,
      lastUpdatedById: curRef.id,
      lastUpdatedByName: curRef.name,
    });
    showToast(`✏️ แก้ไขเซ็ตที่ ${target.set} เป็น ${parts[0]}-${parts[1]} เรียบร้อย`, "success");
  } catch (err) {
    showToast("แก้ไขเซ็ตไม่สำเร็จ: " + err.message, "error");
  }
};

function updateRegistrationLockUI() {
  const locked = !!state.registrationLocked;
  const isAdmin = state.userProfile?.role === "admin";
  const schoolBanner = document.getElementById("schoolRegLockBanner");
  const schoolFormCard = document.getElementById("schoolAthFormCard");
  if (schoolBanner) schoolBanner.classList.toggle("hidden", !locked);
  if (schoolFormCard) schoolFormCard.classList.toggle("hidden", locked && !isAdmin);

  const admStatus = document.getElementById("admRegLockStatus");
  const admBtn = document.getElementById("admToggleRegLockBtn");
  if (admStatus) {
    admStatus.textContent = locked
      ? "🔒 ปิดรับสมัครแล้ว (โรงเรียนแก้ไข/เพิ่ม/ลบไม่ได้)"
      : "🟢 เปิดรับสมัครอยู่ (โรงเรียนเพิ่ม/แก้ไขได้)";
    admStatus.className = `badge ${locked ? "badge-live" : "badge-finished"}`;
  }
  if (admBtn) {
    admBtn.textContent = locked ? "🔓 เปิดรับสมัคร (ปลดล็อก)" : "🔒 ปิดรับสมัคร & ล็อกรายชื่อ";
    admBtn.className = `btn btn-sm ${locked ? "btn-success" : "btn-warning"}`;
  }
  if (state.userProfile?.role === "school" || isAdmin) renderOwnAthletes();
}

document.getElementById("adminSchoolImpersonateSelect")?.addEventListener("change", (e) => {
  state.adminImpersonatedSchoolId = e.target.value || null;
  updateAuthUI();
});

window.adminManageSchoolAthletes = (schoolId) => {
  state.adminImpersonatedSchoolId = schoolId;
  switchTab("school");
  updateAuthUI();
};

document.getElementById("admToggleRegLockBtn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") return;
  const nextLocked = !state.registrationLocked;
  const msg = nextLocked
    ? "ยืนยันปิดรับสมัครและล็อกรายชื่อนักกีฬา?\n(โรงเรียนจะไม่สามารถเพิ่ม แก้ไข หรือลบรายชื่อได้อีก จนกว่าแอดมินจะปลดล็อก)"
    : "ยืนยันเปิดรับสมัคร (ปลดล็อก) ให้โรงเรียนแก้ไขรายชื่อนักกีฬาได้อีกครั้ง?";
  if (!confirm(msg)) return;
  try {
    await setDoc(doc(db, "settings", "registration"), { locked: nextLocked, updatedAt: serverTimestamp() }, { merge: true });
    showToast(nextLocked ? "🔒 ปิดรับสมัครและล็อกรายชื่อแล้ว" : "🔓 ปลดล็อกให้โรงเรียนแก้ไขรายชื่อได้แล้ว", "success");
  } catch (err) {
    showToast("เปลี่ยนสถานะไม่สำเร็จ: " + err.message, "error");
  }
});

// ==================== 4. SCHOOL ATHLETES (ISOLATED) ====================
const schoolSchedFilterState = {
  lastSchoolId: null,
  sportName: "ALL",
  category: "ALL",
  date: "ALL",
  status: "ALL",
};

function resetSchoolSchedFilters() {
  schoolSchedFilterState.sportName = "ALL";
  schoolSchedFilterState.category = "ALL";
  schoolSchedFilterState.date = "ALL";
  schoolSchedFilterState.status = "ALL";
}

function filterSchoolScheduleMatches(schoolMatches, filterState, getSportFn = getSport) {
  const sportCounts = new Map();
  schoolMatches.forEach((m) => {
    const sp = getSportFn(m.sportId);
    const name = sp?.name || "ไม่ระบุกีฬา";
    const cur = sportCounts.get(name) || { name, icon: sp?.icon || "🏅", count: 0 };
    cur.count += 1;
    sportCounts.set(name, cur);
  });

  // Auto-reset stale filters if selected sport/date no longer exists for active school
  if (filterState.sportName !== "ALL" && !sportCounts.has(filterState.sportName)) {
    filterState.sportName = "ALL";
    filterState.category = "ALL";
  }

  const sportFiltered = schoolMatches.filter((m) => {
    if (filterState.sportName === "ALL") return true;
    const sp = getSportFn(m.sportId);
    return (sp?.name || "ไม่ระบุกีฬา") === filterState.sportName;
  });

  const categoryCounts = new Map();
  sportFiltered.forEach((m) => {
    const sp = getSportFn(m.sportId);
    const cat = (sp?.category || "").trim();
    if (!cat) return;
    categoryCounts.set(cat, (categoryCounts.get(cat) || 0) + 1);
  });
  if (filterState.category !== "ALL" && !categoryCounts.has(filterState.category)) {
    filterState.category = "ALL";
  }

  const dateCounts = new Map();
  schoolMatches.forEach((m) => {
    const d = (m.matchDate || "").trim();
    if (!d) return;
    dateCounts.set(d, (dateCounts.get(d) || 0) + 1);
  });
  if (filterState.date !== "ALL" && !dateCounts.has(filterState.date)) {
    filterState.date = "ALL";
  }

  const filtered = sportFiltered.filter((m) => {
    const sp = getSportFn(m.sportId);
    if (filterState.category !== "ALL" && (sp?.category || "").trim() !== filterState.category) return false;
    if (filterState.date !== "ALL" && (m.matchDate || "").trim() !== filterState.date) return false;
    if (filterState.status !== "ALL" && m.status !== filterState.status) return false;
    return true;
  });

  return { filtered, sportCounts, categoryCounts, dateCounts };
}

function renderSchoolMatchesSchedule(schoolId) {
  if (typeof renderSchoolConflictsPanel === "function") renderSchoolConflictsPanel();
  const listEl = document.getElementById("schoolMyScheduleList");
  const countEl = document.getElementById("schoolMyScheduleCount");
  const filterBarEl = document.getElementById("schoolSchedFilterBar");
  const pillsEl = document.getElementById("schoolSchedSportPills");
  const catSelEl = document.getElementById("schoolSchedCategoryFilter");
  const dateSelEl = document.getElementById("schoolSchedDateFilter");
  const statusSelEl = document.getElementById("schoolSchedStatusFilter");
  const resetBtnEl = document.getElementById("schoolSchedResetBtn");
  if (!listEl) return;

  if (!schoolId) {
    if (filterBarEl) filterBarEl.classList.add("hidden");
    listEl.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">กรุณาเลือกโรงเรียนก่อน</div>`;
    if (countEl) countEl.textContent = "";
    return;
  }

  if (schoolSchedFilterState.lastSchoolId !== schoolId) {
    schoolSchedFilterState.lastSchoolId = schoolId;
  }

  const schoolMatches = state.matches.filter((m) => {
    if (m.schoolAId === schoolId || m.schoolBId === schoolId) return true;
    if (m.matchType === "TRACK") {
      return (m.lanes || []).some((l) => l.schoolId === schoolId);
    }
    return false;
  });

  const orderWeight = { LIVE: 0, UPCOMING: 1, FINISHED: 2 };
  schoolMatches.sort((a, b) => {
    const wDiff = (orderWeight[a.status] ?? 9) - (orderWeight[b.status] ?? 9);
    if (wDiff !== 0) return wDiff;
    return `${a.matchDate || ""} ${a.matchTime || ""}`.localeCompare(`${b.matchDate || ""} ${b.matchTime || ""}`, undefined, { numeric: true });
  });

  if (!schoolMatches.length) {
    if (filterBarEl) filterBarEl.classList.add("hidden");
    if (countEl) countEl.textContent = "(0 รายการ)";
    listEl.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">ยังไม่มีตารางแข่งขันของโรงเรียนในขณะนี้</div>`;
    return;
  }

  const { filtered, sportCounts, categoryCounts, dateCounts } = filterSchoolScheduleMatches(
    schoolMatches,
    schoolSchedFilterState,
    getSport
  );

  const isFiltered =
    schoolSchedFilterState.sportName !== "ALL" ||
    schoolSchedFilterState.category !== "ALL" ||
    schoolSchedFilterState.date !== "ALL" ||
    schoolSchedFilterState.status !== "ALL";

  if (filterBarEl) filterBarEl.classList.remove("hidden");
  if (resetBtnEl) resetBtnEl.classList.toggle("hidden", !isFiltered);

  // Render sport pills dynamically for sports this school actually plays
  if (pillsEl) {
    const sortedSports = [...sportCounts.values()].sort((a, b) =>
      a.name.localeCompare(b.name, "th", { numeric: true })
    );
    pillsEl.innerHTML =
      `<button type="button" class="school-sched-pill${schoolSchedFilterState.sportName === "ALL" ? " active" : ""}" data-sport-name="ALL" aria-pressed="${schoolSchedFilterState.sportName === "ALL"}">🏅 ทั้งหมด <span class="school-sched-pill-count">${schoolMatches.length}</span></button>` +
      sortedSports
        .map((s) => {
          const isAct = schoolSchedFilterState.sportName === s.name;
          return `<button type="button" class="school-sched-pill${isAct ? " active" : ""}" data-sport-name="${esc(s.name)}" aria-pressed="${isAct}">${esc(s.icon)} ${esc(s.name)} <span class="school-sched-pill-count">${s.count}</span></button>`;
        })
        .join("");
  }

  // Populate category/division select
  if (catSelEl) {
    const sortedCats = [...categoryCounts.entries()].sort((a, b) => {
      const wDiff = getSportLevelWeight(extractSportLevel(a[0])) - getSportLevelWeight(extractSportLevel(b[0]));
      return wDiff !== 0 ? wDiff : a[0].localeCompare(b[0], "th", { numeric: true });
    });
    catSelEl.innerHTML =
      `<option value="ALL">🎓 ทุกรุ่น / ช่วงชั้น (${sortedCats.length})</option>` +
      sortedCats.map(([cat, cnt]) => `<option value="${esc(cat)}">${esc(cat)} (${cnt})</option>`).join("");
    catSelEl.value = schoolSchedFilterState.category;
  }

  // Populate match date select
  if (dateSelEl) {
    const sortedDates = [...dateCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    dateSelEl.innerHTML =
      `<option value="ALL">📅 ทุกวันแข่ง (${sortedDates.length} วัน)</option>` +
      sortedDates.map(([d, cnt]) => `<option value="${esc(d)}">📅 ${esc(d)} (${cnt})</option>`).join("");
    dateSelEl.value = schoolSchedFilterState.date;
  }

  // Update status select counts
  if (statusSelEl) {
    const liveCnt = schoolMatches.filter((m) => m.status === "LIVE").length;
    const upCnt = schoolMatches.filter((m) => m.status === "UPCOMING").length;
    const finCnt = schoolMatches.filter((m) => m.status === "FINISHED").length;
    statusSelEl.innerHTML = `
      <option value="ALL">📋 ทุกสถานะ (${schoolMatches.length})</option>
      <option value="LIVE">🔴 กำลังแข่ง (${liveCnt})</option>
      <option value="UPCOMING">⏳ รอแข่ง (${upCnt})</option>
      <option value="FINISHED">✅ จบแล้ว (${finCnt})</option>
    `;
    statusSelEl.value = schoolSchedFilterState.status;
  }

  if (countEl) {
    countEl.textContent = isFiltered
      ? `(แสดง ${filtered.length} / ${schoolMatches.length} รายการ)`
      : `(${schoolMatches.length} รายการ)`;
  }

  if (!filtered.length) {
    listEl.innerHTML = `
      <div class="empty-state" style="grid-column:1/-1;">
        ไม่พบคิวแข่งขันตามตัวกรองที่เลือก
        <div style="margin-top:8px;">
          <button type="button" class="btn btn-outline btn-sm" data-action="reset-school-sched">↺ แสดงคิวแข่งทั้งหมด</button>
        </div>
      </div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((m) => {
      const sp = getSport(m.sportId);
      const cardCls = `school-sched-card${m.status === "LIVE" ? " is-live" : m.status === "FINISHED" ? " is-finished" : ""}`;
      let detailHtml = "";
      if (m.matchType === "TRACK") {
        const myLanes = (m.lanes || []).filter((l) => l.schoolId === schoolId);
        detailHtml = myLanes
          .map((l) => `🏃‍♂️ ลู่ ${l.lane}: <strong>${esc(l.athleteName || "-")}</strong>${m.status === "FINISHED" && l.rank ? ` (อันดับ ${l.rank})` : ""}`)
          .join("<br>");
      } else {
        const scorePart = m.status === "UPCOMING" ? "vs" : `${m.scoreA ?? 0} - ${m.scoreB ?? 0}`;
        detailHtml = `<strong>${esc(teamLabel(m, "A"))}</strong> ${scorePart} <strong>${esc(teamLabel(m, "B"))}</strong>`;
      }
      return `
      <div class="${cardCls}">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:4px;flex-wrap:wrap;">
          ${matchOrderBadge(m)}
          ${statusBadge(m.status)}
        </div>
        <div class="school-sched-sport-row">
          <span>${esc(sp.icon)} ${esc(sp.name)}</span>
          ${sp.category ? `<span class="school-sched-cat-badge">${esc(sp.category)}</span>` : ""}
          ${m.stage ? `<span class="muted" style="font-weight:500;">• ${esc(m.stage)}</span>` : ""}
        </div>
        <div style="font-size:0.86rem;margin-bottom:4px;">${detailHtml}</div>
        <div class="muted" style="font-size:0.76rem;">📅 ${esc(m.matchDate)}${m.venue ? ` • 📍 ${esc(m.venue)}` : ""}</div>
      </div>`;
    })
    .join("");
}

document.getElementById("schoolSchedSportPills")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".school-sched-pill");
  if (!btn) return;
  const nextSport = btn.dataset.sportName || "ALL";
  if (schoolSchedFilterState.sportName !== nextSport) {
    schoolSchedFilterState.sportName = nextSport;
    schoolSchedFilterState.category = "ALL";
  }
  renderSchoolMatchesSchedule(getActiveSchoolIdForPortal());
});

document.getElementById("schoolSchedCategoryFilter")?.addEventListener("change", (e) => {
  schoolSchedFilterState.category = e.target.value || "ALL";
  renderSchoolMatchesSchedule(getActiveSchoolIdForPortal());
});

document.getElementById("schoolSchedDateFilter")?.addEventListener("change", (e) => {
  schoolSchedFilterState.date = e.target.value || "ALL";
  renderSchoolMatchesSchedule(getActiveSchoolIdForPortal());
});

document.getElementById("schoolSchedStatusFilter")?.addEventListener("change", (e) => {
  schoolSchedFilterState.status = e.target.value || "ALL";
  renderSchoolMatchesSchedule(getActiveSchoolIdForPortal());
});

document.getElementById("schoolSchedResetBtn")?.addEventListener("click", () => {
  resetSchoolSchedFilters();
  renderSchoolMatchesSchedule(getActiveSchoolIdForPortal());
});

document.getElementById("schoolMyScheduleList")?.addEventListener("click", (e) => {
  if (e.target.closest('[data-action="reset-school-sched"]')) {
    resetSchoolSchedFilters();
    renderSchoolMatchesSchedule(getActiveSchoolIdForPortal());
  }
});

function renderOwnAthletes() {
  const activeScId = getActiveSchoolIdForPortal();
  renderSchoolMatchesSchedule(activeScId);
  const activeAthletes = getActiveSchoolAthletesForPortal();
  const isAdmin = state.userProfile?.role === "admin";
  const sportFilterEl = document.getElementById("ownAthSportFilter");
  if (sportFilterEl) {
    const prev = sportFilterEl.value || "ALL";
    sportFilterEl.innerHTML =
      `<option value="ALL">ทุกชนิดกีฬา / ทุกประเภท (${activeAthletes.length} คน)</option>` +
      state.sports
        .map((s) => {
          const cnt = activeAthletes.filter((a) => a.sportId === s.id).length;
          return `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)}) — ${cnt} คน</option>`;
        })
        .join("");
    if ([...sportFilterEl.options].some((o) => o.value === prev)) sportFilterEl.value = prev;
  }

  const q = (document.getElementById("ownAthSearch")?.value || "").trim().toLowerCase();
  const spFilter = sportFilterEl?.value || "ALL";

  const filtered = activeAthletes.filter((a) => {
    if (spFilter !== "ALL" && a.sportId !== spFilter) return false;
    if (q && !(a.fullName || "").toLowerCase().includes(q) && !(a.jerseyNo || "").toLowerCase().includes(q)) return false;
    return true;
  });

  document.getElementById("ownAthleteCount").textContent =
    filtered.length === activeAthletes.length
      ? activeAthletes.length
      : `${filtered.length} / ${activeAthletes.length}`;

  const sportsByName = {};
  activeAthletes.forEach((a) => {
    const k = normalizeAthName(a.fullName);
    if (!k) return;
    if (!sportsByName[k]) sportsByName[k] = new Set();
    if (a.sportId) sportsByName[k].add(a.sportId);
  });
  const liveSchoolMatches = state.matches.filter(
    (m) => m.status === "LIVE" && (m.schoolAId === activeScId || m.schoolBId === activeScId)
  );

  if (!filtered.length) {
    document.getElementById("ownAthletesBody").innerHTML =
      `<tr><td colspan="5" class="empty-state">${activeAthletes.length ? "ไม่พบรายชื่อนักกีฬาตามเงื่อนไขที่เลือก" : "ยังไม่มีรายชื่อนักกีฬาของโรงเรียน"}</td></tr>`;
    populateCertOptions();
    return;
  }

  // Group athletes by sportId so each sport/category is clearly separated
  const grouped = new Map();
  filtered.forEach((a) => {
    const key = a.sportId || "_none";
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(a);
  });

  let htmlRows = "";
  for (const [sportId, list] of grouped.entries()) {
    const sp = getSport(sportId);
    htmlRows += `
      <tr class="athlete-sport-group-row">
        <td colspan="5">
          ${esc(sp.icon)} ${esc(sp.name)} ${sp.category ? `— ${esc(sp.category)}` : ""}
          <span class="badge badge-info" style="margin-left:6px;">${list.length} คน</span>
        </td>
      </tr>`;
    htmlRows += list
      .map((a) => {
        const regSports = sportsByName[normalizeAthName(a.fullName)] || new Set();
        const regSportLabels = [...regSports].map((sid) => {
          const s = getSport(sid);
          return `${s.icon || "🏅"} ${s.name}${s.category ? ` (${s.category})` : ""}`;
        });
        const liveNow = liveSchoolMatches
          .filter((m) => regSports.has(m.sportId))
          .map((m) => {
            const lsp = getSport(m.sportId);
            return `${lsp.icon} ${lsp.name}${m.venue ? ` (${m.venue})` : ""}`;
          });
        return `
        <tr>
          <td><span class="muted" style="font-size:0.8rem;">${esc(sp.icon)} ${esc(sp.name)}</span></td>
          <td>
            <div class="ath-name-cell">
              ${a.photoData ? `<img src="${a.photoData}" alt="${esc(a.fullName)}" class="ath-table-thumb" onclick="openAthPhotoLightbox('${a.id}')" title="คลิกเพื่อดูรูปใหญ่ / เปลี่ยนหรือลบรูป" />` : ""}
              <div>
                <strong>${esc(a.fullName)}</strong>${a.gender ? ` <span class="badge" style="font-size:0.72rem;padding:1px 6px;">${a.gender === "ชาย" ? "👦" : a.gender === "หญิง" ? "👧" : ""} ${esc(a.gender)}</span>` : ""}
                ${
                  regSports.size > 1
                    ? `<span class="badge badge-info">ลง ${regSports.size} กีฬา</span><div class="muted" style="font-size:0.76rem;margin-top:2px;">🏅 ${esc(regSportLabels.join(", "))}</div>`
                    : ""
                }
                ${liveNow.length ? `<br><span class="badge badge-live">🔴 กำลังแข่ง: ${esc(liveNow.join(", "))}</span>` : ""}
                ${a.position ? `<br><span class="muted" style="font-size:0.78rem;">${esc(a.position)}</span>` : ""}
              </div>
            </div>
          </td>
          <td>${esc(a.grade)}</td>
          <td>${esc(a.jerseyNo || "-")}</td>
          <td style="display:flex;gap:6px;">
            ${
              state.registrationLocked && !isAdmin
                ? `<span class="muted" style="font-size:0.78rem;">🔒 ล็อกแล้ว</span>`
                : `<button class="btn btn-outline btn-sm" onclick="openAddMoreSportsModal('${a.id}')" title="เพิ่มนักกีฬาคนนี้ลงชนิดกีฬาอื่น">➕ เพิ่มกีฬา</button>
                   <button class="btn btn-outline btn-sm" onclick="triggerQuickAthletePhoto('${a.id}')" title="ถ่ายรูปจากกล้องมือถือหรือเลือกรูปและบันทึกทันที">${a.photoData ? "📸 เปลี่ยนรูป" : "📸 ถ่ายรูป"}</button>
                   <button class="btn btn-outline btn-sm" onclick="openEditAthleteModal('${a.id}')">✏️ แก้ไข</button>
                   <button class="btn btn-danger btn-sm" onclick="deleteDocByCol('athletes', '${a.id}')">ลบ</button>`
            }
          </td>
        </tr>`;
      })
      .join("");
  }

  document.getElementById("ownAthletesBody").innerHTML = htmlRows;
  updateAthSelectedSportDisplay(true);
  populateCertOptions();
  if (typeof renderBulkAthletePreview === "function") renderBulkAthletePreview();
}

["ownAthSearch", "ownAthSportFilter"].forEach((id) => {
  document.getElementById(id)?.addEventListener("input", renderOwnAthletes);
  document.getElementById(id)?.addEventListener("change", renderOwnAthletes);
});

function isMixedAthleteSport(sport) {
  if (!sport) return false;
  if (matchesSportGender(sport, "ผสม")) return true;
  const sType = sport.sportType || "TEAM";
  const lv = extractSportLevel(sport.category);
  return sType === "TEAM" && (lv === "อนุบาล" || lv === "ช่วงชั้นที่ 1");
}

function getExpectedAthleteGenderForSport(sport) {
  if (!sport || isMixedAthleteSport(sport)) return "";
  if (matchesSportGender(sport, "ชาย")) return "ชาย";
  if (matchesSportGender(sport, "หญิง")) return "หญิง";
  return "";
}

function normalizeThaiDigits(str) {
  return String(str || "").replace(/[๐-๙]/g, (ch) => String(ch.charCodeAt(0) - 0x0e50));
}

function normalizeAthleteGenderInput(raw) {
  const v = String(raw || "").trim();
  if (!v || v === "-") return "";
  const lower = v.toLowerCase();
  if (
    v === "ชาย" ||
    v === "ช" ||
    v === "ช." ||
    v === "ด.ช." ||
    v === "ด.ช" ||
    v === "เด็กชาย" ||
    v === "นาย" ||
    v === "ชายล้วน" ||
    lower === "m" ||
    lower === "male" ||
    lower === "boy"
  ) {
    return "ชาย";
  }
  if (
    v === "หญิง" ||
    v === "ญ" ||
    v === "ญ." ||
    v === "ด.ญ." ||
    v === "ด.ญ" ||
    v === "เด็กหญิง" ||
    v === "น.ส." ||
    v === "น.ส" ||
    v === "นางสาว" ||
    v === "นาง" ||
    v === "หญิงล้วน" ||
    lower === "f" ||
    lower === "female" ||
    lower === "girl"
  ) {
    return "หญิง";
  }
  return v;
}

function inferGenderFromThaiName(fullName) {
  const v = String(fullName || "").trim();
  if (!v) return "";
  if (/^(ด\.?\s*ช\.?|เด็กชาย|นาย)/.test(v)) return "ชาย";
  if (/^(ด\.?\s*ญ\.?|เด็กหญิง|น\.?\s*ส\.?|นางสาว)/.test(v)) return "หญิง";
  return "";
}

function normalizeAthleteGradeInput(raw) {
  const v = normalizeThaiDigits(raw).trim().replace(/\s+/g, " ");
  if (!v || v === "-") return "";
  const compact = v.replace(/\s+/g, "");
  if (
    v === "อนุบาล" ||
    /^ระดับอนุบาล$/.test(compact) ||
    /^ปฐมวัย$/.test(compact) ||
    /^อนุบาล[1-3](?:-[1-3])?$/.test(compact) ||
    /^อ\.?[1-3](?:-(?:อ\.?)?[1-3])?$/.test(compact)
  ) {
    return "อนุบาล";
  }
  if (
    v === "ช่วงชั้นที่ 1" ||
    /^ช่วงชั้น(?:ที่)?1$/.test(compact) ||
    /^ช\.?1$/.test(compact) ||
    /^ประถม(?:ศึกษา)?[1-3](?:-[1-3])?$/.test(compact) ||
    /^ป\.?[1-3](?:-(?:ป\.?)?[1-3])?$/.test(compact)
  ) {
    return "ช่วงชั้นที่ 1";
  }
  if (
    v === "ช่วงชั้นที่ 2" ||
    /^ช่วงชั้น(?:ที่)?2$/.test(compact) ||
    /^ช\.?2$/.test(compact) ||
    /^ประถม(?:ศึกษา)?[4-6](?:-[4-6])?$/.test(compact) ||
    /^ป\.?[4-6](?:-(?:ป\.?)?[4-6])?$/.test(compact)
  ) {
    return "ช่วงชั้นที่ 2";
  }
  if (
    v === "ช่วงชั้นที่ 3" ||
    /^ช่วงชั้น(?:ที่)?3$/.test(compact) ||
    /^ช\.?3$/.test(compact) ||
    /^มัธยม(?:ศึกษา)?(?:ตอนต้น|ต้น|[1-3](?:-[1-3])?)$/.test(compact) ||
    /^ม\.?[1-3](?:-(?:ม\.?)?[1-3])?$/.test(compact)
  ) {
    return "ช่วงชั้นที่ 3";
  }
  return "";
}

function syncAthGenderRequirement(sportId, genderElId, reqTagElId, hintElId, preserveCurrent = false) {
  const sp = getSport(sportId);
  const isMixed = isMixedAthleteSport(sp);
  const genderEl = document.getElementById(genderElId);
  const reqTagEl = document.getElementById(reqTagElId);
  const hintEl = hintElId ? document.getElementById(hintElId) : null;
  if (hintEl) hintEl.classList.toggle("hidden", !isMixed);
  if (reqTagEl) reqTagEl.textContent = isMixed ? "(ไม่บังคับ — รุ่นผสม)" : "(จำเป็น)";
  if (genderEl) {
    genderEl.required = !isMixed;
    if (!isMixed && !preserveCurrent) {
      const exp = getExpectedAthleteGenderForSport(sp);
      if (exp) genderEl.value = exp;
    }
  }
}

document.getElementById("athSport")?.addEventListener("change", (e) => {
  syncAthGenderRequirement(e.target.value, "athGender", "athGenderReqTag", "athSportMixedHint");
  renderBulkAthletePreview();
});

document.getElementById("athName")?.addEventListener("input", (e) => {
  const genderEl = document.getElementById("athGender");
  if (!genderEl || genderEl.value) return;
  const v = (e.target.value || "").trim();
  if (v.startsWith("ด.ช.") || v.startsWith("นาย")) genderEl.value = "ชาย";
  else if (v.startsWith("ด.ญ.") || v.startsWith("น.ส.") || v.startsWith("นางสาว")) genderEl.value = "หญิง";
});

document.getElementById("addAthleteForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.user) return;
  if (state.userProfile?.role === "school" && state.registrationLocked) {
    return showToast("ปิดรับสมัครแล้ว ไม่สามารถเพิ่มรายชื่อได้", "error");
  }
  const targetSchoolId = getActiveSchoolIdForPortal();
  if (!targetSchoolId) return showToast("กรุณาเลือกโรงเรียนก่อน", "error");
  const keepSport = document.getElementById("athSport")?.value || "";
  const keepAthGender = normalizeAthleteGenderInput(document.getElementById("athGender")?.value || "");
  const keepGrade = document.getElementById("athGrade")?.value || "";
  const sportObj = getSport(keepSport);
  const isMixed = isMixedAthleteSport(sportObj);
  const expectedGender = getExpectedAthleteGenderForSport(sportObj);
  if (!isMixed) {
    if (keepAthGender !== "ชาย" && keepAthGender !== "หญิง") {
      return showToast("กรุณาระบุเพศนักกีฬา (ชาย / หญิง) ก่อนบันทึก", "error");
    }
    if (expectedGender && keepAthGender !== expectedGender) {
      return showToast(`เพศนักกีฬา (${keepAthGender}) ไม่ตรงกับชนิดกีฬาที่เลือก (${sportObj.category})`, "error");
    }
  }
  try {
    const athPool = (state.allAthletes?.length ? state.allAthletes : state.ownAthletes) || [];
    const athPhotoData = document.getElementById("athPhotoFile")?.dataset.photoData || "";
    const samePersonPhoto = athPhotoData || (
      athPool.find((x) =>
        x.schoolId === targetSchoolId
        && normalizeAthleteNameKey(x.fullName) === normalizeAthleteNameKey(document.getElementById("athName").value.trim())
        && x.photoData
      )?.photoData || ""
    );
    await addDoc(collection(db, "athletes"), {
      schoolId: targetSchoolId,
      sportId: keepSport,
      fullName: document.getElementById("athName").value.trim(),
      gender: keepAthGender || "",
      grade: keepGrade.trim(),
      jerseyNo: document.getElementById("athJersey").value.trim(),
      position: document.getElementById("athPosition").value.trim(),
      ...(samePersonPhoto ? { photoData: samePersonPhoto } : {}),
      createdAt: serverTimestamp(),
    });
    e.target.reset();
    resetAthPhotoInput("athPhotoFile", "athPhotoPreviewBox", "athPhotoClearBtn");
    populateAthSportOptions();
    if (keepSport && document.getElementById("athSport")) document.getElementById("athSport").value = keepSport;
    updateAthSelectedSportDisplay(true);
    if (document.getElementById("athGender")) document.getElementById("athGender").value = keepAthGender;
    if (keepGrade && document.getElementById("athGrade")) document.getElementById("athGrade").value = keepGrade;
    showToast("เพิ่มรายชื่อนักกีฬาเรียบร้อย", "success");
  } catch (err) {
    showToast("เกิดข้อผิดพลาด: " + err.message, "error");
  }
});

const VALID_ATHLETE_GRADES = new Set(["อนุบาล", "ช่วงชั้นที่ 1", "ช่วงชั้นที่ 2", "ช่วงชั้นที่ 3"]);

function normalizeAthleteNameKey(fullName) {
  return String(fullName || "")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^ด\s*\.\s*ช\s*\.\s*/, "ด.ช.")
    .replace(/^เด็กชาย\s*/, "ด.ช.")
    .replace(/^ด\s*\.\s*ญ\s*\.\s*/, "ด.ญ.")
    .replace(/^เด็กหญิง\s*/, "ด.ญ.")
    .replace(/^น\s*\.\s*ส\s*\.\s*/, "น.ส.")
    .replace(/^นางสาว\s*/, "น.ส.")
    .replace(/^นาย\s+/, "นาย")
    .replace(/^(ด\.ช\.|ด\.ญ\.|น\.ส\.)\s+/, "$1")
    .toLowerCase();
}

function splitBulkSpreadsheetLine(line) {
  const raw = String(line || "").replace(/\r$/, "");
  if (raw.includes("\t")) {
    return raw.split("\t").map((c) => {
      let t = c.trim();
      if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
        t = t.slice(1, -1).replace(/""/g, '"').trim();
      }
      return t;
    });
  }
  // Lightweight RFC-4180 CSV parser preserving empty columns & quoted commas
  const cols = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      cols.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

function cleanSportMatchText(str) {
  return normalizeThaiDigits(str)
    .toLowerCase()
    .replace(/[^\u0E00-\u0E7Fa-z0-9x×]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractNumbersList(str) {
  return (normalizeThaiDigits(str).match(/\d+/g) || []).map((n) => String(Number(n)));
}

function findSportCandidatesByName(rawSport, sportsList = state.sports) {
  const list = Array.isArray(sportsList) ? sportsList : [];
  const trimmed = normalizeThaiDigits(rawSport).trim();
  if (!trimmed || !list.length) return { exactSport: null, candidates: [] };

  const cleanedInput = cleanSportMatchText(trimmed);
  const compactInput = cleanedInput.replace(/\s+/g, "");

  // 1) Exact match against full sport label (e.g. "ฟุตบอล 7 คน (ช่วงชั้นที่ 2 ชาย)")
  for (const sp of list) {
    const full1 = cleanSportMatchText(`${sp.name || ""} ${sp.category || ""}`);
    if (full1 && (full1 === cleanedInput || full1.replace(/\s+/g, "") === compactInput)) {
      return { exactSport: sp, candidates: [sp] };
    }
  }

  // Strip trailing parenthetical category if user pasted partial label
  const baseRaw = trimmed.replace(/\s*\([^)]*\)\s*$/, "").trim();
  const baseClean = cleanSportMatchText(baseRaw);
  const baseCompact = baseClean.replace(/\s+/g, "");

  // 2) Exact sp.name match
  const exactName = list.filter((sp) => {
    const n = cleanSportMatchText(sp.name || "");
    return n === baseClean || n.replace(/\s+/g, "") === baseCompact;
  });
  if (exactName.length) return { exactSport: null, candidates: exactName };

  // 3) Track & Relay exact distance matching (prevents 60 matching 600 or 50 matching 150)
  const isRelayQuery = /ผลัด|4\s*[x×]\s*\d+/i.test(baseRaw);
  if (isRelayQuery) {
    const relayMatch = baseRaw.match(/4\s*[x×]\s*(\d+)/i);
    const dist = relayMatch ? String(Number(relayMatch[1])) : null;
    const relayCands = list.filter((sp) => {
      const nm = normalizeThaiDigits(sp.name || "");
      if (!/ผลัด|4\s*[x×]/i.test(nm)) return false;
      if (!dist) return true;
      const m = nm.match(/4\s*[x×]\s*(\d+)/i);
      return m && String(Number(m[1])) === dist;
    });
    if (relayCands.length) return { exactSport: null, candidates: relayCands };
  }

  if (/วิ่ง/.test(baseRaw) && !isRelayQuery) {
    const nums = extractNumbersList(baseRaw);
    const runCands = list.filter((sp) => {
      const nm = normalizeThaiDigits(sp.name || "");
      if (!/วิ่ง/.test(nm) || /ผลัด|4\s*[x×]/i.test(nm)) return false;
      if (!nums.length) return true;
      const spNums = extractNumbersList(nm);
      return spNums.length > 0 && nums.every((n) => spNums.includes(n));
    });
    if (runCands.length) return { exactSport: null, candidates: runCands };
  }

  // 4) Common Thai teacher sport aliases
  const ALIAS_GROUPS = [
    { match: /^(ฟุตบอล|ฟุตบอล7คน|ฟุตบอล7|บอล|บอล7คน|ฟุตบอลทีมผสม|ฟุตบอลทีมผสม7คน|football|soccer)$/, target: "ฟุตบอล" },
    { match: /^(วอลเลย์|วอลเลย์บอล|วอลเล่ย์|วอลเล่ย์บอล|วอลเลย์ฯ|volleyball)$/, target: "วอลเลย์" },
    { match: /^(ตะกร้อ|เซปักตะกร้อ|เซปัก|takraw|sepaktakraw)$/, target: "ตะกร้อ" },
    { match: /^(ปิงปอง|เทเบิลเทนนิส|เทเบิ้ลเทนนิส|เทเบิล|tabletennis|pingpong)$/, target: "เทเบิลเทนนิส" },
    { match: /^(เปตอง|เปตองทีม|petanque)$/, target: "เปตอง" },
    { match: /^(แชร์บอล|chairball)$/, target: "แชร์บอล" },
    { match: /^(ชักเย่อ|ชักกะเย่อ|tugofwar)$/, target: "ชักเย่อ" },
    { match: /^(กระโดดไกล|longjump)$/, target: "กระโดดไกล" },
    { match: /^(ทุ่มน้ำหนัก|shotput)$/, target: "ทุ่มน้ำหนัก" },
  ];
  for (const ag of ALIAS_GROUPS) {
    if (ag.match.test(baseCompact)) {
      const aliasCands = list.filter((sp) => {
        const nc = cleanSportMatchText(sp.name || "").replace(/\s+/g, "");
        return nc.includes(ag.target) || (ag.target === "เทเบิลเทนนิส" && nc.includes("ปิงปอง"));
      });
      if (aliasCands.length) return { exactSport: null, candidates: aliasCands };
    }
  }

  // 5) Safe substring fallback (reject numeric mismatches like 60 vs 100)
  const qNums = extractNumbersList(baseRaw);
  const subCands = list.filter((sp) => {
    const nc = cleanSportMatchText(sp.name || "").replace(/\s+/g, "");
    if (!nc || !baseCompact) return false;
    const textMatch = nc.includes(baseCompact) || baseCompact.includes(nc);
    if (!textMatch) return false;
    if (qNums.length) {
      const spNums = extractNumbersList(sp.name || "");
      return qNums.every((n) => spNums.includes(n));
    }
    return true;
  });
  return { exactSport: null, candidates: subCands };
}

function pickPreferredSportCandidate(list, rawSport) {
  if (!list || !list.length) return null;
  if (list.length === 1) return list[0];
  const targetClean = cleanSportMatchText(rawSport);
  const exactTie = list.find((sp) => cleanSportMatchText(sp.name) === targetClean);
  if (exactTie) return exactTie;
  // Prefer the sport that actually has scheduled matches in live tournament state
  if (typeof state !== "undefined" && Array.isArray(state.matches) && state.matches.length) {
    const counts = list.map((sp) => ({
      sp,
      cnt: state.matches.filter((m) => m.sportId === sp.id).length,
    }));
    counts.sort((a, b) => b.cnt - a.cnt);
    if (counts[0].cnt > counts[1].cnt) return counts[0].sp;
  }
  // Fallback: shortest canonical name (e.g. "ฟุตบอล 7 คน" over "ฟุตบอลทีมผสม 7 คน")
  return [...list].sort((a, b) => String(a.name || "").length - String(b.name || "").length)[0];
}

function resolveAthleteSportFromRow(rawSport, grade, gender, sportsList = state.sports) {
  const { exactSport, candidates } = findSportCandidatesByName(rawSport, sportsList);
  if (exactSport) {
    return { sport: exactSport, error: "" };
  }
  if (!candidates.length) {
    return { sport: null, error: `ไม่พบชนิดกีฬา "${rawSport}" ในระบบ` };
  }
  if (!grade) {
    return { sport: null, error: "ไม่สามารถจับคู่รุ่นกีฬาได้เพราะยังไม่ระบุช่วงชั้นที่ถูกต้อง" };
  }

  const levelMatches = candidates.filter((sp) => extractSportLevel(sp.category) === grade);
  if (!levelMatches.length) {
    const availLevels = [...new Set(candidates.map((s) => extractSportLevel(s.category)).filter(Boolean))].join(", ");
    return {
      sport: null,
      error: `กีฬา "${rawSport}" ไม่มีรุ่น ${grade}${availLevels ? ` (เปิดรับ: ${availLevels})` : ""}`,
    };
  }

  // Mixed-only category for this level (e.g. ฟุตบอล 7 คน อนุบาล ผสม / ช่วงชั้นที่ 1 ผสม)
  const mixedMatches = levelMatches.filter((sp) => isMixedAthleteSport(sp));
  const genderedMatches = levelMatches.filter((sp) => !isMixedAthleteSport(sp));

  if (mixedMatches.length >= 1 && !genderedMatches.length) {
    return { sport: pickPreferredSportCandidate(mixedMatches, rawSport), error: "" };
  }

  if (gender === "ชาย" || gender === "หญิง") {
    const gMatches = genderedMatches.filter((sp) => matchesSportGender(sp, gender));
    if (gMatches.length === 1) return { sport: gMatches[0], error: "" };
    if (gMatches.length > 1) {
      const exactTie = gMatches.find((sp) => cleanSportMatchText(sp.name) === cleanSportMatchText(rawSport));
      if (exactTie) return { sport: exactTie, error: "" };
      return {
        sport: null,
        error: `ชื่อกีฬา "${rawSport}" ตรงกับหลายรายการ (${gMatches.map((s) => s.name).join(" / ")}) กรุณาระบุชื่อเต็ม`,
      };
    }
    if (mixedMatches.length >= 1) {
      return { sport: pickPreferredSportCandidate(mixedMatches, rawSport), error: "" };
    }
    return { sport: null, error: `กีฬา "${rawSport}" รุ่น ${grade} ไม่ได้เปิดรับเพศ ${gender}` };
  }

  // Gender is blank: only valid if mixed sport(s) exist without gendered alternatives
  if (!gender) {
    if (mixedMatches.length >= 1 && !genderedMatches.length) {
      return { sport: pickPreferredSportCandidate(mixedMatches, rawSport), error: "" };
    }
    return { sport: null, error: `กรุณาระบุเพศ (ชาย/หญิง) เพื่อจับคู่รุ่นกีฬา "${rawSport}"` };
  }

  return { sport: null, error: `เพศ "${gender}" ไม่ถูกต้อง (ต้องระบุ ชาย หรือ หญิง)` };
}

function detectBulkAthleteFormat(parsedLines, sportsList = state.sports) {
  if (!parsedLines.length) return { format: "multi", startIdx: 0 };
  const first = parsedLines[0];
  const c0 = (first[0] || "").trim().toLowerCase();

  // Header row check
  if (/^(ชนิดกีฬา|ประเภทกีฬา|รายการกีฬา|กีฬา|sport)/.test(c0)) {
    return { format: "multi", startIdx: 1 };
  }
  if (/^(ชื่อ|ชื่อ-สกุล|ชื่อ-นามสกุล|นักกีฬา|name|full\s*name)/.test(c0)) {
    return { format: "single", startIdx: 1 };
  }

  // No header row: inspect first data row smartly
  const looksLikePerson = (s) => /^(ด\.?\s*ช\.?|ด\.?\s*ญ\.?|เด็กชาย|เด็กหญิง|นาย|นางสาว|น\.?\s*ส\.?)/.test(String(s || "").trim());
  const gradeAt2 = Boolean(normalizeAthleteGradeInput(first[2] || ""));
  const gradeAt3 = Boolean(normalizeAthleteGradeInput(first[3] || ""));

  if (gradeAt3 && !gradeAt2) return { format: "multi", startIdx: 0 };
  if (gradeAt2 && !gradeAt3) return { format: "single", startIdx: 0 };
  if (looksLikePerson(first[1]) && !looksLikePerson(first[0])) return { format: "multi", startIdx: 0 };
  if (looksLikePerson(first[0])) return { format: "single", startIdx: 0 };
  if (first[0] && first[1] && findSportCandidatesByName(first[0], sportsList).candidates.length > 0) {
    return { format: "multi", startIdx: 0 };
  }
  return { format: first.length >= 6 ? "multi" : "single", startIdx: 0 };
}

function parseBulkAthletesSmart(rawText, fallbackSportObj, existingAthletes = [], sportsList = state.sports) {
  const cleanedRaw = String(rawText || "").replace(/^\uFEFF/, "");
  const rawLines = cleanedRaw.split(/\r?\n/);
  const nonEmptyLines = [];
  rawLines.forEach((ln, idx) => {
    const cols = splitBulkSpreadsheetLine(ln);
    if (cols.some((c) => c !== "")) {
      nonEmptyLines.push({ lineNo: idx + 1, cols });
    }
  });

  if (!nonEmptyLines.length) {
    return { detectedFormat: "multi", rows: [], validItems: [], dupRows: [], errRows: [] };
  }

  const { format, startIdx } = detectBulkAthleteFormat(
    nonEmptyLines.map((x) => x.cols),
    sportsList
  );

  // Build existing duplicate lookup set: sportId::normalizedName
  const existingKeys = new Set();
  (existingAthletes || []).forEach((a) => {
    if (a?.sportId && a?.fullName) {
      existingKeys.add(`${a.sportId}::${normalizeAthleteNameKey(a.fullName)}`);
    }
  });
  const seenInFileKeys = new Set();

  const rows = [];
  const validItems = [];
  const dupRows = [];
  const errRows = [];

  for (let i = startIdx; i < nonEmptyLines.length; i++) {
    const { lineNo, cols } = nonEmptyLines[i];
    // Skip repeated header rows pasted mid-file
    const firstCellLower = (cols[0] || "").trim().toLowerCase();
    if (
      /^(ชนิดกีฬา|ประเภทกีฬา|รายการกีฬา|sport)$/.test(firstCellLower) ||
      /^(ชื่อ|ชื่อ-สกุล|ชื่อ-นามสกุล|full\s*name)$/.test(firstCellLower)
    ) {
      continue;
    }

    const isMulti = format === "multi";
    const rawSport = isMulti ? cols[0] || "" : "";
    const fullName = (isMulti ? cols[1] : cols[0]) || "";
    const rawGender = (isMulti ? cols[2] : cols[1]) || "";
    const rawGrade = (isMulti ? cols[3] : cols[2]) || "";
    const jerseyNo = (isMulti ? cols[4] : cols[3]) || "";
    const position = (isMulti ? cols[5] : cols[4]) || "";

    const errors = [];
    if (!fullName) errors.push("ไม่ระบุชื่อ-นามสกุล");

    // Gender normalization + auto-inference from Thai prefix when blank
    let gender = normalizeAthleteGenderInput(rawGender);
    let genderAutoInferred = false;
    if (!gender && fullName) {
      const inferred = inferGenderFromThaiName(fullName);
      if (inferred) {
        gender = inferred;
        genderAutoInferred = true;
      }
    }
    if (gender && gender !== "ชาย" && gender !== "หญิง") {
      errors.push(`เพศไม่ถูกต้อง ("${rawGender}")`);
    }

    // Grade normalization
    const grade = normalizeAthleteGradeInput(rawGrade);
    if (!grade || !VALID_ATHLETE_GRADES.has(grade)) {
      errors.push(`ช่วงชั้นไม่ถูกต้อง ("${rawGrade || "ว่าง"}")`);
    }

    // Sport resolution
    let sportObj = null;
    if (isMulti) {
      if (!rawSport) {
        errors.push("ไม่ระบุชนิดกีฬา");
      } else {
        const res = resolveAthleteSportFromRow(rawSport, grade, gender, sportsList);
        if (res.sport) {
          sportObj = res.sport;
        } else if (res.error) {
          errors.push(res.error);
        }
      }
    } else {
      sportObj = fallbackSportObj || null;
      if (!sportObj) {
        errors.push("ยังไม่ได้เลือกชนิดกีฬาด้านบน");
      }
    }

    // Validate gender & grade consistency against resolved sportObj
    if (sportObj) {
      const isMixed = isMixedAthleteSport(sportObj);
      const expectedGender = getExpectedAthleteGenderForSport(sportObj);
      if (!isMixed) {
        if (!gender) {
          errors.push("กรุณาระบุเพศ (ชาย/หญิง)");
        } else if ((gender === "ชาย" || gender === "หญิง") && expectedGender && gender !== expectedGender) {
          errors.push(`เพศ (${gender}) ไม่ตรงกับรุ่นกีฬา (${expectedGender})`);
        }
      }
      const spLevel = extractSportLevel(sportObj.category);
      if (grade && spLevel && VALID_ATHLETE_GRADES.has(spLevel) && spLevel !== grade) {
        errors.push(`ช่วงชั้น (${grade}) ไม่ตรงกับรุ่นกีฬา (${spLevel})`);
      }
    }

    let status = "OK";
    let statusText = "พร้อมนำเข้า";
    if (errors.length) {
      status = "ERR";
      statusText = errors.join(" • ");
    } else {
      const dupKey = `${sportObj.id}::${normalizeAthleteNameKey(fullName)}`;
      if (existingKeys.has(dupKey)) {
        status = "DUP_DB";
        statusText = "ซ้ำกับรายชื่อในระบบแล้ว";
      } else if (seenInFileKeys.has(dupKey)) {
        status = "DUP_FILE";
        statusText = "ซ้ำกันภายในไฟล์นี้";
      } else {
        seenInFileKeys.add(dupKey);
      }
    }

    const rowObj = {
      rowNum: rows.length + 1,
      lineNo,
      rawSport,
      sportId: sportObj?.id || "",
      sportObj,
      fullName,
      gender: gender === "ชาย" || gender === "หญิง" ? gender : "",
      rawGender,
      genderAutoInferred,
      grade,
      rawGrade,
      jerseyNo,
      position,
      status,
      statusText,
      errors,
    };

    rows.push(rowObj);
    if (status === "OK") validItems.push(rowObj);
    else if (status === "DUP_DB" || status === "DUP_FILE") dupRows.push(rowObj);
    else errRows.push(rowObj);
  }

  return { detectedFormat: format, rows, validItems, dupRows, errRows };
}

function getBulkImportEffectiveItems(parsed) {
  const skipDup = document.getElementById("bulkAthSkipDup")?.checked ?? true;
  if (skipDup) return parsed.validItems;
  return [...parsed.validItems, ...parsed.dupRows];
}

function renderBulkAthletePreview() {
  const textEl = document.getElementById("bulkAthleteText");
  const boxEl = document.getElementById("bulkAthPreviewBox");
  const badgeEl = document.getElementById("bulkAthFormatBadge");
  const summaryEl = document.getElementById("bulkAthPreviewSummary");
  const tbodyEl = document.getElementById("bulkAthPreviewBody");
  const btnEl = document.getElementById("bulkImportBtn");
  if (!textEl || !boxEl || !tbodyEl) return;

  const raw = textEl.value || "";
  if (!raw.trim()) {
    boxEl.classList.add("hidden");
    tbodyEl.innerHTML = "";
    if (btnEl && btnEl.dataset.busy !== "1") btnEl.textContent = "📥 นำเข้าข้อมูลทั้งหมด";
    return;
  }

  const fallbackSport = getSport(document.getElementById("athSport")?.value || "");
  const existing = getActiveSchoolAthletesForPortal();
  const parsed = parseBulkAthletesSmart(raw, fallbackSport, existing, state.sports);

  if (!parsed.rows.length) {
    boxEl.classList.add("hidden");
    tbodyEl.innerHTML = "";
    if (btnEl && btnEl.dataset.busy !== "1") btnEl.textContent = "📥 นำเข้าข้อมูลทั้งหมด";
    return;
  }

  boxEl.classList.remove("hidden");
  const skipDup = document.getElementById("bulkAthSkipDup")?.checked ?? true;
  const effectiveItems = getBulkImportEffectiveItems(parsed);
  const uniqueSportsCount = new Set(effectiveItems.map((it) => it.sportId).filter(Boolean)).size;

  if (badgeEl) {
    badgeEl.textContent =
      parsed.detectedFormat === "multi"
        ? "📊 โหมดหลายชนิดกีฬา (6 คอลัมน์)"
        : `🎯 โหมดกีฬาเดี่ยว (5 คอลัมน์ — ${fallbackSport?.name || "ตามช่องด้านบน"})`;
  }

  if (summaryEl) {
    const pills = [
      `<span class="bulk-ath-pill bulk-ath-pill-ok">🟢 พร้อมนำเข้า ${effectiveItems.length} คน (${uniqueSportsCount} รุ่นกีฬา)</span>`,
    ];
    if (parsed.dupRows.length) {
      pills.push(
        `<span class="bulk-ath-pill bulk-ath-pill-dup">🟡 ซ้ำ ${parsed.dupRows.length} รายการ${skipDup ? " (จะข้าม)" : " (รวมนำเข้า)"}</span>`
      );
    }
    if (parsed.errRows.length) {
      pills.push(`<span class="bulk-ath-pill bulk-ath-pill-err">🔴 ข้อผิดพลาด ${parsed.errRows.length} แถว</span>`);
    }
    summaryEl.innerHTML = pills.join("");
  }

  // Sort errors & duplicates first or keep original order (original order with clear highlight is easiest for teachers to match Excel row numbers)
  const MAX_PREVIEW_ROWS = 200;
  const shownRows = parsed.rows.slice(0, MAX_PREVIEW_ROWS);
  let html = shownRows
    .map((r) => {
      const rowCls = r.status === "ERR" ? "bulk-ath-row-err" : r.status !== "OK" ? "bulk-ath-row-dup" : "";
      const sportCell = r.sportObj
        ? `<strong>${esc(r.sportObj.icon || "🏅")} ${esc(r.sportObj.name)}</strong><br><span class="muted" style="font-size:0.74rem;">${esc(r.sportObj.category || "")}</span>`
        : `<span class="bulk-ath-status-err">${esc(r.rawSport || "-")}</span>`;
      const genderLabel = r.gender
        ? `${r.gender === "ชาย" ? "👦" : "👧"} ${esc(r.gender)}${r.genderAutoInferred ? " <span class='muted' title='เดาอัตโนมัติจากคำนำหน้าชื่อ'>(อัตโนมัติ)</span>" : ""}`
        : r.sportObj && isMixedAthleteSport(r.sportObj)
          ? `<span class="muted">ผสม</span>`
          : `<span class="bulk-ath-status-err">${esc(r.rawGender || "ไม่ระบุ")}</span>`;
      const gradeLabel = r.grade ? esc(r.grade) : `<span class="bulk-ath-status-err">${esc(r.rawGrade || "ไม่ระบุ")}</span>`;
      const extraMeta = [r.jerseyNo ? `#${esc(r.jerseyNo)}` : "", r.position ? esc(r.position) : ""].filter(Boolean).join(" • ");
      const statusHtml =
        r.status === "OK"
          ? `<span class="bulk-ath-status-ok">✅ พร้อมนำเข้า</span>`
          : r.status === "ERR"
            ? `<span class="bulk-ath-status-err">❌ ${esc(r.statusText)}</span>`
            : `<span class="bulk-ath-status-dup">⚠️ ${esc(r.statusText)}${skipDup ? " (ข้าม)" : ""}</span>`;
      return `
        <tr class="${rowCls}">
          <td class="muted">${r.rowNum}</td>
          <td>${sportCell}</td>
          <td><strong>${esc(r.fullName || "-")}</strong>${extraMeta ? `<br><span class="muted" style="font-size:0.74rem;">${extraMeta}</span>` : ""}</td>
          <td>${genderLabel}<br><span class="muted" style="font-size:0.74rem;">${gradeLabel}</span></td>
          <td>${statusHtml}</td>
        </tr>`;
    })
    .join("");

  if (parsed.rows.length > MAX_PREVIEW_ROWS) {
    html += `<tr><td colspan="5" class="muted" style="text-align:center;padding:8px;">... และอีก ${parsed.rows.length - MAX_PREVIEW_ROWS} แถว (จะถูกตรวจสอบและนำเข้าทั้งหมด)</td></tr>`;
  }
  tbodyEl.innerHTML = html;

  if (btnEl && btnEl.dataset.busy !== "1") {
    btnEl.textContent =
      effectiveItems.length > 0
        ? `📥 นำเข้านักกีฬาที่พร้อม (${effectiveItems.length} คน • ${uniqueSportsCount} รุ่นกีฬา)`
        : "📥 นำเข้าข้อมูลทั้งหมด";
  }
}

document.getElementById("bulkAthleteText")?.addEventListener("input", debounce(renderBulkAthletePreview, 180));
document.getElementById("bulkAthSkipDup")?.addEventListener("change", renderBulkAthletePreview);
document.getElementById("bulkAthAllowPartial")?.addEventListener("change", renderBulkAthletePreview);

function buildSafeExcelTabName(sp, usedNames) {
  const rawName = String(sp?.name || "กีฬา").trim();
  const rawCat = String(sp?.category || "")
    .trim()
    .replace(/\s*\(\s*(ชาย|หญิง|ผสม|รวม|ชาย-หญิง)\s*\)\s*/g, " $1")
    .replace(/ช่วงชั้นที่\s*/g, "ช.")
    .replace(/อนุบาล/g, "อ.")
    .replace(/\s+/g, " ")
    .trim();
  const forbidden = /[\\/?*[\]:]/g;
  const cleanBase = `${rawName}${rawCat ? ` ${rawCat}` : ""}`.replace(forbidden, " ").replace(/\s+/g, " ").trim() || "กีฬา";

  let candidate = cleanBase.slice(0, 31).trim();
  if (!usedNames.has(candidate)) {
    usedNames.add(candidate);
    return candidate;
  }
  let suffixNum = 2;
  while (true) {
    const suf = ` (${suffixNum})`;
    candidate = `${cleanBase.slice(0, 31 - suf.length).trim()}${suf}`;
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
    suffixNum += 1;
  }
}

function getSortedSportsForExcelTemplate(sportsList = state.sports) {
  const genderWeight = (sp) => {
    if (isMixedAthleteSport(sp)) return 0;
    if (matchesSportGender(sp, "ชาย")) return 1;
    if (matchesSportGender(sp, "หญิง")) return 2;
    return 3;
  };
  return [...(sportsList || [])].sort((a, b) => {
    const tDiff = String(a.sportType || "TEAM").localeCompare(String(b.sportType || "TEAM"));
    if (tDiff !== 0) return tDiff;
    const nDiff = String(a.name || "").localeCompare(String(b.name || ""), "th", { numeric: true });
    if (nDiff !== 0) return nDiff;
    const lDiff = getSportLevelWeight(extractSportLevel(a.category)) - getSportLevelWeight(extractSportLevel(b.category));
    if (lDiff !== 0) return lDiff;
    return genderWeight(a) - genderWeight(b);
  });
}

function buildMultiTabAthleteWorkbook(xlsxLib, sportsList = state.sports) {
  const wb = xlsxLib.utils.book_new();
  const sortedSports = getSortedSportsForExcelTemplate(sportsList);
  const usedTabNames = new Set();

  sortedSports.forEach((sp) => {
    const tabName = buildSafeExcelTabName(sp, usedTabNames);
    const isMix = isMixedAthleteSport(sp);
    const isTrack = sp.sportType === "TRACK";
    const expGender = getExpectedAthleteGenderForSport(sp);
    const cols = isMix
      ? ["ชื่อ-นามสกุล", "เพศ (เว้นว่างได้)", "เบอร์เสื้อ", "ตำแหน่ง / หมายเหตุ"]
      : ["ชื่อ-นามสกุล", isTrack ? "เบอร์ / ลู่ (ไม่บังคับ)" : "เบอร์เสื้อ", "ตำแหน่ง / หมายเหตุ"];
    const exName = expGender === "หญิง" ? "ด.ญ.ตัวอย่าง รักเรียน" : "ด.ช.ตัวอย่าง ใจสู้";
    const exRow = isMix
      ? [exName, "ชาย", isTrack ? "" : "5", "แถวตัวอย่าง (ระบบข้ามอัตโนมัติ หรือพิมพ์ทับได้เลย)"]
      : [exName, isTrack ? "" : "10", "แถวตัวอย่าง (ระบบข้ามอัตโนมัติ หรือพิมพ์ทับได้เลย)"];

    const aoa = [
      [`${sp.name || "กีฬา"} — รุ่น ${sp.category || "-"} (ไม่ต้องกรอกชื่อกีฬา/ช่วงชั้นซ้ำ • ระบบอ่านครบทุกแท็บ)`],
      cols,
      exRow,
    ];
    for (let k = 0; k < 15; k++) aoa.push(cols.map(() => ""));

    const ws = xlsxLib.utils.aoa_to_sheet(aoa);
    ws["!cols"] = isMix
      ? [{ wch: 30 }, { wch: 18 }, { wch: 14 }, { wch: 38 }]
      : [{ wch: 30 }, { wch: 20 }, { wch: 38 }];
    ws["!merges"] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: cols.length - 1 } }];
    xlsxLib.utils.book_append_sheet(wb, ws, tabName);
  });

  return { wb, sheetCount: sortedSports.length };
}

function isBulkSampleTemplateRow(fullName, position) {
  const nm = String(fullName || "").trim();
  const pos = String(position || "").trim();
  if (/^(ด\.?\s*ช\.?|ด\.?\s*ญ\.?|เด็กชาย|เด็กหญิง)?\s*ตัวอย่าง\b/.test(nm)) return true;
  if (/แถวตัวอย่าง|ลบ\/พิมพ์ทับแถวนี้ได้|ระบบข้ามอัตโนมัติ/.test(pos)) return true;
  return false;
}

function resolveSportFromSheetContext(sheetName, bannerText, sportsList = state.sports) {
  const list = Array.isArray(sportsList) ? sportsList : [];
  if (!list.length) return null;

  // 1) Try matching banner text: "<sportName> — รุ่น <category> (...)"
  const banner = String(bannerText || "").trim();
  const m = banner.match(/^(.+?)\s*—\s*รุ่น\s*([^(]+?(?:\(\s*(?:ชาย|หญิง|ผสม|รวม|ชาย-หญิง)\s*\))?)(?:\s*\(|$)/);
  if (m) {
    const bName = m[1].trim();
    const bCat = m[2].trim();
    const exactBanner = list.find(
      (sp) =>
        cleanSportMatchText(sp.name) === cleanSportMatchText(bName) &&
        cleanSportMatchText(sp.category) === cleanSportMatchText(bCat)
    );
    if (exactBanner) return exactBanner;
    const byLabel = findSportCandidatesByName(`${bName} ${bCat}`, list);
    if (byLabel.exactSport) return byLabel.exactSport;
  }

  // 2) Try reverse-matching generated safe Excel tab names
  const used = new Set();
  for (const sp of getSortedSportsForExcelTemplate(list)) {
    const genTab = buildSafeExcelTabName(sp, used);
    if (genTab === String(sheetName || "").trim()) return sp;
  }

  // 3) Fallback: parse sheetName tokens (e.g. "ฟุตบอล 7 คน ช.2 ชาย")
  const normTab = normalizeThaiDigits(sheetName)
    .replace(/ช\.(\d)/g, "ช่วงชั้นที่ $1")
    .replace(/(?:^|\s)อ\.(?:\s|$)/g, " อนุบาล ")
    .replace(/\s+/g, " ")
    .trim();
  const tabCand = findSportCandidatesByName(normTab, list);
  if (tabCand.exactSport) return tabCand.exactSport;
  return null;
}

function extractAthleteTextFromWorkbook(wb, xlsxLib, sportsList = state.sports) {
  const sheetNames = Array.isArray(wb?.SheetNames) ? wb.SheetNames : [];
  if (!sheetNames.length) return "";

  const multiSportLines = [];
  const legacySingleLines = [];

  for (const sheetName of sheetNames) {
    if (/^(รายการกีฬาในระบบ|คำแนะนำ|คู่มือ)/i.test(String(sheetName || "").trim())) continue;
    const ws = wb.Sheets[sheetName];
    if (!ws) continue;

    const aoa = xlsxLib.utils.sheet_to_json(ws, { header: 1, defval: "" });
    const nonEmptyRows = aoa
      .map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? "").trim()) : []))
      .filter((r) => r.some((c) => c !== ""));
    if (!nonEmptyRows.length) continue;

    // Locate explicit column header row if present in top 3 rows
    let headerIdx = -1;
    for (let i = 0; i < Math.min(3, nonEmptyRows.length); i++) {
      const c0 = (nonEmptyRows[i][0] || "").toLowerCase();
      if (/^(ชนิดกีฬา|ประเภทกีฬา|รายการกีฬา|ชื่อ|ชื่อ-สกุล|ชื่อ-นามสกุล|full\s*name)/.test(c0)) {
        headerIdx = i;
        break;
      }
    }

    const bannerRowText = headerIdx > 0 ? nonEmptyRows[0][0] || "" : "";
    const headerCols = headerIdx >= 0 ? nonEmptyRows[headerIdx] : [];
    const h0 = (headerCols[0] || "").toLowerCase();

    // Case A: Explicit 6-column Multi-Sport sheet
    if (/^(ชนิดกีฬา|ประเภทกีฬา|รายการกีฬา)/.test(h0)) {
      for (let i = headerIdx + 1; i < nonEmptyRows.length; i++) {
        const r = nonEmptyRows[i];
        if (isBulkSampleTemplateRow(r[1], r[5])) continue;
        multiSportLines.push([r[0] || "", r[1] || "", r[2] || "", r[3] || "", r[4] || "", r[5] || ""].join("\t"));
      }
      continue;
    }

    // Case B: Dedicated per-sport/division sheet (Mode 2)
    const sheetSport = resolveSportFromSheetContext(sheetName, bannerRowText, sportsList);
    if (sheetSport) {
      const hasGenderCol = headerCols.some((c) => /เพศ/.test(c));
      const hasGradeCol = headerCols.some((c) => /ช่วงชั้น|รุ่น/.test(c));
      const startRow = headerIdx >= 0 ? headerIdx + 1 : 0;
      const spLabel = `${sheetSport.name}${sheetSport.category ? ` (${sheetSport.category})` : ""}`;
      const spLevel = extractSportLevel(sheetSport.category) || sheetSport.category || "";
      const expGender = getExpectedAthleteGenderForSport(sheetSport);

      for (let i = startRow; i < nonEmptyRows.length; i++) {
        const r = nonEmptyRows[i];
        let fullName = "";
        let rawGender = "";
        let rawGrade = spLevel;
        let jersey = "";
        let position = "";

        if (hasGenderCol && hasGradeCol) {
          // 5-col sheet inside sport tab
          fullName = r[0] || "";
          rawGender = r[1] || "";
          rawGrade = r[2] || spLevel;
          jersey = r[3] || "";
          position = r[4] || "";
        } else if (hasGenderCol || isMixedAthleteSport(sheetSport)) {
          // 4-col Mixed Mode 2 format: ชื่อ-นามสกุล | เพศ (เว้นว่างได้) | เบอร์เสื้อ | ตำแหน่ง
          fullName = r[0] || "";
          rawGender = r[1] || "";
          jersey = r[2] || "";
          position = r[3] || "";
        } else {
          // 3-col Gendered Mode 2 format: ชื่อ-นามสกุล | เบอร์เสื้อ | ตำแหน่ง
          fullName = r[0] || "";
          rawGender = expGender;
          jersey = r[1] || "";
          position = r[2] || "";
        }

        if (!fullName || isBulkSampleTemplateRow(fullName, position)) continue;
        multiSportLines.push([spLabel, fullName, rawGender, rawGrade, jersey, position].join("\t"));
      }
      continue;
    }

    // Case C: Legacy single-sport 5-column sheet or raw first sheet fallback
    if (sheetNames.length === 1 || /^(ชื่อ|ชื่อ-สกุล|ชื่อ-นามสกุล|full\s*name)/.test(h0)) {
      const startRow = headerIdx >= 0 ? headerIdx + 1 : 0;
      for (let i = startRow; i < nonEmptyRows.length; i++) {
        const r = nonEmptyRows[i];
        if (!r[0] || isBulkSampleTemplateRow(r[0], r[4])) continue;
        legacySingleLines.push([r[0] || "", r[1] || "", r[2] || "", r[3] || "", r[4] || ""].join("\t"));
      }
    }
  }

  if (multiSportLines.length) {
    return ["ชนิดกีฬา\tชื่อ-นามสกุล\tเพศ\tช่วงชั้น\tเบอร์เสื้อ\tตำแหน่ง", ...multiSportLines].join("\n");
  }
  if (legacySingleLines.length) {
    return ["ชื่อ-นามสกุล\tเพศ\tช่วงชั้น\tเบอร์เสื้อ\tตำแหน่ง", ...legacySingleLines].join("\n");
  }
  return "";
}

document.getElementById("downloadXlsxTplBtn")?.addEventListener("click", async () => {
  const btn = document.getElementById("downloadXlsxTplBtn");
  await withButtonLoading(btn, "⏳ กำลังสร้างไฟล์ Excel...", async () => {
    try {
      const xlsxLib = await ensureXlsxLoaded();
      const { wb, sheetCount } = buildMultiTabAthleteWorkbook(xlsxLib, state.sports);
      if (!sheetCount) {
        return showToast("ยังไม่มีรายการชนิดกีฬาในระบบ", "error");
      }
      xlsxLib.writeFile(wb, "athlete_template_by_sport.xlsx", { compression: true });
      showToast(`ดาวน์โหลดแบบฟอร์ม Excel แยก ${sheetCount} แท็บตามกีฬาและรุ่นเรียบร้อย!`, "success");
    } catch (err) {
      showToast("สร้างไฟล์ Excel ไม่สำเร็จ: " + (err?.message || err), "error");
    }
  });
});

document.getElementById("downloadCsvTplBtn")?.addEventListener("click", () => {
  const csv =
    "\uFEFFชนิดกีฬา,ชื่อ-นามสกุล,เพศ,ช่วงชั้น,เบอร์เสื้อ,ตำแหน่ง\n" +
    "ฟุตบอล 7 คน,ด.ช.สมชาย ใจสู้,ชาย,ช่วงชั้นที่ 2,10,กองหน้า\n" +
    "วอลเลย์บอล,ด.ญ.สมหญิง รักเรียน,หญิง,ช่วงชั้นที่ 2,7,ตัวตบ\n" +
    "วิ่ง 60 เมตร,ด.ช.กล้าหาญ วิ่งไว,ชาย,ช่วงชั้นที่ 1,,\n";
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "athlete_template_multi_sport.csv";
  a.click();
  URL.revokeObjectURL(url);
});

function readSpreadsheetFileToText(file, onDone) {
  const isExcel = /\.(xlsx|xls)$/i.test(file.name || "");
  const reader = new FileReader();
  if (isExcel) {
    reader.onload = async (ev) => {
      try {
        if (!window.XLSX) showToast("⏳ กำลังโหลดตัวอ่านไฟล์ Excel...", "info");
        const xlsxLib = await ensureXlsxLoaded();
        const wb = xlsxLib.read(new Uint8Array(ev.target.result), { type: "array" });
        const text = extractAthleteTextFromWorkbook(wb, xlsxLib, state.sports);
        onDone(text);
      } catch (err) {
        showToast("อ่านไฟล์ Excel ไม่สำเร็จ: " + err.message, "error");
      }
    };
    reader.readAsArrayBuffer(file);
  } else {
    reader.onload = (ev) => onDone(ev.target.result || "");
    reader.readAsText(file, "UTF-8");
  }
}

document.getElementById("csvAthleteFile")?.addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  readSpreadsheetFileToText(file, (text) => {
    document.getElementById("bulkAthleteText").value = text;
    renderBulkAthletePreview();
    if (!text.trim()) {
      showToast("ไม่พบรายชื่อนักกีฬาที่กรอกเพิ่มในไฟล์ (แถวตัวอย่างจะถูกข้ามอัตโนมัติ)", "info");
    } else {
      showToast("โหลดข้อมูลจากทุกแท็บในไฟล์แล้ว กรุณาตรวจสอบตารางพรีวิวด้านล่างก่อนกดนำเข้า", "info");
    }
  });
  e.target.value = "";
});

document.getElementById("bulkImportBtn")?.addEventListener("click", async () => {
  if (!state.user) return;
  if (state.simMode) {
    return showToast("🧪 อยู่ในโหมดจำลอง (Dry Run) — ไม่อนุญาตให้บันทึกข้อมูลนักกีฬาลงฐานข้อมูลจริง", "info");
  }
  if (state.userProfile?.role === "school" && state.registrationLocked) {
    return showToast("ปิดรับสมัครแล้ว ไม่สามารถนำเข้ารายชื่อได้", "error");
  }
  const targetSchoolId = getActiveSchoolIdForPortal();
  if (!targetSchoolId) return showToast("กรุณาเลือกโรงเรียนก่อน", "error");

  const rawText = document.getElementById("bulkAthleteText")?.value || "";
  if (!rawText.trim()) {
    return showToast("กรุณาวางรายชื่อนักกีฬาหรือเลือกไฟล์ Excel/CSV ก่อน", "error");
  }

  const fallbackSport = getSport(document.getElementById("athSport")?.value || "");
  const existingAthletes = getActiveSchoolAthletesForPortal();
  const parsed = parseBulkAthletesSmart(rawText, fallbackSport, existingAthletes, state.sports);
  renderBulkAthletePreview();

  const skipDup = document.getElementById("bulkAthSkipDup")?.checked ?? true;
  const allowPartial = document.getElementById("bulkAthAllowPartial")?.checked ?? false;

  if (parsed.errRows.length && !allowPartial) {
    const previewErrs = parsed.errRows
      .slice(0, 6)
      .map((r) => `• แถวที่ ${r.rowNum} (${r.fullName || r.rawSport || "ว่าง"}): ${r.statusText}`)
      .join("\n");
    const more = parsed.errRows.length > 6 ? `\n... และอีก ${parsed.errRows.length - 6} แถว (ดูทั้งหมดในตารางพรีวิว)` : "";
    alert(
      `❌ พบข้อผิดพลาด ${parsed.errRows.length} แถว — ยังไม่อนุญาตให้นำเข้า!\n\n${previewErrs}${more}\n\nกรุณาแก้ไขข้อมูล หรือติ๊กช่อง "อนุญาตนำเข้าเฉพาะแถวที่ผ่าน" หากต้องการข้ามแถวที่ผิด`
    );
    return showToast(`พบข้อมูลไม่ถูกต้อง ${parsed.errRows.length} แถว กรุณาตรวจสอบในตารางพรีวิว`, "error");
  }

  const toImport = getBulkImportEffectiveItems(parsed);
  if (!toImport.length) {
    if (parsed.dupRows.length && skipDup) {
      return showToast(`รายชื่อทั้งหมด ${parsed.dupRows.length} รายการซ้ำกับข้อมูลที่มีอยู่แล้ว (ไม่มีรายการใหม่ให้เพิ่ม)`, "info");
    }
    return showToast("ไม่มีแถวที่พร้อมนำเข้า กรุณาตรวจสอบข้อมูลในตารางพรีวิว", "error");
  }

  const btn = document.getElementById("bulkImportBtn");
  let importedOk = false;
  await withButtonLoading(btn, `⏳ กำลังนำเข้า ${toImport.length} คน...`, async () => {
    try {
      const existingPool = (state.allAthletes?.length ? state.allAthletes : state.ownAthletes) || [];
      const photoByNameKey = new Map();
      for (const ex of existingPool) {
        if (ex.schoolId === targetSchoolId && ex.photoData) {
          const k = normalizeAthleteNameKey(ex.fullName);
          if (k && !photoByNameKey.has(k)) photoByNameKey.set(k, ex.photoData);
        }
      }
      const CHUNK_SIZE = 400;
      for (let i = 0; i < toImport.length; i += CHUNK_SIZE) {
        const batch = writeBatch(db);
        const chunk = toImport.slice(i, i + CHUNK_SIZE);
        for (const it of chunk) {
          const ref = doc(collection(db, "athletes"));
          const existingPhoto = photoByNameKey.get(normalizeAthleteNameKey(it.fullName)) || "";
          batch.set(ref, {
            schoolId: targetSchoolId,
            sportId: it.sportId,
            fullName: it.fullName,
            gender: it.gender || "",
            grade: it.grade,
            jerseyNo: it.jerseyNo || "",
            position: it.position || "",
            ...(existingPhoto ? { photoData: existingPhoto } : {}),
            createdAt: serverTimestamp(),
          });
        }
        await batch.commit();
      }
      const uniqueSports = new Set(toImport.map((it) => it.sportId)).size;
      const skippedDupCount = skipDup ? parsed.dupRows.length : 0;
      const skippedErrCount = allowPartial ? parsed.errRows.length : 0;
      await logAuditEvent(
        "BULK_IMPORT_ATHLETES",
        "athletes",
        targetSchoolId,
        `นำเข้า ${toImport.length} คน (${uniqueSports} รุ่นกีฬา, โหมด ${parsed.detectedFormat}, ข้ามซ้ำ ${skippedDupCount}, ข้ามผิด ${skippedErrCount})`
      );
      importedOk = true;
      const notes = [];
      if (skippedDupCount) notes.push(`ข้ามซ้ำ ${skippedDupCount}`);
      if (skippedErrCount) notes.push(`ข้ามข้อผิดพลาด ${skippedErrCount}`);
      showToast(
        `นำเข้านักกีฬาสำเร็จ ${toImport.length} คน (${uniqueSports} รุ่นกีฬา)${notes.length ? ` • ${notes.join(", ")}` : ""}!`,
        "success"
      );
    } catch (err) {
      showToast("นำเข้าไม่สำเร็จ: " + (err?.message || err), "error");
    }
  });

  if (importedOk) {
    document.getElementById("bulkAthleteText").value = "";
    renderBulkAthletePreview();
  }
});

// ==================== 5. ADMIN ACTIONS ====================
function renderAdminTables() {
  if (state.userProfile?.role !== "admin") return;

  const summaryBar = document.getElementById("admOnlineSummaryBar");
  if (summaryBar) {
    const onlineSchools = state.schools.filter((s) => isUserOnlineNow(s.id)).length;
    const onlineRefs = state.referees.filter((r) => isUserOnlineNow(r.id)).length;
    summaryBar.innerHTML = `
      <span>🟢 <strong>สถานะออนไลน์ในระบบตอนนี้:</strong> โรงเรียน <strong>${onlineSchools}/${state.schools.length}</strong> แห่ง • กรรมการ <strong>${onlineRefs}/${state.referees.length}</strong> คน</span>
      <span class="muted" style="font-size:0.78rem;">ดูรายละเอียดรายบุคคลได้ในแท็บ โรงเรียน &amp; บัญชี และ กรรมการ</span>
    `;
  }

  document.getElementById("admSchoolsBody").innerHTML = state.schools
    .map((s) => {
      const u = (state.allUsers || []).find((x) => x.id === s.id);
      return `
    <tr>
      <td><strong>${esc(s.name)}</strong> (${esc(s.shortName)})<div style="margin-top:3px;">${formatPresenceBadge(s.id)}</div></td>
      <td>${esc(s.coordinator || "-")}</td>
      <td><span class="code-pill">${esc(u?.accessCode || "-")}</span></td>
      <td style="display:flex;gap:6px;flex-wrap:wrap;">
        <button class="btn btn-primary btn-sm" onclick="adminManageSchoolAthletes('${s.id}')" title="เข้าหน้าส่งรายชื่อและนำเข้า Excel แทนโรงเรียนนี้">📥 ส่งรายชื่อแทน</button>
        <button class="btn btn-outline btn-sm" onclick="editSchool('${s.id}')">✏️ แก้ไข</button>
        <button class="btn btn-danger btn-sm" onclick="deleteDocByCol('schools', '${s.id}')">ลบ</button>
      </td>
    </tr>`;
    })
    .join("");

  document.getElementById("admSportsBody").innerHTML = state.sports
    .map(
      (s) => `
    <tr>
      <td>${esc(s.icon)} <strong>${esc(s.name)}</strong></td>
      <td>${esc(s.category)}</td>
      <td>${esc(s.scoreUnit)}</td>
      <td style="display:flex;gap:6px;">
        <button class="btn btn-outline btn-sm" onclick="editSport('${s.id}')">✏️ แก้ไข</button>
        <button class="btn btn-danger btn-sm" onclick="deleteDocByCol('sports', '${s.id}')">ลบ</button>
      </td>
    </tr>`
    )
    .join("");

  const refSchoolSel = document.getElementById("admRefSchool");
  if (refSchoolSel) {
    const prevRefSc = refSchoolSel.value;
    refSchoolSel.innerHTML = `<option value="">-- ไม่ระบุ / กรรมการกลาง --</option>`
      + (state.schools || []).map((s) => `<option value="${s.id}">${esc(s.shortName)} (${esc(s.name)})</option>`).join("");
    if (prevRefSc && [...refSchoolSel.options].some((o) => o.value === prevRefSc)) {
      refSchoolSel.value = prevRefSc;
    }
  }

  document.getElementById("admRefsBody").innerHTML = state.referees
    .map((r) => {
      const u = (state.allUsers || []).find((x) => x.id === r.id);
      const sc = r.schoolId ? getSchool(r.schoolId) : null;
      const liveMatches = (state.matches || []).filter(
        (m) => m.status === "LIVE" && (m.activeRefereeId === r.id || (!m.activeRefereeId && m.refereeId === r.id))
      );
      const assignedUpcoming = (state.matches || []).filter(
        (m) => m.status === "UPCOMING" && m.refereeId === r.id
      ).length;
      const shortTeamTxt = (txt) => String(txt || "").replace(/^โรงเรียน(บ้าน)?/, "").trim() || txt;
      const liveBadgesHtml = liveMatches.map((m) => {
        const sp = getSport(m.sportId);
        const pairTxt = m.matchType === "TRACK"
          ? `${m.stage || "ลู่วิ่ง"}`
          : `${shortTeamTxt(teamLabel(m, "A"))} vs ${shortTeamTxt(teamLabel(m, "B"))}`;
        const overlap = isRefSchoolInvolvedInMatch(r, m);
        return `<div style="margin-top:6px;padding:6px 8px;border-radius:8px;border:1px solid #fecaca;background:#fef2f2;white-space:normal;word-break:break-word;line-height:1.35;">
          <div style="display:flex;gap:4px;flex-wrap:wrap;align-items:center;">
            <span style="font-size:0.74rem;font-weight:700;color:#b91c1c;">🔴 กำลังตัดสิน • ${esc(sp.name)}${sp.category ? ` (${esc(sp.category)})` : ""}</span>
            ${overlap ? `<span class="badge" style="font-size:0.7rem;padding:1px 6px;background:#fef3c7;color:#92400e;border:1px solid #fcd34d;white-space:normal;">⚠️ สังกัด ร.ร.ในคู่นี้</span>` : ""}
          </div>
          <div style="font-size:0.8rem;font-weight:700;color:#0f172a;margin-top:2px;">${esc(pairTxt)}</div>
          ${m.venue ? `<div class="muted" style="font-size:0.72rem;margin-top:1px;">📍 ${esc(m.venue)}</div>` : ""}
        </div>`;
      }).join("");
      const idleStatusHtml = !liveMatches.length
        ? `<div class="muted" style="font-size:0.74rem;margin-top:3px;">${assignedUpcoming ? `📋 รอตัดสิน ${assignedUpcoming} คู่` : "🟢 ว่าง (ไม่ได้ถือคู่ LIVE)"}</div>`
        : "";
      return `
    <tr>
      <td style="white-space:normal;word-break:break-word;">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <strong>${esc(r.name)}</strong>
          ${r.specialty ? `<span class="badge" style="font-size:0.7rem;padding:1px 6px;">${esc(r.specialty)}</span>` : ""}
        </div>
        ${sc ? `<div class="muted" style="font-size:0.76rem;margin-top:2px;">🏫 ${esc(sc.shortName || sc.name)}</div>` : ""}
        <div style="margin-top:3px;">${formatPresenceBadge(r.id)}</div>
        ${liveBadgesHtml}${idleStatusHtml}
      </td>
      <td>
        <div style="margin-bottom:6px;"><span class="code-pill">${esc(u?.accessCode || "-")}</span></div>
        <div style="display:flex;gap:5px;flex-wrap:wrap;">
          <button class="btn btn-outline btn-sm" onclick="copyRefereeLineInvite('${r.id}')" title="คัดลอกลิงก์หน้ากรรมการและรหัสผ่านสำหรับส่ง LINE">📋 LINE</button>
          <button class="btn btn-outline btn-sm" onclick="editReferee('${r.id}')">✏️ แก้ไข</button>
          <button class="btn btn-danger btn-sm" onclick="deleteDocByCol('referees', '${r.id}')">ลบ</button>
        </div>
      </td>
    </tr>`;
    })
    .join("");

  populateAdmMatchFilterOptions();
  const fDate = document.getElementById("admMatchFilterDate")?.value || "";
  const fSport = document.getElementById("admMatchFilterSport")?.value || "";
  const fLevel = document.getElementById("admMatchFilterLevel")?.value || "";
  const fGender = document.getElementById("admMatchFilterGender")?.value || "";
  const fSearch = (document.getElementById("admMatchFilterSearch")?.value || "").trim().toLowerCase();

  const filteredMatches = state.matches.filter((m) => {
    const sp = getSport(m.sportId);
    if (fDate && m.matchDate !== fDate) return false;
    if (fSport && sp.name !== fSport) return false;
    if (fLevel && extractSportLevel(sp.category) !== fLevel) return false;
    if (fGender) {
      const cat = sp.category || "";
      if (fGender === "ผสม") {
        if (cat.includes("ชาย") && !cat.includes("หญิง") && !cat.includes("ผสม") && !cat.includes("รวม")) return false;
        if (cat.includes("หญิง") && !cat.includes("ชาย") && !cat.includes("ผสม") && !cat.includes("รวม")) return false;
      } else if (!cat.includes(fGender)) {
        return false;
      }
    }
    if (fSearch) {
      const hay = `${teamLabel(m, "A")} ${teamLabel(m, "B")} ${m.stage || ""} ${sp.name || ""} ${sp.category || ""} ${m.venue || ""}`.toLowerCase();
      if (!hay.includes(fSearch)) return false;
    }
    return true;
  });

  const countLabel = document.getElementById("admMatchCountLabel");
  if (countLabel) countLabel.textContent = `(แสดง ${filteredMatches.length} / ${state.matches.length} คู่)`;

  document.getElementById("admMatchesBody").innerHTML = filteredMatches.length
    ? filteredMatches
    .map((m) => {
      const sp = getSport(m.sportId);
      const rf = m.refereeId ? getReferee(m.refereeId) : null;
      const activeRf = m.activeRefereeId ? getReferee(m.activeRefereeId) : null;
      const overlapRf = isRefSchoolInvolvedInMatch(activeRf, m) ? activeRf : (isRefSchoolInvolvedInMatch(rf, m) ? rf : null);
      const overlapSc = overlapRf?.schoolId ? getSchool(overlapRf.schoolId) : null;
      const isTrack = m.matchType === "TRACK";
      const trackFilled = isTrack ? (m.lanes || []).filter((l) => l.schoolId || l.athleteName).length : 0;
      return `
      <tr>
        <td>${esc(m.matchDate)}<br><span class="muted">${esc(m.matchTime)}${m.approxTime ? ` • ${esc(m.approxTime)}` : ""}</span></td>
        <td>${esc(sp.icon)} ${esc(sp.name)}<br><span class="muted" style="font-size:0.75rem;">${esc(sp.category || "")}</span><br><span class="badge badge-info">${esc(m.stage)}</span></td>
        <td>${isTrack ? `🏃‍♂️ <strong>วิ่ง ${trackFilled} ลู่</strong>` : `<strong>${esc(teamLabel(m, "A"))}</strong> (${m.scoreA ?? 0}-${m.scoreB ?? 0}) <strong>${esc(teamLabel(m, "B"))}</strong>${m.walkover ? ` <span class="badge" style="background:#fef3c7;color:#92400e;">W.O.</span>` : ""}`}<br>${statusBadge(m.status)}</td>
        <td>
          ${esc(rf ? rf.name : "-")}
          ${
            overlapRf
              ? `<div style="margin-top:4px;"><span class="badge" style="background:#fef3c7;color:#92400e;border:1px solid #fcd34d;white-space:normal;" title="กรรมการ ${esc(overlapRf.name)} สังกัด ${esc(overlapSc ? overlapSc.name : overlapRf.schoolId)} ซึ่งลงแข่งในคู่นี้">⚠️ สังกัด ร.ร.ในคู่นี้ (${esc(overlapSc ? overlapSc.shortName : "")})</span></div>`
              : ""
          }
          ${
            m.status === "LIVE" && m.activeRefereeId
              ? `<div style="margin-top:4px;"><span class="badge" style="background:#fee2e2;color:#991b1b;">🔒 ${esc(m.activeRefereeName || "ล็อค")}</span></div>`
              : ""
          }
          ${
            m.lastUpdatedByName && m.lastUpdatedByName !== m.activeRefereeName
              ? `<div class="muted" style="font-size:0.74rem;margin-top:2px;">🤝 ช่วยกดล่าสุด: ${esc(m.lastUpdatedByName)}</div>`
              : ""
          }
        </td>
        <td style="display:flex;gap:6px;flex-wrap:wrap;">
          ${
            m.status === "LIVE" && m.activeRefereeId
              ? `<button class="btn btn-warning btn-sm" onclick="adminUnlockMatch('${m.id}')" title="ปลดล็อคสิทธิ์ผู้ตัดสิน">🔓 ปลดล็อค</button>`
              : ""
          }
          ${
            m.status === "UPCOMING"
              ? `<button class="btn btn-outline btn-sm" onclick="swapMatchWithNext('${m.id}')" title="สลับให้คู่ถัดไปแข่งก่อน">⏭️</button>
                 <button class="btn btn-outline btn-sm" onclick="postponeMatchToNextDay('${m.id}')" title="เลื่อนไปวันพรุ่งนี้ (คิวแรก)">🗓️</button>`
              : ""
          }
          <button class="btn btn-outline btn-sm" onclick="editMatch('${m.id}')">✏️ แก้ไข</button>
          <button class="btn btn-danger btn-sm" onclick="deleteDocByCol('matches', '${m.id}')">ลบ</button>
        </td>
      </tr>`;
    })
    .join("")
    : `<tr><td colspan="5" class="muted" style="text-align:center;">ไม่พบรายการแข่งขันที่ตรงกับตัวกรอง</td></tr>`;

  const scFilter = document.getElementById("admAthSchoolFilter");
  if (scFilter) {
    const prev = scFilter.value || "ALL";
    scFilter.innerHTML = `<option value="ALL">ทุกโรงเรียน</option>` +
      state.schools.map((s) => `<option value="${s.id}">${esc(s.shortName)}</option>`).join("");
    if ([...scFilter.options].some((o) => o.value === prev)) scFilter.value = prev;
  }
  const spFilter = document.getElementById("admAthSportFilter");
  if (spFilter) {
    const prev = spFilter.value || "ALL";
    spFilter.innerHTML = `<option value="ALL">ทุกชนิดกีฬา</option>` +
      state.sports.map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`).join("");
    if ([...spFilter.options].some((o) => o.value === prev)) spFilter.value = prev;
  }
  renderAdminAthletesTable();
  if (typeof renderAdminConflictsPanel === "function") renderAdminConflictsPanel();
}

function getFilteredAdminAthletes() {
  const q = (document.getElementById("admAthSearch")?.value || "").trim().toLowerCase();
  const scId = document.getElementById("admAthSchoolFilter")?.value || "ALL";
  const spId = document.getElementById("admAthSportFilter")?.value || "ALL";
  return (state.allAthletes || []).filter((a) => {
    if (scId !== "ALL" && a.schoolId !== scId) return false;
    if (spId !== "ALL" && a.sportId !== spId) return false;
    const sc = getSchool(a.schoolId);
    const scName = (sc ? sc.shortName : "").toLowerCase();
    if (q && !(a.fullName || "").toLowerCase().includes(q) && !scName.includes(q)) return false;
    return true;
  });
}

function renderAdminAthletesTable() {
  const list = getFilteredAdminAthletes();
  const sportsBySchoolAth = {};
  (state.allAthletes || []).forEach((a) => {
    const k = `${a.schoolId || ""}|${normalizeAthName(a.fullName)}`;
    if (!a.sportId || !k.includes("|")) return;
    if (!sportsBySchoolAth[k]) sportsBySchoolAth[k] = new Set();
    sportsBySchoolAth[k].add(a.sportId);
  });
  document.getElementById("admAthleteTotal").textContent = list.length;
  document.getElementById("admAthletesBody").innerHTML = list.length
    ? list
        .map((a) => {
          const sc = getSchool(a.schoolId);
          const sp = getSport(a.sportId);
          const regSports = sportsBySchoolAth[`${a.schoolId || ""}|${normalizeAthName(a.fullName)}`] || new Set();
          const regSportLabels = [...regSports].map((sid) => {
            const s = getSport(sid);
            return `${s.icon || "🏅"} ${s.name}${s.category ? ` (${s.category})` : ""}`;
          });
          return `
      <tr>
        <td><strong>${esc(sc ? sc.shortName : a.schoolId)}</strong></td>
        <td>${esc(sp.name)} (${esc(sp.category)})</td>
        <td>
          <div class="ath-name-cell">
            ${a.photoData ? `<img src="${a.photoData}" alt="${esc(a.fullName)}" class="ath-table-thumb" onclick="openAthPhotoLightbox('${a.id}')" title="คลิกเพื่อดูรูปใหญ่ / เปลี่ยนหรือลบรูป" />` : ""}
            <div>
              ${esc(a.fullName)}${a.gender ? ` <span class="badge" style="font-size:0.72rem;padding:1px 6px;">${a.gender === "ชาย" ? "👦" : a.gender === "หญิง" ? "👧" : ""} ${esc(a.gender)}</span>` : ""}${
                regSports.size > 1
                  ? ` <span class="badge badge-info">ลง ${regSports.size} กีฬา</span><div class="muted" style="font-size:0.75rem;margin-top:2px;">🏅 ${esc(regSportLabels.join(", "))}</div>`
                  : ""
              }
            </div>
          </div>
        </td>
        <td>${esc(a.grade)}</td>
        <td>${esc(a.jerseyNo || "-")}</td>
        <td>${esc(a.position || "-")}${a.substitutedFrom ? `<div style="font-size:0.74rem;color:#b45309;margin-top:2px;">🔄 แทน ${esc(a.substitutedFrom)} (${esc(a.subReason || "เปลี่ยนตัวหน้างาน")})</div>` : ""}</td>
        <td style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn btn-outline btn-sm" onclick="openAddMoreSportsModal('${a.id}')" title="เพิ่มนักกีฬาคนนี้ลงชนิดกีฬาอื่น">➕ เพิ่มกีฬา</button>
          <button class="btn btn-outline btn-sm" onclick="triggerQuickAthletePhoto('${a.id}')" title="ถ่ายรูปจากกล้องมือถือหรือเลือกรูปและบันทึกทันที">${a.photoData ? "📸 เปลี่ยนรูป" : "📸 ถ่ายรูป"}</button>
          <button class="btn btn-warning btn-sm" onclick="openSubAthleteModal('${a.id}')" title="เปลี่ยนตัวนักกีฬาหน้างาน">🔄 เปลี่ยนตัว</button>
          <button class="btn btn-outline btn-sm" onclick="openEditAthleteModal('${a.id}')">✏️ แก้ไข</button>
          <button class="btn btn-danger btn-sm" onclick="deleteDocByCol('athletes', '${a.id}')">ลบ</button>
        </td>
      </tr>`;
        })
        .join("")
    : `<tr><td colspan="7" class="empty-state">ไม่พบรายชื่อนักกีฬาตามเงื่อนไขที่เลือก</td></tr>`;
}

["admAthSearch", "admAthSchoolFilter", "admAthSportFilter"].forEach((id) => {
  document.getElementById(id)?.addEventListener("input", renderAdminAthletesTable);
  document.getElementById(id)?.addEventListener("change", renderAdminAthletesTable);
});

window.openEditAthleteModal = (id) => {
  const isAdmin = state.userProfile?.role === "admin";
  if (!isAdmin && state.registrationLocked) {
    return showToast("ปิดรับสมัครแล้ว ไม่สามารถแก้ไขรายชื่อได้ (กรุณาติดต่อแอดมิน)", "error");
  }
  const a = (isAdmin ? state.allAthletes : state.ownAthletes || []).find((x) => x.id === id)
    || (state.ownAthletes || []).find((x) => x.id === id)
    || (state.allAthletes || []).find((x) => x.id === id);
  if (!a) return;

  document.getElementById("editAthId").value = a.id;
  const schoolGroup = document.getElementById("editAthSchoolGroup");
  const schoolSel = document.getElementById("editAthSchool");
  if (isAdmin) {
    schoolGroup.classList.remove("hidden");
    schoolSel.innerHTML = state.schools.map((s) => `<option value="${s.id}">${esc(s.shortName)} (${esc(s.name)})</option>`).join("");
    schoolSel.value = a.schoolId || "";
  } else {
    schoolGroup.classList.add("hidden");
  }

  const sportSel = document.getElementById("editAthSport");
  sportSel.innerHTML = state.sports.map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`).join("");
  sportSel.value = a.sportId || "";

  document.getElementById("editAthName").value = a.fullName || "";
  const editGenderSel = document.getElementById("editAthGender");
  if (editGenderSel) editGenderSel.value = a.gender || "";
  syncAthGenderRequirement(a.sportId || "", "editAthGender", "editAthGenderReqTag", null, true);
  const gradeSel = document.getElementById("editAthGrade");
  const gVal = a.grade || "";
  if (gVal && ![...gradeSel.options].some((o) => o.value === gVal)) {
    const opt = document.createElement("option");
    opt.value = gVal;
    opt.textContent = gVal;
    gradeSel.appendChild(opt);
  }
  gradeSel.value = gVal;
  document.getElementById("editAthJersey").value = a.jerseyNo || "";
  document.getElementById("editAthPosition").value = a.position || "";
  setAthPhotoInputValue("editAthPhotoFile", "editAthPhotoPreviewBox", "editAthPhotoClearBtn", a.photoData || "");

  document.getElementById("editAthleteModal").classList.remove("hidden");
};

document.getElementById("editAthCancelBtn")?.addEventListener("click", () => {
  document.getElementById("editAthleteModal").classList.add("hidden");
});

window.openSubAthleteModal = (id) => {
  const a = (state.allAthletes || []).find((x) => x.id === id) || (state.ownAthletes || []).find((x) => x.id === id);
  if (!a) return;
  const sc = getSchool(a.schoolId);
  const sp = getSport(a.sportId);
  document.getElementById("subAthId").value = a.id;
  document.getElementById("subAthOldName").value = a.fullName || "";
  document.getElementById("subAthSportLabel").value = `${sp.name} (${sp.category}) • ${sc ? sc.shortName : ""}`;
  document.getElementById("subAthNewName").value = "";
  document.getElementById("subAthGrade").value = a.grade || "";
  document.getElementById("subAthJersey").value = a.jerseyNo || "";
  document.getElementById("subAthReason").value = "";
  document.getElementById("subAthleteModal")?.classList.remove("hidden");
};

document.getElementById("subAthCancelBtn")?.addEventListener("click", () => {
  document.getElementById("subAthleteModal")?.classList.add("hidden");
});

document.getElementById("subAthleteForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = document.getElementById("subAthId").value;
  const oldName = document.getElementById("subAthOldName").value;
  const newName = document.getElementById("subAthNewName").value.trim();
  const grade = document.getElementById("subAthGrade").value.trim();
  const jerseyNo = document.getElementById("subAthJersey").value.trim();
  const reason = document.getElementById("subAthReason").value.trim();
  if (!newName || !grade || !reason) {
    return showToast("กรุณากรอกชื่อนักกีฬาคนใหม่ ช่วงชั้น และเหตุผลให้ครบถ้วน", "error");
  }
  try {
    await updateDoc(doc(db, "athletes", id), {
      fullName: newName,
      grade,
      jerseyNo,
      substitutedFrom: oldName,
      subReason: reason,
      subAt: new Date().toISOString(),
    });
    document.getElementById("subAthleteModal")?.classList.add("hidden");
    showToast(`เปลี่ยนตัวเป็น "${newName}" เรียบร้อย (เกียรติบัตรจะออกให้ผู้ลงแข่งจริง)`, "success");
  } catch (err) {
    showToast("เปลี่ยนตัวไม่สำเร็จ: " + err.message, "error");
  }
});

document.getElementById("editAthSport")?.addEventListener("change", (e) => {
  syncAthGenderRequirement(e.target.value, "editAthGender", "editAthGenderReqTag", null, false);
});

document.getElementById("editAthleteForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = document.getElementById("editAthId").value;
  const isAdmin = state.userProfile?.role === "admin";
  const sportId = document.getElementById("editAthSport").value;
  const gender = normalizeAthleteGenderInput(document.getElementById("editAthGender")?.value || "");
  const sportObj = getSport(sportId);
  const isMixed = isMixedAthleteSport(sportObj);
  const expectedGender = getExpectedAthleteGenderForSport(sportObj);
  if (!isMixed) {
    if (gender !== "ชาย" && gender !== "หญิง") {
      return showToast("กรุณาระบุเพศนักกีฬา (ชาย / หญิง)", "error");
    }
    if (expectedGender && gender !== expectedGender) {
      return showToast(`เพศนักกีฬา (${gender}) ไม่ตรงกับชนิดกีฬาที่เลือก (${sportObj.category})`, "error");
    }
  }
  const editPhotoInput = document.getElementById("editAthPhotoFile");
  const payload = {
    sportId,
    fullName: document.getElementById("editAthName").value.trim(),
    gender: gender || "",
    grade: document.getElementById("editAthGrade").value.trim(),
    jerseyNo: document.getElementById("editAthJersey").value.trim(),
    position: document.getElementById("editAthPosition").value.trim(),
    photoData: editPhotoInput ? (editPhotoInput.dataset.photoData || "") : "",
  };
  if (isAdmin) {
    const newSchoolId = document.getElementById("editAthSchool").value;
    if (newSchoolId) payload.schoolId = newSchoolId;
  }
  if (!payload.fullName || !payload.grade) {
    return showToast("กรุณากรอกชื่อและระดับชั้นให้ครบถ้วน", "error");
  }
  const pool = (state.allAthletes?.length ? state.allAthletes : state.ownAthletes) || [];
  const prevAth = pool.find((x) => x.id === id);
  const prevPhoto = prevAth?.photoData || "";
  const targetSchoolId = payload.schoolId || prevAth?.schoolId || getActiveSchoolIdForPortal() || "";
  try {
    await updateDoc(doc(db, "athletes", id), payload);
    let syncedCount = 1;
    if (payload.photoData !== prevPhoto && targetSchoolId && (payload.fullName || prevAth?.fullName)) {
      const nameKeys = new Set(
        [payload.fullName, prevAth?.fullName]
          .filter(Boolean)
          .map((n) => normalizeAthleteNameKey(n))
      );
      const siblingIds = pool
        .filter((x) => x.id !== id && x.schoolId === targetSchoolId && nameKeys.has(normalizeAthleteNameKey(x.fullName)))
        .map((x) => x.id);
      if (siblingIds.length) {
        await Promise.all(siblingIds.map((docId) => updateDoc(doc(db, "athletes", docId), { photoData: payload.photoData })));
        syncedCount += siblingIds.length;
      }
    }
    document.getElementById("editAthleteModal").classList.add("hidden");
    showToast(
      syncedCount > 1
        ? `แก้ไขข้อมูลนักกีฬาเรียบร้อย (ซิงก์รูปครบ ${syncedCount} รายการกีฬา)`
        : "แก้ไขข้อมูลนักกีฬาเรียบร้อย",
      "success"
    );
  } catch (err) {
    showToast("แก้ไขไม่สำเร็จ: " + err.message, "error");
  }
});

document.getElementById("admExportAthletesBtn")?.addEventListener("click", () => {
  const list = getFilteredAdminAthletes();
  if (!list.length) return showToast("ไม่มีรายชื่อนักกีฬาให้ส่งออก", "error");
  const lines = ["\uFEFFโรงเรียน,กีฬา/ช่วงชั้น,ชื่อ-นามสกุล,เพศ,ช่วงชั้น,เบอร์เสื้อ,ตำแหน่ง"];
  list.forEach((a) => {
    const sc = getSchool(a.schoolId);
    const sp = getSport(a.sportId);
    const row = [sc ? sc.shortName : a.schoolId, `${sp.name} (${sp.category})`, a.fullName, a.gender || "", a.grade, a.jerseyNo || "", a.position || ""]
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

window.editSchool = (id) => {
  const sc = state.schools.find((s) => s.id === id);
  if (!sc) return;
  const u = (state.allUsers || []).find((x) => x.id === id);
  state.editingSchoolId = id;
  document.getElementById("admSchoolName").value = sc.name || "";
  document.getElementById("admSchoolShort").value = sc.shortName || "";
  document.getElementById("admSchoolCoord").value = sc.coordinator || "";
  if (document.getElementById("admSchoolPhone")) document.getElementById("admSchoolPhone").value = sc.phone || "";
  document.getElementById("admSchoolPass").value = u?.accessCode || "";
  document.getElementById("admSchoolFormTitle").textContent = `✏️ แก้ไขข้อมูลโรงเรียน (${sc.shortName || sc.name})`;
  document.getElementById("admSchoolSubmitBtn").textContent = "💾 บันทึกการแก้ไข";
  document.getElementById("admSchoolCancelEditBtn")?.classList.remove("hidden");
  document.getElementById("admSchoolCreateResult")?.classList.add("hidden");
  const card = document.getElementById("admSchoolFormCard");
  if (card) {
    card.style.border = "2px solid #f59e0b";
    card.style.background = "#fffbeb";
    card.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  showToast(`กำลังแก้ไขโรงเรียน: ${sc.shortName || sc.name}`, "info");
};

function resetAdminSchoolForm() {
  state.editingSchoolId = null;
  document.getElementById("adminAddSchoolForm")?.reset();
  document.getElementById("admSchoolFormTitle").textContent = "➕ เพิ่มโรงเรียนและสร้างบัญชีล็อกอิน";
  document.getElementById("admSchoolSubmitBtn").textContent = "สร้างโรงเรียน & สร้างรหัสผ่าน";
  document.getElementById("admSchoolCancelEditBtn")?.classList.add("hidden");
  const card = document.getElementById("admSchoolFormCard");
  if (card) {
    card.style.border = "";
    card.style.background = "";
  }
}

document.getElementById("admSchoolCancelEditBtn")?.addEventListener("click", resetAdminSchoolForm);

window.copyRefereeLineInvite = async (refId, fallbackPass = "", fallbackName = "", fallbackSchoolId = "") => {
  const ref = state.referees.find((r) => r.id === refId);
  const u = (state.allUsers || []).find((x) => x.id === refId);
  const name = ref?.name || fallbackName || "กรรมการ";
  const pass = u?.accessCode || fallbackPass || "(สอบถามแอดมิน)";
  const scId = ref?.schoolId || fallbackSchoolId || "";
  const sc = scId ? getSchool(scId) : null;
  const loginUrl = `${window.location.origin}${window.location.pathname}?tab=referee`;
  const lines = [
    `🧑‍⚖️ ข้อมูลเข้าสู่ระบบกรรมการผู้ตัดสิน`,
    `• ชื่อกรรมการ: ${name}${sc ? ` (สังกัด ${sc.name})` : ""}`,
    `• รหัสผ่าน: ${pass}`,
    `• ลิงก์เข้าตัดสิน: ${loginUrl}`,
    `วิธีใช้: เปิดลิงก์ ➜ เลือกชื่อตัวเอง ➜ ใส่รหัสผ่าน ➜ แตะคู่ที่รับผิดชอบเพื่อกดคะแนนสดได้เลยครับ`,
  ];
  const text = lines.join("\n");
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    showToast(`คัดลอกลิงก์และรหัสของ "${name}" สำหรับส่ง LINE แล้ว`, "success");
  } catch (_) {
    showToast("ไม่สามารถคัดลอกอัตโนมัติได้ กรุณาคัดลอกรหัสผ่านจากตาราง", "error");
  }
};

window.editReferee = (id) => {
  const ref = state.referees.find((r) => r.id === id);
  if (!ref) return;
  const u = (state.allUsers || []).find((x) => x.id === id);
  state.editingRefId = id;
  document.getElementById("admRefName").value = ref.name || "";
  document.getElementById("admRefSpec").value = ref.specialty || "";
  document.getElementById("admRefPass").value = u?.accessCode || "";
  const scSel = document.getElementById("admRefSchool");
  if (scSel) scSel.value = ref.schoolId || "";
  document.getElementById("admRefFormTitle").textContent = `✏️ แก้ไขข้อมูลกรรมการ (${ref.name})`;
  document.getElementById("admRefSubmitBtn").textContent = "💾 บันทึกการแก้ไข";
  document.getElementById("admRefCancelEditBtn").classList.remove("hidden");
  const card = document.getElementById("admRefFormCard");
  if (card) {
    card.style.border = "2px solid #f59e0b";
    card.style.background = "#fffbeb";
    card.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  showToast(`กำลังแก้ไขกรรมการ: ${ref.name}`, "info");
};

function resetAdminRefForm() {
  state.editingRefId = null;
  document.getElementById("admRefFormTitle").textContent = "➕ เพิ่มกรรมการผู้ตัดสิน";
  document.getElementById("admRefSubmitBtn").textContent = "เพิ่มกรรมการ & สร้างรหัสผ่าน";
  document.getElementById("admRefCancelEditBtn").classList.add("hidden");
  const card = document.getElementById("admRefFormCard");
  if (card) {
    card.style.border = "";
    card.style.background = "";
  }
  document.getElementById("adminAddRefForm").reset();
}

document.getElementById("admRefCancelEditBtn")?.addEventListener("click", resetAdminRefForm);

window.adminUnlockMatch = async (matchId) => {
  if (!confirm("ยืนยันปลดล็อคสิทธิ์ผู้ตัดสินสำหรับคู่นี้? (คะแนนและสถานะ LIVE จะยังคงอยู่)")) return;
  try {
    await updateDoc(doc(db, "matches", matchId), { activeRefereeId: null, activeRefereeName: null });
    showToast("ปลดล็อคสิทธิ์ผู้ตัดสินเรียบร้อย", "success");
  } catch (err) {
    showToast("ปลดล็อคไม่สำเร็จ: " + err.message, "error");
  }
};

document.getElementById("exportRefCodesBtn")?.addEventListener("click", () => {
  if (!state.referees.length) return showToast("ยังไม่มีรายชื่อกรรมการ", "error");
  const escCsv = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const header = ["ชื่อกรรมการ", "ความเชี่ยวชาญ", "รหัสผ่าน"].map(escCsv).join(",");
  const rows = state.referees.map((r) => {
    const u = (state.allUsers || []).find((x) => x.id === r.id);
    return [r.name, r.specialty || "-", u?.accessCode || "-"].map(escCsv).join(",");
  });
  const csv = "\uFEFF" + [header, ...rows].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "referees_passwords.csv";
  a.click();
  showToast("ส่งออกรายชื่อกรรมการพร้อมรหัสผ่านเรียบร้อย", "success");
});

document.getElementById("exportMatchesCsvBtn")?.addEventListener("click", () => {
  if (!state.matches.length) return showToast("ยังไม่มีคู่แข่งขันให้ส่งออก", "error");
  const header = ["กีฬา", "ประเภท", "สาย/รอบ", "วันที่", "ลำดับคู่", "เวลาโดยประมาณ", "สนาม", "ทีม A", "คะแนน A", "คะแนน B", "ทีม B", "สถานะ", "ผู้ชนะ", "ผู้ตัดสิน", "หมายเหตุ"];
  const escCsv = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = state.matches.map((m) => {
    const sp = getSport(m.sportId);
    const rf = m.refereeId ? getReferee(m.refereeId) : null;
    const winName = m.winnerSchoolId
      ? m.winnerSchoolId === m.schoolAId
        ? teamLabel(m, "A")
        : teamLabel(m, "B")
      : m.status === "FINISHED" && (m.scoreA ?? 0) === (m.scoreB ?? 0)
      ? "เสมอ"
      : "-";
    return [
      sp.name,
      sp.category,
      m.stage,
      m.matchDate,
      m.matchTime,
      m.approxTime || "-",
      m.venue || "-",
      teamLabel(m, "A"),
      m.scoreA ?? 0,
      m.scoreB ?? 0,
      teamLabel(m, "B"),
      m.status,
      winName,
      m.activeRefereeName || rf?.name || "-",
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

let _appConfirmResolver = null;

function showConfirmDialog({
  icon = "🗑️",
  title = "ยืนยันการลบข้อมูล",
  message = "",
  warningText = "",
  confirmText = "🗑️ ยืนยันลบ",
  cancelText = "ยกเลิก",
  previewHtml = "",
} = {}) {
  const modal = document.getElementById("appConfirmModal");
  if (!modal) return Promise.resolve(window.confirm(message || title));

  if (_appConfirmResolver) {
    _appConfirmResolver(false);
    _appConfirmResolver = null;
  }

  const iconEl = document.getElementById("appConfirmIcon");
  const titleEl = document.getElementById("appConfirmTitle");
  const prevEl = document.getElementById("appConfirmPreview");
  const msgEl = document.getElementById("appConfirmMessage");
  const warnEl = document.getElementById("appConfirmWarning");
  const cancelBtn = document.getElementById("appConfirmCancelBtn");
  const okBtn = document.getElementById("appConfirmOkBtn");

  if (iconEl) iconEl.textContent = icon;
  if (titleEl) titleEl.textContent = title;
  if (prevEl) {
    prevEl.innerHTML = previewHtml || "";
    prevEl.classList.toggle("hidden", !previewHtml);
  }
  if (msgEl) {
    msgEl.textContent = message || "";
    msgEl.classList.toggle("hidden", !message);
  }
  if (warnEl) {
    warnEl.textContent = warningText || "";
    warnEl.classList.toggle("hidden", !warningText);
  }
  if (cancelBtn) cancelBtn.textContent = cancelText;
  if (okBtn) okBtn.textContent = confirmText;

  modal.classList.remove("hidden");
  okBtn?.focus();

  return new Promise((resolve) => {
    const finish = (result) => {
      modal.classList.add("hidden");
      document.removeEventListener("keydown", onKey);
      modal.removeEventListener("click", onBackdrop);
      if (cancelBtn) cancelBtn.onclick = null;
      if (okBtn) okBtn.onclick = null;
      _appConfirmResolver = null;
      resolve(result);
    };
    const onKey = (e) => {
      if (e.key === "Escape") finish(false);
    };
    const onBackdrop = (e) => {
      if (e.target === modal) finish(false);
    };
    _appConfirmResolver = finish;
    if (cancelBtn) cancelBtn.onclick = () => finish(false);
    if (okBtn) okBtn.onclick = () => finish(true);
    document.addEventListener("keydown", onKey);
    modal.addEventListener("click", onBackdrop);
  });
}

window.deleteDocByCol = async (colName, id) => {
  const labelMap = { schools: "โรงเรียน", sports: "ชนิดกีฬา", referees: "กรรมการ", matches: "คู่แข่งขัน", athletes: "นักกีฬา" };
  const label = labelMap[colName] || "รายการ";
  const warnings = [];
  let previewHtml = "";

  if (colName === "athletes") {
    const pool = (state.allAthletes?.length ? state.allAthletes : state.ownAthletes) || [];
    const a = pool.find((x) => x.id === id) || (state.ownAthletes || []).find((x) => x.id === id);
    if (a) {
      const sp = getSport(a.sportId);
      const sc = getSchool(a.schoolId);
      const sub = [sp?.name, a.grade, sc?.shortName].filter(Boolean).join(" • ");
      previewHtml = `${a.photoData ? `<img src="${a.photoData}" alt="${esc(a.fullName)}" />` : ""}<div><strong>${esc(a.fullName)}</strong>${sub ? `<div class="muted" style="font-size:0.78rem;">${esc(sub)}</div>` : ""}</div>`;
    }
  } else if (colName === "schools") {
    const sc = getSchool(id);
    if (sc) previewHtml = `<div><strong>${esc(sc.name || sc.shortName)}</strong></div>`;
    const matchCnt = state.matches.filter(
      (m) => m.schoolAId === id || m.schoolBId === id || (m.lanes || []).some((l) => l.schoolId === id)
    ).length;
    const athCnt = (state.allAthletes || []).filter((a) => a.schoolId === id).length;
    if (matchCnt > 0) warnings.push(`คู่แข่งขัน ${matchCnt} คู่`);
    if (athCnt > 0) warnings.push(`รายชื่อนักกีฬา ${athCnt} คน`);
  } else if (colName === "sports") {
    const sp = getSport(id);
    if (sp?.name) previewHtml = `<div><strong>${esc(sp.name)}</strong>${sp.category ? `<div class="muted" style="font-size:0.78rem;">${esc(sp.category)}</div>` : ""}</div>`;
    const linkedMatches = state.matches.filter((m) => m.sportId === id);
    const linkedAthletes = (state.allAthletes || []).filter((a) => a.sportId === id);
    if (linkedMatches.length > 0 || linkedAthletes.length > 0) {
      const parts = [];
      if (linkedMatches.length > 0) parts.push(`คู่แข่งขัน ${linkedMatches.length} คู่`);
      if (linkedAthletes.length > 0) parts.push(`รายชื่อนักกีฬา ${linkedAthletes.length} คน`);
      const ok = await showConfirmDialog({
        icon: "⚠️",
        title: "ยืนยันลบชนิดกีฬาและข้อมูลที่ผูกอยู่",
        previewHtml,
        message: "หากยืนยัน ระบบจะลบชนิดกีฬานี้พร้อมคู่แข่งขันและรายชื่อนักกีฬาที่ผูกอยู่ทั้งหมด เพื่อไม่ให้ค้างเป็น \"-\"",
        warningText: `⚠️ ข้อมูลที่จะถูกลบพร้อมกัน: ${parts.join(" และ ")}`,
        confirmText: "🗑️ ยืนยันลบทั้งหมด",
      });
      if (!ok) return;
      try {
        const refsToDelete = [
          doc(db, "sports", id),
          ...linkedMatches.map((m) => doc(db, "matches", m.id)),
          ...linkedAthletes.map((a) => doc(db, "athletes", a.id)),
        ];
        const CHUNK_SIZE = 400;
        for (let i = 0; i < refsToDelete.length; i += CHUNK_SIZE) {
          const batch = writeBatch(db);
          refsToDelete.slice(i, i + CHUNK_SIZE).forEach((r) => batch.delete(r));
          await batch.commit();
        }
        logAuditEvent("DELETE_DATA", colName, id, `ลบชนิดกีฬาและข้อมูลผูก (${parts.join(", ")})`);
        showToast(`ลบชนิดกีฬาและข้อมูลที่เกี่ยวข้อง (${parts.join(", ")}) เรียบร้อย`, "success");
      } catch (err) {
        showToast("ไม่สามารถลบได้: " + err.message, "error");
      }
      return;
    }
  } else if (colName === "referees") {
    const ref = (state.referees || []).find((r) => r.id === id);
    if (ref?.name) previewHtml = `<div><strong>${esc(ref.name)}</strong></div>`;
    const matchCnt = state.matches.filter((m) => m.refereeId === id || m.activeRefereeId === id).length;
    if (matchCnt > 0) warnings.push(`คู่แข่งขันที่รับผิดชอบ/กำลังตัดสิน ${matchCnt} คู่`);
  } else if (colName === "matches") {
    const m = (state.matches || []).find((x) => x.id === id);
    if (m) {
      const sp = getSport(m.sportId);
      const mTitle = m.matchType === "TRACK"
        ? `${sp?.name || "กรีฑา"} (${m.stage || "ลู่วิ่ง"})`
        : `${teamLabel(m, "A")} vs ${teamLabel(m, "B")}`;
      previewHtml = `<div><strong>${esc(mTitle)}</strong>${m.dateStr ? `<div class="muted" style="font-size:0.78rem;">${esc(m.dateStr)} ${esc(m.timeStr || "")}</div>` : ""}</div>`;
    }
  }

  const ok = await showConfirmDialog({
    icon: "🗑️",
    title: `ยืนยันการลบ${label}`,
    previewHtml,
    message: "หากลบแล้วจะไม่สามารถกู้คืนได้",
    warningText: warnings.length ? `⚠️ ${label}นี้มีข้อมูลผูกอยู่ (${warnings.join(" และ ")}) — หากลบแล้วรายการที่เกี่ยวข้องอาจแสดงไม่สมบูรณ์` : "",
    confirmText: `🗑️ ยืนยันลบ${label}`,
  });

  if (!ok) return;
  try {
    await deleteDoc(doc(db, colName, id));
    logAuditEvent("DELETE_DATA", colName, id, `ลบข้อมูลจาก ${label} (ID: ${id})`);
    showToast("ลบข้อมูลเรียบร้อย", "success");
  } catch (err) {
    showToast("ไม่สามารถลบได้: " + err.message, "error");
  }
};

document.getElementById("exportSchoolsCsvBtn")?.addEventListener("click", () => {
  const schools = state.schools || [];
  if (!schools.length) return showToast("ยังไม่มีรายชื่อโรงเรียนให้ส่งออก", "error");
  const header = ["ชื่อโรงเรียน", "ชื่อย่อ", "ผู้ประสานงาน", "รหัสผ่าน"];
  const escCsv = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = schools.map((s) => {
    const u = (state.allUsers || []).find((x) => x.id === s.id);
    return [s.name, s.shortName, s.coordinator || "", u?.accessCode || "-"].map(escCsv).join(",");
  });
  const csv = "\uFEFF" + [header.map(escCsv).join(","), ...rows].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "schools_access_codes.csv";
  a.click();
  showToast("ส่งออกรายชื่อโรงเรียนพร้อมรหัสผ่านเรียบร้อย", "success");
});

document.getElementById("adminAddSchoolForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = document.getElementById("admSchoolName").value.trim();
  const shortName = document.getElementById("admSchoolShort").value.trim() || name;
  const coordinator = document.getElementById("admSchoolCoord").value.trim();
  const phone = (document.getElementById("admSchoolPhone")?.value || "").trim();
  const rawPass = document.getElementById("admSchoolPass").value.trim();

  if (state.editingSchoolId) {
    const id = state.editingSchoolId;
    const sc = state.schools.find((s) => s.id === id);
    const u = (state.allUsers || []).find((x) => x.id === id);
    const oldPass = u?.accessCode || "";
    if (!name) return showToast("ชื่อโรงเรียนห้ามว่าง", "error");
    if (rawPass && rawPass.length < 6) {
      return showToast("รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร", "error");
    }
    try {
      const userUpdates = { name };
      let passChanged = false;
      let passWarning = false;
      if (rawPass && rawPass !== oldPass) {
        if (!oldPass || !sc?.loginEmail) {
          passWarning = true;
        } else {
          const cred = await signInWithEmailAndPassword(secondaryAuth, sc.loginEmail, oldPass);
          await updatePassword(cred.user, rawPass);
          await signOut(secondaryAuth);
          userUpdates.accessCode = rawPass;
          passChanged = true;
        }
      }
      const existingCoords = getSchoolCoordinatorsList(sc);
      const updatedCoords = existingCoords.length
        ? [{ ...existingCoords[0], name: coordinator || existingCoords[0].name, phone: phone || existingCoords[0].phone }, ...existingCoords.slice(1)]
        : coordinator || phone
        ? [{ name: coordinator || "ผู้ประสานงานหลัก", role: "ผู้ประสานงานหลัก", phone }]
        : [];
      await updateDoc(doc(db, "schools", id), { name, shortName, coordinator, phone, coordinators: updatedCoords });
      await updateDoc(doc(db, "users", id), userUpdates).catch(() => {});
      resetAdminSchoolForm();
      if (passWarning) {
        showToast("บันทึกข้อมูลโรงเรียนแล้ว แต่เปลี่ยนรหัสผ่านไม่ได้เพราะไม่พบรหัสเดิม (แนะนำให้ลบแล้วสร้างใหม่)", "error");
      } else {
        showToast(passChanged ? "แก้ไขข้อมูลและรหัสผ่านโรงเรียนเรียบร้อย" : "แก้ไขข้อมูลโรงเรียนเรียบร้อย", "success");
      }
    } catch (err) {
      showToast("แก้ไขไม่สำเร็จ: " + err.message, "error");
    }
    return;
  }

  const pass = rawPass ? (rawPass.length >= 6 ? rawPass : `${rawPass}123456`.slice(0, 6)) : generateRandomSchoolPass();
  const email = `sch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}@sportscore.local`;

  try {
    const cred = await createUserWithEmailAndPassword(secondaryAuth, email, pass);
    const uid = cred.user.uid;
    await signOut(secondaryAuth);

    await setDoc(doc(db, "users", uid), { role: "school", name, schoolId: uid, email, accessCode: pass });
    const initCoords = coordinator || phone ? [{ name: coordinator || "ผู้ประสานงานหลัก", role: "ผู้ประสานงานหลัก", phone }] : [];
    await setDoc(doc(db, "schools", uid), { name, shortName, coordinator, phone, coordinators: initCoords, loginEmail: email });
    e.target.reset();
    const resBox = document.getElementById("admSchoolCreateResult");
    if (resBox) {
      resBox.innerHTML = `<strong>✅ สร้างโรงเรียนสำเร็จ:</strong> ${esc(shortName)} | รหัสผ่าน: <code>${esc(pass)}</code>`;
      resBox.classList.remove("hidden");
    }
    showToast(`สร้างโรงเรียน ${shortName} สำเร็จ! (รหัสผ่าน: ${pass})`, "success");
  } catch (err) {
    showToast("สร้างโรงเรียนไม่สำเร็จ: " + err.message, "error");
  }
});

function generateRandomSchoolPass() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function parseBulkSchools(rawText) {
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];
  for (const line of lines) {
    const cols = (line.includes("\t") ? line.split("\t") : line.split(",")).map((c) => c.trim().replace(/^"|"$/g, ""));
    if (!cols[0] || cols[0].startsWith("ชื่อโรงเรียน")) continue;
    items.push({
      name: cols[0],
      shortName: cols[1] || cols[0],
      pass: cols[2] || "",
      coordinator: cols[3] || "",
    });
  }
  return items;
}

document.getElementById("downloadSchoolCsvBtn")?.addEventListener("click", () => {
  const csv = "\uFEFFชื่อโรงเรียนเต็ม,ชื่อย่อ,รหัสผ่าน(เว้นว่าง=สุ่มอัตโนมัติ),ผู้ประสานงาน\nโรงเรียนสาธิตจุฬา,สาธิตจุฬา,,อ.สมศรี\nโรงเรียนหอวัง,หอวัง,hw8080,อ.มานพ\n";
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
  readSpreadsheetFileToText(file, (text) => {
    document.getElementById("bulkSchoolText").value = text;
    showToast("โหลดรายชื่อโรงเรียนจากไฟล์แล้ว กด 'นำเข้าโรงเรียนทั้งหมด'", "info");
  });
  e.target.value = "";
});

document.getElementById("bulkSchoolImportBtn")?.addEventListener("click", async () => {
  const items = parseBulkSchools(document.getElementById("bulkSchoolText").value);
  if (!items.length) return showToast("กรุณาวางรายชื่อโรงเรียนหรือเลือกไฟล์ CSV ก่อน", "error");
  const createdList = [];
  try {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const pass = it.pass ? (it.pass.length >= 6 ? it.pass : `${it.pass}123456`.slice(0, 6)) : generateRandomSchoolPass();
      const email = `sch_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 5)}@sportscore.local`;
      const cred = await createUserWithEmailAndPassword(secondaryAuth, email, pass);
      const uid = cred.user.uid;
      await signOut(secondaryAuth);
      await setDoc(doc(db, "users", uid), { role: "school", name: it.name, schoolId: uid, email, accessCode: pass });
      await setDoc(doc(db, "schools", uid), { name: it.name, shortName: it.shortName, coordinator: it.coordinator, loginEmail: email });
      createdList.push(`${it.shortName}: <code>${esc(pass)}</code>`);
    }
    document.getElementById("bulkSchoolText").value = "";
    const resBox = document.getElementById("admBulkSchoolResult");
    if (resBox) {
      resBox.innerHTML = `<strong>✅ รหัสผ่านโรงเรียนที่สร้าง:</strong><br>${createdList.join("<br>")}`;
      resBox.classList.remove("hidden");
    }
    showToast(`นำเข้าโรงเรียนสำเร็จ ${createdList.length} แห่ง!`, "success");
  } catch (err) {
    showToast(`นำเข้าได้ ${createdList.length} แห่ง (ติดปัญหา: ${err.message})`, "error");
  }
});

function generateRandomRefPass() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

document.getElementById("adminAddRefForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = document.getElementById("admRefName").value.trim();
  const specialty = document.getElementById("admRefSpec").value.trim();
  const rawPass = document.getElementById("admRefPass").value.trim();
  const schoolId = document.getElementById("admRefSchool")?.value || "";

  if (state.editingRefId) {
    const refId = state.editingRefId;
    const ref = state.referees.find((r) => r.id === refId);
    const u = (state.allUsers || []).find((x) => x.id === refId);
    const oldPass = u?.accessCode || "";
    if (rawPass && rawPass.length < 6) {
      return showToast("รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร", "error");
    }
    try {
      await updateDoc(doc(db, "referees", refId), { name, specialty: specialty || "ทั่วไป", schoolId });
      const userUpdates = { name };
      let passChanged = false;
      if (rawPass && rawPass !== oldPass) {
        if (!oldPass || !ref?.loginEmail) {
          showToast("บันทึกชื่อแล้ว แต่เปลี่ยนรหัสผ่านไม่ได้เพราะไม่พบรหัสเดิม (แนะนำให้ลบแล้วสร้างใหม่)", "error");
        } else {
          const cred = await signInWithEmailAndPassword(secondaryAuth, ref.loginEmail, oldPass);
          await updatePassword(cred.user, rawPass);
          await signOut(secondaryAuth);
          userUpdates.accessCode = rawPass;
          passChanged = true;
        }
      }
      await updateDoc(doc(db, "users", refId), userUpdates).catch(() => {});
      resetAdminRefForm();
      if (passChanged || !rawPass || rawPass === oldPass) {
        showToast(passChanged ? "แก้ไขข้อมูลและรหัสผ่านกรรมการเรียบร้อย" : "แก้ไขข้อมูลกรรมการเรียบร้อย", "success");
      }
    } catch (err) {
      showToast("แก้ไขไม่สำเร็จ: " + err.message, "error");
    }
    return;
  }

  const pass = rawPass ? (rawPass.length >= 6 ? rawPass : `${rawPass}123456`.slice(0, 6)) : generateRandomRefPass();
  const email = `ref_${Date.now()}_${Math.random().toString(36).slice(2, 6)}@sportscore.local`;

  try {
    const cred = await createUserWithEmailAndPassword(secondaryAuth, email, pass);
    const uid = cred.user.uid;
    await signOut(secondaryAuth);

    await setDoc(doc(db, "users", uid), { role: "referee", name, refereeId: uid, email, accessCode: pass });
    await setDoc(doc(db, "referees", uid), { name, specialty, schoolId, loginEmail: email });
    e.target.reset();
    const resBox = document.getElementById("admRefCreateResult");
    if (resBox) {
      const scObj = schoolId ? getSchool(schoolId) : null;
      resBox.innerHTML = `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <div><strong>✅ สร้างกรรมการสำเร็จ:</strong> ${esc(name)}${scObj ? ` (${esc(scObj.shortName || scObj.name)})` : ""} | รหัสผ่าน: <code>${esc(pass)}</code></div>
        <button type="button" class="btn btn-primary btn-sm" onclick="copyRefereeLineInvite('${uid}', '${esc(pass)}', '${esc(name)}', '${esc(schoolId)}')">📋 คัดลอกลิงก์ &amp; รหัสส่ง LINE</button>
      </div>`;
      resBox.classList.remove("hidden");
    }
    showToast(`เพิ่มกรรมการ ${name} สำเร็จ! (รหัสผ่าน: ${pass})`, "success");
  } catch (err) {
    showToast("เพิ่มกรรมการไม่สำเร็จ: " + err.message, "error");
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
      pass: cols[1] || "",
      specialty: cols[2] || "ทั่วไป",
      email: cols[3] || "",
    });
  }
  return items;
}

document.getElementById("downloadRefCsvBtn")?.addEventListener("click", () => {
  const csv = "\uFEFFชื่อ-นามสกุล,รหัสผ่าน(เว้นว่าง=สุ่มอัตโนมัติ),ความเชี่ยวชาญ\nกรรมการ สมชาย ใจดี,,ฟุตบอล\nกรรมการ มานี รักกีฬา,ref2222,วอลเลย์บอล\n";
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
  readSpreadsheetFileToText(file, (text) => {
    document.getElementById("bulkRefText").value = text;
    showToast("โหลดรายชื่อกรรมการจากไฟล์แล้ว กด 'นำเข้ากรรมการทั้งหมด'", "info");
  });
  e.target.value = "";
});

document.getElementById("bulkRefImportBtn")?.addEventListener("click", async () => {
  const items = parseBulkReferees(document.getElementById("bulkRefText").value);
  if (!items.length) return showToast("กรุณาวางรายชื่อกรรมการหรือเลือกไฟล์ CSV ก่อน", "error");
  const createdList = [];
  try {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const pass = it.pass ? (it.pass.length >= 6 ? it.pass : `${it.pass}123456`.slice(0, 6)) : generateRandomRefPass();
      const email = it.email || `ref_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 5)}@sportscore.local`;
      const cred = await createUserWithEmailAndPassword(secondaryAuth, email, pass);
      const uid = cred.user.uid;
      await signOut(secondaryAuth);
      await setDoc(doc(db, "users", uid), { role: "referee", name: it.name, refereeId: uid, email, accessCode: pass });
      await setDoc(doc(db, "referees", uid), { name: it.name, specialty: it.specialty, loginEmail: email });
      createdList.push(`${esc(it.name)}: <code>${esc(pass)}</code>`);
    }
    document.getElementById("bulkRefText").value = "";
    const resBox = document.getElementById("admBulkRefResult");
    if (resBox) {
      resBox.innerHTML = `<strong>✅ รหัสผ่านกรรมการที่สร้าง:</strong><br>${createdList.join("<br>")}`;
      resBox.classList.remove("hidden");
    }
    showToast(`นำเข้ากรรมการสำเร็จ ${createdList.length} คน!`, "success");
  } catch (err) {
    showToast(`นำเข้าได้ ${createdList.length} คน (ติดปัญหา: ${err.message})`, "error");
  }
});

document.getElementById("admQuickIconChips")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".chip-btn");
  if (!btn?.dataset.icon) return;
  const input = document.getElementById("admSportIcon");
  if (input) input.value = btn.dataset.icon;
  document.querySelectorAll("#admQuickIconChips .chip-btn").forEach((b) => b.classList.remove("active"));
  btn.classList.add("active");
});

function toggleAdmSportTypeUI() {
  const typeVal = document.getElementById("admSportType")?.value || "TEAM";
  const isTrack = typeVal === "TRACK";
  document.getElementById("admTrackConfigBox")?.classList.toggle("hidden", !isTrack);
  document.getElementById("admSportGroupsBox")?.classList.toggle("hidden", isTrack);
}

document.getElementById("admSportType")?.addEventListener("change", () => {
  toggleAdmSportTypeUI();
  if (!state.editingSportId && document.getElementById("admSportType")?.value === "TRACK") {
    const unitEl = document.getElementById("admSportUnit");
    const iconEl = document.getElementById("admSportIcon");
    if (unitEl && unitEl.value === "คะแนน") unitEl.value = "วินาที";
    if (iconEl && iconEl.value === "🏅") iconEl.value = "🏃";
  }
});

window.editSport = (id) => {
  const s = state.sports.find((x) => x.id === id);
  if (!s) return;
  state.editingSportId = id;
  if (document.getElementById("admSportType")) {
    document.getElementById("admSportType").value = s.sportType || "TEAM";
  }
  if (document.getElementById("admTrackDefaultLanes")) {
    document.getElementById("admTrackDefaultLanes").value = s.defaultLanes || 6;
  }
  if (document.getElementById("admTrackQualifyTopN")) {
    document.getElementById("admTrackQualifyTopN").value = String(s.qualifyTopN || 3);
  }
  if (document.getElementById("admTrackIsRelay")) {
    document.getElementById("admTrackIsRelay").checked = !!s.isRelay;
  }
  toggleAdmSportTypeUI();
  document.getElementById("admSportName").value = s.name || "";

  const catMatch = (s.category || "").match(/^(.*?)\s*\(([^)]+)\)\s*$/);
  if (catMatch) {
    document.getElementById("admSportCat").value = catMatch[1].trim();
    const gSel = document.getElementById("admSportGender");
    const gVal = catMatch[2].trim();
    if ([...gSel.options].some((o) => o.value === gVal)) gSel.value = gVal;
    else gSel.value = "ผสม";
  } else {
    document.getElementById("admSportCat").value = s.category || "";
    document.getElementById("admSportGender").value = "ผสม";
  }

  document.getElementById("admSportUnit").value = s.scoreUnit || "คะแนน";
  document.getElementById("admSportIcon").value = s.icon || "🏅";
  document.getElementById("admSportGroups").value = s.numGroups || 2;

  document.getElementById("admSportFormTitle").textContent = `✏️ แก้ไขชนิดกีฬา (${s.icon || ""} ${s.name})`;
  document.getElementById("admSportSubmitBtn").textContent = "💾 บันทึกการแก้ไข";
  document.getElementById("admSportCancelEditBtn").classList.remove("hidden");
  const card = document.getElementById("admSportFormCard");
  if (card) {
    card.style.border = "2px solid #f59e0b";
    card.style.background = "#fffbeb";
    card.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  showToast(`กำลังแก้ไขกีฬา: ${s.name}`, "info");
};

function resetAdminSportForm() {
  state.editingSportId = null;
  document.getElementById("admSportFormTitle").textContent = "➕ เพิ่มชนิดกีฬา";
  document.getElementById("admSportSubmitBtn").textContent = "เพิ่มชนิดกีฬา";
  document.getElementById("admSportCancelEditBtn").classList.add("hidden");
  const card = document.getElementById("admSportFormCard");
  if (card) {
    card.style.border = "";
    card.style.background = "";
  }
  document.getElementById("adminAddSportForm").reset();
  if (document.getElementById("admSportType")) document.getElementById("admSportType").value = "TEAM";
  toggleAdmSportTypeUI();
}

document.getElementById("admSportCancelEditBtn")?.addEventListener("click", resetAdminSportForm);

document.getElementById("adminAddSportForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const sportType = document.getElementById("admSportType")?.value || "TEAM";
  const name = document.getElementById("admSportName").value.trim();
  const cat = document.getElementById("admSportCat").value.trim();
  const gender = document.getElementById("admSportGender").value;
  const scoreUnit = document.getElementById("admSportUnit").value.trim() || "คะแนน";
  const icon = document.getElementById("admSportIcon").value.trim() || "🏅";
  const numGroups = Math.max(1, Math.min(26, Number(document.getElementById("admSportGroups").value) || 2));
  const defaultLanes = Math.max(2, Math.min(10, Number(document.getElementById("admTrackDefaultLanes")?.value) || 6));
  const qualifyTopN = Math.max(1, Math.min(8, Number(document.getElementById("admTrackQualifyTopN")?.value) || 3));
  const isRelay = !!document.getElementById("admTrackIsRelay")?.checked;

  const extraTrack = sportType === "TRACK" ? { sportType: "TRACK", defaultLanes, qualifyTopN, isRelay } : { sportType: "TEAM" };

  try {
    if (state.editingSportId) {
      if (gender === "BOTH") {
        return showToast("โหมดแก้ไขไม่สามารถเลือก 'ชาย / หญิง (สร้างทั้ง 2 ประเภท)' ได้ กรุณาเลือก ชาย, หญิง หรือ ผสม", "error");
      }
      const oldSp = state.sports.find((s) => s.id === state.editingSportId);
      const hasMatches = state.matches.some((m) => m.sportId === state.editingSportId);
      if (oldSp && (oldSp.sportType || "TEAM") !== sportType && hasMatches) {
        if (!confirm("⚠️ แจ้งเตือน: กีฬานี้มีตารางแข่งขันสร้างไว้แล้ว การเปลี่ยนประเภท (ทีม ↔ กรีฑา) อาจทำให้คู่แข่งเดิมแสดงผลไม่ตรงกัน\n\nยืนยันเปลี่ยนประเภทกีฬาหรือไม่?")) {
          return;
        }
      }
      await updateDoc(doc(db, "sports", state.editingSportId), {
        name,
        category: `${cat} (${gender})`,
        scoreUnit,
        icon,
        numGroups,
        ...extraTrack,
      });
      resetAdminSportForm();
      showToast("บันทึกการแก้ไขชนิดกีฬาเรียบร้อย", "success");
    } else {
      const gendersToCreate = gender === "BOTH" ? ["ชาย", "หญิง"] : [gender];
      for (const g of gendersToCreate) {
        await addDoc(collection(db, "sports"), {
          name,
          category: `${cat} (${g})`,
          scoreUnit,
          icon,
          numGroups,
          ...extraTrack,
        });
      }
      e.target.reset();
      if (document.getElementById("admSportType")) document.getElementById("admSportType").value = "TEAM";
      toggleAdmSportTypeUI();
      showToast(gender === "BOTH" ? "เพิ่มชนิดกีฬาทั้งประเภทชายและหญิงเรียบร้อย" : "เพิ่มชนิดกีฬาเรียบร้อย", "success");
    }
  } catch (err) {
    showToast(err.message, "error");
  }
});

function refreshStageOptionsForSport(sportId) {
  const sp = state.sports.find((s) => s.id === sportId);
  const isTrack = sp?.sportType === "TRACK";
  const stageSel = document.getElementById("admMatchStage");
  const prev = stageSel.value;

  let baseOpts = [];
  if (isTrack) {
    baseOpts = [
      "รอบคัดเลือกที่ 1 (ฮีท 1)",
      "รอบคัดเลือกที่ 2 (ฮีท 2)",
      "รอบคัดเลือกที่ 3 (ฮีท 3)",
      "รอบคัดเลือกที่ 4 (ฮีท 4)",
      "รอบชิงชนะเลิศ",
    ];
  } else {
    const count = sp?.numGroups ? Number(sp.numGroups) : 8;
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    for (let i = 0; i < count; i++) {
      baseOpts.push(`สาย ${letters[i]}`);
    }
    baseOpts.push(
      "รอบ 16 ทีม (ไขว้สาย)",
      "รอบ 8 ทีม (ไขว้สาย)",
      "รอบรองชนะเลิศ (ไขว้สาย)",
      "ชิงอันดับ 3",
      "รอบชิงชนะเลิศ"
    );
  }

  const existingStages = state.matches.filter((m) => m.sportId === sportId).map((m) => m.stage).filter(Boolean);
  const allOpts = [...new Set([...baseOpts, ...existingStages])];
  stageSel.innerHTML = allOpts.map((st) => `<option value="${esc(st)}">${esc(st)}</option>`).join("");
  if (allOpts.includes(prev)) stageSel.value = prev;

  document.getElementById("admTeamMatchFields")?.classList.toggle("hidden", isTrack);
  document.getElementById("admTrackMatchFields")?.classList.toggle("hidden", !isTrack);
  if (isTrack) {
    const laneCountInput = document.getElementById("admTrackLaneCount");
    const qualifySel = document.getElementById("admTrackQualifyN");
    if (!state.editingMatchId) {
      if (laneCountInput) laneCountInput.value = sp?.defaultLanes || 6;
      if (qualifySel) qualifySel.value = String(sp?.qualifyTopN || 3);
      initAdmTrackLanes(Number(laneCountInput?.value || 6));
    }
    updateTrackStageControls();
  }
}

function updateTrackStageControls() {
  const stageVal = document.getElementById("admMatchStage")?.value || "";
  const isFinal = stageVal.includes("ชิงชนะเลิศ");
  document.getElementById("admTrackQualifyGroup")?.classList.toggle("hidden", isFinal);
  document.getElementById("admPullTrackQualifiersBtn")?.classList.toggle("hidden", !isFinal);
}

function initAdmTrackLanes(count, existingLanes = []) {
  const n = Math.max(2, Math.min(10, Number(count) || 6));
  const lanes = [];
  for (let i = 0; i < n; i++) {
    const ex = existingLanes[i] || {};
    lanes.push({
      lane: i + 1,
      schoolId: ex.schoolId || "",
      athleteName: ex.athleteName || "",
      timeStr: ex.timeStr || "",
      timeMs: ex.timeMs ?? null,
      rank: ex.rank ?? null,
      dqStatus: ex.dqStatus || "OK",
      dqNote: ex.dqNote || "",
      qualified: !!ex.qualified,
    });
  }
  state.admTrackLanes = lanes;
  renderAdmTrackLanesBuilder();
}

function syncAdmTrackLanesFromDOM() {
  if (!state.admTrackLanes) return;
  document.querySelectorAll(".adm-lane-school").forEach((sel) => {
    const idx = Number(sel.dataset.idx);
    if (state.admTrackLanes[idx]) state.admTrackLanes[idx].schoolId = sel.value || "";
  });
  document.querySelectorAll(".adm-lane-athlete").forEach((inp) => {
    const idx = Number(inp.dataset.idx);
    if (state.admTrackLanes[idx]) state.admTrackLanes[idx].athleteName = inp.value.trim();
  });
}

function getTrackLaneSchoolLabel(schoolId) {
  if (!schoolId) return "";
  const s = getSchool(schoolId);
  return s ? s.shortName || s.name || "" : "";
}

function autoFillTrackLaneAthlete(idx, schoolId) {
  const athleteInp = document.querySelector(`.adm-lane-athlete[data-idx="${idx}"]`);
  if (!athleteInp || !schoolId) return;
  const sportId = document.getElementById("admMatchSport")?.value || "";
  if (!sportId) return;
  const sp = getSport(sportId);
  const candidates = (state.allAthletes || []).filter((a) => a.schoolId === schoolId && a.sportId === sportId);
  if (!candidates.length) return;
  if (sp?.isRelay) {
    athleteInp.value = candidates.slice(0, 4).map((a) => a.fullName).join(", ");
  } else {
    const usedNames = new Set(
      (state.admTrackLanes || [])
        .filter((_, i) => i !== idx)
        .map((l) => (l.athleteName || "").trim())
        .filter(Boolean)
    );
    const picked = candidates.find((a) => !usedNames.has((a.fullName || "").trim())) || candidates[0];
    athleteInp.value = picked.fullName || "";
  }
  syncAdmTrackLanesFromDOM();
}

function updateTrackDuplicateSchoolWarnings() {
  const lanes = state.admTrackLanes || [];
  const counts = {};
  lanes.forEach((l) => {
    if (l.schoolId) counts[l.schoolId] = (counts[l.schoolId] || 0) + 1;
  });
  const dupNames = [];
  document.querySelectorAll(".adm-lane-school-search").forEach((inp) => {
    const idx = Number(inp.dataset.idx);
    const sid = lanes[idx]?.schoolId || "";
    const isDup = !!sid && counts[sid] > 1;
    inp.style.borderColor = isDup ? "#d97706" : "";
    inp.style.background = isDup ? "#fffbeb" : "";
    if (isDup) {
      const label = getTrackLaneSchoolLabel(sid);
      if (label && !dupNames.includes(label)) dupNames.push(label);
    }
  });
  const warnEl = document.getElementById("admTrackDupSchoolWarn");
  if (warnEl) {
    if (dupNames.length) {
      warnEl.textContent = `⚠️ พบโรงเรียนซ้ำกันหลายลู่ในฮีทนี้: ${dupNames.join(", ")}`;
      warnEl.classList.remove("hidden");
    } else {
      warnEl.classList.add("hidden");
    }
  }
}

function renderAdmTrackLanesBuilder() {
  const box = document.getElementById("admTrackLanesBuilder");
  if (!box) return;
  const lanes = state.admTrackLanes || [];

  box.innerHTML =
    lanes
      .map(
        (l, idx) => `
    <div class="adm-track-lane-grid">
      <span class="track-lane-badge">ลู่ ${l.lane}</span>
      <div class="live-suggest-wrap">
        <div style="display:flex;gap:3px;align-items:center;">
          <input type="text" class="text-input adm-lane-school-search" data-idx="${idx}" value="${esc(getTrackLaneSchoolLabel(l.schoolId))}" placeholder="🔍 พิมพ์/เลือกโรงเรียน..." autocomplete="off" />
          <button type="button" class="btn btn-outline btn-sm adm-lane-clear ${l.schoolId ? "" : "hidden"}" data-idx="${idx}" title="ล้างลู่นี้" style="padding:5px 7px;flex-shrink:0;">✕</button>
        </div>
        <input type="hidden" class="adm-lane-school" data-idx="${idx}" value="${esc(l.schoolId || "")}" />
        <div class="live-suggest-list hidden adm-lane-suggest" data-idx="${idx}"></div>
      </div>
      <input type="text" class="text-input adm-lane-athlete" data-idx="${idx}" value="${esc(l.athleteName || "")}" placeholder="ชื่อนักกีฬา / ทีม (ดึงอัตโนมัติ)" />
    </div>`
      )
      .join("") +
    `<div id="admTrackDupSchoolWarn" class="hidden" style="margin-top:6px;padding:7px 10px;border-radius:8px;background:#fffbeb;border:1px solid #fcd34d;color:#92400e;font-size:0.82rem;font-weight:600;"></div>`;

  const openLaneSuggest = (idx, useFilter) => {
    const searchInp = box.querySelector(`.adm-lane-school-search[data-idx="${idx}"]`);
    const hiddenInp = box.querySelector(`.adm-lane-school[data-idx="${idx}"]`);
    const listEl = box.querySelector(`.adm-lane-suggest[data-idx="${idx}"]`);
    const clearBtn = box.querySelector(`.adm-lane-clear[data-idx="${idx}"]`);
    const athleteInp = box.querySelector(`.adm-lane-athlete[data-idx="${idx}"]`);
    if (!searchInp || !hiddenInp || !listEl) return;

    const rawQ = useFilter ? searchInp.value.trim().toLowerCase() : "";
    const curLabel = getTrackLaneSchoolLabel(hiddenInp.value).toLowerCase();
    const q = rawQ && rawQ === curLabel ? "" : rawQ;
    const matches = (state.schools || []).filter((s) => {
      if (!q) return true;
      return (s.name || "").toLowerCase().includes(q) || (s.shortName || "").toLowerCase().includes(q);
    });
    const emptyOpt = !q ? `<button type="button" class="live-suggest-item muted" data-id="">-- ลู่ว่าง / ไม่ระบุ --</button>` : "";
    listEl.innerHTML = matches.length
      ? emptyOpt + matches.slice(0, 20).map((s) => `<button type="button" class="live-suggest-item" data-id="${s.id}">${esc(s.shortName || s.name)}</button>`).join("")
      : `${emptyOpt}<div class="muted" style="padding:7px 10px;font-size:0.82rem;">ไม่พบโรงเรียน</div>`;

    listEl.querySelectorAll(".live-suggest-item").forEach((btn) => {
      const pick = (e) => {
        e.preventDefault();
        const chosenId = btn.dataset.id || "";
        hiddenInp.value = chosenId;
        searchInp.value = getTrackLaneSchoolLabel(chosenId);
        if (clearBtn) clearBtn.classList.toggle("hidden", !chosenId);
        if (!chosenId && athleteInp) athleteInp.value = "";
        syncAdmTrackLanesFromDOM();
        if (chosenId) autoFillTrackLaneAthlete(idx, chosenId);
        updateTrackDuplicateSchoolWarnings();
        listEl.classList.add("hidden");
        searchInp.blur();
      };
      btn.addEventListener("mousedown", pick);
      btn.addEventListener("click", pick);
    });
    listEl.classList.remove("hidden");
  };

  box.querySelectorAll(".adm-lane-school-search").forEach((inp) => {
    const idx = Number(inp.dataset.idx);
    inp.addEventListener("input", () => openLaneSuggest(idx, true));
    inp.addEventListener("focus", () => {
      if (inp.value) inp.select();
      openLaneSuggest(idx, false);
    });
    inp.addEventListener("blur", () => {
      setTimeout(() => {
        box.querySelector(`.adm-lane-suggest[data-idx="${idx}"]`)?.classList.add("hidden");
        const hiddenInp = box.querySelector(`.adm-lane-school[data-idx="${idx}"]`);
        if (hiddenInp) inp.value = getTrackLaneSchoolLabel(hiddenInp.value);
      }, 220);
    });
  });

  box.querySelectorAll(".adm-lane-clear").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.idx);
      const searchInp = box.querySelector(`.adm-lane-school-search[data-idx="${idx}"]`);
      const hiddenInp = box.querySelector(`.adm-lane-school[data-idx="${idx}"]`);
      const athleteInp = box.querySelector(`.adm-lane-athlete[data-idx="${idx}"]`);
      if (hiddenInp) hiddenInp.value = "";
      if (searchInp) searchInp.value = "";
      if (athleteInp) athleteInp.value = "";
      btn.classList.add("hidden");
      syncAdmTrackLanesFromDOM();
      updateTrackDuplicateSchoolWarnings();
    });
  });

  box.querySelectorAll(".adm-lane-athlete").forEach((inp) => {
    inp.addEventListener("input", syncAdmTrackLanesFromDOM);
  });
  updateTrackDuplicateSchoolWarnings();
}

document.getElementById("admMatchStage")?.addEventListener("change", updateTrackStageControls);

document.getElementById("admTrackLaneCount")?.addEventListener("change", (e) => {
  syncAdmTrackLanesFromDOM();
  initAdmTrackLanes(Number(e.target.value), state.admTrackLanes || []);
});

document.getElementById("admRandomizeLanesBtn")?.addEventListener("click", () => {
  syncAdmTrackLanesFromDOM();
  const lanes = state.admTrackLanes || [];
  const filled = lanes.filter((l) => l.schoolId || l.athleteName);
  if (filled.length < 2) return showToast("กรุณาเลือกโรงเรียนอย่างน้อย 2 ลู่ก่อนสุ่มสลาก", "error");
  for (let i = filled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [filled[i], filled[j]] = [filled[j], filled[i]];
  }
  const newLanes = lanes.map((l, idx) => {
    const picked = filled[idx];
    return {
      ...l,
      schoolId: picked ? picked.schoolId : "",
      athleteName: picked ? picked.athleteName : "",
    };
  });
  state.admTrackLanes = newLanes;
  renderAdmTrackLanesBuilder();
  showToast("🎲 สุ่มจับสลากลู่วิ่งเรียบร้อย!", "success");
});

document.getElementById("admPullTrackQualifiersBtn")?.addEventListener("click", () => {
  const sportId = document.getElementById("admMatchSport")?.value;
  if (!sportId) return;
  const heats = state.matches.filter(
    (m) => m.sportId === sportId && m.matchType === "TRACK" && m.status === "FINISHED" && !(m.stage || "").includes("ชิงชนะเลิศ")
  );
  if (!heats.length) {
    return showToast("ยังไม่พบรอบคัดเลือก (ฮีท) ที่แข่งเสร็จสิ้นของรายการนี้", "error");
  }
  const qualifiers = [];
  heats.forEach((h) => {
    (h.lanes || [])
      .filter((l) => l.qualified && (l.dqStatus || "OK") === "OK" && (l.schoolId || l.athleteName))
      .sort((a, b) => (a.rank || 99) - (b.rank || 99))
      .forEach((l) => {
        qualifiers.push({ schoolId: l.schoolId || "", athleteName: l.athleteName || "" });
      });
  });
  if (!qualifiers.length) {
    return showToast("ยังไม่มีรายชื่อผู้ผ่านเข้ารอบ (ติ๊กเข้ารอบ) จากฮีทคัดเลือก", "error");
  }
  const laneCountInput = document.getElementById("admTrackLaneCount");
  const targetCount = Math.max(Number(laneCountInput?.value || 6), Math.min(10, qualifiers.length));
  if (qualifiers.length > targetCount) {
    const excess = qualifiers.slice(targetCount).map((q) => {
      const sc = q.schoolId ? getSchool(q.schoolId) : null;
      return sc ? sc.shortName || sc.name : q.athleteName || "-";
    });
    alert(
      `⚠️ แจ้งเตือน: จำนวนผู้เข้ารอบรวมจากฮีทคัดเลือกมี ${qualifiers.length} ทีม ซึ่งเกินจำนวนลู่วิ่งสูงสุด (${targetCount} ลู่)\n\nระบบดึงลงลู่ 1–${targetCount} ให้ก่อน และรายชื่อที่เกิน (${excess.length} ทีม) ได้แก่:\n• ${excess.join("\n• ")}\n\nกรุณาตรวจสอบหรือปรับลดผู้เข้ารอบในฮีทคัดเลือกให้ไม่เกิน ${targetCount} ทีมครับ`
    );
  }
  if (laneCountInput) laneCountInput.value = targetCount;
  initAdmTrackLanes(targetCount, qualifiers.slice(0, targetCount));
  showToast(
    qualifiers.length > targetCount
      ? `⚠️ ดึง ${targetCount} ทีมลงลู่วิ่งแล้ว (มีเกิน ${qualifiers.length - targetCount} ทีม)`
      : `⚡ ดึงผู้เข้ารอบจำนวน ${qualifiers.length} คน ลงลู่วิ่งรอบชิงเรียบร้อย!`,
    qualifiers.length > targetCount ? "error" : "success"
  );
});

document.getElementById("admMatchSport").addEventListener("change", (e) => {
  refreshStageOptionsForSport(e.target.value);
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

function getSchoolDisplayLabel(schoolId) {
  if (!schoolId) return "";
  const s = getSchool(schoolId);
  if (!s) return "";
  return `${s.shortName || s.name}${s.name && s.shortName && s.name !== s.shortName ? ` (${s.name})` : ""}`;
}

function syncTeamComboboxDisplay(side) {
  const selEl = document.getElementById(side === "A" ? "admMatchTeamA" : "admMatchTeamB");
  const searchEl = document.getElementById(side === "A" ? "admMatchSearchA" : "admMatchSearchB");
  const clearBtn = document.getElementById(side === "A" ? "admMatchClearA" : "admMatchClearB");
  if (!selEl || !searchEl) return;
  const val = selEl.value || "";
  if (document.activeElement !== searchEl) {
    searchEl.value = getSchoolDisplayLabel(val);
  }
  if (clearBtn) clearBtn.classList.toggle("hidden", !val);
}

function renderMatchTeamSelects() {
  const selA = document.getElementById("admMatchTeamA");
  const selB = document.getElementById("admMatchTeamB");
  if (!selA || !selB) return;
  const schools = state.schools || [];
  let valA = selA.value;
  let valB = selB.value;
  if (valA && valA === valB) valB = "";

  const buildOpts = (excludeId) =>
    `<option value="">-- รอผลสาย / ไม่ระบุ --</option>` +
    schools
      .filter((s) => !excludeId || String(s.id) !== String(excludeId))
      .map((s) => `<option value="${s.id}">${esc(getSchoolDisplayLabel(s.id))}</option>`)
      .join("");

  selA.innerHTML = buildOpts(valB);
  selA.value = valA;
  selB.innerHTML = buildOpts(valA);
  selB.value = valB;
  syncTeamComboboxDisplay("A");
  syncTeamComboboxDisplay("B");
}

["A", "B"].forEach((side) => {
  const searchEl = document.getElementById(side === "A" ? "admMatchSearchA" : "admMatchSearchB");
  const selEl = document.getElementById(side === "A" ? "admMatchTeamA" : "admMatchTeamB");
  const listEl = document.getElementById(side === "A" ? "admMatchSuggestA" : "admMatchSuggestB");
  const clearBtn = document.getElementById(side === "A" ? "admMatchClearA" : "admMatchClearB");

  searchEl?.addEventListener("input", () => {
    renderMatchSchoolSuggestions(side, true, true);
  });
  searchEl?.addEventListener("focus", () => {
    if (searchEl.value) searchEl.select();
    renderMatchSchoolSuggestions(side, true, false);
  });
  searchEl?.addEventListener("blur", () => {
    setTimeout(() => {
      listEl?.classList.add("hidden");
      syncTeamComboboxDisplay(side);
    }, 220);
  });
  clearBtn?.addEventListener("click", () => {
    if (selEl) selEl.value = "";
    if (searchEl) searchEl.value = "";
    renderMatchTeamSelects();
    listEl?.classList.add("hidden");
  });
});

function renderMatchSchoolSuggestions(side, open, useQueryFilter = true) {
  const listEl = document.getElementById(side === "A" ? "admMatchSuggestA" : "admMatchSuggestB");
  const searchEl = document.getElementById(side === "A" ? "admMatchSearchA" : "admMatchSearchB");
  const selEl = document.getElementById(side === "A" ? "admMatchTeamA" : "admMatchTeamB");
  const otherSelEl = document.getElementById(side === "A" ? "admMatchTeamB" : "admMatchTeamA");
  if (!listEl || !searchEl || !selEl) return;
  if (!open) {
    listEl.classList.add("hidden");
    return;
  }
  const rawQ = useQueryFilter ? searchEl.value.trim().toLowerCase() : "";
  const currentSelectedLabel = getSchoolDisplayLabel(selEl.value).toLowerCase();
  const q = rawQ && rawQ === currentSelectedLabel ? "" : rawQ;
  const excludeId = otherSelEl?.value || "";
  const matches = (state.schools || []).filter((s) => {
    if (excludeId && String(s.id) === String(excludeId)) return false;
    if (!q) return true;
    return (s.name || "").toLowerCase().includes(q) || (s.shortName || "").toLowerCase().includes(q);
  });

  const emptyOpt = !q
    ? `<button type="button" class="live-suggest-item muted" data-id="">-- รอผลสาย / ไม่ระบุ --</button>`
    : "";
  if (!matches.length) {
    listEl.innerHTML = `${emptyOpt}<div class="muted" style="padding:8px 12px;font-size:0.84rem;">ไม่พบโรงเรียนที่ค้นหา</div>`;
  } else {
    listEl.innerHTML =
      emptyOpt +
      matches
        .slice(0, 20)
        .map((s) => `<button type="button" class="live-suggest-item" data-id="${s.id}">${esc(getSchoolDisplayLabel(s.id))}</button>`)
        .join("");
  }

  listEl.querySelectorAll(".live-suggest-item").forEach((btn) => {
    const pick = (e) => {
      e.preventDefault();
      const chosenId = btn.dataset.id || "";
      selEl.value = chosenId;
      searchEl.value = getSchoolDisplayLabel(chosenId);
      renderMatchTeamSelects();
      listEl.classList.add("hidden");
      searchEl.blur();
    };
    btn.addEventListener("mousedown", pick);
    btn.addEventListener("click", pick);
  });
  listEl.classList.remove("hidden");
}

window.editMatch = (id) => {
  const m = state.matches.find((x) => x.id === id);
  if (!m) return;
  state.editingMatchId = id;
  document.querySelectorAll("#admMatchTypePills .pill-btn").forEach((b) => b.classList.toggle("active", b.dataset.type === "ALL"));
  if (document.getElementById("admMatchLevelFilter")) document.getElementById("admMatchLevelFilter").value = "ALL";
  if (document.getElementById("admMatchGenderFilter")) document.getElementById("admMatchGenderFilter").value = "ALL";
  populateAdmMatchSportOptions();
  document.getElementById("admMatchSport").value = m.sportId;
  refreshStageOptionsForSport(m.sportId);
  document.getElementById("admMatchDate").value = m.matchDate;
  document.getElementById("admMatchTime").value = m.matchTime;
  if (document.getElementById("admMatchApproxTime")) document.getElementById("admMatchApproxTime").value = m.approxTime || "";
  document.getElementById("admMatchVenue").value = m.venue || "";
  document.getElementById("admMatchStage").value = m.stage;
  updateTrackStageControls();
  if (m.matchType === "TRACK") {
    const lc = m.laneCount || (m.lanes || []).length || 6;
    if (document.getElementById("admTrackLaneCount")) document.getElementById("admTrackLaneCount").value = lc;
    if (document.getElementById("admTrackQualifyN")) document.getElementById("admTrackQualifyN").value = String(m.qualifyTopN || 3);
    initAdmTrackLanes(lc, m.lanes || []);
  } else {
    if (document.getElementById("admMatchSearchA")) document.getElementById("admMatchSearchA").value = "";
    if (document.getElementById("admMatchSearchB")) document.getElementById("admMatchSearchB").value = "";
    renderMatchTeamSelects();
    document.getElementById("admMatchTeamA").value = m.schoolAId || "";
    document.getElementById("admMatchTeamB").value = m.schoolBId || "";
    renderMatchTeamSelects();
    document.getElementById("admMatchPlaceA").value = m.placeholderA || "";
    document.getElementById("admMatchPlaceB").value = m.placeholderB || "";
  }
  document.getElementById("admMatchRef").value = m.refereeId || "";
  updateAdmMatchRefConflictHint();

  const titleLabel = m.matchType === "TRACK" ? `${getSport(m.sportId).name} - ${m.stage}` : `${teamLabel(m, "A")} vs ${teamLabel(m, "B")}`;
  document.getElementById("admMatchFormTitle").textContent = `✏️ แก้ไขการแข่งขัน (${titleLabel})`;
  document.getElementById("admMatchSubmitBtn").textContent = "💾 บันทึกการแก้ไข";
  document.getElementById("admMatchCancelEditBtn").classList.remove("hidden");
  const card = document.getElementById("admMatchFormCard");
  if (card) {
    card.style.border = "2px solid #f59e0b";
    card.style.background = "#fffbeb";
    card.scrollIntoView({ behavior: "smooth", block: "start" });
  } else {
    document.getElementById("admMatchFormTitle")?.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  showToast(`กำลังแก้ไข: ${titleLabel}`, "info");
};

function resetAdminMatchForm() {
  state.editingMatchId = null;
  document.getElementById("admMatchFormTitle").textContent = "➕ สร้างคู่การแข่งขันใหม่";
  document.getElementById("admMatchSubmitBtn").textContent = "เพิ่มคู่แข่งขัน";
  document.getElementById("admMatchCancelEditBtn").classList.add("hidden");
  const card = document.getElementById("admMatchFormCard");
  if (card) {
    card.style.border = "";
    card.style.background = "";
  }
  const keepLevel = document.getElementById("admMatchLevelFilter")?.value || "ALL";
  const keepGender = document.getElementById("admMatchGenderFilter")?.value || "ALL";
  const keepSport = document.getElementById("admMatchSport")?.value || "";
  const keepDate = document.getElementById("admMatchDate")?.value || "";
  const keepVenue = document.getElementById("admMatchVenue")?.value || "";
  const keepStage = document.getElementById("admMatchStage")?.value || "";
  const keepRef = document.getElementById("admMatchRef")?.value || "";

  document.getElementById("adminAddMatchForm").reset();

  if (document.getElementById("admMatchLevelFilter")) document.getElementById("admMatchLevelFilter").value = keepLevel;
  if (document.getElementById("admMatchGenderFilter")) document.getElementById("admMatchGenderFilter").value = keepGender;
  populateAdmMatchSportOptions();

  if (keepSport && document.getElementById("admMatchSport")) {
    document.getElementById("admMatchSport").value = keepSport;
    refreshStageOptionsForSport(keepSport);
  }
  if (keepDate && document.getElementById("admMatchDate")) document.getElementById("admMatchDate").value = keepDate;
  if (keepVenue && document.getElementById("admMatchVenue")) document.getElementById("admMatchVenue").value = keepVenue;
  if (keepStage && document.getElementById("admMatchStage")) {
    const stSel = document.getElementById("admMatchStage");
    if ([...stSel.options].some((o) => o.value === keepStage)) stSel.value = keepStage;
  }
  if (keepRef && document.getElementById("admMatchRef")) document.getElementById("admMatchRef").value = keepRef;

  clearMatchPairInputs();
}

function clearMatchPairInputs() {
  ["admMatchSearchA", "admMatchSearchB", "admMatchPlaceA", "admMatchPlaceB"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = "";
  });
  if (document.getElementById("admMatchTeamA")) document.getElementById("admMatchTeamA").value = "";
  if (document.getElementById("admMatchTeamB")) document.getElementById("admMatchTeamB").value = "";
  document.getElementById("admMatchSuggestA")?.classList.add("hidden");
  document.getElementById("admMatchSuggestB")?.classList.add("hidden");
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
  const m = input.value.trim().match(/(\d{1,2})[.:](\d{2})/);
  const curH = hour || (m ? m[1].padStart(2, "0") : "09");
  const curM = min || (m ? m[2] : "00");
  input.value = `${curH}.${curM} น.`;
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
  const sportId = document.getElementById("admMatchSport").value;
  const sp = getSport(sportId);
  const isTrack = sp?.sportType === "TRACK";

  const commonPayload = {
    sportId,
    matchDate: document.getElementById("admMatchDate").value,
    matchTime: document.getElementById("admMatchTime").value,
    approxTime: normalizeThaiTimeFormat(document.getElementById("admMatchApproxTime")?.value || ""),
    venue: document.getElementById("admMatchVenue").value.trim(),
    stage: document.getElementById("admMatchStage").value,
    refereeId: document.getElementById("admMatchRef").value || null,
  };

  if (isTrack) {
    syncAdmTrackLanesFromDOM();
    const lanes = (state.admTrackLanes || []).map((l) => ({ ...l }));
    const filledCount = lanes.filter((l) => l.schoolId || l.athleteName).length;
    const isFinalStage = (commonPayload.stage || "").includes("ชิงชนะเลิศ");
    if (filledCount < 2 && !isFinalStage) {
      return showToast("กรุณากำหนดโรงเรียนหรือนักกีฬาอย่างน้อย 2 ลู่วิ่ง", "error");
    }
    const trackPayload = {
      ...commonPayload,
      matchType: "TRACK",
      laneCount: lanes.length,
      qualifyTopN: Math.max(1, Math.min(8, Number(document.getElementById("admTrackQualifyN")?.value) || 3)),
      lanes,
      schoolAId: null,
      schoolBId: null,
      placeholderA: "",
      placeholderB: "",
    };
    try {
      if (state.editingMatchId) {
        await updateDoc(doc(db, "matches", state.editingMatchId), trackPayload);
        resetAdminMatchForm();
        showToast("บันทึกการแก้ไขรายการวิ่งเรียบร้อย", "success");
      } else {
        await addDoc(collection(db, "matches"), {
          ...trackPayload,
          scoreA: 0,
          scoreB: 0,
          periodInfo: "",
          notes: "",
          status: "UPCOMING",
          winnerSchoolId: null,
        });
        showToast("สร้างรอบการแข่งขันวิ่งเรียบร้อย", "success");
        incrementMatchOrderInput();
        const lc = Number(document.getElementById("admTrackLaneCount")?.value || 6);
        initAdmTrackLanes(lc, []);
      }
    } catch (err) {
      showToast(err.message, "error");
    }
    return;
  }

  const basePayload = {
    ...commonPayload,
    matchType: "TEAM",
    schoolAId: document.getElementById("admMatchTeamA").value || null,
    schoolBId: document.getElementById("admMatchTeamB").value || null,
    placeholderA: document.getElementById("admMatchPlaceA").value.trim(),
    placeholderB: document.getElementById("admMatchPlaceB").value.trim(),
  };
  if (basePayload.schoolAId && basePayload.schoolAId === basePayload.schoolBId) {
    return showToast("ไม่สามารถเลือกโรงเรียนเดียวกันทั้งฝั่ง A และฝั่ง B ได้", "error");
  }
  try {
    if (state.editingMatchId) {
      const oldMatch = state.matches.find((x) => x.id === state.editingMatchId);
      if (
        oldMatch &&
        oldMatch.status !== "UPCOMING" &&
        (oldMatch.schoolAId !== basePayload.schoolAId || oldMatch.schoolBId !== basePayload.schoolBId)
      ) {
        if (
          !confirm(
            "⚠️ แจ้งเตือน: คู่นี้เริ่มแข่งขันแล้วหรือจบการแข่งขันแล้ว\nการเปลี่ยนโรงเรียนในคู่นี้จะทำให้คะแนนและผลแพ้-ชนะเดิมย้ายไปอยู่กับโรงเรียนใหม่ทันที\n\nยืนยันบันทึกการแก้ไขหรือไม่?"
          )
        ) {
          return;
        }
      }
      await updateDoc(doc(db, "matches", state.editingMatchId), basePayload);
      resetAdminMatchForm();
      showToast("บันทึกการแก้ไขคู่แข่งขันเรียบร้อย", "success");
    } else {
      await addDoc(collection(db, "matches"), {
        ...basePayload,
        scoreA: 0,
        scoreB: 0,
        periodInfo: "",
        notes: "",
        status: "UPCOMING",
        winnerSchoolId: null,
      });
      showToast("สร้างคู่การแข่งขันเรียบร้อย", "success");
      incrementMatchOrderInput();
      clearMatchPairInputs();
    }
  } catch (err) {
    showToast(err.message, "error");
  }
});

// One-click Demo Sports Seed for Admin
document.getElementById("seedDemoBtn").addEventListener("click", async () => {
  try {
    if (state.sports.length === 0) {
      const sp1 = await addDoc(collection(db, "sports"), { name: "ฟุตบอล 7 คน", category: "ช่วงชั้นที่ 3 (ชาย)", scoreUnit: "ประตู", icon: "⚽", numGroups: 2 });
      await addDoc(collection(db, "sports"), { name: "วอลเลย์บอล", category: "ช่วงชั้นที่ 3 (หญิง)", scoreUnit: "เซ็ต", icon: "🏐", numGroups: 2 });
      await addDoc(collection(db, "sports"), { name: "บาสเกตบอล 5x5", category: "ช่วงชั้นที่ 2 (ชาย)", scoreUnit: "แต้ม", icon: "🏀", numGroups: 2 });
      await addDoc(collection(db, "matches"), {
        sportId: sp1.id, matchDate: "2026-12-01", matchTime: "09:00", venue: "สนามฟุตบอล 1",
        stage: "รอบรองชนะเลิศ (ไขว้สาย)", schoolAId: null, schoolBId: null,
        placeholderA: "ที่ 1 สาย A", placeholderB: "ที่ 2 สาย B",
        scoreA: 0, scoreB: 0, periodInfo: "", notes: "ไขว้สาย A1 พบ B2", status: "UPCOMING", winnerSchoolId: null, refereeId: null,
      });
    }
    showToast("สร้างข้อมูลกีฬาตัวอย่างเรียบร้อย!", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
});

// ==================== 6. CERTIFICATES (เกียรติบัตร) ====================
function getSchoolAwardForSport(schoolId, sportId) {
  const sp = getSport(sportId);
  const finished = state.matches.filter((m) => m.sportId === sportId && m.status === "FINISHED");
  if (sp?.sportType === "TRACK") {
    const finalMatch = finished.find((m) => (m.stage || "").includes("ชิงชนะเลิศ"));
    if (finalMatch) {
      const lane = (finalMatch.lanes || []).find((l) => l.schoolId === schoolId && (l.dqStatus || "OK") === "OK");
      if (lane?.rank === 1) return "🥇 รางวัลชนะเลิศ (ที่ 1)";
      if (lane?.rank === 2) return "🥈 รางวัลรองชนะเลิศอันดับ 1 (ที่ 2)";
      if (lane?.rank === 3) return "🥉 รางวัลรองชนะเลิศอันดับ 2 (ที่ 3)";
    }
    return "🎖️ เข้าร่วมการแข่งขัน";
  }
  const finalMatch = finished.find((m) => (m.stage || "").includes("ชิงชนะเลิศ"));
  if (finalMatch) {
    if (finalMatch.winnerSchoolId === schoolId) return "🥇 รางวัลชนะเลิศ (ที่ 1)";
    if (finalMatch.schoolAId === schoolId || finalMatch.schoolBId === schoolId) {
      return "🥈 รางวัลรองชนะเลิศอันดับ 1 (ที่ 2)";
    }
  }
  const thirdMatch = finished.find((m) => (m.stage || "").includes("อันดับ 3"));
  if (thirdMatch && thirdMatch.winnerSchoolId === schoolId) {
    return "🥉 รางวัลรองชนะเลิศอันดับ 2 (ที่ 3)";
  }
  if (!thirdMatch) {
    const semiLost = finished.find(
      (m) =>
        (m.stage || "").includes("รองชนะเลิศ") &&
        (m.schoolAId === schoolId || m.schoolBId === schoolId) &&
        m.winnerSchoolId &&
        m.winnerSchoolId !== schoolId
    );
    if (semiLost) return "🥉 รางวัลรองชนะเลิศอันดับ 2 (ที่ 3)";
  }
  return "🎖️ เข้าร่วมการแข่งขัน";
}

function getRefereeOfficiatedInfo(ref) {
  if (!ref) return { matchCount: 0, sportText: "การแข่งขันกีฬานักเรียน" };
  const finishedMatches = state.matches.filter(
    (m) => m.status === "FINISHED" && (m.refereeId === ref.id || m.activeRefereeId === ref.id || m.lastUpdatedById === ref.id)
  );
  const sportNames = [
    ...new Set(
      finishedMatches
        .map((m) => {
          const sp = getSport(m.sportId);
          return sp && sp.name !== "-" ? `${sp.name} (${sp.category})` : null;
        })
        .filter(Boolean)
    ),
  ];
  const sportText = sportNames.length
    ? sportNames.slice(0, 3).join(", ") + (sportNames.length > 3 ? " และอื่นๆ" : "")
    : ref.specialty || "ทุกชนิดกีฬา";
  return { matchCount: finishedMatches.length, sportText };
}

function getCertFontCss(fontKey) {
  const map = {
    Sarabun: '"Sarabun", sans-serif',
    Prompt: '"Prompt", sans-serif',
    Kanit: '"Kanit", sans-serif',
    Charm: '"Charm", "Sarabun", serif',
    DEFAULT: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans Thai", Roboto, sans-serif',
  };
  return map[fontKey] || map.Sarabun;
}

function formatOfficialPhakdiAward(rawAward) {
  let s = String(rawAward || "").replace(/[🥇🥈🥉🏆🎖️🏅👨‍🏫🧑‍⚖️]/g, "").replace(/\(\s*ที่\s*\d+\s*\)/g, "").trim();
  if (!s || s === "-") return "ได้รับรางวัลชนะเลิศ";
  if (s.includes("เข้าร่วม")) return "เข้าร่วมการแข่งขัน";
  if (s.includes("ปฏิบัติหน้าที่") || s.startsWith("ครูผู้ฝึกสอน") || s.startsWith("กรรมการผู้ตัดสิน")) return s;
  if (!s.startsWith("ได้รับ")) s = `ได้รับ${s}`;
  return s;
}

function formatOfficialPhakdiSportLine(rawSportText, spPrefix = "การแข่งขันกีฬา") {
  const txt = String(rawSportText || "").trim();
  if (!txt || txt === "-") return "-";
  if (txt.startsWith("ครูผู้ฝึกสอน")) return txt;
  const prefix = spPrefix || "การแข่งขันกีฬา";
  const m = txt.match(/^(.+?)\s*\((.+)\)$/);
  if (!m) {
    return txt.startsWith(prefix) ? txt : `${prefix} ${txt}`;
  }
  const spName = m[1].trim();
  const cat = m[2].trim();
  const lv = extractSportLevel(cat);
  let genderTxt = "";
  if (cat.includes("ชาย") && cat.includes("หญิง")) genderTxt = "ผสม";
  else if (cat.includes("ผสม") || cat.includes("รวม") || cat.includes("ทั่วไป")) genderTxt = "ผสม";
  else if (cat.includes("ชาย")) genderTxt = "ชาย";
  else if (cat.includes("หญิง")) genderTxt = "หญิง";
  const parts = [`${prefix} ${spName}`];
  if (genderTxt) parts.push(`ประเภท${genderTxt}`);
  if (lv) parts.push(lv);
  else if (!genderTxt && cat) parts.push(cat);
  return parts.join(" ");
}

function getSchoolCoachAwardForSport(schoolId, sportId) {
  const raw = getSchoolAwardForSport(schoolId, sportId);
  if (!raw || raw.includes("เข้าร่วม")) return "👨‍🏫 ครูผู้ฝึกสอน";
  return raw;
}

function buildCoachCertSportLine(sp, schoolName) {
  const spName = (sp?.name || "").trim();
  const cat = (sp?.category || "").trim();
  const lv = extractSportLevel(cat);
  let genderTxt = "";
  if (cat.includes("ชาย") && cat.includes("หญิง")) genderTxt = "ผสม";
  else if (cat.includes("ผสม") || cat.includes("รวม") || cat.includes("ทั่วไป")) genderTxt = "ผสม";
  else if (cat.includes("ชาย")) genderTxt = "ชาย";
  else if (cat.includes("หญิง")) genderTxt = "หญิง";
  const parts = [`ครูผู้ฝึกสอน ${spName}`];
  if (genderTxt) parts.push(`ประเภท${genderTxt}`);
  if (lv) parts.push(lv);
  else if (!genderTxt && cat) parts.push(cat);
  if (schoolName) parts.push(schoolName);
  return parts.join(" ");
}

function getActiveCertCoachEntries(schoolId) {
  if (!schoolId) return [];
  const coords = (state.sportCoordinators || []).filter((c) => c.schoolId === schoolId && (c.name || "").trim());
  const sortedSports = sortSportsList(state.sports || []);
  const participatedSportIds = new Set();
  (state.matches || []).forEach((m) => {
    if (m.schoolAId === schoolId || m.schoolBId === schoolId) participatedSportIds.add(m.sportId);
    else if (m.matchType === "TRACK" && Array.isArray(m.lanes) && m.lanes.some((l) => l.schoolId === schoolId)) {
      participatedSportIds.add(m.sportId);
    }
  });
  getActiveCertAthletes().forEach((a) => {
    if (a.sportId) participatedSportIds.add(a.sportId);
  });

  const entries = [];
  const seen = new Set();
  for (const c of coords) {
    const matched = sortedSports.filter((sp) => doesSportCoordMatchSport(c, sp.id));
    const activeMatched = matched.filter((sp) => participatedSportIds.has(sp.id));
    const finalSports = activeMatched.length ? activeMatched : matched;
    for (const sp of finalSports) {
      const key = `${c.name.trim().toLowerCase()}::${sp.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        coordId: c.id,
        name: c.name.trim(),
        sportId: sp.id,
        sport: sp,
        award: getSchoolCoachAwardForSport(schoolId, sp.id),
      });
    }
  }
  return entries;
}

function getCertSheetStyleString(cfg) {
  const mode = cfg.mode || "OFFICIAL_PHAKDI";
  const scale = Math.max(75, Math.min(130, Number(cfg.font_scale ?? 100))) / 100;
  const gapScale = Math.max(50, Math.min(150, Number(cfg.row_spacing ?? 100))) / 100;
  const fontCss = getCertFontCss(cfg.font_family || "Sarabun");
  const bgPart = mode === "CUSTOM_BG" && cfg.bg_data ? `background-image:url(${cfg.bg_data});` : "";
  return `${bgPart}--cert-scale:${scale};--cert-gap-scale:${gapScale};--cert-font:${fontCss};`;
}

function buildCertSignatureHtml(cfg) {
  const show = cfg.show_sig !== false;
  if (!show || !cfg.sig_data) return "";
  const w = Math.max(70, Math.min(260, Number(cfg.sig_width ?? 150)));
  const offY = Number(cfg.sig_offset_y ?? 0);
  return `<img class="cert-sign-img" src="${cfg.sig_data}" alt="ลายเซ็น" style="width:${w}px;transform:translateY(${offY}px);" />`;
}

function getActiveCertSchoolId() {
  if (state.userProfile?.role === "admin") {
    if (state.adminCertSchoolId && state.schools.some((s) => s.id === state.adminCertSchoolId)) {
      return state.adminCertSchoolId;
    }
    return state.schools[0]?.id || null;
  }
  return state.user?.uid || null;
}

function getActiveCertAthletes() {
  const scId = getActiveCertSchoolId();
  if (!scId) return [];
  if (state.userProfile?.role === "admin") {
    return (state.allAthletes || []).filter((a) => a.schoolId === scId);
  }
  return state.ownAthletes || [];
}

window.setAdminCertMode = (mode) => {
  state.adminCertMode = mode === "school" ? "school" : "referee";
  document.getElementById("certAdminModeRefBtn")?.classList.toggle("active", state.adminCertMode === "referee");
  document.getElementById("certAdminModeSchoolBtn")?.classList.toggle("active", state.adminCertMode === "school");
  populateCertOptions();
};

window.setSchoolCertTarget = (target) => {
  state.schoolCertTarget = target === "coach" ? "coach" : "athlete";
  document.getElementById("certTargetAthleteBtn")?.classList.toggle("active", state.schoolCertTarget === "athlete");
  document.getElementById("certTargetCoachBtn")?.classList.toggle("active", state.schoolCertTarget === "coach");
  document.getElementById("certAthleteSection")?.classList.toggle("hidden", state.schoolCertTarget !== "athlete");
  document.getElementById("certCoachSection")?.classList.toggle("hidden", state.schoolCertTarget !== "coach");
  populateCertOptions();
};

function syncCoachCertPreviewFromInputs() {
  const activeSchoolId = getActiveCertSchoolId();
  const sc = activeSchoolId ? getSchool(activeSchoolId) : null;
  const scName = sc ? sc.name : state.userProfile?.name || state.user?.email || "";
  const nameVal = (document.getElementById("certCoachCustomName")?.value || "").trim();
  const sportId = document.getElementById("certCoachCustomSport")?.value || "";
  const sp = sportId ? getSport(sportId) : null;
  const award = activeSchoolId && sportId ? getSchoolCoachAwardForSport(activeSchoolId, sportId) : "👨‍🏫 ครูผู้ฝึกสอน";
  const awInp = document.getElementById("certCoachCustomAward");
  if (awInp) awInp.value = award;
  state.certPreviewData = {
    recipient: nameVal || "กรุณาเลือกหรือกรอกชื่อครูผู้ฝึกสอน",
    school: scName,
    award,
    sport: sp ? buildCoachCertSportLine(sp, scName) : `ครูผู้ฝึกสอน ${scName}`,
  };
  updateCertPreview(false);
}

window.updateCoachCertSelectedCount = () => {
  const count = document.querySelectorAll(".cert-coach-chk:checked").length;
  const el = document.getElementById("certCoachSelectedCount");
  if (el) el.textContent = count;
};

window.selectCoachForCert = (idx) => {
  const activeSchoolId = getActiveCertSchoolId();
  const entries = getActiveCertCoachEntries(activeSchoolId);
  const item = entries[idx];
  if (!item) return;
  const nameEl = document.getElementById("certCoachCustomName");
  const spEl = document.getElementById("certCoachCustomSport");
  if (nameEl) nameEl.value = item.name;
  if (spEl && [...spEl.options].some((o) => o.value === item.sportId)) spEl.value = item.sportId;
  syncCoachCertPreviewFromInputs();
};

function populateCertOptions() {
  const gate = document.getElementById("certAuthGate");
  const schoolControls = document.getElementById("certSchoolControls");
  const refControls = document.getElementById("certRefControls");
  const adminRefControls = document.getElementById("certAdminRefControls");
  const adminModeTabs = document.getElementById("certAdminModeTabs");
  const adminSchoolPicker = document.getElementById("certAdminSchoolPickerBox");
  const pdfGuide = document.getElementById("certPdfGuideBox");
  const titleEl = document.querySelector("#certificatePreview .cert-title");
  if (!gate || !schoolControls) return;

  const role = state.userProfile?.role;
  gate.classList.add("hidden");
  schoolControls.classList.add("hidden");
  refControls?.classList.add("hidden");
  adminRefControls?.classList.add("hidden");
  adminModeTabs?.classList.add("hidden");
  adminSchoolPicker?.classList.add("hidden");
  pdfGuide?.classList.toggle("hidden", !["school", "referee", "admin"].includes(role));

  if (role === "referee") {
    refControls?.classList.remove("hidden");
    if (titleEl) titleEl.textContent = "เกียรติบัตร";
    const refObj = getReferee(state.user.uid) || { id: state.user.uid, name: state.userProfile.name || state.user.email, specialty: "" };
    const info = getRefereeOfficiatedInfo(refObj);
    document.getElementById("certRefSelfTitle").textContent = refObj.name;
    document.getElementById("certRefSelfStats").textContent =
      info.matchCount > 0
        ? `✅ ปฏิบัติหน้าที่ตัดสินเสร็จสิ้นแล้ว ${info.matchCount} คู่`
        : `ℹ️ พร้อมออกเกียรติบัตรสำหรับคณะกรรมการตัดสิน`;
    document.getElementById("certRefSelfName").value = refObj.name;
    document.getElementById("certRefSelfRole").value = "คณะกรรมการตัดสินการแข่งขัน";
    document.getElementById("certRefSelfSport").value = info.sportText;
    document.getElementById("certRefSelfAward").value = "🎖️ กรรมการผู้ตัดสิน";
    state.certPreviewData = {
      recipient: refObj.name,
      school: "คณะกรรมการตัดสินการแข่งขัน",
      award: "🎖️ กรรมการผู้ตัดสิน",
      sport: "",
    };
    updateCertPreview(false);
    return;
  }

  if (role === "admin") {
    adminModeTabs?.classList.remove("hidden");
    const mode = state.adminCertMode === "school" ? "school" : "referee";
    document.getElementById("certAdminModeRefBtn")?.classList.toggle("active", mode === "referee");
    document.getElementById("certAdminModeSchoolBtn")?.classList.toggle("active", mode === "school");
    if (mode === "referee") {
      adminRefControls?.classList.remove("hidden");
      if (titleEl) titleEl.textContent = "เกียรติบัตร";
      const tbody = document.getElementById("certAdminRefList");
      if (tbody) {
        tbody.innerHTML = state.referees.length
          ? state.referees
              .map((r) => {
                const info = getRefereeOfficiatedInfo(r);
                return `
            <tr>
              <td><input type="checkbox" class="cert-admin-ref-chk" data-id="${esc(r.id)}" onchange="updateAdminRefCertSelectedCount()" /></td>
              <td><strong>${esc(r.name)}</strong></td>
              <td>${esc(r.specialty || "-")}</td>
              <td><span class="badge">${info.matchCount} คู่</span></td>
              <td><button type="button" class="btn btn-outline btn-sm" onclick="selectRefForCert('${esc(r.id)}')">ดู</button></td>
            </tr>`;
              })
              .join("")
          : `<tr><td colspan="5" class="empty-state">ยังไม่มีรายชื่อกรรมการ</td></tr>`;
      }
      const selAll = document.getElementById("certAdminRefSelectAllChk");
      if (selAll) selAll.checked = false;
      updateAdminRefCertSelectedCount();
      if (state.referees.length > 0) {
        const curName = document.getElementById("certAdminRefSelectedName")?.value;
        const existing = state.referees.find((r) => r.name === curName) || state.referees[0];
        selectRefForCert(existing.id);
      } else {
        state.certPreviewData = null;
        updateCertPreview(true);
      }
      return;
    }
    // Admin school-print mode falls through to schoolControls below
  }

  if (role !== "school" && role !== "admin") {
    gate.classList.remove("hidden");
    if (titleEl) titleEl.textContent = "เกียรติบัตร (ตัวอย่าง)";
    state.certPreviewData = null;
    updateCertPreview(true);
    return;
  }

  schoolControls.classList.remove("hidden");
  state.certPreviewData = null;
  if (titleEl) titleEl.textContent = "เกียรติบัตร";
  if (role === "admin" && adminSchoolPicker) {
    adminSchoolPicker.classList.remove("hidden");
    const pickerSel = document.getElementById("certAdminSchoolSelect");
    if (pickerSel) {
      const activeId = getActiveCertSchoolId();
      pickerSel.innerHTML = state.schools.length
        ? state.schools.map((s) => `<option value="${esc(s.id)}">${esc(s.shortName)} — ${esc(s.name)}</option>`).join("")
        : `<option value="">ยังไม่มีโรงเรียนในระบบ</option>`;
      if (activeId) pickerSel.value = activeId;
    }
  }
  const activeSchoolId = getActiveCertSchoolId();
  const sc = activeSchoolId ? getSchool(activeSchoolId) : null;
  const scName = sc ? sc.name : state.userProfile.name || state.user.email;
  document.getElementById("certSchoolTitle").textContent = sc ? sc.shortName : scName;
  document.getElementById("certSchoolName").value = scName;

  const certTarget = state.schoolCertTarget === "coach" ? "coach" : "athlete";
  document.getElementById("certTargetAthleteBtn")?.classList.toggle("active", certTarget === "athlete");
  document.getElementById("certTargetCoachBtn")?.classList.toggle("active", certTarget === "coach");
  document.getElementById("certAthleteSection")?.classList.toggle("hidden", certTarget !== "athlete");
  document.getElementById("certCoachSection")?.classList.toggle("hidden", certTarget !== "coach");

  const sortedSportsAll = sortSportsList(state.sports || []);

  if (certTarget === "coach") {
    const coachEntries = getActiveCertCoachEntries(activeSchoolId);
    const coachSpFilter = document.getElementById("certCoachFilterSport");
    if (coachSpFilter) {
      const prevCF = coachSpFilter.value || "ALL";
      coachSpFilter.innerHTML =
        `<option value="ALL">ทุกชนิดกีฬา (${coachEntries.length} รายการ)</option>` +
        sortedSportsAll.map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`).join("");
      if ([...coachSpFilter.options].some((o) => o.value === prevCF)) coachSpFilter.value = prevCF;
    }
    const customSpSel = document.getElementById("certCoachCustomSport");
    if (customSpSel) {
      const prevCS = customSpSel.value || "";
      customSpSel.innerHTML = sortedSportsAll.length
        ? sortedSportsAll.map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)})</option>`).join("")
        : `<option value="">ยังไม่มีชนิดกีฬา</option>`;
      if (prevCS && [...customSpSel.options].some((o) => o.value === prevCS)) customSpSel.value = prevCS;
    }

    const activeCoachFilter = coachSpFilter?.value || "ALL";
    const visibleCoaches = coachEntries
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => activeCoachFilter === "ALL" || item.sportId === activeCoachFilter);

    const coachTbody = document.getElementById("certCoachList");
    if (coachTbody) {
      coachTbody.innerHTML = visibleCoaches.length
        ? visibleCoaches
            .map(
              ({ item, idx }) => `
        <tr>
          <td><input type="checkbox" class="cert-coach-chk" data-idx="${idx}" onchange="updateCoachCertSelectedCount()" /></td>
          <td><strong>${esc(item.name)}</strong></td>
          <td>${esc(item.sport.icon)} ${esc(item.sport.name)} <div class="muted" style="font-size:0.74rem;">${esc(item.sport.category || "")}</div></td>
          <td><span class="badge">${esc(item.award)}</span></td>
          <td><button type="button" class="btn btn-outline btn-sm" onclick="selectCoachForCert(${idx})">ดู</button></td>
        </tr>`
            )
            .join("")
        : `<tr><td colspan="5" class="empty-state">ยังไม่มีรายชื่อครูผู้ฝึกสอนในระบบ (สามารถพิมพ์ชื่อในช่องด้านล่างเพื่อออกเกียรติบัตรได้ทันที)</td></tr>`;
    }
    if (document.getElementById("certCoachSelectAllChk")) document.getElementById("certCoachSelectAllChk").checked = false;
    updateCoachCertSelectedCount();

    const curCoachName = (document.getElementById("certCoachCustomName")?.value || "").trim();
    if (visibleCoaches.length > 0 && !curCoachName) {
      selectCoachForCert(visibleCoaches[0].idx);
    } else {
      syncCoachCertPreviewFromInputs();
    }
    return;
  }

  const athList = getActiveCertAthletes();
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
    .filter(({ a }) => activeSportFilter === "ALL" || a.sportId === activeSportFilter);

  const tbody = document.getElementById("certAthleteList");
  tbody.innerHTML = visibleAthletes.length
    ? visibleAthletes
        .map(({ a, idx }) => {
          const sp = getSport(a.sportId);
          const award = getSchoolAwardForSport(activeSchoolId, a.sportId);
          return `
      <tr>
        <td><input type="checkbox" class="cert-ath-chk" data-idx="${idx}" onchange="updateCertSelectedCount()" /></td>
        <td><strong>${esc(a.fullName)}</strong></td>
        <td>${esc(sp.icon)} ${esc(sp.name)}</td>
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
    if (!athList.some((a) => a.fullName === currentRec)) {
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
document.getElementById("certCoachFilterSport")?.addEventListener("change", populateCertOptions);
document.getElementById("certCoachSelectAllChk")?.addEventListener("change", (e) => {
  document.querySelectorAll(".cert-coach-chk").forEach((chk) => { chk.checked = e.target.checked; });
  updateCoachCertSelectedCount();
});
document.getElementById("certCoachCustomName")?.addEventListener("input", syncCoachCertPreviewFromInputs);
document.getElementById("certCoachCustomSport")?.addEventListener("change", syncCoachCertPreviewFromInputs);
document.getElementById("certCoachBatchPrintBtn")?.addEventListener("click", () => {
  if (!["school", "admin"].includes(state.userProfile?.role)) return;
  const checked = [...document.querySelectorAll(".cert-coach-chk:checked")];
  if (!checked.length) return showToast("กรุณาติ๊กเลือกครูผู้ฝึกสอนอย่างน้อย 1 รายการ (หรือติ๊กเลือกทั้งหมดด้านบน)", "error");

  const activeSchoolId = getActiveCertSchoolId();
  const entries = getActiveCertCoachEntries(activeSchoolId);
  const sc = activeSchoolId ? getSchool(activeSchoolId) : null;
  const scName = sc ? sc.name : state.userProfile.name || state.user.email;
  const scShort = sc ? sc.shortName : scName;
  const container = document.getElementById("certBatchPrintContainer");
  const cfg = state.certConfig || {};

  container.innerHTML = checked
    .map((chk) => {
      const item = entries[Number(chk.dataset.idx)];
      if (!item) return "";
      return buildCertBatchItemHtml(cfg, {
        recipient: item.name,
        school: scName,
        award: item.award,
        sportText: buildCoachCertSportLine(item.sport, scName),
      });
    })
    .join("");

  document.title = `เกียรติบัตรครูผู้ฝึกสอน_${sanitizePdfFileName(scShort)}`;
  document.body.classList.add("batch-printing");
  window.print();
});
document.getElementById("certAdminSchoolSelect")?.addEventListener("change", (e) => {
  state.adminCertSchoolId = e.target.value || null;
  if (document.getElementById("certCoachCustomName")) document.getElementById("certCoachCustomName").value = "";
  populateCertOptions();
});
document.getElementById("certSelectAllChk")?.addEventListener("change", (e) => {
  document.querySelectorAll(".cert-ath-chk").forEach((chk) => { chk.checked = e.target.checked; });
  updateCertSelectedCount();
});

const DEFAULT_DOC_TITLE = document.title;
function sanitizePdfFileName(str) {
  return String(str || "เกียรติบัตร")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 80);
}

window.printSingleCert = () => {
  const rec = document.getElementById("prevCertRecipient")?.textContent?.trim() || "";
  document.title = rec && rec !== "-" ? `เกียรติบัตร_${sanitizePdfFileName(rec)}` : "เกียรติบัตร";
  document.body.classList.remove("batch-printing");
  window.print();
};

function buildCertBatchItemHtml(cfg, { recipient, school, award, sportText }) {
  const mode = cfg.mode || "OFFICIAL_PHAKDI";
  const modeClass =
    mode === "OFFICIAL_PHAKDI"
      ? "official-phakdi"
      : mode === "CUSTOM_BG"
      ? "custom-bg"
      : mode === "PRINT_ONLY"
      ? "print-only"
      : "";
  const singleLineClass = cfg.single_line !== false ? "is-single-line" : "";
  const styleAttr = getCertSheetStyleString(cfg);
  const offset = Number(cfg.offset_y || 0);
  const hideHeader = !!cfg.hide_header;
  const titleTxt = cfg.title_text !== undefined ? cfg.title_text : "เกียรติบัตร";
  const subTxt = cfg.subtitle_text !== undefined ? cfg.subtitle_text : "ขอมอบเกียรติบัตรฉบับนี้ให้ไว้เพื่อแสดงว่า";
  const spPrefix = cfg.sport_prefix !== undefined ? cfg.sport_prefix : "การแข่งขันกีฬา";
  const dtPrefix = cfg.date_prefix !== undefined ? cfg.date_prefix : "ให้ไว้ ณ วันที่";
  const ev = cfg.event_name !== undefined ? cfg.event_name : "การแข่งขันกีฬานักเรียน ประจำปีการศึกษา 2569";
  const dt = cfg.cert_date !== undefined ? cfg.cert_date : "27 พฤศจิกายน 2569";
  const sg = cfg.signer_name !== undefined ? cfg.signer_name : "ประธานคณะกรรมการจัดการแข่งขัน";
  const sgTitle = cfg.signer_title || "";
  const sigHtml = buildCertSignatureHtml(cfg);
  const displayAward = mode === "OFFICIAL_PHAKDI" ? formatOfficialPhakdiAward(award) : award;
  const awardShortClass = mode === "OFFICIAL_PHAKDI" && (displayAward === "กรรมการผู้ตัดสิน" || displayAward === "ครูผู้ฝึกสอน") ? "is-award-short" : "";
  const sportLine = sportText
    ? mode === "OFFICIAL_PHAKDI"
      ? formatOfficialPhakdiSportLine(sportText, spPrefix)
      : spPrefix
      ? `${spPrefix} ${sportText}`
      : sportText
    : "";
  const dateLine = dt ? (dtPrefix ? `${dtPrefix} ${dt}` : dt) : "";
  return `
    <div class="certificate-sheet ${modeClass} ${singleLineClass}" style="${styleAttr}">
      <div style="transform:translateY(${offset}px)">
        ${hideHeader ? "" : `<div class="cert-emblem">🏆</div>${titleTxt ? `<div class="cert-title">${esc(titleTxt)}</div>` : ""}${subTxt ? `<div class="cert-subtitle">${esc(subTxt)}</div>` : ""}`}
        <div class="cert-recipient">${esc(recipient)}</div>
        <div class="cert-school">${esc(school)}</div>
        <div class="cert-award-box ${awardShortClass}">${esc(displayAward)}</div>
        <div class="cert-detail cert-sport-line">${esc(sportLine)}</div>
        ${ev ? `<div class="cert-detail cert-event-line">${esc(ev)}</div>` : ""}
        <div class="cert-date">${esc(dateLine)}</div>
        <div class="cert-sign">${sigHtml}<div class="cert-sign-line">${esc(sg)}</div>${sgTitle ? `<div class="muted" style="font-size:0.84em;margin-top:2px;">${esc(sgTitle)}</div>` : ""}</div>
      </div>
    </div>`;
}

document.getElementById("certBatchPrintBtn")?.addEventListener("click", () => {
  if (!["school", "admin"].includes(state.userProfile?.role)) return;
  const checked = [...document.querySelectorAll(".cert-ath-chk:checked")];
  if (!checked.length) return showToast("กรุณาติ๊กเลือกนักกีฬาอย่างน้อย 1 คน (หรือติ๊กเลือกทั้งหมดด้านบน)", "error");

  const activeSchoolId = getActiveCertSchoolId();
  const athList = getActiveCertAthletes();
  const sc = activeSchoolId ? getSchool(activeSchoolId) : null;
  const scName = sc ? sc.name : state.userProfile.name || state.user.email;
  const scShort = sc ? sc.shortName : scName;
  const container = document.getElementById("certBatchPrintContainer");
  const cfg = state.certConfig || {};

  container.innerHTML = checked
    .map((chk) => {
      const a = athList[Number(chk.dataset.idx)];
      if (!a) return "";
      const sp = getSport(a.sportId);
      const award = getSchoolAwardForSport(activeSchoolId, a.sportId);
      return buildCertBatchItemHtml(cfg, {
        recipient: a.fullName,
        school: scName,
        award,
        sportText: `${sp.name} (${sp.category})`,
      });
    })
    .join("");

  const spFilterEl = document.getElementById("certFilterSport");
  const spNameTag = spFilterEl && spFilterEl.value !== "ALL" ? `_${spFilterEl.options[spFilterEl.selectedIndex]?.text || ""}` : "";
  document.title = `เกียรติบัตร_${sanitizePdfFileName(scShort + spNameTag)}`;
  document.body.classList.add("batch-printing");
  window.print();
});

window.addEventListener("afterprint", () => {
  document.title = DEFAULT_DOC_TITLE;
  document.body.classList.remove("batch-printing");
  document.body.classList.remove("printing-official-report");
  document.body.classList.remove("printing-checkin-report");
  document.getElementById("checkinPrintPageStyle")?.remove();
});

window.updateAdminRefCertSelectedCount = () => {
  const count = document.querySelectorAll(".cert-admin-ref-chk:checked").length;
  const el = document.getElementById("certAdminRefSelectedCount");
  if (el) el.textContent = count;
};

document.getElementById("certAdminRefSelectAllChk")?.addEventListener("change", (e) => {
  document.querySelectorAll(".cert-admin-ref-chk").forEach((chk) => { chk.checked = e.target.checked; });
  updateAdminRefCertSelectedCount();
});

window.selectRefForCert = (refId) => {
  const r = getReferee(refId);
  if (!r) return;
  const info = getRefereeOfficiatedInfo(r);
  const nameInput = document.getElementById("certAdminRefSelectedName");
  if (nameInput) nameInput.value = r.name;
  state.certPreviewData = {
    recipient: r.name,
    school: "คณะกรรมการตัดสินการแข่งขัน",
    award: "🎖️ กรรมการผู้ตัดสิน",
    sport: "",
  };
  updateCertPreview(false);
};

document.getElementById("certAdminRefBatchPrintBtn")?.addEventListener("click", () => {
  if (state.userProfile?.role !== "admin") return;
  const checked = [...document.querySelectorAll(".cert-admin-ref-chk:checked")];
  if (!checked.length) return showToast("กรุณาติ๊กเลือกกรรมการอย่างน้อย 1 คน", "error");

  const container = document.getElementById("certBatchPrintContainer");
  const cfg = state.certConfig || {};

  container.innerHTML = checked
    .map((chk) => {
      const r = getReferee(chk.dataset.id);
      if (!r) return "";
      const info = getRefereeOfficiatedInfo(r);
      return buildCertBatchItemHtml(cfg, {
        recipient: r.name,
        school: "คณะกรรมการตัดสินการแข่งขัน",
        award: "🎖️ กรรมการผู้ตัดสิน",
        sportText: "",
      });
    })
    .join("");

  document.title = "เกียรติบัตร_คณะกรรมการตัดสิน";
  document.body.classList.add("batch-printing");
  window.print();
});

window.selectAthleteForCert = (idx) => {
  const athList = getActiveCertAthletes();
  const activeSchoolId = getActiveCertSchoolId();
  const a = athList[idx];
  if (!a || !activeSchoolId) return;
  const sp = getSport(a.sportId);
  document.getElementById("certRecipient").value = a.fullName;
  document.getElementById("certSportDisplay").value = `${sp.name} (${sp.category})`;
  document.getElementById("certAward").value = getSchoolAwardForSport(activeSchoolId, a.sportId);
  state.certPreviewData = null;
  updateCertPreview(false);
};

function updateCertPreview(isSample = !["school", "referee", "admin"].includes(state.userProfile?.role)) {
  const cfg = state.certConfig || {};
  const titleTxt = cfg.title_text !== undefined ? cfg.title_text : "เกียรติบัตร";
  const subTxt = cfg.subtitle_text !== undefined ? cfg.subtitle_text : "ขอมอบเกียรติบัตรฉบับนี้ให้ไว้เพื่อแสดงว่า";
  const spPrefix = cfg.sport_prefix !== undefined ? cfg.sport_prefix : "การแข่งขันกีฬา";
  const dtPrefix = cfg.date_prefix !== undefined ? cfg.date_prefix : "ให้ไว้ ณ วันที่";
  const ev = cfg.event_name !== undefined ? cfg.event_name : document.getElementById("certEvent")?.value || "การแข่งขันกีฬานักเรียน ประจำปีการศึกษา 2569";
  const dt = cfg.cert_date !== undefined ? cfg.cert_date : document.getElementById("certDate")?.value || "27 พฤศจิกายน 2569";
  const sg = cfg.signer_name !== undefined ? cfg.signer_name : document.getElementById("certSigner")?.value || "ประธานคณะกรรมการจัดการแข่งขัน";
  const sgTitle = cfg.signer_title || "";

  if (document.getElementById("certTitleEl")) document.getElementById("certTitleEl").textContent = isSample ? `${titleTxt || "เกียรติบัตร"} (ตัวอย่าง)` : titleTxt;
  if (document.getElementById("certSubtitleEl")) document.getElementById("certSubtitleEl").textContent = subTxt;
  if (document.getElementById("prevCertEvent")) document.getElementById("prevCertEvent").textContent = ev || "";
  if (document.getElementById("prevCertDate")) document.getElementById("prevCertDate").textContent = dt ? (dtPrefix ? `${dtPrefix} ${dt}` : dt) : "";
  if (document.getElementById("prevCertSigner")) document.getElementById("prevCertSigner").textContent = sg || "-";
  if (document.getElementById("prevCertSignerTitle")) document.getElementById("prevCertSignerTitle").textContent = sgTitle;

  const isOfficial = (cfg.mode || "OFFICIAL_PHAKDI") === "OFFICIAL_PHAKDI";
  if (isSample) {
    document.getElementById("prevCertRecipient").textContent = "เด็กชายพัฒนา สามัคคี";
    document.getElementById("prevCertSchool").textContent = "โรงเรียนตัวอย่าง";
    const sampleAwardEl = document.getElementById("prevCertAward");
    sampleAwardEl.textContent = isOfficial ? "ได้รับรางวัลชนะเลิศ" : "รางวัลชนะเลิศ (ที่ 1)";
    sampleAwardEl.classList.remove("is-award-short");
    document.getElementById("prevCertSport").textContent = isOfficial
      ? formatOfficialPhakdiSportLine("ฟุตบอล 7 คน (ช่วงชั้นที่ 3 ชาย)", spPrefix)
      : spPrefix
      ? `${spPrefix} ฟุตบอล 7 คน (ช่วงชั้นที่ 3 - ชาย)`
      : "ฟุตบอล 7 คน (ช่วงชั้นที่ 3 - ชาย)";
    return;
  }
  const d = state.certPreviewData;
  const rec = d ? d.recipient : document.getElementById("certRecipient")?.value || "";
  const sc = d ? d.school : document.getElementById("certSchoolName")?.value || "";
  const sp = d ? d.sport : document.getElementById("certSportDisplay")?.value || "";
  const aw = d ? d.award : document.getElementById("certAward")?.value || "";

  document.getElementById("prevCertRecipient").textContent = rec || "-";
  document.getElementById("prevCertSchool").textContent = sc || "-";
  const formattedAward = isOfficial ? formatOfficialPhakdiAward(aw) : aw || "-";
  const prevAwardEl = document.getElementById("prevCertAward");
  prevAwardEl.textContent = formattedAward;
  prevAwardEl.classList.toggle("is-award-short", isOfficial && (formattedAward === "กรรมการผู้ตัดสิน" || formattedAward === "ครูผู้ฝึกสอน"));
  document.getElementById("prevCertSport").textContent = sp
    ? isOfficial
      ? formatOfficialPhakdiSportLine(sp, spPrefix)
      : spPrefix
      ? `${spPrefix} ${sp}`
      : sp
    : "";
}

["certSportSelect", "certAward"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", () => updateCertPreview(false));
});

function syncAdminCertFormFromConfig() {
  const cfg = state.certConfig || {};
  if (document.getElementById("certTemplateMode")) document.getElementById("certTemplateMode").value = cfg.mode || "OFFICIAL_PHAKDI";
  if (document.getElementById("certOffsetY")) document.getElementById("certOffsetY").value = cfg.offset_y ?? 0;
  if (document.getElementById("certHideStaticHeader")) document.getElementById("certHideStaticHeader").checked = !!cfg.hide_header;
  if (document.getElementById("certFontFamily")) document.getElementById("certFontFamily").value = cfg.font_family || "Sarabun";
  if (document.getElementById("certSingleLine")) document.getElementById("certSingleLine").checked = cfg.single_line !== false;
  if (document.getElementById("certFontScale")) document.getElementById("certFontScale").value = cfg.font_scale ?? 100;
  if (document.getElementById("certFontScaleVal")) document.getElementById("certFontScaleVal").textContent = cfg.font_scale ?? 100;
  if (document.getElementById("certRowSpacing")) document.getElementById("certRowSpacing").value = cfg.row_spacing ?? 100;
  if (document.getElementById("certRowSpacingVal")) document.getElementById("certRowSpacingVal").textContent = cfg.row_spacing ?? 100;
  if (document.getElementById("certShowSig")) document.getElementById("certShowSig").checked = cfg.show_sig !== false;
  if (document.getElementById("certSigWidth")) document.getElementById("certSigWidth").value = cfg.sig_width ?? 150;
  if (document.getElementById("certSigWidthVal")) document.getElementById("certSigWidthVal").textContent = cfg.sig_width ?? 150;
  if (document.getElementById("certSigOffsetY")) document.getElementById("certSigOffsetY").value = cfg.sig_offset_y ?? 0;
  if (document.getElementById("certSigOffsetVal")) document.getElementById("certSigOffsetVal").textContent = cfg.sig_offset_y ?? 0;
  const sigSt = document.getElementById("certSigStatus");
  if (sigSt) sigSt.textContent = cfg.sig_data ? "✅ มีลายเซ็นบันทึกไว้แล้ว" : "ยังไม่มีรูปลายเซ็น";
  if (cfg.title_text !== undefined && document.getElementById("certTitleText")) document.getElementById("certTitleText").value = cfg.title_text;
  if (cfg.subtitle_text !== undefined && document.getElementById("certSubtitleText")) document.getElementById("certSubtitleText").value = cfg.subtitle_text;
  if (cfg.sport_prefix !== undefined && document.getElementById("certSportPrefix")) document.getElementById("certSportPrefix").value = cfg.sport_prefix;
  if (cfg.date_prefix !== undefined && document.getElementById("certDatePrefix")) document.getElementById("certDatePrefix").value = cfg.date_prefix;
  if (cfg.event_name !== undefined && document.getElementById("certEvent")) document.getElementById("certEvent").value = cfg.event_name;
  if (cfg.cert_date !== undefined && document.getElementById("certDate")) document.getElementById("certDate").value = cfg.cert_date;
  if (cfg.signer_name !== undefined && document.getElementById("certSigner")) document.getElementById("certSigner").value = cfg.signer_name;
  if (cfg.signer_title !== undefined && document.getElementById("certSignerTitle")) document.getElementById("certSignerTitle").value = cfg.signer_title;
  const urlInput = document.getElementById("certBgUrlInput");
  if (urlInput && cfg.bg_data && cfg.bg_data.startsWith("http")) urlInput.value = cfg.bg_data;
  const st = document.getElementById("certBgStatus");
  if (st) st.textContent = cfg.bg_data ? "✅ มีรูปแม่แบบบันทึกไว้แล้ว" : "ยังไม่มีรูปแม่แบบ";
  document.getElementById("certCustomBgBox")?.classList.toggle("hidden", (cfg.mode || "DEFAULT") !== "CUSTOM_BG");
  const offsetLbl = document.getElementById("certOffsetVal");
  if (offsetLbl) offsetLbl.textContent = cfg.offset_y ?? 0;
  updateAdminCertPreview();
}

function applyStyleToSheet(sheetId, innerId, headerIds, sigImgId, cfg) {
  const sheet = document.getElementById(sheetId);
  if (!sheet) return;
  const mode = cfg.mode || "OFFICIAL_PHAKDI";
  const offset = Number(cfg.offset_y || 0);
  const hideHeader = !!cfg.hide_header;
  const scale = Math.max(75, Math.min(130, Number(cfg.font_scale ?? 100))) / 100;
  const gapScale = Math.max(50, Math.min(150, Number(cfg.row_spacing ?? 100))) / 100;
  const fontCss = getCertFontCss(cfg.font_family || "Sarabun");

  sheet.classList.remove("official-phakdi", "custom-bg", "print-only", "is-single-line");
  sheet.style.backgroundImage = "";
  sheet.style.setProperty("--cert-scale", String(scale));
  sheet.style.setProperty("--cert-gap-scale", String(gapScale));
  sheet.style.setProperty("--cert-font", fontCss);
  if (cfg.single_line !== false) sheet.classList.add("is-single-line");

  if (mode === "OFFICIAL_PHAKDI") {
    sheet.classList.add("official-phakdi");
  } else if (mode === "CUSTOM_BG") {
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

  const sigImg = document.getElementById(sigImgId);
  if (sigImg) {
    const showSig = cfg.show_sig !== false && !!cfg.sig_data;
    sigImg.classList.toggle("hidden", !showSig);
    if (showSig) {
      sigImg.src = cfg.sig_data;
      sigImg.style.width = `${Math.max(70, Math.min(260, Number(cfg.sig_width ?? 150)))}px`;
      sigImg.style.transform = `translateY(${Number(cfg.sig_offset_y ?? 0)}px)`;
    } else {
      sigImg.removeAttribute("src");
    }
  }
}

function applyCertTemplateStyle() {
  const cfg = state.certConfig || {};
  applyStyleToSheet("certificatePreview", "certInnerBox", ["certEmblemEl", "certTitleEl", "certSubtitleEl"], "prevCertSigImg", cfg);
  updateAdminCertPreview();
}

function getDraftCertConfigFromAdminForm() {
  const urlVal = (document.getElementById("certBgUrlInput")?.value || "").trim();
  return {
    mode: document.getElementById("certTemplateMode")?.value || "OFFICIAL_PHAKDI",
    bg_data: urlVal || state.certConfig?.bg_data || "",
    offset_y: Number(document.getElementById("certOffsetY")?.value || 0),
    hide_header: document.getElementById("certHideStaticHeader")?.checked || false,
    font_family: document.getElementById("certFontFamily")?.value || "Sarabun",
    single_line: document.getElementById("certSingleLine")?.checked !== false,
    font_scale: Number(document.getElementById("certFontScale")?.value || 100),
    row_spacing: Number(document.getElementById("certRowSpacing")?.value || 100),
    sig_data: state.certConfig?.sig_data || "",
    show_sig: document.getElementById("certShowSig")?.checked !== false,
    sig_width: Number(document.getElementById("certSigWidth")?.value || 150),
    sig_offset_y: Number(document.getElementById("certSigOffsetY")?.value || 0),
  };
}

function updateAdminCertPreview() {
  const draftCfg = getDraftCertConfigFromAdminForm();
  applyStyleToSheet("adminCertPreview", "admCertInnerBox", ["admCertEmblemEl", "admCertTitleEl", "admCertSubtitleEl"], "admPrevCertSigImg", draftCfg);

  const titleTxt = document.getElementById("certTitleText")?.value ?? "";
  const subTxt = document.getElementById("certSubtitleText")?.value ?? "";
  const spPrefix = document.getElementById("certSportPrefix")?.value?.trim() || "";
  const dtPrefix = document.getElementById("certDatePrefix")?.value?.trim() || "";
  const ev = document.getElementById("certEvent")?.value || "";
  const dt = document.getElementById("certDate")?.value || "";
  const sg = document.getElementById("certSigner")?.value || "";
  const sgTitle = document.getElementById("certSignerTitle")?.value || "";

  const isOfficial = draftCfg.mode === "OFFICIAL_PHAKDI";
  if (document.getElementById("admCertTitleEl")) document.getElementById("admCertTitleEl").textContent = titleTxt;
  if (document.getElementById("admCertSubtitleEl")) document.getElementById("admCertSubtitleEl").textContent = subTxt;
  const admAwardEl = document.querySelector("#adminCertPreview .cert-award-box");
  if (admAwardEl) admAwardEl.textContent = isOfficial ? "ได้รับรางวัลชนะเลิศ" : "🥇 รางวัลชนะเลิศ (ที่ 1)";
  if (document.getElementById("admPrevCertSport")) {
    document.getElementById("admPrevCertSport").textContent = isOfficial
      ? formatOfficialPhakdiSportLine("ฟุตบอล 7 คน (ช่วงชั้นที่ 3 ชาย)", spPrefix)
      : spPrefix
      ? `${spPrefix} ฟุตบอล 7 คน (ช่วงชั้นที่ 3 - ชาย)`
      : "ฟุตบอล 7 คน (ช่วงชั้นที่ 3 - ชาย)";
  }
  if (document.getElementById("admPrevCertEvent")) document.getElementById("admPrevCertEvent").textContent = ev;
  if (document.getElementById("admPrevCertDate")) document.getElementById("admPrevCertDate").textContent = dt ? (dtPrefix ? `${dtPrefix} ${dt}` : dt) : "";
  if (document.getElementById("admPrevCertSigner")) document.getElementById("admPrevCertSigner").textContent = sg || "-";
  if (document.getElementById("admPrevCertSignerTitle")) document.getElementById("admPrevCertSignerTitle").textContent = sgTitle;
}

document.getElementById("certTemplateMode")?.addEventListener("change", (e) => {
  document.getElementById("certCustomBgBox")?.classList.toggle("hidden", e.target.value !== "CUSTOM_BG");
  updateAdminCertPreview();
});
[
  ["certOffsetY", "certOffsetVal"],
  ["certFontScale", "certFontScaleVal"],
  ["certRowSpacing", "certRowSpacingVal"],
  ["certSigWidth", "certSigWidthVal"],
  ["certSigOffsetY", "certSigOffsetVal"],
].forEach(([inputId, valId]) => {
  document.getElementById(inputId)?.addEventListener("input", (e) => {
    const lbl = document.getElementById(valId);
    if (lbl) lbl.textContent = e.target.value;
    updateAdminCertPreview();
  });
});
["certHideStaticHeader", "certFontFamily", "certSingleLine", "certShowSig", "certTitleText", "certSubtitleText", "certSportPrefix", "certDatePrefix", "certEvent", "certDate", "certSigner", "certSignerTitle", "certBgUrlInput"].forEach((id) => {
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

function compressSignaturePngToDataUrl(file, maxWidth = 480) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("ไม่สามารถอ่านไฟล์รูปลายเซ็นได้"));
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
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL("image/png"));
      };
      img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
  });
}

document.getElementById("certSigUpload")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const dataUrl = await compressSignaturePngToDataUrl(file);
    const kb = Math.round((dataUrl.length * 3) / 4 / 1024);
    state.certConfig = { ...(state.certConfig || {}), sig_data: dataUrl };
    const st = document.getElementById("certSigStatus");
    if (st) st.textContent = `✅ อัปโหลดลายเซ็นแล้ว (~${kb} KB — กดบันทึกด้านล่าง)`;
    updateAdminCertPreview();
    showToast(`อัปโหลดรูปลายเซ็น PNG แล้ว (~${kb} KB) อย่าลืมกดบันทึก`, "info");
  } catch (err) {
    showToast(err.message, "error");
  }
  e.target.value = "";
});

document.getElementById("certClearSigBtn")?.addEventListener("click", () => {
  state.certConfig = { ...(state.certConfig || {}), sig_data: "" };
  const st = document.getElementById("certSigStatus");
  if (st) st.textContent = "ลบลายเซ็นแล้ว (กดบันทึกเพื่อยืนยัน)";
  updateAdminCertPreview();
});

document.getElementById("saveCertConfigBtn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") return showToast("เฉพาะแอดมินเท่านั้นที่บันทึกได้", "error");
  const draft = getDraftCertConfigFromAdminForm();
  const payload = {
    ...draft,
    title_text: document.getElementById("certTitleText").value.trim(),
    subtitle_text: document.getElementById("certSubtitleText").value.trim(),
    sport_prefix: document.getElementById("certSportPrefix").value.trim(),
    date_prefix: document.getElementById("certDatePrefix").value.trim(),
    event_name: document.getElementById("certEvent").value.trim(),
    cert_date: document.getElementById("certDate").value.trim(),
    signer_name: document.getElementById("certSigner").value.trim(),
    signer_title: document.getElementById("certSignerTitle").value.trim(),
  };
  try {
    await setDoc(doc(db, "settings", "certificate"), payload);
    showToast("บันทึกการตั้งค่าเกียรติบัตรเรียบร้อย!", "success");
  } catch (err) {
    showToast("บันทึกไม่สำเร็จ: " + err.message, "error");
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
        <td data-label="ชื่อ / หน้าที่"><div><strong>${esc(c.name)}</strong>${c.roleTitle || c.note ? `<div class="muted" style="font-size:0.78rem;">${esc(c.roleTitle || "")}${c.note ? " • " + esc(c.note) : ""}</div>` : ""}</div></td>
        <td data-label="เบอร์โทร / LINE"><div><strong>${esc(c.phone)}</strong>${c.lineId ? `<div class="muted" style="font-size:0.78rem;">LINE: ${esc(c.lineId)}</div>` : ""}</div></td>
        <td data-label="ติดต่อ">${(() => { const tel = sanitizeTelHref(c.phone); return tel ? `<a class="btn btn-primary btn-sm" href="tel:${tel}">📞 โทร</a>` : `<span class="muted">-</span>`; })()}</td>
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
        <td><strong>${esc(c.name)}</strong><br><span class="muted" style="font-size:0.78rem;">${esc(c.roleTitle || "")}</span></td>
        <td>${esc(c.phone)}${c.lineId ? `<br><span class="muted" style="font-size:0.78rem;">LINE: ${esc(c.lineId)}</span>` : ""}</td>
        <td style="display:flex;gap:6px;">
          <button class="btn btn-outline btn-sm" onclick="editCoordinator('${c.id}')">✏️ แก้ไข</button>
          <button class="btn btn-danger btn-sm" onclick="deleteDocByCol('coordinators', '${c.id}')">ลบ</button>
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
          .map((s) => {
            const coords = getSchoolCoordinatorsList(s);
            const namesHtml = coords.length
              ? coords
                  .map(
                    (c) =>
                      `<div style="margin-bottom:4px;"><strong>${esc(c.name || "-")}</strong>${c.role ? ` <span class="muted" style="font-size:0.74rem;">(${esc(c.role)})</span>` : ""}</div>`
                  )
                  .join("")
              : `<span class="muted">-</span>`;
            const phonesHtml = coords.length
              ? coords
                  .map((c) => {
                    const tel = sanitizeTelHref(c.phone);
                    const lbl = formatPhoneLabel(c.phone);
                    if (tel) return `<div style="margin-bottom:4px;"><a class="btn btn-outline btn-sm" href="tel:${tel}">📞 ${esc(lbl || tel)}</a></div>`;
                    if (lbl) return `<div style="margin-bottom:4px;"><span class="muted">${esc(lbl)}</span></div>`;
                    return `<div style="margin-bottom:4px;"><span class="muted">-</span></div>`;
                  })
                  .join("")
              : `<span class="muted">-</span>`;
            const showFullNameSub = s.name && s.shortName && s.name.trim() !== s.shortName.trim();
            return `
      <tr>
        <td data-label="โรงเรียน"><div><strong>${esc(s.shortName || s.name)}</strong>${showFullNameSub ? `<div class="muted" style="font-size:0.78rem;">${esc(s.name)}</div>` : ""}</div></td>
        <td data-label="ผู้ประสานงาน"><div>${namesHtml}</div></td>
        <td data-label="ติดต่อ"><div>${phonesHtml}</div></td>
      </tr>`;
          })
          .join("")
      : `<tr><td colspan="3" class="empty-state">ยังไม่มีข้อมูลโรงเรียน</td></tr>`;
  }

  const spCoordBody = document.getElementById("sportCoordsPublicBody");
  if (spCoordBody) {
    const fSport = document.getElementById("contactSportFilter")?.value || "ALL";
    const list = (state.sportCoordinators || []).filter((c) => fSport === "ALL" || doesSportCoordMatchSport(c, fSport));
    spCoordBody.innerHTML = list.length
      ? list
          .map((c) => {
            const disp = formatSportCoordDisplay(c);
            const sc = getSchool(c.schoolId);
            return `
          <tr>
            <td data-label="ชนิดกีฬา"><div>${esc(disp.icon)} <strong>${esc(disp.title)}</strong>${disp.subtitle ? `<div class="muted" style="font-size:0.76rem;">${esc(disp.subtitle)}</div>` : ""}</div></td>
            <td data-label="โรงเรียน"><strong>${esc(sc ? sc.shortName : "-")}</strong></td>
            <td data-label="ครูผู้ดูแล">${esc(c.name)}</td>
            <td data-label="เบอร์โทร / LINE"><div><strong>${esc(c.phone)}</strong>${c.lineId ? `<div class="muted" style="font-size:0.76rem;">LINE: ${esc(c.lineId)}</div>` : ""}</div></td>
            <td data-label="ติดต่อ">${(() => { const tel = sanitizeTelHref(c.phone); return tel ? `<a class="btn btn-primary btn-sm" href="tel:${tel}">📞 โทร</a>` : `<span class="muted">-</span>`; })()}</td>
          </tr>`;
          })
          .join("")
      : `<tr><td colspan="5" class="empty-state">ยังไม่มีข้อมูลครูผู้ดูแลประจำชนิดกีฬา (โรงเรียนสามารถกรอกได้ที่แท็บโรงเรียน)</td></tr>`;
  }
}

document.getElementById("contactSportFilter")?.addEventListener("change", renderContactsTab);

document.getElementById("addCoordForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const payload = {
    name: document.getElementById("coordName").value.trim(),
    roleTitle: document.getElementById("coordRole").value.trim(),
    phone: document.getElementById("coordPhone").value.trim(),
    lineId: document.getElementById("coordLine").value.trim(),
    note: document.getElementById("coordNote").value.trim(),
  };
  try {
    if (state.editingCoordId) {
      await updateDoc(doc(db, "coordinators", state.editingCoordId), payload);
      resetAdminCoordForm();
      showToast("แก้ไขข้อมูลผู้ประสานงานเรียบร้อย", "success");
    } else {
      await addDoc(collection(db, "coordinators"), payload);
      e.target.reset();
      showToast("เพิ่มผู้ประสานงานเรียบร้อย", "success");
    }
  } catch (err) {
    showToast((state.editingCoordId ? "แก้ไขไม่สำเร็จ: " : "เพิ่มไม่สำเร็จ: ") + err.message, "error");
  }
});

function resetAdminCoordForm() {
  state.editingCoordId = null;
  document.getElementById("addCoordForm")?.reset();
  const titleEl = document.getElementById("admCoordFormTitle");
  const btnEl = document.getElementById("admCoordSubmitBtn");
  if (titleEl) titleEl.textContent = "➕ เพิ่มผู้ประสานงานฝ่ายจัดการแข่งขัน";
  if (btnEl) btnEl.textContent = "เพิ่มผู้ประสานงาน";
  document.getElementById("admCoordCancelEditBtn")?.classList.add("hidden");
  const card = document.getElementById("admCoordFormCard");
  if (card) {
    card.style.border = "";
    card.style.background = "";
  }
}

document.getElementById("admCoordCancelEditBtn")?.addEventListener("click", resetAdminCoordForm);

window.editCoordinator = (id) => {
  const c = (state.coordinators || []).find((x) => x.id === id);
  if (!c) return;
  state.editingCoordId = id;
  document.getElementById("coordName").value = c.name || "";
  document.getElementById("coordRole").value = c.roleTitle || "";
  document.getElementById("coordPhone").value = c.phone || "";
  document.getElementById("coordLine").value = c.lineId || "";
  document.getElementById("coordNote").value = c.note || "";
  const titleEl = document.getElementById("admCoordFormTitle");
  const btnEl = document.getElementById("admCoordSubmitBtn");
  if (titleEl) titleEl.textContent = `✏️ แก้ไขผู้ประสานงาน (${c.name})`;
  if (btnEl) btnEl.textContent = "💾 บันทึกการแก้ไข";
  document.getElementById("admCoordCancelEditBtn")?.classList.remove("hidden");
  const card = document.getElementById("admCoordFormCard");
  if (card) {
    card.style.border = "2px solid #f59e0b";
    card.style.background = "#fffbeb";
    card.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  showToast(`กำลังแก้ไขผู้ประสานงาน: ${c.name}`, "info");
};

// ==================== 8. STAFF CHAT (ประสานงานเฉพาะเจ้าหน้าที่) ====================
let lastChatCount = 0;

function getStaffIdentity() {
  if (!state.userProfile || !state.user) return null;
  const role = state.userProfile.role;
  if (role === "admin") {
    return { role: "admin", name: "👑 ฝ่ายจัดการแข่งขัน (แอดมิน)", id: state.user.uid };
  }
  if (role === "referee") {
    return { role: "referee", name: `🧑‍⚖️ ${state.userProfile.name || "กรรมการ"}`, id: state.user.uid };
  }
  if (role === "school") {
    return { role: "school", name: `🏫 ${state.userProfile.name || "โรงเรียน"}`, id: state.user.uid };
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
  if (state.staffChatMessages?.length) {
    renderStaffChatMessages(state.staffChatMessages);
  }
}

function subscribeStaffChat() {
  if (state.unsubStaffChat) {
    state.unsubStaffChat();
    state.unsubStaffChat = null;
  }
  const lim = state.staffChatLimit || 200;
  const chatQ = query(collection(db, "staff_chat"), orderBy("createdAt", "asc"), limitToLast(lim));
  state.unsubStaffChat = onSnapshot(
    chatQ,
    (snap) => {
      const messages = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      renderStaffChatMessages(messages);
    },
    (err) => {
      console.warn("Staff chat listener error:", err.message);
    }
  );
}

window.loadOlderStaffChat = () => {
  state.staffChatLoadingOlder = true;
  state.staffChatLimit = (state.staffChatLimit || 80) + 80;
  subscribeStaffChat();
};

function renderStaffChatMessages(messages) {
  state.staffChatMessages = messages || [];
  const container = document.getElementById("staffChatMessages");
  if (!container) return;
  const isScrolledToBottom = container.scrollHeight - container.clientHeight <= container.scrollTop + 40;
  const prevScrollHeight = container.scrollHeight;

  if (!messages.length) {
    state.staffChatLoadingOlder = false;
    container.innerHTML = `<div class="empty-state" style="margin:auto;font-size:0.82rem;">ยังไม่มีข้อความประสานงาน</div>`;
    return;
  }

  const roleStyles = {
    admin: { bg: "#fef3c7", border: "#f59e0b", badge: "👑 แอดมิน", color: "#92400e" },
    referee: { bg: "#e0f2fe", border: "#38bdf8", badge: "🧑‍⚖️ กรรมการ", color: "#0369a1" },
    school: { bg: "#f0fdf4", border: "#4ade80", badge: "🏫 โรงเรียน", color: "#166534" },
  };
  const isAdmin = state.userProfile?.role === "admin";
  const hasMore = messages.length >= (state.staffChatLimit || 80);
  const loadMoreHtml = hasMore
    ? `<div style="text-align:center;margin-bottom:8px;">
        <button type="button" class="btn btn-outline btn-sm" onclick="loadOlderStaffChat()" style="font-size:0.78rem;">⬆️ โหลดข้อความเก่าเพิ่มเติม (+80)</button>
      </div>`
    : `<div class="muted" style="text-align:center;font-size:0.72rem;margin-bottom:6px;">— แสดงข้อความทั้งหมดแล้ว (${messages.length} ข้อความ) —</div>`;

  container.innerHTML = loadMoreHtml + messages
    .map((m) => {
      const conf = roleStyles[m.senderRole] || { bg: "#f1f5f9", border: "#cbd5e1", badge: "เจ้าหน้าที่", color: "#475569" };
      const isOwner = state.user && m.senderId === state.user.uid;
      let timeStr = "";
      if (m.createdAt?.toDate) {
        const d = m.createdAt.toDate();
        timeStr = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
      } else if (typeof m.createdAt === "string") {
        timeStr = m.createdAt;
      }
      const editedTag = m.isEdited
        ? `<span style="font-size:0.7rem;color:#64748b;margin-left:5px;">(แก้ไขแล้ว)</span>`
        : "";
      const actionsHtml =
        isOwner || isAdmin
          ? `<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:4px;">
              ${isOwner || isAdmin ? `<button type="button" onclick="editStaffChatMsg('${esc(m.id)}')" style="background:none;border:none;padding:0;font-size:0.72rem;color:#475569;cursor:pointer;">✏️ แก้ไข</button>` : ""}
              ${isAdmin ? `<button type="button" onclick="deleteStaffChatMsg('${esc(m.id)}')" style="background:none;border:none;padding:0;font-size:0.72rem;color:#dc2626;cursor:pointer;">🗑️ ลบ</button>` : ""}
            </div>`
          : "";
      const isBeingEdited = state.editingChatMsgId === m.id;
      return `
    <div class="staff-chat-msg ${isBeingEdited ? "is-editing" : ""}" style="background:${conf.bg};border-left:3px solid ${conf.border};border-radius:6px;padding:8px 10px;font-size:0.84rem;box-shadow:0 1px 2px rgba(0,0,0,0.05);">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:3px;">
        <span style="font-weight:700;font-size:0.78rem;color:${conf.color};">${esc(m.senderName)} <span style="font-size:0.7rem;font-weight:400;opacity:0.85;">(${conf.badge})</span></span>
        <span class="muted" style="font-size:0.7rem;">${esc(timeStr)}</span>
      </div>
      <div style="word-break:break-word;color:#1e293b;line-height:1.4;">${esc(m.message)}${editedTag}</div>
      ${actionsHtml}
    </div>`;
    })
    .join("");

  if (state.staffChatLoadingOlder) {
    state.staffChatLoadingOlder = false;
    container.scrollTop = Math.max(0, container.scrollHeight - prevScrollHeight);
  } else if (isScrolledToBottom || messages.length !== lastChatCount) {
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
    const badge = document.getElementById("staffChatBadge");
    if (badge) badge.style.display = "none";
    setTimeout(() => {
      const container = document.getElementById("staffChatMessages");
      if (container) container.scrollTop = container.scrollHeight;
      document.getElementById("staffChatInput")?.focus();
    }, 100);
  }
});

function cancelStaffChatEdit() {
  state.editingChatMsgId = null;
  document.getElementById("staffChatEditBar")?.classList.add("hidden");
  const prevEl = document.getElementById("staffChatEditPreview");
  if (prevEl) prevEl.textContent = "";
  const input = document.getElementById("staffChatInput");
  if (input) {
    input.value = "";
    input.placeholder = "พิมพ์ข้อความประสานงาน...";
  }
  const sendBtn = document.getElementById("staffChatSendBtn");
  if (sendBtn) {
    sendBtn.textContent = "ส่ง";
    sendBtn.classList.remove("btn-success");
    sendBtn.classList.add("btn-primary");
  }
  if (state.staffChatMessages?.length) {
    renderStaffChatMessages(state.staffChatMessages);
  }
}

document.getElementById("staffChatCancelEditBtn")?.addEventListener("click", cancelStaffChatEdit);

document.getElementById("staffChatInput")?.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.editingChatMsgId) {
    e.stopPropagation();
    cancelStaffChatEdit();
  }
});

document.getElementById("staffChatCloseBtn")?.addEventListener("click", () => {
  if (state.editingChatMsgId) cancelStaffChatEdit();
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

  if (state.editingChatMsgId) {
    const editId = state.editingChatMsgId;
    const orig = (state.staffChatMessages || []).find((x) => x.id === editId);
    if (!orig) {
      cancelStaffChatEdit();
      return showToast("ไม่พบข้อความที่ต้องการแก้ไข", "error");
    }
    if (msg === orig.message) {
      cancelStaffChatEdit();
      return;
    }
    try {
      await updateDoc(doc(db, "staff_chat", editId), {
        message: msg,
        isEdited: true,
        editedAt: serverTimestamp(),
      });
      cancelStaffChatEdit();
      showToast("แก้ไขข้อความเรียบร้อย", "success");
    } catch (err) {
      showToast("แก้ไขข้อความไม่สำเร็จ: " + err.message, "error");
    }
    return;
  }

  try {
    await addDoc(collection(db, "staff_chat"), {
      senderRole: ident.role,
      senderName: ident.name,
      senderId: ident.id,
      message: msg,
      createdAt: serverTimestamp(),
    });
    input.value = "";
  } catch (err) {
    showToast("ส่งข้อความไม่สำเร็จ: " + err.message, "error");
  }
});

onAuthStateChanged(auth, () => {
  updateStaffChatUI();
});

window.editStaffChatMsg = (id) => {
  const m = (state.staffChatMessages || []).find((x) => x.id === id);
  if (!m) return;
  const isOwner = state.user && m.senderId === state.user.uid;
  const isAdmin = state.userProfile?.role === "admin";
  if (!isOwner && !isAdmin) {
    return showToast("คุณไม่มีสิทธิ์แก้ไขข้อความนี้", "error");
  }
  state.editingChatMsgId = id;
  const editBar = document.getElementById("staffChatEditBar");
  const prevEl = document.getElementById("staffChatEditPreview");
  const input = document.getElementById("staffChatInput");
  const sendBtn = document.getElementById("staffChatSendBtn");
  if (prevEl) prevEl.textContent = m.message || "";
  editBar?.classList.remove("hidden");
  if (sendBtn) {
    sendBtn.textContent = "บันทึก";
    sendBtn.classList.remove("btn-primary");
    sendBtn.classList.add("btn-success");
  }
  renderStaffChatMessages(state.staffChatMessages || []);
  if (input) {
    input.value = m.message || "";
    input.placeholder = "แก้ไขข้อความ...";
    input.focus();
    const len = input.value.length;
    try {
      input.setSelectionRange(len, len);
    } catch (_) {}
  }
};

window.deleteStaffChatMsg = async (id) => {
  if (state.userProfile?.role !== "admin") {
    return showToast("เฉพาะแอดมินเท่านั้นที่ลบข้อความได้", "error");
  }
  if (!(await showConfirmDialog({ title: "ยืนยันลบข้อความประสานงาน", message: "ต้องการลบข้อความนี้ออกจากห้องแชตเจ้าหน้าที่ใช่หรือไม่?" }))) return;
  try {
    await deleteDoc(doc(db, "staff_chat", id));
    if (state.editingChatMsgId === id) cancelStaffChatEdit();
    showToast("ลบข้อความเรียบร้อย", "info");
  } catch (err) {
    showToast("ลบข้อความไม่สำเร็จ: " + err.message, "error");
  }
};

// ==================== TRACK & FIELD REFEREE CONSOLE ====================
function parseTrackTimeSeconds(str) {
  const s = String(str || "").trim();
  if (!s) return null;
  if (s.includes(":")) {
    const parts = s.split(":").map(Number);
    if (parts.some(isNaN)) return null;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  const num = Number(s);
  return isNaN(num) || num <= 0 ? null : num;
}

function renderRefTrackConsole(m, blockControls, lockedByOther) {
  const tbody = document.getElementById("refTrackLanesBody");
  const qualifySel = document.getElementById("refTrackQualifyN");
  const qualifyBox = document.getElementById("refTrackQualifyBox");
  const rerunBtn = document.getElementById("refTrackRerunBtn");
  if (!tbody) return;

  // Guard: never wipe active inputs while the referee is typing in the same track match
  if (tbody.dataset.matchId === m.id && document.activeElement && tbody.contains(document.activeElement)) {
    return;
  }
  tbody.dataset.matchId = m.id;

  const isFinal = (m.stage || "").includes("ชิงชนะเลิศ");
  if (qualifyBox) qualifyBox.classList.toggle("hidden", isFinal);
  if (qualifySel) {
    qualifySel.value = String(m.qualifyTopN || 3);
    qualifySel.disabled = blockControls;
  }
  if (rerunBtn) {
    const canRerun = !lockedByOther && (m.status === "LIVE" || m.status === "FINISHED");
    rerunBtn.disabled = !canRerun;
    rerunBtn.style.opacity = canRerun ? "1" : "0.45";
  }

  const lanes = (m.lanes || []).filter((l) => l.schoolId || l.athleteName);
  const rankOptions = [`<option value="">-</option>`];
  for (let r = 1; r <= lanes.length; r++) {
    const medal = r === 1 ? "🥇 " : r === 2 ? "🥈 " : r === 3 ? "🥉 " : "";
    rankOptions.push(`<option value="${r}">${medal}ที่ ${r}</option>`);
  }

  tbody.innerHTML = lanes
    .map((l) => {
      const sc = l.schoolId ? getSchool(l.schoolId) : null;
      const scName = sc ? sc.shortName || sc.name : "ไม่ระบุโรงเรียน";
      const dq = l.dqStatus || "OK";
      const rowCls = dq !== "OK" ? "is-dq" : l.qualified ? "is-qualified" : "";
      return `
      <tr class="track-lane-row ${rowCls}" data-lane="${l.lane}">
        <td data-label="ลู่วิ่ง"><span class="track-lane-badge">${l.lane}</span></td>
        <td data-label="โรงเรียน / นักกีฬา">
          <strong>${esc(scName)}</strong>
          <input type="text" class="text-input ref-lane-athlete" data-lane="${l.lane}" value="${esc(l.athleteName || "")}" placeholder="ชื่อนักกีฬา/ทีม" style="margin-top:4px;" ${blockControls ? "disabled" : ""} />
        </td>
        <td data-label="เวลา (วินาที)">
          <input type="text" inputmode="decimal" class="text-input ref-lane-time" data-lane="${l.lane}" value="${esc(l.timeStr || "")}" placeholder="เช่น 11.45" ${blockControls || dq !== "OK" ? "disabled" : ""} />
        </td>
        <td data-label="อันดับ">
          <select class="select-input ref-lane-rank" data-lane="${l.lane}" ${blockControls || dq !== "OK" ? "disabled" : ""}>
            ${rankOptions.join("")}
          </select>
        </td>
        <td data-label="สถานะ">
          <select class="select-input ref-lane-dq" data-lane="${l.lane}" ${blockControls ? "disabled" : ""}>
            <option value="OK">ปกติ</option>
            <option value="DQ">⚠️ ฟาวล์ (DQ)</option>
            <option value="DNF">DNF (ไม่จบ)</option>
            <option value="DNS">DNS (ไม่มา)</option>
          </select>
          <input type="text" class="text-input ref-lane-dqnote ${dq === "OK" ? "hidden" : ""}" data-lane="${l.lane}" value="${esc(l.dqNote || "")}" placeholder="เหตุผลฟาวล์..." style="margin-top:4px;" ${blockControls ? "disabled" : ""} />
        </td>
        <td data-label="เข้ารอบ" style="text-align:center;">
          <label class="track-qualify-tap">
            <input type="checkbox" class="ref-lane-qual" data-lane="${l.lane}" ${l.qualified && dq === "OK" && !isFinal ? "checked" : ""} ${blockControls || isFinal || dq !== "OK" ? "disabled" : ""} />
          </label>
        </td>
      </tr>`;
    })
    .join("");

  lanes.forEach((l) => {
    const rankSel = tbody.querySelector(`.ref-lane-rank[data-lane="${l.lane}"]`);
    const dqSel = tbody.querySelector(`.ref-lane-dq[data-lane="${l.lane}"]`);
    if (rankSel) rankSel.value = l.rank ? String(l.rank) : "";
    if (dqSel) dqSel.value = l.dqStatus || "OK";
  });

  tbody.querySelectorAll(".ref-lane-time").forEach((inp) => {
    inp.addEventListener("change", () => recalculateTrackLanes(true));
  });
  tbody.querySelectorAll(".ref-lane-rank").forEach((sel) => {
    sel.addEventListener("change", () => recalculateTrackLanes(false));
  });
  tbody.querySelectorAll(".ref-lane-dq").forEach((sel) => {
    sel.addEventListener("change", (e) => {
      const laneNo = e.target.dataset.lane;
      const isOk = e.target.value === "OK";
      const noteInp = tbody.querySelector(`.ref-lane-dqnote[data-lane="${laneNo}"]`);
      const timeInp = tbody.querySelector(`.ref-lane-time[data-lane="${laneNo}"]`);
      const rankSel = tbody.querySelector(`.ref-lane-rank[data-lane="${laneNo}"]`);
      const qualChk = tbody.querySelector(`.ref-lane-qual[data-lane="${laneNo}"]`);
      noteInp?.classList.toggle("hidden", isOk);
      if (!isOk) {
        if (rankSel) rankSel.value = "";
        if (qualChk) qualChk.checked = false;
      }
      if (timeInp) timeInp.disabled = blockControls || !isOk;
      if (rankSel) rankSel.disabled = blockControls || !isOk;
      if (qualChk) qualChk.disabled = blockControls || isFinal || !isOk;
      recalculateTrackLanes(true);
    });
  });

  tbody.querySelectorAll(".ref-lane-qual").forEach((chk) => {
    chk.addEventListener("change", () => {
      const row = chk.closest(".track-lane-row");
      const dq = row?.querySelector(".ref-lane-dq")?.value || "OK";
      if (row) row.classList.toggle("is-qualified", dq === "OK" && chk.checked);
      updateTrackQualifyCounter(true);
    });
  });
  updateTrackQualifyCounter(false);
}

function updateTrackQualifyCounter(toastIfExceeded = false) {
  const tbody = document.getElementById("refTrackLanesBody");
  const badge = document.getElementById("refTrackQualifyCountBadge");
  if (!tbody || !badge) return { count: 0, qualifyTopN: 3 };
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  const isFinal = (m?.stage || "").includes("ชิงชนะเลิศ");
  if (isFinal) {
    badge.classList.add("hidden");
    return { count: 0, qualifyTopN: 0 };
  }
  badge.classList.remove("hidden");
  const qualifyTopN = Number(document.getElementById("refTrackQualifyN")?.value || m?.qualifyTopN || 3);
  const count = [...tbody.querySelectorAll(".ref-lane-qual:checked")].length;
  if (count > qualifyTopN) {
    badge.style.background = "#fee2e2";
    badge.style.color = "#991b1b";
    badge.style.border = "1px solid #fca5a5";
    badge.textContent = `⚠️ เกินเกณฑ์! (${count}/${qualifyTopN} ทีม)`;
    if (toastIfExceeded) {
      showToast(`⚠️ เลือกทีมเข้ารอบเกินเกณฑ์ที่กำหนด! (${count} / ${qualifyTopN} ทีม)`, "error");
    }
  } else if (count === qualifyTopN) {
    badge.style.background = "#dcfce7";
    badge.style.color = "#166534";
    badge.style.border = "1px solid #86efac";
    badge.textContent = `✅ ครบ ${count}/${qualifyTopN} ทีม`;
  } else {
    badge.style.background = "#f1f5f9";
    badge.style.color = "#475569";
    badge.style.border = "1px solid #cbd5e1";
    badge.textContent = `เลือกแล้ว ${count}/${qualifyTopN} ทีม`;
  }
  return { count, qualifyTopN };
}

function recalculateTrackLanes(autoRankFromTimes) {
  const tbody = document.getElementById("refTrackLanesBody");
  if (!tbody) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  const isFinal = (m?.stage || "").includes("ชิงชนะเลิศ");
  const qualifyTopN = Number(document.getElementById("refTrackQualifyN")?.value || m?.qualifyTopN || 3);

  const rows = [...tbody.querySelectorAll(".track-lane-row")];
  if (autoRankFromTimes) {
    const timed = rows
      .map((row) => {
        const dq = row.querySelector(".ref-lane-dq")?.value || "OK";
        const tVal = parseTrackTimeSeconds(row.querySelector(".ref-lane-time")?.value);
        return { row, dq, tVal };
      })
      .filter((x) => x.dq === "OK" && x.tVal !== null)
      .sort((a, b) => a.tVal - b.tVal);
    if (timed.length > 0) {
      timed.forEach((item, idx) => {
        const rankSel = item.row.querySelector(".ref-lane-rank");
        if (rankSel) rankSel.value = String(idx + 1);
      });
    }
  }

  const rankCounts = {};
  rows.forEach((row) => {
    const dq = row.querySelector(".ref-lane-dq")?.value || "OK";
    const rank = Number(row.querySelector(".ref-lane-rank")?.value || 0);
    if (dq === "OK" && rank > 0) rankCounts[rank] = (rankCounts[rank] || 0) + 1;
  });

  rows.forEach((row) => {
    const dq = row.querySelector(".ref-lane-dq")?.value || "OK";
    const rankSel = row.querySelector(".ref-lane-rank");
    const rank = Number(rankSel?.value || 0);
    const qualChk = row.querySelector(".ref-lane-qual");
    if (qualChk && !isFinal) {
      qualChk.checked = dq === "OK" && rank > 0 && rank <= qualifyTopN;
    }
    if (rankSel) {
      const isDup = dq === "OK" && rank > 0 && rankCounts[rank] > 1;
      rankSel.style.borderColor = isDup ? "#dc2626" : "";
      rankSel.style.background = isDup ? "#fef2f2" : "";
      rankSel.title = isDup ? `⚠️ อันดับที่ ${rank} ซ้ำกันหลายลู่` : "";
    }
    row.classList.toggle("is-dq", dq !== "OK");
    row.classList.toggle("is-qualified", dq === "OK" && !!qualChk?.checked);
  });
  updateTrackQualifyCounter(false);
}

function collectRefTrackLanesFromDOM(m) {
  const tbody = document.getElementById("refTrackLanesBody");
  return (m.lanes || []).map((orig) => {
    const row = tbody?.querySelector(`.track-lane-row[data-lane="${orig.lane}"]`);
    if (!row) return orig;
    const athleteName = row.querySelector(".ref-lane-athlete")?.value.trim() || "";
    const timeStr = row.querySelector(".ref-lane-time")?.value.trim() || "";
    const timeMs = parseTrackTimeSeconds(timeStr);
    const dqStatus = row.querySelector(".ref-lane-dq")?.value || "OK";
    const dqNote = row.querySelector(".ref-lane-dqnote")?.value.trim() || "";
    const rankVal = Number(row.querySelector(".ref-lane-rank")?.value || 0);
    const rank = dqStatus === "OK" && rankVal > 0 ? rankVal : null;
    const qualified = dqStatus === "OK" && !!row.querySelector(".ref-lane-qual")?.checked;
    return {
      ...orig,
      athleteName,
      timeStr,
      timeMs,
      dqStatus,
      dqNote,
      rank,
      qualified,
    };
  });
}

document.getElementById("refTrackQualifyN")?.addEventListener("change", () => {
  recalculateTrackLanes(false);
});

window.rerunTrackHeat = async () => {
  if (!state.selectedMatchId) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  if (!m || m.matchType !== "TRACK") return;
  const curRef = getCurrentRefIdentity();
  if (
    !confirm(
      `🔄 ยืนยันสั่งวิ่งใหม่ใน "${m.stage}" (Re-run)?\n\nระบบจะล้างเวลา อันดับ และสถานะฟาวล์ทั้งหมดของรอบนี้ แต่ยังคงรายชื่อโรงเรียนและลู่วิ่งเดิมไว้ครบ เพื่อปล่อยตัวใหม่ครับ`
    )
  ) {
    return;
  }
  const resetLanes = (m.lanes || []).map((l) => ({
    ...l,
    timeStr: "",
    timeMs: null,
    rank: null,
    dqStatus: "OK",
    dqNote: "",
    qualified: false,
  }));
  const noteTag = `[สั่งวิ่งใหม่ (Re-run) โดย ${curRef.name}]`;
  const newNotes = m.notes ? `${m.notes} ${noteTag}` : noteTag;
  try {
    await updateDoc(doc(db, "matches", state.selectedMatchId), {
      lanes: resetLanes,
      status: "UPCOMING",
      winnerSchoolId: null,
      finishedAtMs: null,
      activeRefereeId: null,
      activeRefereeName: null,
      notes: newNotes,
      lastUpdatedById: curRef.id,
      lastUpdatedByName: curRef.name,
    });
    showToast("🔄 สั่งวิ่งใหม่เรียบร้อย ล้างเวลาและคงลู่วิ่งเดิมไว้แล้ว", "success");
    syncActiveRefConsole();
  } catch (err) {
    showToast("สั่งวิ่งใหม่ไม่สำเร็จ: " + err.message, "error");
  }
};

// ==================== MATCH FINISH NOTIFICATIONS ====================
function getMatchWinnerLabel(m) {
  if (m.matchType === "TRACK") {
    const top1 = (m.lanes || []).find((l) => l.rank === 1 && (l.dqStatus || "OK") === "OK");
    if (top1) {
      const sc = top1.schoolId ? getSchool(top1.schoolId) : null;
      return `🥇 ที่ 1: ${sc ? sc.shortName : top1.athleteName || "ลู่ " + top1.lane}`;
    }
    return "🏁 จบการแข่งขันแล้ว";
  }
  if (m.winnerSchoolId) {
    const winSc = getSchool(m.winnerSchoolId);
    if (winSc) return `🏆 ชนะ: ${winSc.shortName}`;
  }
  const sA = m.scoreA ?? 0;
  const sB = m.scoreB ?? 0;
  if (sA > sB) return `🏆 ชนะ: ${teamLabel(m, "A")}`;
  if (sB > sA) return `🏆 ชนะ: ${teamLabel(m, "B")}`;
  return "🤝 เสมอ";
}

function formatFinishTime(ms) {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" }) + " น.";
  } catch {
    return "";
  }
}

function handleMatchFinishNotifications() {
  if (!state.matchesLoadedOnce) {
    state.matches.forEach((m) => {
      state.prevMatchStatus[m.id] = m.status;
    });
    state.matchesLoadedOnce = true;
    renderNotificationCenter();
    return;
  }

  const newlyFinished = [];
  const currentIds = new Set();
  state.matches.forEach((m) => {
    currentIds.add(m.id);
    const prev = state.prevMatchStatus[m.id];
    if (m.status === "FINISHED" && prev && prev !== "FINISHED") {
      state.unreadMatchIds.add(m.id);
      newlyFinished.push(m);
    } else if (m.status !== "FINISHED") {
      state.unreadMatchIds.delete(m.id);
    }
    state.prevMatchStatus[m.id] = m.status;
  });

  // Remove deleted matches from unread set
  [...state.unreadMatchIds].forEach((id) => {
    if (!currentIds.has(id)) state.unreadMatchIds.delete(id);
  });

  if (newlyFinished.length > 0) {
    showMatchFinishToast(newlyFinished[newlyFinished.length - 1], newlyFinished.length);
  }
  renderNotificationCenter();
}

function showMatchFinishToast(m, batchCount = 1) {
  const el = document.getElementById("matchFinishToast");
  if (!el) return;
  const sp = getSport(m.sportId);
  const extra = batchCount > 1 ? ` (+อีก ${batchCount - 1} คู่)` : "";
  const bodyLine =
    m.matchType === "TRACK"
      ? `🏃‍♂️ วิ่ง ${(m.lanes || []).filter((l) => l.schoolId || l.athleteName).length} ลู่วิ่ง`
      : `${esc(teamLabel(m, "A"))} ${m.scoreA ?? 0} - ${m.scoreB ?? 0} ${esc(teamLabel(m, "B"))}`;
  el.innerHTML = `
    <div class="match-finish-toast-title">
      <span>🏁 จบการแข่งขันแล้ว!${esc(extra)}</span>
      <span style="font-size:0.72rem;opacity:0.85;">คลิกเพื่อดูผล</span>
    </div>
    <div class="match-finish-toast-sport">${esc(sp.icon)} ${esc(sp.name)} • ${esc(m.stage || "")}</div>
    <div class="match-finish-toast-teams">${bodyLine}</div>
    <div class="match-finish-toast-winner">${esc(getMatchWinnerLabel(m))}</div>
  `;
  el.onclick = () => window.openNotifMatch(m.id);
  el.classList.remove("hidden");
  clearTimeout(window._matchFinishToastTimer);
  window._matchFinishToastTimer = setTimeout(() => {
    el.classList.add("hidden");
  }, 6000);
}

function renderNotificationCenter() {
  const badge = document.getElementById("notifBadge");
  const bellBtn = document.getElementById("notifBellBtn");
  const listEl = document.getElementById("notifList");
  if (!badge || !bellBtn || !listEl) return;

  const unreadCount = state.unreadMatchIds.size;
  if (unreadCount > 0) {
    badge.textContent = unreadCount > 99 ? "99+" : String(unreadCount);
    badge.classList.remove("hidden");
    bellBtn.classList.add("has-unread");
  } else {
    badge.classList.add("hidden");
    bellBtn.classList.remove("has-unread");
  }

  const finishedMatches = state.matches
    .filter((m) => m.status === "FINISHED")
    .slice()
    .sort((a, b) => {
      const aUnread = state.unreadMatchIds.has(a.id) ? 1 : 0;
      const bUnread = state.unreadMatchIds.has(b.id) ? 1 : 0;
      if (aUnread !== bUnread) return bUnread - aUnread;
      const aTime = a.finishedAtMs || 0;
      const bTime = b.finishedAtMs || 0;
      if (aTime !== bTime) return bTime - aTime;
      return (b.matchDate + " " + b.matchTime).localeCompare(a.matchDate + " " + a.matchTime, undefined, { numeric: true });
    });

  if (!finishedMatches.length) {
    listEl.innerHTML = `<div class="notif-empty">ยังไม่มีรายการที่แข่งเสร็จสิ้น</div>`;
    return;
  }

  listEl.innerHTML = finishedMatches
    .slice(0, 30)
    .map((m) => {
      const sp = getSport(m.sportId);
      const isUnread = state.unreadMatchIds.has(m.id);
      const timeTxt = formatFinishTime(m.finishedAtMs) || `${m.matchDate || ""} ${m.matchTime || ""}`.trim();
      const scoreLine =
        m.matchType === "TRACK"
          ? `🏃‍♂️ วิ่ง ${(m.lanes || []).filter((l) => l.schoolId || l.athleteName).length} ลู่วิ่ง`
          : `${esc(teamLabel(m, "A"))} ${m.scoreA ?? 0} - ${m.scoreB ?? 0} ${esc(teamLabel(m, "B"))}`;
      return `
        <button type="button" class="notif-item ${isUnread ? "is-unread" : ""}" onclick="openNotifMatch('${esc(m.id)}')">
          <div class="notif-item-top">
            <span>${esc(sp.icon)} ${esc(sp.name)} • ${esc(m.stage || "")}</span>
            <span>${isUnread ? `<span class="notif-new-pill">ใหม่</span> ` : ""}${esc(timeTxt)}</span>
          </div>
          <div class="notif-item-score">${scoreLine}</div>
          <div class="notif-item-winner">${esc(getMatchWinnerLabel(m))}</div>
        </button>
      `;
    })
    .join("");
}

window.openNotifMatch = (matchId) => {
  state.unreadMatchIds.delete(matchId);
  renderNotificationCenter();
  document.getElementById("notifPopover")?.classList.add("hidden");
  document.getElementById("matchFinishToast")?.classList.add("hidden");

  // Switch to Live tab
  const liveNav = document.querySelector('.nav-btn[data-tab="live"]');
  if (liveNav) liveNav.click();

  // Ensure filters show the match
  const sportSel = document.getElementById("liveSportFilter");
  const statusSel = document.getElementById("liveStatusFilter");
  if (sportSel && sportSel.value !== "ALL") sportSel.value = "ALL";
  if (statusSel && statusSel.value !== "ALL" && statusSel.value !== "FINISHED") statusSel.value = "ALL";
  renderLiveTab();

  setTimeout(() => {
    const card = document.getElementById(`match-card-${matchId}`);
    if (card) {
      card.scrollIntoView({ behavior: "smooth", block: "center" });
      card.classList.add("notif-highlight");
      setTimeout(() => card.classList.remove("notif-highlight"), 2500);
    }
  }, 60);
};

document.getElementById("notifBellBtn")?.addEventListener("click", (e) => {
  e.stopPropagation();
  const pop = document.getElementById("notifPopover");
  if (!pop) return;
  const willOpen = pop.classList.contains("hidden");
  if (willOpen) closeStaffMenuPopover();
  pop.classList.toggle("hidden", !willOpen);
  document.getElementById("notifBellBtn")?.setAttribute("aria-expanded", String(willOpen));
});

document.getElementById("notifClearUnreadBtn")?.addEventListener("click", (e) => {
  e.stopPropagation();
  state.unreadMatchIds.clear();
  renderNotificationCenter();
});

document.addEventListener("click", (e) => {
  const wrapper = document.getElementById("notifWrapper");
  const pop = document.getElementById("notifPopover");
  if (wrapper && pop && !pop.classList.contains("hidden") && !wrapper.contains(e.target)) {
    pop.classList.add("hidden");
    document.getElementById("notifBellBtn")?.setAttribute("aria-expanded", "false");
  }
});

// ==================== EMERGENCY ANNOUNCEMENT BANNER ====================
function renderAnnouncementUI() {
  const bar = document.getElementById("publicAnnouncementBar");
  const txt = (state.announcementText || "").trim();
  const admInp = document.getElementById("admAnnouncementInput");
  if (admInp && document.activeElement !== admInp) admInp.value = txt;
  if (!bar) return;
  if (txt) {
    bar.innerHTML = `<span class="announcement-badge">📢 ประกาศด่วน</span><span class="announcement-text">${esc(txt)}</span>`;
    bar.classList.remove("hidden");
  } else {
    bar.classList.add("hidden");
  }
}

document.getElementById("admSaveAnnouncementBtn")?.addEventListener("click", async () => {
  const txt = document.getElementById("admAnnouncementInput")?.value.trim() || "";
  if (!txt) return showToast("กรุณาพิมพ์ข้อความประกาศก่อน", "error");
  try {
    await setDoc(doc(db, "settings", "announcement"), { text: txt, updatedAt: Date.now() });
    logAuditEvent("ANNOUNCEMENT", "settings", "announcement", `เผยแพร่ประกาศ: "${txt}"`);
    showToast("📢 เผยแพร่ประกาศข่าวด่วนเรียบร้อย", "success");
  } catch (err) {
    showToast("บันทึกประกาศไม่สำเร็จ: " + err.message, "error");
  }
});

document.getElementById("admClearAnnouncementBtn")?.addEventListener("click", async () => {
  try {
    await setDoc(doc(db, "settings", "announcement"), { text: "", updatedAt: Date.now() });
    logAuditEvent("ANNOUNCEMENT", "settings", "announcement", "ปิดแถบประกาศข่าวด่วน");
    if (document.getElementById("admAnnouncementInput")) document.getElementById("admAnnouncementInput").value = "";
    showToast("ปิดแถบประกาศเรียบร้อย", "info");
  } catch (err) {
    showToast("ปิดประกาศไม่สำเร็จ: " + err.message, "error");
  }
});

// ==================== LIVE CONFLICT ALERT, TEAM CHECK-IN & QUEUE REORDER ====================
function normalizeAthName(name) {
  return String(name || "")
    .trim()
    .replace(/^(เด็กชาย|เด็กหญิง|ด\.?ช\.?|ด\.?ญ\.?|นางสาว|น\.?ส\.?|นาย|นาง)\s*/i, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function parseApproxTimeToMins(approxTime) {
  const s = String(approxTime || "").trim();
  const m = s.match(/(\d{1,2})[.:](\d{2})/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (Number.isNaN(hh) || Number.isNaN(mm) || hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

function getScopedAthletesPool() {
  if (Array.isArray(state.allAthletes) && state.allAthletes.length > 0) return state.allAthletes;
  if (Array.isArray(state.ownAthletes) && state.ownAthletes.length > 0) return state.ownAthletes;
  return [];
}

function getAthletesForMatch(m) {
  const list = [];
  const allAth = getScopedAthletesPool();
  if (m.matchType === "TRACK") {
    (m.lanes || []).forEach((l) => {
      if (l.athleteName && String(l.athleteName).trim()) {
        String(l.athleteName)
          .split(/[,/]+/)
          .map((s) => s.trim())
          .filter(Boolean)
          .forEach((raw) => {
            list.push({ schoolId: l.schoolId || "", fullName: raw, norm: normalizeAthName(raw) });
          });
      } else if (l.schoolId) {
        allAth
          .filter((a) => a.schoolId === l.schoolId && a.sportId === m.sportId)
          .forEach((a) => list.push({ schoolId: a.schoolId, fullName: a.fullName, norm: normalizeAthName(a.fullName) }));
      }
    });
  } else {
    [m.schoolAId, m.schoolBId].filter(Boolean).forEach((scId) => {
      allAth
        .filter((a) => a.schoolId === scId && a.sportId === m.sportId)
        .forEach((a) => list.push({ schoolId: a.schoolId, fullName: a.fullName, norm: normalizeAthName(a.fullName) }));
    });
  }
  return list;
}

function findAthleteConflicts(m, targetStatus, sameDayOnly = false, maxGapMins = null) {
  if (!m || m.status === "FINISHED") return [];
  const myMins = parseApproxTimeToMins(m.approxTime);
  const others = state.matches.filter((o) => {
    if (o.id === m.id || o.status !== targetStatus) return false;
    if (sameDayOnly && m.matchDate && o.matchDate && o.matchDate !== m.matchDate) return false;
    if (maxGapMins !== null && myMins !== null) {
      const oMins = parseApproxTimeToMins(o.approxTime);
      if (oMins !== null && Math.abs(myMins - oMins) > maxGapMins) return false;
    }
    return true;
  });
  if (!others.length) return [];

  const myAthletes = getAthletesForMatch(m);
  if (!myAthletes.length) return [];

  const conflicts = [];
  const seen = new Set();
  others.forEach((other) => {
    const otherAth = getAthletesForMatch(other);
    if (!otherAth.length) return;
    const otherKeySet = new Set(otherAth.map((oa) => `${oa.schoolId}|${oa.norm}`));
    const spOther = getSport(other.sportId);
    const oMins = parseApproxTimeToMins(other.approxTime);
    const gapMins = myMins !== null && oMins !== null ? Math.abs(myMins - oMins) : null;
    myAthletes.forEach((mine) => {
      if (!mine.norm) return;
      if (otherKeySet.has(`${mine.schoolId}|${mine.norm}`)) {
        const key = `${mine.schoolId}|${mine.norm}|${other.id}`;
        if (seen.has(key)) return;
        seen.add(key);
        const sc = getSchool(mine.schoolId);
        conflicts.push({
          athleteName: mine.fullName,
          schoolName: sc ? sc.shortName : "",
          liveSport: `${spOther.icon} ${spOther.name}${spOther.category ? ` (${spOther.category})` : ""}`,
          liveVenue: other.venue || "ไม่ระบุสนาม",
          matchTime: `${other.matchTime || "-"}${other.approxTime ? ` • ${other.approxTime}` : ""}`,
          gapMins,
        });
      }
    });
  });
  return conflicts;
}

function detectMatchLiveConflicts(m) {
  return findAthleteConflicts(m, "LIVE", false, null);
}

function detectMatchUpcomingConflicts(m) {
  if (!m || m.status === "FINISHED") return [];
  return findAthleteConflicts(m, "UPCOMING", true, 45);
}

function renderConsoleConflictAndCheckIn(m, lockedByOther) {
  const conflictEl = document.getElementById("consoleConflictAlert");
  if (conflictEl) {
    const liveConflicts = detectMatchLiveConflicts(m);
    const upcomingConflicts = detectMatchUpcomingConflicts(m);
    if ((liveConflicts.length > 0 || upcomingConflicts.length > 0) && m.status !== "FINISHED") {
      const liveHtml = liveConflicts.length
        ? `<div>🔴 <strong>แจ้งเตือนเร่งด่วน: พบนักกีฬาติดแข่งรายการอื่น (LIVE) อยู่ในขณะนี้!</strong></div>
           <ul style="margin:4px 0 0 18px;font-size:0.8rem;">
             ${liveConflicts
               .slice(0, 5)
               .map((c) => `<li><strong>${esc(c.athleteName)}</strong> (${esc(c.schoolName)}) กำลังแข่ง <strong>${esc(c.liveSport)}</strong> อยู่ที่ ${esc(c.liveVenue)}</li>`)
               .join("")}
           </ul>`
        : "";
      const upcomingHtml = upcomingConflicts.length
        ? `<div style="${liveHtml ? "margin-top:8px;padding-top:8px;border-top:1px dashed #fdba74;" : ""}color:#9a3412;">🟡 <strong>แจ้งเตือนเวลาใกล้กัน (≤ 45 นาที): นักกีฬาในคู่นี้มีคิวแข่งอีกสนาม (${upcomingConflicts.length} รายการ):</strong></div>
           <ul style="margin:4px 0 0 18px;font-size:0.8rem;color:#9a3412;">
             ${upcomingConflicts
               .slice(0, 5)
               .map((c) => `<li><strong>${esc(c.athleteName)}</strong> (${esc(c.schoolName)}) มีคิวแข่ง <strong>${esc(c.liveSport)}</strong> (${esc(c.matchTime)}${c.gapMins !== null ? `, ห่าง ${c.gapMins} นาที` : ""}) ที่ ${esc(c.liveVenue)}</li>`)
               .join("")}
           </ul>`
        : "";
      conflictEl.innerHTML = `${liveHtml}${upcomingHtml}`;
      conflictEl.classList.remove("hidden");
    } else {
      conflictEl.classList.add("hidden");
    }
  }

  const checkInEl = document.getElementById("consoleCheckInBar");
  if (checkInEl) {
    if (m.matchType !== "TRACK" && (m.schoolAId || m.schoolBId) && m.status !== "FINISHED") {
      const nameA = teamLabel(m, "A");
      const nameB = teamLabel(m, "B");
      const okA = !!m.checkedInA;
      const okB = !!m.checkedInB;
      const bothOk = okA && okB;
      const coordLinks = [m.schoolAId, m.schoolBId]
        .filter(Boolean)
        .map((scId) => {
          const c = (state.sportCoordinators || []).find((x) => x.schoolId === scId && x.sportId === m.sportId);
          if (!c) return "";
          const sc = getSchool(scId);
          const tel = sanitizeTelHref(c.phone);
          const lbl = formatPhoneLabel(c.phone);
          return tel
            ? `<a href="tel:${tel}" class="btn btn-outline btn-sm" style="padding:3px 8px;font-size:0.75rem;">📞 ${esc(sc ? sc.shortName : "")}: ${esc(c.name)} (${esc(lbl || tel)})</a>`
            : `<span class="btn btn-outline btn-sm" style="padding:3px 8px;font-size:0.75rem;">📞 ${esc(sc ? sc.shortName : "")}: ${esc(c.name)}${lbl ? ` (${esc(lbl)})` : ""}</span>`;
        })
        .filter(Boolean)
        .join(" ");

      checkInEl.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <strong style="font-size:0.84rem;">📋 รายงานตัว:</strong>
          <button type="button" class="btn btn-sm ${okA ? "btn-success" : "btn-outline"}" onclick="toggleMatchCheckIn('A')" ${lockedByOther ? "disabled" : ""}>
            ${okA ? "✅" : "⬜"} ${esc(nameA)}
          </button>
          <button type="button" class="btn btn-sm ${okB ? "btn-success" : "btn-outline"}" onclick="toggleMatchCheckIn('B')" ${lockedByOther ? "disabled" : ""}>
            ${okB ? "✅" : "⬜"} ${esc(nameB)}
          </button>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          ${
            bothOk
              ? `<span class="badge badge-finished">🟢 พร้อมลงแข่ง (ครบ 2 ทีม)</span>`
              : `<span class="badge badge-upcoming">⏳ รอรายงานตัว</span>`
          }
          ${coordLinks}
        </div>`;
      checkInEl.classList.remove("hidden");
    } else {
      checkInEl.classList.add("hidden");
    }
  }
}

window.toggleMatchCheckIn = async (side) => {
  if (!state.selectedMatchId) return;
  const m = state.matches.find((x) => x.id === state.selectedMatchId);
  if (!m) return;
  const field = side === "A" ? "checkedInA" : "checkedInB";
  try {
    await updateDoc(doc(db, "matches", m.id), { [field]: !m[field] });
    showToast(`อัปเดตสถานะรายงานตัวฝั่ง ${side} แล้ว`, "success");
  } catch (err) {
    showToast("อัปเดตไม่สำเร็จ: " + err.message, "error");
  }
};

window.swapMatchWithNext = async (matchIdArg) => {
  if (state.simMode) return showToast("🧪 อยู่ในโหมดจำลอง — ไม่สามารถสลับคิวจริงได้", "info");
  const id = matchIdArg || state.selectedMatchId;
  if (!id) return;
  const m = state.matches.find((x) => x.id === id);
  if (!m) return;

  const spM = getSport(m.sportId);
  const mVenue = (m.venue || "").trim();
  const mSportName = (spM?.name || "").trim();
  const sortByTime = (a, b) => {
    const ta = parseApproxTimeToMins(a.approxTime);
    const tb = parseApproxTimeToMins(b.approxTime);
    if (ta !== null && tb !== null && ta !== tb) return ta - tb;
    return String(a.matchTime || "").localeCompare(String(b.matchTime || ""), "th", { numeric: true });
  };

  // Strictly match same venue & same sport first (never swap across unrelated venues/sports)
  const sameDayPool = state.matches.filter((x) => x.matchDate === m.matchDate && x.status === "UPCOMING" && x.id !== m.id);
  let candidates = sameDayPool.filter((x) => mVenue && (x.venue || "").trim() === mVenue && (getSport(x.sportId)?.name || "").trim() === mSportName);
  if (!candidates.length && mVenue) {
    candidates = sameDayPool.filter((x) => (x.venue || "").trim() === mVenue);
  }
  if (!candidates.length) {
    candidates = sameDayPool.filter((x) => x.sportId === m.sportId);
  }
  const ordered = [m, ...candidates].sort(sortByTime);
  const myIdx = ordered.findIndex((x) => x.id === m.id);
  const nextMatch = ordered[myIdx + 1] || candidates.sort(sortByTime)[0];
  if (!nextMatch) {
    return showToast("ไม่พบคู่ถัดไปที่รอแข่งในกีฬา/สนามเดียวกันสำหรับสลับคิว", "error");
  }
  const mLabel = m.matchType === "TRACK" ? `${spM.name} (${m.stage})` : `${teamLabel(m, "A")} vs ${teamLabel(m, "B")}`;
  const spN = getSport(nextMatch.sportId);
  const nLabel = nextMatch.matchType === "TRACK" ? `${spN.name} (${nextMatch.stage})` : `${teamLabel(nextMatch, "A")} vs ${teamLabel(nextMatch, "B")}`;
  if (!confirm(`⏭️ ยืนยันสลับคิวการแข่งขัน (สนามเดียวกัน)?\n\nให้ "${nLabel}" (${nextMatch.matchTime}${nextMatch.approxTime ? ` • ${nextMatch.approxTime}` : ""}) ขึ้นมาแข่งก่อน\nและเลื่อน "${mLabel}" (${m.matchTime}${m.approxTime ? ` • ${m.approxTime}` : ""}) ไปต่อคิวแทน`)) {
    return;
  }
  try {
    await updateDoc(doc(db, "matches", m.id), { matchTime: nextMatch.matchTime, approxTime: nextMatch.approxTime || "" });
    await updateDoc(doc(db, "matches", nextMatch.id), { matchTime: m.matchTime, approxTime: m.approxTime || "" });
    logAuditEvent("SWAP_MATCH_QUEUE", "matches", m.id, `สลับคิว ${mLabel} ↔ ${nLabel} (${mVenue || spM.name})`);
    showToast("⏭️ สลับคิวให้คู่ถัดไปในสนามเดียวกันแข่งก่อนเรียบร้อย!", "success");
  } catch (err) {
    showToast("สลับคิวไม่สำเร็จ: " + err.message, "error");
  }
};

window.postponeMatchToNextDay = async (matchId) => {
  if (state.simMode) return showToast("🧪 อยู่ในโหมดจำลอง — ไม่สามารถเลื่อนวันจริงได้", "info");
  const m = state.matches.find((x) => x.id === matchId);
  if (!m) return;
  const d = new Date(m.matchDate + "T00:00:00");
  if (isNaN(d.getTime())) return showToast("รูปแบบวันที่ไม่ถูกต้อง", "error");
  d.setDate(d.getDate() + 1);
  const nextDate = d.toISOString().slice(0, 10);
  if (!confirm(`🗓️ ยืนยันเลื่อนคู่นี้ไปแข่งวันถัดไป (${nextDate}) เป็นคิวแรกของวัน?`)) return;
  const tag = `⚡ เลื่อนมาจาก ${m.matchDate}`;
  const newNotes = m.notes ? `${m.notes} (${tag})` : tag;
  try {
    await updateDoc(doc(db, "matches", m.id), {
      matchDate: nextDate,
      matchTime: "00 คู่ตกค้าง (แข่งก่อน)",
      status: "UPCOMING",
      activeRefereeId: null,
      activeRefereeName: null,
      notes: newNotes,
    });
    showToast(`🗓️ เลื่อนไปวันที่ ${nextDate} เป็นคิวแรกเรียบร้อย!`, "success");
  } catch (err) {
    showToast("เลื่อนวันไม่สำเร็จ: " + err.message, "error");
  }
};

// ==================== STUDENT SCHEDULE CONFLICT ALERTS & QUEUE-HOLD REQUESTS ====================
let schoolConflictSevFilter = "ALL";

function getDismissedSchoolConflicts() {
  try {
    return new Set(JSON.parse(localStorage.getItem("sportscore_dismissed_conflicts_v1") || "[]"));
  } catch (_) {
    return new Set();
  }
}

function saveDismissedSchoolConflicts(setObj) {
  try {
    localStorage.setItem("sportscore_dismissed_conflicts_v1", JSON.stringify([...setObj]));
  } catch (_) {}
}

function computeAthleteScheduleConflicts(scopeSchoolId = null) {
  const activeMatches = (state.matches || []).filter((m) => m && m.status !== "FINISHED");
  if (!activeMatches.length) return [];

  // Map: `${schoolId}|${normName}` -> { schoolId, athleteName, entries: [{ match, sport, mins }] }
  const byAthlete = new Map();
  activeMatches.forEach((m) => {
    const sp = getSport(m.sportId);
    const mins = parseApproxTimeToMins(m.approxTime);
    const aths = getAthletesForMatch(m);
    const seenInMatch = new Set();
    aths.forEach((a) => {
      if (!a.schoolId || !a.norm) return;
      if (scopeSchoolId && a.schoolId !== scopeSchoolId) return;
      const key = `${a.schoolId}|${a.norm}`;
      if (seenInMatch.has(key)) return;
      seenInMatch.add(key);
      if (!byAthlete.has(key)) {
        byAthlete.set(key, { schoolId: a.schoolId, norm: a.norm, athleteName: a.fullName, entries: [] });
      }
      byAthlete.get(key).entries.push({ match: m, sport: sp, mins });
    });
  });

  const conflicts = [];
  const seenPairs = new Set();
  byAthlete.forEach((group) => {
    const entries = group.entries;
    if (entries.length < 2) return;
    const sc = getSchool(group.schoolId);
    const schoolName = sc ? sc.shortName || sc.name : group.schoolId;

    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const eA = entries[i];
        const eB = entries[j];
        const mA = eA.match;
        const mB = eB.match;
        if (mA.id === mB.id) continue;
        // Skip two matches in the exact same sport/category unless one is LIVE and another is LIVE (impossible normally) or exact same time
        const isLivePair = mA.status === "LIVE" || mB.status === "LIVE";
        const sameDate = Boolean(mA.matchDate && mB.matchDate && mA.matchDate === mB.matchDate);
        if (!isLivePair && !sameDate) continue;

        let gapMins = null;
        if (sameDate && eA.mins !== null && eB.mins !== null) {
          gapMins = Math.abs(eA.mins - eB.mins);
        }

        let severity = null;
        if (isLivePair && (sameDate || (mA.status === "LIVE" && mB.status === "LIVE"))) {
          if (gapMins === null || gapMins <= 60 || (mA.status === "LIVE" && mB.status === "LIVE")) {
            severity = "LIVE";
          }
        }
        if (!severity && sameDate && gapMins !== null) {
          if (gapMins <= 20) severity = "EXACT";
          else if (gapMins <= 45) severity = "CLOSE";
        }
        if (!severity) continue;

        // Avoid flagging two sequential matches of the exact same sportId (same team can't play itself at 2 times unless schedule bug)
        if (mA.sportId === mB.sportId && severity === "CLOSE") continue;

        const pairIds = [mA.id, mB.id].sort();
        const conflictKey = `${group.schoolId}__${group.norm}__${pairIds[0]}__${pairIds[1]}`;
        if (seenPairs.has(conflictKey)) continue;
        seenPairs.add(conflictKey);

        // Prefer placing LIVE or earlier match first
        let first = eA;
        let second = eB;
        if ((eB.match.status === "LIVE" && eA.match.status !== "LIVE") || (eA.mins !== null && eB.mins !== null && eB.mins < eA.mins)) {
          first = eB;
          second = eA;
        }

        conflicts.push({
          conflictKey,
          severity, // "LIVE" | "EXACT" | "CLOSE"
          gapMins,
          date: first.match.matchDate || second.match.matchDate || "",
          schoolId: group.schoolId,
          schoolName,
          athleteName: group.athleteName,
          matchA: first.match,
          sportA: first.sport,
          matchB: second.match,
          sportB: second.sport,
        });
      }
    }
  });

  const sevOrder = { LIVE: 0, EXACT: 1, CLOSE: 2 };
  conflicts.sort((a, b) => {
    const ds = sevOrder[a.severity] - sevOrder[b.severity];
    if (ds !== 0) return ds;
    const dd = (a.date || "").localeCompare(b.date || "");
    if (dd !== 0) return dd;
    return (parseApproxTimeToMins(a.matchA.approxTime) ?? 9999) - (parseApproxTimeToMins(b.matchA.approxTime) ?? 9999);
  });
  return conflicts;
}

function formatConflictMatchSummary(m, sp) {
  const isTrack = m.matchType === "TRACK";
  const pairTxt = isTrack ? `🏃 ลู่วิ่ง (${m.stage || ""})` : `${teamLabel(m, "A")} vs ${teamLabel(m, "B")}`;
  const liveTag = m.status === "LIVE" ? `<span class="badge badge-live" style="margin-left:4px;">🔴 LIVE</span>` : "";
  return `
    <div class="conflict-match-pill ${m.status === "LIVE" ? "is-live" : ""}">
      <div style="font-weight:700;color:var(--primary);">${esc(sp.icon || "🏅")} ${esc(sp.name || "-")}${sp.category ? ` (${esc(sp.category)})` : ""}${liveTag}</div>
      <div>${esc(pairTxt)}</div>
      <div class="muted" style="font-size:0.76rem;">📅 ${esc(formatShortThaiDate(m.matchDate))} • ⏰ ${esc(m.approxTime || "-")} (${esc(m.matchTime || "")}) • 📍 ${esc(m.venue || "-")}</div>
    </div>`;
}

function renderSchoolConflictsPanel() {
  const role = state.userProfile?.role;
  if (role !== "school" && role !== "admin") return;
  const schoolId = getActiveSchoolIdForPortal();
  const listEl = document.getElementById("schoolConflictList");
  const statsEl = document.getElementById("schoolConflictStatsBar");
  const badgeEl = document.getElementById("schoolConflictTabBadge");
  if (!listEl) return;

  if (!schoolId) {
    listEl.innerHTML = `<div class="empty-state">กรุณาเลือกโรงเรียนก่อน</div>`;
    if (badgeEl) badgeEl.classList.add("hidden");
    return;
  }

  const dismissed = getDismissedSchoolConflicts();
  const allConflicts = computeAthleteScheduleConflicts(schoolId);
  const visibleAll = allConflicts.filter((c) => !dismissed.has(c.conflictKey));
  const liveCount = visibleAll.filter((c) => c.severity === "LIVE").length;
  const exactCount = visibleAll.filter((c) => c.severity === "EXACT").length;
  const closeCount = visibleAll.filter((c) => c.severity === "CLOSE").length;

  if (badgeEl) {
    badgeEl.textContent = String(visibleAll.length);
    badgeEl.classList.toggle("hidden", visibleAll.length === 0);
  }

  if (statsEl) {
    const hiddenCount = allConflicts.length - visibleAll.length;
    statsEl.innerHTML = `
      <span class="conflict-stat-chip sev-live">🔴 กำลังแข่ง LIVE ชนอยู่: ${liveCount}</span>
      <span class="conflict-stat-chip sev-exact">🟠 ชนเวลาตรง (0–20 นาที): ${exactCount}</span>
      <span class="conflict-stat-chip sev-close">🟡 กระชั้นชิด (21–45 นาที): ${closeCount}</span>
      ${
        hiddenCount > 0
          ? `<button type="button" class="btn btn-outline btn-sm" onclick="clearDismissedSchoolConflicts()" style="font-size:0.76rem;">👁️ แสดงรายการที่ซ่อนไว้ (${hiddenCount})</button>`
          : ""
      }`;
  }

  const filtered = visibleAll.filter((c) => {
    if (schoolConflictSevFilter === "DIRECT") return c.severity === "LIVE" || c.severity === "EXACT";
    if (schoolConflictSevFilter === "CLOSE") return c.severity === "CLOSE";
    return true;
  });

  if (!filtered.length) {
    listEl.innerHTML = `<div class="empty-state">${
      visibleAll.length === 0
        ? "✅ ไม่พบนักกีฬาในโรงเรียนของคุณที่เวลาแข่งชนกันหรือกระชั้นชิด (หรือยังไม่ได้ส่งรายชื่อนักกีฬาเข้าระบบ)"
        : "ไม่พบรายการในระดับความเร่งด่วนที่เลือก"
    }</div>`;
  } else {
    const isLocked = Boolean(state.registrationLocked && role !== "admin");
    listEl.innerHTML = filtered
      .map((c) => {
        const sevLabel =
          c.severity === "LIVE"
            ? `<span class="badge badge-live">🔴 กำลังแข่ง LIVE อีกสนาม!</span>`
            : c.severity === "EXACT"
              ? `<span class="badge" style="background:#fee2e2;color:#991b1b;">🔴 ชนตรง (ห่าง ${c.gapMins ?? 0} นาที)</span>`
              : `<span class="badge" style="background:#fef9c3;color:#854d0e;">🟡 กระชั้นชิด (ห่าง ${c.gapMins ?? 0} นาที)</span>`;
        const targetMatch =
          c.matchB.matchType !== "TRACK" && c.matchB.status === "UPCOMING"
            ? c.matchB
            : c.matchA.matchType !== "TRACK" && c.matchA.status === "UPCOMING"
              ? c.matchA
              : c.matchB;
        const subSportId = targetMatch.sportId || c.matchB.sportId;
        return `
          <div class="conflict-card sev-${c.severity.toLowerCase()}">
            <div class="conflict-card-top">
              <div>
                <strong>🏃 ${esc(c.athleteName)}</strong>
                <span class="muted" style="font-size:0.8rem;">• ${esc(c.schoolName)}</span>
              </div>
              <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                ${sevLabel}
              </div>
            </div>
            <div class="conflict-pair-grid">
              ${formatConflictMatchSummary(c.matchA, c.sportA)}
              ${formatConflictMatchSummary(c.matchB, c.sportB)}
            </div>
            <div class="conflict-card-actions">
              <button type="button" class="btn btn-outline btn-sm" onclick="jumpToSubstituteAthlete('${esc(subSportId)}', '${esc(c.athleteName)}')" title="${isLocked ? "ปิดรับสมัครแล้ว — ดูรายชื่อและเตรียมตัวสำรองในทีม" : "ไปหน้ารายชื่อนักกีฬาเพื่อสลับตัวสำรอง"}">
                🔄 ${isLocked ? "ดูรายชื่อทีมนี้" : "เปลี่ยนตัวสำรอง / แก้รายชื่อ"}
              </button>
              <button type="button" class="btn btn-outline btn-sm" onclick="dismissSchoolConflictLocal('${esc(c.conflictKey)}')" style="margin-left:auto;font-size:0.76rem;">
                ✓ รับทราบ / เตรียมตัวสำรองแล้ว (ซ่อน)
              </button>
            </div>
          </div>`;
      })
      .join("");
  }
}

function renderAdminConflictsPanel() {
  if (state.userProfile?.role !== "admin") return;
  const listEl = document.getElementById("admConflictList");
  const statsEl = document.getElementById("admConflictStatsBar");
  const badgeEl = document.getElementById("adminConflictTabBadge");
  if (!listEl) return;

  const allConflicts = computeAthleteScheduleConflicts(null);
  const urgentConflicts = allConflicts.filter((c) => c.severity === "LIVE" || c.severity === "EXACT");

  if (badgeEl) {
    badgeEl.textContent = String(urgentConflicts.length);
    badgeEl.classList.toggle("hidden", urgentConflicts.length === 0);
  }

  // 2. Populate filter dropdowns cleanly
  const dateSel = document.getElementById("admConflictDateFilter");
  const sportSel = document.getElementById("admConflictSportFilter");
  const venueSel = document.getElementById("admConflictVenueFilter");
  const schoolSel = document.getElementById("admConflictSchoolFilter");

  if (dateSel) {
    const prev = dateSel.value || "ALL";
    const dates = [...new Set(allConflicts.map((c) => c.date).filter(Boolean))].sort();
    dateSel.innerHTML = `<option value="ALL">📅 ทุกวันแข่ง</option>` + dates.map((d) => `<option value="${esc(d)}">📅 ${esc(formatShortThaiDate(d))}</option>`).join("");
    dateSel.value = dates.includes(prev) ? prev : "ALL";
  }
  if (sportSel) {
    const prev = sportSel.value || "ALL";
    const sports = [...new Set(allConflicts.flatMap((c) => [c.sportA?.name, c.sportB?.name]).filter(Boolean))].sort();
    sportSel.innerHTML = `<option value="ALL">🏅 ทุกชนิดกีฬา</option>` + sports.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join("");
    sportSel.value = sports.includes(prev) ? prev : "ALL";
  }
  if (venueSel) {
    const prev = venueSel.value || "ALL";
    const venues = [...new Set(allConflicts.flatMap((c) => [(c.matchA.venue || "").trim(), (c.matchB.venue || "").trim()]).filter(Boolean))].sort();
    venueSel.innerHTML = `<option value="ALL">📍 ทุกสนามแข่งขัน</option>` + venues.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join("");
    venueSel.value = venues.includes(prev) ? prev : "ALL";
  }
  if (schoolSel) {
    const prev = schoolSel.value || "ALL";
    const scs = [...new Map(allConflicts.map((c) => [c.schoolId, c.schoolName])).entries()].sort((a, b) => a[1].localeCompare(b[1], "th"));
    schoolSel.innerHTML = `<option value="ALL">🏫 ทุกโรงเรียน</option>` + scs.map(([id, nm]) => `<option value="${esc(id)}">${esc(nm)}</option>`).join("");
    schoolSel.value = scs.some(([id]) => id === prev) ? prev : "ALL";
  }

  const sevVal = document.getElementById("admConflictSevFilter")?.value || "ALL";
  const dateVal = dateSel?.value || "ALL";
  const sportVal = sportSel?.value || "ALL";
  const venueVal = venueSel?.value || "ALL";
  const schoolVal = schoolSel?.value || "ALL";

  const filtered = allConflicts.filter((c) => {
    if (sevVal === "DIRECT" && c.severity !== "LIVE" && c.severity !== "EXACT") return false;
    if (sevVal === "CLOSE" && c.severity !== "CLOSE") return false;
    if (dateVal !== "ALL" && c.date !== dateVal) return false;
    if (sportVal !== "ALL" && c.sportA?.name !== sportVal && c.sportB?.name !== sportVal) return false;
    if (venueVal !== "ALL" && (c.matchA.venue || "").trim() !== venueVal && (c.matchB.venue || "").trim() !== venueVal) return false;
    if (schoolVal !== "ALL" && c.schoolId !== schoolVal) return false;
    return true;
  });

  if (statsEl) {
    const liveC = filtered.filter((c) => c.severity === "LIVE").length;
    const exactC = filtered.filter((c) => c.severity === "EXACT").length;
    const closeC = filtered.filter((c) => c.severity === "CLOSE").length;
    statsEl.innerHTML = `
      <span class="conflict-stat-chip sev-live">🔴 กำลังแข่ง LIVE ชนอยู่: ${liveC}</span>
      <span class="conflict-stat-chip sev-exact">🟠 ชนเวลาตรง (0–20 นาที): ${exactC}</span>
      <span class="conflict-stat-chip sev-close">🟡 กระชั้นชิด (21–45 นาที): ${closeC}</span>`;
  }

  if (!filtered.length) {
    listEl.innerHTML = `<div class="empty-state">✅ ไม่พบนักกีฬาแข่งซ้อนหรือเวลาใกล้กันตามเงื่อนไขที่เลือก</div>`;
    return;
  }

  listEl.innerHTML = filtered
    .slice(0, 80)
    .map((c) => {
      const sevBadge =
        c.severity === "LIVE"
          ? `<span class="badge badge-live">🔴 กำลังแข่ง LIVE อีกสนาม!</span>`
          : c.severity === "EXACT"
            ? `<span class="badge" style="background:#fee2e2;color:#991b1b;">🔴 ชนตรง (ห่าง ${c.gapMins ?? 0} นาที)</span>`
            : `<span class="badge" style="background:#fef9c3;color:#854d0e;">🟡 กระชั้นชิด (ห่าง ${c.gapMins ?? 0} นาที)</span>`;
      const targetMatch =
        c.matchB.matchType !== "TRACK" && c.matchB.status === "UPCOMING"
          ? c.matchB
          : c.matchA.matchType !== "TRACK" && c.matchA.status === "UPCOMING"
            ? c.matchA
            : c.matchB;
      return `
        <div class="conflict-card sev-${c.severity.toLowerCase()}">
          <div class="conflict-card-top">
            <div>
              <strong>🏫 ${esc(c.schoolName)}</strong> • นักกีฬา: <strong>${esc(c.athleteName)}</strong>
            </div>
            ${sevBadge}
          </div>
          <div class="conflict-pair-grid">
            ${formatConflictMatchSummary(c.matchA, c.sportA)}
            ${formatConflictMatchSummary(c.matchB, c.sportB)}
          </div>
          <div class="conflict-card-actions">
            ${
              targetMatch.status === "UPCOMING"
                ? `<button type="button" class="btn btn-outline btn-sm" onclick="swapMatchWithNext('${esc(targetMatch.id)}')">⏭️ สลับคิว (${esc(getSport(targetMatch.sportId).name)})</button>`
                : ""
            }
            <button type="button" class="btn btn-outline btn-sm" onclick="adminEditConflictMatch('${esc(c.matchA.id)}')">✏️ ขยับเวลา: ${esc(c.sportA.name)}</button>
            <button type="button" class="btn btn-outline btn-sm" onclick="adminEditConflictMatch('${esc(c.matchB.id)}')">✏️ ขยับเวลา: ${esc(c.sportB.name)}</button>
          </div>
        </div>`;
    })
    .join("");
}

window.jumpToSubstituteAthlete = (sportId, athleteName) => {
  const athBtn = document.querySelector('#schoolSubTabs .pill-btn[data-schooltab="athletes"]');
  if (athBtn) athBtn.click();
  const spFilter = document.getElementById("ownAthSportFilter");
  const searchEl = document.getElementById("ownAthSearch");
  if (spFilter && sportId) {
    spFilter.value = sportId;
    spFilter.dispatchEvent(new Event("change"));
  }
  if (searchEl && athleteName) {
    searchEl.value = athleteName;
    searchEl.dispatchEvent(new Event("input"));
  }
  document.getElementById("ownAthletesBody")?.scrollIntoView({ behavior: "smooth", block: "center" });
  if (state.registrationLocked && state.userProfile?.role !== "admin") {
    showToast("🔒 ปิดรับสมัครแล้ว ไม่สามารถแก้ไขรายชื่อในระบบได้ กรุณาเตรียมตัวสำรองในทีมไว้ลงแทนครับ", "info");
  }
};

window.dismissSchoolConflictLocal = (conflictKey) => {
  const set = getDismissedSchoolConflicts();
  set.add(conflictKey);
  saveDismissedSchoolConflicts(set);
  renderSchoolConflictsPanel();
  showToast("ซ่อนรายการเตือนนี้ชั่วคราวแล้ว", "info");
};

window.clearDismissedSchoolConflicts = () => {
  saveDismissedSchoolConflicts(new Set());
  renderSchoolConflictsPanel();
};

window.adminEditConflictMatch = (matchId) => {
  const mBtn = document.querySelector('#adminSubTabs .pill-btn[data-subtab="matches"]');
  if (mBtn) mBtn.click();
  setTimeout(() => {
    window.editMatch?.(matchId);
    document.getElementById("admMatchFormCard")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, 60);
};

document.getElementById("schoolConflictSeverityTabs")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-sev]");
  if (!btn) return;
  schoolConflictSevFilter = btn.dataset.sev || "ALL";
  document.querySelectorAll("#schoolConflictSeverityTabs .pill-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.sev === schoolConflictSevFilter);
  });
  renderSchoolConflictsPanel();
});

[
  "admConflictSevFilter",
  "admConflictDateFilter",
  "admConflictSportFilter",
  "admConflictVenueFilter",
  "admConflictSchoolFilter",
].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", renderAdminConflictsPanel);
});

// ==================== SCHOOL MAIN COORDINATORS (MULTI-CONTACT) ====================
function getSchoolCoordinatorsList(sc) {
  if (!sc) return [];
  if (Array.isArray(sc.coordinators) && sc.coordinators.length > 0) {
    return sc.coordinators
      .filter((c) => c && (c.name || c.phone))
      .map((c) => ({
        name: String(c.name || "").trim(),
        role: String(c.role || "ผู้ประสานงาน").trim(),
        phone: String(c.phone || "").trim(),
      }));
  }
  if (sc.coordinator || sc.phone) {
    return [
      {
        name: String(sc.coordinator || "ผู้ประสานงานหลัก").trim(),
        role: "ผู้ประสานงานหลัก",
        phone: String(sc.phone || "").trim(),
      },
    ];
  }
  return [];
}

function renderSchoolMainCoords() {
  const tbody = document.getElementById("schoolMainCoordsBody");
  const activeScId = getActiveSchoolIdForPortal();
  if (!tbody || !state.user || !activeScId) return;
  const sc = getSchool(activeScId);
  const list = getSchoolCoordinatorsList(sc);
  tbody.innerHTML = list.length
    ? list
        .map(
          (c, idx) => `
      <tr>
        <td><strong>${esc(c.name || "-")}</strong><br><span class="muted" style="font-size:0.75rem;">${esc(c.role || "ผู้ประสานงาน")}</span></td>
        <td>${(() => { const tel = sanitizeTelHref(c.phone); const lbl = formatPhoneLabel(c.phone); return tel ? `<a class="btn btn-outline btn-sm" href="tel:${tel}">📞 ${esc(lbl || tel)}</a>` : (lbl ? `<span>${esc(lbl)}</span>` : `<span class="muted">-</span>`); })()}</td>
        <td><button type="button" class="btn btn-danger btn-sm" onclick="deleteSchoolMainCoord(${idx})">ลบ</button></td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="3" class="empty-state">ยังไม่ได้เพิ่มผู้ประสานงานหลักของโรงเรียน</td></tr>`;
}

document.getElementById("schoolMainCoordForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.user) return;
  const targetSchoolId = getActiveSchoolIdForPortal();
  if (!targetSchoolId) return showToast("กรุณาเลือกโรงเรียนก่อน", "error");
  const sc = getSchool(targetSchoolId);
  const name = document.getElementById("scMainCoordName").value.trim();
  const role = (document.getElementById("scMainCoordRole")?.value || "ผู้ประสานงานหลัก").trim();
  const phone = document.getElementById("scMainCoordPhone").value.trim();
  if (!name || !phone) return showToast("กรุณากรอกชื่อและเบอร์โทรศัพท์", "error");

  const currentList = getSchoolCoordinatorsList(sc);
  if (currentList.length >= 20) {
    return showToast("เพิ่มผู้ประสานงานได้สูงสุด 20 คนต่อโรงเรียน", "error");
  }
  const nextList = [...currentList, { name, role, phone }];
  try {
    await updateDoc(doc(db, "schools", targetSchoolId), {
      coordinators: nextList,
      coordinator: nextList[0]?.name || "",
      phone: nextList[0]?.phone || "",
    });
    e.target.reset();
    if (document.getElementById("scMainCoordRole")) document.getElementById("scMainCoordRole").value = "ผู้ประสานงานหลัก";
    showToast("เพิ่มผู้ประสานงานโรงเรียนเรียบร้อย", "success");
  } catch (err) {
    showToast("บันทึกไม่สำเร็จ: " + err.message, "error");
  }
});

window.deleteSchoolMainCoord = async (idx) => {
  if (!state.user) return;
  const targetSchoolId = getActiveSchoolIdForPortal();
  if (!targetSchoolId) return;
  const sc = getSchool(targetSchoolId);
  const currentList = getSchoolCoordinatorsList(sc);
  if (idx < 0 || idx >= currentList.length) return;
  if (!(await showConfirmDialog({ title: "ยืนยันลบผู้ประสานงาน", previewHtml: `<div><strong>${esc(currentList[idx].name)}</strong></div>`, message: "ต้องการลบรายชื่อผู้ประสานงานนี้ออกจากโรงเรียนใช่หรือไม่?" }))) return;
  const nextList = currentList.filter((_, i) => i !== idx);
  try {
    await updateDoc(doc(db, "schools", targetSchoolId), {
      coordinators: nextList,
      coordinator: nextList[0]?.name || "",
      phone: nextList[0]?.phone || "",
    });
    showToast("ลบผู้ประสานงานเรียบร้อย", "info");
  } catch (err) {
    showToast("ลบไม่สำเร็จ: " + err.message, "error");
  }
};

// ==================== SPORT-SPECIFIC COORDINATORS ====================
function formatSportCoordDisplay(c) {
  if (c.sportName) {
    const isTrackAll = c.sportName === "TRACK_ALL";
    const title = isTrackAll ? "กรีฑา (ทุกรายการวิ่ง)" : c.sportName;
    const icon = isTrackAll ? "🏃‍♂️" : (c.sportIcon || "🏅");
    const lvlTxt = !c.scopeLevel || c.scopeLevel === "ALL" ? "ทุกระดับชั้น" : c.scopeLevel;
    const genTxt = !c.scopeGender || c.scopeGender === "ALL" ? "ชาย & หญิง" : c.scopeGender;
    return { icon, title, subtitle: `${lvlTxt} • ${genTxt}` };
  }
  const sp = getSport(c.sportId);
  return { icon: sp.icon || "🏅", title: sp.name || "-", subtitle: sp.category || "" };
}

function doesSportCoordMatchSport(c, sportId) {
  if (!sportId || sportId === "ALL") return true;
  if (c.sportId && c.sportId === sportId) return true;
  if (!c.sportName) return false;
  const sp = getSport(sportId);
  if (!sp || !sp.name) return false;
  if (c.sportName === "TRACK_ALL") {
    if ((sp.sportType || "TEAM") !== "TRACK") return false;
  } else if (c.sportName !== sp.name) {
    return false;
  }
  if (c.scopeLevel && c.scopeLevel !== "ALL" && extractSportLevel(sp.category) !== c.scopeLevel) {
    return false;
  }
  if (c.scopeGender && c.scopeGender !== "ALL" && !matchesSportGender(sp, c.scopeGender)) {
    return false;
  }
  return true;
}

function renderSchoolSportCoords() {
  const tbody = document.getElementById("schoolSportCoordsBody");
  const activeScId = getActiveSchoolIdForPortal();
  if (!tbody || !state.user || !activeScId) return;
  const mine = (state.sportCoordinators || []).filter((c) => c.schoolId === activeScId);
  tbody.innerHTML = mine.length
    ? mine
        .map((c) => {
          const disp = formatSportCoordDisplay(c);
          return `
        <tr>
          <td>${esc(disp.icon)} <strong>${esc(disp.title)}</strong><br><span class="muted" style="font-size:0.74rem;">${esc(disp.subtitle)}</span></td>
          <td><strong>${esc(c.name)}</strong><br><span class="muted" style="font-size:0.78rem;">📞 ${esc(c.phone)}${c.lineId ? ` • LINE: ${esc(c.lineId)}` : ""}</span></td>
          <td><button type="button" class="btn btn-danger btn-sm" onclick="deleteSportCoord('${esc(c.id)}')">ลบ</button></td>
        </tr>`;
        })
        .join("")
    : `<tr><td colspan="3" class="empty-state">ยังไม่ได้เพิ่มครูผู้ดูแลประจำชนิดกีฬา</td></tr>`;
}

document.getElementById("schoolSportCoordForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.user) return;
  const targetSchoolId = getActiveSchoolIdForPortal();
  if (!targetSchoolId) return showToast("กรุณาเลือกโรงเรียนก่อน", "error");
  const sportName = document.getElementById("scCoordSport").value;
  const matchedSp = (state.sports || []).find((s) => s.name === sportName);
  const sportIcon = sportName === "TRACK_ALL" ? "🏃‍♂️" : (matchedSp?.icon || "🏅");
  const scopeLevel = document.getElementById("scCoordLevel")?.value || "ALL";
  const scopeGender = document.getElementById("scCoordGender")?.value || "ALL";
  const payload = {
    schoolId: targetSchoolId,
    sportName,
    sportIcon,
    scopeLevel,
    scopeGender,
    sportId: null,
    name: document.getElementById("scCoordName").value.trim(),
    phone: document.getElementById("scCoordPhone").value.trim(),
    lineId: document.getElementById("scCoordLine").value.trim(),
  };
  try {
    await addDoc(collection(db, "sport_coordinators"), payload);
    e.target.reset();
    showToast("บันทึกครูผู้ดูแลประจำชนิดกีฬาเรียบร้อย", "success");
  } catch (err) {
    showToast("บันทึกไม่สำเร็จ: " + err.message, "error");
  }
});

window.deleteSportCoord = async (id) => {
  if (!(await showConfirmDialog({ title: "ยืนยันลบผู้ดูแลกีฬา", message: "ต้องการลบรายชื่อผู้ดูแลกีฬานี้ออกจากระบบใช่หรือไม่?" }))) return;
  try {
    await deleteDoc(doc(db, "sport_coordinators", id));
    showToast("ลบข้อมูลเรียบร้อย", "info");
  } catch (err) {
    showToast("ลบไม่สำเร็จ: " + err.message, "error");
  }
};

// ==================== OFFICIAL REPORT EXPORT (EXCEL .XLSX & PDF) ====================
function buildOfficialReportData() {
  const counts = {};
  const ensure = (id, name) => {
    if (!id) return null;
    if (!counts[id]) counts[id] = { id, name: name || "ไม่ระบุ", gold: 0, silver: 0, bronze: 0 };
    return counts[id];
  };
  state.schools.forEach((s) => ensure(s.id, s.shortName || s.name));
  state.matches.forEach((m) => {
    if (m.status !== "FINISHED") return;
    const stage = (m.stage || "").trim();
    if (m.matchType === "TRACK") {
      if (stage.includes("ชิงชนะเลิศ")) {
        (m.lanes || []).forEach((l) => {
          if ((l.dqStatus || "OK") !== "OK" || !l.schoolId) return;
          const sc = ensure(l.schoolId, getSchool(l.schoolId)?.shortName);
          if (!sc) return;
          if (l.rank === 1) sc.gold += 1;
          else if (l.rank === 2) sc.silver += 1;
          else if (l.rank === 3) sc.bronze += 1;
        });
      }
      return;
    }
    if (stage.includes("ชิงชนะเลิศ") && !stage.includes("อันดับ 3") && !stage.includes("ที่ 3")) {
      if (m.winnerSchoolId) {
        const loseId = m.winnerSchoolId === m.schoolAId ? m.schoolBId : m.schoolAId;
        const w = ensure(m.winnerSchoolId, getSchool(m.winnerSchoolId)?.shortName);
        if (w) w.gold += 1;
        const l = ensure(loseId, getSchool(loseId)?.shortName);
        if (l) l.silver += 1;
      }
    } else if (stage.includes("อันดับ 3") || stage.includes("ที่ 3")) {
      if (m.winnerSchoolId) {
        const w = ensure(m.winnerSchoolId, getSchool(m.winnerSchoolId)?.shortName);
        if (w) w.bronze += 1;
      }
    } else if (
      (stage.includes("รองชนะเลิศ") || stage.includes("4 ทีม")) &&
      !state.matches.some((x) => x.sportId === m.sportId && x.matchType !== "TRACK" && ((x.stage || "").includes("อันดับ 3") || (x.stage || "").includes("ที่ 3")))
    ) {
      if (m.winnerSchoolId) {
        const loseId = m.winnerSchoolId === m.schoolAId ? m.schoolBId : m.schoolAId;
        const l = ensure(loseId, getSchool(loseId)?.shortName);
        if (l) l.bronze += 1;
      }
    }
  });

  const medalRows = Object.values(counts)
    .sort((a, b) => b.gold - a.gold || b.silver - a.silver || b.bronze - a.bronze || a.name.localeCompare(b.name))
    .map((r, idx) => ({
      rank: idx + 1,
      name: r.name,
      gold: r.gold,
      silver: r.silver,
      bronze: r.bronze,
      total: r.gold + r.silver + r.bronze,
    }));

  const sportChampions = state.sports.map((sp) => {
    const fin = state.matches.filter((m) => m.sportId === sp.id && m.status === "FINISHED");
    let first = "-", second = "-", third = "-";
    if (sp.sportType === "TRACK") {
      const fm = fin.find((m) => (m.stage || "").includes("ชิงชนะเลิศ"));
      if (fm) {
        const l1 = (fm.lanes || []).find((l) => l.rank === 1 && (l.dqStatus || "OK") === "OK");
        const l2 = (fm.lanes || []).find((l) => l.rank === 2 && (l.dqStatus || "OK") === "OK");
        const l3 = (fm.lanes || []).find((l) => l.rank === 3 && (l.dqStatus || "OK") === "OK");
        if (l1) first = getSchool(l1.schoolId)?.shortName || l1.athleteName || "-";
        if (l2) second = getSchool(l2.schoolId)?.shortName || l2.athleteName || "-";
        if (l3) third = getSchool(l3.schoolId)?.shortName || l3.athleteName || "-";
      }
    } else {
      const fm = fin.find((m) => (m.stage || "").includes("ชิงชนะเลิศ") && !(m.stage || "").includes("อันดับ 3") && !(m.stage || "").includes("ที่ 3"));
      if (fm && fm.winnerSchoolId) {
        first = getSchool(fm.winnerSchoolId)?.shortName || "-";
        const loseId = fm.winnerSchoolId === fm.schoolAId ? fm.schoolBId : fm.schoolAId;
        second = getSchool(loseId)?.shortName || "-";
      }
      const hasThirdMatch = state.matches.some(
        (x) => x.sportId === sp.id && x.matchType !== "TRACK" && ((x.stage || "").includes("อันดับ 3") || (x.stage || "").includes("ที่ 3"))
      );
      if (hasThirdMatch) {
        const tm = fin.find((m) => (m.stage || "").includes("อันดับ 3") || (m.stage || "").includes("ที่ 3"));
        if (tm && tm.winnerSchoolId) third = getSchool(tm.winnerSchoolId)?.shortName || "-";
      } else {
        const semiLosers = fin
          .filter((m) => ((m.stage || "").includes("รองชนะเลิศ") || (m.stage || "").includes("4 ทีม")) && m.winnerSchoolId)
          .map((m) => {
            const loseId = m.winnerSchoolId === m.schoolAId ? m.schoolBId : m.schoolAId;
            return getSchool(loseId)?.shortName || "";
          })
          .filter(Boolean);
        if (semiLosers.length) {
          third = [...new Set(semiLosers)].join(", ");
        }
      }
    }
    return { sportName: sp.name, category: sp.category, first, second, third };
  });

  const awardedAthletes = [];
  (state.allAthletes || []).forEach((a) => {
    const award = getSchoolAwardForSport(a.schoolId, a.sportId);
    if (award && !award.includes("เข้าร่วม")) {
      const sc = getSchool(a.schoolId);
      const sp = getSport(a.sportId);
      awardedAthletes.push({
        fullName: a.fullName,
        school: sc ? sc.shortName : "-",
        sport: `${sp.name} (${sp.category})`,
        award,
      });
    }
  });

  return { medalRows, sportChampions, awardedAthletes };
}

async function exportOfficialExcelReport() {
  let xlsxLib = window.XLSX;
  if (!xlsxLib) {
    showToast("⏳ กำลังโหลดไลบรารี Excel...", "info");
    try {
      xlsxLib = await ensureXlsxLoaded();
    } catch (err) {
      return showToast(err.message, "error");
    }
  }
  const { medalRows, sportChampions, awardedAthletes } = buildOfficialReportData();
  const wb = xlsxLib.utils.book_new();

  const sheet1Data = [
    ["อันดับ", "โรงเรียน", "เหรียญทอง", "เหรียญเงิน", "เหรียญทองแดง", "รวมเหรียญ"],
    ...medalRows.map((r) => [r.rank, r.name, r.gold, r.silver, r.bronze, r.total]),
  ];
  xlsxLib.utils.book_append_sheet(wb, xlsxLib.utils.aoa_to_sheet(sheet1Data), "สรุปเหรียญรวม");

  const sheet2Data = [
    ["ชนิดกีฬา", "ประเภท / ช่วงชั้น", "ชนะเลิศ (ที่ 1)", "รองชนะเลิศอันดับ 1 (ที่ 2)", "รองชนะเลิศอันดับ 2 (ที่ 3)"],
    ...sportChampions.map((s) => [s.sportName, s.category, s.first, s.second, s.third]),
  ];
  xlsxLib.utils.book_append_sheet(wb, xlsxLib.utils.aoa_to_sheet(sheet2Data), "สรุปผลทุกชนิดกีฬา");

  const sheet3Data = [
    ["ชื่อ-นามสกุล นักกีฬา", "โรงเรียน", "ชนิดกีฬา", "รางวัลที่ได้รับ"],
    ...(awardedAthletes.length
      ? awardedAthletes.map((a) => [a.fullName, a.school, a.sport, a.award])
      : [["(เข้าสู่ระบบแอดมินก่อนส่งออกเพื่อดึงรายชื่อนักกีฬาทั้งหมด)", "-", "-", "-"]]),
  ];
  xlsxLib.utils.book_append_sheet(wb, xlsxLib.utils.aoa_to_sheet(sheet3Data), "รายชื่อนักกีฬาที่ได้รางวัล");

  xlsxLib.writeFile(wb, `รายงานสรุปผลการแข่งขัน_${new Date().toISOString().slice(0, 10)}.xlsx`);
  showToast("📊 ดาวน์โหลดไฟล์รายงาน Excel (.xlsx) เรียบร้อย!", "success");
}

function printOfficialReport() {
  const area = document.getElementById("officialReportPrintArea");
  if (!area) return;
  const { medalRows, sportChampions } = buildOfficialReportData();
  const cfg = state.certConfig || {};
  const ev = cfg.event_name || "การแข่งขันกีฬาเครือข่ายการศึกษาอำเภอภักดีชุมพล";
  const sg = cfg.signer_name || "ประธานคณะกรรมการจัดการแข่งขัน";

  area.innerHTML = `
    <div style="text-align:center;margin-bottom:16px;">
      <h2 style="margin:0;">รายงานสรุปผลการแข่งขันอย่างเป็นทางการ</h2>
      <p style="margin:4px 0;">${esc(ev)}</p>
      <p style="margin:0;font-size:12px;">ข้อมูล ณ วันที่ ${new Date().toLocaleDateString("th-TH")}</p>
    </div>
    <h3>1. ตารางสรุปเหรียญรางวัลรวมโรงเรียน</h3>
    <table>
      <thead><tr><th>อันดับ</th><th>โรงเรียน</th><th>🥇 ทอง</th><th>🥈 เงิน</th><th>🥉 ทองแดง</th><th>รวม</th></tr></thead>
      <tbody>
        ${medalRows.map((r) => `<tr><td>${r.rank}</td><td>${esc(r.name)}</td><td>${r.gold}</td><td>${r.silver}</td><td>${r.bronze}</td><td><strong>${r.total}</strong></td></tr>`).join("")}
      </tbody>
    </table>
    <h3>2. สรุปผลการแข่งขันแยกตามชนิดกีฬา</h3>
    <table>
      <thead><tr><th>ชนิดกีฬา</th><th>ประเภท / ช่วงชั้น</th><th>🥇 ชนะเลิศ</th><th>🥈 รองฯ อันดับ 1</th><th>🥉 รองฯ อันดับ 2</th></tr></thead>
      <tbody>
        ${sportChampions.map((s) => `<tr><td>${esc(s.sportName)}</td><td>${esc(s.category)}</td><td>${esc(s.first)}</td><td>${esc(s.second)}</td><td>${esc(s.third)}</td></tr>`).join("")}
      </tbody>
    </table>
    <div style="margin-top:36px;text-align:right;padding-right:32px;">
      <p>ลงชื่อ.......................................................</p>
      <p>(${esc(sg)})</p>
    </div>
  `;
  document.body.classList.add("printing-official-report");
  window.print();
}

document.getElementById("exportFullReportExcelBtn")?.addEventListener("click", exportOfficialExcelReport);
document.getElementById("admExportExcelBtn")?.addEventListener("click", exportOfficialExcelReport);
document.getElementById("printOfficialReportBtn")?.addEventListener("click", printOfficialReport);
document.getElementById("admPrintReportBtn")?.addEventListener("click", printOfficialReport);

// ==================== DAILY RESULT SUMMARY REPORT ====================
let dailyRepPreviewMode = "board";

function formatFullThaiDate(dateStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr || "-";
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("th-TH", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

function getDailyTrackRankingRows(m, getSchoolFn = getSchool) {
  return (m.lanes || [])
    .filter((l) => l.schoolId || l.athleteName)
    .map((l) => {
      const sc = l.schoolId ? getSchoolFn(l.schoolId) : null;
      const dq = l.dqStatus || "OK";
      return {
        lane: l.lane,
        schoolId: l.schoolId || "",
        schoolName: sc ? sc.shortName || sc.name : "ไม่ระบุโรงเรียน",
        athleteName: l.athleteName || "",
        timeStr: l.timeStr || "",
        rank: dq === "OK" && l.rank ? Number(l.rank) : null,
        dqStatus: dq,
        qualified: dq === "OK" && Boolean(l.qualified),
      };
    })
    .sort((a, b) => {
      const ra = a.rank || 999;
      const rb = b.rank || 999;
      if (ra !== rb) return ra - rb;
      return (Number(a.lane) || 99) - (Number(b.lane) || 99);
    });
}

function buildDailyReportData(matches, sports, schools, options = {}) {
  const allMatches = Array.isArray(matches) ? matches : [];
  const sportMap = new Map((sports || []).map((s) => [s.id, s]));
  const schoolMap = new Map((schools || []).map((s) => [s.id, s]));
  const getSp = (id) => sportMap.get(id) || { id, name: "ไม่ระบุกีฬา", category: "", icon: "🏅", sportType: "TEAM", scoreUnit: "คะแนน" };
  const getSc = (id) => schoolMap.get(id) || null;
  const labelSide = (m, side) => {
    if (side === "A") {
      const sc = m.schoolAId ? getSc(m.schoolAId) : null;
      return sc ? sc.shortName || sc.name : m.placeholderA || "รอผลสาย";
    }
    const sc = m.schoolBId ? getSc(m.schoolBId) : null;
    return sc ? sc.shortName || sc.name : m.placeholderB || "รอผลสาย";
  };

  const allDates = [...new Set(allMatches.map((m) => (m.matchDate || "").trim()).filter(Boolean))].sort();
  const selectedDate = options.selectedDate && allDates.includes(options.selectedDate) ? options.selectedDate : allDates[0] || "";
  const sportFilter = options.sportFilter || "ALL";
  const onlyFinished = options.onlyFinished !== undefined ? Boolean(options.onlyFinished) : true;
  const includeStandings = options.includeStandings !== undefined ? Boolean(options.includeStandings) : true;
  const includeExtras = options.includeExtras !== undefined ? Boolean(options.includeExtras) : true;

  const dayMatches = allMatches.filter((m) => (m.matchDate || "").trim() === selectedDate);
  const daySportFiltered = dayMatches.filter((m) => {
    if (sportFilter === "ALL") return true;
    return (getSp(m.sportId).name || "") === sportFilter;
  });

  const counts = {
    total: daySportFiltered.length,
    finished: daySportFiltered.filter((m) => m.status === "FINISHED").length,
    live: daySportFiltered.filter((m) => m.status === "LIVE").length,
    upcoming: daySportFiltered.filter((m) => m.status === "UPCOMING").length,
  };

  const reportMatches = daySportFiltered
    .filter((m) => !onlyFinished || m.status === "FINISHED")
    .slice()
    .sort((a, b) => String(a.matchTime || "").localeCompare(String(b.matchTime || ""), "th", { numeric: true }));

  const groupsMap = new Map();
  reportMatches.forEach((m) => {
    const sp = getSp(m.sportId);
    const key = sp.name || "ไม่ระบุกีฬา";
    if (!groupsMap.has(key)) {
      groupsMap.set(key, {
        sportName: key,
        icon: sp.icon || "🏅",
        teamMatches: [],
        trackMatches: [],
      });
    }
    const grp = groupsMap.get(key);
    if (m.matchType === "TRACK") {
      const lanesRanked = getDailyTrackRankingRows(m, getSc);
      const isFinal = (m.stage || "").includes("ชิงชนะเลิศ");
      const podium = lanesRanked.filter((l) => l.dqStatus === "OK" && l.rank >= 1 && l.rank <= 3);
      const qualified = lanesRanked.filter((l) => l.qualified);
      grp.trackMatches.push({
        match: m,
        sport: sp,
        lanesRanked,
        podium,
        qualified,
        isFinal,
      });
    } else {
      const teamA = labelSide(m, "A");
      const teamB = labelSide(m, "B");
      const winA = m.status === "FINISHED" && m.winnerSchoolId && m.winnerSchoolId === m.schoolAId;
      const winB = m.status === "FINISHED" && m.winnerSchoolId && m.winnerSchoolId === m.schoolBId;
      const winnerName = winA ? teamA : winB ? teamB : m.status === "FINISHED" ? "เสมอ / รอตัดสิน" : "-";
      const scoreDisplay =
        m.status === "UPCOMING"
          ? "รอแข่ง"
          : `${m.scoreA ?? 0} - ${m.scoreB ?? 0}${m.walkover ? " (W.O.)" : ""}`;
      grp.teamMatches.push({
        match: m,
        sport: sp,
        teamA,
        teamB,
        winA,
        winB,
        winnerName,
        scoreDisplay,
      });
    }
  });

  const sportGroups = [...groupsMap.values()].sort((a, b) =>
    a.sportName.localeCompare(b.sportName, "th", { numeric: true })
  );

  // Daily medals earned strictly on selectedDate
  const sportsWithThirdMatchDaily = new Set(
    allMatches
      .filter((m) => m.matchType !== "TRACK" && ((m.stage || "").includes("อันดับ 3") || (m.stage || "").includes("ที่ 3")))
      .map((m) => m.sportId)
  );

  const dailyMedalEvents = [];
  dayMatches.forEach((m) => {
    if (m.status !== "FINISHED") return;
    const sp = getSp(m.sportId);
    const stage = (m.stage || "").trim();
    if (m.matchType === "TRACK") {
      if (!stage.includes("ชิงชนะเลิศ")) return;
      const ranked = getDailyTrackRankingRows(m, getSc);
      const p1 = ranked.find((l) => l.rank === 1 && l.dqStatus === "OK");
      const p2 = ranked.find((l) => l.rank === 2 && l.dqStatus === "OK");
      const p3 = ranked.find((l) => l.rank === 3 && l.dqStatus === "OK");
      if (p1 || p2 || p3) {
        dailyMedalEvents.push({
          sportLabel: `${sp.name}${sp.category ? ` (${sp.category})` : ""}`,
          stage: m.stage || "ชิงชนะเลิศ",
          gold: p1 ? `${p1.schoolName}${p1.athleteName ? ` (${p1.athleteName})` : ""}` : "-",
          silver: p2 ? `${p2.schoolName}${p2.athleteName ? ` (${p2.athleteName})` : ""}` : "-",
          bronze: p3 ? `${p3.schoolName}${p3.athleteName ? ` (${p3.athleteName})` : ""}` : "-",
        });
      }
      return;
    }
    if (stage.includes("ชิงชนะเลิศ") && !stage.includes("อันดับ 3") && !stage.includes("ที่ 3") && m.winnerSchoolId) {
      const wName = getSc(m.winnerSchoolId)?.shortName || getSc(m.winnerSchoolId)?.name || labelSide(m, "A");
      const loseId = m.winnerSchoolId === m.schoolAId ? m.schoolBId : m.schoolAId;
      const lName = loseId ? getSc(loseId)?.shortName || getSc(loseId)?.name || "-" : "-";
      let bronzeLabel = "-";
      if (!sportsWithThirdMatchDaily.has(m.sportId)) {
        const sfLosers = allMatches
          .filter(
            (x) =>
              x.sportId === m.sportId &&
              x.matchType !== "TRACK" &&
              x.status === "FINISHED" &&
              x.winnerSchoolId &&
              ((x.stage || "").includes("รองชนะเลิศ") || (x.stage || "").includes("4 ทีม"))
          )
          .map((x) => {
            const sfLoseId = x.winnerSchoolId === x.schoolAId ? x.schoolBId : x.schoolAId;
            return sfLoseId ? getSc(sfLoseId)?.shortName || getSc(sfLoseId)?.name || "" : "";
          })
          .filter(Boolean);
        if (sfLosers.length) {
          bronzeLabel = `${[...new Set(sfLosers)].join(", ")} (ที่ 3 ร่วม)`;
        }
      }
      dailyMedalEvents.push({
        sportLabel: `${sp.name}${sp.category ? ` (${sp.category})` : ""}`,
        stage: m.stage,
        gold: wName,
        silver: lName,
        bronze: bronzeLabel,
      });
    } else if ((stage.includes("อันดับ 3") || stage.includes("ที่ 3")) && m.winnerSchoolId) {
      const bName = getSc(m.winnerSchoolId)?.shortName || getSc(m.winnerSchoolId)?.name || "-";
      dailyMedalEvents.push({
        sportLabel: `${sp.name}${sp.category ? ` (${sp.category})` : ""}`,
        stage: m.stage,
        gold: "-",
        silver: "-",
        bronze: bName,
      });
    }
  });

  // Overall top 5 medal standings (accumulated up to now)
  const overallCounts = {};
  const ensureOverall = (id) => {
    if (!id) return null;
    if (!overallCounts[id]) {
      const sc = getSc(id);
      overallCounts[id] = { id, name: sc?.shortName || sc?.name || "ไม่ระบุ", gold: 0, silver: 0, bronze: 0 };
    }
    return overallCounts[id];
  };
  allMatches.forEach((m) => {
    if (m.status !== "FINISHED") return;
    const stage = (m.stage || "").trim();
    if (m.matchType === "TRACK") {
      if (stage.includes("ชิงชนะเลิศ")) {
        (m.lanes || []).forEach((l) => {
          if ((l.dqStatus || "OK") !== "OK" || !l.schoolId) return;
          const sc = ensureOverall(l.schoolId);
          if (!sc) return;
          if (l.rank === 1) sc.gold += 1;
          else if (l.rank === 2) sc.silver += 1;
          else if (l.rank === 3) sc.bronze += 1;
        });
      }
      return;
    }
    if (stage.includes("ชิงชนะเลิศ") && !stage.includes("อันดับ 3") && !stage.includes("ที่ 3") && m.winnerSchoolId) {
      const loseId = m.winnerSchoolId === m.schoolAId ? m.schoolBId : m.schoolAId;
      const w = ensureOverall(m.winnerSchoolId);
      const l = ensureOverall(loseId);
      if (w) w.gold += 1;
      if (l) l.silver += 1;
    } else if ((stage.includes("อันดับ 3") || stage.includes("ที่ 3")) && m.winnerSchoolId) {
      const w = ensureOverall(m.winnerSchoolId);
      if (w) w.bronze += 1;
    } else if ((stage.includes("รองชนะเลิศ") || stage.includes("4 ทีม")) && !sportsWithThirdMatchDaily.has(m.sportId) && m.winnerSchoolId) {
      const loseId = m.winnerSchoolId === m.schoolAId ? m.schoolBId : m.schoolAId;
      const l = ensureOverall(loseId);
      if (l) l.bronze += 1;
    }
  });
  const topOverallMedals = Object.values(overallCounts)
    .filter((r) => r.gold + r.silver + r.bronze > 0)
    .sort((a, b) => b.gold - a.gold || b.silver - a.silver || b.bronze - a.bronze || a.name.localeCompare(b.name, "th"))
    .slice(0, 5)
    .map((r, i) => ({ ...r, rank: i + 1, total: r.gold + r.silver + r.bronze }));

  // Next scheduled competition date & its matches
  const dateIdx = allDates.indexOf(selectedDate);
  const nextDate = dateIdx >= 0 && dateIdx + 1 < allDates.length ? allDates[dateIdx + 1] : "";
  const nextDayMatches = nextDate
    ? allMatches
        .filter((m) => (m.matchDate || "").trim() === nextDate)
        .filter((m) => sportFilter === "ALL" || (getSp(m.sportId).name || "") === sportFilter)
        .slice()
        .sort((a, b) => String(a.matchTime || "").localeCompare(String(b.matchTime || ""), "th", { numeric: true }))
        .map((m) => {
          const sp = getSp(m.sportId);
          return {
            match: m,
            sport: sp,
            pairLabel:
              m.matchType === "TRACK"
                ? `🏃‍♂️ วิ่ง ${(m.lanes || []).filter((l) => l.schoolId || l.athleteName).length} ลู่วิ่ง`
                : `${labelSide(m, "A")} vs ${labelSide(m, "B")}`,
          };
        })
    : [];

  return {
    allDates,
    selectedDate,
    sportFilter,
    onlyFinished,
    includeStandings,
    includeExtras,
    counts,
    reportMatches,
    sportGroups,
    dailyMedalEvents,
    topOverallMedals,
    nextDate,
    nextDayMatches,
  };
}

function formatDailyLineSummary(data) {
  const dateThai = formatFullThaiDate(data.selectedDate);
  const lines = [
    `📢 สรุปผลการแข่งขันประจำวันที่ ${dateThai}`,
    `📊 สถานะวันนี้: แข่งจบแล้ว ${data.counts.finished}/${data.counts.total} คู่${data.counts.live ? ` (🔴 กำลังแข่ง ${data.counts.live})` : ""}${data.counts.upcoming ? ` (⏳ รอแข่ง ${data.counts.upcoming})` : ""}`,
  ];
  if (data.sportFilter !== "ALL") lines.push(`🏅 เฉพาะกีฬา: ${data.sportFilter}`);

  if (!data.sportGroups.length) {
    lines.push("", data.onlyFinished ? "⏳ ยังไม่มีคู่ที่แข่งขันจบในวันที่เลือก" : "ไม่มีรายการแข่งขันในวันที่เลือก");
  } else {
    data.sportGroups.forEach((grp) => {
      lines.push("", `━━ ${grp.icon} ${grp.sportName} ━━`);
      grp.teamMatches.forEach((tm) => {
        const m = tm.match;
        const cat = tm.sport.category ? ` (${tm.sport.category})` : "";
        if (m.status === "FINISHED") {
          const winTag = tm.winA ? ` [🏆 ${tm.teamA}]` : tm.winB ? ` [🏆 ${tm.teamB}]` : "";
          lines.push(`• ${m.matchTime}${cat} ${m.stage}: ${tm.teamA} ${tm.scoreDisplay} ${tm.teamB}${winTag}`);
        } else {
          lines.push(`• ${m.matchTime}${cat} ${m.stage}: ${tm.teamA} vs ${tm.teamB} (${m.status === "LIVE" ? "🔴 LIVE" : "⏳ รอแข่ง"})`);
        }
      });
      grp.trackMatches.forEach((tr) => {
        const m = tr.match;
        const cat = tr.sport.category ? ` (${tr.sport.category})` : "";
        if (tr.podium.length) {
          const medIcons = { 1: "🥇", 2: "🥈", 3: "🥉" };
          const pTxt = tr.podium
            .map((p) => `${medIcons[p.rank] || ""} ${p.schoolName}${p.timeStr ? ` (${p.timeStr} วิ)` : ""}`)
            .join(" | ");
          lines.push(`• ${m.matchTime}${cat} ${m.stage}: ${pTxt}`);
        } else if (tr.qualified.length) {
          lines.push(`• ${m.matchTime}${cat} ${m.stage}: เข้ารอบ ${tr.qualified.map((q) => q.schoolName).join(", ")}`);
        } else {
          lines.push(`• ${m.matchTime}${cat} ${m.stage}: ${m.status === "FINISHED" ? "✅ แข่งจบแล้ว" : m.status === "LIVE" ? "🔴 กำลังแข่ง" : "⏳ รอแข่ง"}`);
        }
      });
    });
  }

  if (data.includeExtras && data.topOverallMedals.length) {
    lines.push("", "🏆 สรุปเหรียญรวมล่าสุด (Top 5):");
    data.topOverallMedals.forEach((r) => {
      lines.push(`${r.rank}. ${r.name} — 🥇${r.gold} 🥈${r.silver} 🥉${r.bronze} (รวม ${r.total})`);
    });
  }

  if (data.includeExtras && data.nextDate && data.nextDayMatches.length) {
    lines.push("", `📅 โปรแกรมวันถัดไป (${formatFullThaiDate(data.nextDate)}): มีทั้งหมด ${data.nextDayMatches.length} คู่`);
  }

  return lines.join("\n");
}

function renderDailyBoardHtml(data, isPrint = false) {
  const cfg = state.certConfig || {};
  const ev = cfg.event_name || "การแข่งขันกีฬาเครือข่ายการศึกษาอำเภอภักดีชุมพล";
  const dateThai = formatFullThaiDate(data.selectedDate);
  const subParts = [
    ev,
    `ประจำวันที่ ${dateThai}`,
    data.sportFilter === "ALL" ? "ทุกชนิดกีฬา" : `เฉพาะ ${data.sportFilter}`,
    `แข่งจบแล้ว ${data.counts.finished}/${data.counts.total} คู่`,
  ];

  let bodyHtml = "";
  if (!data.sportGroups.length) {
    bodyHtml = `<div class="empty-state" style="padding:24px;">${data.onlyFinished ? "⏳ ยังไม่มีคู่ที่แข่งขันจบในวันที่เลือก (ลองติ๊กออก 'เฉพาะคู่ที่แข่งจบแล้ว' เพื่อดูทุกคู่)" : "ไม่พบรายการแข่งขันในวันที่เลือก"}</div>`;
  } else {
    bodyHtml = data.sportGroups
      .map((grp) => {
        const teamRows = grp.teamMatches
          .map((tm) => {
            const m = tm.match;
            const aHtml = tm.winA ? `<span class="pr-board-win">🏆 ${esc(tm.teamA)}</span>` : esc(tm.teamA);
            const bHtml = tm.winB ? `<span class="pr-board-win">🏆 ${esc(tm.teamB)}</span>` : esc(tm.teamB);
            return `
            <tr>
              <td style="white-space:nowrap;">${esc(m.matchTime)}${m.approxTime ? `<br><span class="muted" style="font-size:11px;">${esc(m.approxTime)}</span>` : ""}</td>
              <td>${esc(tm.sport.category || "-")}<br><span class="muted" style="font-size:11px;">${esc(m.stage)}</span></td>
              <td>${aHtml} &nbsp;<strong>${esc(tm.scoreDisplay)}</strong>&nbsp; ${bHtml}</td>
              <td>${tm.winnerName !== "-" ? `<span class="pr-board-win">${esc(tm.winnerName)}</span>` : (m.status === "LIVE" ? "🔴 กำลังแข่ง" : "⏳ รอแข่ง")}</td>
            </tr>`;
          })
          .join("");

        const trackRows = grp.trackMatches
          .map((tr) => {
            const m = tr.match;
            const medIcons = { 1: "🥇", 2: "🥈", 3: "🥉" };
            let resHtml = "";
            if (tr.podium.length) {
              resHtml = tr.podium
                .map((p) => `${medIcons[p.rank] || ""} <strong>${esc(p.schoolName)}</strong>${p.athleteName ? ` (${esc(p.athleteName)})` : ""}${p.timeStr ? ` — ${esc(p.timeStr)} วิ` : ""}`)
                .join("<br>");
            } else if (tr.qualified.length) {
              resHtml = `ผ่านเข้ารอบ: ${tr.qualified.map((q) => `<strong>${esc(q.schoolName)}</strong>`).join(", ")}`;
            } else {
              resHtml = m.status === "FINISHED" ? "✅ แข่งจบแล้ว" : m.status === "LIVE" ? "🔴 กำลังแข่ง" : "⏳ รอแข่ง";
            }
            return `
            <tr>
              <td style="white-space:nowrap;">${esc(m.matchTime)}${m.approxTime ? `<br><span class="muted" style="font-size:11px;">${esc(m.approxTime)}</span>` : ""}</td>
              <td>${esc(tr.sport.category || "-")}<br><span class="muted" style="font-size:11px;">${esc(m.stage)}</span></td>
              <td colspan="2">${resHtml}</td>
            </tr>`;
          })
          .join("");

        let standingsHtml = "";
        if (data.includeStandings && grp.teamMatches.length) {
          const seenSportIds = new Set();
          const catBlocks = [];
          for (const tm of grp.teamMatches) {
            const sid = tm.match?.sportId;
            if (!sid || seenSportIds.has(sid)) continue;
            seenSportIds.add(sid);
            const poolMap = computeStandings(sid);
            const poolNames = Object.keys(poolMap);
            if (!poolNames.length) continue;
            const poolCards = poolNames
              .map((stageName) => {
                const rows = poolMap[stageName] || [];
                const trs = rows
                  .map((r, i) => {
                    const topCls = i < 2 && r.played > 0 ? ' class="daily-standings-top2"' : "";
                    return `<tr${topCls}>
                      <td style="text-align:center;">${i + 1}</td>
                      <td>${esc(r.schoolName)}</td>
                      <td style="text-align:center;">${r.played}</td>
                      <td style="text-align:center;">${r.won}</td>
                      <td style="text-align:center;">${r.drawn}</td>
                      <td style="text-align:center;">${r.lost}</td>
                      <td style="text-align:center;">${r.gd >= 0 ? "+" : ""}${r.gd}</td>
                      <td style="text-align:center;"><strong>${r.points}</strong></td>
                    </tr>`;
                  })
                  .join("");
                return `
                  <div class="daily-standings-pool-card">
                    <div class="daily-standings-pool-title">${esc(stageName)}</div>
                    <table class="pr-board-table daily-standings-table">
                      <thead>
                        <tr>
                          <th style="width:26px;text-align:center;">#</th>
                          <th>โรงเรียน</th>
                          <th style="width:28px;text-align:center;">แข่ง</th>
                          <th style="width:28px;text-align:center;">ชนะ</th>
                          <th style="width:28px;text-align:center;">เสมอ</th>
                          <th style="width:28px;text-align:center;">แพ้</th>
                          <th style="width:36px;text-align:center;">+/-</th>
                          <th style="width:34px;text-align:center;">แต้ม</th>
                        </tr>
                      </thead>
                      <tbody>${trs}</tbody>
                    </table>
                  </div>`;
              })
              .join("");
            catBlocks.push(`
              <div class="daily-standings-cat-block">
                <div class="daily-standings-cat-title">📊 ตารางคะแนนแบ่งกลุ่ม — ${esc(tm.sport.category || grp.sportName)}</div>
                <div class="daily-standings-grid">${poolCards}</div>
              </div>`);
          }
          if (catBlocks.length) {
            standingsHtml = `<div class="daily-standings-wrap">${catBlocks.join("")}</div>`;
          }
        }

        const grpSignoff = getDailySportSignoff(data.selectedDate, grp.sportName.startsWith("วิ่ง") ? "กรีฑา" : grp.sportName);
        return `
        <div class="pr-board-sport-block">
          <div class="pr-board-sport-title" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <span>${esc(grp.icon)} ${esc(grp.sportName)} (${grp.teamMatches.length + grp.trackMatches.length} รายการ)</span>
            ${grpSignoff ? `<span style="background:#16a34a;color:#fff;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;">✅ ยืนยันผลทางการแล้ว (${esc(grpSignoff.chairName || "ประธานกีฬา")})</span>` : ""}
          </div>
          <table class="pr-board-table">
            <thead>
              <tr>
                <th style="width:95px;">คู่ / เวลา</th>
                <th style="width:155px;">รุ่น / รอบ</th>
                <th>ผลการแข่งขัน</th>
                <th style="width:165px;">ผู้ชนะ / สรุปผล</th>
              </tr>
            </thead>
            <tbody>${teamRows}${trackRows}</tbody>
          </table>
          ${standingsHtml}
        </div>`;
      })
      .join("");
  }

  let extrasHtml = "";
  if (data.includeExtras && data.topOverallMedals.length) {
    extrasHtml += `
    <div class="daily-rep-top5-box">
      <h3 style="margin:0 0 8px;font-size:${isPrint ? "15px" : "0.94rem"};">🏆 ตารางเหรียญรางวัลรวมล่าสุด (5 อันดับแรก)</h3>
      <table class="pr-board-table">
        <thead><tr><th>อันดับ</th><th>โรงเรียน</th><th>🥇 ทอง</th><th>🥈 เงิน</th><th>🥉 ทองแดง</th><th>รวม</th></tr></thead>
        <tbody>
          ${data.topOverallMedals.map((r) => `<tr><td>${r.rank}</td><td><strong>${esc(r.name)}</strong></td><td>${r.gold}</td><td>${r.silver}</td><td>${r.bronze}</td><td><strong>${r.total}</strong></td></tr>`).join("")}
        </tbody>
      </table>
    </div>`;
  }

  if (data.includeExtras && data.nextDate && data.nextDayMatches.length) {
    const shownNext = isPrint ? data.nextDayMatches : data.nextDayMatches.slice(0, 25);
    extrasHtml += `
    <div class="${isPrint ? "pr-board-nextday-break" : "daily-rep-top5-box"}">
      <h3 style="margin:0 0 8px;font-size:${isPrint ? "15px" : "0.94rem"};">📅 โปรแกรมแข่งขันวันถัดไป (${esc(formatFullThaiDate(data.nextDate))}) — ${data.nextDayMatches.length} คู่</h3>
      <table class="pr-board-table">
        <thead><tr><th>คู่ / เวลา</th><th>กีฬา / รุ่น</th><th>รอบ / สาย</th><th>คู่แข่งขัน</th><th>สนาม</th></tr></thead>
        <tbody>
          ${shownNext.map((n) => `<tr><td>${esc(n.match.matchTime)}${n.match.approxTime ? ` (${esc(n.match.approxTime)})` : ""}</td><td>${esc(n.sport.name)} (${esc(n.sport.category || "")})</td><td>${esc(n.match.stage)}</td><td>${esc(n.pairLabel)}</td><td>${esc(n.match.venue || "-")}</td></tr>`).join("")}
          ${!isPrint && data.nextDayMatches.length > 25 ? `<tr><td colspan="5" class="muted" style="text-align:center;">... และอีก ${data.nextDayMatches.length - 25} คู่ (พิมพ์หรือดาวน์โหลด Excel เพื่อดูทั้งหมด)</td></tr>` : ""}
        </tbody>
      </table>
    </div>`;
  }

  return `
    <div class="pr-board-header">
      <h1>📰 ประกาศสรุปผลการแข่งขันประจำวัน (บอร์ดประชาสัมพันธ์)</h1>
      <div style="font-size:${isPrint ? "13px" : "0.82rem"};color:${isPrint ? "#334155" : "var(--muted)"};">${esc(subParts.join(" • "))}</div>
    </div>
    ${bodyHtml}
    ${extrasHtml}
  `;
}

function getSignoffSportGroupName(m, sp) {
  const s = sp || getSport(m?.sportId);
  const name = String(s?.name || "").trim();
  if (m?.matchType === "TRACK" || name.startsWith("วิ่ง")) return "กรีฑา";
  return name || "ไม่ระบุ";
}

function getDailySportSignoff(matchDate, sportGroupName) {
  if (!matchDate || !sportGroupName) return null;
  const key = `${String(matchDate).trim()}__${String(sportGroupName).trim()}`;
  return state.dailySignoffs?.[key] || null;
}

function getMatchOfficialSignoff(m) {
  if (!m || m.status !== "FINISHED") return null;
  const grpName = getSignoffSportGroupName(m);
  return getDailySportSignoff(m.matchDate, grpName);
}

function getDailySignoffSummaryForDate(dateStr) {
  if (!dateStr) return [];
  const dayMs = (state.matches || []).filter((m) => (m.matchDate || "").trim() === dateStr);
  const map = new Map();
  dayMs.forEach((m) => {
    const sp = getSport(m.sportId);
    const grpName = getSignoffSportGroupName(m, sp);
    const icon = grpName === "กรีฑา" ? "🏃" : sp.icon || "🏅";
    if (!map.has(grpName)) map.set(grpName, { sportName: grpName, icon, total: 0, finished: 0, live: 0 });
    const row = map.get(grpName);
    row.total += 1;
    if (m.status === "FINISHED") row.finished += 1;
    else if (m.status === "LIVE") row.live += 1;
  });
  return [...map.values()]
    .sort((a, b) => a.sportName.localeCompare(b.sportName, "th"))
    .map((r) => ({ ...r, signoff: getDailySportSignoff(dateStr, r.sportName) }));
}

window.confirmDailySportSignoff = async (dateStr, sportGroupName) => {
  if (state.userProfile?.role !== "admin") return showToast("เฉพาะแอดมินเท่านั้นที่กดยืนยันผลได้", "error");
  if (state.simMode) return showToast("🧪 อยู่ในโหมดจำลอง — ไม่บันทึกลงฐานข้อมูลจริง", "info");
  const rows = getDailySignoffSummaryForDate(dateStr);
  const info = rows.find((r) => r.sportName === sportGroupName);
  if (info && info.finished < info.total) {
    const okUnfin = confirm(
      `⚠️ ${sportGroupName} วันที่ ${formatFullThaiDate(dateStr)} แข่งจบแล้ว ${info.finished}/${info.total} คู่ (ยังไม่ครบทุกคู่)\n\nยืนยันที่จะกดรับรองผลคู่ที่จบแล้วของกีฬานี้เลยหรือไม่?`
    );
    if (!okUnfin) return;
  }
  const existing = getDailySportSignoff(dateStr, sportGroupName);
  const chairName = prompt(
    `✅ ยืนยันผลการแข่งขันอย่างเป็นทางการ\nชนิดกีฬา: ${sportGroupName}\nวันที่: ${formatFullThaiDate(dateStr)}\n\nกรุณาระบุชื่อประธานชนิดกีฬา (หรือผู้แทนที่ตรวจรับรอง):`,
    existing?.chairName || ""
  );
  if (chairName === null) return;
  const cleanChair = chairName.trim() || `ประธานชนิดกีฬา${sportGroupName}`;
  const key = `${dateStr}__${sportGroupName}`;
  const nextRecords = { ...(state.dailySignoffs || {}) };
  nextRecords[key] = {
    date: dateStr,
    sportName: sportGroupName,
    chairName: cleanChair,
    confirmedBy: state.userProfile?.name || state.user?.email || "แอดมิน",
    confirmedAtMs: Date.now(),
    finishedCount: info?.finished ?? 0,
    totalCount: info?.total ?? 0,
  };
  try {
    await setDoc(doc(db, "settings", "daily_signoffs"), {
      records: nextRecords,
      updatedAt: serverTimestamp(),
    });
    logAuditEvent("CONFIRM_SPORT_SIGNOFF", "settings", "daily_signoffs", `ยืนยันผล ${sportGroupName} (${dateStr}) โดย ${cleanChair}`);
    showToast(`✅ ยืนยันผล ${sportGroupName} (${formatShortThaiDate(dateStr)}) เรียบร้อย!`, "success");
  } catch (err) {
    showToast("ยืนยันผลไม่สำเร็จ: " + err.message, "error");
  }
};

window.revokeDailySportSignoff = async (dateStr, sportGroupName) => {
  if (state.userProfile?.role !== "admin") return showToast("เฉพาะแอดมินเท่านั้น", "error");
  if (state.simMode) return showToast("🧪 อยู่ในโหมดจำลอง — ไม่บันทึกลงฐานข้อมูลจริง", "info");
  if (!confirm(`🔓 ยืนยันยกเลิกการรับรองผล "${sportGroupName}" วันที่ ${formatFullThaiDate(dateStr)}?\n\nกรรมการจะสามารถปลดล็อกแก้ไขผลคะแนนของกีฬานี้ในวันดังกล่าวได้อีกครั้ง`)) {
    return;
  }
  const key = `${dateStr}__${sportGroupName}`;
  const nextRecords = { ...(state.dailySignoffs || {}) };
  delete nextRecords[key];
  try {
    await setDoc(doc(db, "settings", "daily_signoffs"), {
      records: nextRecords,
      updatedAt: serverTimestamp(),
    });
    logAuditEvent("REVOKE_SPORT_SIGNOFF", "settings", "daily_signoffs", `ยกเลิกยืนยันผล ${sportGroupName} (${dateStr})`);
    showToast(`🔓 ยกเลิกการยืนยันผล ${sportGroupName} เรียบร้อย`, "info");
  } catch (err) {
    showToast("ยกเลิกไม่สำเร็จ: " + err.message, "error");
  }
};

function renderDailyOfficialHtml(data) {
  const cfg = state.certConfig || {};
  const ev = cfg.event_name || "การแข่งขันกีฬาเครือข่ายการศึกษาอำเภอภักดีชุมพล";
  const sg = cfg.signer_name || "ประธานศูนย์เครือข่ายการศึกษาอำเภอภักดีชุมพล";
  const dateThai = formatFullThaiDate(data.selectedDate);

  const selectedSignoffGroup =
    data.sportFilter === "ALL" ? null : data.sportFilter.startsWith("วิ่ง") ? "กรีฑา" : data.sportFilter;
  const activeSignoff = selectedSignoffGroup ? getDailySportSignoff(data.selectedDate, selectedSignoffGroup) : null;
  const dateSignoffList = getDailySignoffSummaryForDate(data.selectedDate).filter((r) => r.signoff);
  const chairSigName = activeSignoff?.chairName
    ? activeSignoff.chairName
    : dateSignoffList.length === 1 && data.sportFilter === "ALL"
      ? dateSignoffList[0].signoff.chairName
      : "...............................................";
  const chairSigRole = selectedSignoffGroup
    ? `ประธานชนิดกีฬา${selectedSignoffGroup} (ผู้ตรวจสอบและยืนยันผล)`
    : "ประธานชนิดกีฬา (ผู้ตรวจสอบและยืนยันผล)";

  const rowsHtml = data.reportMatches.length
    ? data.reportMatches
        .map((m, idx) => {
          const sp = getSport(m.sportId);
          let matchDesc = "";
          let resDesc = "";
          if (m.matchType === "TRACK") {
            const ranked = getDailyTrackRankingRows(m);
            matchDesc = `กรีฑา ${ranked.length} ลู่วิ่ง`;
            const top3 = ranked.filter((l) => l.dqStatus === "OK" && l.rank >= 1 && l.rank <= 3);
            resDesc = top3.length
              ? top3.map((l) => `ที่ ${l.rank}: ${l.schoolName}${l.timeStr ? ` (${l.timeStr})` : ""}`).join(" / ")
              : m.status === "FINISHED" ? "แข่งจบแล้ว" : m.status === "LIVE" ? "กำลังแข่ง" : "รอแข่ง";
          } else {
            const a = teamLabel(m, "A");
            const b = teamLabel(m, "B");
            matchDesc = `${a} vs ${b}`;
            resDesc =
              m.status === "UPCOMING"
                ? "รอแข่ง"
                : `${m.scoreA ?? 0} - ${m.scoreB ?? 0}${m.walkover ? " (W.O.)" : ""}${
                    m.winnerSchoolId ? ` (ชนะ: ${m.winnerSchoolId === m.schoolAId ? a : b})` : ""
                  }`;
          }
          return `
          <tr>
            <td>${idx + 1}</td>
            <td>${esc(m.matchTime)}${m.approxTime ? ` (${esc(m.approxTime)})` : ""}</td>
            <td>${esc(sp.name)} (${esc(sp.category || "-")})</td>
            <td>${esc(m.stage)}</td>
            <td>${esc(matchDesc)}</td>
            <td>${esc(resDesc)}</td>
            <td>${esc(m.venue || "-")}</td>
          </tr>`;
        })
        .join("")
    : `<tr><td colspan="7" style="text-align:center;">ไม่มีรายการแข่งขันตามเงื่อนไขที่เลือก</td></tr>`;

  const medalSectionHtml = data.dailyMedalEvents.length
    ? `
      <h3>2. สรุปเหรียญรางวัลที่ตัดสินในวันที่ ${esc(dateThai)}</h3>
      <table>
        <thead><tr><th>ชนิดกีฬา / รุ่น</th><th>รอบ</th><th>🥇 ชนะเลิศ</th><th>🥈 รองฯ อันดับ 1</th><th>🥉 รองฯ อันดับ 2</th></tr></thead>
        <tbody>
          ${data.dailyMedalEvents.map((e) => `<tr><td>${esc(e.sportLabel)}</td><td>${esc(e.stage)}</td><td>${esc(e.gold)}</td><td>${esc(e.silver)}</td><td>${esc(e.bronze)}</td></tr>`).join("")}
        </tbody>
      </table>`
    : "";

  const confirmedSummaryHtml =
    dateSignoffList.length > 0
      ? `<div style="margin-top:14px;padding:8px 12px;border:1px solid #22c55e;background:#f0fdf4;border-radius:6px;font-size:12px;">
          <strong>✅ รายการที่ผ่านการตรวจสอบและยืนยันผลแล้ว (${dateSignoffList.length} ชนิดกีฬา):</strong>
          ${dateSignoffList
            .map((r) => {
              const dt = r.signoff.confirmedAtMs
                ? new Date(r.signoff.confirmedAtMs).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" })
                : "";
              return `${esc(r.sportName)} (โดย ${esc(r.signoff.chairName)}${dt ? ` เวลา ${dt} น.` : ""})`;
            })
            .join(" • ")}
        </div>`
      : "";

  return `
    <div style="text-align:center;margin-bottom:14px;">
      <h2 style="margin:0;">รายงานผลการแข่งขันประจำวันอย่างเป็นทางการ</h2>
      <p style="margin:4px 0;">${esc(ev)}</p>
      <p style="margin:0;font-size:12px;">ประจำวันที่ ${esc(dateThai)} • ${data.sportFilter === "ALL" ? "ทุกชนิดกีฬา" : `ชนิดกีฬา: ${esc(data.sportFilter)}`} • แข่งจบแล้ว ${data.counts.finished}/${data.counts.total} คู่ • พิมพ์เมื่อ ${new Date().toLocaleDateString("th-TH")}</p>
      ${activeSignoff ? `<div style="display:inline-block;margin-top:6px;padding:3px 12px;border:1.5px solid #16a34a;border-radius:999px;font-size:12px;font-weight:700;color:#166534;">✅ ยืนยันผลการแข่งขันอย่างเป็นทางการแล้ว โดย ${esc(activeSignoff.chairName)}</div>` : ""}
    </div>
    <h3>1. รายละเอียดผลการแข่งขัน (${data.reportMatches.length} รายการ)</h3>
    <table>
      <thead><tr><th>#</th><th>ลำดับ / เวลา</th><th>ชนิดกีฬา / รุ่น</th><th>รอบ / สาย</th><th>คู่แข่งขัน</th><th>ผลคะแนน / สรุปผล</th><th>สนาม</th></tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    ${medalSectionHtml}
    ${confirmedSummaryHtml}
    <div style="margin-top:34px;display:grid;grid-template-columns:repeat(3,1fr);gap:14px;text-align:center;font-size:12px;page-break-inside:avoid;">
      <div>
        <p style="margin:0 0 26px;">ลงชื่อ...................................................</p>
        <p style="margin:0;">(...............................................)</p>
        <p style="margin:3px 0 0;">กรรมการผู้บันทึกผล / ฝ่ายประมวลผล</p>
      </div>
      <div>
        <p style="margin:0 0 26px;">ลงชื่อ...................................................</p>
        <p style="margin:0;">(${esc(chairSigName)})</p>
        <p style="margin:3px 0 0;">${esc(chairSigRole)}</p>
      </div>
      <div>
        <p style="margin:0 0 26px;">ลงชื่อ...................................................</p>
        <p style="margin:0;">(${esc(sg)})</p>
        <p style="margin:3px 0 0;">ประธานศูนย์เครือข่ายฯ (ผู้อนุมัติ)</p>
      </div>
    </div>
  `;
}

async function exportDailyExcelReport(data) {
  let xlsxLib = window.XLSX;
  if (!xlsxLib) {
    showToast("⏳ กำลังโหลดไลบรารี Excel...", "info");
    try {
      xlsxLib = await ensureXlsxLoaded();
    } catch (err) {
      return showToast(err.message, "error");
    }
  }
  const wb = xlsxLib.utils.book_new();
  const dateThai = formatFullThaiDate(data.selectedDate);

  // Sheet 1: Daily overview by sport
  const overviewMap = new Map();
  state.matches
    .filter((m) => (m.matchDate || "").trim() === data.selectedDate)
    .filter((m) => data.sportFilter === "ALL" || getSport(m.sportId).name === data.sportFilter)
    .forEach((m) => {
      const sp = getSport(m.sportId);
      const k = sp.name || "ไม่ระบุกีฬา";
      if (!overviewMap.has(k)) overviewMap.set(k, { name: k, total: 0, fin: 0, live: 0, up: 0 });
      const o = overviewMap.get(k);
      o.total += 1;
      if (m.status === "FINISHED") o.fin += 1;
      else if (m.status === "LIVE") o.live += 1;
      else o.up += 1;
    });
  const ws1 = xlsxLib.utils.aoa_to_sheet([
    [`รายงานสรุปผลการแข่งขันประจำวันที่ ${dateThai}`],
    ["ชนิดกีฬา", "ทั้งหมด (คู่)", "แข่งจบแล้ว", "กำลังแข่ง", "รอแข่ง"],
    ...[...overviewMap.values()].map((o) => [o.name, o.total, o.fin, o.live, o.up]),
    ["รวมทั้งหมด", data.counts.total, data.counts.finished, data.counts.live, data.counts.upcoming],
  ]);
  ws1["!cols"] = [{ wch: 24 }, { wch: 14 }, { wch: 14 }, { wch: 12 }, { wch: 12 }];
  xlsxLib.utils.book_append_sheet(wb, ws1, "สรุปภาพรวมวัน");

  // Sheet 2: Team matches
  const teamRows = [];
  const trackRows = [];
  data.sportGroups.forEach((grp) => {
    grp.teamMatches.forEach((tm) => {
      const m = tm.match;
      teamRows.push([
        m.matchDate || "",
        m.matchTime || "",
        m.approxTime || "-",
        tm.sport.name || "",
        tm.sport.category || "",
        m.stage || "",
        tm.teamA,
        m.status === "UPCOMING" ? "-" : m.scoreA ?? 0,
        m.status === "UPCOMING" ? "-" : m.scoreB ?? 0,
        tm.teamB,
        tm.winnerName,
        m.venue || "-",
        m.status,
      ]);
    });
    grp.trackMatches.forEach((tr) => {
      const m = tr.match;
      tr.lanesRanked.forEach((l) => {
        trackRows.push([
          m.matchDate || "",
          m.matchTime || "",
          tr.sport.name || "",
          tr.sport.category || "",
          m.stage || "",
          l.lane,
          l.schoolName,
          l.athleteName || "-",
          l.timeStr || "-",
          l.rank || "-",
          l.dqStatus || "OK",
          m.venue || "-",
        ]);
      });
    });
  });

  const ws2 = xlsxLib.utils.aoa_to_sheet([
    ["วันที่", "คู่ที่", "เวลา", "ชนิดกีฬา", "รุ่น / ช่วงชั้น", "รอบ / สาย", "ทีม A", "คะแนน A", "คะแนน B", "ทีม B", "ผู้ชนะ", "สนาม", "สถานะ"],
    ...(teamRows.length ? teamRows : [["ไม่มีรายการกีฬาทีมในเงื่อนไขที่เลือก"]]),
  ]);
  ws2["!cols"] = [{ wch: 12 }, { wch: 10 }, { wch: 10 }, { wch: 18 }, { wch: 20 }, { wch: 18 }, { wch: 24 }, { wch: 10 }, { wch: 10 }, { wch: 24 }, { wch: 24 }, { wch: 22 }, { wch: 12 }];
  xlsxLib.utils.book_append_sheet(wb, ws2, "ผลกีฬาทีมรายคู่");

  const ws3 = xlsxLib.utils.aoa_to_sheet([
    ["วันที่", "รายการที่", "ชนิดกีฬา", "รุ่น / ช่วงชั้น", "รอบ", "ลู่ที่", "โรงเรียน", "ชื่อนักกีฬา", "เวลา/สถิติ", "อันดับ", "สถานะลู่", "สนาม"],
    ...(trackRows.length ? trackRows : [["ไม่มีรายการกรีฑาในเงื่อนไขที่เลือก"]]),
  ]);
  ws3["!cols"] = [{ wch: 12 }, { wch: 10 }, { wch: 18 }, { wch: 20 }, { wch: 14 }, { wch: 8 }, { wch: 24 }, { wch: 24 }, { wch: 12 }, { wch: 8 }, { wch: 10 }, { wch: 22 }];
  xlsxLib.utils.book_append_sheet(wb, ws3, "ผลกรีฑารายลู่");

  xlsxLib.writeFile(wb, `รายงานผลประจำวัน_${data.selectedDate || new Date().toISOString().slice(0, 10)}.xlsx`);
  showToast(`📊 ดาวน์โหลดรายงานประจำวัน ${dateThai} เรียบร้อย!`, "success");
}

function getCurrentDailyReportOptions() {
  return {
    selectedDate: document.getElementById("dailyRepDateSelect")?.value || "",
    sportFilter: document.getElementById("dailyRepSportSelect")?.value || "ALL",
    onlyFinished: document.getElementById("dailyRepOnlyFinished")?.checked ?? true,
    includeStandings: document.getElementById("dailyRepIncludeStandings")?.checked ?? true,
    includeExtras: document.getElementById("dailyRepIncludeExtras")?.checked ?? true,
  };
}

function populateDailyReportModalOptions(preserveSelection = true) {
  const dateSel = document.getElementById("dailyRepDateSelect");
  const sportSel = document.getElementById("dailyRepSportSelect");
  if (!dateSel || !sportSel) return;

  const prevDate = preserveSelection ? dateSel.value : "";
  const prevSport = preserveSelection ? sportSel.value : "ALL";

  const allDates = [...new Set((state.matches || []).map((m) => (m.matchDate || "").trim()).filter(Boolean))].sort();
  if (!allDates.length) {
    dateSel.innerHTML = `<option value="">ยังไม่มีวันแข่งขัน</option>`;
  } else {
    dateSel.innerHTML = allDates
      .map((d) => {
        const dayMs = state.matches.filter((m) => (m.matchDate || "").trim() === d);
        const finCnt = dayMs.filter((m) => m.status === "FINISHED").length;
        return `<option value="${esc(d)}">📅 ${esc(formatFullThaiDate(d))} (${dayMs.length} คู่ • จบ ${finCnt})</option>`;
      })
      .join("");

    if (prevDate && allDates.includes(prevDate)) {
      dateSel.value = prevDate;
    } else {
      const todayStr = new Date().toISOString().slice(0, 10);
      const datesWithFinished = allDates.filter((d) =>
        state.matches.some((m) => (m.matchDate || "").trim() === d && m.status === "FINISHED")
      );
      if (allDates.includes(todayStr)) dateSel.value = todayStr;
      else if (datesWithFinished.length) dateSel.value = datesWithFinished[datesWithFinished.length - 1];
      else dateSel.value = allDates[0];
    }
  }

  const sportNames = [...new Set((state.sports || []).map((s) => s.name).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, "th", { numeric: true })
  );
  sportSel.innerHTML =
    `<option value="ALL">🏅 ทุกชนิดกีฬา (${sportNames.length})</option>` +
    sportNames.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("");
  sportSel.value = prevSport && (prevSport === "ALL" || sportNames.includes(prevSport)) ? prevSport : "ALL";
}

function renderDailyReportModalPreview() {
  const area = document.getElementById("dailyRepPreviewArea");
  const statsEl = document.getElementById("dailyRepStatsBar");
  if (!area) return;

  const data = buildDailyReportData(state.matches, state.sports, state.schools, getCurrentDailyReportOptions());
  if (statsEl) {
    statsEl.innerHTML = `
      <span class="bulk-ath-pill bulk-ath-pill-ok">✅ แข่งจบแล้ว ${data.counts.finished} / ${data.counts.total} คู่</span>
      ${data.counts.live ? `<span class="bulk-ath-pill bulk-ath-pill-err">🔴 กำลังแข่ง ${data.counts.live} คู่</span>` : ""}
      ${data.counts.upcoming ? `<span class="bulk-ath-pill bulk-ath-pill-dup">⏳ รอแข่ง ${data.counts.upcoming} คู่</span>` : ""}
      <span class="badge badge-info">🏅 แสดง ${data.sportGroups.length} ชนิดกีฬา</span>
    `;
  }

  const signoffEl = document.getElementById("dailyRepSignoffBox");
  if (signoffEl) {
    const isAdmin = state.userProfile?.role === "admin";
    const summaryRows = getDailySignoffSummaryForDate(data.selectedDate);
    const confirmedRows = summaryRows.filter((r) => r.signoff);
    if (isAdmin && summaryRows.length) {
      signoffEl.innerHTML = `
        <div class="daily-signoff-header">
          <strong>✅ ยืนยันผลการแข่งขันรายวันโดยประธานชนิดกีฬา (${esc(formatShortThaiDate(data.selectedDate))}) — ยืนยันแล้ว ${confirmedRows.length}/${summaryRows.length} กีฬา</strong>
          <span class="muted" style="font-size:0.75rem;">เฉพาะแอดมินกดยืนยัน/ปลดล็อก • ล็อกคะแนนไม่ให้กรรมการทั่วไปแก้ย้อนหลัง</span>
        </div>
        <div class="daily-signoff-grid">
          ${summaryRows
            .map((r) => {
              const s = r.signoff;
              const dtStr = s?.confirmedAtMs
                ? new Date(s.confirmedAtMs).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" })
                : "";
              return `
                <div class="daily-signoff-item ${s ? "is-confirmed" : ""}">
                  <div style="min-width:0;">
                    <div style="font-weight:700;">${esc(r.icon)} ${esc(r.sportName)} <span class="muted" style="font-weight:500;">(จบ ${r.finished}/${r.total})</span></div>
                    ${
                      s
                        ? `<div style="font-size:0.74rem;color:#166534;">✅ ยืนยันโดย: ${esc(s.chairName)}${dtStr ? ` (${dtStr} น.)` : ""}</div>`
                        : `<div class="muted" style="font-size:0.74rem;">⏳ รอประธานชนิดกีฬาตรวจยืนยัน</div>`
                    }
                  </div>
                  <div style="display:flex;gap:4px;flex-shrink:0;">
                    ${
                      s
                        ? `<button type="button" class="btn btn-outline btn-sm" style="padding:3px 8px;font-size:0.74rem;" onclick="revokeDailySportSignoff('${esc(data.selectedDate)}', '${esc(r.sportName)}')">🔓 ยกเลิก</button>`
                        : `<button type="button" class="btn btn-success btn-sm" style="padding:3px 9px;font-size:0.74rem;" onclick="confirmDailySportSignoff('${esc(data.selectedDate)}', '${esc(r.sportName)}')">✅ ยืนยันผล</button>`
                    }
                  </div>
                </div>`;
            })
            .join("")}
        </div>`;
      signoffEl.classList.remove("hidden");
    } else if (confirmedRows.length) {
      signoffEl.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <strong>✅ ยืนยันผลอย่างเป็นทางการแล้ว (${esc(formatShortThaiDate(data.selectedDate))}):</strong>
          ${confirmedRows.map((r) => `<span class="signoff-official-badge">${esc(r.icon)} ${esc(r.sportName)} (${esc(r.signoff.chairName)})</span>`).join("")}
        </div>`;
      signoffEl.classList.remove("hidden");
    } else {
      signoffEl.classList.add("hidden");
    }
  }

  if (dailyRepPreviewMode === "line") {
    area.innerHTML = `<pre class="daily-rep-line-pre">${esc(formatDailyLineSummary(data))}</pre>`;
  } else {
    area.innerHTML = renderDailyBoardHtml(data, false);
  }
}

function openDailyReportModal() {
  const modal = document.getElementById("dailyReportModal");
  if (!modal) return;
  populateDailyReportModalOptions(false);
  renderDailyReportModalPreview();
  modal.classList.remove("hidden");
}

document.getElementById("openDailyReportBtn")?.addEventListener("click", openDailyReportModal);
document.getElementById("admDailyReportBtn")?.addEventListener("click", openDailyReportModal);
document.getElementById("dailyReportCloseBtn")?.addEventListener("click", () => {
  document.getElementById("dailyReportModal")?.classList.add("hidden");
});

["dailyRepDateSelect", "dailyRepSportSelect", "dailyRepOnlyFinished", "dailyRepIncludeStandings", "dailyRepIncludeExtras"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", renderDailyReportModalPreview);
});

document.getElementById("dailyRepPreviewModeTabs")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-mode]");
  if (!btn) return;
  dailyRepPreviewMode = btn.dataset.mode || "board";
  document.querySelectorAll("#dailyRepPreviewModeTabs .pill-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === dailyRepPreviewMode);
  });
  renderDailyReportModalPreview();
});

document.getElementById("dailyRepPrintBoardBtn")?.addEventListener("click", () => {
  const area = document.getElementById("officialReportPrintArea");
  if (!area) return;
  const data = buildDailyReportData(state.matches, state.sports, state.schools, getCurrentDailyReportOptions());
  area.innerHTML = renderDailyBoardHtml(data, true);
  document.body.classList.add("printing-official-report");
  window.print();
});

document.getElementById("dailyRepPrintOfficialBtn")?.addEventListener("click", () => {
  const area = document.getElementById("officialReportPrintArea");
  if (!area) return;
  const data = buildDailyReportData(state.matches, state.sports, state.schools, getCurrentDailyReportOptions());
  area.innerHTML = renderDailyOfficialHtml(data);
  document.body.classList.add("printing-official-report");
  window.print();
});

document.getElementById("dailyRepCopyLineBtn")?.addEventListener("click", async () => {
  const data = buildDailyReportData(state.matches, state.sports, state.schools, getCurrentDailyReportOptions());
  const txt = formatDailyLineSummary(data);
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(txt);
    } else {
      throw new Error("no-clipboard");
    }
    showToast("📋 คัดลอกสรุปผลประจำวันสำหรับส่ง LINE แล้ว!", "success");
  } catch (_) {
    dailyRepPreviewMode = "line";
    document.querySelectorAll("#dailyRepPreviewModeTabs .pill-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.mode === "line");
    });
    renderDailyReportModalPreview();
    showToast("แสดงข้อความ LINE ในหน้าต่างแล้ว (คัดลอกข้อความด้านล่างได้เลย)", "info");
  }
});

document.getElementById("dailyRepExportExcelBtn")?.addEventListener("click", async () => {
  const btn = document.getElementById("dailyRepExportExcelBtn");
  const data = buildDailyReportData(state.matches, state.sports, state.schools, getCurrentDailyReportOptions());
  await withButtonLoading(btn, "⏳ กำลังสร้าง Excel...", () => exportDailyExcelReport(data));
});

// ==================== AUDIT LOG & BACKUP / RESTORE ====================
async function logAuditEvent(action, targetType, targetId, detail) {
  try {
    if (!state.user?.uid) return;
    await addDoc(collection(db, "audit_logs"), {
      action,
      targetType: targetType || "",
      targetId: targetId || "",
      detail: detail || "",
      actorUid: state.user.uid,
      actorName: state.userProfile?.name || state.user.email || state.user.uid,
      actorRole: state.userProfile?.role || "unknown",
      createdAtMs: Date.now(),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    console.warn("Audit log skipped:", err.message);
  }
}

function renderAdminAuditLogs() {
  const tbody = document.getElementById("admAuditLogBody");
  if (!tbody) return;
  const filterAction = document.getElementById("admAuditFilterAction")?.value || "";
  const search = (document.getElementById("admAuditSearchInput")?.value || "").trim().toLowerCase();

  const badgeMap = {
    UNLOCK_MATCH: { label: "🔓 ปลดล็อคคะแนน", bg: "#fef3c7", color: "#92400e" },
    FINISH_MATCH: { label: "✅ จบการแข่งขัน", bg: "#dcfce7", color: "#166534" },
    WALKOVER_MATCH: { label: "🏳️ ชนะบาย (W.O.)", bg: "#fef3c7", color: "#92400e" },
    GROUP_TIE_DRAW: { label: "🎲 จับสลากแบ่งสาย", bg: "#fef3c7", color: "#92400e" },
    AUTO_FILL_KNOCKOUT: { label: "⚡ ดึงทีมเข้ารอบไขว้", bg: "#dbeafe", color: "#1e40af" },
    DELETE_DATA: { label: "🗑️ ลบข้อมูล", bg: "#fee2e2", color: "#991b1b" },
    ANNOUNCEMENT: { label: "📢 ประกาศด่วน", bg: "#e0f2fe", color: "#075985" },
    BACKUP_RESTORE: { label: "♻️ สำรอง/กู้คืน", bg: "#ede9fe", color: "#5b21b6" },
    CHANGE_ADMIN_PASSWORD: { label: "🔑 เปลี่ยนรหัสแอดมิน", bg: "#e0f2fe", color: "#075985" },
    REPLACE_PETANQUE_L2: { label: "🟡 แทนที่เปตอง ช.2", bg: "#fef3c7", color: "#92400e" },
  };

  const rows = (state.auditLogs || []).filter((log) => {
    if (filterAction && log.action !== filterAction) return false;
    if (search) {
      const hay = `${log.actorName || ""} ${log.actorRole || ""} ${log.detail || ""} ${log.action || ""}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="4" class="muted" style="text-align:center;">ยังไม่มีประวัติที่ตรงกับเงื่อนไข</td></tr>`;
    return;
  }

  tbody.innerHTML = rows
    .map((log) => {
      const dt = log.createdAtMs ? new Date(log.createdAtMs) : null;
      const timeStr = dt
        ? dt.toLocaleString("th-TH", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
        : "-";
      const badge = badgeMap[log.action] || { label: log.action || "-", bg: "#f1f5f9", color: "#334155" };
      return `
        <tr>
          <td style="white-space:nowrap;font-size:0.8rem;">${esc(timeStr)}</td>
          <td><strong>${esc(log.actorName || "-")}</strong><br/><span class="muted" style="font-size:0.75rem;">${esc(log.actorRole || "")}</span></td>
          <td><span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:0.75rem;font-weight:600;background:${badge.bg};color:${badge.color};white-space:nowrap;">${esc(badge.label)}</span></td>
          <td style="font-size:0.84rem;">${esc(log.detail || "")}</td>
        </tr>
      `;
    })
    .join("");
}

document.getElementById("admAuditFilterAction")?.addEventListener("change", renderAdminAuditLogs);
document.getElementById("admAuditSearchInput")?.addEventListener("input", renderAdminAuditLogs);

const BACKUP_COLLECTIONS = ["sports", "schools", "referees", "matches", "athletes", "coordinators", "sport_coordinators", "settings"];

async function exportAllDataAsJsonBackup(prefix = "sportscore-backup") {
  const collectionsData = {};
  let totalDocs = 0;
  for (const colName of BACKUP_COLLECTIONS) {
    const snap = await getDocs(collection(db, colName));
    collectionsData[colName] = snap.docs.map((d) => ({ _id: d.id, ...d.data() }));
    totalDocs += snap.docs.length;
  }
  const backupPayload = {
    app: "SportScore Pro",
    version: 1,
    exportedAt: new Date().toISOString(),
    exportedBy: state.user?.email || state.user?.uid || "admin",
    totalDocs,
    collections: collectionsData,
  };
  const jsonStr = JSON.stringify(backupPayload, null, 2);
  const blob = new Blob([jsonStr], { type: "application/json;charset=utf-8" });
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const fileName = `${prefix}-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}.json`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  a.click();
  return { fileName, totalDocs };
}

document.getElementById("admExportBackupBtn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") return showToast("เฉพาะแอดมินเท่านั้นที่สำรองข้อมูลได้", "error");
  const statusEl = document.getElementById("admBackupStatus");
  try {
    if (statusEl) statusEl.textContent = "⏳ กำลังดึงข้อมูลทั้งหมดจาก Firestore...";
    const { fileName, totalDocs } = await exportAllDataAsJsonBackup("sportscore-backup");
    if (statusEl) statusEl.textContent = `✅ สำรองข้อมูลสำเร็จ (${totalDocs} รายการ) -> ${fileName}`;
    logAuditEvent("BACKUP_RESTORE", "backup", fileName, `ดาวน์โหลดไฟล์สำรองข้อมูล (${totalDocs} รายการ)`);
    showToast(`ดาวน์โหลดไฟล์สำรองข้อมูล (${totalDocs} รายการ) เรียบร้อย!`, "success");
  } catch (err) {
    if (statusEl) statusEl.textContent = `❌ สำรองข้อมูลไม่สำเร็จ: ${err.message}`;
    showToast("สำรองข้อมูลไม่สำเร็จ: " + err.message, "error");
  }
});

document.getElementById("admResetMatchesBtn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") return showToast("เฉพาะแอดมินเท่านั้นที่ล้างผลทดสอบได้", "error");
  const confirmInput = document.getElementById("admResetConfirmInput");
  const statusEl = document.getElementById("admBackupStatus");
  const typed = (confirmInput?.value || "").trim().toUpperCase();
  if (typed !== "RESET") {
    confirmInput?.focus();
    const msg = '⚠️ กรุณาพิมพ์คำว่า "RESET" ในช่องยืนยันก่อนกดปุ่ม';
    if (statusEl) statusEl.textContent = msg;
    return showToast(msg, "error");
  }
  const matches = state.matches || [];
  if (!matches.length) {
    return showToast("ยังไม่มีรายการแข่งขันในระบบ", "info");
  }
  if (
    !confirm(
      `⚠️ ยืนยันคืนค่าการแข่งขันทั้งหมด (${matches.length} คู่) กลับเป็น "รอแข่งขัน (UPCOMING)"?\n\n- คะแนน, เซ็ต, เวลา/อันดับวิ่ง, หมายเหตุ, การเช็กชื่อ และผลจับสลากสาย จะถูกล้างทั้งหมด\n- รอบไขว้สายที่มีข้อความแทน (เช่น ที่ 1 สาย A): จะถอดชื่อโรงเรียนออกกลับเป็น "รอผลสาย" โดยคงวัน/เวลา/สนามไว้ครบ\n- รอบชิงฯ กรีฑา: ถ้าสร้างไว้ล่วงหน้าจะล้างลู่เป็นลู่ว่าง / ถ้าเป็นรอบชิงฯ ที่กดสร้างอัตโนมัติจะถูกลบออกให้สะอาด\n- ระบบจะดาวน์โหลดไฟล์สำรองข้อมูล (.json) เก็บไว้ให้ก่อนเริ่มรีเซ็ตอัตโนมัติ\n\nต้องการดำเนินการต่อหรือไม่?`
    )
  ) {
    return;
  }

  try {
    if (statusEl) statusEl.textContent = "🛡️ กำลังสำรองข้อมูลอัตโนมัติก่อนรีเซ็ต...";
    const { fileName } = await exportAllDataAsJsonBackup("sportscore-pre-reset-backup");

    if (statusEl) statusEl.textContent = `⏳ กำลังรีเซ็ตการแข่งขัน ${matches.length} คู่...`;
    let deletedAutoFinals = 0;
    let resetCount = 0;
    const CHUNK_SIZE = 400;
    for (let i = 0; i < matches.length; i += CHUNK_SIZE) {
      const chunk = matches.slice(i, i + CHUNK_SIZE);
      const batch = writeBatch(db);
      chunk.forEach((m) => {
        const ref = doc(db, "matches", m.id);
        if ((m.matchType === "TRACK" && m.autoCreatedFinal) || m.autoCreatedKnockout) {
          batch.delete(ref);
          deletedAutoFinals += 1;
          return;
        }
        resetCount += 1;
        const baseReset = {
          status: "UPCOMING",
          activeRefereeId: null,
          activeRefereeName: null,
          lastUpdatedById: null,
          lastUpdatedByName: null,
          finishedAtMs: null,
          checkedInA: false,
          checkedInB: false,
          winnerSchoolId: null,
          notes: "",
        };
        if (m.matchType === "TRACK") {
          const isFinalTrack = (m.stage || "").includes("ชิงชนะเลิศ");
          const resetLanes = (m.lanes || []).map((l) => ({
            ...l,
            schoolId: isFinalTrack ? "" : (l.schoolId || ""),
            athleteName: isFinalTrack ? "" : (l.athleteName || ""),
            timeStr: "",
            timeMs: null,
            rank: null,
            dqStatus: "OK",
            dqNote: "",
            qualified: false,
          }));
          batch.update(ref, {
            ...baseReset,
            lanes: resetLanes,
          });
        } else {
          const teamReset = {
            ...baseReset,
            scoreA: 0,
            scoreB: 0,
            sets: [],
            curSetNum: 1,
            curSetPtsA: 0,
            curSetPtsB: 0,
            walkover: false,
            periodInfo: "",
          };
          if (m.placeholderA) teamReset.schoolAId = null;
          if (m.placeholderB) teamReset.schoolBId = null;
          batch.update(ref, teamReset);
        }
      });
      await batch.commit();
    }

    await setDoc(doc(db, "settings", "groupTieDraws"), { draws: {} });
    if (confirmInput) confirmInput.value = "";
    const summaryTxt = deletedAutoFinals > 0
      ? `คืนค่า ${resetCount} คู่ และลบรอบชิง/รอบไขว้ที่สร้างอัตโนมัติ ${deletedAutoFinals} คู่เรียบร้อย`
      : `คืนค่าการแข่งขันทั้งหมด ${resetCount} คู่เรียบร้อย`;
    if (statusEl) statusEl.textContent = `✅ ${summaryTxt} (สำรองไว้ที่ ${fileName})`;
    logAuditEvent("RESET_MATCHES", "matches", "all", summaryTxt);
    showToast(`🔄 ${summaryTxt}!`, "success");
  } catch (err) {
    if (statusEl) statusEl.textContent = `❌ รีเซ็ตไม่สำเร็จ: ${err.message}`;
    showToast("รีเซ็ตไม่สำเร็จ: " + err.message, "error");
  }
});

document.getElementById("admRestoreBackupBtn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") return showToast("เฉพาะแอดมินเท่านั้นที่กู้คืนข้อมูลได้", "error");
  const fileInput = document.getElementById("admRestoreBackupFile");
  const statusEl = document.getElementById("admBackupStatus");
  const file = fileInput?.files?.[0];
  if (!file) return showToast("กรุณาเลือกไฟล์ .json ที่ต้องการกู้คืนก่อน", "error");

  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    if (!parsed || parsed.app !== "SportScore Pro" || !parsed.collections || typeof parsed.collections !== "object") {
      return showToast("รูปแบบไฟล์สำรองข้อมูลไม่ถูกต้อง", "error");
    }
    const countEstimate = Object.values(parsed.collections).reduce((sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0), 0);
    if (
      !confirm(
        `♻️ ยืนยันการกู้คืนข้อมูลจากไฟล์ "${file.name}" ?\n\n- จำนวนข้อมูลทั้งหมด: ${countEstimate} รายการ\n- ข้อมูลที่มี ID ตรงกันจะถูกเขียนทับด้วยข้อมูลจากไฟล์สำรอง\n\nต้องการดำเนินการต่อหรือไม่?`
      )
    ) {
      return;
    }

    if (statusEl) statusEl.textContent = "⏳ กำลังนำเข้าข้อมูลกลับสู่ Firestore...";
    let restoredCount = 0;
    let batch = writeBatch(db);
    let batchOps = 0;

    for (const colName of BACKUP_COLLECTIONS) {
      const items = parsed.collections[colName];
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (!item || !item._id) continue;
        const { _id, ...data } = item;
        batch.set(doc(db, colName, String(_id)), data, { merge: true });
        batchOps++;
        restoredCount++;
        if (batchOps >= 400) {
          await batch.commit();
          batch = writeBatch(db);
          batchOps = 0;
        }
      }
    }
    if (batchOps > 0) {
      await batch.commit();
    }

    if (statusEl) statusEl.textContent = `✅ กู้คืนข้อมูลสำเร็จ ${restoredCount} รายการจาก ${file.name}`;
    logAuditEvent("BACKUP_RESTORE", "restore", file.name, `กู้คืนข้อมูลจากไฟล์ ${file.name} (${restoredCount} รายการ)`);
    showToast(`กู้คืนข้อมูลสำเร็จ ${restoredCount} รายการ!`, "success");
    fileInput.value = "";
  } catch (err) {
    if (statusEl) statusEl.textContent = `❌ กู้คืนข้อมูลไม่สำเร็จ: ${err.message}`;
    showToast("กู้คืนข้อมูลไม่สำเร็จ: " + err.message, "error");
  }
});

// ==================== ADMIN MATCH FILTERS ====================
function extractSportLevel(cat) {
  if (!cat) return "";
  return String(cat)
    .replace(/\s*\((ชาย|หญิง|ผสม|รวม|ชาย-หญิง)\)\s*/g, "")
    .replace(/\s*(ชาย|หญิง|ผสม|รวม)\s*$/g, "")
    .trim();
}

function populateAdmMatchFilterOptions() {
  const dateSel = document.getElementById("admMatchFilterDate");
  const sportSel = document.getElementById("admMatchFilterSport");
  const levelSel = document.getElementById("admMatchFilterLevel");
  if (dateSel) {
    const prev = dateSel.value;
    const dates = [...new Set((state.matches || []).map((m) => m.matchDate).filter(Boolean))].sort();
    dateSel.innerHTML = `<option value="">📅 ทุกวันที่แข่ง</option>` + dates.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join("");
    if (dates.includes(prev)) dateSel.value = prev;
  }
  if (sportSel) {
    const prev = sportSel.value;
    const sportNames = [...new Set((state.sports || []).map((s) => s.name).filter(Boolean))].sort((a, b) =>
      a.localeCompare(b, "th", { numeric: true })
    );
    sportSel.innerHTML = `<option value="">🏅 ทุกชนิดกีฬา</option>` + sportNames.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("");
    if (sportNames.includes(prev)) sportSel.value = prev;
  }
  if (levelSel) {
    const prev = levelSel.value;
    const levels = [...new Set((state.sports || []).map((s) => extractSportLevel(s.category)).filter(Boolean))].sort((a, b) => {
      const wDiff = getSportLevelWeight(a) - getSportLevelWeight(b);
      return wDiff !== 0 ? wDiff : a.localeCompare(b, "th", { numeric: true });
    });
    levelSel.innerHTML = `<option value="">🎓 ทุกช่วงชั้น / รุ่น</option>` + levels.map((lv) => `<option value="${esc(lv)}">${esc(lv)}</option>`).join("");
    if (levels.includes(prev)) levelSel.value = prev;
  }
}

["admMatchFilterDate", "admMatchFilterSport", "admMatchFilterLevel", "admMatchFilterGender"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", renderAdminTables);
});
document.getElementById("admMatchFilterSearch")?.addEventListener("input", renderAdminTables);
document.getElementById("admMatchFilterResetBtn")?.addEventListener("click", () => {
  ["admMatchFilterDate", "admMatchFilterSport", "admMatchFilterLevel", "admMatchFilterGender", "admMatchFilterSearch"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = "";
  });
  renderAdminTables();
});

// ==================== AUTO-FILL KNOCKOUT CROSSOVER TEAMS ====================
function resolveKnockoutPlaceholder(sportId, placeholderText) {
  const txt = (placeholderText || "").trim();
  if (!txt) return null;
  const sp = getSport(sportId);

  // 1) Group rank pattern: "ที่ 1 สาย A", "อันดับ 2 สาย B", "1 สาย A"
  const grpMatch = txt.match(/(?:ที่|อันดับ)?\s*(\d+)\s*สาย\s*([^\s()]+)/i);
  if (grpMatch) {
    const rank = parseInt(grpMatch[1], 10);
    const grpSuffix = grpMatch[2].trim();
    const stageKey = `สาย ${grpSuffix}`;
    const grpMatches = state.matches.filter((m) => m.sportId === sportId && m.stage === stageKey);
    if (!grpMatches.length) {
      return { error: `${sp.name} (${stageKey}): ยังไม่มีข้อมูลการแข่งขันในสายนี้` };
    }
    const unfinished = grpMatches.filter((m) => m.status !== "FINISHED").length;
    if (unfinished > 0) {
      return { error: `${sp.name} (${stageKey}): ยังแข่งไม่ครบ (เหลือ ${unfinished} คู่)` };
    }
    const standings = computeStandings(sportId);
    const rows = standings[stageKey] || [];
    const tiedGroups = getGroupTiedTeams(rows);
    const drawInfo = state.groupTieDraws?.[`${sportId}__${stageKey}`];
    if (tiedGroups.length > 0 && !drawInfo) {
      return { error: `${sp.name} (${stageKey}): มีทีมคะแนนเท่ากัน กรุณาจับสลากก่อน` };
    }
    const target = rows[rank - 1];
    if (!target?.schoolId) {
      return { error: `${sp.name} (${stageKey}): ไม่พบทีมอันดับที่ ${rank}` };
    }
    return { schoolId: target.schoolId, schoolName: target.schoolName };
  }

  // 2) Semifinal winner/loser pattern: "ผู้ชนะรอบรอง 1", "ชนะรอบรองฯ 2", "ผู้แพ้รอบรอง 1"
  const sfMatch = txt.match(/(ผู้ชนะ|ชนะ|ผู้แพ้|แพ้)\s*รอบรอง(?:ชนะเลิศ|ฯ)?\s*(\d+)/i);
  if (sfMatch) {
    const isLoser = sfMatch[1].includes("แพ้");
    const sfIndex = parseInt(sfMatch[2], 10) - 1;
    const sfMatches = state.matches.filter((m) => m.sportId === sportId && (m.stage || "").includes("รอง"));
    const sf = sfMatches[sfIndex];
    if (!sf) return { error: `${sp.name}: ไม่พบรอบรองฯ คู่ที่ ${sfIndex + 1}` };
    if (sf.status !== "FINISHED" || !sf.winnerSchoolId) {
      return { error: `${sp.name} (รอบรองฯ ${sfIndex + 1}): ยังแข่งไม่จบหรือยังไม่มีผู้ชนะ` };
    }
    const chosenId = isLoser ? (sf.winnerSchoolId === sf.schoolAId ? sf.schoolBId : sf.schoolAId) : sf.winnerSchoolId;
    if (!chosenId) return null;
    const sc = getSchool(chosenId);
    return { schoolId: chosenId, schoolName: sc ? sc.shortName : chosenId };
  }

  // 3) Quarterfinal / Round of 8 & Round of 16 pattern: "ผู้ชนะรอบ 8 คู่ที่ 1", "ชนะรอบ 8 1"
  const koRoundMatch = txt.match(/(?:ผู้ชนะ|ชนะ)\s*รอบ\s*(8|16)(?:\s*ทีม(?:\s*สุดท้าย)?)?(?:\s*คู่ที่)?\s*(\d+)/i);
  if (koRoundMatch) {
    const roundNum = koRoundMatch[1];
    const idx = parseInt(koRoundMatch[2], 10) - 1;
    const roundMatches = state.matches.filter(
      (m) => m.sportId === sportId && !(m.stage || "").startsWith("สาย ") && (m.stage || "").includes(roundNum)
    );
    const targetM = roundMatches[idx];
    if (!targetM) return { error: `${sp.name}: ไม่พบรอบ ${roundNum} ทีม คู่ที่ ${idx + 1}` };
    if (targetM.status !== "FINISHED" || !targetM.winnerSchoolId) {
      return { error: `${sp.name} (รอบ ${roundNum} คู่ที่ ${idx + 1}): ยังแข่งไม่จบหรือยังไม่มีผู้ชนะ` };
    }
    const sc = getSchool(targetM.winnerSchoolId);
    return { schoolId: targetM.winnerSchoolId, schoolName: sc ? sc.shortName : targetM.winnerSchoolId };
  }

  // 4) Match-order winner/loser pattern: "ผู้ชนะคู่ที่ 29", "ผู้แพ้คู่ที่ 19", "ชนะคู่ที่ 33"
  const pairMatch = txt.match(/(ผู้ชนะ|ชนะ|ผู้แพ้|แพ้)\s*คู่ที่\s*(\d+)/i);
  if (pairMatch) {
    const isLoser = pairMatch[1].includes("แพ้");
    const targetNum = parseInt(pairMatch[2], 10);
    const matchesByNum = state.matches.filter((m) => {
      if (m.sportId !== sportId) return false;
      const numMatch = String(m.matchTime || "").match(/(\d+)/);
      return numMatch && parseInt(numMatch[1], 10) === targetNum;
    });
    // Prefer knockout match if duplicate match numbers ever exist within the same sport
    const targetM =
      matchesByNum.find((m) => !(m.stage || "").startsWith("สาย")) || matchesByNum[0] || null;
    if (!targetM) return { error: `${sp.name}: ไม่พบคู่ที่ ${targetNum}` };
    if (targetM.status !== "FINISHED" || !targetM.winnerSchoolId) {
      return { error: `${sp.name} (คู่ที่ ${targetNum}): ยังแข่งไม่จบหรือยังไม่มีผู้ชนะ` };
    }
    const chosenId = isLoser
      ? targetM.winnerSchoolId === targetM.schoolAId ? targetM.schoolBId : targetM.schoolAId
      : targetM.winnerSchoolId;
    if (!chosenId) return null;
    const sc = getSchool(chosenId);
    return { schoolId: chosenId, schoolName: sc ? sc.shortName : chosenId };
  }

  return null;
}

document.getElementById("admAutoFillKnockoutBtn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") return showToast("เฉพาะแอดมินเท่านั้น", "error");
  const filterSportName = document.getElementById("admMatchFilterSport")?.value || "";
  const candidates = state.matches.filter((m) => {
    if (m.matchType === "TRACK") return false;
    if ((m.stage || "").startsWith("สาย ")) return false;
    if (filterSportName && getSport(m.sportId).name !== filterSportName) return false;
    return (!m.schoolAId && m.placeholderA) || (!m.schoolBId && m.placeholderB);
  });

  const updatesByMatch = {};
  const createsList = [];
  const previewLines = [];
  const warnings = new Set();

  // Phase A: Fill existing pre-created knockout matches with placeholders
  for (const m of candidates) {
    const sp = getSport(m.sportId);
    const patch = {};
    if (!m.schoolAId && m.placeholderA) {
      const resA = resolveKnockoutPlaceholder(m.sportId, m.placeholderA);
      if (resA?.error) warnings.add(resA.error);
      else if (resA?.schoolId) {
        patch.schoolAId = resA.schoolId;
        previewLines.push(`• [เติมชื่อ] ${sp.name} (${m.stage}) ฝั่ง A [${m.placeholderA}] → ${resA.schoolName}`);
      }
    }
    if (!m.schoolBId && m.placeholderB) {
      const resB = resolveKnockoutPlaceholder(m.sportId, m.placeholderB);
      if (resB?.error) warnings.add(resB.error);
      else if (resB?.schoolId) {
        patch.schoolBId = resB.schoolId;
        previewLines.push(`• [เติมชื่อ] ${sp.name} (${m.stage}) ฝั่ง B [${m.placeholderB}] → ${resB.schoolName}`);
      }
    }
    const finalA = patch.schoolAId || m.schoolAId;
    const finalB = patch.schoolBId || m.schoolBId;
    if (finalA && finalB && finalA === finalB) {
      warnings.add(`${sp.name} (${m.stage}): ฝั่ง A และ B ซ้ำกัน (${finalA})`);
      continue;
    }
    if (Object.keys(patch).length > 0) {
      updatesByMatch[m.id] = patch;
    }
  }

  // Phase B: Auto-create next Knockout round (Groups -> R16/R8/SF, R16 -> R8, R8 -> SF, SF -> Final + 3rd Place)
  const todayStr = new Date().toISOString().slice(0, 10);
  const makeKoPayload = (spId, stage, refMatch, winA, winB, placeA, placeB) => ({
    sportId: spId,
    matchType: "TEAM",
    matchDate: refMatch?.matchDate || todayStr,
    matchTime: "ตามกำหนดการ",
    approxTime: "",
    venue: refMatch?.venue || "",
    stage,
    refereeId: refMatch?.refereeId || null,
    schoolAId: winA,
    schoolBId: winB,
    placeholderA: placeA,
    placeholderB: placeB,
    scoreA: 0,
    scoreB: 0,
    periodInfo: "",
    notes: "",
    status: "UPCOMING",
    winnerSchoolId: null,
    autoCreatedKnockout: true,
  });

  for (const sp of state.sports || []) {
    if ((sp.sportType || "TEAM") === "TRACK") continue;
    if (filterSportName && sp.name !== filterSportName) continue;
    const spLabel = `${sp.name}${sp.category ? ` (${sp.category})` : ""}`;
    const spMatches = state.matches.filter((m) => m.sportId === sp.id && m.matchType !== "TRACK");
    const grpMatches = spMatches.filter((m) => (m.stage || "").startsWith("สาย "));
    const koMatches = spMatches.filter((m) => !(m.stage || "").startsWith("สาย "));

    // B1: Group Stage -> First Knockout Round (only when no KO matches exist yet)
    if (koMatches.length === 0) {
      if (!grpMatches.length) continue;
      const groupNames = [...new Set(grpMatches.map((m) => m.stage))].sort((a, b) =>
        a.localeCompare(b, "th", { numeric: true })
      );
      if (groupNames.length < 2) continue;

      const unfinished = grpMatches.filter((m) => m.status !== "FINISHED").length;
      if (unfinished > 0) {
        warnings.add(`${spLabel}: รอบแบ่งกลุ่มยังแข่งไม่ครบ (เหลือ ${unfinished} คู่)`);
        continue;
      }

      const standings = computeStandings(sp.id);
      let hasTieErr = false;
      for (const grp of groupNames) {
        const rows = standings[grp] || [];
        const tiedGroups = getGroupTiedTeams(rows);
        const drawInfo = state.groupTieDraws?.[`${sp.id}__${grp}`];
        if (tiedGroups.length > 0 && !drawInfo) {
          warnings.add(`${spLabel} (${grp}): มีทีมคะแนนเท่ากัน กรุณาจับสลากก่อน`);
          hasTieErr = true;
        }
      }
      if (hasTieErr) continue;

      const pairCount = Math.floor(groupNames.length / 2) * 2;
      const targetStage =
        groupNames.length === 2
          ? "รอบรองชนะเลิศ"
          : groupNames.length <= 4
          ? "รอบ 8 ทีมสุดท้าย"
          : "รอบ 16 ทีมสุดท้าย";
      const lastGrpMatch = grpMatches[grpMatches.length - 1];

      for (let i = 0; i < pairCount; i += 2) {
        const g1 = groupNames[i];
        const g2 = groupNames[i + 1];
        const rows1 = standings[g1] || [];
        const rows2 = standings[g2] || [];
        const r1_1 = rows1[0];
        const r1_2 = rows1[1];
        const r2_1 = rows2[0];
        const r2_2 = rows2[1];

        if (r1_1?.schoolId && r2_2?.schoolId && r1_1.schoolId !== r2_2.schoolId) {
          createsList.push(makeKoPayload(sp.id, targetStage, lastGrpMatch, r1_1.schoolId, r2_2.schoolId, `ที่ 1 ${g1}`, `ที่ 2 ${g2}`));
          previewLines.push(`• [สร้าง${targetStage}] ${spLabel}: ${r1_1.schoolName} (ที่ 1 ${g1}) vs ${r2_2.schoolName} (ที่ 2 ${g2})`);
        } else {
          warnings.add(`${spLabel} (${g1} vs ${g2}): ไม่พบทีมอันดับ 1 หรือ 2 ครบ`);
        }

        if (r2_1?.schoolId && r1_2?.schoolId && r2_1.schoolId !== r1_2.schoolId) {
          createsList.push(makeKoPayload(sp.id, targetStage, lastGrpMatch, r2_1.schoolId, r1_2.schoolId, `ที่ 1 ${g2}`, `ที่ 2 ${g1}`));
          previewLines.push(`• [สร้าง${targetStage}] ${spLabel}: ${r2_1.schoolName} (ที่ 1 ${g2}) vs ${r1_2.schoolName} (ที่ 2 ${g1})`);
        } else {
          warnings.add(`${spLabel} (${g2} vs ${g1}): ไม่พบทีมอันดับ 1 หรือ 2 ครบ`);
        }
      }
      continue;
    }

    // B2: Existing Knockout Progression (R16 -> R8 -> Semifinals -> Final + 3rd Place)
    const r16Matches = koMatches.filter((m) => (m.stage || "").includes("16"));
    const r8Matches = koMatches.filter((m) => (m.stage || "").includes("8"));
    const sfMatches = koMatches.filter((m) => (m.stage || "").includes("รอง") || (m.stage || "").includes("4 ทีม"));
    const finalMatches = koMatches.filter((m) => (m.stage || "").includes("ชิงชนะเลิศ") && !(m.stage || "").includes("อันดับ 3") && !(m.stage || "").includes("ที่ 3"));
    const thirdMatches = koMatches.filter((m) => (m.stage || "").includes("อันดับ 3") || (m.stage || "").includes("ที่ 3"));

    // R16 -> R8
    if (r16Matches.length >= 2 && r8Matches.length === 0) {
      const unfinished = r16Matches.filter((m) => m.status !== "FINISHED" || !m.winnerSchoolId).length;
      if (unfinished > 0) {
        warnings.add(`${spLabel}: รอบ 16 ทีมยังแข่งไม่จบ (เหลือ ${unfinished} คู่)`);
      } else {
        const lastM = r16Matches[r16Matches.length - 1];
        for (let i = 0; i + 1 < r16Matches.length; i += 2) {
          const wA = r16Matches[i].winnerSchoolId;
          const wB = r16Matches[i + 1].winnerSchoolId;
          if (wA && wB && wA !== wB) {
            const nA = getSchool(wA)?.shortName || wA;
            const nB = getSchool(wB)?.shortName || wB;
            createsList.push(makeKoPayload(sp.id, "รอบ 8 ทีมสุดท้าย", lastM, wA, wB, `ผู้ชนะรอบ 16 คู่ที่ ${i + 1}`, `ผู้ชนะรอบ 16 คู่ที่ ${i + 2}`));
            previewLines.push(`• [สร้างรอบ 8 ทีมสุดท้าย] ${spLabel}: ${nA} vs ${nB}`);
          }
        }
        continue;
      }
    }

    // R8 -> Semifinals (4 teams)
    if (r8Matches.length >= 2 && sfMatches.length === 0) {
      const unfinished = r8Matches.filter((m) => m.status !== "FINISHED" || !m.winnerSchoolId).length;
      if (unfinished > 0) {
        warnings.add(`${spLabel}: รอบ 8 ทีมยังแข่งไม่จบ (เหลือ ${unfinished} คู่)`);
      } else {
        const lastM = r8Matches[r8Matches.length - 1];
        // Pair (0 vs 2) and (1 vs 3) when 4 matches so same-group teams don't meet before the Final
        const pairs = r8Matches.length === 4 ? [[0, 2], [1, 3]] : [];
        if (!pairs.length) {
          for (let i = 0; i + 1 < r8Matches.length; i += 2) pairs.push([i, i + 1]);
        }
        for (const [idxA, idxB] of pairs) {
          const wA = r8Matches[idxA]?.winnerSchoolId;
          const wB = r8Matches[idxB]?.winnerSchoolId;
          if (wA && wB && wA !== wB) {
            const nA = getSchool(wA)?.shortName || wA;
            const nB = getSchool(wB)?.shortName || wB;
            createsList.push(makeKoPayload(sp.id, "รอบรองชนะเลิศ", lastM, wA, wB, `ผู้ชนะรอบ 8 คู่ที่ ${idxA + 1}`, `ผู้ชนะรอบ 8 คู่ที่ ${idxB + 1}`));
            previewLines.push(`• [สร้างรอบรองชนะเลิศ] ${spLabel}: ${nA} vs ${nB}`);
          }
        }
        continue;
      }
    }

    // Semifinals -> Final + 3rd Place
    if (sfMatches.length >= 2 && finalMatches.length === 0) {
      const unfinished = sfMatches.filter((m) => m.status !== "FINISHED" || !m.winnerSchoolId).length;
      if (unfinished > 0) {
        warnings.add(`${spLabel}: รอบรองชนะเลิศยังแข่งไม่จบ (เหลือ ${unfinished} คู่)`);
      } else {
        const lastM = sfMatches[sfMatches.length - 1];
        const sf1 = sfMatches[0];
        const sf2 = sfMatches[1];
        const w1 = sf1.winnerSchoolId;
        const w2 = sf2.winnerSchoolId;
        if (w1 && w2 && w1 !== w2) {
          const nw1 = getSchool(w1)?.shortName || w1;
          const nw2 = getSchool(w2)?.shortName || w2;
          createsList.push(makeKoPayload(sp.id, "รอบชิงชนะเลิศ", lastM, w1, w2, "ผู้ชนะรอบรอง 1", "ผู้ชนะรอบรอง 2"));
          previewLines.push(`• [สร้างรอบชิงชนะเลิศ] ${spLabel}: ${nw1} vs ${nw2}`);
        }
        if (thirdMatches.length === 0) {
          const l1 = sf1.winnerSchoolId === sf1.schoolAId ? sf1.schoolBId : sf1.schoolAId;
          const l2 = sf2.winnerSchoolId === sf2.schoolAId ? sf2.schoolBId : sf2.schoolAId;
          if (l1 && l2 && l1 !== l2) {
            const nl1 = getSchool(l1)?.shortName || l1;
            const nl2 = getSchool(l2)?.shortName || l2;
            createsList.push(makeKoPayload(sp.id, "รอบชิงอันดับ 3", lastM, l1, l2, "ผู้แพ้รอบรอง 1", "ผู้แพ้รอบรอง 2"));
            previewLines.push(`• [สร้างรอบชิงอันดับ 3] ${spLabel}: ${nl1} vs ${nl2}`);
          }
        }
      }
    }
  }

  let finalCreatesList = createsList;
  let finalPreviewLines = previewLines;
  const hasThirdPlaceCreates = createsList.some((c) => c.stage === "รอบชิงอันดับ 3");
  if (hasThirdPlaceCreates) {
    const wantThird = confirm(
      `🥉 พบรายการที่กำลังเข้าสู่รอบชิงชนะเลิศ\n\nต้องการสร้างคู่ "รอบชิงอันดับ 3" (ชิงเหรียญทองแดง) ด้วยหรือไม่?\n\n• กด [ตกลง / OK] = สร้างทั้งรอบชิงชนะเลิศ และรอบชิงอันดับ 3\n• กด [ยกเลิก / Cancel] = สร้างเฉพาะ "รอบชิงชนะเลิศ" อย่างเดียว`
    );
    if (!wantThird) {
      finalCreatesList = createsList.filter((c) => c.stage !== "รอบชิงอันดับ 3");
      finalPreviewLines = previewLines.filter((line) => !line.includes("[สร้างรอบชิงอันดับ 3]"));
    }
  }

  const matchIds = Object.keys(updatesByMatch);
  if (!matchIds.length && !finalCreatesList.length) {
    const warnMsg = warnings.size ? "\n\nสาเหตุ:\n- " + [...warnings].slice(0, 6).join("\n- ") : "";
    return alert(
      warnings.size
        ? `⏳ ยังไม่สามารถดึงทีมเข้ารอบไขว้ได้ในขณะนี้${warnMsg}`
        : "ไม่พบคู่รอบไขว้ที่รอใส่ชื่อทีม หรือยังไม่มีกีฬาที่แข่งจบรอบแบ่งกลุ่มครบทุกสาย"
    );
  }

  const warnText = warnings.size ? `\n\n⚠️ ข้ามบางรายการที่ยังไม่พร้อม:\n- ${[...warnings].slice(0, 4).join("\n- ")}` : "";
  if (
    !confirm(
      `⚡ พบรายการพร้อมอัปเดต ${matchIds.length} คู่ และสร้างรอบไขว้ใหม่อัตโนมัติ ${finalCreatesList.length} คู่:\n\n${finalPreviewLines.slice(0, 12).join("\n")}${finalPreviewLines.length > 12 ? `\n...และอีก ${finalPreviewLines.length - 12} รายการ` : ""}${warnText}\n\nยืนยันดึงทีมเข้ารอบไขว้สายทันทีหรือไม่?`
    )
  ) {
    return;
  }

  if (state.simMode) {
    // Dry-run mode: apply strictly in memory, NEVER touch Firestore
    for (const id of matchIds) {
      const m = state.matches.find((x) => x.id === id);
      if (m) Object.assign(m, updatesByMatch[id]);
    }
    finalCreatesList.forEach((payload, i) => {
      state.matches.push({ id: `sim_ko_${Date.now()}_${i}`, ...payload });
    });
    renderLiveTab();
    renderScheduleTab();
    if (state.userProfile?.role === "admin") renderAdminTables();
    showToast(`🧪 [Dry Run] ทดสอบดึงทีมรอบไขว้สำเร็จ (อัปเดต ${matchIds.length} / สร้างใหม่ ${finalCreatesList.length} คู่ — ไม่บันทึกจริง)`, "success");
    return;
  }

  try {
    const batch = writeBatch(db);
    for (const id of matchIds) {
      batch.update(doc(db, "matches", id), updatesByMatch[id]);
    }
    for (const payload of finalCreatesList) {
      batch.set(doc(collection(db, "matches")), payload);
    }
    await batch.commit();
    logAuditEvent(
      "AUTO_FILL_KNOCKOUT",
      "matches",
      matchIds.join(",") || "auto-created",
      `อัปเดต ${matchIds.length} คู่ และสร้างรอบไขว้ใหม่อัตโนมัติ ${finalCreatesList.length} คู่`
    );
    showToast(`⚡ จัดทีมรอบไขว้สายสำเร็จ (อัปเดต ${matchIds.length} / สร้างใหม่ ${finalCreatesList.length} คู่)!`, "success");
  } catch (err) {
    showToast("ดึงทีมเข้ารอบไม่สำเร็จ: " + err.message, "error");
  }
});

document.getElementById("admAutoCreateTrackFinalBtn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") return showToast("เฉพาะแอดมินเท่านั้น", "error");
  const filterSportName = document.getElementById("admMatchFilterSport")?.value || "";
  const trackBySport = {};
  state.matches.forEach((m) => {
    if (m.matchType !== "TRACK") return;
    if (filterSportName && getSport(m.sportId).name !== filterSportName) return;
    if (!trackBySport[m.sportId]) trackBySport[m.sportId] = [];
    trackBySport[m.sportId].push(m);
  });

  const sportIds = Object.keys(trackBySport);
  if (!sportIds.length) {
    return showToast("ไม่พบรายการแข่งขันกรีฑา (ลู่วิ่ง) ในระบบ", "info");
  }

  const actions = [];
  const warnings = [];
  const previewLines = [];
  const todayStr = new Date().toISOString().slice(0, 10);

  for (const sportId of sportIds) {
    const sp = getSport(sportId);
    const spLabel = `${sp.name}${sp.category ? ` (${sp.category})` : ""}`;
    const list = trackBySport[sportId];
    const heats = list.filter((m) => !(m.stage || "").includes("ชิงชนะเลิศ"));
    const finals = list.filter((m) => (m.stage || "").includes("ชิงชนะเลิศ"));

    if (!heats.length) continue;

    const filledFinal = finals.find((f) => (f.lanes || []).some((l) => l.schoolId || l.athleteName));
    if (filledFinal) {
      warnings.push(`${spLabel}: มีรอบชิงชนะเลิศและรายชื่อนักกีฬาแล้ว`);
      continue;
    }

    const unfinished = heats.filter((h) => h.status !== "FINISHED").length;
    if (unfinished > 0) {
      warnings.push(`${spLabel}: รอบคัดเลือกยังแข่งไม่ครบ (เหลือ ${unfinished} ฮีท)`);
      continue;
    }

    const qualifiers = [];
    heats.forEach((h) => {
      (h.lanes || [])
        .filter((l) => l.qualified && (l.dqStatus || "OK") === "OK" && (l.schoolId || l.athleteName))
        .sort((a, b) => (a.rank || 99) - (b.rank || 99))
        .forEach((l) => {
          qualifiers.push({ schoolId: l.schoolId || "", athleteName: l.athleteName || "" });
        });
    });

    if (qualifiers.length < 2) {
      warnings.push(`${spLabel}: มีผู้ผ่านเข้ารอบเพียง ${qualifiers.length} คน (ต้องมีอย่างน้อย 2 คน)`);
      continue;
    }

    if (qualifiers.length > 10) {
      warnings.push(`${spLabel}: มีผู้เข้ารอบ ${qualifiers.length} คน (เกิน 10 ลู่ — ระบบตัดมาให้ 10 คนแรก)`);
    }

    const selected = qualifiers.slice(0, 10);
    for (let i = selected.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [selected[i], selected[j]] = [selected[j], selected[i]];
    }

    const finalLanes = selected.map((q, idx) => ({
      lane: idx + 1,
      schoolId: q.schoolId || "",
      athleteName: q.athleteName || "",
      timeStr: "",
      rank: null,
      dqStatus: "OK",
      qualified: false,
    }));

    const lastHeat = heats[heats.length - 1];
    const emptyFinal = finals[0] || null;
    const laneNames = finalLanes.map((l) => {
      const sc = l.schoolId ? getSchool(l.schoolId) : null;
      return `ลู่ ${l.lane}: ${sc ? sc.shortName : l.athleteName}`;
    });

    if (emptyFinal) {
      actions.push({
        type: "update",
        id: emptyFinal.id,
        spLabel,
        payload: {
          laneCount: finalLanes.length,
          lanes: finalLanes,
        },
      });
      previewLines.push(`• [อัปเดต] ${spLabel} (${finalLanes.length} ลู่สุ่มแล้ว: ${laneNames.slice(0, 3).join(", ")}${finalLanes.length > 3 ? "..." : ""})`);
    } else {
      actions.push({
        type: "create",
        spLabel,
        payload: {
          sportId,
          matchDate: lastHeat.matchDate || todayStr,
          matchTime: "ตามกำหนดการ",
          approxTime: "",
          venue: lastHeat.venue || "",
          stage: "รอบชิงชนะเลิศ",
          refereeId: lastHeat.refereeId || null,
          matchType: "TRACK",
          laneCount: finalLanes.length,
          qualifyTopN: Math.max(1, Math.min(8, finalLanes.length)),
          lanes: finalLanes,
          schoolAId: null,
          schoolBId: null,
          placeholderA: "",
          placeholderB: "",
          scoreA: 0,
          scoreB: 0,
          periodInfo: "",
          notes: "",
          status: "UPCOMING",
          winnerSchoolId: null,
          autoCreatedFinal: true,
        },
      });
      previewLines.push(`• [สร้างใหม่] ${spLabel} (${finalLanes.length} ลู่สุ่มแล้ว: ${laneNames.slice(0, 3).join(", ")}${finalLanes.length > 3 ? "..." : ""})`);
    }
  }

  if (!actions.length) {
    const warnMsg = warnings.length ? "\n\nสาเหตุ:\n- " + warnings.slice(0, 8).join("\n- ") : "";
    return alert(`⏳ ยังไม่พบรายการกรีฑาที่พร้อมสร้างรอบชิงชนะเลิศ${warnMsg}`);
  }

  const warnText = warnings.length ? `\n\n⚠️ รายการที่ข้าม:\n- ${warnings.slice(0, 5).join("\n- ")}` : "";
  if (
    !confirm(
      `🏃‍♂️ พบรายการกรีฑาที่พร้อมจัดรอบชิงชนะเลิศ ${actions.length} รายการ:\n\n${previewLines.slice(0, 10).join("\n")}${previewLines.length > 10 ? `\n...และอีก ${previewLines.length - 10} รายการ` : ""}${warnText}\n\nระบบจะดึงผู้เข้ารอบลงลู่วิ่งและสุ่มลู่ให้อัตโนมัติ\nยืนยันสร้างรอบชิงชนะเลิศทันทีหรือไม่?`
    )
  ) {
    return;
  }

  try {
    const batch = writeBatch(db);
    for (const act of actions) {
      if (act.type === "update") {
        batch.update(doc(db, "matches", act.id), act.payload);
      } else {
        batch.set(doc(collection(db, "matches")), act.payload);
      }
    }
    await batch.commit();
    logAuditEvent(
      "AUTO_CREATE_TRACK_FINALS",
      "matches",
      actions.map((a) => a.spLabel).join(", "),
      `สร้าง/อัปเดตรอบชิงชนะเลิศกรีฑาอัตโนมัติ ${actions.length} รายการ`
    );
    showToast(`🏃‍♂️ สร้างรอบชิงชนะเลิศกรีฑาสำเร็จ ${actions.length} รายการ!`, "success");
  } catch (err) {
    showToast("สร้างรอบชิงฯ กรีฑาไม่สำเร็จ: " + err.message, "error");
  }
});

// ==================== CLONE TEAM SCHEDULE ====================
function getTeamMatchCountBySport(sportId) {
  return (state.matches || []).filter((m) => m.sportId === sportId && m.matchType !== "TRACK").length;
}

function updateCloneScheduleModalUI() {
  const srcSel = document.getElementById("cloneSourceSport");
  const tgtSel = document.getElementById("cloneTargetSport");
  const infoEl = document.getElementById("clonePreviewInfo");
  if (!srcSel || !tgtSel || !infoEl) return;

  const teamSports = (state.sports || []).filter((s) => (s.sportType || "TEAM") !== "TRACK");
  const sourceCandidates = teamSports.filter((s) => getTeamMatchCountBySport(s.id) > 0);
  const prevSrc = srcSel.value;
  srcSel.innerHTML = sourceCandidates.length
    ? sourceCandidates
        .map((s) => `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)}) — ${getTeamMatchCountBySport(s.id)} คู่</option>`)
        .join("")
    : `<option value="">-- ยังไม่มีกีฬาประเภททีมที่มีตารางแข่ง --</option>`;
  if (prevSrc && [...srcSel.options].some((o) => o.value === prevSrc)) {
    srcSel.value = prevSrc;
  }

  const chosenSrcId = srcSel.value;
  const targetCandidates = teamSports.filter((s) => s.id !== chosenSrcId);
  const prevTgt = tgtSel.value;
  tgtSel.innerHTML = targetCandidates.length
    ? targetCandidates
        .map((s) => {
          const cnt = getTeamMatchCountBySport(s.id);
          const tag = cnt > 0 ? `มีแล้ว ${cnt} คู่` : "ยังไม่มีตาราง (0 คู่)";
          return `<option value="${s.id}">${esc(s.icon)} ${esc(s.name)} (${esc(s.category)}) — ${tag}</option>`;
        })
        .join("")
    : `<option value="">-- ไม่มีกีฬาปลายทางอื่น --</option>`;
  if (prevTgt && prevTgt !== chosenSrcId && [...tgtSel.options].some((o) => o.value === prevTgt)) {
    tgtSel.value = prevTgt;
  }

  updateClonePreviewBanner();
}

function updateClonePreviewBanner() {
  const srcId = document.getElementById("cloneSourceSport")?.value;
  const tgtId = document.getElementById("cloneTargetSport")?.value;
  const includeKo = Boolean(document.getElementById("cloneIncludeKnockout")?.checked);
  const infoEl = document.getElementById("clonePreviewInfo");
  if (!infoEl) return;

  if (!srcId || !tgtId) {
    infoEl.style.background = "#f1f5f9";
    infoEl.style.color = "#475569";
    infoEl.textContent = "กรุณาเลือกกีฬาต้นทางและกีฬาปลายทางให้ครบถ้วน";
    return;
  }

  const srcMatches = (state.matches || []).filter((m) => {
    if (m.sportId !== srcId || m.matchType === "TRACK") return false;
    if (!includeKo && !(m.stage || "").startsWith("สาย ")) return false;
    return true;
  });
  const tgtCount = getTeamMatchCountBySport(tgtId);
  if (tgtCount > 0) {
    infoEl.style.background = "#fffbeb";
    infoEl.style.color = "#92400e";
    infoEl.innerHTML = `⚠️ กีฬาปลายทางมีตารางอยู่แล้ว <strong>${tgtCount} คู่</strong> • จะโคลนเพิ่มอีก <strong>${srcMatches.length} คู่</strong>`;
  } else {
    infoEl.style.background = "#eff6ff";
    infoEl.style.color = "#1e3a8a";
    infoEl.innerHTML = `📋 พร้อมโคลนตารางแข่งขันจำนวน <strong>${srcMatches.length} คู่</strong> ไปยังกีฬาปลายทาง`;
  }
}

document.getElementById("admCloneScheduleBtn")?.addEventListener("click", () => {
  if (state.userProfile?.role !== "admin") return showToast("เฉพาะแอดมินเท่านั้น", "error");
  updateCloneScheduleModalUI();
  document.getElementById("admCloneScheduleModal")?.classList.remove("hidden");
});

["admCloneCloseBtn", "admCloneCancelBtn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    document.getElementById("admCloneScheduleModal")?.classList.add("hidden");
  });
});

document.getElementById("admCloneScheduleModal")?.addEventListener("click", (e) => {
  if (e.target.id === "admCloneScheduleModal") e.target.classList.add("hidden");
});

document.getElementById("cloneSourceSport")?.addEventListener("change", updateCloneScheduleModalUI);
["cloneTargetSport", "cloneIncludeSchools", "cloneIncludeKnockout"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", updateClonePreviewBanner);
});

document.getElementById("admCloneConfirmBtn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") return showToast("เฉพาะแอดมินเท่านั้น", "error");
  const srcId = document.getElementById("cloneSourceSport")?.value;
  const tgtId = document.getElementById("cloneTargetSport")?.value;
  if (!srcId || !tgtId || srcId === tgtId) {
    return showToast("กรุณาเลือกกีฬาต้นทางและกีฬาปลายทางให้ถูกต้อง", "error");
  }

  const includeSchools = Boolean(document.getElementById("cloneIncludeSchools")?.checked);
  const includeKo = Boolean(document.getElementById("cloneIncludeKnockout")?.checked);

  const srcMatches = (state.matches || []).filter((m) => {
    if (m.sportId !== srcId || m.matchType === "TRACK") return false;
    if (!includeKo && !(m.stage || "").startsWith("สาย ")) return false;
    return true;
  });

  if (!srcMatches.length) {
    return showToast("ไม่พบคู่แข่งขันที่ตรงกับเงื่อนไขในกีฬาต้นทาง", "error");
  }

  const srcSp = getSport(srcId);
  const tgtSp = getSport(tgtId);
  const existingTgtCount = getTeamMatchCountBySport(tgtId);
  const warnDup = existingTgtCount > 0 ? `\n\n⚠️ คำเตือน: กีฬาปลายทางมีคู่แข่งขันอยู่แล้ว ${existingTgtCount} คู่ (การโคลนจะเป็นการเพิ่มคู่ใหม่เข้าไป)` : "";

  if (
    !confirm(
      `📋 ยืนยันโคลนตารางแข่งขัน ${srcMatches.length} คู่?\n\nจาก: ${srcSp.name} (${srcSp.category})\nไปยัง: ${tgtSp.name} (${tgtSp.category})${warnDup}\n\nคู่ที่สร้างใหม่ทั้งหมดจะถูกล้างผลคะแนนเป็น "รอแข่งขัน (0 - 0)"`
    )
  ) {
    return;
  }

  try {
    const payloads = srcMatches.map((m) => {
      const hasPlaceA = Boolean(m.placeholderA);
      const hasPlaceB = Boolean(m.placeholderB);
      return {
        sportId: tgtId,
        matchType: "TEAM",
        matchDate: m.matchDate || "2026-12-01",
        matchTime: m.matchTime || "ตามกำหนดการ",
        approxTime: m.approxTime || "",
        venue: m.venue || "",
        stage: m.stage || "สาย A",
        refereeId: m.refereeId || null,
        schoolAId: hasPlaceA ? null : includeSchools ? m.schoolAId || null : null,
        schoolBId: hasPlaceB ? null : includeSchools ? m.schoolBId || null : null,
        placeholderA: m.placeholderA || "",
        placeholderB: m.placeholderB || "",
        scoreA: 0,
        scoreB: 0,
        sets: [],
        curSetNum: 1,
        curSetPtsA: 0,
        curSetPtsB: 0,
        walkover: false,
        checkedInA: false,
        checkedInB: false,
        periodInfo: "",
        notes: "",
        status: "UPCOMING",
        winnerSchoolId: null,
      };
    });

    const CHUNK_SIZE = 400;
    for (let i = 0; i < payloads.length; i += CHUNK_SIZE) {
      const chunk = payloads.slice(i, i + CHUNK_SIZE);
      const batch = writeBatch(db);
      chunk.forEach((p) => {
        batch.set(doc(collection(db, "matches")), p);
      });
      await batch.commit();
    }

    document.getElementById("admCloneScheduleModal")?.classList.add("hidden");
    logAuditEvent(
      "CLONE_TEAM_SCHEDULE",
      "matches",
      tgtId,
      `โคลนตารางจาก ${srcSp.name} (${srcSp.category}) ไปยัง ${tgtSp.name} (${tgtSp.category}) จำนวน ${payloads.length} คู่`
    );
    showToast(`📋 โคลนตารางไปยัง ${tgtSp.name} (${tgtSp.category}) สำเร็จ ${payloads.length} คู่!`, "success");
  } catch (err) {
    showToast("โคลนตารางไม่สำเร็จ: " + err.message, "error");
  }
});

document.getElementById("admCleanupOrphanBtn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") return showToast("เฉพาะแอดมินเท่านั้น", "error");
  const validSportIds = new Set((state.sports || []).map((s) => s.id));
  const orphanMatches = (state.matches || []).filter((m) => !validSportIds.has(m.sportId));
  const orphanAthletes = (state.allAthletes || []).filter((a) => !validSportIds.has(a.sportId));

  if (!orphanMatches.length && !orphanAthletes.length) {
    return showToast("✅ ไม่พบคู่แข่งขันหรือนักกีฬาที่ไม่มีชนิดกีฬาผูกอยู่", "info");
  }

  const parts = [];
  if (orphanMatches.length) parts.push(`คู่แข่งขันที่กีฬาถูกลบ (-) จำนวน ${orphanMatches.length} คู่`);
  if (orphanAthletes.length) parts.push(`รายชื่อนักกีฬาที่กีฬาถูกลบ จำนวน ${orphanAthletes.length} คน`);

  if (!(await showConfirmDialog({ icon: "🧹", title: "ยืนยันล้างข้อมูลตกค้าง", message: "พบข้อมูลที่ไม่มีชนิดกีฬาผูกอยู่ ต้องการลบออกทั้งหมดให้สะอาดใช่หรือไม่?", warningText: `• ${parts.join("\n• ")}`, confirmText: "🧹 ยืนยันล้างทั้งหมด" }))) {
    return;
  }

  try {
    const refs = [
      ...orphanMatches.map((m) => doc(db, "matches", m.id)),
      ...orphanAthletes.map((a) => doc(db, "athletes", a.id)),
    ];
    const CHUNK_SIZE = 400;
    for (let i = 0; i < refs.length; i += CHUNK_SIZE) {
      const batch = writeBatch(db);
      refs.slice(i, i + CHUNK_SIZE).forEach((r) => batch.delete(r));
      await batch.commit();
    }
    logAuditEvent("CLEANUP_ORPHAN_SPORTS", "matches", "orphan", `ล้างข้อมูลตกค้าง: ${parts.join(", ")}`);
    showToast(`🧹 ล้างข้อมูลตกค้างเรียบร้อย (${parts.join(", ")})`, "success");
  } catch (err) {
    showToast("ล้างข้อมูลตกค้างไม่สำเร็จ: " + err.message, "error");
  }
});

// ==================== SHARE LINK & QR CODE POSTER ====================
const TAB_SHARE_LABELS = {
  live: "หน้าคะแนนสด & ผลการแข่งขัน",
  medals: "หน้าสรุปเหรียญรางวัลรวมโรงเรียน",
  schedule: "หน้าตารางแข่งขัน & สายไขว้",
  referee: "หน้ากรรมการตัดสิน",
  school: "หน้าโรงเรียนส่งรายชื่อ",
  contacts: "หน้าผู้ประสานงาน",
  cert: "หน้าเกียรติบัตรการแข่งขัน",
  admin: "หน้าผู้ดูแลระบบ",
};

function getCurrentShareUrl() {
  const url = new URL(window.location.href);
  const tab = state.activeTab || "live";
  if (tab === "live") url.searchParams.delete("tab");
  else url.searchParams.set("tab", tab);
  return url.toString();
}

document.getElementById("shareQrBtn")?.addEventListener("click", () => {
  const shareUrl = getCurrentShareUrl();
  const tabLabel = TAB_SHARE_LABELS[state.activeTab || "live"] || "ระบบรายงานผลคะแนนกีฬาออนไลน์";
  const labelEl = document.getElementById("shareQrPageLabel");
  const urlInp = document.getElementById("shareQrUrlInput");
  const imgEl = document.getElementById("shareQrImg");
  const nativeBtn = document.getElementById("shareQrNativeBtn");
  if (labelEl) labelEl.textContent = `สแกน QR Code เพื่อเปิด "${tabLabel}"`;
  if (urlInp) urlInp.value = shareUrl;
  if (imgEl) {
    imgEl.src =
      generateQrSvgDataUrl(shareUrl, 260, 4) ||
      `https://api.qrserver.com/v1/create-qr-code/?size=260x260&margin=8&data=${encodeURIComponent(shareUrl)}`;
  }
  if (nativeBtn) nativeBtn.classList.toggle("hidden", typeof navigator.share !== "function");
  document.getElementById("shareQrModal")?.classList.remove("hidden");
});

document.getElementById("shareQrCloseBtn")?.addEventListener("click", () => {
  document.getElementById("shareQrModal")?.classList.add("hidden");
});
document.getElementById("shareQrModal")?.addEventListener("click", (e) => {
  if (e.target.id === "shareQrModal") e.target.classList.add("hidden");
});

document.getElementById("shareQrCopyBtn")?.addEventListener("click", async () => {
  const url = document.getElementById("shareQrUrlInput")?.value || getCurrentShareUrl();
  try {
    await navigator.clipboard.writeText(url);
    showToast("📋 คัดลอกลิงก์เรียบร้อย! นำไปวางส่งใน LINE ได้เลย", "success");
  } catch (_) {
    const inp = document.getElementById("shareQrUrlInput");
    if (inp) {
      inp.select();
      document.execCommand("copy");
      showToast("📋 คัดลอกลิงก์เรียบร้อย!", "success");
    }
  }
});

document.getElementById("shareQrNativeBtn")?.addEventListener("click", async () => {
  const url = document.getElementById("shareQrUrlInput")?.value || getCurrentShareUrl();
  const tabLabel = TAB_SHARE_LABELS[state.activeTab || "live"] || "ระบบรายงานผลคะแนนกีฬาออนไลน์";
  if (typeof navigator.share === "function") {
    try {
      await navigator.share({
        title: "กีฬาเครือข่ายการศึกษาอำเภอภักดีชุมพล",
        text: `ติดตาม${tabLabel}แบบสดๆ ได้ที่นี่:`,
        url,
      });
    } catch (_) {}
  }
});

document.getElementById("shareQrPrintBtn")?.addEventListener("click", () => {
  // ป้ายติดสนามชี้ไปหน้าหลักคะแนนสดเสมอ (ไม่ติด ?tab=admin หรือแท็บหลังบ้าน)
  const posterUrlObj = new URL(window.location.href);
  posterUrlObj.search = "";
  posterUrlObj.hash = "";
  const posterUrl = posterUrlObj.toString();
  const logoUrl = new URL("./logo-512.png", window.location.href).href;
  const qrSrc =
    generateQrSvgDataUrl(posterUrl, 640, 3) ||
    `https://api.qrserver.com/v1/create-qr-code/?size=640x640&margin=12&data=${encodeURIComponent(posterUrl)}`;
  const win = window.open("", "_blank", "width=820,height=1050");
  if (!win) return showToast("เบราว์เซอร์บล็อกหน้าต่างพิมพ์ กรุณาอนุญาต Popup", "error");
  win.document.write(`<!DOCTYPE html><html lang="th"><head><meta charset="UTF-8"><title>ป้าย QR Code ติดสนาม (A4)</title>
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Prompt:wght@400;500;600;700;800&display=swap" rel="stylesheet" />
    <style>
      @page { size: A4 portrait; margin: 0; }
      * { box-sizing: border-box; margin: 0; padding: 0; }
      html, body {
        width: 210mm;
        height: 297mm;
        font-family: "Prompt", "Sarabun", -apple-system, BlinkMacSystemFont, sans-serif;
        background: #ffffff;
        color: #0f172a;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }
      .page {
        width: 210mm;
        height: 297mm;
        padding: 9mm;
        background: #ffffff;
        display: flex;
        align-items: stretch;
        justify-content: stretch;
      }
      .poster {
        flex: 1;
        width: 100%;
        height: 100%;
        background: #ffffff;
        border: 1.5mm solid #1e3a8a;
        border-radius: 7mm;
        overflow: hidden;
        display: flex;
        flex-direction: column;
        justify-content: space-between;
      }
      .header {
        background: #ffffff;
        color: #0f172a;
        text-align: center;
        padding: 7.5mm 10mm 5.5mm;
        position: relative;
        flex-shrink: 0;
      }
      .header::after {
        content: "";
        position: absolute;
        left: 12mm; right: 12mm; bottom: 0;
        height: 1.6mm;
        border-radius: 999px;
        background: linear-gradient(90deg, #1e3a8a 0%, #f59e0b 50%, #1e3a8a 100%);
      }
      .logo-ring {
        width: 25mm;
        height: 25mm;
        margin: 0 auto 3.5mm;
        border-radius: 50%;
        padding: 1.3mm;
        background: linear-gradient(135deg, #fde047, #f59e0b);
      }
      .logo {
        width: 100%;
        height: 100%;
        border-radius: 50%;
        object-fit: cover;
        background: #ffffff;
        display: block;
      }
      .eyebrow {
        display: inline-block;
        font-size: 10.5pt;
        font-weight: 700;
        color: #1e3a8a;
        background: #eff6ff;
        border: 0.5mm solid #93c5fd;
        border-radius: 999px;
        padding: 1mm 5mm;
        margin-bottom: 3mm;
      }
      h1 {
        font-size: 23pt;
        font-weight: 800;
        line-height: 1.24;
        color: #0f2964;
        margin-bottom: 2mm;
      }
      .subtitle {
        font-size: 12pt;
        font-weight: 500;
        color: #475569;
      }
      .center {
        flex: 1;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        padding: 5mm 12mm 4mm;
        background: #ffffff;
      }
      .qr-card {
        position: relative;
        background: #ffffff;
        border: 1.5mm solid #1e3a8a;
        border-radius: 6.5mm;
        padding: 4.5mm;
        margin-bottom: 5mm;
      }
      .qr-card::before, .qr-card::after {
        content: "";
        position: absolute;
        width: 11mm;
        height: 11mm;
        border: 1.9mm solid #f59e0b;
        pointer-events: none;
      }
      .qr-card::before {
        top: -1.9mm; left: -1.9mm;
        border-right: none; border-bottom: none;
        border-radius: 6.5mm 0 0 0;
      }
      .qr-card::after {
        bottom: -1.9mm; right: -1.9mm;
        border-left: none; border-top: none;
        border-radius: 0 0 6.5mm 0;
      }
      .qr-img {
        width: 90mm;
        height: 90mm;
        display: block;
      }
      .cta-pill {
        background: #dc2626;
        color: #ffffff;
        font-size: 18pt;
        font-weight: 800;
        padding: 2.8mm 10mm;
        border-radius: 999px;
        margin-bottom: 2.5mm;
      }
      .cta-sub {
        font-size: 11.5pt;
        font-weight: 500;
        color: #334155;
        margin-bottom: 4.5mm;
      }
      .features {
        display: flex;
        gap: 3.5mm;
        width: 100%;
        justify-content: center;
      }
      .feat {
        flex: 1;
        background: #ffffff;
        border: 0.5mm solid #cbd5e1;
        border-radius: 3.5mm;
        padding: 3mm 2mm;
        text-align: center;
      }
      .feat-icon {
        font-size: 16pt;
        line-height: 1.1;
        margin-bottom: 1mm;
      }
      .feat-label {
        font-size: 10pt;
        font-weight: 700;
        color: #1e3a8a;
        line-height: 1.25;
      }
      .footer {
        flex-shrink: 0;
        background: #ffffff;
        color: #0f172a;
        padding: 4mm 10mm 5mm;
        text-align: center;
        border-top: 1.2mm solid #f59e0b;
      }
      .date-badge {
        font-size: 15pt;
        font-weight: 800;
        color: #0f2964;
        margin-bottom: 0.6mm;
      }
      .footer-note {
        font-size: 9.8pt;
        color: #64748b;
        font-weight: 400;
      }
    </style></head><body>
    <div class="page">
      <div class="poster">
        <div class="header">
          <div class="logo-ring">
            <img class="logo" src="${logoUrl}" alt="โลโก้การแข่งขัน" onerror="this.parentElement.style.display='none'" />
          </div>
          <div class="eyebrow">🏆 รายงานผลการแข่งขันสดออนไลน์</div>
          <h1>กีฬาเครือข่ายการศึกษา<br/>อำเภอภักดีชุมพล</h1>
          <div class="subtitle">ติดตามคะแนนสด • ตารางแข่งขัน • สรุปเหรียญรางวัล</div>
        </div>
        <div class="center">
          <div class="qr-card">
            <img class="qr-img" src="${qrSrc}" alt="QR Code" onload="setTimeout(()=>window.print(),350)" />
          </div>
          <div class="cta-pill">📱 สแกนเพื่อดูผลสดทันที</div>
          <div class="cta-sub">เปิดกล้องมือถือ หรือแอป LINE สแกนได้เลย</div>
          <div class="features">
            <div class="feat"><div class="feat-icon">⚡</div><div class="feat-label">คะแนนสด<br/>เรียลไทม์</div></div>
            <div class="feat"><div class="feat-icon">📅</div><div class="feat-label">ตารางแข่งขัน<br/>&amp; สายไขว้</div></div>
            <div class="feat"><div class="feat-icon">🏅</div><div class="feat-label">สรุปเหรียญ<br/>รวมโรงเรียน</div></div>
          </div>
        </div>
        <div class="footer">
          <div class="date-badge">🗓️ วันที่ 21 – 25 ธันวาคม 2569</div>
          <div class="footer-note">SportScore Pro • ระบบรายงานผลการแข่งขันกีฬาออนไลน์</div>
        </div>
      </div>
    </div>
    </body></html>`);
  win.document.close();
});

// ==================== REFEREE KEEP SCREEN AWAKE (WAKE LOCK) ====================
let refWakeLockSentinel = null;
let refWakeLockDesired = false;

function updateRefWakeLockBtnUI() {
  const btn = document.getElementById("refWakeLockBtn");
  if (!btn) return;
  if (refWakeLockDesired && refWakeLockSentinel) {
    btn.textContent = "🔆 กันจอดับ: เปิดอยู่";
    btn.classList.remove("btn-outline");
    btn.classList.add("btn-success");
  } else {
    btn.textContent = "☀️ เปิดกันจอดับ";
    btn.classList.remove("btn-success");
    btn.classList.add("btn-outline");
  }
}

async function acquireRefWakeLock(silent = false) {
  if (!("wakeLock" in navigator) || !navigator.wakeLock?.request) {
    if (!silent) showToast("อุปกรณ์หรือเบราว์เซอร์นี้ไม่รองรับโหมดกันจอดับอัตโนมัติ", "info");
    refWakeLockDesired = false;
    updateRefWakeLockBtnUI();
    return;
  }
  try {
    refWakeLockSentinel = await navigator.wakeLock.request("screen");
    refWakeLockSentinel.addEventListener("release", () => {
      refWakeLockSentinel = null;
      updateRefWakeLockBtnUI();
    });
    updateRefWakeLockBtnUI();
    if (!silent) showToast("🔆 เปิดโหมดกันหน้าจอดับแล้ว (จอจะไม่ดับระหว่างตัดสิน)", "success");
  } catch (err) {
    if (!silent) showToast("ไม่สามารถเปิดโหมดกันจอดับได้: " + err.message, "error");
    refWakeLockDesired = false;
    updateRefWakeLockBtnUI();
  }
}

async function releaseRefWakeLock(silent = false) {
  refWakeLockDesired = false;
  if (refWakeLockSentinel) {
    try {
      await refWakeLockSentinel.release();
    } catch (_) {}
    refWakeLockSentinel = null;
  }
  updateRefWakeLockBtnUI();
  if (!silent) showToast("ปิดโหมดกันหน้าจอดับแล้ว", "info");
}

document.getElementById("refWakeLockBtn")?.addEventListener("click", async () => {
  if (refWakeLockDesired) {
    await releaseRefWakeLock(false);
  } else {
    refWakeLockDesired = true;
    await acquireRefWakeLock(false);
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && refWakeLockDesired && !refWakeLockSentinel) {
    acquireRefWakeLock(true);
  }
});

// ==================== BULK SCHEDULE IMPORTER (HANDBOOK 2569 / EXCEL / CSV / JSON) ====================
let bulkSchedRawRows = [];

function normalizeSchoolKeyForMatch(raw) {
  return String(raw || "")
    .replace(/โรงเรียน|ร\.ร\.|บ้าน|ฯ/g, "")
    .replace(/\s+/g, "")
    .trim()
    .toLowerCase();
}

const SCHOOL_NAME_ALIASES = {
  หินเหิบซับภูทอง: "หินเทิบซับภูทอง",
  สามแยกดงสวรรค์: "สามแยกดงสรรค์",
};

function levenshteinDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = i - 1;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[b.length];
}

function isKnockoutPlaceholderText(txt) {
  const s = String(txt || "").trim();
  if (!s) return true;
  return /^(ที่\s*\d|อันดับ\s*\d|ผู้ชนะ|ชนะ|ผู้แพ้|แพ้|รอผลสาย|tbd|bye)/i.test(s);
}

function findSchoolByFuzzyName(rawName) {
  const norm = (v) => {
    let k = normalizeSchoolKeyForMatch(v).replace(/[-–—_\s()]/g, "");
    if (SCHOOL_NAME_ALIASES[k]) k = SCHOOL_NAME_ALIASES[k];
    return k;
  };
  const clean = norm(rawName);
  if (!clean) return null;
  const schools = state.schools || [];
  let hit = schools.find((s) => norm(s.shortName) === clean || norm(s.name) === clean);
  if (hit) return hit;
  hit = schools.find((s) => {
    const sn = norm(s.shortName);
    const fn = norm(s.name);
    return (sn && (sn.includes(clean) || clean.includes(sn))) || (fn && (fn.includes(clean) || clean.includes(fn)));
  });
  if (hit) return hit;
  if (clean.length >= 6) {
    let best = null;
    let bestDist = 3; // allow up to 2-char Thai typo (e.g. หินเหิบ vs หินเทิบ, ดงสวรรค์ vs ดงสรรค์)
    for (const s of schools) {
      const sn = norm(s.shortName);
      const fn = norm(s.name);
      const d1 = sn ? levenshteinDistance(clean, sn) : 99;
      const d2 = fn ? levenshteinDistance(clean, fn) : 99;
      const d = Math.min(d1, d2);
      if (d < bestDist) {
        bestDist = d;
        best = s;
      }
    }
    if (best) return best;
  }
  if (clean.length >= 5) {
    const prefix = clean.slice(0, 5);
    hit = schools.find((s) => norm(s.shortName).includes(prefix) || norm(s.name).includes(prefix));
  }
  return hit || null;
}

function findSportByNameAndCat(sportName, sportCat, matchType) {
  const targetName = String(sportName || "").trim().toLowerCase();
  const targetLevel = extractSportLevel(sportCat);
  const targetGender = sportCat.includes("ผสม")
    ? "ผสม"
    : sportCat.includes("หญิง")
    ? "หญิง"
    : sportCat.includes("ชาย")
    ? "ชาย"
    : "ALL";
  return (state.sports || []).find((s) => {
    const sType = s.sportType || "TEAM";
    if (matchType && sType !== matchType) return false;
    const sName = String(s.name || "").trim().toLowerCase();
    const nameMatch = sName === targetName || sName.includes(targetName) || targetName.includes(sName);
    if (!nameMatch) return false;
    const sLevel = extractSportLevel(s.category);
    if (targetLevel && sLevel !== targetLevel) return false;
    if (targetGender !== "ALL" && !matchesSportGender(s, targetGender)) return false;
    return true;
  });
}

function parseBulkScheduleCsvText(rawText) {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const out = [];
  for (const line of lines) {
    const cols = (line.includes("\t") ? line.split("\t") : line.split(",")).map((c) => c.trim().replace(/^"|"$/g, ""));
    if (!cols[0] || cols[0].startsWith("ประเภท") || cols[0].startsWith("\uFEFFประเภท")) continue;
    const matchType = cols[0].toUpperCase() === "TRACK" ? "TRACK" : "TEAM";
    const sportName = cols[1] || "";
    const sportCategory = cols[2] || "";
    const date = cols[3] || "";
    const time = cols[4] || "";
    const approxTime = cols[5] || "";
    const venue = cols[6] || "";
    const stage = cols[7] || "";
    const colA = cols[8] || "";
    const colB = cols[9] || "";
    const lanesRaw = cols[10] || "";
    if (!sportName || !date) continue;
    if (matchType === "TRACK") {
      const lanes = lanesRaw
        ? lanesRaw
            .split("|")
            .map((x) => x.trim())
            .filter(Boolean)
        : [];
      out.push({
        matchType: "TRACK",
        sportName,
        sportCategory,
        sportIcon: "🏃",
        date,
        time,
        approxTime,
        venue,
        stage,
        qualifyTopN: stage.includes("ชิงชนะเลิศ") ? 3 : 5,
        lanes,
      });
    } else {
      const isPh = colA.startsWith("ที่ ") || colA.startsWith("ผู้ชนะ") || colA.startsWith("ชนะคู่");
      out.push({
        matchType: "TEAM",
        sportName,
        sportCategory,
        sportIcon: sportName.includes("ฟุตบอล")
          ? "⚽"
          : sportName.includes("วอลเลย์")
          ? "🏐"
          : sportName.includes("ตะกร้อ")
          ? "🟢"
          : sportName.includes("เปตอง")
          ? "🟡"
          : sportName.includes("เทเบิล")
          ? "🏓"
          : "🏅",
        date,
        time,
        approxTime,
        venue,
        stage,
        teamA: isPh ? "" : colA,
        teamB: isPh ? "" : colB,
        placeholderA: isPh ? colA : "",
        placeholderB: isPh ? colB : "",
      });
    }
  }
  return out;
}

function getFilteredBulkSchedRows() {
  const spFilter = document.getElementById("admBulkSchedSportFilter")?.value || "ALL";
  if (spFilter === "ALL") return bulkSchedRawRows;
  return bulkSchedRawRows.filter((r) => `${r.sportName} (${r.sportCategory})` === spFilter);
}

function isBulkMatchDuplicate(row, sportId) {
  if (!sportId) return false;
  return (state.matches || []).some(
    (m) =>
      m.sportId === sportId &&
      m.matchDate === row.date &&
      String(m.matchTime || "").trim() === String(row.time || "").trim() &&
      String(m.stage || "").trim() === String(row.stage || "").trim()
  );
}

function populateBulkSchedSportFilterOptions() {
  const sel = document.getElementById("admBulkSchedSportFilter");
  if (!sel) return;
  const counts = {};
  bulkSchedRawRows.forEach((r) => {
    const key = `${r.sportName} (${r.sportCategory})`;
    counts[key] = (counts[key] || 0) + 1;
  });
  const keys = Object.keys(counts).sort((a, b) => a.localeCompare(b, "th", { numeric: true }));
  sel.innerHTML =
    `<option value="ALL">🏅 นำเข้าทุกชนิดกีฬา (${bulkSchedRawRows.length} คู่)</option>` +
    keys.map((k) => `<option value="${esc(k)}">${esc(k)} (${counts[k]} คู่)</option>`).join("");
}

function renderBulkSchedPreview() {
  const tbody = document.getElementById("admBulkSchedPreviewBody");
  const summaryEl = document.getElementById("admBulkSchedSummary");
  const confirmBtn = document.getElementById("admBulkSchedConfirmBtn");
  if (!tbody || !summaryEl || !confirmBtn) return;

  const rows = getFilteredBulkSchedRows();
  const autoCreate = document.getElementById("admBulkSchedAutoCreateSports")?.checked !== false;
  const skipDup = document.getElementById("admBulkSchedSkipDup")?.checked !== false;

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-state">ยังไม่ได้โหลดข้อมูลตารางแข่ง</td></tr>`;
    summaryEl.innerHTML = `กดปุ่ม <strong>"📋 โหลดตารางแข่งสูจิบัตร 2569 ทั้งหมด"</strong> เพื่อดูตัวอย่างก่อนนำเข้า หรือเลือกไฟล์ Excel/CSV`;
    confirmBtn.disabled = true;
    return;
  }

  const missingSports = new Set();
  const missingSchools = new Set();
  let dupCount = 0;
  let readyCount = 0;

  const previewHtml = rows.slice(0, 120).map((r) => {
    const sp = findSportByNameAndCat(r.sportName, r.sportCategory, r.matchType);
    const spKey = `${r.sportName} (${r.sportCategory})`;
    if (!sp) missingSports.add(spKey);
    const isDup = skipDup && sp && isBulkMatchDuplicate(r, sp.id);
    if (isDup) dupCount++;

    let pairHtml = "";
    let rowIssues = [];
    if (r.matchType === "TRACK") {
      const lanes = r.lanes || [];
      lanes.forEach((scName) => {
        if (!findSchoolByFuzzyName(scName)) missingSchools.add(scName);
      });
      pairHtml = lanes.length ? `🏃 ${lanes.length} ลู่วิ่ง (${esc(lanes.slice(0, 3).join(", "))}...)` : "🏆 รอบชิงชนะเลิศ (รอดึงผู้เข้ารอบ)";
    } else if (r.placeholderA || r.placeholderB) {
      pairHtml = `<span class="muted">${esc(r.placeholderA)} <strong>vs</strong> ${esc(r.placeholderB)}</span>`;
    } else {
      const scA = findSchoolByFuzzyName(r.teamA);
      const scB = findSchoolByFuzzyName(r.teamB);
      if (r.teamA && !scA) {
        missingSchools.add(r.teamA);
        rowIssues.push(`ไม่พบ ร.ร. "${r.teamA}"`);
      }
      if (r.teamB && !scB) {
        missingSchools.add(r.teamB);
        rowIssues.push(`ไม่พบ ร.ร. "${r.teamB}"`);
      }
      pairHtml = `<strong>${esc(scA ? scA.shortName : r.teamA)}</strong> vs <strong>${esc(scB ? scB.shortName : r.teamB)}</strong>`;
    }

    if (!isDup && (sp || autoCreate)) readyCount++;
    const statusBadge = isDup
      ? `<span class="badge" style="background:#e2e8f0;color:#475569;">⏭️ ซ้ำ (ข้าม)</span>`
      : rowIssues.length
      ? `<span class="badge badge-warning">⚠️ ${esc(rowIssues[0])}</span>`
      : !sp && !autoCreate
      ? `<span class="badge badge-danger">❌ ยังไม่มีกีฬานี้</span>`
      : !sp
      ? `<span class="badge badge-info">✨ สร้างกีฬา+นำเข้า</span>`
      : `<span class="badge badge-finished">✅ พร้อมนำเข้า</span>`;

    return `
      <tr>
        <td style="white-space:nowrap;">${esc(r.date)}<br><span class="muted" style="font-size:0.75rem;">${esc(r.approxTime || "")}</span></td>
        <td>${esc(r.sportIcon || "🏅")} ${esc(r.sportName)}<br><span class="muted" style="font-size:0.75rem;">${esc(r.sportCategory)}</span></td>
        <td>${esc(r.time)}<br><span class="muted" style="font-size:0.75rem;">${esc(r.stage)}</span></td>
        <td>${pairHtml}</td>
        <td>${statusBadge}</td>
      </tr>`;
  });

  // Count remaining rows beyond 120 for accurate summary
  for (let i = 120; i < rows.length; i++) {
    const r = rows[i];
    const sp = findSportByNameAndCat(r.sportName, r.sportCategory, r.matchType);
    if (!sp) missingSports.add(`${r.sportName} (${r.sportCategory})`);
    const isDup = skipDup && sp && isBulkMatchDuplicate(r, sp.id);
    if (isDup) dupCount++;
    else if (sp || autoCreate) readyCount++;
    if (r.matchType === "TRACK") {
      (r.lanes || []).forEach((scName) => {
        if (!findSchoolByFuzzyName(scName)) missingSchools.add(scName);
      });
    } else if (!r.placeholderA && !r.placeholderB) {
      if (r.teamA && !findSchoolByFuzzyName(r.teamA)) missingSchools.add(r.teamA);
      if (r.teamB && !findSchoolByFuzzyName(r.teamB)) missingSchools.add(r.teamB);
    }
  }

  tbody.innerHTML =
    previewHtml.join("") +
    (rows.length > 120 ? `<tr><td colspan="5" class="muted" style="text-align:center;">... แสดงตัวอย่าง 120 คู่แรก จากทั้งหมด ${rows.length} คู่ ...</td></tr>` : "");

  const parts = [
    `📊 ทั้งหมด <strong>${rows.length} คู่</strong> • พร้อมนำเข้า <strong>${readyCount} คู่</strong>` +
      (dupCount ? ` • ข้ามคู่ซ้ำ ${dupCount} คู่` : ""),
  ];
  if (missingSports.size) {
    parts.push(
      autoCreate
        ? `✨ จะสร้างชนิดกีฬาใหม่ให้อัตโนมัติ <strong>${missingSports.size} รุ่น</strong>`
        : `⚠️ ยังไม่มีชนิดกีฬาในระบบ ${missingSports.size} รุ่น (แนะนำให้ติ๊ก "สร้างชนิดกีฬาที่ยังไม่มีให้อัตโนมัติ")`
    );
  }
  if (missingSchools.size) {
    parts.push(
      `⚠️ ชื่อโรงเรียนที่ยังไม่พบในระบบ (${missingSchools.size} แห่ง): <strong>${esc([...missingSchools].slice(0, 6).join(", "))}${missingSchools.size > 6 ? "..." : ""}</strong> (คู่ที่หาไม่เจอจะใส่เป็นชื่อแทนให้แก้ไขต่อได้)`
    );
  }
  summaryEl.innerHTML = parts.join("<br>");
  confirmBtn.disabled = readyCount === 0;
  confirmBtn.textContent = `🚀 ยืนยันนำเข้า ${readyCount} คู่ลงระบบ`;
}

["admBulkImportScheduleBtn", "admBulkImportScheduleTopBtn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    if (state.userProfile?.role !== "admin") return;
    document.getElementById("admBulkSchedProgress").textContent = "";
    document.getElementById("admBulkScheduleModal")?.classList.remove("hidden");
    renderBulkSchedPreview();
  });
});

["admBulkSchedCloseBtn", "admBulkSchedCancelBtn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    document.getElementById("admBulkScheduleModal")?.classList.add("hidden");
  });
});

document.getElementById("admBulkScheduleModal")?.addEventListener("click", (e) => {
  if (e.target.id === "admBulkScheduleModal") e.target.classList.add("hidden");
});

["admBulkSchedSportFilter", "admBulkSchedAutoCreateSports", "admBulkSchedSkipDup"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", renderBulkSchedPreview);
});

document.getElementById("admFixHandbook21Btn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") {
    return showToast("เฉพาะแอดมินเท่านั้นที่ซิงค์แก้ไขตารางแข่งได้", "error");
  }
  if (state.simMode) {
    return showToast("กรุณาออกจากโหมดจำลองก่อนซิงค์เข้าฐานข้อมูลจริง", "error");
  }
  const btn = document.getElementById("admFixHandbook21Btn");
  const summaryEl = document.getElementById("admBulkSchedSummary");
  if (btn) btn.disabled = true;
  try {
    const scLatSai = findSchoolByFuzzyName("ลาดไทรงาม");
    const scPrang = findSchoolByFuzzyName("ปรางค์มะค่า");
    const scJaeng = findSchoolByFuzzyName("แจ้งตราดคลองไทร");
    const ttL2TimeMap = {
      "คู่ที่ 3": "10.30 น.",
      "คู่ที่ 8": "10.30 น.",
      "คู่ที่ 13": "10.30 น.",
      "คู่ที่ 18": "10.30 น.",
      "คู่ที่ 20": "13.30 น.",
      "คู่ที่ 21": "14.00 น.",
      "คู่ที่ 22": "15.00 น.",
    };
    const ttL3TimeMap = {
      "คู่ที่ 1": "09.30 น.",
      "คู่ที่ 3": "14.00 น.",
      "คู่ที่ 4": "09.30 น.",
      "คู่ที่ 6": "14.00 น.",
      "คู่ที่ 7": "09.30 น.",
      "คู่ที่ 9": "14.00 น.",
      "คู่ที่ 12": "14.30 น.",
    };
    const updates = [];

    for (const m of state.matches || []) {
      const sp = getSport(m.sportId);
      const sn = (sp?.name || "").trim();
      const cat = (sp?.category || "").trim();
      const d = (m.matchDate || "").trim();
      const t = (m.matchTime || "").trim();
      const at = (m.approxTime || "").trim();
      const st = (m.stage || "").trim();
      const patch = {};
      const descs = [];

      // 1. ฟุตบอล 7 คน ช.2 หญิง สาย D คู่ที่ 14: ลาดชุมพล -> ลาดไทรงาม
      if (sn === "ฟุตบอล 7 คน" && cat.includes("ช่วงชั้นที่ 2") && cat.includes("หญิง") && d === "2026-12-22" && t === "คู่ที่ 14" && st === "สาย D") {
        const scA = m.schoolAId ? getSchool(m.schoolAId) : null;
        if (scLatSai && scA && (scA.name || "").includes("ลาดชุมพล")) {
          patch.schoolAId = scLatSai.id;
          descs.push("ฟุตบอล ช.2 หญิง สาย D คู่ที่ 14: ลาดชุมพล → ลาดไทรงาม");
        }
      }

      // 2. ฟุตบอล 7 คน ช.3 ชาย 22 ธ.ค. 12.00 น. คู่ที่ 15 สาย B -> คู่ที่ 14 สาย A (ปรางค์มะค่า vs แจ้งตราดคลองไทร)
      if (sn === "ฟุตบอล 7 คน" && cat.includes("ช่วงชั้นที่ 3") && cat.includes("ชาย") && d === "2026-12-22" && at === "12.00 น." && t === "คู่ที่ 15" && st === "สาย B") {
        if (scPrang && scJaeng) {
          Object.assign(patch, { matchTime: "คู่ที่ 14", stage: "สาย A", schoolAId: scPrang.id, schoolBId: scJaeng.id });
          descs.push("ฟุตบอล ช.3 ชาย 22 ธ.ค. 12.00 น.: คู่ที่ 15 สาย B ซ้ำ → คู่ที่ 14 สาย A (ปรางค์มะค่า vs แจ้งตราดคลองไทร)");
        }
      }

      // 3. ฟุตบอล 7 คน ช.3 รอบรองฯ/ชิงฯ (24-25 ธ.ค.): รันเลขคู่ 19-24
      if (sn === "ฟุตบอล 7 คน" && cat.includes("ช่วงชั้นที่ 3") && (d === "2026-12-24" || d === "2026-12-25")) {
        const isBoy = cat.includes("ชาย");
        const isGirl = cat.includes("หญิง");
        if (isGirl && d === "2026-12-24" && at === "13.30 น." && t === "คู่ที่ 16") {
          patch.matchTime = "คู่ที่ 19";
          descs.push("ฟุตบอล ช.3 หญิง รอบรองฯ: คู่ที่ 16 → คู่ที่ 19");
        } else if (isGirl && d === "2026-12-24" && at === "14.00 น." && t === "คู่ที่ 17") {
          patch.matchTime = "คู่ที่ 20";
          descs.push("ฟุตบอล ช.3 หญิง รอบรองฯ: คู่ที่ 17 → คู่ที่ 20");
        } else if (isBoy && d === "2026-12-24" && at === "14.30 น." && t === "คู่ที่ 18") {
          patch.matchTime = "คู่ที่ 21";
          descs.push("ฟุตบอล ช.3 ชาย รอบรองฯ: คู่ที่ 18 → คู่ที่ 21");
        } else if (isBoy && d === "2026-12-24" && at === "15.00 น." && t === "คู่ที่ 19") {
          patch.matchTime = "คู่ที่ 22";
          descs.push("ฟุตบอล ช.3 ชาย รอบรองฯ: คู่ที่ 19 → คู่ที่ 22");
        } else if (isGirl && d === "2026-12-25" && at === "09.00 น." && t === "คู่ที่ 20") {
          Object.assign(patch, { matchTime: "คู่ที่ 23", placeholderA: "ผู้ชนะคู่ที่ 19", placeholderB: "ผู้ชนะคู่ที่ 20" });
          descs.push("ฟุตบอล ช.3 หญิง รอบชิงฯ: คู่ที่ 20 → คู่ที่ 23");
        } else if (isBoy && d === "2026-12-25" && at === "09.30 น." && t === "คู่ที่ 21") {
          Object.assign(patch, { matchTime: "คู่ที่ 24", placeholderA: "ผู้ชนะคู่ที่ 21", placeholderB: "ผู้ชนะคู่ที่ 22" });
          descs.push("ฟุตบอล ช.3 ชาย รอบชิงฯ: คู่ที่ 21 → คู่ที่ 24");
        }
      }

      // 4. วอลเลย์บอล ช.2 ชาย/หญิง 24 ธ.ค. คู่ที่ 28: 10.20 น. -> 09.40 น.
      if (sn === "วอลเลย์บอล" && cat.includes("ช่วงชั้นที่ 2") && d === "2026-12-24" && t === "คู่ที่ 28" && at === "10.20 น.") {
        patch.approxTime = "09.40 น.";
        descs.push(`วอลเลย์บอล ${cat} คู่ที่ 28: 10.20 น. → 09.40 น.`);
      }

      // 5. วอลเลย์บอล ช.3 (22 และ 23 ธ.ค.): ย้ายคู่ หนองหญ้าปล้องฯ vs ปรางค์มะค่า (หญิง B) เป็นคู่แรก 22 ธ.ค. (09.00 น. คู่ที่ 8), เรียงคู่ 8–13 และขยับคู่ที่ 15 วันที่ 23 ธ.ค. 10.20 น. -> 09.50 น.
      if (sn === "วอลเลย์บอล" && cat.includes("ช่วงชั้นที่ 3") && d === "2026-12-22") {
        const nameA = (m.schoolAId ? getSchool(m.schoolAId)?.name : m.placeholderA) || "";
        const nameB = (m.schoolBId ? getSchool(m.schoolBId)?.name : m.placeholderB) || "";
        const isPrangNypGirl =
          cat.includes("หญิง") &&
          ((nameA.includes("หนองหญ้าปล้อง") && nameB.includes("ปรางค์มะค่า")) ||
            (nameB.includes("หนองหญ้าปล้อง") && nameA.includes("ปรางค์มะค่า")));
        if (isPrangNypGirl) {
          if (at !== "09.00 น.") {
            patch.approxTime = "09.00 น.";
            descs.push(`วอลเลย์บอล ช.3 หญิง (22 ธ.ค.): เวลา ${at} → 09.00 น.`);
          }
          if (t !== "คู่ที่ 8") {
            patch.matchTime = "คู่ที่ 8";
            descs.push(`วอลเลย์บอล ช.3 หญิง (22 ธ.ค.): ${t} → คู่ที่ 8`);
          }
        } else {
          const map22 = { "10.20 น.": "คู่ที่ 9", "11.00 น.": "คู่ที่ 10", "11.40 น.": "คู่ที่ 11", "12.20 น.": "คู่ที่ 12", "13.00 น.": "คู่ที่ 13" };
          if (map22[at] && t !== map22[at]) {
            patch.matchTime = map22[at];
            descs.push(`วอลเลย์บอล ช.3 (22 ธ.ค. ${at}): ${t} → ${map22[at]}`);
          }
        }
      }
      if (sn === "วอลเลย์บอล" && cat.includes("ช่วงชั้นที่ 3") && d === "2026-12-23") {
        const nameA = (m.schoolAId ? getSchool(m.schoolAId)?.name : m.placeholderA) || "";
        const nameB = (m.schoolBId ? getSchool(m.schoolBId)?.name : m.placeholderB) || "";
        const isPrangJaengBoy =
          cat.includes("ชาย") &&
          ((nameA.includes("ปรางค์มะค่า") && nameB.includes("แจ้งตราด")) ||
            (nameB.includes("ปรางค์มะค่า") && nameA.includes("แจ้งตราด")));
        if (isPrangJaengBoy) {
          if (at !== "09.50 น.") {
            patch.approxTime = "09.50 น.";
            descs.push(`วอลเลย์บอล ช.3 ชาย (23 ธ.ค.): เวลา ${at} → 09.50 น.`);
          }
          if (t !== "คู่ที่ 15") {
            patch.matchTime = "คู่ที่ 15";
            descs.push(`วอลเลย์บอล ช.3 ชาย (23 ธ.ค.): ${t} → คู่ที่ 15`);
          }
        } else {
          const map23 = { "09.00 น.": "คู่ที่ 14", "10.40 น.": "คู่ที่ 16", "13.00 น.": "คู่ที่ 17", "13.40 น.": "คู่ที่ 18" };
          if (map23[at] && t !== map23[at]) {
            patch.matchTime = map23[at];
            descs.push(`วอลเลย์บอล ช.3 (23 ธ.ค. ${at}): ${t} → ${map23[at]}`);
          }
        }
      }

      // 6. เทเบิลเทนนิส 2 โต๊ะ (ชาย/หญิง): แยกเวลา ช.2 และ ช.3 คู่ละ 30 นาที ไม่ให้ชนกัน (28 คู่)
      if (sn.includes("เทเบิล") || sn.includes("ปิงปอง")) {
        const targetTt = cat.includes("ช่วงชั้นที่ 2")
          ? ttL2TimeMap[t]
          : cat.includes("ช่วงชั้นที่ 3")
            ? ttL3TimeMap[t]
            : null;
        if (targetTt && at !== targetTt) {
          patch.approxTime = targetTt;
          descs.push(`เทเบิลเทนนิส ${cat} ${t}: ${at || "-"} → ${targetTt}`);
        }
      }

      // 7. ปรับรูปแบบชื่อสนาม (วงเล็บ -> สนามที่ X ...) และรูปแบบเวลา (: -> .) ให้เป็นมาตรฐานเดียวกันทั้งระบบ
      const rawVenue = (m.venue || "").trim();
      const normVenue = normalizeHandbookVenueName(rawVenue);
      if (rawVenue && normVenue !== rawVenue) {
        patch.venue = normVenue;
        descs.push(`สนาม "${rawVenue}" → "${normVenue}"`);
      }
      const effTime = patch.approxTime || at;
      const normTime = normalizeThaiTimeFormat(effTime);
      if (effTime && normTime !== effTime) {
        patch.approxTime = normTime;
        descs.push(`เวลา "${effTime}" → "${normTime}"`);
      }

      if (Object.keys(patch).length) {
        updates.push({ id: m.id, patch, desc: `${sn} ${cat} ${t}: ${descs.join(", ")}` });
      }
    }

    if (!updates.length) {
      if (summaryEl) summaryEl.innerHTML = `✅ <strong>ตรวจสอบแล้ว:</strong> ตารางแข่งฟุตบอล วอลเลย์บอล และเทเบิลเทนนิส (2 โต๊ะ) ในระบบออนไลน์ถูกต้องครบถ้วนแล้ว`;
      showToast("✅ ข้อมูลตารางแข่งและเวลาเทเบิลเทนนิสในระบบถูกต้องเรียบร้อยแล้ว", "success");
      return;
    }

    for (let i = 0; i < updates.length; i += 400) {
      const batch = writeBatch(db);
      updates.slice(i, i + 400).forEach((u) => batch.update(doc(db, "matches", u.id), u.patch));
      await batch.commit();
    }
    logAuditEvent("FIX_HANDBOOK_21", "matches", "batch", `ซิงค์แก้ไขตารางฟุตบอล/วอลเลย์บอล/เทเบิลเทนนิส ${updates.length} คู่ในระบบ`);
    if (summaryEl) {
      summaryEl.innerHTML = `✅ <strong>ซิงค์แก้ไขเข้าฐานข้อมูลเรียบร้อย ${updates.length} คู่!</strong> (ครอบคลุมฟุตบอล วอลเลย์บอล รูปแบบสนาม/เวลา และเวลาเทเบิลเทนนิส 2 โต๊ะ)`;
    }
    showToast(`✅ ซิงค์แก้ไขในระบบแล้ว ${updates.length} คู่!`, "success");
  } catch (err) {
    showToast("ซิงค์แก้ไขไม่สำเร็จ: " + err.message, "error");
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById("admLinkSchoolIdsBtn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") {
    return showToast("เฉพาะแอดมินเท่านั้นที่ผูก schoolId ได้", "error");
  }
  if (state.simMode) {
    return showToast("กรุณาออกจากโหมดจำลองก่อนซิงค์เข้าฐานข้อมูลจริง", "error");
  }
  const btn = document.getElementById("admLinkSchoolIdsBtn");
  const summaryEl = document.getElementById("admBulkSchedSummary");
  if (btn) btn.disabled = true;
  try {
    const updates = [];
    const unresolved = [];
    for (const m of state.matches || []) {
      if (m.matchType === "TRACK") continue;
      const patch = {};
      if (!m.schoolAId && m.placeholderA && !isKnockoutPlaceholderText(m.placeholderA)) {
        const scA = findSchoolByFuzzyName(m.placeholderA);
        if (scA) {
          patch.schoolAId = scA.id;
          patch.placeholderA = "";
        } else {
          unresolved.push(m.placeholderA);
        }
      }
      if (!m.schoolBId && m.placeholderB && !isKnockoutPlaceholderText(m.placeholderB)) {
        const scB = findSchoolByFuzzyName(m.placeholderB);
        if (scB) {
          patch.schoolBId = scB.id;
          patch.placeholderB = "";
        } else {
          unresolved.push(m.placeholderB);
        }
      }
      if (Object.keys(patch).length > 0) {
        updates.push({ id: m.id, patch });
      }
    }

    if (!updates.length) {
      if (summaryEl) {
        summaryEl.innerHTML = `✅ <strong>ตรวจสอบแล้ว:</strong> ทุกคู่แข่งขันผูก <code>schoolId</code> เรียบร้อยแล้ว${unresolved.length ? ` (ไม่พบชื่อในระบบ: ${esc([...new Set(unresolved)].join(", "))})` : ""}`;
      }
      return showToast("✅ ทุกคู่ในระบบผูก schoolId ครบเรียบร้อยแล้ว", "success");
    }

    const ok = confirm(
      `🔗 พบคู่แข่งขันที่ยังไม่ได้ผูก schoolId จำนวน ${updates.length} คู่ (เช่น ชื่อโรงเรียนสะกดต่างกัน)\n\nยืนยันผูก schoolId เข้ากับฐานข้อมูลโรงเรียนหลักทันทีหรือไม่? (ไม่กระทบผลคะแนนเดิม)`
    );
    if (!ok) return;

    const batch = writeBatch(db);
    updates.forEach((u) => batch.update(doc(db, "matches", u.id), u.patch));
    await batch.commit();
    logAuditEvent("LINK_SCHOOL_IDS", "matches", "batch", `ผูก schoolId อัตโนมัติสำเร็จ ${updates.length} คู่`);
    if (summaryEl) {
      summaryEl.innerHTML = `✅ <strong>ผูก <code>schoolId</code> เข้าฐานข้อมูลสำเร็จ ${updates.length} คู่!</strong>`;
    }
    showToast(`🔗 ผูก schoolId สำเร็จ ${updates.length} คู่!`, "success");
  } catch (err) {
    showToast("ผูก schoolId ไม่สำเร็จ: " + err.message, "error");
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById("admReplacePetanqueL2Btn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") {
    return showToast("เฉพาะแอดมินเท่านั้นที่ล้างและแทนที่ตารางแข่งได้", "error");
  }
  if (state.simMode) {
    return showToast("กรุณาออกจากโหมดจำลองก่อนซิงค์เข้าฐานข้อมูลจริง", "error");
  }
  const btn = document.getElementById("admReplacePetanqueL2Btn");
  const summaryEl = document.getElementById("admBulkSchedSummary");
  if (btn) btn.disabled = true;
  try {
    const resp = await fetch("./schedule-2569.json?v=20261209g");
    if (!resp.ok) throw new Error("โหลดไฟล์ตารางสูจิบัตรไม่สำเร็จ");
    const allRows = await resp.json();
    const l2Rows = allRows.filter(
      (r) =>
        r.sportName === "เปตอง" &&
        (r.sportCategory === "ช่วงชั้นที่ 2 ชาย" || r.sportCategory === "ช่วงชั้นที่ 2 หญิง")
    );
    if (l2Rows.length !== 94) {
      throw new Error(`จำนวนคู่เปตอง ช.2 ในไฟล์ไม่ตรงที่คาด (${l2Rows.length} คู่)`);
    }

    const spBoy = findSportByNameAndCat("เปตอง", "ช่วงชั้นที่ 2 ชาย", "TEAM");
    const spGirl = findSportByNameAndCat("เปตอง", "ช่วงชั้นที่ 2 หญิง", "TEAM");
    if (!spBoy || !spGirl) {
      throw new Error("ไม่พบชนิดกีฬา เปตอง ช่วงชั้นที่ 2 (ชาย/หญิง) ในฐานข้อมูล");
    }

    const targetSportIds = new Set([spBoy.id, spGirl.id]);
    const oldMatches = (state.matches || []).filter((m) => targetSportIds.has(m.sportId));
    const startedCount = oldMatches.filter((m) => m.status && m.status !== "UPCOMING").length;
    const warnLine = startedCount > 0 ? `\n⚠️ มีคู่ที่เริ่มแข่ง/จบแล้ว ${startedCount} คู่ (จะถูกล้างด้วย)` : "";

    const ok = confirm(
      `🟡 ยืนยันล้างตาราง "เปตอง ช่วงชั้นที่ 2 (ชาย และ หญิง)" เดิมจำนวน ${oldMatches.length} คู่ แล้วแทนที่ด้วยชุดใหม่ทั้งหมด ${l2Rows.length} คู่ (ชาย 47 + หญิง 47) หรือไม่?${warnLine}\n\n(ไม่กระทบกีฬาอื่นและเปตองช่วงชั้นที่ 3)`
    );
    if (!ok) return;

    const toCreate = l2Rows.map((r) => {
      const sportId = r.sportCategory === "ช่วงชั้นที่ 2 ชาย" ? spBoy.id : spGirl.id;
      const scA = r.teamA ? findSchoolByFuzzyName(r.teamA) : null;
      const scB = r.teamB ? findSchoolByFuzzyName(r.teamB) : null;
      return {
        sportId,
        matchType: "TEAM",
        matchDate: r.date,
        matchTime: r.time,
        approxTime: r.approxTime || "",
        venue: r.venue || "",
        stage: r.stage || "",
        refereeId: null,
        scoreA: 0,
        scoreB: 0,
        periodInfo: "",
        notes: "",
        status: "UPCOMING",
        winnerSchoolId: null,
        schoolAId: scA ? scA.id : null,
        schoolBId: scB ? scB.id : null,
        placeholderA: r.placeholderA || (!scA && r.teamA ? r.teamA : ""),
        placeholderB: r.placeholderB || (!scB && r.teamB ? r.teamB : ""),
      };
    });

    const ops = [
      ...oldMatches.map((m) => ({ type: "delete", ref: doc(db, "matches", m.id) })),
      ...toCreate.map((payload) => ({ type: "set", ref: doc(collection(db, "matches")), payload })),
    ];
    const CHUNK = 350;
    for (let i = 0; i < ops.length; i += CHUNK) {
      const batch = writeBatch(db);
      ops.slice(i, i + CHUNK).forEach((op) => {
        if (op.type === "delete") batch.delete(op.ref);
        else batch.set(op.ref, op.payload);
      });
      await batch.commit();
    }

    logAuditEvent(
      "REPLACE_PETANQUE_L2",
      "matches",
      "batch",
      `ล้างเปตอง ช.2 เดิม ${oldMatches.length} คู่ และแทนที่ชุดใหม่ ${toCreate.length} คู่`
    );
    if (summaryEl) {
      summaryEl.innerHTML = `✅ <strong>ล้างเปตอง ช.2 เดิม (${oldMatches.length} คู่) และนำเข้าชุดใหม่สำเร็จ ${toCreate.length} คู่!</strong>`;
    }
    showToast(`✅ แทนที่ตารางเปตอง ช.2 สำเร็จ (${toCreate.length} คู่)!`, "success");
  } catch (err) {
    showToast("แทนที่ตารางเปตอง ช.2 ไม่สำเร็จ: " + err.message, "error");
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById("admFixAthleticsLanesBtn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") {
    return showToast("เฉพาะแอดมินเท่านั้นที่ซ่อมลู่วิ่งกรีฑาได้", "error");
  }
  if (state.simMode) {
    return showToast("กรุณาออกจากโหมดจำลองก่อนซิงค์เข้าฐานข้อมูลจริง", "error");
  }
  const btn = document.getElementById("admFixAthleticsLanesBtn");
  const summaryEl = document.getElementById("admBulkSchedSummary");
  if (btn) btn.disabled = true;
  try {
    const rawFixSet = state.rawTrackLaneFixIds || new Set();
    const updates = [];
    const unresolvedNames = [];

    const L3_100M_DEFAULT_LANES = [
      "หนองหญ้าปล้องโนนคูณวิทยา",
      "แจ้งตราดคลองไทร",
      "ลาดชุมพล",
      "แหลมทองผดุงวิทย์",
      "ซับชมภู",
      "นาระยะพัฒนา",
      "ปรางค์มะค่า",
    ];

    for (const m of state.matches || []) {
      if (m.matchType !== "TRACK") continue;
      const sp = getSport(m.sportId);
      const lanes = Array.isArray(m.lanes) ? m.lanes : [];
      const filledLanes = lanes.filter((l) => l && (l.schoolId || l.athleteName));

      // Auto-restore empty วิ่ง 100 เมตร ช่วงชั้นที่ 3 (รายการที่ 119 / 120) from official handbook lanes (7 lanes)
      const isL3_100m =
        (sp?.name || "").includes("100") ||
        (sp?.category || "").includes("ช่วงชั้นที่ 3") ||
        m.matchTime === "รายการที่ 119" ||
        m.matchTime === "รายการที่ 120";
      if (!filledLanes.length && isL3_100m) {
        let linkedInMatch = 0;
        const restoredLanes = L3_100M_DEFAULT_LANES.map((scName, idx) => {
          const sc = findSchoolByFuzzyName(scName);
          if (sc) linkedInMatch++;
          else unresolvedNames.push(scName);
          return {
            lane: idx + 1,
            schoolId: sc ? sc.id : "",
            athleteName: sc ? "" : scName,
            timeStr: "",
            timeMs: null,
            rank: null,
            dqStatus: "OK",
            dqNote: "",
            qualified: false,
          };
        });
        updates.push({
          id: m.id,
          label: `${m.matchTime || m.stage || m.id} (กู้คืน 7 ลู่ มัธยม 100 ม.)`,
          linkedInMatch,
          patch: { lanes: restoredLanes, laneCount: restoredLanes.length },
        });
        continue;
      }

      if (!lanes.length) continue;

      let changed = rawFixSet.has(m.id) || Number(m.laneCount) !== lanes.length;
      let linkedInMatch = 0;

      const fixedLanes = lanes.map((l, idx) => {
        const laneNum = Number(l?.lane ?? l?.laneNo ?? idx + 1);
        let schoolId = l?.schoolId || "";
        let athleteName = l?.athleteName || "";

        if ((!schoolId || !getSchool(schoolId)) && athleteName) {
          const sc = findSchoolByFuzzyName(athleteName);
          if (sc) {
            schoolId = sc.id;
            athleteName = "";
            changed = true;
            linkedInMatch++;
          } else {
            unresolvedNames.push(athleteName);
          }
        }

        return {
          lane: laneNum,
          schoolId,
          athleteName,
          timeStr: l?.timeStr || "",
          timeMs: l?.timeMs ?? null,
          rank: l?.rank ?? null,
          dqStatus: l?.dqStatus || "OK",
          dqNote: l?.dqNote || "",
          qualified: !!l?.qualified,
        };
      });

      if (changed) {
        updates.push({
          id: m.id,
          label: m.matchTime || m.stage || m.id,
          linkedInMatch,
          patch: { lanes: fixedLanes, laneCount: fixedLanes.length },
        });
      }
    }

    if (!updates.length) {
      if (summaryEl) {
        summaryEl.innerHTML = `✅ <strong>ตรวจสอบกรีฑาแล้ว:</strong> ทุกรายการวิ่งมีเลขลู่ 1–10 และผูกชื่อโรงเรียนครบสมบูรณ์แล้ว!`;
      }
      return showToast("✅ กรีฑาทุกรายการสมบูรณ์ครบถ้วนแล้ว", "success");
    }

    const totalLinked = updates.reduce((s, u) => s + u.linkedInMatch, 0);
    const labelPreview = updates.map((u) => u.label).join(", ");
    const ok = confirm(
      `🏃 พบรายการวิ่งกรีฑาที่ต้องซ่อมเลขลู่ (ลู่ 1–10) และ/หรือผูกชื่อโรงเรียน จำนวน ${updates.length} รายการ (ผูกโรงเรียนใหม่ ${totalLinked} ลู่):\n\n${labelPreview}\n\nยืนยันซ่อมเข้าฐานข้อมูลทันทีหรือไม่? (ไม่กระทบกีฬาอื่นและไม่ลบผลคะแนน)`
    );
    if (!ok) return;

    const batch = writeBatch(db);
    updates.forEach((u) => batch.update(doc(db, "matches", u.id), u.patch));
    await batch.commit();
    logAuditEvent(
      "FIX_ATHLETICS_LANES",
      "matches",
      "batch",
      `ซ่อมลู่วิ่งกรีฑา ${updates.length} รายการ (ผูกโรงเรียนใหม่ ${totalLinked} ลู่)`
    );
    if (summaryEl) {
      summaryEl.innerHTML = `✅ <strong>ซ่อมลู่วิ่งกรีฑาสำเร็จ ${updates.length} รายการ!</strong> (เลขลู่ 1–10 ถูกต้อง + ผูกโรงเรียนครบ ${totalLinked} ลู่)${unresolvedNames.length ? `<br><span style="color:#b45309;">⚠️ ชื่อที่ยังไม่พบในระบบ: ${esc([...new Set(unresolvedNames)].join(", "))}</span>` : ""}`;
    }
    showToast(`🏃 ซ่อมลู่วิ่งกรีฑาสำเร็จ ${updates.length} รายการ!`, "success");
  } catch (err) {
    showToast("ซ่อมลู่วิ่งกรีฑาไม่สำเร็จ: " + err.message, "error");
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById("admLoadHandbook2569Btn")?.addEventListener("click", async () => {
  const btn = document.getElementById("admLoadHandbook2569Btn");
  try {
    if (btn) btn.disabled = true;
    const resp = await fetch("./schedule-2569.json?v=20261209g");
    if (!resp.ok) throw new Error("โหลดไฟล์ตารางสูจิบัตรไม่สำเร็จ");
    bulkSchedRawRows = await resp.json();
    populateBulkSchedSportFilterOptions();
    renderBulkSchedPreview();
    showToast(`โหลดข้อมูลสูจิบัตร 2569 สำเร็จ (${bulkSchedRawRows.length} คู่) — ตรวจสอบและกดนำเข้าได้เลย`, "success");
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById("admBulkSchedFile")?.addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  if (/\.json$/i.test(file.name)) {
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        bulkSchedRawRows = JSON.parse(ev.target.result || "[]");
        populateBulkSchedSportFilterOptions();
        renderBulkSchedPreview();
        showToast(`โหลดไฟล์ JSON สำเร็จ (${bulkSchedRawRows.length} คู่)`, "success");
      } catch (err) {
        showToast("อ่านไฟล์ JSON ไม่สำเร็จ: " + err.message, "error");
      }
    };
    reader.readAsText(file, "UTF-8");
  } else {
    readSpreadsheetFileToText(file, (text) => {
      bulkSchedRawRows = parseBulkScheduleCsvText(text);
      populateBulkSchedSportFilterOptions();
      renderBulkSchedPreview();
      showToast(`โหลดไฟล์ตารางแข่งสำเร็จ (${bulkSchedRawRows.length} คู่)`, "success");
    });
  }
  e.target.value = "";
});

document.getElementById("admBulkSchedConfirmBtn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") return;
  const rows = getFilteredBulkSchedRows();
  if (!rows.length) return;
  const autoCreate = document.getElementById("admBulkSchedAutoCreateSports")?.checked !== false;
  const skipDup = document.getElementById("admBulkSchedSkipDup")?.checked !== false;
  const btn = document.getElementById("admBulkSchedConfirmBtn");
  const progEl = document.getElementById("admBulkSchedProgress");

  if (!confirm(`ยืนยันนำเข้าตารางแข่งขันลงระบบ?\n(ระบบจะข้ามคู่ที่ซ้ำ และสร้างชนิดกีฬาที่ยังไม่มีให้อัตโนมัติตามที่คุณเลือก)`)) {
    return;
  }

  try {
    btn.disabled = true;
    if (progEl) progEl.textContent = "⏳ กำลังตรวจสอบและสร้างชนิดกีฬา...";

    const sportIdCache = {};
    let createdSports = 0;

    for (const r of rows) {
      const key = `${r.matchType}|${r.sportName}|${r.sportCategory}`;
      if (sportIdCache[key]) continue;
      const existing = findSportByNameAndCat(r.sportName, r.sportCategory, r.matchType);
      if (existing) {
        sportIdCache[key] = existing.id;
      } else if (autoCreate) {
        const isTrack = r.matchType === "TRACK";
        const unit = isTrack
          ? "วินาที"
          : r.sportName.includes("ฟุตบอล")
          ? "ประตู"
          : r.sportName.includes("วอลเลย์") || r.sportName.includes("ตะกร้อ") || r.sportName.includes("เทเบิล")
          ? "เซ็ต"
          : "คะแนน";
        const spRef = await addDoc(collection(db, "sports"), {
          name: r.sportName,
          category: r.sportCategory,
          scoreUnit: unit,
          icon: r.sportIcon || (isTrack ? "🏃" : "🏅"),
          sportType: isTrack ? "TRACK" : "TEAM",
          groupCount: isTrack ? 0 : r.sportCategory.includes("ช่วงชั้นที่ 3") ? 2 : 4,
          defaultLaneCount: isTrack ? 10 : 6,
          qualifyTopN: isTrack ? 5 : 3,
          isRelay: false,
        });
        sportIdCache[key] = spRef.id;
        createdSports++;
      }
    }

    const toCreate = [];
    for (const r of rows) {
      const key = `${r.matchType}|${r.sportName}|${r.sportCategory}`;
      const sportId = sportIdCache[key];
      if (!sportId) continue;
      if (skipDup && isBulkMatchDuplicate(r, sportId)) continue;

      const common = {
        sportId,
        matchDate: r.date,
        matchTime: r.time,
        approxTime: r.approxTime || "",
        venue: r.venue || "",
        stage: r.stage || "",
        refereeId: null,
        scoreA: 0,
        scoreB: 0,
        periodInfo: "",
        notes: "",
        status: "UPCOMING",
        winnerSchoolId: null,
      };

      if (r.matchType === "TRACK") {
        const laneNames = r.lanes || [];
        const lanes = laneNames.map((scName, idx) => {
          const sc = findSchoolByFuzzyName(scName);
          return {
            lane: idx + 1,
            schoolId: sc ? sc.id : "",
            athleteName: sc ? "" : scName,
            timeStr: "",
            timeMs: null,
            rank: null,
            dqStatus: "OK",
            dqNote: "",
            qualified: false,
          };
        });
        toCreate.push({
          ...common,
          matchType: "TRACK",
          laneCount: lanes.length || 10,
          qualifyTopN: Number(r.qualifyTopN) || 5,
          lanes,
          schoolAId: null,
          schoolBId: null,
          placeholderA: "",
          placeholderB: "",
        });
      } else {
        const scA = r.teamA ? findSchoolByFuzzyName(r.teamA) : null;
        const scB = r.teamB ? findSchoolByFuzzyName(r.teamB) : null;
        toCreate.push({
          ...common,
          matchType: "TEAM",
          schoolAId: scA ? scA.id : null,
          schoolBId: scB ? scB.id : null,
          placeholderA: r.placeholderA || (!scA && r.teamA ? r.teamA : ""),
          placeholderB: r.placeholderB || (!scB && r.teamB ? r.teamB : ""),
        });
      }
    }

    const CHUNK = 350;
    for (let i = 0; i < toCreate.length; i += CHUNK) {
      if (progEl) {
        progEl.textContent = `⏳ กำลังบันทึกคู่แข่งขัน ${Math.min(i + CHUNK, toCreate.length)} / ${toCreate.length} คู่...`;
      }
      const batch = writeBatch(db);
      toCreate.slice(i, i + CHUNK).forEach((payload) => {
        batch.set(doc(collection(db, "matches")), payload);
      });
      await batch.commit();
    }

    logAuditEvent(
      "BULK_IMPORT_SCHEDULE",
      "matches",
      "bulk",
      `นำเข้าตารางแข่งแบบกลุ่ม ${toCreate.length} คู่ (สร้างกีฬาใหม่ ${createdSports} รุ่น)`
    );
    document.getElementById("admBulkScheduleModal")?.classList.add("hidden");
    showToast(`🎉 นำเข้าตารางแข่งสำเร็จ ${toCreate.length} คู่!${createdSports ? ` (สร้างกีฬาใหม่ ${createdSports} รุ่น)` : ""}`, "success");
  } catch (err) {
    showToast("นำเข้าตารางแข่งไม่สำเร็จ: " + err.message, "error");
  } finally {
    btn.disabled = false;
    if (progEl) progEl.textContent = "";
  }
});

// ==================== 3-MODE THEME ENGINE (LIGHT / DARK / OUTDOOR) ====================
const THEME_STORAGE_KEY = "sportscore_theme_v1";
const THEME_MODES = ["light", "dark", "outdoor"];
let _prevNonOutdoorTheme = "light";

function applyAppTheme(mode, announce = false) {
  const valid = THEME_MODES.includes(mode) ? mode : "light";
  if (valid !== "outdoor") _prevNonOutdoorTheme = valid;
  if (valid === "light") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", valid);
  }
  try {
    localStorage.setItem(THEME_STORAGE_KEY, valid);
  } catch (_) {}

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute("content", valid === "dark" ? "#090e1c" : valid === "outdoor" ? "#000000" : "#0f172a");
  }

  const toggleBtn = document.getElementById("themeToggleBtn");
  const iconEl = document.getElementById("themeToggleIcon");
  if (toggleBtn && iconEl) {
    toggleBtn.classList.toggle("is-outdoor-active", valid === "outdoor");
    if (valid === "dark") {
      iconEl.innerHTML = `<svg class="ui-icon" aria-hidden="true"><use href="#ic-moon"/></svg>`;
      toggleBtn.title = "โหมดมืด (แตะเพื่อสลับเป็นโหมดกลางแดดจัด)";
    } else if (valid === "outdoor") {
      iconEl.innerHTML = `<svg class="ui-icon" aria-hidden="true"><use href="#ic-sun"/></svg>`;
      toggleBtn.title = "โหมดกลางแดดจัด (แตะเพื่อกลับโหมดสว่าง)";
    } else {
      iconEl.innerHTML = `<svg class="ui-icon" aria-hidden="true"><use href="#ic-sun"/></svg>`;
      toggleBtn.title = "โหมดสว่าง (แตะเพื่อสลับเป็นโหมดมืด / กลางแดดจัด)";
    }
  }

  const refOutdoorBtn = document.getElementById("refOutdoorThemeBtn");
  if (refOutdoorBtn) {
    const isOut = valid === "outdoor";
    refOutdoorBtn.className = `btn btn-sm ${isOut ? "btn-warning" : "btn-outline"}`;
    refOutdoorBtn.textContent = isOut ? "☀️ กลางแดดจัด: เปิด" : "☀️ โหมดกลางแดด";
  }

  if (announce) {
    const labelMap = {
      light: "☀️ สลับเป็นโหมดสว่างแล้ว",
      dark: "🌙 สลับเป็นโหมดมืดแล้ว",
      outdoor: "😎 เปิดโหมดกลางแดดจัด (คมชัดพิเศษสำหรับกลางแจ้ง)",
    };
    showToast(labelMap[valid] || "", "info");
  }
}

(function initThemeAndMobileErgonomics() {
  let saved = "light";
  try {
    saved = localStorage.getItem(THEME_STORAGE_KEY) || "light";
  } catch (_) {}
  applyAppTheme(saved, false);

  document.getElementById("themeToggleBtn")?.addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") || "light";
    const next = THEME_MODES[(THEME_MODES.indexOf(cur) + 1) % THEME_MODES.length];
    applyAppTheme(next, true);
  });

  document.getElementById("refOutdoorThemeBtn")?.addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") || "light";
    applyAppTheme(cur === "outdoor" ? _prevNonOutdoorTheme : "outdoor", true);
  });

  document.getElementById("refFocusModeBtn")?.addEventListener("click", () => {
    const grid = document.getElementById("refWorkspaceGrid");
    const btn = document.getElementById("refFocusModeBtn");
    if (!grid || !btn) return;
    const isFocus = grid.classList.toggle("is-focus-mode");
    btn.className = `btn btn-sm ref-focus-btn ${isFocus ? "btn-primary" : "btn-outline"}`;
    btn.textContent = isFocus ? "⤡ แสดงรายการคู่" : "⛶ เต็มจอ";
  });

  document.querySelectorAll("[data-toggle-explorer]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.getAttribute("data-toggle-explorer");
      const target = targetId ? document.getElementById(targetId) : null;
      if (!target) return;
      const expanded = target.classList.toggle("is-expanded");
      btn.setAttribute("aria-expanded", String(expanded));
      btn.textContent = expanded ? "ซ่อนกีฬา ▴" : "เลือกกีฬา ▾";
    });
  });
})();

// ==================== IN-MEMORY TOURNAMENT DRY-RUN SIMULATOR (ZERO FIRESTORE WRITES) ====================
function simRandInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function simCloneMatches(list) {
  return (list || []).map((m) => ({
    ...m,
    sets: Array.isArray(m.sets) ? m.sets.map((s) => ({ ...s })) : [],
    lanes: Array.isArray(m.lanes) ? m.lanes.map((l) => ({ ...l })) : [],
  }));
}

function simulateSingleTeamMatch(m, sp, allowDraw, forceLive = false) {
  const sn = (sp?.name || "").toLowerCase();
  const isVolley = sn.includes("วอลเลย์");
  const isTakraw = sn.includes("ตะกร้อ");
  const isTT = sn.includes("เทเบิล") || sn.includes("ปิงปอง");
  const isPetanque = sn.includes("เปตอง");

  if (forceLive) {
    m.status = "LIVE";
    m.winnerSchoolId = null;
    m.lastUpdatedByName = "🧪 กรรมการจำลอง";
    if (isVolley || isTakraw || isTT) {
      const cap = isVolley ? 25 : isTakraw ? 21 : 11;
      m.useSetScoring = true;
      m.sets = [{ set: 1, ptsA: cap, ptsB: simRandInt(Math.max(4, cap - 9), cap - 2) }];
      m.scoreA = 1;
      m.scoreB = 0;
      m.curSetNum = 2;
      m.curSetPtsA = simRandInt(4, cap - 5);
      m.curSetPtsB = simRandInt(4, cap - 5);
      m.periodInfo = "เซ็ต 2";
    } else if (isPetanque) {
      m.scoreA = simRandInt(4, 11);
      m.scoreB = simRandInt(4, 11);
      m.periodInfo = "กำลังแข่ง";
    } else {
      m.scoreA = simRandInt(0, 3);
      m.scoreB = simRandInt(0, 3);
      m.periodInfo = `ครึ่งหลัง น.${simRandInt(12, 28)}`;
    }
    return;
  }

  m.status = "FINISHED";
  m.finishedAtMs = Date.now() - simRandInt(1000, 600000);
  m.lastUpdatedByName = "🧪 กรรมการจำลอง";

  if (isVolley || isTakraw || isTT) {
    const setsToWin = isTT ? 3 : 2;
    const cap = isVolley ? 25 : isTakraw ? 21 : 11;
    const deciderCap = isVolley || isTakraw ? 15 : 11;
    let setsA = 0;
    let setsB = 0;
    const sets = [];
    let setNo = 1;
    while (setsA < setsToWin && setsB < setsToWin) {
      const curCap = setNo === setsToWin * 2 - 1 ? deciderCap : cap;
      const aWinsSet = Math.random() < 0.52;
      const loserPts = simRandInt(Math.max(3, curCap - 10), curCap - 2);
      if (aWinsSet) {
        setsA++;
        sets.push({ set: setNo, ptsA: curCap, ptsB: loserPts });
      } else {
        setsB++;
        sets.push({ set: setNo, ptsA: loserPts, ptsB: curCap });
      }
      setNo++;
    }
    m.useSetScoring = true;
    m.sets = sets;
    m.scoreA = setsA;
    m.scoreB = setsB;
    m.curSetNum = sets.length;
    m.curSetPtsA = 0;
    m.curSetPtsB = 0;
    m.winnerSchoolId = setsA > setsB ? m.schoolAId : m.schoolBId;
    m.periodInfo = `จบ ${sets.length} เซ็ต`;
  } else if (isPetanque) {
    const aWins = Math.random() < 0.5;
    const loser = simRandInt(3, 11);
    m.scoreA = aWins ? 13 : loser;
    m.scoreB = aWins ? loser : 13;
    m.winnerSchoolId = aWins ? m.schoolAId : m.schoolBId;
    m.periodInfo = "จบเกม";
  } else {
    // Football / general
    let sA = simRandInt(0, 4);
    let sB = simRandInt(0, 4);
    if (!allowDraw && sA === sB) {
      if (Math.random() < 0.5) sA++;
      else sB++;
    }
    m.scoreA = sA;
    m.scoreB = sB;
    m.winnerSchoolId = sA > sB ? m.schoolAId : sB > sA ? m.schoolBId : null;
    m.periodInfo = sA === sB ? "จบการแข่งขัน (เสมอ)" : "จบการแข่งขัน";
  }
}

function simulateTrackMatch(m, sp, forceLive = false) {
  const sn = sp?.name || "";
  const baseSec = sn.includes("50") ? 8.2 : sn.includes("60") ? 9.1 : sn.includes("80") ? 11.4 : 13.5;
  let lanes = Array.isArray(m.lanes) ? m.lanes.map((l) => ({ ...l })) : [];
  // If empty lanes on a track match in dry-run, seed with sample schools so medal tally & track UI can be verified
  const filledCount = lanes.filter((l) => l.schoolId).length;
  if (filledCount < 3 && (state.schools || []).length >= 3) {
    const sampleSchools = [...state.schools].sort(() => Math.random() - 0.5).slice(0, Math.min(6, state.schools.length));
    lanes = sampleSchools.map((sc, idx) => ({
      lane: idx + 1,
      schoolId: sc.id,
      athleteName: `นักกีฬาจำลอง #${idx + 1}`,
      timeStr: "",
      rank: null,
      dqStatus: "OK",
      dqNote: "",
      qualified: false,
    }));
  }

  if (forceLive) {
    m.lanes = lanes;
    m.status = "LIVE";
    m.periodInfo = "กำลังปล่อยตัว";
    m.lastUpdatedByName = "🧪 กรรมการจำลอง";
    return;
  }

  const isFinal = (m.stage || "").includes("ชิงชนะเลิศ");
  const topN = Number(m.qualifyTopN) || 3;
  const timed = lanes.map((l) => {
    if (!l.schoolId && !l.athleteName) return { laneObj: l, sec: 9999 };
    const sec = +(baseSec + Math.random() * 2.4).toFixed(2);
    return { laneObj: l, sec };
  });
  timed
    .filter((x) => x.sec < 9999)
    .sort((a, b) => a.sec - b.sec)
    .forEach((x, idx) => {
      x.laneObj.timeStr = x.sec.toFixed(2);
      x.laneObj.rank = idx + 1;
      x.laneObj.dqStatus = "OK";
      x.laneObj.qualified = !isFinal && idx < topN;
    });

  m.lanes = lanes;
  m.status = "FINISHED";
  m.finishedAtMs = Date.now() - simRandInt(1000, 500000);
  m.periodInfo = `${lanes.filter((l) => l.schoolId).length} ลู่วิ่ง (จบแล้ว)`;
  m.lastUpdatedByName = "🧪 กรรมการจำลอง";
}

function simAutoBreakAllGroupTies() {
  for (const sp of state.sports || []) {
    if ((sp.sportType || "TEAM") === "TRACK") continue;
    const standings = computeStandings(sp.id);
    for (const grp of Object.keys(standings)) {
      const rows = standings[grp] || [];
      const tied = getGroupTiedTeams(rows);
      if (tied.length > 0) {
        const key = `${sp.id}__${grp}`;
        const ordered = [...rows].sort((a, b) => b.points - a.points || b.gd - a.gd || b.gf - a.gf || Math.random() - 0.5);
        state.groupTieDraws = {
          ...(state.groupTieDraws || {}),
          [key]: {
            order: ordered.map((t) => t.schoolId),
            names: ordered.map((t) => t.schoolName),
            method: "DIGITAL_DRAW",
            updatedAt: Date.now(),
            actorName: "🧪 จำลองจับสลากอัตโนมัติ",
          },
        };
      }
    }
  }
}

function updateSimModeUI(summaryHtml = "", statusLine = "") {
  const banner = document.getElementById("simModeBanner");
  const statusEl = document.getElementById("simModeStatusText");
  const exitBtn = document.getElementById("admSimExitBtn");
  const diagEl = document.getElementById("simDiagnosticReport");
  banner?.classList.toggle("hidden", !state.simMode);
  exitBtn?.classList.toggle("hidden", !state.simMode);
  if (statusEl && statusLine) statusEl.innerHTML = statusLine;
  if (diagEl) {
    if (state.simMode && summaryHtml) {
      diagEl.innerHTML = summaryHtml;
      diagEl.classList.remove("hidden");
    } else if (!state.simMode) {
      diagEl.classList.add("hidden");
    }
  }
}

window.runTournamentSimulation = (mode = "FULL") => {
  if (!state.matches?.length) {
    return showToast("ยังไม่มีข้อมูลตารางแข่งในระบบให้จำลอง", "error");
  }
  if (!state.simMode) {
    state.simBackupMatches = simCloneMatches(state.matches);
    state.simBackupTieDraws = JSON.parse(JSON.stringify(state.groupTieDraws || {}));
    state.simMode = true;
  }

  // Always start fresh from the clean real snapshot before simulating the chosen stage
  state.matches = simCloneMatches(state.simBackupMatches);
  state.groupTieDraws = JSON.parse(JSON.stringify(state.simBackupTieDraws || {}));

  const stageRank = (m) => {
    const st = m.stage || "";
    if (st.startsWith("สาย") || st.includes("คัดเลือก")) return 1;
    if (st.includes("16")) return 2;
    if (st.includes("8")) return 3;
    if (st.includes("รอง")) return 4;
    if (st.includes("อันดับ 3") || st.includes("ชิงชนะเลิศ")) return 5;
    return 1;
  };

  let resolvedKoSlots = 0;
  let unresolvedKoSlots = 0;
  let simAutoLinkedGroupSchools = 0;
  const unresolvedDetails = [];

  // Pre-pass in-memory: resolve any group match whose school was stored as placeholder text (e.g. slight spelling mismatch)
  for (const m of state.matches) {
    if (m.matchType === "TRACK" || stageRank(m) !== 1) continue;
    if (!m.schoolAId && m.placeholderA) {
      const sc = findSchoolByFuzzyName(m.placeholderA);
      if (sc) {
        m.schoolAId = sc.id;
        simAutoLinkedGroupSchools++;
      }
    }
    if (!m.schoolBId && m.placeholderB) {
      const sc = findSchoolByFuzzyName(m.placeholderB);
      if (sc) {
        m.schoolBId = sc.id;
        simAutoLinkedGroupSchools++;
      }
    }
  }

  if (mode === "LIVE_SAMPLE") {
    const seenSports = new Set();
    let liveMarked = 0;
    let finishedMarked = 0;
    for (const m of state.matches) {
      const sp = getSport(m.sportId);
      if (stageRank(m) !== 1) continue;
      if (m.matchType === "TRACK") {
        if (liveMarked < 10 && !seenSports.has("TRACK")) {
          simulateTrackMatch(m, sp, true);
          seenSports.add("TRACK");
          liveMarked++;
        } else if (finishedMarked < 25) {
          simulateTrackMatch(m, sp, false);
          finishedMarked++;
        }
      } else if (m.schoolAId && m.schoolBId) {
        const spKey = `${sp.name}|${sp.category}`;
        if (liveMarked < 10 && !seenSports.has(spKey)) {
          simulateSingleTeamMatch(m, sp, true, true);
          seenSports.add(spKey);
          liveMarked++;
        } else if (finishedMarked < 45) {
          simulateSingleTeamMatch(m, sp, true, false);
          finishedMarked++;
        }
      }
    }
  } else {
    // 1) Simulate all Group Stage & Track Heats
    for (const m of state.matches) {
      const sp = getSport(m.sportId);
      if (stageRank(m) !== 1) continue;
      if (m.matchType === "TRACK") {
        simulateTrackMatch(m, sp, false);
      } else if (m.schoolAId && m.schoolBId) {
        simulateSingleTeamMatch(m, sp, true, false);
      }
    }
    simAutoBreakAllGroupTies();

    // 2) Full Tournament Mode: iteratively resolve & simulate Knockout rounds + Track Finals
    if (mode === "FULL") {
      // Fill & simulate Track Finals
      for (const m of state.matches) {
        if (m.matchType !== "TRACK" || stageRank(m) < 5) continue;
        const sp = getSport(m.sportId);
        const heats = state.matches.filter((x) => x.sportId === m.sportId && x.matchType === "TRACK" && x.id !== m.id);
        const qualifiers = [];
        heats.forEach((h) => {
          (h.lanes || []).forEach((l) => {
            if (l.qualified && l.schoolId) qualifiers.push({ schoolId: l.schoolId, athleteName: l.athleteName || "" });
          });
        });
        if (qualifiers.length >= 2) {
          m.lanes = qualifiers.slice(0, 10).map((q, idx) => ({
            lane: idx + 1,
            schoolId: q.schoolId,
            athleteName: q.athleteName,
            timeStr: "",
            rank: null,
            dqStatus: "OK",
            dqNote: "",
            qualified: false,
          }));
        }
        simulateTrackMatch(m, sp, false);
      }

      // Resolve & simulate Team Knockouts round by round (R16 -> R8 -> SF -> 3rd/Final)
      for (let pass = 0; pass < 5; pass++) {
        for (const m of state.matches) {
          if (m.matchType === "TRACK" || stageRank(m) <= 1) continue;
          if (m.status === "FINISHED") continue;
          const sp = getSport(m.sportId);
          if (!m.schoolAId && m.placeholderA) {
            const resA = resolveKnockoutPlaceholder(m.sportId, m.placeholderA);
            if (resA?.schoolId) {
              m.schoolAId = resA.schoolId;
              resolvedKoSlots++;
            }
          }
          if (!m.schoolBId && m.placeholderB) {
            const resB = resolveKnockoutPlaceholder(m.sportId, m.placeholderB);
            if (resB?.schoolId) {
              m.schoolBId = resB.schoolId;
              resolvedKoSlots++;
            }
          }
          if (m.schoolAId && m.schoolBId) {
            simulateSingleTeamMatch(m, sp, false, false);
          }
        }
      }

      // Count any remaining unresolved KO slots for diagnostic report
      for (const m of state.matches) {
        if (m.matchType === "TRACK" || stageRank(m) <= 1) continue;
        if (!m.schoolAId || !m.schoolBId) {
          unresolvedKoSlots++;
          const sp = getSport(m.sportId);
          unresolvedDetails.push(`${sp.name} (${sp.category}) ${m.stage} ${m.matchTime}: ${m.placeholderA || "-"} vs ${m.placeholderB || "-"}`);
        }
      }
    }
  }

  // Re-render ALL tabs immediately
  renderLiveTab();
  renderMedalTally();
  populateSchedStandingsSportOptions();
  renderScheduleTab();
  if (state.userProfile?.role === "admin") renderAdminTables();
  if (["referee", "admin"].includes(state.userProfile?.role)) renderRefMatchList();
  populateCertOptions();

  const finishedCnt = state.matches.filter((m) => m.status === "FINISHED").length;
  const liveCnt = state.matches.filter((m) => m.status === "LIVE").length;
  const upcomingCnt = state.matches.filter((m) => m.status === "UPCOMING").length;
  const modeLabel = mode === "LIVE_SAMPLE" ? "จำลองคู่ LIVE สด" : mode === "GROUPS" ? "จำลองรอบแบ่งสาย" : "จำลองจบทัวร์นาเมนต์ 100%";

  const diagHtml = `
    <strong>📊 รายงานผลจำลอง (${modeLabel}):</strong><br />
    • แข่งจบแล้ว: <strong>${finishedCnt}</strong> คู่ | กำลังแข่ง LIVE: <strong>${liveCnt}</strong> คู่ | รอแข่ง: <strong>${upcomingCnt}</strong> คู่ (รวม ${state.matches.length} คู่)<br />
    ${simAutoLinkedGroupSchools ? `• จับคู่โรงเรียนในรอบแบ่งกลุ่มที่ยังไม่ได้ผูก ID อัตโนมัติ (เฉพาะจำลอง): <strong>${simAutoLinkedGroupSchools}</strong> ช่อง<br />` : ""}
    ${mode === "FULL" ? `• เติมทีมรอบไขว้สายอัตโนมัติสำเร็จ: <strong>${resolvedKoSlots}</strong> ช่อง${unresolvedKoSlots ? ` | <span style="color:var(--danger);">ยังไม่ครบ: ${unresolvedKoSlots} คู่</span>` : " ✅ ครบทุกสาย"}<br />` : ""}
    ${unresolvedDetails.length ? `<div class="muted" style="font-size:0.75rem;margin-top:4px;">รายการที่เติมไม่ได้: ${esc(unresolvedDetails.slice(0, 5).join(" • "))}</div>` : ""}
    <span class="muted">🛡️ ข้อมูลจริงใน Firestore ไม่ถูกเปลี่ยนแปลงแม้แต่รายการเดียว</span>
  `;
  const statusLine = `<strong>โหมดจำลอง (${modeLabel})</strong> — จบ ${finishedCnt} • LIVE ${liveCnt} • รอแข่ง ${upcomingCnt} (ไม่บันทึกลงฐานข้อมูลจริง)`;
  updateSimModeUI(diagHtml, statusLine);
  showToast(`🧪 ${modeLabel} เรียบร้อย! (จบ ${finishedCnt} คู่ / LIVE ${liveCnt} คู่ — ไม่กระทบข้อมูลจริง)`, "success");
};

window.exitSimulationMode = () => {
  if (!state.simMode) return;
  state.simMode = false;
  if (Array.isArray(state.simBackupMatches)) {
    state.matches = simCloneMatches(state.simBackupMatches);
  }
  if (state.simBackupTieDraws) {
    state.groupTieDraws = JSON.parse(JSON.stringify(state.simBackupTieDraws));
  }
  state.simBackupMatches = null;
  state.simBackupTieDraws = null;
  updateSimModeUI("", "");
  renderLiveTab();
  renderMedalTally();
  populateSchedStandingsSportOptions();
  renderScheduleTab();
  if (state.userProfile?.role === "admin") renderAdminTables();
  if (["referee", "admin"].includes(state.userProfile?.role)) renderRefMatchList();
  populateCertOptions();
  showToast("✅ ออกจากโหมดจำลองแล้ว — คืนข้อมูลจริงจากระบบเรียบร้อย", "info");
};

document.getElementById("admStartSimModeBtn")?.addEventListener("click", () => {
  window.runTournamentSimulation("FULL");
  document.querySelector('.nav-btn[data-tab="live"]')?.click();
});
document.getElementById("admSimLiveBtn")?.addEventListener("click", () => window.runTournamentSimulation("LIVE_SAMPLE"));
document.getElementById("admSimGroupsBtn")?.addEventListener("click", () => window.runTournamentSimulation("GROUPS"));
document.getElementById("admSimFullBtn")?.addEventListener("click", () => window.runTournamentSimulation("FULL"));
document.getElementById("admSimExitBtn")?.addEventListener("click", () => window.exitSimulationMode());
document.getElementById("simBannerLiveBtn")?.addEventListener("click", () => window.runTournamentSimulation("LIVE_SAMPLE"));
document.getElementById("simBannerGroupsBtn")?.addEventListener("click", () => window.runTournamentSimulation("GROUPS"));
document.getElementById("simBannerFullBtn")?.addEventListener("click", () => window.runTournamentSimulation("FULL"));
document.getElementById("simBannerExitBtn")?.addEventListener("click", () => window.exitSimulationMode());

document.getElementById("admKickOtherDevicesBtn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin" || !auth.currentUser?.uid) {
    return showToast("เฉพาะแอดมินที่เข้าสู่ระบบแล้วเท่านั้น", "error");
  }
  const ok = confirm(
    "🚪 ยืนยันบังคับออกจากระบบแอดมินบนเครื่องอื่นทั้งหมดทันทีหรือไม่?\n\n• เครื่องอื่นที่เปิดหน้าแอดมินค้างอยู่ (หรือเปิดเข้ามาทีหลัง) จะเด้งออกและต้องล็อกอินใหม่ด้วยรหัสผ่านใหม่\n• เครื่องที่คุณใช้งานอยู่ตอนนี้จะไม่หลุดจากระบบ"
  );
  if (!ok) return;
  const btn = document.getElementById("admKickOtherDevicesBtn");
  await withButtonLoading(btn, "กำลังดำเนินการ...", async () => {
    try {
      await revokeOtherAdminSessions(auth.currentUser, "MANUAL");
      showToast("✅ สั่งออกจากระบบแอดมินบนเครื่องอื่นทั้งหมดเรียบร้อยแล้ว!", "success");
    } catch (err) {
      showToast("สั่งออกจากระบบเครื่องอื่นไม่สำเร็จ: " + (err?.message || err), "error");
    }
  });
});

document.getElementById("refChangePwdBtn")?.addEventListener("click", () => {
  if (state.userProfile?.role !== "referee" || !auth.currentUser?.email) {
    return showToast("เฉพาะกรรมการที่เข้าสู่ระบบแล้วเท่านั้น", "error");
  }
  const form = document.getElementById("refChangePwdForm");
  form?.reset();
  ["refOldPwdInput", "refNewPwdInput", "refConfirmPwdInput"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.type = "password";
  });
  document.querySelectorAll("#refChangePwdModal .ref-toggle-pwd-btn").forEach((b) => {
    b.textContent = "👁️";
  });
  const errEl = document.getElementById("refChangePwdError");
  if (errEl) {
    errEl.textContent = "";
    errEl.classList.add("hidden");
  }
  const lbl = document.getElementById("refChangePwdNameLabel");
  if (lbl) lbl.innerHTML = `🧑‍⚖️ บัญชีกรรมการ: <strong>${esc(state.userProfile?.name || auth.currentUser.email)}</strong>`;
  document.getElementById("refChangePwdModal")?.classList.remove("hidden");
  setTimeout(() => document.getElementById("refOldPwdInput")?.focus(), 50);
});

["refChangePwdCloseBtn", "refChangePwdCancelBtn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    document.getElementById("refChangePwdForm")?.reset();
    document.getElementById("refChangePwdModal")?.classList.add("hidden");
  });
});

document.querySelectorAll("#refChangePwdModal .ref-toggle-pwd-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const inp = document.getElementById(btn.dataset.target);
    if (!inp) return;
    const nextType = inp.type === "password" ? "text" : "password";
    inp.type = nextType;
    btn.textContent = nextType === "password" ? "👁️" : "🙈";
  });
});

document.getElementById("refChangePwdForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (state.userProfile?.role !== "referee" || !auth.currentUser?.email) {
    return showToast("เฉพาะกรรมการที่เข้าสู่ระบบแล้วเท่านั้น", "error");
  }
  const oldPwd = document.getElementById("refOldPwdInput")?.value || "";
  const newPwd = (document.getElementById("refNewPwdInput")?.value || "").trim();
  const confirmPwd = (document.getElementById("refConfirmPwdInput")?.value || "").trim();
  const errEl = document.getElementById("refChangePwdError");
  const submitBtn = document.getElementById("refChangePwdSubmitBtn");

  const showErr = (msg) => {
    if (errEl) {
      errEl.textContent = msg;
      errEl.classList.remove("hidden");
    }
    showToast(msg, "error");
  };

  if (errEl) errEl.classList.add("hidden");
  if (!oldPwd) return showErr("กรุณากรอกรหัสผ่านเดิม");
  if (newPwd.length < 6 || newPwd.length > 64) return showErr("รหัสผ่านใหม่ต้องมี 6–64 ตัวอักษร");
  if (newPwd !== confirmPwd) return showErr("รหัสผ่านใหม่และการยืนยันรหัสผ่านไม่ตรงกัน");
  if (newPwd === oldPwd) return showErr("รหัสผ่านใหม่ต้องไม่ซ้ำกับรหัสผ่านเดิม");

  await withButtonLoading(submitBtn, "กำลังบันทึก...", async () => {
    try {
      const currentUser = auth.currentUser;
      const credential = EmailAuthProvider.credential(currentUser.email, oldPwd);
      await reauthenticateWithCredential(currentUser, credential);
      await updatePassword(currentUser, newPwd);
      await updateDoc(doc(db, "users", currentUser.uid), { accessCode: newPwd });
      document.getElementById("refChangePwdForm")?.reset();
      document.getElementById("refChangePwdModal")?.classList.add("hidden");
      logAuditEvent("CHANGE_REF_PASSWORD", "users", currentUser.uid, `กรรมการ ${state.userProfile?.name || currentUser.uid} เปลี่ยนรหัสผ่านด้วยตนเอง`);
      showToast("✅ เปลี่ยนรหัสผ่านเรียบร้อยแล้ว (ซิงค์กับหน้าแอดมินแล้ว)", "success");
    } catch (err) {
      const code = err?.code || "";
      if (code === "auth/wrong-password" || code === "auth/invalid-credential") {
        showErr("รหัสผ่านเดิมไม่ถูกต้อง กรุณาตรวจสอบอีกครั้ง");
      } else if (code === "auth/weak-password") {
        showErr("รหัสผ่านใหม่ง่ายเกินไป กรุณาตั้งอย่างน้อย 6 ตัวอักษร");
      } else if (code === "auth/requires-recent-login") {
        showErr("เซสชันหมดอายุ กรุณาออกจากระบบแล้วเข้าสู่ระบบใหม่ก่อนเปลี่ยนรหัสผ่าน");
      } else if (code === "permission-denied") {
        showErr("เปลี่ยนรหัสล็อกอินแล้ว แต่ซิงค์กับหน้าแอดมินไม่สำเร็จ กรุณาแจ้งแอดมินให้ตรวจสอบ Firestore Rules");
      } else {
        showErr("เปลี่ยนรหัสผ่านไม่สำเร็จ: " + (err?.message || "กรุณาลองใหม่"));
      }
    }
  });
});

document.getElementById("admChangePwdBtn")?.addEventListener("click", () => {
  if (state.userProfile?.role !== "admin" || !auth.currentUser?.email) {
    return showToast("เฉพาะแอดมินที่เข้าสู่ระบบแล้วเท่านั้น", "error");
  }
  const form = document.getElementById("admChangePwdForm");
  form?.reset();
  ["admOldPwdInput", "admNewPwdInput", "admConfirmPwdInput"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.type = "password";
  });
  document.querySelectorAll("#admChangePwdModal .adm-toggle-pwd-btn").forEach((b) => {
    b.textContent = "👁️";
  });
  const errEl = document.getElementById("admChangePwdError");
  if (errEl) {
    errEl.textContent = "";
    errEl.classList.add("hidden");
  }
  const lbl = document.getElementById("admChangePwdEmailLabel");
  if (lbl) lbl.innerHTML = `👤 บัญชีแอดมินปัจจุบัน: <strong>${esc(auth.currentUser.email)}</strong>`;
  document.getElementById("admChangePwdModal")?.classList.remove("hidden");
  setTimeout(() => document.getElementById("admOldPwdInput")?.focus(), 50);
});

["admChangePwdCloseBtn", "admChangePwdCancelBtn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    document.getElementById("admChangePwdForm")?.reset();
    document.getElementById("admChangePwdModal")?.classList.add("hidden");
  });
});

document.getElementById("admChangePwdModal")?.addEventListener("click", (e) => {
  if (e.target.id === "admChangePwdModal") {
    document.getElementById("admChangePwdForm")?.reset();
    e.target.classList.add("hidden");
  }
});

document.querySelectorAll("#admChangePwdModal .adm-toggle-pwd-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const inp = document.getElementById(btn.dataset.target);
    if (!inp) return;
    const nextType = inp.type === "password" ? "text" : "password";
    inp.type = nextType;
    btn.textContent = nextType === "password" ? "👁️" : "🙈";
  });
});

document.getElementById("admChangePwdForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (state.userProfile?.role !== "admin" || !auth.currentUser?.email) {
    return showToast("เฉพาะแอดมินที่เข้าสู่ระบบแล้วเท่านั้น", "error");
  }
  const oldPwd = document.getElementById("admOldPwdInput")?.value || "";
  const newPwd = document.getElementById("admNewPwdInput")?.value || "";
  const confirmPwd = document.getElementById("admConfirmPwdInput")?.value || "";
  const errEl = document.getElementById("admChangePwdError");
  const submitBtn = document.getElementById("admChangePwdSubmitBtn");

  const showErr = (msg) => {
    if (errEl) {
      errEl.textContent = msg;
      errEl.classList.remove("hidden");
    }
    showToast(msg, "error");
  };

  if (errEl) errEl.classList.add("hidden");
  if (!oldPwd) return showErr("กรุณากรอกรหัสผ่านเดิม");
  if (newPwd.length < 6) return showErr("รหัสผ่านใหม่ต้องมีอย่างน้อย 6 ตัวอักษร");
  if (newPwd !== confirmPwd) return showErr("รหัสผ่านใหม่และการยืนยันรหัสผ่านไม่ตรงกัน");
  if (newPwd === oldPwd) return showErr("รหัสผ่านใหม่ต้องไม่ซ้ำกับรหัสผ่านเดิม");

  await withButtonLoading(submitBtn, "กำลังบันทึก...", async () => {
    try {
      const currentUser = auth.currentUser;
      const credential = EmailAuthProvider.credential(currentUser.email, oldPwd);
      await reauthenticateWithCredential(currentUser, credential);
      await updatePassword(currentUser, newPwd);
      await revokeOtherAdminSessions(currentUser, "PASSWORD_CHANGE").catch(() => {});
      document.getElementById("admChangePwdForm")?.reset();
      document.getElementById("admChangePwdModal")?.classList.add("hidden");
      logAuditEvent("CHANGE_ADMIN_PASSWORD", "users", currentUser.uid, `เปลี่ยนรหัสผ่านบัญชีแอดมิน (${currentUser.email})`);
      showToast("✅ เปลี่ยนรหัสผ่านและบังคับเครื่องอื่นออกเรียบร้อยแล้ว", "success");
    } catch (err) {
      const code = err?.code || "";
      if (code === "auth/wrong-password" || code === "auth/invalid-credential") {
        showErr("รหัสผ่านเดิมไม่ถูกต้อง กรุณาตรวจสอบอีกครั้ง");
      } else if (code === "auth/weak-password") {
        showErr("รหัสผ่านใหม่คาดเดาง่ายเกินไป กรุณาตั้งอย่างน้อย 6 ตัวอักษร");
      } else if (code === "auth/too-many-requests") {
        showErr("ลองกรอกผิดหลายครั้งเกินไป กรุณารอสักครู่แล้วลองใหม่");
      } else {
        showErr("เปลี่ยนรหัสผ่านไม่สำเร็จ: " + (err?.message || err));
      }
    }
  });
});

// ==================== TV / BIG SCREEN BOARD MODE (?tv=1) ====================
const TV_SLIDES = ["live", "finished", "medals", "upcoming"];
const TV_PAGE_SIZE = 6;
const TV_MEDAL_PAGE_SIZE = 8;

const tvState = {
  open: false,
  slide: "live",
  page: 0,
  paused: false,
  intervalSec: 15,
  dateFilter: "ALL",
  sportFilter: "ALL",
  theme: "dark", // "dark" | "light" | "outdoor"
  tickStartedAt: 0,
  rafId: null,
  clockId: null,
  wakeLock: null,
  tickerSig: "",
};

function getTvFilteredMatches() {
  const all = state.matches || [];
  return all.filter((m) => {
    if (tvState.dateFilter !== "ALL" && (m.matchDate || "").trim() !== tvState.dateFilter) return false;
    if (tvState.sportFilter !== "ALL") {
      const sp = getSport(m.sportId);
      const sn = (sp?.name || "").trim();
      if (tvState.sportFilter === "__TRACK__") {
        if (m.matchType !== "TRACK") return false;
      } else if (sn !== tvState.sportFilter) {
        return false;
      }
    }
    return true;
  });
}

function getTvMatchTimestamp(m) {
  const ts = m?.updatedAt;
  if (!ts) return 0;
  if (typeof ts.toMillis === "function") return ts.toMillis();
  if (typeof ts.seconds === "number") return ts.seconds * 1000;
  if (typeof ts === "number") return ts;
  const parsed = Date.parse(ts);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function getTvSlideItems(slideKey) {
  const list = getTvFilteredMatches();
  if (slideKey === "live") {
    return list
      .filter((m) => m.status === "LIVE")
      .sort((a, b) => (a.matchDate || "").localeCompare(b.matchDate || "") || (a.approxTime || "").localeCompare(b.approxTime || ""));
  }
  if (slideKey === "finished") {
    return list
      .filter((m) => m.status === "FINISHED")
      .sort((a, b) => {
        const diff = getTvMatchTimestamp(b) - getTvMatchTimestamp(a);
        if (diff !== 0) return diff;
        return (b.matchDate || "").localeCompare(a.matchDate || "") || (b.approxTime || "").localeCompare(a.approxTime || "");
      });
  }
  if (slideKey === "upcoming") {
    return list
      .filter((m) => m.status === "UPCOMING" || !m.status)
      .sort((a, b) => (a.matchDate || "").localeCompare(b.matchDate || "") || (a.approxTime || "").localeCompare(b.approxTime || ""));
  }
  if (slideKey === "medals") {
    return computeMedalTallyRows();
  }
  return [];
}

function populateTvFilterOptions() {
  const dateSel = document.getElementById("tvDateFilter");
  const sportSel = document.getElementById("tvSportFilter");
  if (dateSel) {
    const dates = [...new Set((state.matches || []).map((m) => (m.matchDate || "").trim()).filter(Boolean))].sort();
    const cur = tvState.dateFilter;
    dateSel.innerHTML =
      `<option value="ALL">📅 ทุกวัน (${dates.length} วัน)</option>` +
      dates.map((d) => `<option value="${esc(d)}">📅 ${esc(formatShortThaiDate(d))}</option>`).join("");
    dateSel.value = dates.includes(cur) ? cur : "ALL";
    tvState.dateFilter = dateSel.value;
  }
  if (sportSel) {
    const names = [...new Set((state.sports || []).filter((s) => s.matchType !== "TRACK" && !(s.name || "").startsWith("วิ่ง")).map((s) => (s.name || "").trim()).filter(Boolean))].sort();
    const cur = tvState.sportFilter;
    sportSel.innerHTML =
      `<option value="ALL">🏅 ทุกกีฬา</option>` +
      `<option value="__TRACK__">🏃 กรีฑาทั้งหมด</option>` +
      names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("");
    const validVals = ["ALL", "__TRACK__", ...names];
    sportSel.value = validVals.includes(cur) ? cur : "ALL";
    tvState.sportFilter = sportSel.value;
  }
}

function renderTvMatchCard(m) {
  const sp = getSport(m.sportId);
  const status = m.status || "UPCOMING";
  const cardCls = status === "LIVE" ? "is-live" : status === "FINISHED" ? "is-finished" : "";
  const badgeCls = status === "LIVE" ? "live" : status === "FINISHED" ? "finished" : "upcoming";
  const badgeText =
    status === "LIVE"
      ? `🔴 กำลังแข่ง${m.periodInfo ? ` · ${m.periodInfo}` : ""}`
      : status === "FINISHED"
        ? "✅ แข่งจบแล้ว"
        : `⏰ ${m.approxTime || "รอแข่งขัน"}`;

  let bodyHtml = "";
  if (m.matchType === "TRACK") {
    const lanes = (m.lanes || [])
      .map((l) => ({
        rank: Number(l.rank || 0),
        dqStatus: l.dqStatus || "OK",
        schoolName: l.schoolId ? (getSchool(l.schoolId)?.shortName || getSchool(l.schoolId)?.name || "-") : (l.schoolName || "-"),
        timeStr: l.timeStr || "",
      }))
      .filter((l) => l.schoolName && l.schoolName !== "-");
    const ranked = lanes.filter((l) => l.dqStatus === "OK" && l.rank >= 1).sort((a, b) => a.rank - b.rank).slice(0, 3);
    const medIcons = { 1: "🥇", 2: "🥈", 3: "🥉" };
    if (ranked.length) {
      bodyHtml = `<div class="tv-track-list">${ranked
        .map(
          (r) => `<div class="tv-track-row ${r.rank === 1 ? "rank-1" : ""}">
            <span>${medIcons[r.rank] || `#${r.rank}`} ${esc(r.schoolName)}</span>
            <span>${r.timeStr ? `${esc(r.timeStr)} วิ` : `อันดับ ${r.rank}`}</span>
          </div>`
        )
        .join("")}</div>`;
    } else {
      bodyHtml = `<div class="tv-track-list"><div class="tv-track-row"><span>🏃 นักกีฬาลงลู่วิ่ง ${lanes.length} โรงเรียน</span><span>${status === "LIVE" ? "กำลังวิ่ง" : "รอปล่อยตัว"}</span></div></div>`;
    }
  } else {
    const nameA = teamLabel(m, "A");
    const nameB = teamLabel(m, "B");
    const sa = status === "UPCOMING" ? "-" : String(m.scoreA ?? 0);
    const sb = status === "UPCOMING" ? "-" : String(m.scoreB ?? 0);
    const winA = status === "FINISHED" && m.winnerSchoolId && m.winnerSchoolId === m.schoolAId;
    const winB = status === "FINISHED" && m.winnerSchoolId && m.winnerSchoolId === m.schoolBId;
    const isDraw = status === "FINISHED" && !winA && !winB;
    const clsA = winA ? "winner" : winB ? "loser" : "";
    const clsB = winB ? "winner" : winA ? "loser" : "";

    let setDetail = "";
    if (isMatchSetMode(m, sp) && Array.isArray(m.sets) && m.sets.length) {
      setDetail = `เซต: ${m.sets.map((s) => `${s.ptsA}-${s.ptsB}`).join(", ")}`;
    } else if (m.walkover) {
      setDetail = "ชนะผ่าน (W.O.)";
    } else if (isDraw) {
      setDetail = "จบเกมเสมอ";
    } else if (m.penA !== undefined && m.penB !== undefined && (m.penA || m.penB)) {
      setDetail = `จุดโทษ ${m.penA}-${m.penB}`;
    }

    bodyHtml = `
      <div class="tv-teams-stack">
        <div class="tv-team-row ${clsA}">
          <div class="tv-team-name">
            <span class="tv-team-name-text">${esc(nameA)}</span>
            ${winA ? `<span class="tv-win-tag">🏆 ชนะ</span>` : ""}
          </div>
          <div class="tv-score-box">${esc(sa)}</div>
        </div>
        <div class="tv-team-row ${clsB}">
          <div class="tv-team-name">
            <span class="tv-team-name-text">${esc(nameB)}</span>
            ${winB ? `<span class="tv-win-tag">🏆 ชนะ</span>` : ""}
          </div>
          <div class="tv-score-box">${esc(sb)}</div>
        </div>
      </div>
      ${setDetail ? `<div style="font-size:0.86rem;font-weight:700;color:var(--tv-accent);">${esc(setDetail)}</div>` : ""}
    `;
  }

  return `
    <article class="tv-match-card ${cardCls}">
      <div class="tv-card-top">
        <div class="tv-card-sport">${esc(sp.icon || "🏅")} ${esc(sp.name || "-")} · ${esc(sp.category || "")}</div>
        <span class="tv-card-badge ${badgeCls}">${esc(badgeText)}</span>
      </div>
      <div class="tv-card-sub">
        <span>${esc(m.stage || "-")} · ${esc(m.matchTime || "")}</span>
        <span>${esc(formatShortThaiDate(m.matchDate))}${m.approxTime ? ` ${esc(m.approxTime)}` : ""}</span>
      </div>
      ${bodyHtml}
      <div class="tv-card-foot">
        <span>📍 ${esc(m.venue || "-")}</span>
      </div>
    </article>`;
}

function renderTvMedalsSlide(rows, page) {
  if (!rows.length) {
    return `<div class="tv-empty-box"><div style="font-size:2.6rem;">🏆</div><div>ยังไม่มีผลการแข่งขันรอบชิงเหรียญรางวัล</div></div>`;
  }
  const top3 = rows.slice(0, 3);
  const rankTitles = ["👑 อันดับ 1 · ผู้นำเหรียญรวม", "🥈 อันดับ 2", "🥉 อันดับ 3"];
  const podiumHtml = top3
    .map(
      (r, idx) => `
      <div class="tv-podium-card rank-${idx + 1}">
        <div class="tv-podium-rank">${rankTitles[idx] || `อันดับ ${r.rank}`}</div>
        <div class="tv-podium-school">${esc(r.name)}</div>
        <div class="tv-podium-nums">
          <span style="color:var(--tv-gold);">🥇 ${r.gold}</span>
          <span style="color:var(--tv-silver);">🥈 ${r.silver}</span>
          <span style="color:var(--tv-bronze);">🥉 ${r.bronze}</span>
          <span style="margin-left:auto;color:var(--tv-accent);">รวม ${r.gold + r.silver + r.bronze}</span>
        </div>
      </div>`
    )
    .join("");

  const start = page * TV_MEDAL_PAGE_SIZE;
  const slice = rows.slice(start, start + TV_MEDAL_PAGE_SIZE);
  const tableRows = slice
    .map(
      (r) => `
      <tr>
        <td>${r.rank <= 3 ? ["🥇", "🥈", "🥉"][r.rank - 1] : r.rank}</td>
        <td>${esc(r.name)}</td>
        <td style="color:var(--tv-gold);">${r.gold}</td>
        <td style="color:var(--tv-silver);">${r.silver}</td>
        <td style="color:var(--tv-bronze);">${r.bronze}</td>
        <td style="color:var(--tv-accent);">${r.gold + r.silver + r.bronze}</td>
      </tr>`
    )
    .join("");

  return `
    <div class="tv-medal-layout">
      <div class="tv-podium-col">${podiumHtml}</div>
      <div class="tv-medal-table-wrap">
        <table class="tv-medal-table">
          <thead>
            <tr>
              <th style="width:68px;">อันดับ</th>
              <th>โรงเรียน</th>
              <th style="width:82px;">🥇 ทอง</th>
              <th style="width:82px;">🥈 เงิน</th>
              <th style="width:116px;">🥉 ทองแดง</th>
              <th style="width:82px;">รวม</th>
            </tr>
          </thead>
          <tbody>${tableRows}</tbody>
        </table>
      </div>
    </div>`;
}

function updateTvTicker() {
  const track = document.getElementById("tvTickerTrack");
  if (!track) return;
  const finished = getTvSlideItems("finished").slice(0, 14);
  const parts = finished.map((m) => {
    const sp = getSport(m.sportId);
    if (m.matchType === "TRACK") {
      const winner = (m.lanes || []).find((l) => (l.dqStatus || "OK") === "OK" && Number(l.rank) === 1);
      const wn = winner ? (getSchool(winner.schoolId)?.shortName || winner.schoolName || "-") : "จบการแข่งขัน";
      return `🏃 ${sp.name} (${sp.category || ""}) ${m.stage || ""}: 🥇 ${wn}`;
    }
    const a = teamLabel(m, "A");
    const b = teamLabel(m, "B");
    const winLabel =
      m.winnerSchoolId === m.schoolAId
        ? `${a} ชนะ ${b}`
        : m.winnerSchoolId === m.schoolBId
          ? `${b} ชนะ ${a}`
          : `${a} เสมอ ${b}`;
    return `${sp.icon || "🏅"} ${sp.name} (${sp.category || ""}): 🏆 ${winLabel} (${m.scoreA ?? 0}-${m.scoreB ?? 0})`;
  });
  const text = parts.length
    ? parts.join("   •   ")
    : "ยินดีต้อนรับสู่การแข่งขันกีฬาเครือข่ายการศึกษาอำเภอภักดีชุมพล • คะแนนจะอัปเดตบนจอกลางอัตโนมัติทันทีที่กรรมการบันทึกผล";
  if (text !== tvState.tickerSig) {
    tvState.tickerSig = text;
    track.textContent = text;
    requestAnimationFrame(() => {
      const totalPx = track.scrollWidth || (window.innerWidth + text.length * 10);
      const durationSec = Math.max(28, Math.min(240, Math.round(totalPx / 75)));
      track.style.setProperty("--tv-ticker-duration", `${durationSec}s`);
    });
  }
}

function renderTvBoard(resetTimer = false) {
  const overlay = document.getElementById("tvBoardOverlay");
  if (!overlay || !tvState.open) return;
  overlay.dataset.tvTheme = tvState.theme;

  const allFiltered = getTvFilteredMatches();
  const liveCount = allFiltered.filter((m) => m.status === "LIVE").length;
  const finCount = allFiltered.filter((m) => m.status === "FINISHED").length;
  const upCount = allFiltered.filter((m) => m.status === "UPCOMING" || !m.status).length;
  const metaEl = document.getElementById("tvSummaryMeta");
  if (metaEl) {
    metaEl.textContent = `กำลังแข่ง ${liveCount} • จบแล้ว ${finCount}/${allFiltered.length} คู่ • รอแข่ง ${upCount}`;
  }

  document.querySelectorAll("#tvSlideTabs .tv-slide-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.slide === tvState.slide);
  });

  const items = getTvSlideItems(tvState.slide);
  const pageSize = tvState.slide === "medals" ? TV_MEDAL_PAGE_SIZE : TV_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  if (tvState.page >= totalPages) tvState.page = 0;

  const titles = {
    live: "🔴 กำลังแข่งขันสด (Live Now)",
    finished: "✅ ผลการแข่งขันล่าสุด (แพ้–ชนะ)",
    medals: "🏆 สรุปเหรียญรางวัลรวมโรงเรียน",
    upcoming: "⏰ คู่ถัดไปที่กำลังจะลงสนาม",
  };
  const titleEl = document.getElementById("tvStageTitle");
  const countEl = document.getElementById("tvStageCount");
  const pageEl = document.getElementById("tvPageIndicator");
  const bodyEl = document.getElementById("tvStageBody");
  if (titleEl) titleEl.textContent = titles[tvState.slide] || "";
  if (countEl) {
    countEl.textContent = tvState.slide === "medals" ? `${items.length} โรงเรียน` : `${items.length} คู่`;
  }
  if (pageEl) {
    if (totalPages > 1) {
      const dotsHtml =
        totalPages <= 10
          ? Array.from({ length: totalPages }, (_, i) => `<span class="tv-page-dot ${i === tvState.page ? "active" : ""}"></span>`).join("")
          : "";
      pageEl.innerHTML = `<span class="tv-page-text">หน้า ${tvState.page + 1}/${totalPages}</span>${dotsHtml}`;
    } else {
      pageEl.innerHTML = "";
    }
  }

  if (bodyEl) {
    if (tvState.slide === "medals") {
      bodyEl.innerHTML = renderTvMedalsSlide(items, tvState.page);
    } else if (!items.length) {
      const emptyMsgs = {
        live: "ขณะนี้ยังไม่มีคู่ที่กำลังแข่งขันสด — ระบบจะแสดงทันทีเมื่อกรรมการกดเริ่มแข่ง",
        finished: "ยังไม่มีคู่ที่แข่งขันจบในตัวกรองที่เลือก",
        upcoming: "ไม่มีคู่แข่งขันที่รอลงสนามแล้วในตัวกรองที่เลือก",
      };
      bodyEl.innerHTML = `<div class="tv-empty-box"><div style="font-size:2.6rem;">📺</div><div>${esc(emptyMsgs[tvState.slide] || "ไม่พบข้อมูล")}</div></div>`;
    } else {
      const start = tvState.page * pageSize;
      const slice = items.slice(start, start + pageSize);
      bodyEl.innerHTML = `<div class="tv-cards-grid">${slice.map(renderTvMatchCard).join("")}</div>`;
    }
  }

  updateTvTicker();
  if (resetTimer) {
    tvState.tickStartedAt = performance.now();
    const bar = document.getElementById("tvProgressBar");
    if (bar) bar.style.width = "0%";
  }
}

function renderTvBoardIfOpen() {
  if (!tvState.open) return;
  populateTvFilterOptions();
  renderTvBoard(false);
}

function advanceTvBoard(step = 1, manual = false) {
  const items = getTvSlideItems(tvState.slide);
  const pageSize = tvState.slide === "medals" ? TV_MEDAL_PAGE_SIZE : TV_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));

  if (step > 0 && tvState.page + 1 < totalPages) {
    tvState.page += 1;
    renderTvBoard(true);
    return;
  }
  if (step < 0 && tvState.page > 0) {
    tvState.page -= 1;
    renderTvBoard(true);
    return;
  }

  const curIdx = TV_SLIDES.indexOf(tvState.slide);
  for (let offset = 1; offset <= TV_SLIDES.length; offset++) {
    const nextIdx = (curIdx + step * offset + TV_SLIDES.length * 4) % TV_SLIDES.length;
    const candidate = TV_SLIDES[nextIdx];
    const candItems = getTvSlideItems(candidate);
    if (manual || candItems.length > 0 || offset === TV_SLIDES.length) {
      tvState.slide = candidate;
      const cPageSize = candidate === "medals" ? TV_MEDAL_PAGE_SIZE : TV_PAGE_SIZE;
      const cPages = Math.max(1, Math.ceil(candItems.length / cPageSize));
      tvState.page = step < 0 ? cPages - 1 : 0;
      renderTvBoard(true);
      return;
    }
  }
}

function startTvLoop() {
  if (tvState.rafId) cancelAnimationFrame(tvState.rafId);
  tvState.tickStartedAt = performance.now();
  const loop = (now) => {
    if (!tvState.open) {
      tvState.rafId = null;
      return;
    }
    const bar = document.getElementById("tvProgressBar");
    if (tvState.paused) {
      tvState.tickStartedAt = now;
      if (bar) bar.style.width = "0%";
    } else {
      const durationMs = Math.max(5, tvState.intervalSec) * 1000;
      const pct = Math.min(100, ((now - tvState.tickStartedAt) / durationMs) * 100);
      if (bar) bar.style.width = `${pct.toFixed(1)}%`;
      if (now - tvState.tickStartedAt >= durationMs) {
        advanceTvBoard(1, false);
      }
    }
    tvState.rafId = requestAnimationFrame(loop);
  };
  tvState.rafId = requestAnimationFrame(loop);
}

function updateTvClock() {
  const el = document.getElementById("tvClock");
  if (!el) return;
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  el.textContent = `${hh}:${mm}:${ss} น.`;
}

async function acquireTvWakeLock() {
  try {
    if (navigator.wakeLock?.request && !tvState.wakeLock) {
      tvState.wakeLock = await navigator.wakeLock.request("screen");
      tvState.wakeLock.addEventListener?.("release", () => {
        tvState.wakeLock = null;
      });
    }
  } catch (_) {}
}

function releaseTvWakeLock() {
  try {
    tvState.wakeLock?.release?.();
  } catch (_) {}
  tvState.wakeLock = null;
}

function openTvBoard(autoSelectFirstNonEmpty = true) {
  const overlay = document.getElementById("tvBoardOverlay");
  if (!overlay) return;
  tvState.open = true;
  tvState.paused = false;
  tvState.page = 0;
  populateTvFilterOptions();

  if (autoSelectFirstNonEmpty) {
    const firstNonEmpty = TV_SLIDES.find((s) => getTvSlideItems(s).length > 0);
    tvState.slide = firstNonEmpty || "live";
  }

  overlay.classList.remove("hidden");
  document.documentElement.classList.add("tv-mode-active");
  document.body.classList.add("tv-mode-active");
  const pauseBtn = document.getElementById("tvPauseBtn");
  if (pauseBtn) pauseBtn.textContent = "⏸️";

  updateTvClock();
  if (tvState.clockId) clearInterval(tvState.clockId);
  tvState.clockId = setInterval(updateTvClock, 1000);

  renderTvBoard(true);
  startTvLoop();
  acquireTvWakeLock();
}

function closeTvBoard() {
  const overlay = document.getElementById("tvBoardOverlay");
  tvState.open = false;
  if (overlay) overlay.classList.add("hidden");
  document.documentElement.classList.remove("tv-mode-active");
  document.body.classList.remove("tv-mode-active");
  if (tvState.rafId) {
    cancelAnimationFrame(tvState.rafId);
    tvState.rafId = null;
  }
  if (tvState.clockId) {
    clearInterval(tvState.clockId);
    tvState.clockId = null;
  }
  releaseTvWakeLock();
  if (document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
  }
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has("tv")) {
      url.searchParams.delete("tv");
      window.history.replaceState({}, "", url.pathname + (url.search || "") + (url.hash || ""));
    }
  } catch {}
}

window.openTvBoard = openTvBoard;
window.closeTvBoard = closeTvBoard;

document.getElementById("openTvBoardBtn")?.addEventListener("click", () => openTvBoard(true));
document.getElementById("tvExitBtn")?.addEventListener("click", closeTvBoard);
document.getElementById("tvPrevBtn")?.addEventListener("click", () => advanceTvBoard(-1, true));
document.getElementById("tvNextBtn")?.addEventListener("click", () => advanceTvBoard(1, true));
document.getElementById("tvPauseBtn")?.addEventListener("click", (e) => {
  tvState.paused = !tvState.paused;
  e.currentTarget.textContent = tvState.paused ? "▶️" : "⏸️";
  tvState.tickStartedAt = performance.now();
});
document.getElementById("tvIntervalSelect")?.addEventListener("change", (e) => {
  tvState.intervalSec = Number(e.target.value || 15);
  tvState.tickStartedAt = performance.now();
});
document.getElementById("tvDateFilter")?.addEventListener("change", (e) => {
  tvState.dateFilter = e.target.value || "ALL";
  tvState.page = 0;
  renderTvBoard(true);
});
document.getElementById("tvSportFilter")?.addEventListener("change", (e) => {
  tvState.sportFilter = e.target.value || "ALL";
  tvState.page = 0;
  renderTvBoard(true);
});
document.getElementById("tvSlideTabs")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-slide]");
  if (!btn) return;
  tvState.slide = btn.dataset.slide || "live";
  tvState.page = 0;
  renderTvBoard(true);
});
document.getElementById("tvThemeBtn")?.addEventListener("click", (e) => {
  const order = ["dark", "light", "outdoor"];
  const next = order[(order.indexOf(tvState.theme) + 1) % order.length];
  tvState.theme = next;
  const icons = { dark: "🌙", light: "🌤️", outdoor: "☀️" };
  e.currentTarget.textContent = icons[next] || "☀️";
  renderTvBoard(false);
});
document.getElementById("tvFullscreenBtn")?.addEventListener("click", () => {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
});
document.addEventListener("keydown", (e) => {
  if (!tvState.open) return;
  if (e.key === "Escape" && !document.fullscreenElement) closeTvBoard();
  else if (e.key === "ArrowRight") advanceTvBoard(1, true);
  else if (e.key === "ArrowLeft") advanceTvBoard(-1, true);
  else if (e.key === " ") {
    e.preventDefault();
    tvState.paused = !tvState.paused;
    const btn = document.getElementById("tvPauseBtn");
    if (btn) btn.textContent = tvState.paused ? "▶️" : "⏸️";
  }
});

// Optional URL shortcut (?sim=1 / ?sim=full / ?sim=live / ?sim=groups & ?tv=1) for safe instant dry-run / TV Board preview
try {
  const urlParams = new URLSearchParams(window.location.search);
  const simParam = urlParams.get("sim");
  if (simParam) {
    const p = simParam.toLowerCase();
    state._pendingAutoSimMode = p === "live" ? "LIVE_SAMPLE" : p === "groups" ? "GROUPS" : "FULL";
  }
  const tvParam = urlParams.get("tv");
  if (tvParam && tvParam !== "0" && tvParam !== "false") {
    state._pendingAutoTvBoard = true;
    const tvDate = urlParams.get("date");
    const tvSport = urlParams.get("sport");
    const tvTheme = urlParams.get("tvTheme");
    if (tvDate) tvState.dateFilter = tvDate;
    if (tvSport) tvState.sportFilter = tvSport;
    if (["dark", "light", "outdoor"].includes(tvTheme)) tvState.theme = tvTheme;
  }
} catch (_) {}

document.addEventListener("click", (e) => {
  document.querySelectorAll("details.adm-action-menu[open]").forEach((det) => {
    if (!det.contains(e.target) || e.target.closest(".adm-action-menu-panel button")) {
      det.removeAttribute("open");
    }
  });
});

// ==================== ATHLETE PHOTO UPLOAD & 1:1 A4 CHECK-IN SHEET ====================
const CHECKIN_PREFS_KEY = "sportscore_checkin_prefs_v1";
const CHECKIN_DEFAULT_EVENT = "การแข่งขันกีฬา – กรีฑานักเรียน ศูนย์เครือข่ายพัฒนาคุณภาพการศึกษาอำเภอภักดีชุมพล ประจำปีการศึกษา 2569";
const CHECKIN_DEFAULT_INSTRUCTION = "คำชี้แจง: ตรวจสอบรายชื่อ-เบอร์เสื้อ ติดรูปถ่ายขนาด 1 นิ้วในกรอบ และประทับตราโรงเรียนทับมุมรูปล่างขวา";

function setAthPhotoInputValue(fileInputId, previewBoxId, clearBtnId, dataUrl) {
  const input = document.getElementById(fileInputId);
  const box = document.getElementById(previewBoxId);
  const clr = document.getElementById(clearBtnId);
  if (input) input.dataset.photoData = dataUrl || "";
  if (box) {
    box.innerHTML = dataUrl ? `<img src="${dataUrl}" alt="รูปนักกีฬา" />` : "ไม่มีรูป";
  }
  if (clr) clr.classList.toggle("hidden", !dataUrl);
}

function resetAthPhotoInput(fileInputId, previewBoxId, clearBtnId) {
  const input = document.getElementById(fileInputId);
  if (input) input.value = "";
  setAthPhotoInputValue(fileInputId, previewBoxId, clearBtnId, "");
}

function compressAthletePhotoFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("ไม่สามารถอ่านไฟล์รูปภาพได้"));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("ไฟล์รูปภาพไม่ถูกต้อง"));
      img.onload = () => {
        const targetW = 160;
        const targetH = 204; // 26:33 aspect ratio (1-inch Thai ID photo)
        const canvas = document.createElement("canvas");
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, targetW, targetH);
        const srcRatio = img.width / img.height;
        const dstRatio = targetW / targetH;
        let sx = 0, sy = 0, sw = img.width, sh = img.height;
        if (srcRatio > dstRatio) {
          sw = img.height * dstRatio;
          sx = (img.width - sw) / 2;
        } else {
          sh = img.width / dstRatio;
          sy = (img.height - sh) / 2;
        }
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, targetW, targetH);
        resolve(canvas.toDataURL("image/jpeg", 0.78));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function bindAthPhotoPicker(fileInputId, cameraInputId, previewBoxId, clearBtnId) {
  const input = document.getElementById(fileInputId);
  const camInput = document.getElementById(cameraInputId);
  const clr = document.getElementById(clearBtnId);
  const handleFileChange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await compressAthletePhotoFile(file);
      setAthPhotoInputValue(fileInputId, previewBoxId, clearBtnId, dataUrl);
    } catch (err) {
      showToast(err.message || "อัปโหลดรูปไม่สำเร็จ", "error");
    } finally {
      e.target.value = "";
    }
  };
  input?.addEventListener("change", handleFileChange);
  camInput?.addEventListener("change", handleFileChange);
  clr?.addEventListener("click", () => {
    if (camInput) camInput.value = "";
    resetAthPhotoInput(fileInputId, previewBoxId, clearBtnId);
  });
}

bindAthPhotoPicker("athPhotoFile", "athPhotoCameraFile", "athPhotoPreviewBox", "athPhotoClearBtn");
bindAthPhotoPicker("editAthPhotoFile", "editAthPhotoCameraFile", "editAthPhotoPreviewBox", "editAthPhotoClearBtn");

async function savePhotoForStudentAcrossSports(schoolId, fullName, photoData, primaryId = "") {
  const pool = (state.allAthletes?.length ? state.allAthletes : state.ownAthletes) || [];
  const nameKey = normalizeAthleteNameKey(fullName);
  const targets = pool.filter((x) =>
    x.schoolId === schoolId && normalizeAthleteNameKey(x.fullName) === nameKey
  );
  const idSet = new Set(targets.map((x) => x.id));
  if (primaryId) idSet.add(primaryId);
  const ids = [...idSet];
  await Promise.all(ids.map((docId) => updateDoc(doc(db, "athletes", docId), { photoData })));
  return ids.length;
}

window.triggerQuickAthletePhoto = (id) => {
  const isAdmin = state.userProfile?.role === "admin";
  if (!isAdmin && state.registrationLocked) {
    return showToast("ปิดรับสมัครแล้ว ไม่สามารถอัปโหลดรูปได้ (กรุณาติดต่อแอดมิน)", "error");
  }
  const input = document.getElementById("quickRowPhotoInput");
  if (!input) return;
  input.dataset.athleteId = id;
  input.value = "";
  input.click();
};

document.getElementById("quickRowPhotoInput")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  const id = e.target.dataset.athleteId || "";
  e.target.value = "";
  if (!file || !id) return;
  const pool = (state.allAthletes?.length ? state.allAthletes : state.ownAthletes) || [];
  const a = pool.find((x) => x.id === id);
  if (!a) return showToast("ไม่พบข้อมูลนักกีฬา", "error");
  try {
    const dataUrl = await compressAthletePhotoFile(file);
    const updatedCnt = await savePhotoForStudentAcrossSports(a.schoolId, a.fullName, dataUrl, a.id);
    showToast(
      updatedCnt > 1
        ? `บันทึกรูปถ่ายของ ${a.fullName} เรียบร้อย (ซิงค์ครบ ${updatedCnt} รายการกีฬา)`
        : `บันทึกรูปถ่ายของ ${a.fullName} เรียบร้อย`,
      "success"
    );
  } catch (err) {
    showToast("บันทึกรูปไม่สำเร็จ: " + (err.message || err), "error");
  }
});

// ==================== BATCH MULTI-PHOTO UPLOAD & NAME MATCHER ====================
let batchPhotoRole = "school";
let batchPhotoQueue = [];

function stripThaiNamePrefix(str) {
  return String(str || "")
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .replace(/^[\d\s._-]+/, "")
    .replace(/^(เด็กชาย|เด็กหญิง|นางสาว|ด\.ช\.|ด\.ญ\.|น\.ส\.|นาย|นาง)\s*/i, "")
    .replace(/[_\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function getBatchPhotoUniqueStudents(schoolId) {
  const pool = batchPhotoRole === "school"
    ? (state.ownAthletes?.length ? state.ownAthletes : (state.allAthletes || []))
    : (state.allAthletes?.length ? state.allAthletes : (state.ownAthletes || []));
  const byKey = new Map();
  pool.forEach((a) => {
    if (schoolId && a.schoolId !== schoolId) return;
    const key = normalizeAthleteNameKey(a.fullName);
    if (!key) return;
    const sp = getSport(a.sportId);
    if (!byKey.has(key)) {
      byKey.set(key, {
        key,
        schoolId: a.schoolId,
        fullName: a.fullName,
        stripped: stripThaiNamePrefix(a.fullName),
        hasPhoto: Boolean(a.photoData),
        sports: new Set(sp?.name ? [sp.name] : []),
      });
    } else {
      const entry = byKey.get(key);
      if (a.photoData) entry.hasPhoto = true;
      if (sp?.name) entry.sports.add(sp.name);
    }
  });
  return [...byKey.values()].sort((a, b) => a.fullName.localeCompare(b.fullName, "th"));
}

function autoMatchPhotoFilename(filename, students, usedKeys = new Set()) {
  const available = students.filter((s) => !usedKeys.has(s.key));
  const cleanFull = normalizeAthleteNameKey(String(filename || "").replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[_\-]+/g, " "));
  const cleanStripped = stripThaiNamePrefix(filename);
  if (!cleanStripped) return "";
  const exact = available.find((s) => s.key === cleanFull || s.stripped === cleanStripped);
  if (exact) return exact.key;
  const partials = available.filter((s) =>
    s.stripped && (s.stripped.includes(cleanStripped) || cleanStripped.includes(s.stripped))
  );
  return partials.length === 1 ? partials[0].key : "";
}

function renderBatchPhotoMatchList() {
  const listEl = document.getElementById("batchPhotoMatchList");
  const summaryEl = document.getElementById("batchPhotoSummaryText");
  const saveBtn = document.getElementById("batchPhotoSaveBtn");
  const schoolId = document.getElementById("batchPhotoSchoolSelect")?.value || "";
  if (!listEl) return;

  const students = getBatchPhotoUniqueStudents(schoolId);
  if (!batchPhotoQueue.length) {
    listEl.innerHTML = `<div class="empty-state" style="padding:28px 12px;">กดปุ่ม <strong>📂 เลือกรูปหลายไฟล์พร้อมกัน</strong> ด้านบนเพื่อเริ่มจับคู่รูปกับรายชื่อนักกีฬา${students.length ? ` (พบรายชื่อในโรงเรียนนี้ ${students.length} คน)` : " (ยังไม่มีรายชื่อนักกีฬาในโรงเรียนนี้)"}</div>`;
    if (summaryEl) summaryEl.textContent = "ยังไม่ได้เลือกรูป";
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = "💾 บันทึกรูปที่จับคู่แล้ว (0 คน)";
    }
    return;
  }

  // Track which student keys are already taken by which photo row index
  const takenByKey = new Map();
  batchPhotoQueue.forEach((item, idx) => {
    if (item.matchedKey && !takenByKey.has(item.matchedKey)) {
      takenByKey.set(item.matchedKey, idx);
    }
  });

  listEl.innerHTML = batchPhotoQueue.map((item, idx) => {
    const matched = Boolean(item.matchedKey);
    const optionsHtml = `<option value="">-- เลือกชื่อนักกีฬา --</option>` + students.map((s) => {
      const spTxt = [...s.sports].slice(0, 2).join(", ");
      const takenIdx = takenByKey.get(s.key);
      const isTakenByOther = takenIdx !== undefined && takenIdx !== idx;
      return `<option value="${esc(s.key)}"${isTakenByOther ? " disabled" : ""}>${esc(s.fullName)}${spTxt ? ` (${esc(spTxt)})` : ""}${s.hasPhoto ? " [มีรูปแล้ว]" : ""}${isTakenByOther ? ` — เลือกแล้วในรูปที่ ${takenIdx + 1}` : ""}</option>`;
    }).join("");

    return `
      <div class="batch-photo-row ${matched ? "matched" : "unmatched"}">
        <img src="${item.dataUrl}" alt="${esc(item.filename)}" class="batch-photo-thumb" />
        <div class="batch-photo-meta">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span class="badge" style="font-size:0.72rem;background:#e2e8f0;color:#334155;">รูปที่ ${idx + 1}</span>
            <span class="badge" style="font-size:0.72rem;background:${matched ? "#dcfce7" : "#fef3c7"};color:${matched ? "#166534" : "#92400e"};">
              ${matched ? "✅ จับคู่แล้ว" : "⚠️ ยังไม่จับคู่"}
            </span>
            <span class="batch-photo-filename">${esc(item.filename)}</span>
          </div>
          <select class="select-input batch-photo-select" data-idx="${idx}" aria-label="เลือกชื่อนักกีฬา">
            ${optionsHtml}
          </select>
        </div>
        <button type="button" class="btn btn-outline btn-sm batch-photo-remove-btn" data-idx="${idx}" title="ข้ามรูปนี้">✕ ข้าม</button>
      </div>
    `;
  }).join("");

  listEl.querySelectorAll(".batch-photo-select").forEach((sel) => {
    const idx = Number(sel.dataset.idx);
    if (batchPhotoQueue[idx]) sel.value = batchPhotoQueue[idx].matchedKey || "";
    sel.addEventListener("change", (e) => {
      const val = e.target.value;
      if (val) {
        const dupIdx = batchPhotoQueue.findIndex((x, i) => i !== idx && x.matchedKey === val);
        if (dupIdx !== -1) {
          showToast(`นักกีฬาคนนี้ถูกเลือกไว้แล้วในรูปที่ ${dupIdx + 1}`, "error");
          sel.value = batchPhotoQueue[idx]?.matchedKey || "";
          return;
        }
      }
      if (batchPhotoQueue[idx]) {
        batchPhotoQueue[idx].matchedKey = val;
        renderBatchPhotoMatchList();
      }
    });
  });

  listEl.querySelectorAll(".batch-photo-remove-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.idx);
      batchPhotoQueue.splice(idx, 1);
      renderBatchPhotoMatchList();
    });
  });

  const matchedCnt = batchPhotoQueue.filter((x) => x.matchedKey).length;
  const unmatchedCnt = batchPhotoQueue.length - matchedCnt;
  if (summaryEl) {
    summaryEl.textContent = `เลือกแล้ว ${batchPhotoQueue.length} รูป • จับคู่แล้ว ${matchedCnt} รูป • ยังไม่จับคู่ ${unmatchedCnt} รูป`;
  }
  if (saveBtn) {
    saveBtn.disabled = matchedCnt === 0;
    saveBtn.textContent = `💾 บันทึกรูปที่จับคู่แล้ว (${matchedCnt} คน)`;
  }
}

window.openBatchPhotoMatchModal = (role = "school") => {
  const isAdmin = state.userProfile?.role === "admin";
  if (!isAdmin && state.registrationLocked) {
    return showToast("ปิดรับสมัครแล้ว ไม่สามารถอัปโหลดรูปได้ (กรุณาติดต่อแอดมิน)", "error");
  }
  batchPhotoRole = role;
  batchPhotoQueue = [];
  const modal = document.getElementById("batchPhotoMatchModal");
  const schoolGroup = document.getElementById("batchPhotoSchoolGroup");
  const schoolSel = document.getElementById("batchPhotoSchoolSelect");
  if (!modal || !schoolSel) return;

  if (role === "school") {
    const scId = getActiveSchoolIdForPortal();
    const sc = getSchool(scId);
    schoolSel.innerHTML = `<option value="${scId}">${esc(sc ? sc.name : scId)}</option>`;
    schoolSel.value = scId;
    schoolSel.disabled = true;
    schoolGroup?.classList.add("hidden");
  } else {
    schoolSel.disabled = false;
    schoolGroup?.classList.remove("hidden");
    schoolSel.innerHTML = (state.schools || []).map((s) => `<option value="${s.id}">${esc(s.shortName)} (${esc(s.name)})</option>`).join("");
    const admSc = document.getElementById("admAthSchoolFilter")?.value || "";
    if (admSc && admSc !== "ALL" && state.schools.some((s) => s.id === admSc)) {
      schoolSel.value = admSc;
    }
  }

  renderBatchPhotoMatchList();
  modal.classList.remove("hidden");
};

document.getElementById("schBatchPhotoBtn")?.addEventListener("click", () => openBatchPhotoMatchModal("school"));
document.getElementById("admBatchPhotoBtn")?.addEventListener("click", () => openBatchPhotoMatchModal("admin"));
document.getElementById("batchPhotoCloseBtn")?.addEventListener("click", () => {
  document.getElementById("batchPhotoMatchModal")?.classList.add("hidden");
});
document.getElementById("batchPhotoCancelBtn")?.addEventListener("click", () => {
  document.getElementById("batchPhotoMatchModal")?.classList.add("hidden");
});
document.getElementById("batchPhotoClearAllBtn")?.addEventListener("click", () => {
  batchPhotoQueue = [];
  renderBatchPhotoMatchList();
});
document.getElementById("batchPhotoSchoolSelect")?.addEventListener("change", () => {
  const schoolId = document.getElementById("batchPhotoSchoolSelect")?.value || "";
  const students = getBatchPhotoUniqueStudents(schoolId);
  const usedKeys = new Set();
  batchPhotoQueue.forEach((item) => {
    const key = autoMatchPhotoFilename(item.filename, students, usedKeys);
    item.matchedKey = key;
    if (key) usedKeys.add(key);
  });
  renderBatchPhotoMatchList();
});

document.getElementById("batchPhotoFilesInput")?.addEventListener("change", async (e) => {
  const files = [...(e.target.files || [])];
  e.target.value = "";
  if (!files.length) return;
  const schoolId = document.getElementById("batchPhotoSchoolSelect")?.value || "";
  const students = getBatchPhotoUniqueStudents(schoolId);
  const usedKeys = new Set(batchPhotoQueue.map((x) => x.matchedKey).filter(Boolean));
  const summaryEl = document.getElementById("batchPhotoSummaryText");
  if (summaryEl) summaryEl.textContent = `⏳ กำลังย่อขนาดรูป ${files.length} รูป...`;

  let failCount = 0;
  for (const file of files) {
    try {
      const dataUrl = await compressAthletePhotoFile(file);
      const matchedKey = autoMatchPhotoFilename(file.name, students, usedKeys);
      if (matchedKey) usedKeys.add(matchedKey);
      batchPhotoQueue.push({
        filename: file.name,
        dataUrl,
        matchedKey,
      });
    } catch (_) {
      failCount++;
    }
  }
  renderBatchPhotoMatchList();
  if (failCount > 0) showToast(`อ่านไฟล์รูปไม่สำเร็จ ${failCount} ไฟล์`, "error");
});

document.getElementById("batchPhotoSaveBtn")?.addEventListener("click", async () => {
  const btn = document.getElementById("batchPhotoSaveBtn");
  const schoolId = document.getElementById("batchPhotoSchoolSelect")?.value || "";
  const matchedItems = batchPhotoQueue.filter((x) => x.matchedKey);
  if (!matchedItems.length) return showToast("กรุณาจับคู่ชื่อนักกีฬาอย่างน้อย 1 รูป", "error");

  const students = getBatchPhotoUniqueStudents(schoolId);
  const byKey = new Map(students.map((s) => [s.key, s]));

  await withButtonLoading(btn, "⏳ กำลังบันทึกรูป...", async () => {
    let savedStudents = 0;
    let updatedDocs = 0;
    for (const item of matchedItems) {
      const st = byKey.get(item.matchedKey);
      if (!st) continue;
      updatedDocs += await savePhotoForStudentAcrossSports(st.schoolId, st.fullName, item.dataUrl);
      savedStudents++;
    }
    document.getElementById("batchPhotoMatchModal")?.classList.add("hidden");
    batchPhotoQueue = [];
    showToast(`บันทึกรูปถ่ายสำเร็จ ${savedStudents} คน (อัปเดต ${updatedDocs} รายการกีฬา)`, "success");
  });
});

function isCheckinAthleticsSport(sp) {
  if (!sp) return false;
  const txt = `${sp.name || ""} ${sp.scoreUnit || ""}`.toLowerCase();
  return txt.includes("วิ่ง") || txt.includes("กรีฑา") || txt.includes("วินาที") || txt.includes("พุ่ง") || txt.includes("ขว้าง") || txt.includes("ทุ่ม") || txt.includes("กระโดด");
}

function getCheckinSportQuota(sp) {
  if (!sp) return 10;
  const n = (sp.name || "").toLowerCase();
  if (n.includes("ฟุตบอล")) return 15;
  if (n.includes("วอลเลย์")) return 12;
  if (n.includes("ตะกร้อ") || n.includes("เซปัก")) return 5;
  if (n.includes("เปตอง")) return 4;
  if (n.includes("เทเบิล") || n.includes("ปิงปอง")) return 2;
  if (isCheckinAthleticsSport(sp)) return 10;
  return 10;
}

function getCheckinFontCss(fontKey) {
  switch (fontKey) {
    case "Prompt": return '"Prompt", "Sarabun", sans-serif';
    case "Kanit": return '"Kanit", "Sarabun", sans-serif';
    case "Noto Serif Thai": return '"Noto Serif Thai", "Sarabun", serif';
    default: return '"Sarabun", "Prompt", sans-serif';
  }
}

function loadCheckinPrefs() {
  try {
    return JSON.parse(localStorage.getItem(CHECKIN_PREFS_KEY) || "{}");
  } catch (_) {
    return {};
  }
}

function saveCheckinPrefs() {
  try {
    localStorage.setItem(CHECKIN_PREFS_KEY, JSON.stringify({
      font: document.getElementById("checkinFontSelect")?.value || "Sarabun",
      eventTitle: document.getElementById("checkinEventTitleInput")?.value || CHECKIN_DEFAULT_EVENT,
      instruction: document.getElementById("checkinInstructionInput")?.value || CHECKIN_DEFAULT_INSTRUCTION,
      leftRole: document.getElementById("checkinLeftRoleInput")?.value || "",
      rightRole: document.getElementById("checkinRightRoleInput")?.value || "",
    }));
  } catch (_) {}
}

let checkinPortalRole = "admin";

function populateCheckinMatchesSelect() {
  const sel = document.getElementById("checkinMatchSelect");
  if (!sel) return;
  const sportId = document.getElementById("checkinSportSelect")?.value || "";
  const schoolId = document.getElementById("checkinSchoolSelect")?.value || "";
  const prevVal = sel.value;

  const list = (state.matches || []).filter((m) => {
    if (sportId && m.sportId !== sportId) return false;
    if (checkinPortalRole === "school" && schoolId) {
      if (m.matchType === "TRACK") {
        return (m.lanes || []).some((l) => l.schoolId === schoolId);
      }
      return m.teamAId === schoolId || m.teamBId === schoolId;
    }
    return true;
  });

  sel.innerHTML = `<option value="">-- ใช้ข้อมูลกีฬา / โรงเรียนด้านซ้าย (ไม่ต้องผูกคู่) --</option>` + list.map((m) => {
    const sp = getSport(m.sportId);
    const num = m.matchNo ? `คู่ที่ ${m.matchNo}` : (m.stage || "รายการ");
    const dt = [m.dateStr, m.timeStr].filter(Boolean).join(" ");
    const label = m.matchType === "TRACK"
      ? `${num} • ${sp.name} (${m.stage || "ลู่วิ่ง"}) ${dt ? "• " + dt : ""}`
      : `${num} • ${teamLabel(m, "A")} vs ${teamLabel(m, "B")} ${dt ? "• " + dt : ""}`;
    return `<option value="${m.id}">${esc(label)}</option>`;
  }).join("");

  if (prevVal && [...sel.options].some((o) => o.value === prevVal)) sel.value = prevVal;
}

function applySelectedCheckinMatchInfo() {
  const mId = document.getElementById("checkinMatchSelect")?.value || "";
  const m = (state.matches || []).find((x) => x.id === mId);
  const rvInput = document.getElementById("checkinRoundVenueInput");
  if (!m) return;
  const parts = [m.pool ? `สาย ${m.pool}` : "", m.stage || "", m.venue || "", m.dateStr || "", m.timeStr ? `${m.timeStr} น.` : ""].filter(Boolean);
  if (rvInput) rvInput.value = parts.join(" • ");
  if (checkinPortalRole !== "school" && m.matchType !== "TRACK") {
    const scSel = document.getElementById("checkinSchoolSelect");
    if (scSel && !scSel.value && m.teamAId && state.schools.some((s) => s.id === m.teamAId)) {
      scSel.value = m.teamAId;
    }
  }
}

function getCheckinRosterPool(schoolId, sportId) {
  const all = checkinPortalRole === "school"
    ? (state.ownAthletes?.length ? state.ownAthletes : (state.allAthletes || []))
    : (state.allAthletes?.length ? state.allAthletes : (state.ownAthletes || []));
  return all.filter((a) => {
    if (schoolId && a.schoolId !== schoolId) return false;
    if (sportId && a.sportId !== sportId) return false;
    return true;
  });
}

function getEffectiveCheckinTemplate() {
  const remote = state.checkinTemplate || {};
  const local = loadCheckinPrefs();
  return {
    font: remote.font || local.font || "Sarabun",
    eventTitle: remote.eventTitle || local.eventTitle || CHECKIN_DEFAULT_EVENT,
    instruction: remote.instruction || local.instruction || CHECKIN_DEFAULT_INSTRUCTION,
    leftRole: remote.leftRole || local.leftRole || "",
    rightRole: remote.rightRole || local.rightRole || "",
  };
}

function renderCheckinTeamCardHtml(slotNo, athlete, mode) {
  const isBlank = mode === "blank" || !athlete;
  const showPhoto = mode === "auto" && athlete?.photoData;
  const jerseyTxt = !isBlank && athlete.jerseyNo ? `เบอร์ ${esc(athlete.jerseyNo)}` : "เบอร์ ......";
  const photoBox = showPhoto
    ? `<div class="checkin-photo-frame has-photo"><img src="${athlete.photoData}" alt="${esc(athlete.fullName)}" /></div>`
    : `<div class="checkin-photo-frame"><div>ติดรูปถ่าย<br>1 นิ้ว<br><span style="font-size:8px;">(2.6×3.3 ซม.)</span></div></div>`;

  const fieldsHtml = isBlank
    ? `
      <div style="font-size:10px;color:#333333;margin-bottom:2px;">ชื่อ</div>
      <div class="checkin-blank-line"></div>
      <div class="checkin-blank-line"></div>
      <div style="font-size:10.5px;color:#111111;margin-top:2px;">ชั้น: ........ &nbsp; ตำแหน่ง: ..................</div>
    `
    : `
      <div class="checkin-field-name">${esc(athlete.fullName || "")}</div>
      <div class="checkin-field-meta">
        ชั้น: ${esc(athlete.grade || "-")}
        ${athlete.position ? `<br>ตำแหน่ง: ${esc(athlete.position)}` : ""}
      </div>
    `;

  return `
    <div class="checkin-card">
      <div class="checkin-card-body">
        ${photoBox}
        <div class="checkin-card-fields">
          <div>
            <div class="checkin-card-top">
              <span class="checkin-card-no">คนที่ ${slotNo}</span>
              <span class="checkin-jersey-pill ${isBlank ? "blank" : ""}">${jerseyTxt}</span>
            </div>
            ${fieldsHtml}
          </div>
          <div class="checkin-card-bottom">
            <span style="white-space:nowrap;"><span class="checkin-checkbox"></span>รายงานตัว</span>
            <span class="checkin-card-sig-wrap">ลายเซ็น: <span class="checkin-card-sig-line"></span></span>
          </div>
        </div>
      </div>
    </div>
  `;
}

function buildCheckinPagesHtml() {
  const isAdminMode = checkinPortalRole === "admin";
  const isGuestBlank = checkinPortalRole === "guest_blank";
  const mode = isGuestBlank ? "blank" : (document.getElementById("checkinDataMode")?.value || "auto");
  const sportId = document.getElementById("checkinSportSelect")?.value || "";
  const schoolId = document.getElementById("checkinSchoolSelect")?.value || "";
  const matchId = document.getElementById("checkinMatchSelect")?.value || "";
  const tpl = getEffectiveCheckinTemplate();

  const sp = sportId ? getSport(sportId) : null;
  const sc = schoolId ? getSchool(schoolId) : null;
  const m = matchId ? (state.matches || []).find((x) => x.id === matchId) : null;

  const fontKey = isAdminMode ? (document.getElementById("checkinFontSelect")?.value || tpl.font) : tpl.font;
  const slotCount = isAdminMode
    ? Math.max(1, Math.min(30, Number(document.getElementById("checkinSlotCount")?.value || getCheckinSportQuota(sp))))
    : getCheckinSportQuota(sp);
  const eventTitle = (isAdminMode ? (document.getElementById("checkinEventTitleInput")?.value || tpl.eventTitle) : tpl.eventTitle).trim();
  const coachText = (document.getElementById("checkinCoachTextInput")?.value || "").trim();
  const roundVenue = (document.getElementById("checkinRoundVenueInput")?.value || "").trim();
  const instruction = (isAdminMode ? (document.getElementById("checkinInstructionInput")?.value || tpl.instruction) : tpl.instruction).trim();
  const fontCss = getCheckinFontCss(fontKey);

  const isAthletics = (m && m.matchType === "TRACK") || isCheckinAthleticsSport(sp);
  const leftRoleDefault = isAthletics ? "ครูผู้ฝึกสอน / ผู้ส่งตัวนักกีฬา" : "ครูผู้ฝึกสอน / ผู้ควบคุมทีม";
  const rightRoleDefault = isAthletics ? "เจ้าหน้าที่จุดปล่อยตัว / ผู้รับรายงานตัว" : "ผู้อำนวยการโรงเรียน";
  const leftRole = (isAdminMode
    ? (document.getElementById("checkinLeftRoleInput")?.value || leftRoleDefault)
    : (isAthletics ? leftRoleDefault : (tpl.leftRole || leftRoleDefault))
  ).trim();
  const rightRole = (isAdminMode
    ? (document.getElementById("checkinRightRoleInput")?.value || rightRoleDefault)
    : (isAthletics ? rightRoleDefault : (tpl.rightRole || rightRoleDefault))
  ).trim();

  if (isAthletics) {
    const lanes = m?.lanes?.length
      ? Array.from({ length: Math.max(10, m.lanes.length) }, (_, i) => {
          const ln = m.lanes.find((l) => Number(l.lane) === i + 1) || m.lanes[i];
          const lSc = ln?.schoolId ? getSchool(ln.schoolId) : null;
          return {
            lane: i + 1,
            school: lSc ? lSc.name : (ln?.schoolName || "-"),
            name: mode === "blank" ? "" : (ln?.athleteName || ""),
          };
        })
      : (() => {
          const athList = mode === "blank" ? [] : getCheckinRosterPool(schoolId, sportId);
          return Array.from({ length: slotCount }, (_, i) => {
            const a = athList[i];
            const aSc = a?.schoolId ? getSchool(a.schoolId) : sc;
            return {
              lane: i + 1,
              school: aSc ? aSc.name : (mode === "blank" ? "" : "-"),
              name: a ? a.fullName : "",
            };
          });
        })();

    const sportTitle = sp ? `${sp.name}` : "กรีฑา (ระบุรายการ)";
    const catTitle = sp?.category ? sp.category : "........................................";
    const venueDate = roundVenue || (m ? [m.dateStr, m.timeStr ? `${m.timeStr} น.` : "", m.venue].filter(Boolean).join(" • ") : "..............................................................");

    const rowsHtml = lanes.map((row) => `
      <tr>
        <td style="text-align:center;font-weight:700;">ลู่ ${row.lane}</td>
        <td>${row.school ? esc(row.school) : "&nbsp;"}</td>
        <td style="font-weight:${row.name ? "600" : "400"};color:${row.name ? "#000000" : "#555555"};">${row.name ? esc(row.name) : "(ว่าง / เขียนเติมหน้างาน)"}</td>
        <td style="text-align:center;"><span class="checkin-checkbox"></span>มา</td>
        <td style="text-align:center;"><span class="checkin-checkbox"></span></td>
        <td>&nbsp;</td>
        <td>&nbsp;</td>
        <td>&nbsp;</td>
      </tr>
    `).join("");

    return `
      <div class="checkin-a4-page" style="font-family:${fontCss};">
        <div class="checkin-sheet-header">
          <div class="checkin-sheet-title">ใบรายงานตัวนักกีฬาจุดปล่อยตัว (Call Room — กรีฑา)</div>
          <div class="checkin-sheet-event">${esc(eventTitle)}</div>
        </div>
        <table class="checkin-info-table">
          <tr>
            <td style="width:50%;"><strong>รายการ:</strong> ${esc(sportTitle)} (${esc(catTitle)})</td>
            <td style="width:50%;"><strong>รอบแข่งขัน:</strong> ${esc(m?.stage || "..................................................")}</td>
          </tr>
          <tr>
            <td colspan="2"><strong>วัน / เวลา / สนาม:</strong> ${esc(venueDate)}</td>
          </tr>
        </table>
        <table class="checkin-callroom-table">
          <thead>
            <tr>
              <th style="width:10%;">ลู่วิ่ง</th>
              <th style="width:26%;">โรงเรียน</th>
              <th style="width:24%;">ชื่อ – นามสกุล นักกีฬา</th>
              <th style="width:9%;">รายงานตัว</th>
              <th style="width:6%;">DNS</th>
              <th style="width:8%;">เวลา (วิ)</th>
              <th style="width:7%;">อันดับ</th>
              <th style="width:10%;">ลงชื่อเด็ก</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <div style="margin-top:8px;font-size:11px;color:#111111;">
          <strong>หมายเหตุฟาวล์ / ตัดสิทธิ์:</strong>
          <span class="checkin-checkbox" style="margin-left:8px;"></span>ปกติ (OK)
          <span class="checkin-checkbox" style="margin-left:10px;"></span>ขาดแข่ง (DNS)
          <span class="checkin-checkbox" style="margin-left:10px;"></span>ฟาวล์ปล่อยตัว / ผิดลู่ (DQ) ระบุลู่: ...............
        </div>
        <table class="checkin-sig-table">
          <tr>
            <td>
              <div>ลงชื่อ .................................................... ครูผู้ฝึกสอน</div>
              <div style="margin-top:8px;">(.................................................................)</div>
              <div style="margin-top:2px;color:#111111;">${esc(leftRole)}</div>
            </td>
            <td>
              <div>ลงชื่อ .................................................... เจ้าหน้าที่</div>
              <div style="margin-top:8px;">(.................................................................)</div>
              <div style="margin-top:2px;color:#111111;">${esc(rightRole)}</div>
            </td>
          </tr>
        </table>
      </div>
    `;
  }

  // Team / Individual Photo Card Check-in (2 columns, max 10 per A4 page, 1:1 26x33mm)
  const athletes = mode === "blank" ? [] : getCheckinRosterPool(schoolId, sportId);
  const totalSlots = Math.max(slotCount, athletes.length);
  const perPage = 10;
  const pageCount = Math.max(1, Math.ceil(totalSlots / perPage));

  const schoolHeading = sc ? sc.name : "โรงเรียน..............................................................";
  const sportText = sp ? `${sp.name} (ไม่เกิน ${getCheckinSportQuota(sp)} คน)` : "....................................................";
  const catText = [sp?.category || "........................................", roundVenue].filter(Boolean).join(" • ");
  const coachDisplay = coachText || "........................................................................ (โทร. ..............................)";

  const pages = [];
  for (let p = 0; p < pageCount; p++) {
    const startIdx = p * perPage;
    const endIdx = Math.min(totalSlots, startIdx + perPage);
    const cards = [];
    for (let idx = startIdx; idx < endIdx; idx++) {
      cards.push(renderCheckinTeamCardHtml(idx + 1, athletes[idx] || null, mode));
    }
    const isLast = p === pageCount - 1;
    const pageBadge = pageCount > 1 ? ` (แผ่นที่ ${p + 1}/${pageCount})` : "";
    pages.push(`
      <div class="checkin-a4-page" style="font-family:${fontCss};">
        <div class="checkin-sheet-header">
          <div class="checkin-sheet-title">ใบรายงานตัวนักกีฬา${pageBadge}</div>
          <div class="checkin-sheet-school">${esc(schoolHeading)}</div>
          <div class="checkin-sheet-event">${esc(eventTitle)}</div>
        </div>
        <table class="checkin-info-table">
          <tr>
            <td style="width:46%;"><strong>ชนิดกีฬา:</strong> ${esc(sportText)}</td>
            <td style="width:54%;"><strong>รุ่น / เพศ:</strong> ${esc(catText)}</td>
          </tr>
          <tr>
            <td colspan="2"><strong>ครูผู้ฝึกสอน:</strong> ${esc(coachDisplay)}</td>
          </tr>
        </table>
        <div class="checkin-instruction">${esc(instruction)}</div>
        <div class="checkin-cards-grid">${cards.join("")}</div>
        ${isLast ? `
          <table class="checkin-sig-table">
            <tr>
              <td>
                <div>ลงชื่อ .................................................... ครูผู้ฝึกสอน</div>
                <div style="margin-top:8px;">(.................................................................)</div>
                <div style="margin-top:2px;color:#111111;">${esc(leftRole)}</div>
              </td>
              <td>
                <div>ลงชื่อ .................................................... ผู้รับรอง</div>
                <div style="margin-top:8px;">(.................................................................)</div>
                <div style="margin-top:2px;color:#111111;">${esc(rightRole)}</div>
              </td>
            </tr>
          </table>
        ` : ""}
      </div>
    `);
  }
  return pages.join("");
}

function fitCheckinPreviewScale() {
  const area = document.getElementById("checkinPreviewArea");
  if (!area) return;
  const availW = Math.max(240, area.clientWidth - 20);
  area.querySelectorAll(".checkin-a4-page").forEach((page) => {
    let wrap = page.parentElement;
    if (!wrap || !wrap.classList.contains("checkin-preview-scale-wrap")) {
      wrap = document.createElement("div");
      wrap.className = "checkin-preview-scale-wrap";
      page.parentNode.insertBefore(wrap, page);
      wrap.appendChild(page);
    }
    page.style.transform = "";
    page.style.transformOrigin = "top left";
    page.style.margin = "0";
    const naturalW = page.offsetWidth || 726;
    const naturalH = page.offsetHeight || 1000;
    const scale = availW < naturalW ? Math.max(0.32, availW / naturalW) : 1;
    if (scale < 1) {
      page.style.transform = `scale(${scale})`;
      wrap.style.width = `${Math.round(naturalW * scale)}px`;
      wrap.style.height = `${Math.round(naturalH * scale)}px`;
    } else {
      wrap.style.width = `${naturalW}px`;
      wrap.style.height = "auto";
    }
  });
}

function renderCheckinPreview() {
  const area = document.getElementById("checkinPreviewArea");
  if (!area) return;
  const html = buildCheckinPagesHtml();
  area.innerHTML = html;
  requestAnimationFrame(fitCheckinPreviewScale);

  const isGuestBlank = checkinPortalRole === "guest_blank";
  const mode = isGuestBlank ? "blank" : (document.getElementById("checkinDataMode")?.value || "auto");
  const sportId = document.getElementById("checkinSportSelect")?.value || "";
  const schoolId = document.getElementById("checkinSchoolSelect")?.value || "";
  const sp = sportId ? getSport(sportId) : null;
  const athletes = mode === "blank" ? [] : getCheckinRosterPool(schoolId, sportId);
  const photoCnt = athletes.filter((a) => a.photoData).length;
  const pages = area.querySelectorAll(".checkin-a4-page").length;
  const hint = document.getElementById("checkinSummaryHint");
  if (hint) {
    const quotaTxt = sp ? `โควต้า ${getCheckinSportQuota(sp)} คน` : "";
    hint.textContent = mode === "blank"
      ? `แบบฟอร์มเขียนมือ • ${pages} แผ่น A4 (กรอบรูป 1 นิ้วจริง 2.6×3.3 ซม. • ใช้แบบฟอร์มมาตรฐานจากกองกลาง)`
      : `พบรายชื่อ ${athletes.length} คน (มีรูป ${photoCnt} คน • ไม่มีรูปเว้นกรอบ 1 นิ้วอัตโนมัติ) ${quotaTxt ? "• " + quotaTxt : ""} • จัดหน้า ${pages} แผ่น A4`;
  }
}

function downloadCheckinWordDoc() {
  const fontKey = document.getElementById("checkinFontSelect")?.value || "Sarabun";
  const fontCss = getCheckinFontCss(fontKey);
  const pagesHtml = buildCheckinPagesHtml();
  const wordHtml = `<!DOCTYPE html>
<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
<head>
<meta charset="utf-8" />
<title>ใบรายงานตัวนักกีฬา</title>
<style>
  @page { size: 210mm 297mm; margin: 6mm 8mm; }
  body { font-family: ${fontCss}; color: #000000; margin: 0; font-size: 12px; }
  .checkin-a4-page { page-break-after: always; }
  .checkin-a4-page:last-child { page-break-after: auto; }
  .checkin-sheet-header { text-align: center; border-bottom: 2px solid #000000; padding-bottom: 5px; margin-bottom: 6px; }
  .checkin-sheet-title { font-size: 17px; font-weight: bold; color: #000000; }
  .checkin-sheet-school { font-size: 15px; font-weight: bold; color: #000000; }
  .checkin-sheet-event { font-size: 11px; color: #111111; }
  .checkin-info-table, .checkin-callroom-table, .checkin-sig-table { width: 100%; border-collapse: collapse; margin-bottom: 6px; }
  .checkin-info-table td, .checkin-callroom-table th, .checkin-callroom-table td { border: 1px solid #000000; padding: 4px 6px; font-size: 11px; color: #000000; }
  .checkin-callroom-table th { background: #f3f4f6; text-align: center; }
  .checkin-instruction { font-size: 10.5px; color: #111111; margin-bottom: 6px; }
  .checkin-cards-grid { display: table; width: 100%; }
  .checkin-card { border: 1px solid #000000; padding: 6px; margin-bottom: 6px; display: inline-block; width: 47%; vertical-align: top; margin-right: 1.5%; }
  .checkin-photo-frame { width: 26mm; height: 33mm; border: 1px dashed #333333; text-align: center; font-size: 9px; color: #333333; float: left; margin-right: 6px; }
  .checkin-photo-frame img { width: 26mm; height: 33mm; }
  .checkin-sig-table { margin-top: 10mm; }
  .checkin-sig-table td { width: 50%; text-align: center; border: none; padding-top: 12px; font-size: 11px; }
</style>
</head>
<body>${pagesHtml}</body>
</html>`;
  const blob = new Blob(["\ufeff", wordHtml], { type: "application/msword;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "ใบรายงานตัวนักกีฬา_2569.doc";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

window.openAthleteCheckinModal = (role = "admin") => {
  checkinPortalRole = role;
  ensureCertFontsLoaded();

  const modal = document.getElementById("athleteCheckinPrintModal");
  if (!modal) return;

  const isAdminMode = role === "admin";
  const isSchoolMode = role === "school";
  const isGuestBlank = role === "guest_blank";

  const titleEl = document.getElementById("checkinModalTitle");
  if (titleEl) {
    titleEl.textContent = isGuestBlank
      ? "📝 พิมพ์ใบรายงานตัวเปล่า (แบบเขียนด้วยมือ — A4 มาตรฐาน 1:1)"
      : isSchoolMode
        ? "🖨️ พิมพ์ใบรายงานตัวนักกีฬาของโรงเรียน (A4 มาตรฐาน 1:1)"
        : "🖨️ พิมพ์ใบรายงานตัวนักกีฬา & ตั้งค่าแบบฟอร์มกลาง (A4 มาตรฐาน 1:1)";
  }

  document.getElementById("checkinDataModeGroup")?.classList.toggle("hidden", isGuestBlank);
  document.getElementById("checkinSchoolGroup")?.classList.toggle("hidden", isSchoolMode);
  document.getElementById("checkinMatchGroup")?.classList.toggle("hidden", isGuestBlank);
  document.getElementById("checkinFontGroup")?.classList.toggle("hidden", !isAdminMode);
  document.getElementById("checkinSlotCountGroup")?.classList.toggle("hidden", !isAdminMode);
  document.getElementById("checkinAdminCustomBox")?.classList.toggle("hidden", !isAdminMode);
  document.getElementById("checkinDownloadDocBtn")?.classList.toggle("hidden", !isAdminMode);

  const modeSel = document.getElementById("checkinDataMode");
  if (modeSel) {
    modeSel.value = isGuestBlank ? "blank" : "auto";
  }

  const rvInput = document.getElementById("checkinRoundVenueInput");
  if (rvInput) rvInput.value = "";

  const sportSel = document.getElementById("checkinSportSelect");
  const schoolSel = document.getElementById("checkinSchoolSelect");

  if (sportSel) {
    const sortedSports = sortSportsList(state.sports || []);
    sportSel.innerHTML = `<option value="">-- แบบฟอร์มเปล่าไม่ระบุชนิดกีฬา --</option>`
      + sortedSports.map((s) => `<option value="${s.id}">${esc(s.name)} (${esc(s.category || "")})</option>`).join("");
    if (isSchoolMode) {
      const ownFilter = document.getElementById("ownAthSportFilter")?.value || "";
      if (ownFilter && ownFilter !== "ALL") {
        const matchSp = sortedSports.find((s) => s.name === ownFilter || s.id === ownFilter);
        if (matchSp) sportSel.value = matchSp.id;
      } else if (sortedSports[0]) {
        sportSel.value = sortedSports[0].id;
      }
    } else if (isAdminMode) {
      const admFilter = document.getElementById("admAthSportFilter")?.value || "";
      if (admFilter && admFilter !== "ALL" && sortedSports.some((s) => s.id === admFilter)) {
        sportSel.value = admFilter;
      } else if (sortedSports[0]) {
        sportSel.value = sortedSports[0].id;
      }
    } else if (sortedSports[0]) {
      sportSel.value = sortedSports[0].id;
    }
  }

  if (schoolSel) {
    const activeScId = isSchoolMode ? getActiveSchoolIdForPortal() : "";
    if (isSchoolMode && activeScId) {
      const sc = getSchool(activeScId);
      schoolSel.innerHTML = `<option value="${activeScId}">${esc(sc ? sc.name : activeScId)}</option>`;
      schoolSel.value = activeScId;
      schoolSel.disabled = true;
    } else {
      schoolSel.disabled = false;
      schoolSel.innerHTML = `<option value="">-- ไม่ระบุโรงเรียน (เว้นว่างให้เขียนเอง) --</option>`
        + (state.schools || []).map((s) => {
          const sn = (s.shortName || "").trim();
          const fn = (s.name || "").trim();
          const label = sn && fn && sn !== fn ? `${sn} (${fn})` : (fn || sn || s.id);
          return `<option value="${s.id}">${esc(label)}</option>`;
        }).join("");
      if (isAdminMode) {
        const admSc = document.getElementById("admAthSchoolFilter")?.value || "";
        if (admSc && admSc !== "ALL") schoolSel.value = admSc;
      }
    }
  }

  const sp = sportSel?.value ? getSport(sportSel.value) : null;
  const slotInput = document.getElementById("checkinSlotCount");
  if (slotInput) slotInput.value = getCheckinSportQuota(sp);

  const tpl = getEffectiveCheckinTemplate();
  if (document.getElementById("checkinFontSelect")) {
    document.getElementById("checkinFontSelect").value = tpl.font;
  }
  if (document.getElementById("checkinEventTitleInput")) {
    document.getElementById("checkinEventTitleInput").value = tpl.eventTitle;
  }
  if (document.getElementById("checkinInstructionInput")) {
    document.getElementById("checkinInstructionInput").value = tpl.instruction;
  }
  const isAth = isCheckinAthleticsSport(sp);
  if (document.getElementById("checkinLeftRoleInput")) {
    document.getElementById("checkinLeftRoleInput").value = tpl.leftRole || (isAth ? "ครูผู้ฝึกสอน / ผู้ส่งตัวนักกีฬา" : "ครูผู้ฝึกสอน / ผู้ควบคุมทีม");
  }
  if (document.getElementById("checkinRightRoleInput")) {
    document.getElementById("checkinRightRoleInput").value = tpl.rightRole || (isAth ? "เจ้าหน้าที่จุดปล่อยตัว / ผู้รับรายงานตัว" : "ผู้อำนวยการโรงเรียน");
  }

  populateCheckinMatchesSelect();
  modal.classList.remove("hidden");
  renderCheckinPreview();
};

window.addEventListener("resize", () => {
  const modal = document.getElementById("athleteCheckinPrintModal");
  if (modal && !modal.classList.contains("hidden")) {
    fitCheckinPreviewScale();
  }
});

document.getElementById("schPrintCheckinBtn")?.addEventListener("click", () => openAthleteCheckinModal("school"));
document.getElementById("admPrintCheckinBtn")?.addEventListener("click", () => openAthleteCheckinModal("admin"));
document.getElementById("publicBlankCheckinBtn")?.addEventListener("click", () => openAthleteCheckinModal("guest_blank"));
document.getElementById("checkinSaveGlobalTplBtn")?.addEventListener("click", async () => {
  if (state.userProfile?.role !== "admin") {
    return showToast("เฉพาะแอดมินเท่านั้นที่บันทึกแบบฟอร์มกลางได้", "error");
  }
  const payload = {
    font: document.getElementById("checkinFontSelect")?.value || "Sarabun",
    eventTitle: (document.getElementById("checkinEventTitleInput")?.value || CHECKIN_DEFAULT_EVENT).trim(),
    instruction: (document.getElementById("checkinInstructionInput")?.value || CHECKIN_DEFAULT_INSTRUCTION).trim(),
    leftRole: (document.getElementById("checkinLeftRoleInput")?.value || "ครูผู้ฝึกสอน / ผู้ควบคุมทีม").trim(),
    rightRole: (document.getElementById("checkinRightRoleInput")?.value || "ผู้อำนวยการโรงเรียน").trim(),
    updatedAt: Date.now(),
  };
  try {
    await setDoc(doc(db, "settings", "checkin_template"), payload, { merge: true });
    saveCheckinPrefs();
    logAuditEvent("CHECKIN_TEMPLATE_UPDATE", "settings", "checkin_template", `บันทึกแบบฟอร์มใบรายงานตัวกลาง (ฟอนต์ ${payload.font})`);
    showToast("บันทึกแบบฟอร์มกลางเรียบร้อย ทุกโรงเรียนจะใช้รูปแบบเดียวกันนี้ทันที", "success");
  } catch (err) {
    showToast("บันทึกไม่สำเร็จ: " + err.message, "error");
  }
});
document.getElementById("checkinModalCloseBtn")?.addEventListener("click", () => {
  document.getElementById("athleteCheckinPrintModal")?.classList.add("hidden");
});

document.getElementById("checkinSportSelect")?.addEventListener("change", (e) => {
  const modeSel = document.getElementById("checkinDataMode");
  if (modeSel && checkinPortalRole !== "guest_blank") {
    if (!e.target.value) {
      if (modeSel.value !== "blank") modeSel.dataset.autoBlank = "1";
      modeSel.value = "blank";
    } else if (modeSel.dataset.autoBlank === "1") {
      modeSel.value = "auto";
      delete modeSel.dataset.autoBlank;
    }
  }
  const sp = e.target.value ? getSport(e.target.value) : null;
  const slotInput = document.getElementById("checkinSlotCount");
  if (slotInput) slotInput.value = getCheckinSportQuota(sp);
  const isAth = isCheckinAthleticsSport(sp);
  const leftEl = document.getElementById("checkinLeftRoleInput");
  const rightEl = document.getElementById("checkinRightRoleInput");
  if (leftEl) leftEl.value = isAth ? "ครูผู้ฝึกสอน / ผู้ส่งตัวนักกีฬา" : "ครูผู้ฝึกสอน / ผู้ควบคุมทีม";
  if (rightEl) rightEl.value = isAth ? "เจ้าหน้าที่จุดปล่อยตัว / ผู้รับรายงานตัว" : "ผู้อำนวยการโรงเรียน";
  populateCheckinMatchesSelect();
  renderCheckinPreview();
});

document.getElementById("checkinSchoolSelect")?.addEventListener("change", () => {
  populateCheckinMatchesSelect();
  renderCheckinPreview();
});

document.getElementById("checkinMatchSelect")?.addEventListener("change", () => {
  applySelectedCheckinMatchInfo();
  renderCheckinPreview();
});

[
  "checkinDataMode",
  "checkinFontSelect",
  "checkinSlotCount",
  "checkinEventTitleInput",
  "checkinCoachTextInput",
  "checkinRoundVenueInput",
  "checkinInstructionInput",
  "checkinLeftRoleInput",
  "checkinRightRoleInput",
].forEach((id) => {
  const el = document.getElementById(id);
  el?.addEventListener("change", () => {
    saveCheckinPrefs();
    renderCheckinPreview();
  });
  el?.addEventListener("input", () => {
    saveCheckinPrefs();
    renderCheckinPreview();
  });
});

document.getElementById("checkinPrintBtn")?.addEventListener("click", () => {
  const area = document.getElementById("officialReportPrintArea");
  if (!area) return;
  area.innerHTML = buildCheckinPagesHtml();
  let pageStyle = document.getElementById("checkinPrintPageStyle");
  if (!pageStyle) {
    pageStyle = document.createElement("style");
    pageStyle.id = "checkinPrintPageStyle";
    document.head.appendChild(pageStyle);
  }
  pageStyle.textContent = "@media print { @page { size: A4 portrait; margin: 6mm 8mm; } }";
  document.body.classList.add("printing-official-report", "printing-checkin-report");
  window.print();
});

document.getElementById("checkinDownloadDocBtn")?.addEventListener("click", downloadCheckinWordDoc);

let lightboxAthleteId = "";

window.openAthPhotoLightbox = (id) => {
  const pool = (state.allAthletes?.length ? state.allAthletes : state.ownAthletes) || [];
  const a = pool.find((x) => x.id === id) || (state.ownAthletes || []).find((x) => x.id === id);
  if (!a || !a.photoData) return;
  lightboxAthleteId = a.id;
  const sc = getSchool(a.schoolId);
  const sp = getSport(a.sportId);
  const isAdmin = state.userProfile?.role === "admin";
  const canEdit = isAdmin || !state.registrationLocked;

  const titleEl = document.getElementById("athPhotoLightboxTitle");
  const imgEl = document.getElementById("athPhotoLightboxImg");
  const metaEl = document.getElementById("athPhotoLightboxMeta");
  const actionsEl = document.getElementById("athPhotoLightboxActions");
  if (titleEl) titleEl.textContent = a.fullName || "รูปถ่ายนักกีฬา";
  if (imgEl) imgEl.src = a.photoData;
  if (metaEl) metaEl.textContent = [sc?.shortName || sc?.name, sp?.name, a.grade].filter(Boolean).join(" • ");
  if (actionsEl) actionsEl.classList.toggle("hidden", !canEdit);
  document.getElementById("athPhotoLightboxConfirmBox")?.classList.add("hidden");
  document.getElementById("athPhotoLightboxModal")?.classList.remove("hidden");
};

document.getElementById("athPhotoLightboxCloseBtn")?.addEventListener("click", () => {
  document.getElementById("athPhotoLightboxModal")?.classList.add("hidden");
});

document.getElementById("athPhotoLightboxReplaceBtn")?.addEventListener("click", () => {
  if (!lightboxAthleteId) return;
  document.getElementById("athPhotoLightboxModal")?.classList.add("hidden");
  window.triggerQuickAthletePhoto(lightboxAthleteId);
});

document.getElementById("athPhotoLightboxDeleteBtn")?.addEventListener("click", () => {
  if (!lightboxAthleteId) return;
  const pool = (state.allAthletes?.length ? state.allAthletes : state.ownAthletes) || [];
  const a = pool.find((x) => x.id === lightboxAthleteId) || (state.ownAthletes || []).find((x) => x.id === lightboxAthleteId);
  if (!a) return;
  const sameCount = pool.filter((x) =>
    x.schoolId === a.schoolId && normalizeAthleteNameKey(x.fullName) === normalizeAthleteNameKey(a.fullName)
  ).length;
  const txtEl = document.getElementById("athPhotoLightboxConfirmText");
  if (txtEl) {
    txtEl.textContent = sameCount > 1
      ? `⚠️ ยืนยันลบรูปถ่ายของ "${a.fullName}" ออกจากระบบ? (จะลบครบทั้ง ${sameCount} รายการกีฬาของนักเรียนคนนี้)`
      : `⚠️ ยืนยันลบรูปถ่ายของ "${a.fullName}" ออกจากระบบ?`;
  }
  document.getElementById("athPhotoLightboxActions")?.classList.add("hidden");
  document.getElementById("athPhotoLightboxConfirmBox")?.classList.remove("hidden");
});

document.getElementById("athPhotoLightboxConfirmCancelBtn")?.addEventListener("click", () => {
  document.getElementById("athPhotoLightboxConfirmBox")?.classList.add("hidden");
  document.getElementById("athPhotoLightboxActions")?.classList.remove("hidden");
});

document.getElementById("athPhotoLightboxConfirmOkBtn")?.addEventListener("click", async () => {
  if (!lightboxAthleteId) return;
  const btn = document.getElementById("athPhotoLightboxConfirmOkBtn");
  const pool = (state.allAthletes?.length ? state.allAthletes : state.ownAthletes) || [];
  const a = pool.find((x) => x.id === lightboxAthleteId) || (state.ownAthletes || []).find((x) => x.id === lightboxAthleteId);
  if (!a) return;
  await withButtonLoading(btn, "⏳ กำลังลบ...", async () => {
    try {
      const cnt = await savePhotoForStudentAcrossSports(a.schoolId, a.fullName, "", a.id);
      document.getElementById("athPhotoLightboxConfirmBox")?.classList.add("hidden");
      document.getElementById("athPhotoLightboxModal")?.classList.add("hidden");
      showToast(
        cnt > 1
          ? `ลบรูปถ่ายของ ${a.fullName} เรียบร้อย (อัปเดต ${cnt} รายการกีฬา)`
          : `ลบรูปถ่ายของ ${a.fullName} เรียบร้อย`,
        "success"
      );
    } catch (err) {
      showToast("ลบรูปไม่สำเร็จ: " + (err.message || err), "error");
    }
  });
});

// ==================== ADD MORE SPORTS TO EXISTING ATHLETE ====================
let addMoreSportsTarget = null;
let addMoreSportsExistingIds = new Set();
let addMoreSportsSelectedIds = new Set();

function normalizeAthleteGradeToLevel(grade) {
  const g = String(grade || "").trim();
  if (g.includes("อนุบาล")) return "อนุบาล";
  if (g.includes("ช่วงชั้นที่ 1") || /^ป\.?\s*[1-3]\b/.test(g)) return "ช่วงชั้นที่ 1";
  if (g.includes("ช่วงชั้นที่ 2") || /^ป\.?\s*[4-6]\b/.test(g)) return "ช่วงชั้นที่ 2";
  if (g.includes("ช่วงชั้นที่ 3") || /^ม\.?\s*[1-3]\b/.test(g)) return "ช่วงชั้นที่ 3";
  return "";
}

function renderAddMoreSportsList() {
  const listEl = document.getElementById("addMoreSportsList");
  const hintEl = document.getElementById("addMoreSportsCountHint");
  const saveBtn = document.getElementById("addMoreSportsSaveBtn");
  if (!listEl || !addMoreSportsTarget) return;

  const showAllLevels = Boolean(document.getElementById("addMoreSportsShowAllLevels")?.checked);
  const q = (document.getElementById("addMoreSportsSearch")?.value || "").trim().toLowerCase();
  const athLevel = normalizeAthleteGradeToLevel(addMoreSportsTarget.grade);
  const athGender = normalizeAthleteGenderInput(addMoreSportsTarget.gender || "");

  const candidates = sortSportsList(state.sports || []).filter((sp) => {
    if (addMoreSportsExistingIds.has(sp.id)) return false;
    const isMixed = isMixedAthleteSport(sp);
    const expectedGender = getExpectedAthleteGenderForSport(sp);
    if (!isMixed && athGender && expectedGender && expectedGender !== athGender) return false;
    if (!showAllLevels && athLevel) {
      const spLevel = extractSportLevel(sp.category);
      if (spLevel && spLevel !== athLevel) return false;
    }
    if (q) {
      const hay = `${sp.name || ""} ${sp.category || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!candidates.length) {
    listEl.innerHTML = `<div class="empty-state" style="padding:20px 10px;">ไม่พบชนิดกีฬาเพิ่มเติมที่ตรงเงื่อนไข${!showAllLevels ? " (ลองติ๊ก \"แสดงทุกรุ่น\" เพื่อดูรุ่นอื่น)" : ""}</div>`;
  } else {
    listEl.innerHTML = candidates.map((sp) => {
      const checked = addMoreSportsSelectedIds.has(sp.id);
      return `
        <label class="add-more-sport-item ${checked ? "selected" : ""}">
          <input type="checkbox" class="add-more-sport-chk" value="${esc(sp.id)}" ${checked ? "checked" : ""} />
          <div style="min-width:0;flex:1;">
            <div style="font-weight:700;font-size:0.88rem;">${esc(sp.icon || "🏅")} ${esc(sp.name)}</div>
            <div class="muted" style="font-size:0.78rem;">${esc(sp.category || "")}</div>
          </div>
        </label>
      `;
    }).join("");

    listEl.querySelectorAll(".add-more-sport-chk").forEach((chk) => {
      chk.addEventListener("change", (e) => {
        const sid = e.target.value;
        if (e.target.checked) addMoreSportsSelectedIds.add(sid);
        else addMoreSportsSelectedIds.delete(sid);
        e.target.closest(".add-more-sport-item")?.classList.toggle("selected", e.target.checked);
        updateAddMoreSportsFooter();
      });
    });
  }
  updateAddMoreSportsFooter();
}

function updateAddMoreSportsFooter() {
  const hintEl = document.getElementById("addMoreSportsCountHint");
  const saveBtn = document.getElementById("addMoreSportsSaveBtn");
  const cnt = addMoreSportsSelectedIds.size;
  if (hintEl) hintEl.textContent = `เลือกเพิ่ม ${cnt} ชนิดกีฬา`;
  if (saveBtn) {
    saveBtn.disabled = cnt === 0;
    saveBtn.textContent = `💾 บันทึกเพิ่มกีฬา (${cnt})`;
  }
}

window.openAddMoreSportsModal = (athleteId) => {
  const isAdmin = state.userProfile?.role === "admin";
  if (!isAdmin && state.registrationLocked) {
    return showToast("ปิดรับสมัครแล้ว ไม่สามารถเพิ่มรายชื่อได้ (กรุณาติดต่อแอดมิน)", "error");
  }
  const pool = (isAdmin ? state.allAthletes : state.ownAthletes || []).length
    ? (isAdmin ? state.allAthletes : state.ownAthletes)
    : ((state.allAthletes?.length ? state.allAthletes : state.ownAthletes) || []);
  const a = pool.find((x) => x.id === athleteId)
    || (state.ownAthletes || []).find((x) => x.id === athleteId)
    || (state.allAthletes || []).find((x) => x.id === athleteId);
  if (!a) return;

  addMoreSportsTarget = a;
  addMoreSportsSelectedIds = new Set();
  const nameKey = normalizeAthleteNameKey(a.fullName);
  const siblings = pool.filter((x) => x.schoolId === a.schoolId && normalizeAthleteNameKey(x.fullName) === nameKey);
  addMoreSportsExistingIds = new Set(siblings.map((x) => x.sportId).filter(Boolean));
  const existingPhoto = a.photoData || siblings.find((x) => x.photoData)?.photoData || "";
  addMoreSportsTarget = { ...a, photoData: existingPhoto };

  const existingLabels = [...addMoreSportsExistingIds].map((sid) => {
    const sp = getSport(sid);
    return `${sp.name}${sp.category ? ` (${sp.category})` : ""}`;
  });
  const sc = getSchool(a.schoolId);
  const cardEl = document.getElementById("addMoreSportsStudentCard");
  if (cardEl) {
    cardEl.innerHTML = `
      ${existingPhoto ? `<img src="${existingPhoto}" alt="${esc(a.fullName)}" />` : ""}
      <div style="min-width:0;flex:1;">
        <div><strong>${esc(a.fullName)}</strong> ${a.gender ? `<span class="badge" style="font-size:0.7rem;">${esc(a.gender)}</span>` : ""} <span class="badge badge-info" style="font-size:0.7rem;">${esc(a.grade || "-")}</span></div>
        ${sc ? `<div class="muted" style="font-size:0.76rem;margin-top:2px;">🏫 ${esc(sc.shortName || sc.name)}</div>` : ""}
        <div class="muted" style="font-size:0.75rem;margin-top:3px;">🏅 ลงแล้ว (${existingLabels.length}): ${esc(existingLabels.join(", "))}</div>
      </div>
    `;
  }

  const searchEl = document.getElementById("addMoreSportsSearch");
  const allLvlEl = document.getElementById("addMoreSportsShowAllLevels");
  if (searchEl) searchEl.value = "";
  if (allLvlEl) allLvlEl.checked = false;

  renderAddMoreSportsList();
  document.getElementById("addMoreSportsModal")?.classList.remove("hidden");
};

["addMoreSportsCloseBtn", "addMoreSportsCancelBtn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    document.getElementById("addMoreSportsModal")?.classList.add("hidden");
  });
});

document.getElementById("addMoreSportsSearch")?.addEventListener("input", renderAddMoreSportsList);
document.getElementById("addMoreSportsSearch")?.addEventListener("search", renderAddMoreSportsList);
document.getElementById("addMoreSportsShowAllLevels")?.addEventListener("change", renderAddMoreSportsList);

document.getElementById("addMoreSportsSaveBtn")?.addEventListener("click", async () => {
  if (!addMoreSportsTarget || !addMoreSportsSelectedIds.size) return;
  const btn = document.getElementById("addMoreSportsSaveBtn");
  const selectedList = [...addMoreSportsSelectedIds];
  const a = addMoreSportsTarget;

  await withButtonLoading(btn, "⏳ กำลังบันทึก...", async () => {
    try {
      await Promise.all(selectedList.map((sportId) => addDoc(collection(db, "athletes"), {
        schoolId: a.schoolId,
        sportId,
        fullName: a.fullName,
        gender: a.gender || "",
        grade: a.grade || "",
        jerseyNo: "",
        position: "",
        ...(a.photoData ? { photoData: a.photoData } : {}),
        createdAt: serverTimestamp(),
      })));
      document.getElementById("addMoreSportsModal")?.classList.add("hidden");
      showToast(`เพิ่ม "${a.fullName}" ลงเพิ่มอีก ${selectedList.length} ชนิดกีฬาเรียบร้อย`, "success");
    } catch (err) {
      showToast("เพิ่มกีฬาไม่สำเร็จ: " + (err.message || err), "error");
    }
  });
});

// ==================== PRODUCTION BOOTSTRAP (MODALS A11Y, ERROR BOUNDARY, PWA) ====================
initGlobalModalA11y([
  "staffChatModal",
  "tiebreakerModal",
  "shareQrModal",
  "admCloneScheduleModal",
  "liveSchoolPickerModal",
  "editAthleteModal",
  "subAthleteModal",
  "athSportPickerModal",
  "admBulkScheduleModal",
  "dailyReportModal",
  "admChangePwdModal",
  "refChangePwdModal",
  "athleteCheckinPrintModal",
  "batchPhotoMatchModal",
  "athPhotoLightboxModal",
  "addMoreSportsModal",
  "schoolMedalDetailModal",
]);
initGlobalErrorBoundary((msg) => showToast(msg, "error"));
registerPwaServiceWorker();
