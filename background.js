
const PROXY_URL = "https://proxy.example.invalid/api/chat";

const SQUEEBO_DEBUG = false;
const dlog = SQUEEBO_DEBUG ? console.log.bind(console, "[Squeebo bg]") : () => {};
const dwarn = SQUEEBO_DEBUG ? console.warn.bind(console, "[Squeebo bg]") : () => {};
const derror = console.error.bind(console, "[Squeebo bg]");

const HAIKU = "claude-haiku-4-5-20251001";
const SONNET = "claude-sonnet-4-6";
const DEFAULT_MAX_PAGES = 10;
const DEFAULT_MAX_DEPTH = 2;
const FETCH_TIMEOUT_MS = 8000;
const PER_PAGE_CHAR_LIMIT = 15000;       
const TOTAL_CONTEXT_CHAR_LIMIT = 75000;
const CRAWL_CONCURRENCY = 5;

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;
  await ensureContentScript(tab.id);
  try { await chrome.tabs.sendMessage(tab.id, { type: "SQUEEBO_TOGGLE" }); }
  catch (e) { console.warn("Squeebo couldn't open here:", e); }
});

function registerContextMenu() {
  try {
    chrome.contextMenus.removeAll(() => {
      try {
        chrome.contextMenus.create({
          id: "squeebo-save-selection",
          title: "Save selection to Squeebo",
          contexts: ["selection"]
        });
      } catch (_) {}
    });
  } catch (_) {}
}
chrome.runtime.onInstalled.addListener(registerContextMenu);
chrome.runtime.onStartup.addListener(registerContextMenu);
registerContextMenu();

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== "squeebo-save-selection") return;
  const plainFallback = (info.selectionText || "").trim();
  if (plainFallback.length < 5) return;

  let text = plainFallback;
  let formatted = "";
  let sourceMeta = null;
  if (tab?.id) {
    try {
      await ensureContentScript(tab.id);
      const resp = await chrome.tabs.sendMessage(tab.id, { type: "SQUEEBO_GET_FORMATTED_SELECTION" });
      if (resp && resp.ok) {
        if (resp.text && resp.text.length >= 5) text = resp.text;
        if (resp.formatted) formatted = resp.formatted;
        if (resp.sourceMeta) sourceMeta = resp.sourceMeta;
      }
    } catch (_) {}
  }

  await addToStash({
    text,
    formatted,
    url: info.pageUrl || tab?.url || "",
    title: tab?.title || "",
    sourceMeta,
    savedAt: Date.now()
  });
  if (tab?.id) {
    chrome.tabs.sendMessage(tab.id, {
      type: "SQUEEBO_STASH_ADDED",
      snippet: text.slice(0, 80)
    }).catch(() => {});
  }
});

const STASH_CAP = 200;
function genStashId() {
  return "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
function normalizeStashKey(s) {
  return String(s || "")
    .replace(/\s+/g, " ")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .trim()
    .toLowerCase();
}
function migrateStashItem(item) {
  const out = { ...item };
  if (!out.id) out.id = genStashId();
  if (!Array.isArray(out.tags)) out.tags = [];
  if (typeof out.pinned !== "boolean") out.pinned = false;
  return out;
}
function pruneStashToCap(items) {
  const pinned = items.filter((x) => x.pinned);
  const unpinned = items.filter((x) => !x.pinned);
  if (unpinned.length <= STASH_CAP) return items;
  unpinned.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  pinned.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  return [...pinned, ...unpinned.slice(0, STASH_CAP)];
}
async function addToStash(item) {
  const newItem = migrateStashItem({
    id: genStashId(),
    tags: [],
    pinned: false,
    ...item
  });
  const { stash = [] } = await chrome.storage.local.get("stash");
  const migrated = stash.map(migrateStashItem);
  const key = normalizeStashKey(newItem.formatted || newItem.text);
  const filtered = migrated.filter((x) => normalizeStashKey(x.formatted || x.text) !== key);
  const updated = pruneStashToCap([newItem, ...filtered]);
  await chrome.storage.local.set({ stash: updated });
  suggestLabelAndTags(newItem.id).catch(() => {});
}

async function suggestLabelAndTags(itemId) {
  const { stash = [], stashAutoTagDisabled = false } = await chrome.storage.local.get(["stash", "stashAutoTagDisabled"]);
  if (stashAutoTagDisabled) return;
  const item = stash.find((x) => x.id === itemId);
  if (!item) return;
  const hasLabel = item.label && item.label.trim().length > 0;
  const hasTags = Array.isArray(item.tags) && item.tags.length > 0;
  if (hasLabel && hasTags) return; 
  const body = (item.text || "").slice(0, 4000);
  if (body.length < 30) return; 

  const sys = [
    "You suggest a short title and tags for a saved text snippet.",
    "Reply ONLY with a single line of compact JSON, no markdown, no commentary.",
    "Schema: {\"label\":\"4 to 7 word title in sentence case\",\"tags\":[\"lowercase\",\"two-or-three\",\"items\"]}",
    "Tags should be short (1-2 words each), lowercase, no leading #.",
    "Pick tags that capture topic + format (e.g. \"recipe\", \"q3-2024\", \"machine-learning\", \"interview-question\").",
    "Avoid generic tags like \"text\", \"note\", \"info\"."
  ].join("\n");

  const resp = await fetch(PROXY_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    redirect: "error",
    body: JSON.stringify({
  message: body
})
  });
  if (!resp.ok) return;
  const text = (json && json.content && json.content[0] && json.content[0].text) || "";
  const cleaned = text.replace(/```json|```/g, "").trim();
  let parsed;
  try { parsed = JSON.parse(cleaned); } catch (_) { return; }
  if (!parsed || typeof parsed !== "object") return;
  const label = String(parsed.label || "").trim().slice(0, 80);
  let tags = Array.isArray(parsed.tags) ? parsed.tags : [];
  tags = tags.map((t) => String(t).trim().toLowerCase().replace(/^#/, "").slice(0, 32))
             .filter((t) => t.length > 0)
             .slice(0, 4);
  const fresh = await chrome.storage.local.get("stash");
  const list = fresh.stash || [];
  const idx = list.findIndex((x) => x.id === itemId);
  if (idx < 0) return;
  if (!list[idx].label && label) list[idx].label = label;
  await chrome.storage.local.set({ stash: list });
}

async function saveRecentPrompt(prompt) {
  const trimmed = (prompt || "").trim();
  if (!trimmed) return;
  const { recentPrompts = [] } = await chrome.storage.local.get("recentPrompts");
  const lower = trimmed.toLowerCase();
  const filtered = recentPrompts.filter((p) => p.toLowerCase() !== lower);
  await chrome.storage.local.set({ recentPrompts: [trimmed, ...filtered].slice(0, 10) });
}

async function ensureContentScript(tabId) {
  try { await chrome.tabs.sendMessage(tabId, { type: "SQUEEBO_PING" }); }
  catch (_) {
    try { await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] }); }
    catch (_) {}
  }
}

