const $ = (id) => document.getElementById(id);

// ─── Theme system ─────────────────────────────────────────────────────
// Stored in chrome.storage.local under "theme" — "light" | "dark" | "system".
// "system" follows OS prefers-color-scheme. Default is "system" if unset.
function effectiveTheme(pref) {
  if (pref === "light") return "light";
  if (pref === "dark") return "dark";
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch (_) { return "light"; }
}
function applyTheme(pref) {
  const eff = effectiveTheme(pref);
  document.documentElement.setAttribute("data-theme", eff);
  // Update chip active state
  document.querySelectorAll(".theme-chip").forEach((chip) => {
    const active = chip.dataset.theme === pref;
    chip.classList.toggle("active", active);
    chip.setAttribute("aria-pressed", active ? "true" : "false");
  });
}
function loadTheme() {
  return new Promise((resolve) => {
    chrome.storage.local.get("theme", (s) => {
      const pref = s.theme || "system";
      applyTheme(pref);
      resolve(pref);
    });
  });
}
function saveTheme(pref) {
  chrome.storage.local.set({ theme: pref });
  applyTheme(pref);
}

function load() {
  chrome.storage.local.get("defaultScanMode", (s) => {
    // Legacy "quick" preference migrates to "deep" (Quick scan was removed).
    let mode = s.defaultScanMode;
    if (mode === "quick") mode = "deep";
    if (mode !== "page" && mode !== "deep") mode = "page";
    const radio = document.querySelector(`input[name="defaultScanMode"][value="${mode}"]`);
    if (radio) {
      radio.checked = true;
      radio.closest(".mode-card").classList.add("active");
    }
  });
}

function syncCardActive() {
  document.querySelectorAll(".mode-card").forEach((card) => {
    const input = card.querySelector('input[name="defaultScanMode"]');
    card.classList.toggle("active", !!(input && input.checked));
  });
}

function save() {
  const mode = (document.querySelector('input[name="defaultScanMode"]:checked') || {}).value || "page";
  chrome.storage.local.set({ defaultScanMode: mode }, () => {
    const saved = $("saved");
    saved.classList.add("show");
    setTimeout(() => saved.classList.remove("show"), 1400);
  });
  // Notify any open content script tabs that the default changed
  try {
    chrome.tabs.query({}, (tabs) => {
      tabs.forEach((t) => {
        if (!t.id) return;
        chrome.tabs.sendMessage(t.id, { type: "SQUEEBO_DEFAULT_MODE_CHANGED", mode }).catch(() => {});
      });
    });
  } catch (_) {}
}

document.addEventListener("DOMContentLoaded", () => {
  // Apply theme FIRST to avoid a flash of light-mode on dark-preference users
  loadTheme();
  load();
  document.querySelectorAll('input[name="defaultScanMode"]').forEach((r) => {
    r.addEventListener("change", syncCardActive);
  });
  document.querySelectorAll(".theme-chip").forEach((chip) => {
    chip.addEventListener("click", () => saveTheme(chip.dataset.theme));
  });
  $("saveBtn").addEventListener("click", save);
  // React to OS theme changes when user is on "system"
  try {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      chrome.storage.local.get("theme", (s) => {
        if (!s.theme || s.theme === "system") applyTheme("system");
      });
    });
  } catch (_) {}
});
