// ==================== PWA SERVICE WORKER REGISTRATION ====================
export function registerPwaServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  if (location.protocol !== "https:" && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
    return;
  }
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("./sw.js?v=20261210b")
      .then((reg) => {
        reg.addEventListener("updatefound", () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener("statechange", () => {
            if (nw.state === "installed" && navigator.serviceWorker.controller) {
              console.info("[PWA] New version cached and ready on next reload.");
            }
          });
        });
      })
      .catch((err) => console.warn("[PWA] SW registration skipped:", err?.message || err));
  });
}