const HISTORY_LIMIT = 60;
let pendingHistoryWrite = Promise.resolve();

function changeSearchHistory(msg, sender) {
  const task = pendingHistoryWrite.then(async () => {
    const { searchHistory = [] } = await chrome.storage.local.get("searchHistory");
    let next;
    if (msg.type === "SQUEEBO_HISTORY_ADD") {
      const { question, answer, sources } = msg;
      if (typeof question !== "string" || !question.trim() ||
          typeof answer !== "string" || !answer.trim()) return { ok: false };
      const entry = {
        id: crypto.randomUUID(),
        question: question.trim().slice(0, 2000),
        answer: answer.slice(0, 30000),
        time: Date.now(),
        site: historyHostname(sender.tab?.url),
        followUp: msg.followUp === true,
        sources: Array.isArray(sources) ? sources.slice(0, 12).flatMap((source) => {
          if (!historyHostname(source?.url) || source.url.length > 3000) return [];
          return [{ url: source.url, title: String(source.title || "").slice(0, 300) }];
        }) : []
      };
      next = [entry, ...searchHistory].slice(0, HISTORY_LIMIT);
    } else if (msg.id === null) {
      next = [];
    } else {
      next = searchHistory.filter((entry) => entry.id !== msg.id);
    }
    await chrome.storage.local.set({ searchHistory: next });
    return { ok: true };
  });
  pendingHistoryWrite = task.catch(() => {});
  return task;
}

function historyHostname(value) {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.hostname : "";
  } catch {
    return "";
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === "SQUEEBO_HISTORY_ADD" || msg.type === "SQUEEBO_HISTORY_DELETE") {
    changeSearchHistory(msg, sender).then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === "SQUEEBO_QUERY") {
    handleQuery(msg, sender).then(sendResponse).catch((err) => {
      sendResponse({ ok: false, error: String(err && err.message || err) });
    });
    return true;
  }

  if (msg.type === "SQUEEBO_OPEN_AND_HIGHLIGHT") {
    handleOpenAndHighlight(msg.url, msg.text).catch(() => {});
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === "SQUEEBO_AUTO_LABEL") {
    suggestLabelAndTags(msg.itemId).catch(() => {});
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === "SQUEEBO_FETCH_PAGE") {
    handleFetchPage(msg.url, msg.force, sender.tab?.url).then(sendResponse).catch((err) => {
      sendResponse({ ok: false, error: String(err && err.message || err) });
    });
    return true;
  }
});

const TARGETED_FETCH_CACHE = new Map();
const TARGETED_FETCH_TTL_MS = 30 * 60 * 1000; 

