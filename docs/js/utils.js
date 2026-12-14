// ==================== PRODUCTION FRONTEND UTILITIES (ES MODULE) ====================

export function debounce(fn, delay = 180) {
  let timer = null;
  return function debounced(...args) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(this, args), delay);
  };
}

let _xlsxPromise = null;
export function ensureXlsxLoaded() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  if (_xlsxPromise) return _xlsxPromise;
  _xlsxPromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js";
    s.async = true;
    s.onload = () => (window.XLSX ? resolve(window.XLSX) : reject(new Error("XLSX failed to initialize")));
    s.onerror = () => {
      _xlsxPromise = null;
      reject(new Error("ไม่สามารถโหลดไลบรารี Excel ได้ กรุณาตรวจสอบอินเทอร์เน็ต"));
    };
    document.head.appendChild(s);
  });
  return _xlsxPromise;
}

let _certFontsLoaded = false;
export function ensureCertFontsLoaded() {
  if (_certFontsLoaded) return;
  _certFontsLoaded = true;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href =
    "https://fonts.googleapis.com/css2?family=Charm:wght@400;700&family=Kanit:wght@400;600;700;800&family=Noto+Serif+Thai:wght@400;600;700&family=Prompt:wght@400;600;700&family=Sarabun:wght@400;600;700;800&display=swap";
  document.head.appendChild(link);
}

export async function withButtonLoading(btn, loadingLabel, asyncFn) {
  if (!btn) return asyncFn();
  if (btn.dataset.busy === "1") return;
  const origHtml = btn.innerHTML;
  const origDisabled = btn.disabled;
  btn.dataset.busy = "1";
  btn.disabled = true;
  if (loadingLabel) btn.textContent = loadingLabel;
  try {
    return await asyncFn();
  } finally {
    btn.dataset.busy = "0";
    btn.disabled = origDisabled;
    btn.innerHTML = origHtml;
  }
}

export function initGlobalModalA11y(modalIds = []) {
  // Global Escape key handler to close any open modal or popover
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const staffDropdown = document.getElementById("staffMenuPopover");
    if (staffDropdown && !staffDropdown.classList.contains("hidden")) {
      staffDropdown.classList.add("hidden");
      document.getElementById("staffMenuScrim")?.classList.add("hidden");
      document.getElementById("staffMenuToggleBtn")?.setAttribute("aria-expanded", "false");
      document.getElementById("mobileStaffMenuBtn")?.setAttribute("aria-expanded", "false");
      return;
    }
    const notifPop = document.getElementById("notifPopover");
    if (notifPop && !notifPop.classList.contains("hidden")) {
      notifPop.classList.add("hidden");
      document.getElementById("notifBellBtn")?.setAttribute("aria-expanded", "false");
      return;
    }
    for (let i = modalIds.length - 1; i >= 0; i--) {
      const el = document.getElementById(modalIds[i]);
      if (el && !el.classList.contains("hidden")) {
        el.classList.add("hidden");
        return;
      }
    }
  });

  // Backdrop click dismiss for all modals
  modalIds.forEach((id) => {
    const el = document.getElementById(id);
    if (!el || el.dataset.backdropBound === "1") return;
    el.dataset.backdropBound = "1";
    el.addEventListener("click", (e) => {
      if (e.target === el) el.classList.add("hidden");
    });
  });
}

export function initGlobalErrorBoundary(onError) {
  window.addEventListener("error", (ev) => {
    console.error("[SportScore Error]", ev.error || ev.message);
  });
  window.addEventListener("unhandledrejection", (ev) => {
    console.error("[SportScore Unhandled Rejection]", ev.reason);
    const msg = ev.reason?.message || "";
    if (msg && typeof onError === "function" && /permission|network|quota|unavailable/i.test(msg)) {
      onError("เกิดข้อผิดพลาดในการเชื่อมต่อ: " + msg);
    }
  });
}

export function renderSkeletonCards(count = 6) {
  return Array.from({ length: count })
    .map(
      () => `
    <div class="skeleton-card" aria-hidden="true">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <div class="skeleton-line" style="width:52%;height:13px;"></div>
        <div class="skeleton-line" style="width:66px;height:20px;border-radius:999px;"></div>
      </div>
      <div class="skeleton-match-row">
        <div style="display:flex;flex-direction:column;align-items:center;gap:7px;">
          <div class="skeleton-line" style="width:34px;height:34px;border-radius:10px;"></div>
          <div class="skeleton-line" style="width:82%;height:13px;"></div>
        </div>
        <div class="skeleton-line" style="width:72px;height:38px;border-radius:12px;"></div>
        <div style="display:flex;flex-direction:column;align-items:center;gap:7px;">
          <div class="skeleton-line" style="width:34px;height:34px;border-radius:10px;"></div>
          <div class="skeleton-line" style="width:82%;height:13px;"></div>
        </div>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <div class="skeleton-line" style="width:45%;height:12px;"></div>
        <div class="skeleton-line" style="width:24%;height:12px;"></div>
      </div>
    </div>`
    )
    .join("");
}

export function renderSkeletonRows(cols = 6, rows = 5) {
  return Array.from({ length: rows })
    .map(
      () => `
    <tr aria-hidden="true">
      ${Array.from({ length: cols })
        .map(() => `<td><div class="skeleton-line" style="width:80%;height:14px;"></div></td>`)
        .join("")}
    </tr>`
    )
    .join("");
}