async function handleFetchPage(url, force, tabUrl) {
  if (!url || typeof url !== "string") {
    return { ok: false, error: "No URL provided" };
  }
  let parsedUrl;
  try { parsedUrl = new URL(url); }
  catch (_) { return { ok: false, error: "Invalid URL: " + url }; }
  if (!/^https?:$/.test(parsedUrl.protocol)) {
    return { ok: false, error: "Only http(s) URLs supported — got " + parsedUrl.protocol };
  }

  if (parsedUrl.origin !== safeOrigin(tabUrl)) {
    return { ok: false, error: "Follow-up page must be on the current site." };
  }

  const cached = TARGETED_FETCH_CACHE.get(url);
  if (!force && cached && (Date.now() - cached.fetchedAt) < TARGETED_FETCH_TTL_MS) {
    dlog("Targeted fetch cache HIT:", url, "→", cached.page.text.length, "chars");
    return { ok: true, page: cached.page, fromCache: true };
  }

  dlog("Targeted fetch START:", url);
  const startedAt = Date.now();
  let result = null;
  let networkError = null;
  try {
    result = await fetchAndExtract(url);
  } catch (err) {
    networkError = String(err && err.message || err);
  }
  const elapsedMs = Date.now() - startedAt;
  if (!result) {
    const reason = networkError
      || "Fetch returned no content (timeout, 4xx/5xx, or non-HTML content-type)";
    dwarn("Targeted fetch FAIL:", url, "→", reason, `(${elapsedMs}ms)`);
    return { ok: false, error: reason, elapsedMs };
  }
  dlog(
    "Targeted fetch OK:", url,
    "→ title:", JSON.stringify(result.title),
    "text length:", result.text.length, "chars",
    `(${elapsedMs}ms)`
  );
  const pagePayload = { url: result.url, title: result.title, text: result.text };
  TARGETED_FETCH_CACHE.set(url, { page: pagePayload, fetchedAt: Date.now() });
  return { ok: true, page: pagePayload, elapsedMs, fromCache: false };
}

async function handleOpenAndHighlight(url, text) {
  if (!url || !text) return;
  const source = new URL(url);
  if (!/^(https?|file):$/.test(source.protocol)) return;
  url = source.href;
  const { pendingHighlights = [] } = await chrome.storage.local.get("pendingHighlights");
  const updated = [
    { url, text, savedAt: Date.now() },
    ...pendingHighlights.filter((p) => p.url !== url || p.text !== text)
  ].slice(0, 10);
  await chrome.storage.local.set({ pendingHighlights: updated });
  chrome.tabs.create({ url });
}

async function handleQuery(msg, sender) {
  const settings = await getSettings();
  const tabId = sender?.tab?.id;
  const isFollowUp = !!msg.isFollowUp;

  if (isFollowUp && Array.isArray(msg.messages) && msg.messages.length) {
    saveRecentPrompt(lastUserContent(msg.messages) || "").catch(() => {});
    const model = msg.model || HAIKU;
    postProgress(tabId, { stage: "querying", pageCount: msg.pageCount || 1, model, isFollowUp: true });
    streamFromClaude({
      model, messages: msg.messages, tabId,
      sources: msg.sources || []
    }).catch((err) => {
      chrome.tabs.sendMessage(tabId, { type: "SQUEEBO_STREAM_ERROR", error: String(err && err.message || err) }).catch(() => {});
    });
    return { ok: true, streaming: true };
  }

  const { prompt, scope, attachedDocs } = msg;
  const tab = tabId ? await chrome.tabs.get(tabId) : await getActiveTab();

  const isStashScope = scope === "stash";

  if (!isStashScope && (!tab || !tab.url || !/^(https?|file):/.test(tab.url))) {
    return { ok: false, error: "Squeebo can only search web (http/https) or local file pages." };
  }

  postProgress(tabId, { stage: "starting", scope });

  const effectiveSettings = {
    ...settings,
    maxPages: Number.isFinite(msg.maxPages) ? msg.maxPages : settings.maxPages,
    maxDepth: Number.isFinite(msg.maxDepth) ? msg.maxDepth : settings.maxDepth
  };

  let pages = [];
  if (isStashScope) {
  } else if (scope === "site") {
    pages = await crawlSite(tab, effectiveSettings, tabId);
  } else {
    const snap = await snapshotTab(tab.id, false);
    if (snap?.text.trim()) pages = [snap];
  }

  if (Array.isArray(attachedDocs) && attachedDocs.length) {
    attachedDocs.forEach((d) => {
      const url = d.url || ("attached://" + (d.name || "document"));
      pages.push({
        url,
        title: d.name || "attached document",
        text: smartTruncate(d.text || "", PER_PAGE_CHAR_LIMIT),
        links: []
      });
    });
  }

  if (!pages.length) {
    return { ok: false, error: isStashScope
      ? "Stash is empty — save some snippets first."
      : "Couldn't extract any text from this page or attachments." };
  }

  if (scope === "site" && pages.length > 7) {
    pages = rankPagesByQuery(prompt, pages, 7);
  }

  saveRecentPrompt(prompt).catch(() => {});

  const model = scope === "site" ? SONNET : HAIKU;
  const sources = pages.map((p) => ({ url: p.url, title: p.title }));
  postProgress(tabId, { stage: "querying", pageCount: pages.length, model });

  const docBlocks = pages.map((p, i) =>
    `<page index="${i + 1}" url="${escapeAttr(p.url)}" title="${escapeAttr(p.title)}">\n${p.text}\n</page>`
  ).join("\n\n");
  const firstUserMessage =
    `Here are the page(s) and attached document(s) for this conversation:\n\n${docBlocks}\n\n` +
    `User's question:\n${prompt}`;

  chrome.tabs.sendMessage(tabId, {
    type: "SQUEEBO_STREAM_START",
    sources, model, firstUserMessage, pageCount: pages.length
  }).catch(() => {});

  streamFromClaude({
    model, tabId,
    messages: [{ role: "user", content: firstUserMessage }],
    sources, sendStartMessage: false, pages
  }).catch((err) => {
    chrome.tabs.sendMessage(tabId, { type: "SQUEEBO_STREAM_ERROR", error: String(err && err.message || err) }).catch(() => {});
  });

  return { ok: true, streaming: true };
}

function lastUserContent(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") return messages[i].content || "";
  }
  return "";
}

function postProgress(tabId, payload) {
  if (!tabId) return;
  chrome.tabs.sendMessage(tabId, { type: "SQUEEBO_PROGRESS", ...payload }).catch(() => {});
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function getSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["maxPages", "maxDepth"], (s) => {
      resolve({
        maxPages: Number(s.maxPages) || DEFAULT_MAX_PAGES,
        maxDepth: Number(s.maxDepth) || DEFAULT_MAX_DEPTH
      });
    });
  });
}

async function snapshotTab(tabId, includeLinks = true) {
  try {
    await ensureContentScript(tabId);
    const resp = await chrome.tabs.sendMessage(tabId, { type: "SQUEEBO_SNAPSHOT", includeLinks });
    if (resp && resp.ok) {
      const d = resp.data;
      return { url: d.url, title: d.title, text: smartTruncate(d.text, PER_PAGE_CHAR_LIMIT), links: d.links || [] };
    }
  } catch (_) {}
  return null;
}

const CONTENT_PATH_PATTERNS = [
  /\/recipes?\//i, /\/articles?\//i, /\/posts?\//i, /\/guides?\//i,
  /\/docs?\//i, /\/help\//i, /\/support\//i, /\/products?\//i,
  /\/blog\//i, /\/tutorials?\//i, /\/how-?to\//i, /\/learn\//i,
  /\/news\//i, /\/stories?\//i, /\/topics?\//i, /\/lessons?\//i,
  /\/reviews?\//i, /\/issues?\//i, /\/wiki\//i, /\/kb\//i,
  /\/courses?\//i, /\/episodes?\//i
];
const ANTI_CONTENT_PATTERNS = [
  /\/(about|contact|privacy|terms|cookies?|legal|disclaimer|imprint)(\/|$)/i,
  /\/(login|signin|sign-?in|signup|sign-?up|register|account|profile|settings|preferences)(\/|$)/i,
  /\/(cart|checkout|order|wishlist|favorites)(\/|$)/i,
  /\/(search|tag|tags|author|authors|user|users|admin|category|categories)(\/?$)/i,
  /\/(rss|feed|sitemap|robots|opensearch)(\.|$)/i,
  /\/(advertis|donate|press|careers?|jobs?|investors?|media)(\/|$)/i,
  /\/page\/\d+/i,                  
  /\?page=\d+/i,
  /\.(png|jpe?g|gif|webp|svg|pdf|zip|mp4|mp3|css|js|json|xml)(\?|$)/i
];

function scoreLinkPriority(url, opts) {
  let score = 0;
  let parsed;
  try { parsed = new URL(url); }
  catch (_) { return { score: -100, reason: "invalid url" }; }
  const path = parsed.pathname || "/";
  const reasons = [];

  for (const re of ANTI_CONTENT_PATTERNS) {
    if (re.test(path)) {
      return { score: -100, reason: "anti-pattern: " + re.source.slice(0, 30) };
    }
  }
  if (path === "/" || /^\/index\.html?$/i.test(path)) {
    return { score: -100, reason: "homepage" };
  }

  for (const re of CONTENT_PATH_PATTERNS) {
    if (re.test(path)) { score += 4; reasons.push("content-path"); break; }
  }

  const segments = path.split("/").filter(Boolean);
  if (segments.length > 0) {
    const last = segments[segments.length - 1];
    if (/^[a-z0-9]+(-[a-z0-9]+){2,}$/i.test(last)) {
      score += 3; reasons.push("multi-word-slug");
    } else if (/^[a-z0-9]+(-[a-z0-9]+){1,}$/i.test(last)) {
      score += 1; reasons.push("hyphen-slug");
    }
    if (segments.length >= 2) { score += 1; reasons.push("nested-path"); }
  }

  if (opts && opts.archivePrefix && path.startsWith(opts.archivePrefix)) {
    score += 3; reasons.push("archive-prefix");
  }

  if (parsed.search && parsed.search.length > 1) {
    score -= 1; reasons.push("query-string");
  }

  return { score, reason: reasons.join(",") || "no-signal" };
}

function detectArchivePrefix(links) {
  if (!links || links.length < 5) return null;
  const counts = new Map();
  links.forEach((u) => {
    try {
      const parts = new URL(u).pathname.split("/").filter(Boolean);
      if (parts.length === 0) return;
      const prefix = "/" + parts[0] + "/";
      counts.set(prefix, (counts.get(prefix) || 0) + 1);
    } catch (_) {}
  });
  let best = null, bestCount = 0;
  for (const [prefix, count] of counts) {
    if (count > bestCount && count >= 5) { bestCount = count; best = prefix; }
  }
  if (!best || best === "/") return null;
  return best;
}

function priorityInsert(queue, items) {
  for (const item of items) queue.push(item);
  queue.sort((a, b) => (b.score - a.score) || (a.depth - b.depth));
}

async function crawlSite(seedTab, settings, tabId) {
  const seed = await snapshotTab(seedTab.id);
  if (!seed) return [];
  const origin = new URL(seed.url).origin;
  const seen = new Set([normalizeUrl(seed.url)]);
  const collected = [seed];
  let totalChars = seed.text.length;

  let stats = {
    seedUrl: seed.url,
    seedLinks: (seed.links || []).length,
    sitemapDiscovered: 0,
    discovered: 0,
    fetched: 1,                   
    skippedAntiPattern: 0,
    skippedLowScore: 0,
    skippedDepth: 0,
    skippedSeen: 0,
    skippedFetchFailed: 0,
    archivePrefix: null,
    totalChars: seed.text.length
  };

  const sitemapUrls = await fetchSitemapUrls(origin).catch(() => []);
  const sitemapInOrigin = sitemapUrls
    .filter((u) => safeOrigin(u) === origin)
    .filter((u) => !seen.has(normalizeUrl(u)))
    .slice(0, 30);
  stats.sitemapDiscovered = sitemapInOrigin.length;

  const seedLinksInOrigin = (seed.links || []).filter((u) => safeOrigin(u) === origin);
  const archivePrefix = detectArchivePrefix(seedLinksInOrigin)
    || detectArchivePrefix(sitemapInOrigin);
  stats.archivePrefix = archivePrefix;
  if (archivePrefix) {
    dlog("crawler: Archive prefix detected:", archivePrefix,
                "→ child links under this prefix will be prioritized");
  }

  const queue = [];
  const initialCandidates = [
    ...sitemapInOrigin.map((u) => ({ url: u, source: "sitemap" })),
    ...seedLinksInOrigin.map((u) => ({ url: u, source: "seed-link" }))
  ];
  const initialItems = [];
  for (const cand of initialCandidates) {
    const norm = normalizeUrl(cand.url);
    if (seen.has(norm)) { stats.skippedSeen++; continue; }
    const { score, reason } = scoreLinkPriority(cand.url, { archivePrefix });
    if (score <= -50) {
      stats.skippedAntiPattern++;
      continue;
    }
    stats.discovered++;
    initialItems.push({
      url: cand.url, depth: 1, score, scoreReason: reason, source: cand.source
    });
  }
  priorityInsert(queue, initialItems);

  dlog("crawler: Initial queue built:",
              "seed links:", stats.seedLinks,
              "sitemap:", stats.sitemapDiscovered,
              "after scoring:", queue.length,
              "(skipped anti-pattern:", stats.skippedAntiPattern + ",",
              "seen:", stats.skippedSeen + ")");
  if (queue.length) {
    dlog("crawler: Top 5 by priority:",
                queue.slice(0, 5).map((q) =>
                  `  [${q.score}] ${q.url} (${q.scoreReason})`).join("\n"));
  }

  while (queue.length && collected.length < settings.maxPages) {
    const batch = [];
    while (queue.length && batch.length < CRAWL_CONCURRENCY && collected.length + batch.length < settings.maxPages) {
      const item = queue.shift();
      const norm = normalizeUrl(item.url);
      if (seen.has(norm)) { stats.skippedSeen++; continue; }
      seen.add(norm);
      batch.push(item);
    }
    if (!batch.length) break;
    postProgress(tabId, { stage: "crawling", current: collected.length + 1, max: settings.maxPages, url: batch[0].url });
    const results = await Promise.all(batch.map(({ url }) => fetchAndExtract(url)));
    for (let i = 0; i < results.length; i++) {
      const page = results[i];
      const item = batch[i];
      const depth = item.depth;
      if (!page) {
        stats.skippedFetchFailed++;
        dlog("crawler: Fetch FAILED:", item.url,
                    "(score:", item.score, "reason:", item.scoreReason + ")");
        continue;
      }
      stats.fetched++;
      stats.totalChars += page.text.length;
      dlog("crawler: Fetched:",
                  item.url,
                  "[score", item.score + ",",
                  page.text.length, "chars,",
                  item.scoreReason + "]");
      collected.push(page);
      if (stats.totalChars >= TOTAL_CONTEXT_CHAR_LIMIT) {
        dlog("crawler: Hit context budget (", stats.totalChars, "chars) — stopping");
        queue.length = 0;
        break;
      }
      if (depth < settings.maxDepth) {
        const newItems = [];
        for (const link of (page.links || [])) {
          if (safeOrigin(link) !== origin) continue;
          const n = normalizeUrl(link);
          if (seen.has(n)) { stats.skippedSeen++; continue; }
          const { score, reason } = scoreLinkPriority(link, { archivePrefix });
          if (score <= -50) { stats.skippedAntiPattern++; continue; }
          stats.discovered++;
          newItems.push({ url: link, depth: depth + 1, score, scoreReason: reason, source: "child-link" });
        }
        if (newItems.length) priorityInsert(queue, newItems);
      } else {
        stats.skippedDepth += (page.links || []).length;
      }
    }
  }

  dlog("crawler: DONE",
              "→ fetched:", stats.fetched,
              "of", settings.maxPages, "budget",
              "(discovered:", stats.discovered + ",",
              "skipped anti-pattern:", stats.skippedAntiPattern + ",",
              "skipped low-score: 0,",
              "skipped seen:", stats.skippedSeen + ",",
              "skipped depth-cap:", stats.skippedDepth + ",",
              "fetch failed:", stats.skippedFetchFailed + ")",
              "total chars:", stats.totalChars,
              "archive prefix:", stats.archivePrefix || "none");

  return collected;
}

function safeOrigin(u) { try { return new URL(u).origin; } catch (_) { return null; } }

async function fetchSitemapUrls(origin) {
  const candidates = [
    origin + "/sitemap.xml",
    origin + "/sitemap_index.xml",
    origin + "/sitemap.txt"
  ];
  for (const url of candidates) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
      const resp = await fetch(url, { signal: ctrl.signal, credentials: "omit", redirect: "error" });
      clearTimeout(timer);
      if (!resp.ok) continue;
      const body = await resp.text();
      if (!body) continue;
      if (url.endsWith(".txt")) {
        return body.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 300);
      }
      const locs = Array.from(body.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)).map((m) => m[1]);
      if (!locs.length) continue;
      const sitemapEntries = locs.filter((u) => /sitemap.*\.xml/i.test(u));
      const subSitemaps = sitemapEntries.filter((u) => safeOrigin(u) === origin).slice(0, 3);
      if (sitemapEntries.length === locs.length) {
        const subResults = await Promise.all(subSitemaps.map(async (subUrl) => {
          try {
            const c2 = new AbortController();
            const t2 = setTimeout(() => c2.abort(), FETCH_TIMEOUT_MS);
            const r = await fetch(subUrl, { signal: c2.signal, credentials: "omit", redirect: "error" });
            clearTimeout(t2);
            if (!r.ok) return [];
            const sb = await r.text();
            return Array.from(sb.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)).map((m) => m[1]);
          } catch (_) { return []; }
        }));
        return subResults.flat().slice(0, 300);
      }
      return locs.slice(0, 300);
    } catch (_) {  }
  }
  return [];
}
function normalizeUrl(u) {
  try {
    const x = new URL(u);
    x.hash = "";
    ["utm_source","utm_medium","utm_campaign","utm_term","utm_content","gclid","fbclid"]
      .forEach((k) => x.searchParams.delete(k));
    return x.toString();
  } catch (_) { return u; }
}

async function fetchAndExtract(url) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    const resp = await fetch(url, { signal: ctrl.signal, credentials: "omit", redirect: "error" });
    clearTimeout(timer);
    if (!resp.ok) return null;
    const ct = resp.headers.get("content-type") || "";
    if (!/text\/html|application\/xhtml/i.test(ct)) return null;
    const html = await resp.text();
    return parseHtml(url, html);
  } catch (_) { return null; }
}

function parseHtml(url, html) {
  try {
    if (typeof DOMParser !== "undefined") {
      const doc = new DOMParser().parseFromString(html, "text/html");
      let structured = "";
      try {
        const blocks = doc.querySelectorAll('script[type="application/ld+json"]');
        const parsed = [];
        blocks.forEach((b) => {
          const raw = (b.textContent || "").trim();
          if (!raw || raw.length > 200000) return;
          try {
            const json = JSON.parse(raw);
            const items = Array.isArray(json) ? json : [json];
            items.forEach((it) => {
              if (it && (it["@type"] || it["@graph"])) parsed.push(it);
            });
          } catch (_) {}
        });
        if (parsed.length) {
          structured = parsed.map((it) => JSON.stringify(it, null, 0)).join("\n\n").slice(0, 40000);
        }
      } catch (_) {}
      stripNoise(doc);
      const main = pickReadableRoot(doc);
      let text = (main?.textContent || "").replace(/\s+/g, " ").trim();
      if (structured) text += "\n\n<structured-data>\n" + structured + "\n</structured-data>";
      const title = (doc.querySelector("title")?.textContent || url).trim();
      const origin = new URL(url).origin;
      const links = [];
      doc.querySelectorAll("a[href]").forEach((a) => {
        try {
          const u = new URL(a.getAttribute("href"), url);
          if (u.origin !== origin) return;
          if (!/^https?:$/.test(u.protocol)) return;
          if (/\.(png|jpe?g|gif|webp|svg|pdf|zip|mp4|mp3|css|js|json|xml)(\?|$)/i.test(u.pathname)) return;
          u.hash = "";
          links.push(u.toString());
        } catch (_) {}
      });
      return { url, title, text: smartTruncate(text, PER_PAGE_CHAR_LIMIT), links };
    }
  } catch (_) {}
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  return { url, title: titleMatch ? titleMatch[1].trim() : url, text: smartTruncate(stripped, PER_PAGE_CHAR_LIMIT), links: [] };
}

const NOISE_PATTERNS = /(^|[\s_-])(ad|ads|advert|advertisement|sponsor|share|social|related|comment|cookie|consent|banner|newsletter|subscribe|popup|modal|overlay|sidebar|widget|nav|breadcrumb|footer|header|promo|recommended|trending|sticky)([\s_-]|$)/i;

function stripNoise(root) {
  root.querySelectorAll("script, style, noscript, iframe, svg, canvas, nav, footer, aside, header[role='banner'], [role='navigation'], [role='banner'], [role='complementary'], [aria-hidden='true']")
    .forEach((n) => n.remove());
  root.querySelectorAll("[class], [id]").forEach((n) => {
    const cls = (n.className && typeof n.className === "string") ? n.className : "";
    const id = n.id || "";
    if (NOISE_PATTERNS.test(cls) || NOISE_PATTERNS.test(id)) {
      const txtLen = (n.textContent || "").trim().length;
      if (txtLen < 400) n.remove();
    }
  });
}

function pickReadableRoot(doc) {
  const candidates = new Set();
  doc.querySelectorAll("article, main, [role='main']").forEach((el) => candidates.add(el));
  doc.querySelectorAll("div, section").forEach((el) => {
    if ((el.textContent || "").length >= 600) candidates.add(el);
  });
  if (doc.body) candidates.add(doc.body);

  let best = doc.body || doc.documentElement;
  let bestScore = 0;
  for (const c of candidates) {
    if (!c) continue;
    const text = c.textContent || "";
    if (text.length < 200) continue;
    let linkText = 0;
    c.querySelectorAll("a").forEach((a) => { linkText += (a.textContent || "").length; });
    const linkDensity = text.length > 0 ? linkText / text.length : 1;
    if (linkDensity > 0.65) continue;
    const score = text.length * (1 - linkDensity);
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

function smartTruncate(s, limit) {
  if (!s) return "";
  if (s.length <= limit) return s;
  const marker = "\n\n…[some content omitted to fit length]…\n\n";
  const budget = limit - marker.length * 2;
  const headLen = Math.floor(budget * 0.45);
  const middleLen = Math.floor(budget * 0.25);
  const tailLen = budget - headLen - middleLen;
  const head = s.slice(0, headLen);
  const tail = s.slice(-tailLen);
  const midStart = Math.floor((s.length / 2) - (middleLen / 2));
  const middle = s.slice(midStart, midStart + middleLen);
  return head + marker + middle + marker + tail;
}

async function streamFromClaude({ model, messages, tabId, sources, sendStartMessage, pages }) {
  const system = [
    "You are Squeebo, a friendly squid that helps the user find exactly what they're looking for inside the documents they're reading.",
    "You will be given one or more <page> blocks containing extracted text (web pages and/or attached documents like PDFs and saved highlights), plus the user's question.",
    "Answer ONLY using information from the provided pages. Be direct and specific — pull out exact numbers, ingredients, steps, quotes.",
    "If the answer isn't in the pages, say so plainly — never make things up.",
    "",
    "FORMATTING — IMPORTANT:",
    "- Use Markdown to make answers easy to scan.",
    "- Lead with a one-line direct answer (no heading) when there is one.",
    "- Use **bold** for key facts (numbers, names, quantities, times).",
    "- Use bulleted or numbered lists for ingredients, steps, items.",
    "- Use ## subheadings only when the answer has multiple distinct sections.",
    "- Mention the source title or url when citing across multiple pages.",
    "- No filler, no apologies, no 'Here's what I found:' preamble.",
    "",
    "SOURCE QUOTES — CRITICAL:",
    "Every section of your answer (a paragraph, OR a complete list) must be followed by a markdown blockquote line (`> ...`) containing the EXACT verbatim sentence(s) from the source page that the section draws from. This is REQUIRED, not optional. The blockquote powers a 'jump to source' feature — without it, the user can't see where your answer came from.",
    "",
    "WHERE TO PUT THE QUOTE — read carefully:",
    "- For a numbered or bulleted LIST: place ONE `> ` blockquote AFTER the WHOLE LIST ends. DO NOT put a blockquote after each list item. One quote covers the entire list. Pick the source sentence(s) that most representatively support the items in the list.",
    "- For a PARAGRAPH of prose (not a list): follow that paragraph with one `> ` blockquote.",
    "- For an answer with both paragraphs AND lists, give each paragraph its own quote and each list its own single trailing quote.",
    "- For an answer that is just a one-line direct answer at the top, treat that line as a paragraph and follow it with a quote.",
    "",
    "WHAT THE QUOTE MUST BE:",
    "- 100% verbatim from the source — do not rephrase, do not summarize, do not 'clean up' the language. Copy it character-for-character. The reader needs to be able to find this exact text on the page.",
    "- Keep each quote to one sentence (or two short sentences max). Pick the MOST representative sentence.",
    "- If a single section genuinely needs multiple distinct source sentences, you may stack them as consecutive `> ` lines right after the section — but prefer one if one suffices.",
    "- Even if the user asks you to 'summarize' or 'paraphrase' or 'give me the abstract' — STILL include verbatim source quotes after each section.",
    "",
    "Example for a list answer (note the SINGLE quote at the end, not one per step):",
    "**Ingredients**",
    "- 1 tablespoon vegetable oil",
    "- 2 cloves garlic, minced",
    "- 1 pound shredded cabbage",
    "",
    "**Directions**",
    "1. Heat vegetable oil in a wok over medium heat. Stir in garlic and cook 3 to 5 seconds.",
    "2. Stir in cabbage until coated; cover and cook for 1 minute.",
    "3. Pour in soy sauce; cook and stir another minute.",
    "",
    "> Heat vegetable oil in a wok or large skillet over medium heat. Stir in garlic and cook until it begins to brown, 3 to 5 seconds.",
    "",
    "Example for a paragraph answer:",
    "The article argues that **lithium prices will double by 2027** due to EV demand outpacing mining capacity.",
    "> Analysts at S&P expect lithium prices to climb past $40,000 per ton by Q3 2027 as electric vehicle production accelerates faster than new mines can come online."
  ].join("\n");

  const resp = await fetch(PROXY_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    redirect: "error",
    body: JSON.stringify({
  model,
  max_tokens: 900,
  system,
  stream: false,
  messages
})
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Claude API ${resp.status}: ${errText.slice(0, 300)}`);
  }

  if (sendStartMessage !== false) {
    chrome.tabs.sendMessage(tabId, { type: "SQUEEBO_STREAM_START", sources, model }).catch(() => {});
  }
  const json = await resp.json();
  const fullAnswer = (json.content && json.content[0] && json.content[0].text) || json.reply || "";
  chrome.tabs.sendMessage(tabId, { type: "SQUEEBO_STREAM_CHUNK", text: fullAnswer }).catch(() => {});

  if (pages && pages.length && fullAnswer) {
    try {
      const verifications = validateAnswerQuotes(fullAnswer, pages);
      if (verifications.length) {
        chrome.tabs.sendMessage(tabId, {
          type: "SQUEEBO_QUOTE_VERIFICATION",
          verifications
        }).catch(() => {});
      }
    } catch (_) {}
  }
  chrome.tabs.sendMessage(tabId, { type: "SQUEEBO_STREAM_DONE" }).catch(() => {});
}

function escapeAttr(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

const RANK_STOPWORDS = new Set([
  "the","a","an","and","or","but","is","are","was","were","be","been","being",
  "has","have","had","do","does","did","will","would","could","should","can",
  "may","must","to","of","in","on","at","by","for","with","about","as","it",
  "its","this","that","these","those","i","you","he","she","we","they","them",
  "his","her","their","our","my","your","not","no","so","if","than","then",
  "what","which","who","when","where","why","how","there","here","just","also"
]);
function tokenizeForRank(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\w\s'-]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !RANK_STOPWORDS.has(t));
}
function normalizeForQuoteMatch(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[­​-‏⁠﻿]/g, "") 
    .replace(/[‘’ʼ‚]/g, "'")       
    .replace(/[“”„]/g, '"')
    .replace(/[–—−]/g, "-")             
    .replace(/…/g, "...")
    .replace(/ﬁ/g, "fi").replace(/ﬂ/g, "fl") 
    .replace(/ﬀ/g, "ff").replace(/ﬃ/g, "ffi").replace(/ﬄ/g, "ffl")
    .replace(/\s+/g, " ")
    .trim();
}
function extractQuotesFromMarkdown(md) {
  const out = [];
  const lines = String(md || "").split("\n");
  let cur = null;
  for (const line of lines) {
    const m = line.match(/^>\s?(.*)$/);
    if (m) {
      const piece = m[1]
        .replace(/\*\*([^*\n]+?)\*\*/g, "$1")
        .replace(/(^|[^*])\*([^*\n]+?)\*/g, "$1$2")
        .replace(/`([^`\n]+?)`/g, "$1")
        .trim();
      if (cur === null) cur = piece;
      else cur += " " + piece;
    } else {
      if (cur !== null) { out.push(cur.trim()); cur = null; }
    }
  }
  if (cur !== null) out.push(cur.trim());
  return out.filter((q) => q.length >= 8);
}
function validateAnswerQuotes(answerMd, pages) {
  const quotes = extractQuotesFromMarkdown(answerMd);
  if (!quotes.length) return [];
  const haystack = pages.map((p) => normalizeForQuoteMatch(p.text || "")).join(" \n ");
  return quotes.map((q) => {
    const norm = normalizeForQuoteMatch(q);
    if (norm.length < 8) return { text: q, verified: false, score: 0 };
    if (haystack.includes(norm)) return { text: q, verified: true, score: 1 };
    const words = norm.split(" ").filter((w) => w.length >= 4);
    if (words.length < 3) return { text: q, verified: false, score: 0 };
    let hits = 0;
    for (const w of words) if (haystack.includes(w)) hits++;
    const score = hits / words.length;
    return { text: q, verified: score >= 0.75, score };
  });
}

function rankPagesByQuery(query, pages, topN) {
  if (!pages || pages.length <= topN) return pages;
  const queryTokens = tokenizeForRank(query);
  if (queryTokens.length === 0) return pages.slice(0, topN);
  const docCount = pages.length;
  const docFreq = Object.create(null);
  const pageTokens = pages.map((p) => {
    const tokens = tokenizeForRank((p.text || "") + " " + (p.title || ""));
    const seen = new Set();
    for (const t of tokens) {
      if (!seen.has(t)) { docFreq[t] = (docFreq[t] || 0) + 1; seen.add(t); }
    }
    return tokens;
  });
  const scored = pages.map((page, i) => {
    const tokens = pageTokens[i];
    if (!tokens.length) return { page, score: 0, idx: i };
    const tf = Object.create(null);
    for (const t of tokens) tf[t] = (tf[t] || 0) + 1;
    let score = 0;
    for (const qt of queryTokens) {
      const f = tf[qt];
      if (!f) continue;
      const idf = Math.log(1 + (docCount / (docFreq[qt] || 1)));
      score += (f / tokens.length) * idf;
      if ((page.title || "").toLowerCase().includes(qt)) score += 0.5;
    }
    return { page, score, idx: i };
  });
  const seed = scored[0];
  const rest = scored.slice(1).sort((a, b) => b.score - a.score);
  const top = [seed, ...rest.slice(0, topN - 1)];
  return top.sort((a, b) => a.idx - b.idx).map((s) => s.page);
}
