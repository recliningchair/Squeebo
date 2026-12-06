
(function () {
  if (window.__squeeboInstalled) return;
  window.__squeeboInstalled = true;

  const VERSION = "v0.9.9";
  const STORAGE_KEY = "__squeebo_pos";
  const STREAM_RENDER_INTERVAL_MS = 75;
  const HL_STYLE = "background:#FFE066;color:#1A1A1A;padding:0 2px;border-radius:3px;box-shadow:0 0 0 2px rgba(255,224,102,0.4);";

  const SQUEEBO_DEBUG = false;
  const dlog = SQUEEBO_DEBUG ? console.log.bind(console, "[Squeebo]") : () => {};
  const dwarn = SQUEEBO_DEBUG ? console.warn.bind(console, "[Squeebo]") : () => {};
  const derror = console.error.bind(console, "[Squeebo]");

  let host = null, shadow = null, ui = null;
  let state = "hidden";          
  let lastAnswer = "";
  let lastSources = [];
  let lastQuestion = "";
  let attachedDocs = [];
  let pdfjsCache = null;
  let answerQuestion = "";
  let historyEntries = [];
  let historyEntryId = null;
  let historyRevision = 0;
  let historyWrite = null;
  const historyDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  let stashCache = [];
  let stashOpen = false;
  let modalSelection = "";
  let activeFlashcard = -1;

  const STASH_CAP = 200;            
  const UNDO_MS = 6000;             
  let stashSearch = "";             
  let stashSort = "newest";         
  let stashTagFilter = "";          
  let selectedStashIds = new Set(); 
  let pendingClear = false;         
  let pendingRemovals = new Map();  
  let stashFocusIdx = -1;           
  let lastSelectedIdx = -1;         
  let autoStashOnDone = false;      
  let nextScopeOverride = null;     
  const SCAN_MODES = {
    page: {
      id: "page",
      label: "This page",
      description: "Search the page you’re reading.",
      scope: "page",
      maxPages: 1,
      maxDepth: 0,
      estimatedSeconds: 3,
      icon: "📄"
    },
    deep: {
      id: "deep",
      label: "Whole site",
      description: "Search related pages on this site. Takes longer.",
      scope: "site",
      maxPages: 15,
      maxDepth: 2,
      estimatedSeconds: 20,
      icon: "🌐"
    }
  };
  const DEFAULT_SCAN_MODE = "page";
  let scanMode = DEFAULT_SCAN_MODE;    
  let relatedStashCache = [];       
  let includeRelatedStash = false;  
  let relatedStashTimer = 0;

  let conversationMessages = [];
  let conversationSources = [];
  let conversationModel = "";
  let conversationPageCount = 0;
  let conversationTurnIndex = 0;

  let pendingText = "", visibleText = "";
  let streamRenderTimer = 0;
  let quoteVerifications = [];

  let scanMemory = null;
  try { sessionStorage.removeItem("__squeebo_scan_memory_v1"); } catch (_) {}

  function extractSnippetsBySource(answerMd, sources) {
    const byUrl = new Map();
    sources.forEach((s) => byUrl.set(s.url, []));
    if (!answerMd || !sources.length) return byUrl;
    const quotes = String(answerMd).match(/^>\s?(.+)$/gm) || [];
    if (!quotes.length) return byUrl;
    const cleaned = quotes.map((q) => q.replace(/^>\s?/, "").trim()).filter(Boolean);
    cleaned.forEach((q) => {
      let target = sources[0] && sources[0].url;
      let bestScore = 0;
      sources.forEach((s) => {
        const title = (s.title || "").toLowerCase();
        if (!title) return;
        const qTokens = q.toLowerCase().split(/\s+/);
        const tTokens = title.split(/\s+/);
        const overlap = qTokens.filter((t) => t.length > 3 && tTokens.includes(t)).length;
        if (overlap > bestScore) { bestScore = overlap; target = s.url; }
      });
      if (!byUrl.has(target)) byUrl.set(target, []);
      byUrl.get(target).push(q.slice(0, 280));
    });
    return byUrl;
  }
  function recordScanMemory({ query, sources, model, pageCount, answerMd }) {
    if (!Array.isArray(sources) || sources.length === 0) return;
    const snippetsByUrl = extractSnippetsBySource(answerMd, sources);
    const pages = sources.map((s) => ({
      url: s.url,
      title: s.title || s.url,
      snippets: snippetsByUrl.get(s.url) || []
    }));
    scanMemory = {
      origin: location.origin,
      query: query || "",
      scannedAt: Date.now(),
      pageCount: pageCount || sources.length,
      model: model || "",
      pages
    };
  }
  function hasScanMemory() {
    return !!(scanMemory && scanMemory.pages && scanMemory.pages.length);
  }

  const SQUEEBO_STOPWORDS = new Set([
    "the","a","an","of","to","for","in","on","at","is","are","was","were","be",
    "and","or","but","so","as","by","with","from","this","that","these","those",
    "it","its","my","your","our","their","his","her","what","which","how","when",
    "where","why","who","tell","me","please","about","one","do","does","did",
    "can","will","would","should","could","there","here","you","i","we","they",
    "have","has","had","more","most","any","all","some","just","like","really"
  ]);
  function squeeboTokens(s) {
    return String(s || "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((t) => t.length > 2 && !SQUEEBO_STOPWORDS.has(t));
  }
  const SQUEEBO_DETAIL_RE = /\b(ingredients?|recipe|instructions?|directions?|steps?|method|how\s+to|how\s+do|how\s+much|how\s+many|how\s+long|what(?:'s|\s+is|\s+are)?\s+(?:in|the)|list|all\s+(?:of|the)|full|complete|every|each|specs?|specifications?|features?|price|cost|hours|address|contact|nutrition|calories|servings?|times?|details?|describe|explain|show\s+me|give\s+me)\b/i;
  function looksLikeDetailQuestion(q) {
    return SQUEEBO_DETAIL_RE.test(String(q || ""));
  }
  function scoreTextAgainstScanPages(text, pages, threshold) {
    const queryTokens = new Set(squeeboTokens(text));
    if (!queryTokens.size) return null;
    let best = null;
    let bestScore = 0;
    pages.forEach((p) => {
      const titleTokens = squeeboTokens(p.title);
      if (!titleTokens.length) return;
      let hits = 0;
      titleTokens.forEach((t) => { if (queryTokens.has(t)) hits++; });
      try {
        const slug = new URL(p.url).pathname.toLowerCase();
        squeeboTokens(slug.replace(/[\/_-]/g, " ")).forEach((t) => {
          if (queryTokens.has(t) && !titleTokens.includes(t)) hits += 0.5;
        });
      } catch (_) {}
      const normalized = hits / Math.max(2, titleTokens.length);
      if (normalized > bestScore && hits >= 1) {
        bestScore = normalized;
        best = { page: p, score: normalized, hits };
      }
    });
    if (!best || best.score < threshold) return null;
    return best;
  }
  function detectTargetPageForFollowUp(currentQuery) {
    if (!hasScanMemory()) return null;
    const pages = scanMemory.pages;
    const direct = scoreTextAgainstScanPages(currentQuery, pages, 0.4);
    if (direct) return { ...direct, reason: "current-query" };
    for (let i = conversationMessages.length - 1; i > 0; i--) {
      const m = conversationMessages[i];
      if (!m || !m.content) continue;
      const snippet = String(m.content).slice(0, 2000);
      const hit = scoreTextAgainstScanPages(snippet, pages, 0.4);
      if (hit) return { ...hit, reason: "context-turn-" + i + "-" + m.role };
    }
    return null;
  }
  function getCachedFetchedPage(url) {
    if (!scanMemory || !scanMemory.fetchedPages) return null;
    return scanMemory.fetchedPages[url] || null;
  }
  const SQUEEBO_FETCHED_PAGES_CAP = 8;
  function setCachedFetchedPage(url, page) {
    if (!scanMemory) return;
    if (!scanMemory.fetchedPages) scanMemory.fetchedPages = {};
    scanMemory.fetchedPages[url] = { ...page, fetchedAt: Date.now() };
    const entries = Object.entries(scanMemory.fetchedPages);
    if (entries.length > SQUEEBO_FETCHED_PAGES_CAP) {
      entries.sort((a, b) => (b[1].fetchedAt || 0) - (a[1].fetchedAt || 0));
      scanMemory.fetchedPages = {};
      entries.slice(0, SQUEEBO_FETCHED_PAGES_CAP)
        .forEach(([k, v]) => { scanMemory.fetchedPages[k] = v; });
    }
  }
  async function fetchTargetPage(url) {
    const cached = getCachedFetchedPage(url);
    if (cached && (Date.now() - cached.fetchedAt) < 30 * 60 * 1000) {
      dlog("Targeted fetch — content-side cache HIT:", url,
                  "→", cached.text.length, "chars");
      return { ok: true, page: cached, fromCache: true };
    }
    dlog("Requesting targeted fetch from background:", url);
    try {
      const resp = await chrome.runtime.sendMessage({ type: "SQUEEBO_FETCH_PAGE", url });
      if (!resp) {
        return { ok: false, error: "No response from extension service worker" };
      }
      if (resp.ok && resp.page) {
        setCachedFetchedPage(resp.page.url || url, resp.page);
      }
      return resp;
    } catch (err) {
      const msg = String(err && err.message || err);
      derror("Targeted fetch transport error:", msg);
      return { ok: false, error: msg };
    }
  }

  let lastHighlights = [];

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;
    switch (msg.type) {
      case "SQUEEBO_PING": sendResponse({ ok: true }); return;
      case "SQUEEBO_TOGGLE": toggle(); sendResponse({ ok: true }); return;
      case "SQUEEBO_SNAPSHOT":
        snapshot(msg.includeLinks !== false)
          .then((data) => sendResponse({ ok: true, data }))
          .catch((e) => sendResponse({ ok: false, error: String(e) }));
        return true;
      case "SQUEEBO_PROGRESS":     if (ui) renderProgress(msg);              return;
      case "SQUEEBO_STREAM_START": if (ui) onStreamStart(msg);                return;
      case "SQUEEBO_STREAM_CHUNK": if (ui) onStreamChunk(msg.text);          return;
      case "SQUEEBO_STREAM_DONE":  if (ui) onStreamDone();                    return;
      case "SQUEEBO_QUOTE_VERIFICATION":
        if (ui && queryInFlight) quoteVerifications = msg.verifications || [];
        return;
      case "SQUEEBO_DEFAULT_MODE_CHANGED":
        {
          let nextMode = msg.mode === "quick" ? "deep" : msg.mode;
          if (nextMode && SCAN_MODES[nextMode]) {
            scanMode = nextMode;
            try { localStorage.setItem("__squeebo_scan_mode", scanMode); } catch (_) {}
            if (ui) renderScanModeButtons();
          }
        }
        return;
      case "SQUEEBO_STREAM_ERROR": if (ui) showError(msg.error);              return;
      case "SQUEEBO_STASH_ADDED":  flashSavedToast(msg.snippet); bumpEdgeTab(); return;
      case "SQUEEBO_GET_FORMATTED_SELECTION":
        try { sendResponse({ ok: true, ...captureFormattedSelection() }); }
        catch (e) { sendResponse({ ok: false, error: String(e) }); }
        return true;
    }
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.searchHistory) {
      historyRevision++;
      historyEntries = changes.searchHistory.newValue || [];
      if (ui?.history.open) renderHistory();
    }
    if (changes.stash) {
      const incoming = changes.stash.newValue || [];
      const { items, changed } = migrateStashItems(incoming);
      stashCache = items;
      for (const id of pendingRemovals.keys()) {
        if (!items.some((x) => x.id === id)) {
          const p = pendingRemovals.get(id);
          if (p && p.timer) clearTimeout(p.timer);
          if (p && p.toastEl && p.toastEl.parentNode) p.toastEl.parentNode.removeChild(p.toastEl);
          pendingRemovals.delete(id);
        }
      }
      if (ui) { renderStashBadge(); renderStash(); }
      if (changed) {
        chrome.storage.local.set({ stash: items }).catch(() => {});
      }
    }
  });

  checkPendingHighlights();
  async function checkPendingHighlights() {
    try {
      const { pendingHighlights = [] } = await chrome.storage.local.get("pendingHighlights");
      if (!pendingHighlights.length) return;
      const matching = pendingHighlights.find((p) => sameLocation(p.url, location.href));
      if (!matching) return;
      setTimeout(() => {
        if (!host) mount();
        if (state === "hidden") setState("mini");
        clearHighlights();
        let count = findAllPhrasesOnPage(matching.text);
        if (count === 0) {
          count = highlightTextOnPage([matching.text]);
          if (count > 0) {
            const noisy = lastHighlights.filter(isInsideNoiseArea);
            const clean = lastHighlights.filter((m) => !isInsideNoiseArea(m));
            if (clean.length > 0 && noisy.length > 0) pruneNoiseAreaHighlights();
          }
        }
        if (count > 0 && lastHighlights[0]) {
          const block = applyBlockHighlight(lastHighlights);
          if (block) scrollBlockIntoCenter(block);
          else lastHighlights[0].scrollIntoView({ behavior: "smooth", block: "center" });
          flashSavedToast(`Found ${lastHighlights.length} match${lastHighlights.length === 1 ? "" : "es"} from your list`);
        } else {
          flashSavedToast(`Couldn't find that passage here`);
        }
      }, 1200);
      const remaining = pendingHighlights.filter((p) => p !== matching);
      await chrome.storage.local.set({ pendingHighlights: remaining });
    } catch (_) {}
  }

  function sameLocation(a, b) {
    try {
      const ua = new URL(a); const ub = new URL(b);
      ua.hash = ""; ub.hash = "";
      return ua.toString() === ub.toString();
    } catch (_) { return false; }
  }

  const NOISE_SELECTORS = [
    "script", "style", "noscript", "iframe", "svg", "canvas",
    "nav", "footer", "header[role='banner']", "aside",
    "form",                              
    "dialog", "[aria-modal='true']",     
    "[role='navigation']", "[role='banner']", "[role='complementary']",
    "[role='dialog']", "[role='alertdialog']",
    "[aria-hidden='true']",
    "[data-ad]", "[data-ads]", "[data-advertisement]",
    "[id^='ad-']", "[class^='ad-']",
    "[data-testid*='ad' i]",
    "#squeebo-host"
  ];
  const NOISE_PATTERNS = /(^|[\s_-])(ad|ads|advert|advertisement|sponsor|share|social|related|comment|cookie|consent|banner|newsletter|subscribe|popup|modal|overlay|sidebar|widget|breadcrumb|promo|recommended|trending|sticky|signup|sign-up|paywall|gdpr|disclaimer)([\s_-]|$)/i;

  function scrubNoiseClasses(root) {
    root.querySelectorAll("[class], [id]").forEach((n) => {
      const cls = (n.className && typeof n.className === "string") ? n.className : "";
      const id = n.id || "";
      if (!NOISE_PATTERNS.test(cls) && !NOISE_PATTERNS.test(id)) return;
      const txtLen = (n.textContent || "").trim().length;
      if (txtLen < 400) {
        try { n.remove(); } catch (_) {}
      }
    });
  }

  function pickReadableRoot(root) {
    const candidates = new Set();
    root.querySelectorAll("article, main, [role='main']").forEach((el) => candidates.add(el));
    root.querySelectorAll("div, section").forEach((el) => {
      if ((el.textContent || "").length >= 600) candidates.add(el);
    });
    candidates.add(root);
    let best = root;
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

  async function snapshot(includeLinks) {
    const sourceRoot = document.body || document.documentElement;
    const clone = sourceRoot.cloneNode(true);
    NOISE_SELECTORS.forEach((sel) => clone.querySelectorAll(sel).forEach((n) => n.remove()));
    scrubNoiseClasses(clone);
    const main = pickReadableRoot(clone);
    let text = (main.innerText || main.textContent || "")
      .replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();

    try {
      const shadowChunks = [];
      const all = document.body ? document.body.querySelectorAll("*") : [];
      for (const el of all) {
        if (el.id === "squeebo-host") continue;
        const root = el.shadowRoot;
        if (root && root.mode === "open") {
          const shadowClone = document.createElement("div");
          for (const child of root.childNodes) {
            shadowClone.appendChild(child.cloneNode(true));
          }
          NOISE_SELECTORS.forEach((sel) => shadowClone.querySelectorAll(sel).forEach((n) => n.remove()));
          const shadowText = (shadowClone.innerText || shadowClone.textContent || "")
            .replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
          if (shadowText.length > 50) shadowChunks.push(shadowText);
        }
      }
      if (shadowChunks.length) {
        const seen = new Set();
        const uniq = shadowChunks.filter((s) => {
          const key = s.slice(0, 200);
          if (seen.has(key)) return false;
          seen.add(key); return true;
        });
        text += "\n\n" + uniq.join("\n\n");
      }
    } catch (_) {}

    try {
      const blocks = document.querySelectorAll('script[type="application/ld+json"]');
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
        const schemaText = parsed
          .map((it) => JSON.stringify(it, null, 0))
          .join("\n\n")
          .slice(0, 40000); 
        text += "\n\n<structured-data>\n" + schemaText + "\n</structured-data>";
      }
    } catch (_) {}

    const og = document.querySelector("meta[property='og:title']");
    const title = (og && og.content) || (document.querySelector("h1")?.innerText) || document.title || location.href;
    if (!includeLinks) return { url: location.href, title: title.trim(), text, links: [] };

    const origin = location.origin;
    const links = new Set();
    document.querySelectorAll("a[href]").forEach((a) => {
      try {
        const u = new URL(a.getAttribute("href"), location.href);
        if (u.origin !== origin) return;
        if (!/^https?:$/.test(u.protocol)) return;
        u.hash = "";
        if (/\.(png|jpe?g|gif|webp|svg|pdf|zip|mp4|mp3|css|js|json|xml)(\?|$)/i.test(u.pathname)) return;
        links.add(u.toString());
      } catch (_) {}
    });
    return { url: location.href, title: title.trim(), text, links: Array.from(links) };
  }

  function captureFormattedSelection() {
    let sel = null;
    let range = null;
    let isShadowSelection = false;
    if (shadow && typeof shadow.getSelection === "function") {
      try {
        const ssel = shadow.getSelection();
        if (ssel && ssel.rangeCount > 0 && ssel.toString().trim()) {
          sel = ssel;
          range = ssel.getRangeAt(0);
          isShadowSelection = true;
        }
      } catch (_) {}
    }
    if (!sel) {
      const wsel = window.getSelection();
      if (wsel && wsel.rangeCount > 0 && wsel.toString().trim()) {
        sel = wsel;
        range = wsel.getRangeAt(0);
      }
    }
    if (!sel || !range) return { text: "", formatted: "" };
    const frag = range.cloneContents();
    const wrapper = document.createElement("div");
    wrapper.appendChild(frag);
    const text = sel.toString().replace(/[ \t]+/g, " ").trim();
    const formatted = htmlNodeToMarkdown(wrapper).trim();

    let sourceMeta = null;
    if (!isShadowSelection) {
      try {
        sourceMeta = captureSourceMetadata(range);
      } catch (_) {}
    }
    return { text, formatted, sourceMeta };
  }

  function captureSourceMetadata(range) {
    const startEl = (range.startContainer.nodeType === 3)
      ? range.startContainer.parentElement
      : range.startContainer;
    const endEl = (range.endContainer.nodeType === 3)
      ? range.endContainer.parentElement
      : range.endContainer;
    const ancestor = range.commonAncestorContainer.nodeType === 3
      ? range.commonAncestorContainer.parentElement
      : range.commonAncestorContainer;
    if (!ancestor || ancestor === document.body) {
      return { nearbyHeading: findNearbyHeading(startEl) };
    }

    let blockEl = ancestor;
    while (blockEl && blockEl !== document.body) {
      const tag = blockEl.tagName;
      if (tag && (SQUEEBO_BLOCK_TAGS_LEAF.has(tag) || SQUEEBO_BLOCK_TAGS_CONTAINER.has(tag))) break;
      blockEl = blockEl.parentElement;
    }
    let blockType = "unknown";
    if (blockEl && blockEl.tagName) {
      const t = blockEl.tagName;
      if (t === "P") blockType = "paragraph";
      else if (t === "LI") blockType = "list-item";
      else if (t === "UL" || t === "OL") blockType = "list";
      else if (t === "DL" || t === "DT" || t === "DD") blockType = "definition";
      else if (t === "BLOCKQUOTE") blockType = "blockquote";
      else if (t === "TR") blockType = "table-row";
      else if (t === "TABLE") blockType = "table";
      else if (/^H[1-6]$/.test(t)) blockType = "heading";
      else if (t === "PRE") blockType = "code";
      else if (t === "FIGURE" || t === "FIGCAPTION") blockType = "figure";
      else if (t === "SECTION" || t === "ARTICLE" || t === "ASIDE" || t === "MAIN") blockType = "section";
    }

    const domPath = buildStableSelector(blockEl || ancestor);

    const nearbyHeading = findNearbyHeading(blockEl || startEl);

    const ctx = captureBeforeAfter(range);

    return {
      blockType,
      domPath,
      nearbyHeading,
      textBefore: ctx.before,
      textAfter: ctx.after
    };
  }

  function findNearbyHeading(el) {
    if (!el) return "";
    let cur = el;
    while (cur && cur !== document.body) {
      const tag = cur.tagName;
      if (tag && /^H[1-6]$/.test(tag)) return (cur.textContent || "").trim().slice(0, 200);
      cur = cur.parentElement;
    }
    cur = el;
    while (cur) {
      let prev = cur.previousElementSibling;
      while (prev) {
        if (prev.tagName && /^H[1-6]$/.test(prev.tagName)) {
          return (prev.textContent || "").trim().slice(0, 200);
        }
        const innerHeading = prev.querySelector && prev.querySelector("h1, h2, h3, h4, h5, h6");
        if (innerHeading) return (innerHeading.textContent || "").trim().slice(0, 200);
        prev = prev.previousElementSibling;
      }
      cur = cur.parentElement;
    }
    return "";
  }

  function buildStableSelector(el) {
    if (!el || el === document.body || el === document.documentElement) return "";
    const parts = [];
    let cur = el;
    while (cur && cur !== document.body && parts.length < 6) {
      const tag = (cur.tagName || "").toLowerCase();
      if (!tag) break;
      if (cur.id && /^[A-Za-z][\w-]*$/.test(cur.id)) {
        parts.unshift(`${tag}#${cur.id}`);
        return parts.join(" > ");
      }
      let classPart = "";
      if (cur.classList && cur.classList.length) {
        const stable = Array.from(cur.classList)
          .filter((c) => /^[A-Za-z][\w-]{2,}$/.test(c))
          .filter((c) => !/^(active|selected|open|hidden|show|hover|focus)$/i.test(c))
          .slice(0, 2);
        if (stable.length) classPart = "." + stable.join(".");
      }
      let nthPart = "";
      if (cur.parentElement) {
        const siblings = Array.from(cur.parentElement.children).filter((s) => s.tagName === cur.tagName);
        if (siblings.length > 1) {
          const idx = siblings.indexOf(cur) + 1;
          nthPart = `:nth-of-type(${idx})`;
        }
      }
      parts.unshift(tag + classPart + nthPart);
      cur = cur.parentElement;
    }
    return parts.join(" > ");
  }

  function captureBeforeAfter(range) {
    const CTX_CHARS = 80;
    try {
      const startNode = range.startContainer;
      const endNode = range.endContainer;
      let before = "";
      let after = "";
      if (startNode.nodeType === 3 && range.startOffset > 0) {
        before = startNode.nodeValue.slice(0, range.startOffset);
      }
      if (endNode.nodeType === 3) {
        after = endNode.nodeValue.slice(range.endOffset);
      }
      if (before.length < CTX_CHARS) {
        const startEl = startNode.nodeType === 3 ? startNode.parentElement : startNode;
        if (startEl) {
          const containerText = (startEl.textContent || "");
          if (containerText.length > before.length) {
            before = containerText.slice(0, Math.max(0, containerText.indexOf(before.slice(0, 20)))) + before;
          }
        }
      }
      return {
        before: before.replace(/\s+/g, " ").trim().slice(-CTX_CHARS),
        after: after.replace(/\s+/g, " ").trim().slice(0, CTX_CHARS)
      };
    } catch (_) {
      return { before: "", after: "" };
    }
  }

  function htmlNodeToMarkdown(root) {
    let out = "";
    function walk(node, ctx) {
      ctx = ctx || { listDepth: 0, ordered: [] };
      for (const child of node.childNodes) {
        if (child.nodeType === 3) { out += child.nodeValue.replace(/\s+/g, " "); continue; }
        if (child.nodeType !== 1) continue;
        if (child.classList && child.classList.contains("quote-jump")) {
          const q = (child.getAttribute("data-quote") || "").trim();
          if (q) out += "\n\n> " + q + "\n\n";
          continue;
        }
        if (child.classList && (
          child.classList.contains("hl-clear") ||
          child.classList.contains("recent-chip") ||
          child.classList.contains("last-answer-chip") ||
          child.id === "squeebo-host" ||
          child.id === "squeebo-scan"
        )) continue;
        const tag = child.tagName.toLowerCase();
        switch (tag) {
          case "ul": case "ol": {
            out += "\n";
            walk(child, { listDepth: ctx.listDepth + 1, ordered: [...ctx.ordered, tag === "ol"] });
            out += "\n"; break;
          }
          case "li": {
            const indent = "  ".repeat(Math.max(0, ctx.listDepth - 1));
            const isOrdered = ctx.ordered[ctx.ordered.length - 1];
            let bullet = "- ";
            if (isOrdered) {
              const siblings = Array.from(child.parentElement.children).filter((c) => c.tagName === "LI");
              const idx = siblings.indexOf(child) + 1;
              bullet = `${idx}. `;
            }
            out += "\n" + indent + bullet;
            walk(child, ctx); break;
          }
          case "p": case "div": case "section": case "article":
            out += "\n\n"; walk(child, ctx); out += "\n\n"; break;
          case "br": out += "\n"; break;
          case "strong": case "b": out += "**"; walk(child, ctx); out += "**"; break;
          case "em": case "i": out += "*"; walk(child, ctx); out += "*"; break;
          case "code": out += "`" + (child.textContent || "") + "`"; break;
          case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
            out += "\n\n## "; walk(child, ctx); out += "\n\n"; break;
          case "blockquote": out += "\n> "; walk(child, ctx); out += "\n"; break;
          case "a": walk(child, ctx); break;
          case "script": case "style": case "noscript": break;
          default: walk(child, ctx);
        }
      }
    }
    walk(root);
    return out.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").split("\n").map((l) => l.replace(/\s+$/, "")).join("\n");
  }

  function toggle() {
    if (!host) mount();
    if (state === "hidden") setState("expanded");
    else setState("hidden");
  }

  function mount() {
    host = document.createElement("div");
    host.id = "squeebo-host";
    host.style.all = "initial";
    host.style.position = "fixed";
    host.style.zIndex = "2147483647";
    host.style.right = "24px";
    host.style.bottom = "24px";
    host.style.pointerEvents = "none";
    document.documentElement.appendChild(host);
    shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = TEMPLATE;
    bindUI();
    restorePos();
    bindGlobalKeys();
    setupThemeSync();
  }

  let darkMediaQuery = null;
  function resolveEffectiveTheme(preference) {
    if (preference === "dark") return "dark";
    if (preference === "light") return "light";
    try {
      return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    } catch (_) { return "light"; }
  }
  function applyTheme(effective) {
    if (!shadow) return;
    const root = shadow.querySelector(".root");
    if (root) root.setAttribute("data-theme", effective);
    const nextIcon = effective === "dark" ? "☀️" : "🌙";
    const nextTitle = effective === "dark" ? "Switch to light mode" : "Switch to dark mode";
    shadow.querySelectorAll(".theme-toggle .icon").forEach((el) => {
      el.textContent = nextIcon;
    });
    shadow.querySelectorAll(".theme-toggle").forEach((el) => {
      el.title = nextTitle;
    });
  }
  function setupThemeSync() {
    chrome.storage.local.get("theme", (s) => {
      const pref = s.theme || "system";
      applyTheme(resolveEffectiveTheme(pref));
    });
    chrome.storage.onChanged.addListener((changes) => {
      if (!changes.theme) return;
      const pref = changes.theme.newValue || "system";
      applyTheme(resolveEffectiveTheme(pref));
    });
    try {
      darkMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
      darkMediaQuery.addEventListener("change", () => {
        chrome.storage.local.get("theme", (s) => {
          if (!s.theme || s.theme === "system") {
            applyTheme(resolveEffectiveTheme("system"));
          }
        });
      });
    } catch (_) {}
  }

  function closeCardWithAnimation(targetState) {
    if (!ui || !ui.card || state !== "expanded") { setState(targetState); return; }
    ui.card.classList.add("closing");
    setTimeout(() => {
      if (ui && ui.card) ui.card.classList.remove("closing");
      setState(targetState);
    }, 260);
  }
  function closeMiniHandleWithAnimation(targetState) {
    if (!ui || !ui.miniHandle || state !== "mini") { setState(targetState); return; }
    ui.miniHandle.classList.add("closing");
    setTimeout(() => {
      if (ui && ui.miniHandle) ui.miniHandle.classList.remove("closing");
      setState(targetState);
    }, 260);
  }

  function setState(next) {
    const prev = state;
    state = next;
    if (!ui) return;
    if (next === "hidden" && ui.history.open) ui.history.close();
    if (ui.root) ui.root.setAttribute("data-state", next);
    if (next === "hidden") { host.style.display = "none"; stopScanFx(); return; }
    host.style.display = "";
    if (prev === "hidden" && ui.cornerEl) {
      ui.cornerEl.classList.remove("fresh-open");
      void ui.cornerEl.offsetWidth;
      ui.cornerEl.classList.add("fresh-open");
      setTimeout(() => ui.cornerEl && ui.cornerEl.classList.remove("fresh-open"), 600);
    }
    if (next === "expanded") {
      setTimeout(() => ui.prompt.focus(), 50);
      renderCurrentAnswerButton();
      renderResurface();
    }
    if (next !== "scanning" && next !== "results") stopScanFx();
    if ((next === "scanning" || next === "results") && stashOpen) toggleStash(false);
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }
  function inlineMd(s) {
    s = escapeHtml(s);
    s = s.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*])\*([^*\n]+?)\*/g, "$1<em>$2</em>");
    s = s.replace(/(^|[^_])_([^_\n]+?)_(?!\w)/g, "$1<em>$2</em>");
    s = s.replace(/`([^`\n]+?)`/g, "<code>$1</code>");
    return s;
  }
  function autoNumberRecipeSteps(md) {
    if (!md) return md;
    const stepLabelRe = /^\s*(\*\*\s*)?(steps?|instructions?|directions?|method|procedure)\s*:\s*(\s*\*\*)?\s*$/i;
    const otherLabelRe = /^\s*(\*\*[^*\n]+:\s*\*\*|[A-Z][\w \-]{0,30}:)\s*$/;
    const structuredRe = /^\s*(\d+\.\s|[-*]\s|>\s|#{1,6}\s|```)/;
    const blocks = String(md).split(/\n\s*\n/);
    const segments = []; 
    let inSteps = false;
    let stepNum = 0;
    for (const raw of blocks) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (stepLabelRe.test(trimmed)) {
        segments.push({ kind: "other", text: raw });
        inSteps = true;
        stepNum = 0;
        continue;
      }
      if (otherLabelRe.test(trimmed)) {
        segments.push({ kind: "other", text: raw });
        inSteps = false;
        continue;
      }
      if (structuredRe.test(raw.split("\n", 1)[0])) {
        segments.push({ kind: "other", text: raw });
        inSteps = false;
        continue;
      }
      if (inSteps && stepNum < 30) {
        stepNum++;
        const oneLine = trimmed.replace(/\s+/g, " ");
        segments.push({ kind: "step", text: `${stepNum}. ${oneLine}` });
      } else {
        if (stepNum >= 30) inSteps = false;
        segments.push({ kind: "other", text: raw });
      }
    }
    let out = "";
    for (let i = 0; i < segments.length; i++) {
      if (i > 0) {
        const prev = segments[i - 1].kind;
        const cur = segments[i].kind;
        out += (prev === "step" && cur === "step") ? "\n" : "\n\n";
      }
      out += segments[i].text;
    }
    return out;
  }

  function renderMarkdown(text, opts) {
    opts = opts || {};
    const jumpQuotes = !!opts.jumpQuotes;
    const lines = String(text).split("\n");
    const out = [];
    let listType = null, inQuote = false, para = [], quoteBuffer = [];
    let olCounter = 0;
    const flushPara = () => {
      if (para.length) {
        out.push("<p>" + inlineMd(para.join(" ")) + "</p>");
        para = [];
        olCounter = 0;
      }
    };
    const closeList = () => { if (listType) { out.push(`</${listType}>`); listType = null; } };
    const closeQuote = () => {
      if (!inQuote) return;
      if (jumpQuotes) {
        const fullText = quoteBuffer.join(" ").replace(/\s+/g, " ").trim();
        out.push(
          `<button class="quote-jump" type="button" data-quote="${escapeHtml(fullText)}" ` +
          `title="Click to find this passage on the page">` +
          `<span class="qj-icon">📖</span>` +
          `<span class="qj-jump">Jump to source →</span>` +
          `</button>`
        );
      } else {
        out.push('<blockquote title="📖 word-for-word from the source">');
        for (const q of quoteBuffer) out.push(`<p>${inlineMd(q)}</p>`);
        out.push("</blockquote>");
      }
      quoteBuffer = [];
      inQuote = false;
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let m;
      if ((m = line.match(/^(#{1,3})\s+(.+?)\s*#*\s*$/))) {
        flushPara(); closeList(); closeQuote();
        olCounter = 0;
        const level = m[1].length + 2;
        out.push(`<h${level}>${inlineMd(m[2])}</h${level}>`);
        continue;
      }
      if ((m = line.match(/^\s*[-*]\s+(.+)$/))) {
        flushPara(); closeQuote();
        if (listType !== "ul") { closeList(); olCounter = 0; out.push("<ul>"); listType = "ul"; }
        out.push(`<li>${inlineMd(m[1])}</li>`);
        continue;
      }
      if ((m = line.match(/^\s*\d+\.\s+(.+)$/))) {
        flushPara(); closeQuote();
        if (listType !== "ol") {
          closeList();
          out.push(olCounter > 0 ? `<ol start="${olCounter + 1}">` : "<ol>");
          listType = "ol";
        }
        olCounter++;
        out.push(`<li>${inlineMd(m[1])}</li>`);
        continue;
      }
      if ((m = line.match(/^>\s?(.*)$/))) {
        flushPara(); closeList();
        if (!inQuote) { inQuote = true; quoteBuffer = []; }
        if (m[1]) quoteBuffer.push(m[1]);
        continue;
      }
      if (line.trim() === "") { flushPara(); closeList(); closeQuote(); continue; }
      para.push(line.trim());
    }
    flushPara(); closeList(); closeQuote();
    return out.join("");
  }

  const SQUEEBO_SVG = `
    <svg viewBox="0 0 128 128" class="squid" xmlns="http://www.w3.org/2000/svg">
      <path d="M 64 14
               C 88 14, 104 32, 104 62
               C 104 78, 98 92, 92 100
               Q 86 110 80 100
               Q 74 110 68 100
               Q 62 110 56 100
               Q 50 110 44 100
               Q 38 110 36 100
               C 30 92, 24 78, 24 62
               C 24 32, 40 14, 64 14 Z"
            fill="#172b48"/>
      <circle cx="54" cy="58" r="3.5" fill="#FFFFFF"/>
      <circle cx="74" cy="58" r="3.5" fill="#FFFFFF"/>
    </svg>
  `;
  const SCAN_SVG = `
    <svg viewBox="-30 -30 120 120" class="scan">
      <rect x="38" y="32" width="48" height="12" rx="4" fill="url(#wood2)" transform="rotate(35, 62, 38)"/>
      <circle cx="20" cy="20" r="32" fill="none" stroke="url(#brass2)" stroke-width="6"/>
      <circle cx="20" cy="20" r="27" fill="rgba(186,230,253,0.35)" stroke="#1F2937" stroke-width="0.6"/>
      <ellipse cx="6" cy="6" rx="9" ry="4" fill="white" opacity="0.6" transform="rotate(-30 6 6)"/>
      <defs>
        <linearGradient id="brass2" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#f6f1e9"/><stop offset="100%" stop-color="#dbcebf"/>
        </linearGradient>
        <linearGradient id="wood2" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#993d3c"/><stop offset="100%" stop-color="#172b48"/>
        </linearGradient>
      </defs>
    </svg>
  `;

  const TEMPLATE = `
    <style>
      :host, * { box-sizing: border-box; }
      .root {
        all: initial;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        font-size: 14px; color: #172b48;
        pointer-events: none;
      }
      .root[data-state="hidden"] { display: none; }

      .corner {
        position: fixed; left: 50%; top: 50%;
        transform: translate(-50%, -50%);
        display: flex; flex-direction: column; align-items: center; gap: 8px;
        pointer-events: none; z-index: 3;
      }
      .corner > * { pointer-events: auto; }

      .corner .mascot { display: none !important; }
      .mascot {
        width: 88px; height: 88px; cursor: grab;
        filter: drop-shadow(0 6px 16px rgba(153, 61, 60, 0.22));
        transition: transform 0.18s ease;
        user-select: none; -webkit-user-select: none;
      }
      .mascot:hover { transform: translateY(-2px) rotate(-2deg); }
      .mascot.dragging { cursor: grabbing; transform: scale(1.04); }
      .mascot .squid { width: 100%; height: 100%; overflow: visible; }
      .mascot .armRight, .mascot .mag {
        opacity: 0; transform-origin: 64px 80px;
        transform: rotate(-30deg) translate(-10px,10px);
        transition: opacity 0.25s ease, transform 0.35s cubic-bezier(.6,1.6,.5,1);
      }
      .root[data-state="scanning"] .mascot .armRight,
      .root[data-state="scanning"] .mascot .mag,
      .root[data-state="results"]  .mascot .armRight,
      .root[data-state="results"]  .mascot .mag { opacity: 1; transform: rotate(0) translate(0,0); }
      .root[data-state="scanning"] .mascot .mag { animation: magWobble 0.6s ease-in-out infinite alternate; }
      @keyframes magWobble { 0% { transform: translate(0,0) rotate(0); } 100% { transform: translate(-3px,-2px) rotate(-3deg); } }
      .mascot .pupil { transform-box: fill-box; transform-origin: center; transition: transform 0.4s ease; }
      .root[data-state="scanning"] .mascot .pupil { animation: pupilDart 1.6s ease-in-out infinite; }
      @keyframes pupilDart {
        0% { transform: translate(0,0); } 25% { transform: translate(-5px,2px); }
        50% { transform: translate(4px,-3px); } 75% { transform: translate(2px,4px); } 100% { transform: translate(0,0); }
      }
      .mascot .eye { transform-box: fill-box; transform-origin: center; }
      .mascot.blink .eye { animation: blink 0.25s ease; }
      @keyframes blink { 0%,100% { transform: scaleY(1);} 50% { transform: scaleY(0.05);} }
      .root[data-state="mini"] .mascot { animation: bob 4s ease-in-out infinite; }
      @keyframes bob { 0%,100% { transform: translateY(0); } 50% { transform: translateY(-4px); } }

      .corner.fresh-open .mascot {
        animation: mascot-pop 0.5s cubic-bezier(.16,1.04,.36,1) both;
        will-change: transform, opacity;
      }
      @keyframes mascot-pop {
        0%   { transform: scale(0.4) rotate(-12deg); opacity: 0; }
        55%  { transform: scale(1.08) rotate(3deg); opacity: 1; }
        80%  { transform: scale(0.98) rotate(-1deg); opacity: 1; }
        100% { transform: scale(1) rotate(0); opacity: 1; }
      }

      .card {
        background: #f6f1e9;
        border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 24px; padding: 22px;
        width: min(600px, 92vw);
        box-shadow:
          0 24px 64px rgba(0, 0, 0, 0.18),
          0 2px 10px rgba(0, 0, 0, 0.06);
        display: none; flex-direction: column; gap: 12px;
        animation: pop 0.55s cubic-bezier(.16, 1, .3, 1);
        transform-origin: center;
        position: relative;
        will-change: transform, opacity, filter;
      }
      @keyframes pop {
        0% {
          transform: translateY(64px) scale(1.10);
          opacity: 0;
          filter: blur(18px);
        }
        35% {
          transform: translateY(-6px) scale(1.018);
          opacity: 1;
          filter: blur(5px);
        }
        70% {
          transform: translateY(1px) scale(0.997);
          opacity: 1;
          filter: blur(0);
        }
        100% {
          transform: translateY(0) scale(1);
          opacity: 1;
          filter: blur(0);
        }
      }
      .card::after {
        content: "";
        position: absolute; inset: 0;
        border-radius: inherit;
        pointer-events: none;
        background: radial-gradient(
          circle at 50% 35%,
          rgba(255, 255, 255, 0.55) 0%,
          rgba(255, 255, 255, 0.15) 35%,
          transparent 65%
        );
        opacity: 0;
        animation: card-flash 0.7s ease-out;
        mix-blend-mode: overlay;
      }
      @keyframes card-flash {
        0%   { opacity: 0; }
        25%  { opacity: 1; }
        100% { opacity: 0; }
      }
      .card.closing {
        display: flex !important;
        animation: pop-out 0.26s cubic-bezier(.4, 0, 0.7, 1) forwards !important;
        pointer-events: none;
      }
      .card.closing::after { display: none; }
      @keyframes pop-out {
        0%   { transform: translateY(0) scale(1); opacity: 1; filter: blur(0); }
        100% { transform: translateY(-14px) scale(0.94); opacity: 0; filter: blur(6px); }
      }
      .root[data-state="expanded"] .card { display: flex; }
      .card-head {
        position: relative;
        text-align: center;
        font-weight: 700; color: var(--heading); font-size: 14px;
        padding: 2px 0;
      }
      .card-head .x,
      .card-head .theme-toggle {
        position: absolute; top: 50%;
        transform: translateY(-50%);
        background: rgba(0, 0, 0, 0.06);
        border: 1px solid rgba(0, 0, 0, 0.05);
        cursor: pointer; color: rgba(0, 0, 0, 0.6);
        font-size: 14px; line-height: 1;
        width: 28px; height: 28px;
        display: inline-flex; align-items: center; justify-content: center;
        padding: 0; border-radius: 999px;
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        transition: background 0.15s ease, color 0.15s ease, transform 0.15s ease;
      }
      .card-head .x { right: 0; font-size: 16px; }
      .card-head .theme-toggle { left: 0; }
      .card-head .x:hover,
      .card-head .theme-toggle:hover {
        background: rgba(0, 0, 0, 0.12);
        color: #172b48;
      }
      .card-head .x:active { transform: translateY(-50%) scale(0.92); }
      .card-head .theme-toggle:active { transform: translateY(-50%) scale(0.92); }
      .card-head .theme-toggle .icon {
        display: inline-block;
        transition: transform 0.3s ease;
      }
      .card-head .theme-toggle:active .icon { transform: rotate(45deg); }
      .root[data-theme="dark"] .card-head .x,
      .root[data-theme="dark"] .card-head .theme-toggle {
        background: rgba(255, 255, 255, 0.08) !important;
        border-color: rgba(255, 255, 255, 0.12) !important;
        color: rgba(255, 255, 255, 0.75) !important;
      }
      .root[data-theme="dark"] .card-head .x:hover,
      .root[data-theme="dark"] .card-head .theme-toggle:hover {
        background: rgba(255, 255, 255, 0.15) !important;
        color: #f6f1e9 !important;
      }
      .card-head { cursor: grab; user-select: none; -webkit-user-select: none; }
      .card-head.dragging { cursor: grabbing; }
      textarea {
        width: 100%; min-height: 76px; resize: vertical; font: inherit; color: #172b48;
        border: 1px solid rgba(0, 0, 0, 0.08); border-radius: 12px;
        padding: 12px 14px;
        background: rgba(255, 255, 255, 0.78);
        backdrop-filter: blur(6px);
        outline: none;
        font-size: 14px;
        box-shadow: 0 0 0 0 rgba(153, 61, 60, 0), 0 1px 2px rgba(0, 0, 0, 0);
        transition:
          background 0.28s cubic-bezier(.22, 1, .36, 1),
          border-color 0.28s cubic-bezier(.22, 1, .36, 1),
          box-shadow 0.32s cubic-bezier(.22, 1, .36, 1);
      }
      textarea:hover { background: rgba(255, 255, 255, 0.88); border-color: rgba(0, 0, 0, 0.12); }
      textarea:focus {
        background: rgba(255, 255, 255, 0.96);
        border-color: rgba(153, 61, 60, 0.45);
        box-shadow:
          0 0 0 5px rgba(153, 61, 60, 0.12),
          0 4px 14px rgba(153, 61, 60, 0.10);
      }
      textarea::placeholder {
        color: #536176;
        font-style: italic;
        transition: opacity 0.22s ease;
      }
      textarea:focus::placeholder { opacity: 0.55; }
      .controls { display: flex; align-items: center; justify-content: stretch; }

      .scope-row { display: flex; justify-content: center; }
      .scope-toggle {
        display: inline-flex;
        background: rgba(0, 0, 0, 0.04);
        border: 1px solid rgba(0, 0, 0, 0.06);
        border-radius: 999px;
        padding: 3px;
        gap: 2px;
      }
      .scope-opt {
        background: transparent; border: none;
        font: inherit; font-size: 12px; font-weight: 600;
        color: #4f5c70;
        padding: 6px 16px; border-radius: 999px;
        cursor: pointer;
        transition: background 0.18s ease, color 0.18s ease, box-shadow 0.18s ease;
      }
      .scope-opt:hover { color: #172b48; }
      .scope-opt.active {
        background: rgba(255, 255, 255, 0.92);
        color: var(--heading);
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08),
                    inset 0 1px 0 rgba(255, 255, 255, 0.5);
      }
      .scope-opt .opt-icon { margin-right: 5px; font-size: 13px; }
      .scope-hint {
        text-align: center;
        font-size: 11px;
        color: #4A4A4F;          
        font-weight: 500;
        margin-top: -2px;
        min-height: 14px;
        transition: opacity 0.18s ease;
      }
      .go {
        flex: 1;
        background: linear-gradient(135deg, var(--focus) 0%, var(--focus) 100%);
        color: white; border: none; font: inherit; font-weight: 600;
        font-size: 14px; letter-spacing: 0.01em;
        padding: 11px 22px; border-radius: 14px; cursor: pointer;
        box-shadow:
          0 4px 14px rgba(153, 61, 60, 0.30),
          inset 0 1px 0 rgba(255, 255, 255, 0.20);
        transition: transform 0.12s ease, box-shadow 0.18s ease, filter 0.18s ease;
      }
      .go:hover {
        filter: brightness(1.06);
        box-shadow:
          0 6px 18px rgba(153, 61, 60, 0.36),
          inset 0 1px 0 rgba(255, 255, 255, 0.24);
      }
      .go:active { transform: translateY(1px); filter: brightness(0.98); }
      .go:disabled { background: #B5BFC6; cursor: wait; box-shadow: none; filter: none; }
      .foot {
        display: flex; justify-content: flex-end; align-items: center;
        font-size: 11px; color: #536176; gap: 6px;
      }

      .mini-handle {
        position: fixed; left: 50%; top: 24px; bottom: auto;
        transform: translateX(-50%);
        background: #f6f1e9;
        border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 999px;
        padding: 11px 12px 11px 18px;
        font: inherit; font-size: 14px; font-weight: 600;
        color: var(--heading);
        cursor: grab; pointer-events: auto;
        user-select: none; -webkit-user-select: none;
        box-shadow:
          0 12px 32px rgba(0, 0, 0, 0.16),
          0 2px 6px rgba(0, 0, 0, 0.06);
        display: none; align-items: center; gap: 10px;
        transition: box-shadow 0.18s ease, filter 0.18s ease;
      }
      .mini-handle.dragging { cursor: grabbing; }
      .root[data-state="mini"] .mini-handle {
        display: inline-flex;
        animation: handle-pop 0.32s cubic-bezier(.22, 1, .36, 1) both;
      }
      .mini-handle.closing {
        display: inline-flex !important;
        animation: handle-pop-out 0.26s cubic-bezier(.4, 0, 0.7, 1) forwards !important;
        pointer-events: none;
      }
      @keyframes handle-pop-out {
        0%   { transform: translateX(-50%) translateY(0) scale(1); opacity: 1; filter: blur(0); }
        100% { transform: translateX(-50%) translateY(-30px) scale(0.84); opacity: 0; filter: blur(4px); }
      }
      .mini-handle:hover {
        filter: brightness(1.04);
        box-shadow:
          0 22px 56px rgba(0, 0, 0, 0.26),
          inset 0 1px 0 rgba(255, 255, 255, 0.78);
      }
      .mini-handle:active { filter: brightness(0.98); }

      .mini-handle .mh-dot {
        width: 9px; height: 9px; border-radius: 999px;
        background: #172b48;
        box-shadow: 0 0 0 0 rgba(153, 61, 60, 0.5);
        animation: mhPulse 2.2s ease-in-out infinite;
        flex-shrink: 0;
      }
      .mini-handle .mh-x {
        background: rgba(0, 0, 0, 0.06); color: #4f5c70;
        width: 22px; height: 22px; border-radius: 999px;
        display: inline-flex; align-items: center; justify-content: center;
        font-size: 16px; line-height: 1; font-weight: 400;
        transition: background 0.15s ease, color 0.15s ease;
      }
      .mini-handle .mh-x:hover { background: rgba(160, 68, 56, 0.12); color: #A04438; }

      @keyframes mhPulse {
        0%,100% { box-shadow: 0 0 0 0 rgba(153, 61, 60, 0.4); }
        50%     { box-shadow: 0 0 0 8px rgba(153, 61, 60, 0); }
      }
      @keyframes handle-pop {
        0%   { transform: translateX(-50%) translateY(-40px) scale(0.86); opacity: 0; filter: blur(3px); }
        100% { transform: translateX(-50%) translateY(0) scale(1); opacity: 1; filter: blur(0); }
      }

      .drop {
        display: none;
        border: 1.5px dashed rgba(0, 0, 0, 0.08); border-radius: 10px;
        padding: 8px 10px; font-size: 12px; color: #4f5c70;
        text-align: center; cursor: pointer;
      }
      .drop.show { display: block; }
      .drop:hover { background: #eee5d9; border-color: var(--focus); }
      .drop.dragging { background: rgba(0, 0, 0, 0.05); border-color: var(--focus); color: #172b48; }
      .drop.parsing { background: #eee5d9; color: #172b48; font-style: italic; }
      .drop b { color: var(--heading); font-weight: 600; }
      .docs { display: flex; flex-wrap: wrap; gap: 4px; }
      .doc-chip {
        background: #eee5d9; color: #172b48; border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 999px; font-size: 11px; padding: 3px 8px;
        display: inline-flex; align-items: center; gap: 4px; max-width: 220px;
      }
      .doc-chip .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .doc-chip .rm {
        background: transparent; border: none; cursor: pointer; color: var(--heading);
        font-size: 14px; line-height: 1; padding: 0 2px;
      }
      .doc-chip .rm:hover { color: #A04438; }

      .quick-actions {
        display: flex; gap: 6px; flex-wrap: wrap;
      }
      .quick-summarize {
        flex: 1; background: #eee5d9; color: #764141;
        border: 1px solid #dbcebf; border-radius: 999px;
        font: inherit; font-size: 12px; font-weight: 600;
        padding: 6px 12px; cursor: pointer;
        transition: background 0.15s ease, transform 0.1s ease;
      }
      .quick-summarize:hover { background: #dbcebf; color: #4a2b37; }
      .quick-summarize:active { transform: scale(0.98); }
      .quick-summarize:disabled { opacity: 0.5; cursor: wait; }

      .related-stash[hidden] { display: none; }
      .related-stash-pill {
        width: 100%; background: transparent;
        color: var(--heading); border: 1px dashed rgba(0, 0, 0, 0.08);
        border-radius: 999px; padding: 5px 10px;
        font: inherit; font-size: 12px; cursor: pointer;
        display: inline-flex; align-items: center; gap: 6px; justify-content: flex-start;
      }
      .related-stash-pill:hover { background: rgba(153, 61, 60, 0.06); border-color: var(--focus); }
      .related-stash-pill .rs-toggle {
        margin-left: auto;
        background: rgba(153, 61, 60, 0.10); color: var(--heading);
        font-size: 11px; font-weight: 700;
        padding: 1px 8px; border-radius: 999px;
      }
      .related-stash-pill.on { background: rgba(153, 61, 60, 0.10); border-style: solid; border-color: var(--focus); }
      .related-stash-pill.on .rs-toggle { background: #172b48; color: white; }

      .resurface[hidden] { display: none; }
      .resurface { display: flex; flex-direction: column; gap: 4px; }
      .resurface-head {
        display: flex; align-items: center; justify-content: space-between;
        font-size: 10px; color: #536176;
        text-transform: uppercase; letter-spacing: 0.06em; font-weight: 700;
      }
      .resurface-reroll {
        background: transparent; border: none; cursor: pointer;
        color: #536176; font-size: 13px; line-height: 1;
        padding: 2px 6px; border-radius: 999px;
      }
      .resurface-reroll:hover { background: rgba(153, 61, 60, 0.06); color: var(--heading); }
      .resurface-card {
        background: #f6f1e9; border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 10px; padding: 8px 10px;
        font: inherit; cursor: pointer; text-align: left;
        display: flex; flex-direction: column; gap: 3px;
        transition: background 0.15s ease, border-color 0.15s ease;
      }
      .resurface-card:hover { background: #f6f1e9; border-color: var(--focus); }
      .resurface-card .rc-label {
        font-size: 12px; font-weight: 700; color: #172b48;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .resurface-card .rc-text {
        font-size: 11px; color: #4f5c70; line-height: 1.4;
        max-height: 30px; overflow: hidden;
        display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
      }
      .resurface-card .rc-when {
        font-size: 10px; color: #536176; font-style: italic;
      }

      .recent-row { display: none; flex-wrap: wrap; gap: 4px; align-items: center; }
      .recent-row.show { display: flex; }
      .recent-label {
        font-size: 10px; color: #536176; text-transform: uppercase;
        letter-spacing: 0.06em; padding-right: 4px;
      }
      .recent-chip {
        background: white; color: #172b48; border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 999px; font: inherit; font-size: 11px;
        padding: 3px 9px; cursor: pointer; max-width: 200px;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .recent-chip:hover { background: #eee5d9; }
      .last-answer-chip {
        background: #eee5d9; color: #764141; border: 1px solid #dbcebf;
        border-radius: 999px; font: inherit; font-size: 11px; font-weight: 600;
        padding: 3px 9px; cursor: pointer;
        display: inline-flex; align-items: center; gap: 4px;
      }
      .last-answer-chip:hover { background: #dbcebf; }

      .stash-btn {
        display: inline-flex;
        background: #eee5d9; color: #172b48; border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 999px; font: inherit; font-size: 11px;
        padding: 3px 9px; cursor: pointer;
        align-items: center; gap: 4px;
      }
      .stash-btn:hover { background: rgba(0, 0, 0, 0.05); }
      .stash-btn.empty { opacity: 0.55; }
      .stash-btn.empty:hover { opacity: 1; }
      .stash-btn .count {
        background: #172b48; color: white;
        border-radius: 999px; font-size: 10px; font-weight: 700;
        padding: 0 6px; min-width: 16px; text-align: center;
      }
      .stash-btn.empty .count { background: #536176; }
      .stash-btn.active { background: #172b48; color: white; border-color: var(--focus); }
      .stash-btn.active .count { background: white; color: var(--heading); }

      .stash-sidebar {
        position: fixed; left: 0; top: 0; bottom: 0;
        width: min(420px, 92vw);
        background: #f6f1e9;
        border-right: 1px solid rgba(0, 0, 0, 0.08);
        box-shadow: 8px 0 32px rgba(0, 0, 0, 0.14);
        display: flex; flex-direction: column;
        transform: translateX(-105%);
        transition: transform 0.32s cubic-bezier(.34,1.56,.64,1);
        z-index: 4;
        pointer-events: none;
      }
      .stash-sidebar.show { transform: translateX(0); pointer-events: auto; }

      .stash-edge-tab {
        position: fixed; left: 0; top: 50%;
        transform: translateY(-50%);
        width: 32px; min-height: 64px;
        background: #172b48;
        color: white; border: none;
        border-radius: 0 14px 14px 0;
        box-shadow: 4px 4px 18px rgba(0, 0, 0, 0.12),
                    inset -1px 0 0 rgba(255, 255, 255, 0.10);
        cursor: pointer;
        z-index: 3;
        display: flex; flex-direction: column;
        align-items: center; justify-content: center;
        gap: 4px; padding: 10px 4px;
        font: inherit;
        pointer-events: auto;
        transition: transform 0.22s cubic-bezier(.34,1.56,.64,1),
                    box-shadow 0.22s ease,
                    opacity 0.22s ease;
      }
      .stash-edge-tab::before {
        content: ""; position: absolute; right: 4px; top: 50%;
        width: 2px; height: 20px; transform: translateY(-50%);
        background: rgba(255,255,255,0.35);
        border-radius: 2px;
      }
      .stash-edge-tab:hover {
        transform: translateY(-50%);
        box-shadow: 6px 6px 24px rgba(153, 61, 60, 0.28),
                    inset -1px 0 0 rgba(255, 255, 255, 0.18);
        background: #253d5b;
      }
      .stash-edge-tab:active {
        transform: translateY(-50%) scale(0.96);
      }
      .stash-edge-tab .set-icon {
        font-size: 18px; line-height: 1;
        filter: drop-shadow(0 1px 2px rgba(0,0,0,0.15));
      }
      .stash-edge-tab .set-count {
        background: white; color: var(--heading);
        font-size: 10px; font-weight: 800;
        padding: 1px 6px; border-radius: 999px;
        min-width: 18px; text-align: center;
        line-height: 1.4;
      }
      .stash-edge-tab .set-count.zero { display: none; }
      .stash-edge-tab.empty { display: none; }
      .stash-edge-tab.hidden-by-sidebar {
        transform: translateY(-50%) translateX(-110%);
        opacity: 0; pointer-events: none;
      }
      .stash-edge-tab.bump {
        animation: edgeBump 0.6s cubic-bezier(.34,1.56,.64,1);
      }
      @keyframes edgeBump {
        0%   { transform: translateY(-50%) translateX(0) scale(1); }
        40%  { transform: translateY(-50%) translateX(8px) scale(1.08); }
        100% { transform: translateY(-50%) translateX(0) scale(1); }
      }

      .ss-head {
        padding: 14px 18px 10px; border-bottom: 1px solid rgba(0, 0, 0, 0.05);
        display: flex; align-items: center; justify-content: space-between;
        gap: 8px;
      }
      .ss-title {
        display: flex; align-items: center; gap: 8px;
        font-weight: 700; color: #172b48; font-size: 16px;
        flex: 1; min-width: 0;
      }
      .ss-title .icon { font-size: 22px; line-height: 1; }
      .ss-title .count-pill {
        background: #172b48; color: white;
        border-radius: 999px; font-size: 11px; font-weight: 700;
        padding: 1px 8px; min-width: 22px; text-align: center;
      }
      .ss-head .head-btn {
        background: transparent; border: 1px solid transparent;
        cursor: pointer; color: #4f5c70;
        font-size: 16px; line-height: 1;
        padding: 4px 8px; border-radius: 8px;
        flex-shrink: 0;
      }
      .ss-head .head-btn:hover { background: #eee5d9; color: var(--heading); border-color: rgba(0, 0, 0, 0.08); }
      .ss-head .x { font-size: 22px; }

      .ss-search-row {
        padding: 10px 18px; border-bottom: 1px solid rgba(0, 0, 0, 0.05);
        display: flex; gap: 6px; align-items: center;
      }
      .ss-search {
        flex: 1; font: inherit; font-size: 13px; color: #172b48;
        border: 1px solid rgba(0, 0, 0, 0.08); border-radius: 999px;
        padding: 6px 12px 6px 32px; background: white url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%23993D3C' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'><circle cx='11' cy='11' r='7'/><path d='m21 21-4.3-4.3'/></svg>") no-repeat 10px center;
        outline: none;
      }
      .ss-search:focus { border-color: var(--focus); box-shadow: 0 0 0 3px #eee5d9; }
      .ss-search::placeholder { color: #536176; }
      .ss-sort {
        font: inherit; font-size: 12px; color: #172b48;
        background: white; border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 999px; padding: 5px 8px; cursor: pointer;
        outline: none;
      }
      .ss-sort:focus { border-color: var(--focus); box-shadow: 0 0 0 3px #eee5d9; }

      .ss-tagfilter {
        display: none; padding: 8px 18px; border-bottom: 1px solid rgba(0, 0, 0, 0.05);
        gap: 4px; flex-wrap: wrap; align-items: center; max-height: 86px;
        overflow-y: auto;
      }
      .ss-tagfilter.show { display: flex; }
      .ss-tagfilter .label {
        font-size: 10px; color: #4f5c70; text-transform: uppercase;
        letter-spacing: 0.06em; margin-right: 4px;
      }
      .ss-tag-pill {
        background: #eee5d9; color: #172b48; border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 999px; font: inherit; font-size: 11px;
        padding: 2px 9px; cursor: pointer;
      }
      .ss-tag-pill:hover { background: rgba(0, 0, 0, 0.05); }
      .ss-tag-pill.active { background: #172b48; color: white; border-color: var(--focus); }
      .ss-tag-pill .ct { opacity: 0.7; margin-left: 3px; font-size: 10px; }

      .ss-actions {
        padding: 10px 18px; border-bottom: 1px solid rgba(0, 0, 0, 0.05);
        display: flex; gap: 8px; align-items: center; flex-wrap: wrap;
      }
      .ss-use-all {
        flex: 1; background: #172b48; color: white; border: none;
        font: inherit; font-size: 13px; font-weight: 600;
        padding: 8px 14px; border-radius: 10px; cursor: pointer;
      }
      .ss-use-all:hover { background: #172b48; }
      .ss-use-all[disabled] { opacity: 0.4; cursor: not-allowed; background: #172b48; }
      .ss-clear {
        background: #FBE9E5; color: #A04438; border: 1px solid #E8C4BD;
        font: inherit; font-size: 12px; padding: 6px 12px;
        border-radius: 10px; cursor: pointer;
        white-space: nowrap;
      }
      .ss-clear:hover { background: #F5DAD4; }
      .ss-clear.confirming {
        background: #A04438; color: white; border-color: #991B1B;
        animation: pulseDanger 1.4s ease-in-out infinite;
      }
      @keyframes pulseDanger {
        0%,100% { box-shadow: 0 0 0 0 rgba(185,28,28,0.5); }
        50%     { box-shadow: 0 0 0 6px rgba(185,28,28,0); }
      }

      .ss-empty, .ss-empty-search {
        padding: 40px 24px; text-align: center; color: #4f5c70;
        font-size: 13px; line-height: 1.6;
      }
      .ss-empty .big, .ss-empty-search .big { font-size: 32px; display: block; margin-bottom: 10px; }
      .ss-empty b { color: #172b48; font-weight: 600; }
      .ss-empty-search { display: none; }
      .ss-empty-search.show { display: block; }
      .ss-empty-search button {
        background: #eee5d9; color: var(--heading); border: 1px solid rgba(0, 0, 0, 0.08);
        font: inherit; font-size: 12px; padding: 5px 12px;
        border-radius: 999px; cursor: pointer; margin-top: 8px;
      }
      .ss-empty-search button:hover { background: rgba(0, 0, 0, 0.05); }

      .ss-list {
        flex: 1; overflow-y: auto; padding: 12px 14px;
        display: flex; flex-direction: column; gap: 10px;
      }
      .ss-item {
        background: #f6f1e9; border: 1px solid rgba(0, 0, 0, 0.06);
        border-radius: 14px; padding: 10px 12px;
        display: flex; flex-direction: column; gap: 6px;
        transition: border-color 0.15s ease, box-shadow 0.15s ease, background 0.15s ease;
        position: relative;
      }
      .ss-item:hover { border-color: var(--focus); box-shadow: 0 4px 12px rgba(0, 0, 0, 0.05); }
      .ss-item.selected { background: #eee5d9; border-color: var(--focus); box-shadow: 0 0 0 1px var(--focus) inset; }
      .ss-item.pinned { border-left: 3px solid var(--focus); padding-left: 10px; }
      .ss-item.kb-focused { box-shadow: 0 0 0 2px var(--focus); }

      .ss-row {
        display: flex; align-items: flex-start; gap: 8px;
      }
      .ss-checkbox {
        flex-shrink: 0; width: 18px; height: 18px;
        margin-top: 1px;
        accent-color: var(--focus); cursor: pointer;
      }
      .ss-pin {
        flex-shrink: 0; background: transparent; border: none;
        color: #536176; cursor: pointer;
        font-size: 14px; line-height: 1; padding: 2px 4px;
        border-radius: 4px;
      }
      .ss-pin:hover { background: #eee5d9; color: var(--heading); }
      .ss-pin.on { color: var(--heading); }
      .ss-pin.on:hover { background: #F5DAD4; color: #A04438; }
      .ss-label-wrap { flex: 1; min-width: 0; }
      .ss-label {
        display: block;
        font-size: 13px; font-weight: 700; color: #172b48;
        cursor: text; padding: 2px 6px; border-radius: 4px;
        border: 1px dashed transparent;
        word-wrap: break-word; overflow-wrap: break-word;
      }
      .ss-label:hover { background: #eee5d9; border-color: rgba(0, 0, 0, 0.08); }
      .ss-label.placeholder { color: #536176; font-weight: 400; font-style: italic; }
      .ss-label-input {
        width: 100%; font: inherit; font-size: 13px; font-weight: 600;
        color: #172b48; background: white;
        border: 1px solid var(--focus); border-radius: 6px;
        padding: 4px 8px; outline: none;
        box-shadow: 0 0 0 3px #eee5d9;
        box-sizing: border-box;
      }
      .ss-text {
        font-size: 13px; color: #172b48; line-height: 1.5;
        max-height: 110px; overflow: hidden;
        display: -webkit-box; -webkit-line-clamp: 5; -webkit-box-orient: vertical;
        cursor: pointer;
      }
      .ss-text:hover { color: var(--heading); }
      .ss-text mark.search-hit {
        background: #764141; color: #172b48; padding: 0 2px; border-radius: 3px;
      }

      .ss-meta {
        font-size: 11px; color: #4f5c70;
        display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
      }
      .ss-meta .favicon {
        width: 14px; height: 14px; border-radius: 3px;
        flex-shrink: 0; vertical-align: middle;
        background: #eee5d9;
      }
      .ss-meta a {
        color: var(--heading); text-decoration: none;
        max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .ss-meta a:hover { text-decoration: underline; }
      .ss-meta .when { opacity: 0.7; font-style: italic; }

      .ss-tags {
        display: flex; flex-wrap: wrap; gap: 4px; align-items: center;
      }
      .ss-tag {
        background: #eee5d9; color: #764141; border: 1px solid #dbcebf;
        border-radius: 999px; font: inherit; font-size: 10.5px; font-weight: 600;
        padding: 1px 8px; cursor: pointer;
        display: inline-flex; align-items: center; gap: 3px;
      }
      .ss-tag:hover { background: #dbcebf; }
      .ss-tag .x {
        opacity: 0.5; font-size: 11px; line-height: 1;
      }
      .ss-tag:hover .x { opacity: 1; }
      .ss-tag-add {
        background: transparent; color: #536176; border: 1px dashed #D1D5DB;
        border-radius: 999px; font: inherit; font-size: 10.5px;
        padding: 1px 8px; cursor: pointer;
      }
      .ss-tag-add:hover { background: #eee5d9; color: var(--heading); border-color: var(--focus); }
      .ss-tag-input {
        width: 100%; font: inherit; font-size: 12px;
        color: #172b48; background: white;
        border: 1px solid var(--focus); border-radius: 6px;
        padding: 4px 8px; outline: none;
        box-shadow: 0 0 0 3px #eee5d9;
        box-sizing: border-box;
      }

      .ss-item-actions { display: flex; gap: 6px; margin-top: 2px; flex-wrap: wrap; }
      .ss-item-actions button {
        font: inherit; font-size: 11px; padding: 4px 10px;
        border-radius: 999px; cursor: pointer; border: 1px solid;
      }
      .ss-item-actions .use { background: #eee5d9; color: var(--heading); border-color: rgba(0, 0, 0, 0.08); }
      .ss-item-actions .use:hover { background: rgba(0, 0, 0, 0.05); }
      .ss-item-actions .find { background: #eee5d9; color: #764141; border-color: #dbcebf; }
      .ss-item-actions .find:hover { background: #dbcebf; }
      .ss-item-actions .rm { background: #FBE9E5; color: #A04438; border-color: #E8C4BD; }
      .ss-item-actions .rm:hover { background: #F5DAD4; }

      .ss-foot {
        padding: 10px 18px; border-top: 1px solid rgba(0, 0, 0, 0.05);
        font-size: 11px; color: #536176; text-align: center;
      }
      .ss-foot kbd {
        background: #eee5d9; color: #172b48; border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 4px; padding: 1px 5px; font-size: 10px;
        font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
        margin: 0 1px;
      }

      .ss-export-menu {
        position: absolute; top: 50px; right: 14px;
        background: white; border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 10px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.08);
        padding: 6px; z-index: 6;
        display: none; flex-direction: column; gap: 2px; min-width: 200px;
      }
      .ss-export-menu.show { display: flex; }
      .ss-export-menu button {
        background: transparent; border: none; cursor: pointer;
        font: inherit; font-size: 12px; color: #172b48;
        padding: 7px 10px; border-radius: 6px; text-align: left;
        display: flex; align-items: center; gap: 8px;
      }
      .ss-export-menu button:hover { background: #eee5d9; }
      .ss-export-menu .sep { height: 1px; background: rgba(0, 0, 0, 0.05); margin: 4px 0; }

      .ss-undo-toast {
        position: fixed; left: 24px; bottom: 24px; z-index: 2147483647;
        background: #172b48; color: white;
        padding: 10px 14px; border-radius: 999px;
        font: 500 12px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        box-shadow: 0 8px 24px rgba(0,0,0,0.25);
        display: flex; align-items: center; gap: 12px;
        max-width: 360px;
        opacity: 0; transform: translateY(10px);
        transition: opacity 0.25s ease, transform 0.25s ease;
      }
      .ss-undo-toast.show { opacity: 1; transform: translateY(0); }
      .ss-undo-toast .msg { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .ss-undo-toast .undo {
        background: transparent; border: 1px solid var(--focus); color: rgba(0, 0, 0, 0.08);
        font: inherit; font-size: 11px; font-weight: 700;
        padding: 3px 10px; border-radius: 999px; cursor: pointer;
        flex-shrink: 0;
      }
      .ss-undo-toast .undo:hover { background: #172b48; color: white; border-color: var(--focus); }


      .hl-clear {
        position: fixed; right: 24px; top: 24px;
        background: #eee5d9; color: #764141;
        border: 1px solid #9A7A20;
        padding: 8px 14px; border-radius: 999px;
        font: inherit; font-size: 12px; font-weight: 600;
        box-shadow: 0 6px 18px rgba(154, 122, 32, 0.15);
        cursor: pointer;
        display: none; align-items: center; gap: 6px;
        z-index: 5; pointer-events: none;
        animation: pop 0.2s cubic-bezier(.4,1.5,.6,1);
      }
      .hl-clear.show { display: inline-flex; pointer-events: auto; }
      .hl-clear:hover { background: #dbcebf; }
      .hl-clear .x {
        background: #9A7A20; color: white; border-radius: 999px;
        width: 16px; height: 16px; display: inline-flex;
        align-items: center; justify-content: center;
        font-size: 12px; line-height: 1;
      }

      .flashcard-backdrop {
        position: fixed; inset: 0;
        background: rgba(0, 0, 0, 0.20);
        backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px);
        opacity: 0; pointer-events: none;
        transition: opacity 0.2s ease;
        z-index: 10;
      }
      .flashcard-backdrop.show { opacity: 1; pointer-events: auto; }
      .flashcard {
        position: fixed; left: 50%; top: 50%;
        width: min(560px, 92vw); max-height: 80vh;
        background: #f6f1e9;
        border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 20px;
        box-shadow:
          0 24px 64px rgba(0, 0, 0, 0.18),
          0 2px 10px rgba(0, 0, 0, 0.06);
        display: flex; flex-direction: column;
        overflow: hidden;
        opacity: 0; pointer-events: none;
        transform: translate(-50%, -50%) scale(0.6) rotateY(-12deg);
        transition: opacity 0.28s ease, transform 0.42s cubic-bezier(.34,1.56,.64,1);
        z-index: 11;
      }
      .flashcard.show {
        opacity: 1; pointer-events: auto;
        transform: translate(-50%, -50%) scale(1) rotateY(0);
      }
      .fc-head {
        padding: 16px 22px; border-bottom: 1px solid rgba(0, 0, 0, 0.05);
        display: flex; justify-content: space-between; align-items: center; gap: 8px;
      }
      .fc-title {
        font-weight: 800; color: #172b48; font-size: 19px;
        letter-spacing: -0.01em;
        text-decoration: underline;
        text-decoration-color: var(--focus);
        text-decoration-thickness: 2.5px;
        text-underline-offset: 5px;
        flex: 1; overflow: hidden; text-overflow: ellipsis;
        padding: 2px 6px;
        border-radius: 6px;
        cursor: text;
        border: 1px dashed transparent;
      }
      .fc-title:hover { background: #eee5d9; border-color: rgba(0, 0, 0, 0.08); }
      .fc-title.placeholder {
        color: #536176; font-style: italic; font-weight: 400;
        text-decoration: none;
      }
      .fc-title-input {
        flex: 1; font: inherit; font-size: 19px; font-weight: 800;
        color: #172b48; background: white;
        border: 1px solid var(--focus); border-radius: 8px;
        padding: 4px 8px; outline: none;
        box-shadow: 0 0 0 3px #eee5d9;
        letter-spacing: -0.01em;
      }
      .fc-head .x {
        background: transparent; border: none; cursor: pointer; color: #536176;
        font-size: 22px; line-height: 1; padding: 4px 8px; border-radius: 8px;
        flex-shrink: 0;
      }
      .fc-head .x:hover { background: #eee5d9; color: var(--heading); }
      .fc-body {
        padding: 22px; overflow-y: auto; flex: 1;
        font-size: 15px; line-height: 1.7; color: #172b48;
        font-family: Georgia, "Times New Roman", serif;
      }
      .fc-body.plain { white-space: pre-wrap; }
      .fc-body h3, .fc-body h4, .fc-body h5 {
        margin: 14px 0 6px; color: #172b48; line-height: 1.3;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      }
      .fc-body h3 { font-size: 18px; font-weight: 700; }
      .fc-body h4 { font-size: 16px; font-weight: 700; }
      .fc-body h5 { font-size: 13px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--heading); }
      .fc-body p { margin: 8px 0; }
      .fc-body ul, .fc-body ol { margin: 10px 0; padding-left: 26px; }
      .fc-body li { margin: 4px 0; }
      .fc-body li::marker { color: var(--heading); }
      .fc-body strong { color: #172b48; font-weight: 700; }
      .fc-body em { color: #172b48; }
      .fc-body code {
        background: #eee5d9; border: 1px solid rgba(0, 0, 0, 0.08); padding: 1px 6px;
        border-radius: 4px; font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 13px;
      }
      .fc-body blockquote {
        border-left: 4px solid var(--focus); background: #eee5d9;
        margin: 14px 0; padding: 0;
        border-radius: 0 10px 10px 0;
        color: #172b48;
        overflow: hidden;
      }
      .fc-body blockquote::before {
        content: "📖 word-for-word from the source";
        display: block;
        background: #172b48; color: #f6f1e9;
        font-size: 10px; font-weight: 800;
        text-transform: uppercase; letter-spacing: 0.1em;
        padding: 4px 12px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      }
      .fc-body blockquote p { margin: 0; padding: 8px 14px; font-style: italic; }
      .fc-body blockquote p + p { padding-top: 0; }
      .fc-meta {
        padding: 10px 22px;
        border-top: 1px solid rgba(0, 0, 0, 0.05);
        font-size: 11px; color: #4f5c70;
        display: flex; justify-content: space-between; align-items: center; gap: 8px;
      }
      .fc-meta .when { font-style: italic; opacity: 0.8; }
      .fc-meta a {
        color: var(--heading); text-decoration: none; word-break: break-all;
        max-width: 70%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .fc-meta a:hover { text-decoration: underline; }
      .fc-actions {
        padding: 12px 22px; border-top: 1px solid rgba(0, 0, 0, 0.05);
        display: flex; gap: 6px; flex-wrap: wrap;
      }
      .fc-actions button {
        font: inherit; font-size: 12px; font-weight: 500;
        padding: 6px 12px; border-radius: 999px; cursor: pointer; border: 1px solid;
      }
      .fc-actions .fc-edit { background: #eee5d9; color: var(--heading); border-color: rgba(0, 0, 0, 0.08); }
      .fc-actions .fc-edit:hover { background: rgba(0, 0, 0, 0.05); }
      .fc-actions .fc-find { background: #eee5d9; color: #764141; border-color: #dbcebf; }
      .fc-actions .fc-find:hover { background: #dbcebf; }
      .fc-actions .fc-use { background: #172b48; color: white; border-color: var(--focus); }
      .fc-actions .fc-use:hover { background: #172b48; }
      .fc-actions .fc-rm { background: #FBE9E5; color: #A04438; border-color: #E8C4BD; }
      .fc-actions .fc-rm:hover { background: #F5DAD4; }

      .backdrop {
        position: fixed; inset: 0;
        background: rgba(0, 0, 0, 0.20);
        backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px);
        opacity: 0; pointer-events: none;
        transition: opacity 0.2s ease;
        z-index: 1;
      }
      .root[data-state="scanning"] .backdrop,
      .root[data-state="results"]  .backdrop { opacity: 1; pointer-events: auto; }

      .modal {
        position: fixed; left: 50%; top: 50%;
        width: min(680px, 92vw); max-height: 80vh;
        background: #f6f1e9;
        border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 22px;
        box-shadow:
          0 24px 64px rgba(0, 0, 0, 0.18),
          0 2px 10px rgba(0, 0, 0, 0.06);
        display: flex; flex-direction: column;
        overflow: hidden;
        opacity: 0; pointer-events: none;
        transform: translate(-50%, -50%) scale(0.7);
        transition: opacity 0.28s ease, transform 0.32s cubic-bezier(.34,1.56,.64,1);
        z-index: 2;
      }
      .root[data-state="scanning"] .modal,
      .root[data-state="results"]  .modal {
        opacity: 1; pointer-events: auto;
        transform: translate(-50%, -50%) scale(1);
      }
      .modal-head {
        display: flex; align-items: center; justify-content: space-between;
        padding: 14px 18px; border-bottom: 1px solid rgba(0, 0, 0, 0.05);
      }
      .modal-title {
        display: flex; align-items: center; gap: 8px;
        font-weight: 700; color: var(--heading); font-size: 15px;
      }
      .modal-title .dot {
        width: 8px; height: 8px; border-radius: 999px; background: #172b48;
        box-shadow: 0 0 0 0 rgba(153, 61, 60,0.6);
        animation: pulseDot 1.6s ease-in-out infinite;
      }
      .root[data-state="results"] .modal-title .dot { animation: none; background: #172b48; box-shadow: none; }
      @keyframes pulseDot {
        0%,100% { box-shadow: 0 0 0 0 rgba(153, 61, 60,0.6); }
        50%     { box-shadow: 0 0 0 8px rgba(153, 61, 60,0); }
      }
      .modal-head .badge { background: #eee5d9; color: #172b48; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; margin-left: 6px; }
      .modal-head .x {
        background: rgba(0, 0, 0, 0.06);
        border: 1px solid rgba(0, 0, 0, 0.05);
        cursor: pointer; color: rgba(0, 0, 0, 0.6);
        font-size: 18px; line-height: 1;
        width: 30px; height: 30px;
        display: inline-flex; align-items: center; justify-content: center;
        padding: 0; border-radius: 999px;
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        transition: background 0.15s ease, color 0.15s ease, transform 0.1s ease;
      }
      .modal-head .x:hover {
        background: rgba(0, 0, 0, 0.12);
        color: #172b48;
      }
      .modal-head .x:active { transform: scale(0.92); }
      .modal-question {
        padding: 10px 18px;
        background: #eee5d9; color: #172b48;
        font-style: italic; font-size: 13px;
        border-bottom: 1px solid rgba(0, 0, 0, 0.05); display: none;
      }
      .modal-question.show { display: block; }
      .modal-body {
        padding: 20px 24px; overflow-y: auto; flex: 1;
        line-height: 1.7; font-size: 15px;
        color: #172b48;
        font-feature-settings: "ss01", "ss02", "kern";
      }
      .modal-body > *:first-child { margin-top: 0; }
      .modal-body > *:last-child { margin-bottom: 0; }
      .modal-body.streaming::after {
        content: "▎"; color: var(--heading); animation: blinkCursor 1s steps(2) infinite; margin-left: 1px;
      }
      @keyframes blinkCursor { 50% { opacity: 0; } }
      .modal-body h3, .modal-body h4, .modal-body h5 {
        margin: 22px 0 8px; color: #172b48; line-height: 1.3;
        letter-spacing: -0.005em;
      }
      .modal-body h3 { font-size: 19px; font-weight: 700; }
      .modal-body h4 { font-size: 16px; font-weight: 700; }
      .modal-body h5 {
        font-size: 11px; font-weight: 700;
        text-transform: uppercase; letter-spacing: 0.08em;
        color: var(--heading);
        margin-top: 20px;
      }
      .modal-body p { margin: 10px 0; }
      .modal-body ul, .modal-body ol { margin: 12px 0; padding-left: 26px; }
      .modal-body li { margin: 6px 0; padding-left: 4px; }
      .modal-body li::marker { color: var(--heading); font-weight: 700; }
      .modal-body li > p { margin: 4px 0; }
      .modal-body strong { font-weight: 700; }
      .modal-body em { font-style: italic; }
      .modal-body a { color: var(--heading); text-decoration: underline; text-underline-offset: 2px; }
      .modal-body a:hover { color: var(--heading); }
      .modal-body code {
        background: #eee5d9; border: 1px solid rgba(0, 0, 0, 0.08); padding: 1px 6px;
        border-radius: 5px;
        font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
        font-size: 13px;
        color: #172b48;
      }
      .modal-body hr {
        border: none; border-top: 1px solid rgba(0, 0, 0, 0.08);
        margin: 18px 0;
      }
      .modal-body.error {
        color: #172b48;
        font-size: 14px; font-style: normal;
        padding: 24px;
        background: rgba(160, 68, 56, 0.04);
        border: 1px solid rgba(160, 68, 56, 0.12);
        border-radius: 12px;
        margin: 16px 22px;
      }
      .error-card {
        display: flex; flex-direction: column;
        align-items: center; text-align: center;
        gap: 10px; padding: 22px 20px;
      }
      .error-card .icon {
        font-size: 36px; line-height: 1;
        margin-bottom: 4px;
        opacity: 0.9;
      }
      .error-card .title {
        font-size: 16px; font-weight: 700; color: #172b48;
        line-height: 1.3;
      }
      .error-card .message {
        font-size: 13px; color: #555555;
        line-height: 1.55; max-width: 360px;
      }
      .error-card .actions {
        display: flex; gap: 8px; flex-wrap: wrap;
        justify-content: center;
        margin-top: 10px;
      }
      .error-card .err-btn {
        font: inherit; font-size: 12px; font-weight: 600;
        padding: 7px 14px; border-radius: 999px;
        border: 1px solid rgba(0, 0, 0, 0.10);
        background: white; color: #172b48; cursor: pointer;
        transition: background 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
      }
      .error-card .err-btn:hover {
        background: #eee5d9; border-color: rgba(0, 0, 0, 0.18);
      }
      .error-card .err-btn:active { transform: scale(0.97); }
      .error-card .err-btn.primary {
        background: #172b48; color: #f6f1e9; border-color: var(--focus);
        box-shadow: 0 2px 8px rgba(153, 61, 60, 0.20);
      }
      .error-card .err-btn.primary:hover {
        background: #172b48; border-color: var(--focus);
      }
      .error-card .debug-toggle {
        font-size: 11px; color: #536176; cursor: pointer;
        margin-top: 6px; background: none; border: none; padding: 4px;
        text-decoration: underline; opacity: 0.7;
      }
      .error-card .debug-toggle:hover { opacity: 1; }
      .error-card .debug-detail {
        font-size: 11px; color: #888888;
        max-width: 380px; word-break: break-word;
        margin-top: 4px; padding: 8px 10px;
        background: rgba(0, 0, 0, 0.04); border-radius: 6px;
        font-family: ui-monospace, "SF Mono", Menlo, monospace;
        line-height: 1.4; display: none;
      }
      .error-card .debug-detail.show { display: block; }
      .root[data-theme="dark"] .error-card .title { color: #f6f1e9 !important; }
      .root[data-theme="dark"] .error-card .message { color: #D0D1D5 !important; }
      .root[data-theme="dark"] .error-card .err-btn {
        background: rgba(255, 255, 255, 0.06) !important;
        color: #f6f1e9 !important;
        border-color: rgba(255, 255, 255, 0.12) !important;
      }
      .root[data-theme="dark"] .error-card .err-btn:hover {
        background: rgba(255, 255, 255, 0.12) !important;
      }
      .root[data-theme="dark"] .error-card .err-btn.primary {
        background: #172b48 !important; color: #f6f1e9 !important;
        border-color: var(--focus) !important;
        box-shadow: 0 2px 12px rgba(153, 61, 60, 0.35) !important;
      }
      .root[data-theme="dark"] .error-card .err-btn.primary:hover {
        background: var(--accent-hover) !important;
        color: var(--on-accent) !important;
      }
      .root[data-theme="dark"] .error-card .debug-toggle { color: #b7bdc8 !important; }
      .root[data-theme="dark"] .error-card .debug-detail {
        background: rgba(255, 255, 255, 0.05) !important;
        color: #cbc4bc !important;
      }
      .modal-body.empty { display: none; }

      .modal-body .quote-jump {
        display: inline-flex; align-items: center; gap: 6px;
        background: #eee5d9; color: #764141;
        border: 1.5px solid #dbcebf;
        border-radius: 999px;
        padding: 5px 14px 5px 10px;
        margin: 8px 0;
        font: inherit; font-size: 12px; font-weight: 600;
        cursor: pointer; text-align: left;
        transition: background 0.15s ease, border-color 0.15s ease,
                    transform 0.1s ease, filter 0.15s ease;
      }
      .modal-body .quote-jump:hover {
        background: #dbcebf; border-color: #9A7A20;
        transform: translateX(2px);
      }
      .modal-body .quote-jump:active { transform: translateX(0) scale(0.98); }
      .modal-body .quote-jump .qj-icon { font-size: 14px; flex-shrink: 0; line-height: 1; }
      .modal-body .quote-jump .qj-jump {
        flex-shrink: 0; letter-spacing: 0.01em;
      }
      .modal-body .quote-jump.unverified {
        background: #eee5d9; color: #536176;
        border-color: rgba(0, 0, 0, 0.08);
        opacity: 0.85;
      }
      .modal-body .quote-jump.unverified:hover {
        background: #ECECEA; border-color: rgba(0, 0, 0, 0.14);
        opacity: 1;
      }

      .modal-thinking {
        padding: 22px; text-align: center; color: #4f5c70; font-style: italic;
      }
      .modal-thinking .dots span {
        display: inline-block; width: 6px; height: 6px; margin: 0 2px;
        background: #172b48; border-radius: 999px;
        animation: thinkBounce 1.2s infinite ease-in-out;
      }
      .modal-thinking .dots span:nth-child(2) { animation-delay: 0.15s; }
      .modal-thinking .dots span:nth-child(3) { animation-delay: 0.3s; }
      @keyframes thinkBounce {
        0%, 60%, 100% { transform: translateY(0); opacity: 0.7; }
        30%           { transform: translateY(-6px); opacity: 1; }
      }
      .modal-thinking-text { display: block; margin-top: 8px; font-size: 13px; }
      .modal-thinking-url { display: block; margin-top: 4px; font-size: 11px; color: var(--heading); word-break: break-all; opacity: 0.7; font-style: normal; }
      .crawl-progress {
        display: none;
        width: 70%; max-width: 320px;
        height: 3px; margin: 14px auto 0;
        background: rgba(0, 0, 0, 0.08);
        border-radius: 999px; overflow: hidden;
      }
      .crawl-progress.show { display: block; }
      .crawl-progress-bar {
        height: 100%; width: 0%;
        background: linear-gradient(90deg, var(--focus), var(--focus));
        border-radius: 999px;
        transition: width 0.4s cubic-bezier(.22, 1, .36, 1);
      }
      .root[data-state="scanning"] .modal-thinking { display: block; }
      .root[data-state="results"]  .modal-thinking { display: none; }

      .followup {
        display: none; gap: 6px; padding: 10px 18px;
        border-top: 1px solid rgba(0, 0, 0, 0.05);
        background: #eee5d9;
      }
      .root[data-state="results"] .followup { display: flex; }
      .followup input {
        flex: 1; font: inherit; font-size: 13px; color: #172b48;
        border: 1px solid rgba(0, 0, 0, 0.08); border-radius: 999px;
        padding: 7px 14px; background: white; outline: none;
      }
      .followup input:focus { border-color: var(--focus); box-shadow: 0 0 0 3px #eee5d9; }
      .followup input::placeholder { color: #a45b57; font-style: italic; }
      .followup input:disabled { opacity: 0.5; cursor: wait; }
      .followup button {
        background: #172b48; color: white; border: none;
        font: inherit; font-size: 13px; font-weight: 600;
        padding: 7px 14px; border-radius: 999px; cursor: pointer;
      }
      .followup button:hover { background: #172b48; }
      .followup button:disabled { opacity: 0.5; cursor: wait; background: #172b48; }

      .modal-foot {
        padding: 12px 18px; border-top: 1px solid rgba(0, 0, 0, 0.05);
        display: flex; align-items: center; justify-content: flex-end; gap: 10px;
        flex-wrap: wrap;
      }
      .sources { font-size: 11px; color: #4f5c70; flex: 1; min-width: 0; }
      .sources b { color: #172b48; font-weight: 600; }
      .sources a { color: var(--heading); text-decoration: none; display: block; word-break: break-all; margin-top: 2px; }
      .sources a:hover { text-decoration: underline; }
      .actions { display: flex; gap: 6px; flex-wrap: wrap; }
      .ghost {
        background: #eee5d9; color: var(--heading); border: 1px solid rgba(0, 0, 0, 0.08);
        font: inherit; font-size: 12px; padding: 6px 12px; border-radius: 999px; cursor: pointer;
      }
      .ghost:hover { background: rgba(0, 0, 0, 0.08); }
      .ghost:disabled { opacity: 0.4; cursor: not-allowed; }
      .save-primary {
        background: #172b48; color: #f6f1e9; border: 1px solid var(--focus);
        font: inherit; font-size: 12px; font-weight: 600;
        padding: 6px 14px; border-radius: 999px; cursor: pointer;
        transition: background 0.15s ease;
      }
      .save-primary:hover { background: #172b48; border-color: var(--focus); }
      .save-primary:disabled { opacity: 0.4; cursor: not-allowed; }

      .root[data-theme="dark"] {
        color: #f6f1e9;
      }
      .root[data-theme="dark"] .card,
      .root[data-theme="dark"] .modal,
      .root[data-theme="dark"] .flashcard,
      .root[data-theme="dark"] .stash-sidebar,
      .root[data-theme="dark"] .mini-handle,
      .root[data-theme="dark"] .resurface-card,
      .root[data-theme="dark"] .stash-btn,
      .root[data-theme="dark"] .ss-list-row {
        background: #22344d !important;
        color: #f6f1e9 !important;
        border-color: rgba(255, 255, 255, 0.12) !important;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45) !important;
      }
      .root[data-theme="dark"] .modal-body,
      .root[data-theme="dark"] .scope-toggle,
      .root[data-theme="dark"] .modal-thinking,
      .root[data-theme="dark"] .ss-search,
      .root[data-theme="dark"] .resurface-card:hover {
        background: #15243a !important;
        color: #f6f1e9 !important;
        border-color: rgba(255, 255, 255, 0.10) !important;
      }
      .root[data-theme="dark"] input,
      .root[data-theme="dark"] textarea,
      .root[data-theme="dark"] select,
      .root[data-theme="dark"] .prompt {
        background: #15243a !important;
        color: #f6f1e9 !important;
        border-color: rgba(255, 255, 255, 0.15) !important;
        caret-color: var(--focus);
      }
      .root[data-theme="dark"] input::placeholder,
      .root[data-theme="dark"] textarea::placeholder {
        color: #b7bdc8 !important;
      }
      .root[data-theme="dark"] input:focus,
      .root[data-theme="dark"] textarea:focus,
      .root[data-theme="dark"] .prompt:focus {
        border-color: var(--focus) !important;
        box-shadow: 0 0 0 4px rgba(153, 61, 60, 0.18) !important;
      }
      .root[data-theme="dark"] .scope-hint,
      .root[data-theme="dark"] .scanModeHint {
        color: #ECEDF0 !important;
        font-weight: 500 !important;
      }
      .root[data-theme="dark"] .hint,
      .root[data-theme="dark"] .sub {
        color: #DCDDE0 !important;          
      }
      .root[data-theme="dark"] .footer,
      .root[data-theme="dark"] .ss-empty,
      .root[data-theme="dark"] .ss-row-meta,
      .root[data-theme="dark"] .mode-card .mode-desc,
      .root[data-theme="dark"] .mode-card .mode-meta,
      .root[data-theme="dark"] .modal-thinking-url,
      .root[data-theme="dark"] .ss-row-url {
        color: #cbc4bc !important;          
      }
      .root[data-theme="dark"] .ss-row-label,
      .root[data-theme="dark"] .ss-row-text,
      .root[data-theme="dark"] .modal-question,
      .root[data-theme="dark"] .modal-body {
        color: #f6f1e9 !important;
      }
      .root[data-theme="dark"] .scope-opt {
        color: #cbc4bc !important;
      }
      .root[data-theme="dark"] .scope-opt:hover { color: #f6f1e9 !important; }
      .root[data-theme="dark"] .scope-opt.active {
        background: rgba(153, 61, 60, 0.15) !important;
        color: var(--heading) !important;
      }
      .root[data-theme="dark"] .ss-list-row + .ss-list-row,
      .root[data-theme="dark"] .modal-head,
      .root[data-theme="dark"] .card-head,
      .root[data-theme="dark"] .ss-head,
      .root[data-theme="dark"] .ss-footer,
      .root[data-theme="dark"] .modal-foot {
        border-color: rgba(255, 255, 255, 0.10) !important;
      }
      .root[data-theme="dark"] .ss-list-row.selected {
        background: rgba(153, 61, 60, 0.15) !important;
      }
      .root[data-theme="dark"] .backdrop {
        background: rgba(0, 0, 0, 0.55) !important;
      }
      .root[data-theme="dark"] .modal-body.error {
        color: #FF9A9A !important;
      }
      .root[data-theme="dark"] .quote-jump {
        background: rgba(153, 61, 60, 0.18) !important;
        color: #f4c8bf !important;
        border-color: rgba(153, 61, 60, 0.30) !important;
      }
      .root[data-theme="dark"] .quote-jump:hover {
        background: rgba(153, 61, 60, 0.28) !important;
      }
      .root[data-theme="dark"] .crawl-progress {
        background: rgba(255, 255, 255, 0.08) !important;
      }
      .root[data-theme="dark"] .resurface-card {
        background: var(--surface) !important;
      }
      .root[data-theme="dark"] .resurface-card .rc-label {
        color: var(--ink);
      }
      .root[data-theme="dark"] :is(.resurface-head, .resurface-reroll, .rc-text, .rc-when) {
        color: var(--ink-muted);
      }
      .root[data-theme="dark"] .hl-clear {
        background: #22344d !important;
        color: #f6f1e9 !important;
        border-color: rgba(255, 255, 255, 0.15) !important;
      }

      .root[data-theme="dark"] .ss-item {
        background: #22344d !important;
        color: #f6f1e9 !important;
        border-color: rgba(255, 255, 255, 0.12) !important;
      }
      .root[data-theme="dark"] .ss-item:hover {
        border-color: var(--focus) !important;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4) !important;
      }
      .root[data-theme="dark"] .ss-item.selected {
        background: #30425b !important;
        border-color: var(--focus) !important;
        box-shadow: 0 0 0 1px var(--focus) inset !important;
      }
      .root[data-theme="dark"] .ss-label {
        color: #f6f1e9 !important;
      }
      .root[data-theme="dark"] .ss-label:hover {
        background: rgba(255, 255, 255, 0.06) !important;
        border-color: rgba(255, 255, 255, 0.12) !important;
      }
      .root[data-theme="dark"] .ss-label.placeholder {
        color: #b7bdc8 !important;
      }
      .root[data-theme="dark"] .ss-label-input {
        background: #15243a !important;
        color: #f6f1e9 !important;
        box-shadow: 0 0 0 3px rgba(153, 61, 60, 0.15) !important;
      }
      .root[data-theme="dark"] .ss-text {
        color: #f0e9e0 !important;
      }
      .root[data-theme="dark"] .ss-text:hover { color: #efaaa1 !important; }
      .root[data-theme="dark"] .ss-text mark.search-hit {
        background: #4a2b37 !important;
        color: #FFE066 !important;
      }
      .root[data-theme="dark"] .ss-meta {
        color: #cbc4bc !important;
      }
      .root[data-theme="dark"] .ss-meta .favicon {
        background: rgba(255, 255, 255, 0.08) !important;
      }
      .root[data-theme="dark"] .ss-pin {
        color: #b7bdc8 !important;
      }
      .root[data-theme="dark"] .ss-pin:hover {
        background: rgba(255, 255, 255, 0.08) !important;
        color: var(--heading) !important;
      }
      .root[data-theme="dark"] .ss-title { color: #f6f1e9 !important; }
      .root[data-theme="dark"] .ss-head .head-btn {
        background: rgba(255, 255, 255, 0.06) !important;
        color: #cbc4bc !important;
        border-color: rgba(255, 255, 255, 0.10) !important;
      }
      .root[data-theme="dark"] .ss-head .head-btn:hover {
        background: rgba(153, 61, 60, 0.12) !important;
        color: var(--heading) !important;
      }
      .root[data-theme="dark"] .ss-search,
      .root[data-theme="dark"] .ss-sort {
        background: #15243a !important;
        color: #f6f1e9 !important;
        border-color: rgba(255, 255, 255, 0.15) !important;
      }
      .root[data-theme="dark"] .ss-search::placeholder { color: #b7bdc8 !important; }
      .root[data-theme="dark"] .ss-search:focus,
      .root[data-theme="dark"] .ss-sort:focus {
        border-color: var(--focus) !important;
        box-shadow: 0 0 0 3px rgba(153, 61, 60, 0.18) !important;
      }
      .root[data-theme="dark"] .ss-empty,
      .root[data-theme="dark"] .ss-empty-search {
        color: #cbc4bc !important;
      }
      .root[data-theme="dark"] .ss-empty b,
      .root[data-theme="dark"] .ss-empty-search b {
        color: #f6f1e9 !important;
      }
      .root[data-theme="dark"] .ss-tag {
        background: rgba(245, 200, 100, 0.15) !important;
        color: #FFE066 !important;
        border-color: rgba(245, 200, 100, 0.25) !important;
      }
      .root[data-theme="dark"] .ss-tag:hover {
        background: rgba(245, 200, 100, 0.25) !important;
      }
      .root[data-theme="dark"] .ss-tag-add {
        color: #b7bdc8 !important;
        border-color: rgba(255, 255, 255, 0.20) !important;
      }
      .root[data-theme="dark"] .ss-tag-add:hover {
        background: rgba(255, 255, 255, 0.06) !important;
        color: var(--heading) !important;
      }
      .root[data-theme="dark"] .ss-tag-input {
        background: #15243a !important;
        color: #f6f1e9 !important;
      }
      .root[data-theme="dark"] .ss-tagfilter .label { color: #cbc4bc !important; }
      .root[data-theme="dark"] .ss-tag-pill {
        background: rgba(255, 255, 255, 0.06) !important;
        color: #f6f1e9 !important;
        border-color: rgba(255, 255, 255, 0.10) !important;
      }
      .root[data-theme="dark"] .ss-tag-pill:hover {
        background: rgba(255, 255, 255, 0.10) !important;
      }
      .root[data-theme="dark"] .ss-clear {
        background: rgba(255, 100, 100, 0.10) !important;
        color: #FF9A9A !important;
        border-color: rgba(255, 100, 100, 0.25) !important;
      }
      .root[data-theme="dark"] .ss-clear:hover {
        background: rgba(255, 100, 100, 0.18) !important;
      }

      .root[data-theme="dark"] .flashcard {
        background: #22344d !important;
        color: #f6f1e9 !important;
        border-color: rgba(255, 255, 255, 0.12) !important;
      }
      .root[data-theme="dark"] .flashcard-backdrop {
        background: rgba(0, 0, 0, 0.65) !important;
      }
      .root[data-theme="dark"] .fc-title { color: #f6f1e9 !important; }
      .root[data-theme="dark"] .fc-title:hover {
        background: rgba(255, 255, 255, 0.06) !important;
        border-color: rgba(255, 255, 255, 0.10) !important;
      }
      .root[data-theme="dark"] .fc-title.placeholder { color: #b7bdc8 !important; }
      .root[data-theme="dark"] .fc-title-input {
        background: #15243a !important;
        color: #f6f1e9 !important;
      }
      .root[data-theme="dark"] .fc-body { color: #f0e9e0 !important; }
      .root[data-theme="dark"] .fc-body :is(h3, h4, h5, a) { color: var(--heading); }
      .root[data-theme="dark"] .fc-body :is(strong, em) { color: inherit; }
      .root[data-theme="dark"] .fc-body blockquote {
        background: var(--surface-muted);
        border-left-color: var(--focus);
        color: var(--ink);
      }
      .root[data-theme="dark"] .fc-body blockquote::before {
        background: var(--surface);
        color: var(--ink-muted);
      }
      .root[data-theme="dark"] .fc-body code,
      .root[data-theme="dark"] .fc-body pre {
        background: #15243a !important;
        color: #f6f1e9 !important;
      }
      .root[data-theme="dark"] .fc-head .x {
        background: rgba(255, 255, 255, 0.06) !important;
        color: #cbc4bc !important;
      }
      .root[data-theme="dark"] .fc-head .x:hover {
        background: rgba(255, 255, 255, 0.12) !important;
        color: var(--heading) !important;
      }
      .root[data-theme="dark"] .fc-actions .fc-edit {
        background: rgba(255, 255, 255, 0.06) !important;
        color: #efaaa1 !important;
        border-color: rgba(255, 255, 255, 0.12) !important;
      }
      .root[data-theme="dark"] .fc-actions .fc-edit:hover {
        background: rgba(255, 255, 255, 0.12) !important;
        color: #f6f1e9 !important;
      }
      .root[data-theme="dark"] .fc-actions .fc-find {
        background: rgba(245, 200, 100, 0.16) !important;
        color: #FFE4A8 !important;
        border-color: rgba(245, 200, 100, 0.30) !important;
      }
      .root[data-theme="dark"] .fc-actions .fc-find:hover {
        background: rgba(245, 200, 100, 0.28) !important;
        color: #f6f1e9 !important;
      }
      .root[data-theme="dark"] .fc-actions .fc-rm {
        background: rgba(255, 100, 100, 0.14) !important;
        color: #FF9A9A !important;
        border-color: rgba(255, 100, 100, 0.28) !important;
      }
      .root[data-theme="dark"] .fc-actions .fc-rm:hover {
        background: rgba(255, 100, 100, 0.24) !important;
        color: #f6f1e9 !important;
      }

      .root[data-theme="dark"] .drop {
        background: rgba(255, 255, 255, 0.04) !important;
        color: #cbc4bc !important;
        border-color: rgba(255, 255, 255, 0.10) !important;
      }
      .root[data-theme="dark"] .drop:hover,
      .root[data-theme="dark"] .drop.dragging {
        background: rgba(153, 61, 60, 0.08) !important;
        color: #f6f1e9 !important;
        border-color: var(--focus) !important;
      }
      .root[data-theme="dark"] .docs .doc-chip {
        background: rgba(255, 255, 255, 0.06) !important;
        color: #f6f1e9 !important;
        border-color: rgba(255, 255, 255, 0.10) !important;
      }

      .root[data-theme="dark"] .modal-question {
        background: rgba(255, 255, 255, 0.06) !important;
        color: #f0e9e0 !important;
        border-bottom-color: rgba(255, 255, 255, 0.08) !important;
      }
      .root[data-theme="dark"] .modal-head .badge {
        background: rgba(255, 255, 255, 0.10) !important;
        color: #f6f1e9 !important;
      }
      .root[data-theme="dark"] .ghost {
        background: rgba(255, 255, 255, 0.06) !important;
        color: #efaaa1 !important;
        border-color: rgba(255, 255, 255, 0.12) !important;
      }
      .root[data-theme="dark"] .ghost:hover {
        background: rgba(255, 255, 255, 0.12) !important;
      }
      .root[data-theme="dark"] .ghost:disabled {
        opacity: 0.35 !important;
      }
      .root[data-theme="dark"] .modal-body code {
        background: rgba(255, 255, 255, 0.08) !important;
        color: #f4c8bf !important;
      }
      .root[data-theme="dark"] .modal-body hr {
        border-color: rgba(255, 255, 255, 0.10) !important;
      }
      .root[data-theme="dark"] .sources { color: #cbc4bc !important; }
      .root[data-theme="dark"] .sources b { color: #f6f1e9 !important; }
      .root[data-theme="dark"] .followup input,
      .root[data-theme="dark"] .followup .fuInput {
        background: rgba(255, 255, 255, 0.06) !important;
        color: #f6f1e9 !important;
        border-color: rgba(255, 255, 255, 0.12) !important;
      }
      .root[data-theme="dark"] .followup input::placeholder {
        color: #b7bdc8 !important;
      }
      .root[data-theme="dark"] .followup input:focus {
        border-color: var(--focus) !important;
        box-shadow: 0 0 0 4px rgba(153, 61, 60, 0.18) !important;
      }

      .root[data-theme="dark"] .ss-item-actions .find {
        background: rgba(245, 200, 100, 0.16) !important;
        color: #FFE4A8 !important;
        border-color: rgba(245, 200, 100, 0.30) !important;
      }
      .root[data-theme="dark"] .ss-item-actions .find:hover {
        background: rgba(245, 200, 100, 0.28) !important;
        color: #f6f1e9 !important;
      }
      .root[data-theme="dark"] .ss-item-actions .use {
        background: rgba(153, 61, 60, 0.14) !important;
        color: #efaaa1 !important;
        border-color: rgba(153, 61, 60, 0.28) !important;
      }
      .root[data-theme="dark"] .ss-item-actions .use:hover {
        background: rgba(153, 61, 60, 0.24) !important;
        color: #f6f1e9 !important;
      }
      .root[data-theme="dark"] .ss-item-actions .rm {
        background: rgba(255, 100, 100, 0.14) !important;
        color: #FF9A9A !important;
        border-color: rgba(255, 100, 100, 0.28) !important;
      }
      .root[data-theme="dark"] .ss-item-actions .rm:hover {
        background: rgba(255, 100, 100, 0.24) !important;
        color: #f6f1e9 !important;
      }
      .root[data-theme="dark"] .followup {
        background: #15243a !important;
        border-top-color: rgba(255, 255, 255, 0.08) !important;
      }
      .root[data-theme="dark"] .modal-foot {
        background: transparent !important;
        border-top-color: rgba(255, 255, 255, 0.08) !important;
      }
      .root[data-theme="dark"] .ss-foot {
        color: #b7bdc8 !important;
        border-top-color: rgba(255, 255, 255, 0.08) !important;
      }

      .root[data-theme="dark"] .recent-chip {
        background: rgba(255, 255, 255, 0.06) !important;
        color: #f6f1e9 !important;
        border-color: rgba(255, 255, 255, 0.12) !important;
      }
      .root[data-theme="dark"] .recent-chip:hover {
        background: rgba(255, 255, 255, 0.12) !important;
      }
      .root[data-theme="dark"] .last-answer-chip {
        background: rgba(153, 61, 60, 0.18) !important;
        color: #f4c8bf !important;
        border-color: rgba(153, 61, 60, 0.35) !important;
      }
      .root[data-theme="dark"] .last-answer-chip:hover {
        background: rgba(153, 61, 60, 0.28) !important;
        color: #f6f1e9 !important;
      }

      .modal-head .theme-toggle,
      .ss-head .theme-toggle,
      .fc-head .theme-toggle {
        background: rgba(0, 0, 0, 0.06);
        border: 1px solid rgba(0, 0, 0, 0.05);
        cursor: pointer; color: rgba(0, 0, 0, 0.6);
        font-size: 13px; line-height: 1;
        width: 26px; height: 26px;
        display: inline-flex; align-items: center; justify-content: center;
        padding: 0; border-radius: 999px;
        transition: background 0.15s ease, color 0.15s ease, transform 0.15s ease;
      }
      .modal-head .theme-toggle:hover,
      .ss-head .theme-toggle:hover,
      .fc-head .theme-toggle:hover {
        background: rgba(0, 0, 0, 0.12);
        color: #172b48;
      }
      .modal-head .theme-toggle:active,
      .ss-head .theme-toggle:active,
      .fc-head .theme-toggle:active { transform: scale(0.92); }
      .modal-head .theme-toggle .icon,
      .ss-head .theme-toggle .icon,
      .fc-head .theme-toggle .icon { display: inline-block; }
      .root[data-theme="dark"] .modal-head .theme-toggle,
      .root[data-theme="dark"] .ss-head .theme-toggle,
      .root[data-theme="dark"] .fc-head .theme-toggle {
        background: rgba(255, 255, 255, 0.08) !important;
        border-color: rgba(255, 255, 255, 0.12) !important;
        color: rgba(255, 255, 255, 0.75) !important;
      }
      .root[data-theme="dark"] .modal-head .theme-toggle:hover,
      .root[data-theme="dark"] .ss-head .theme-toggle:hover,
      .root[data-theme="dark"] .fc-head .theme-toggle:hover {
        background: rgba(255, 255, 255, 0.15) !important;
        color: #f6f1e9 !important;
      }

      :host {
        --sq-ease:        cubic-bezier(0.2, 0.8, 0.2, 1);
        --sq-ease-spring: cubic-bezier(0.34, 1.56, 0.64, 1);
        --sq-dur-fast:    120ms;
        --sq-dur-base:    180ms;
      }

      .root button {
        transition:
          background-color var(--sq-dur-base) var(--sq-ease),
          color var(--sq-dur-base) var(--sq-ease),
          border-color var(--sq-dur-base) var(--sq-ease),
          box-shadow var(--sq-dur-base) var(--sq-ease),
          transform var(--sq-dur-fast) var(--sq-ease);
      }
      .root button:active { transform: scale(0.96); }
      .card-head .x:active,
      .card-head .theme-toggle:active { transform: translateY(-50%) scale(0.92); }
      .modal-head .x:active,
      .modal-head .theme-toggle:active,
      .ss-head .x:active,
      .ss-head .theme-toggle:active,
      .ss-head .head-btn:active,
      .fc-head .x:active,
      .fc-head .theme-toggle:active { transform: scale(0.92); }

      .root .card,
      .root .modal,
      .root .flashcard {
        box-shadow:
          0 1px 2px rgba(0, 0, 0, 0.04),
          0 8px 24px rgba(0, 0, 0, 0.08),
          0 20px 48px rgba(0, 0, 0, 0.06);
      }
      .root[data-theme="dark"] .card,
      .root[data-theme="dark"] .modal,
      .root[data-theme="dark"] .flashcard {
        box-shadow:
          0 1px 2px rgba(0, 0, 0, 0.30) !important,
          0 8px 24px rgba(0, 0, 0, 0.50) !important,
          0 24px 56px rgba(0, 0, 0, 0.55) !important;
      }
      .root .stash-sidebar {
        box-shadow:
          -1px 0 0 rgba(0, 0, 0, 0.04),
          -12px 0 40px rgba(0, 0, 0, 0.10);
      }
      .root[data-theme="dark"] .stash-sidebar {
        box-shadow:
          -1px 0 0 rgba(255, 255, 255, 0.04) !important,
          -12px 0 40px rgba(0, 0, 0, 0.6) !important;
      }

      .root .ss-item {
        transition:
          border-color var(--sq-dur-base) var(--sq-ease),
          box-shadow var(--sq-dur-base) var(--sq-ease),
          transform var(--sq-dur-base) var(--sq-ease),
          background-color var(--sq-dur-base) var(--sq-ease);
        will-change: transform;
      }
      .root .ss-item:hover { transform: translateY(-1px); }
      .root .resurface-card {
        transition:
          border-color var(--sq-dur-base) var(--sq-ease),
          background-color var(--sq-dur-base) var(--sq-ease),
          transform var(--sq-dur-base) var(--sq-ease);
      }
      .root .resurface-card:hover { transform: translateY(-1px); }

      .root .mini-handle {
        transition:
          transform var(--sq-dur-base) var(--sq-ease-spring),
          background-color var(--sq-dur-base) var(--sq-ease),
          box-shadow var(--sq-dur-base) var(--sq-ease);
      }
      .root .mini-handle:hover { transform: translateX(-50%) translateY(-2px); }

      .root .stash-edge-tab {
        transition:
          background-color var(--sq-dur-base) var(--sq-ease),
          box-shadow var(--sq-dur-base) var(--sq-ease),
          transform var(--sq-dur-base) var(--sq-ease);
      }

      @keyframes squeebo-fade-up {
        from { opacity: 0; transform: translateY(6px); }
        to   { opacity: 1; transform: translateY(0); }
      }
      .root .modal-body > * {
        animation: squeebo-fade-up var(--sq-dur-base) var(--sq-ease) both;
      }
      .root .modal-body.streaming > * { animation: none; }
      .root .modal-question.show {
        animation: squeebo-fade-up var(--sq-dur-base) var(--sq-ease) both;
      }

      .root .quote-jump {
        transition:
          background-color var(--sq-dur-base) var(--sq-ease),
          color var(--sq-dur-base) var(--sq-ease),
          border-color var(--sq-dur-base) var(--sq-ease),
          transform var(--sq-dur-fast) var(--sq-ease);
      }
      .root .quote-jump:active { transform: scale(0.97); }

      .root input, .root textarea, .root .prompt {
        transition:
          border-color var(--sq-dur-base) var(--sq-ease),
          box-shadow var(--sq-dur-base) var(--sq-ease),
          background-color var(--sq-dur-base) var(--sq-ease);
      }

      .root button:focus-visible,
      .root .quote-jump:focus-visible,
      .root .ss-item:focus-visible,
      .root .recent-chip:focus-visible,
      .root .last-answer-chip:focus-visible,
      .root .theme-chip:focus-visible,
      .root .mode-card:focus-visible,
      .root .scope-opt:focus-visible,
      .root [tabindex]:focus-visible {
        outline: 2px solid var(--focus) !important;
        outline-offset: 2px !important;
        box-shadow: 0 0 0 4px rgba(153, 61, 60, 0.20) !important;
      }
      .root[data-theme="dark"] button:focus-visible,
      .root[data-theme="dark"] .quote-jump:focus-visible,
      .root[data-theme="dark"] .ss-item:focus-visible,
      .root[data-theme="dark"] .recent-chip:focus-visible,
      .root[data-theme="dark"] .last-answer-chip:focus-visible,
      .root[data-theme="dark"] .theme-chip:focus-visible,
      .root[data-theme="dark"] .mode-card:focus-visible,
      .root[data-theme="dark"] .scope-opt:focus-visible,
      .root[data-theme="dark"] [tabindex]:focus-visible {
        outline: 2px solid #efaaa1 !important;
        outline-offset: 2px !important;
        box-shadow: 0 0 0 4px rgba(255, 154, 69, 0.32) !important;
      }

      @media (prefers-reduced-motion: reduce) {
        .root *,
        .root *::before,
        .root *::after {
          animation-duration: 0.001ms !important;
          animation-iteration-count: 1 !important;
          transition-duration: 0.001ms !important;
          transition-delay: 0ms !important;
          scroll-behavior: auto !important;
        }
        .root button:active,
        .root .ss-item:hover,
        .root .resurface-card:hover { transform: none !important; }
        .root .mini-handle:hover { transform: translateX(-50%) !important; }
      }
      .root {
        --heading: #993d3c;
        --surface: #f6f1e9;
        --surface-muted: #eee5d9;
        --ink: #172b48;
        --ink-muted: #4f5c70;
        --line: #dbcebf;
        --accent: #172b48;
        --accent-hover: #253d5b;
        --on-accent: #f6f1e9;
        --focus: #993d3c;
      }
      .root[data-theme="dark"] {
        color-scheme: dark;
        --heading: #efaaa1;
        --surface: #15243a;
        --surface-muted: #22344d;
        --ink: #f6f1e9;
        --ink-muted: #cbc4bc;
        --line: #4a5870;
        --accent: #ebddd0;
        --accent-hover: #f6f1e9;
        --on-accent: #172b48;
        --focus: #efaaa1;
      }
      .root .card, .root .modal, .root .stash-sidebar,
      .root[data-theme="dark"] .card, .root[data-theme="dark"] .modal,
      .root[data-theme="dark"] .stash-sidebar, .history-dialog {
        color: var(--ink);
        background: var(--surface);
        border-color: var(--line);
      }
      .root .card {
        width: min(610px, calc(100vw - 28px));
        max-height: calc(100dvh - 28px);
        overflow: auto;
        padding: clamp(14px, 3vw, 24px);
        gap: 14px;
        animation: none;
        will-change: auto;
      }
      .root .card::after { display: none; }
      .root .card-head, .root .modal-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }
      .brand, .header-actions {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .brand { color: var(--ink); font-size: 17px; font-weight: 700; letter-spacing: -.02em; }
      .brand-mark {
        width: 15px; height: 15px;
        border: 4px solid var(--accent);
        border-radius: 50% 50% 50% 28%;
      }
      .root .card-head :is(.x, .theme-toggle) {
        position: static;
        transform: none;
      }
      .root :is(.card-head, .modal-head) :is(.x, .theme-toggle) {
        width: 32px;
        height: 32px;
        backdrop-filter: none;
      }
      .root .quiet-button, .root[data-theme="dark"] .quiet-button,
      .root[data-theme="dark"] .card .quick-summarize {
        color: var(--ink);
        background: transparent;
        border: 1px solid transparent;
        border-radius: 8px;
        min-height: 34px;
        padding: 5px 9px;
        font: inherit;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
      }
      .root .quiet-button:hover, .root[data-theme="dark"] .quiet-button:hover {
        background: var(--surface-muted);
      }
      .root .quiet-button:disabled { opacity: .55; cursor: wait; }
      .root .card-head { cursor: default; }
      .root .card-drag-handle { cursor: grab; touch-action: none; }
      .root .card-drag-handle.dragging { cursor: grabbing; }
      .root .card .stash-btn {
        min-width: 64px;
        min-height: 44px;
        justify-content: center;
        touch-action: manipulation;
      }
      .root .ss-head .ssX, .root .stash-edge-tab { min-width: 44px; min-height: 44px; }
      .root .card .stash-btn.empty { opacity: 1; }
      .root .card .stash-btn.empty .count { display: none; }
      .root .card .stash-btn .count { background: var(--surface-muted); color: var(--ink); }
      .composer {
        border: 1px solid var(--line);
        border-radius: 16px;
        background: var(--surface-muted);
        padding: 4px;
      }
      .composer:focus-within { border-color: var(--focus); }
      .root .composer textarea, .root[data-theme="dark"] .composer textarea {
        display: block;
        color: var(--ink);
        background: transparent !important;
        font-size: 16px;
        line-height: 1.55;
        min-height: 74px;
        max-height: 28vh;
        border: 0;
        border-radius: 12px;
        box-shadow: none !important;
        backdrop-filter: none;
      }
      .root .composer textarea::placeholder { color: var(--ink-muted); font-style: normal; }
      .root .composer .controls {
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 5px;
      }
      .root .scope-toggle, .root[data-theme="dark"] .scope-toggle {
        gap: 3px;
        border: 0;
        border-radius: 10px;
        background: transparent;
      }
      .root .scope-opt, .root[data-theme="dark"] .scope-opt {
        color: var(--ink-muted);
        border-radius: 8px;
        padding: 7px 9px;
        min-height: 34px;
        white-space: nowrap;
      }
      .root .scope-opt.active, .root[data-theme="dark"] .scope-opt.active {
        background: var(--surface) !important;
        color: var(--ink) !important;
        box-shadow: inset 0 0 0 1px var(--line) !important;
      }
      .root .go, .root .followup button, .root .save-primary,
      .root[data-theme="dark"] :is(.go, .followup button, .save-primary) {
        width: auto;
        background: var(--accent) !important;
        color: var(--on-accent) !important;
        border: 1px solid transparent !important;
        border-radius: 9px;
        min-height: 36px;
        padding: 6px 16px;
        box-shadow: none !important;
        font-weight: 650;
      }
      .root :is(.go, .followup button, .save-primary):hover { filter: brightness(.92); }
      .root :is(.go, .followup button, .save-primary):disabled { opacity: .5; }
      .composer-tools { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; }
      .root .composer-tools .drop, .root[data-theme="dark"] .composer-tools .drop {
        display: inline-flex;
        align-items: center;
        background: transparent;
        color: var(--ink);
        border: 1px dashed var(--line);
        border-radius: 8px;
        padding: 5px 9px;
        font-weight: 600;
        min-height: 34px;
        cursor: pointer;
      }
      .root .composer-tools .drop:is(:hover, .dragging, .show) { background: var(--surface-muted); }
      .root .scope-hint { color: var(--ink-muted); text-align: left; font-size: 12px; font-style: normal; margin: 0; }
      .root .modal {
        width: min(720px, calc(100vw - 28px));
        max-height: min(86dvh, 780px);
        visibility: hidden;
        transform: translate(-50%, -50%);
        transition: opacity .14s ease;
      }
      .root:is([data-state="results"],[data-state="scanning"]) .modal { visibility: visible; }
      .root .modal-title, .root[data-theme="dark"] .modal-title { color: var(--ink); margin-right: auto; }
      .root .modal-title .dot, .root .mh-dot { background: var(--accent) !important; }
      .root :is(.modal-question, .followup, .modal-foot), .root[data-theme="dark"] :is(.modal-question, .followup, .modal-foot) {
        color: var(--ink);
        background: var(--surface-muted);
        border-color: var(--line);
      }
      .root .modal-question {
        font-size: clamp(16px, 3vw, 22px);
        font-weight: 650;
        line-height: 1.35;
        font-style: normal;
        overflow-wrap: anywhere;
        max-height: 24vh;
        overflow: auto;
        padding: 14px clamp(16px, 4vw, 28px);
      }
      .root .modal-body, .root[data-theme="dark"] .modal-body, .history-answer {
        color: var(--ink);
        line-height: 1.72;
        font-size: 15px;
        overflow-wrap: anywhere;
      }
      .root .modal-body { padding: 16px clamp(16px, 4vw, 28px); }
      .history-answer blockquote, .root .modal-body blockquote,
      .root[data-theme="dark"] .modal-body blockquote {
        border-inline-start: 3px solid var(--line);
        color: var(--ink-muted);
        padding-inline-start: 12px;
        margin-inline: 0;
      }
      .root .modal-body .quote-jump, .root[data-theme="dark"] .modal-body .quote-jump {
        background: var(--surface-muted);
        color: var(--ink);
        border-color: var(--line);
      }
      .root .followup input, .root[data-theme="dark"] .followup input {
        background: var(--surface);
        color: var(--ink);
        border-color: var(--line);
        min-width: 0;
      }
      .root .modal-foot .ghost, .root[data-theme="dark"] .modal-foot .ghost {
        color: var(--ink);
        background: var(--surface);
        border-color: var(--line);
        border-radius: 9px;
      }
      .root .backdrop { backdrop-filter: none; -webkit-backdrop-filter: none; }
      .root :is(button, input, a, [role="button"]):focus-visible {
        outline: 2px solid var(--focus) !important;
        outline-offset: 2px;
      }
      .history-dialog {
        box-sizing: border-box;
        pointer-events: auto;
        width: min(650px, calc(100vw - 28px));
        max-height: min(86dvh, 760px);
        padding: 0;
        border: 1px solid var(--line);
        border-radius: 18px;
        box-shadow: 0 16px 64px #172b483d;
      }
      .history-dialog[open] { display: flex; flex-direction: column; }
      .history-dialog::backdrop { background: #172b4859; }
      .history-dialog [hidden], .root .resume-answer[hidden] { display: none; }
      .history-header, .history-footer {
        align-items: center;
        display: flex;
        gap: 8px;
        padding: 12px 16px;
      }
      .history-header { border-bottom: 1px solid var(--line); }
      .history-header h2 { font-size: 17px; margin: 0 auto 0 0; }
      .root .history-close { font-size: 19px; min-width: 34px; }
      .history-index {
        overflow: hidden;
        display: flex;
        flex-direction: column;
        min-height: 0;
      }
      .history-search {
        font: inherit;
        flex: none;
        margin: 14px 16px 6px;
        border: 1px solid var(--line);
        border-radius: 9px;
        background: var(--surface-muted);
        color: var(--ink);
        padding: 10px 12px;
      }
      .root .history-search:focus, .root[data-theme="dark"] .history-search:focus {
        border-color: var(--focus) !important;
        background: var(--surface-muted) !important;
        box-shadow: none !important;
      }
      .history-search::placeholder { color: var(--ink-muted); }
      .history-list, .history-detail { overflow-y: auto; padding: 8px 16px 16px; min-height: 0; }
      .history-list ul { list-style: none; margin: 0; padding: 0; }
      .history-list li { display: flex; gap: 5px; align-items: center; border-bottom: 1px solid var(--line); }
      .history-row {
        display: grid;
        flex: 1;
        min-width: 0;
        gap: 4px;
        text-align: left;
        padding: 11px 8px;
        border: 0;
        border-radius: 8px;
        background: transparent;
        color: var(--ink);
        font: inherit;
        overflow-wrap: anywhere;
        cursor: pointer;
      }
      .history-row:hover { background: var(--surface-muted); }
      .history-row span, .history-meta, .history-empty, .history-status { color: var(--ink-muted); font-size: 12px; }
      .root .history-remove { flex: none; font-size: 18px; min-width: 34px; }
      .history-detail { padding: 16px clamp(16px, 4vw, 28px); }
      .history-question { font-size: clamp(17px, 3vw, 24px); line-height: 1.35; margin: 5px 0 16px; overflow-wrap: anywhere; }
      .history-meta { margin: 0; }
      .history-source-title { font-size: 13px; margin: 18px 0 4px; }
      .history-sources { color: var(--ink); overflow-wrap: anywhere; padding-inline-start: 18px; }
      .history-sources:empty { display: none; }
      .history-sources a { color: var(--accent); }
      .history-footer { border-top: 1px solid var(--line); flex-wrap: wrap; justify-content: flex-end; }
      .history-status { margin-right: auto; }
      @media (max-width: 410px) {
        .brand { font-size: 14px; gap: 4px; }
        .header-actions { gap: 1px; }
        .root .card-head .quiet-button { padding-inline: 5px; font-size: 12px; }
        .root .card-head .stash-btn .count { display: none; }
      }
      @media (prefers-reduced-motion: reduce) {
        .root .modal { transition: none; }
        .root .card.closing { animation: none !important; }
      }


      .root :is(.brand, .ss-title, .fc-title, .modal-title, .history-header h2,
        .history-question, .modal-question, .modal-body h3, .modal-body h4,
        .modal-body h5), .root[data-theme="dark"] :is(.ss-title, .fc-title,
        .modal-title, .modal-question, .modal-body h3, .modal-body h4,
        .modal-body h5) {
        color: var(--heading) !important;
      }
      .root .brand-mark { border-color: var(--heading); }
      .root .history-sources a { color: var(--heading); }
      .root :is(.ss-search, .ss-sort, .ss-export-menu, .flashcard, .mini-handle),
      .root[data-theme="dark"] :is(.ss-search, .ss-sort, .ss-export-menu, .flashcard, .mini-handle) {
        background-color: var(--surface) !important;
        color: var(--ink) !important;
        border-color: var(--line);
      }
      .root[data-theme="dark"] .stash-sidebar {
        background: var(--surface) !important;
      }
      .root .ss-item, .root[data-theme="dark"] .ss-item {
        background: var(--surface-muted) !important;
        border-color: var(--line) !important;
      }
      .root .ss-item.pinned, .root[data-theme="dark"] .ss-item.pinned {
        border-inline-start-color: var(--focus) !important;
      }
      .root .ss-item:is(:hover, .selected), .root[data-theme="dark"] .ss-item:is(:hover, .selected) {
        border-color: var(--focus) !important;
      }
      .root :is(.ss-use-all, .stash-edge-tab, .ss-title .count-pill),
      .root[data-theme="dark"] :is(.ss-use-all, .stash-edge-tab, .ss-title .count-pill) {
        background: var(--accent) !important;
        color: var(--on-accent) !important;
      }
      .root .ss-text mark.search-hit { background: #e5c0b8; color: #172b48; }
      .root[data-theme="dark"] .ss-text mark.search-hit {
        background: #673d49 !important;
        color: #fff1e7 !important;
      }
      .root .ss-undo-toast .undo { color: #f6f1e9; }
      .root[data-theme="dark"] :is(.ss-clear-search, .ss-foot kbd, .set-count) {
        background: var(--surface-muted);
        color: var(--ink);
        border-color: var(--line);
      }
      .root[data-theme="dark"] .ss-clear-search:hover {
        background: var(--surface);
        color: var(--ink);
      }
      .root[data-theme="dark"] :is(.fc-meta, .follow-up-status) {
        color: var(--ink-muted);
      }
      .follow-up-status .follow-up-warning { color: var(--heading); }
      .root[data-theme="dark"] .history-answer code {
        background: var(--surface-muted);
        color: var(--ink);
      }
      .root[data-theme="dark"] .modal-body .quote-jump.unverified:hover {
        background: var(--surface-muted);
        color: var(--ink);
        border-color: var(--focus);
      }
      .root .history-clear, .root[data-theme="dark"] .history-clear { color: var(--heading); }
    </style>

    <div class="root" data-state="hidden">
      <div class="backdrop"></div>

      <dialog class="history-dialog" aria-labelledby="squeebo-history-title">
        <header class="history-header">
          <button type="button" class="quiet-button history-back" hidden>← All searches</button>
          <h2 id="squeebo-history-title">History</h2>
          <button type="button" class="quiet-button history-close" aria-label="Close history">×</button>
        </header>
        <div class="history-index">
          <input type="search" class="history-search" aria-label="Search history" placeholder="Search questions and answers">
          <div class="history-list"></div>
        </div>
        <article class="history-detail" hidden>
          <header>
            <p class="history-meta"></p>
            <h3 class="history-question" tabindex="-1"></h3>
          </header>
          <div class="history-answer"></div>
          <h4 class="history-source-title" id="squeebo-history-sources">Source pages</h4>
          <ul class="history-sources" aria-labelledby="squeebo-history-sources"></ul>
        </article>
        <footer class="history-footer">
          <span class="history-status" role="status"></span>
          <button type="button" class="quiet-button history-cancel-clear" hidden>Cancel</button>
          <button type="button" class="quiet-button history-clear" hidden>Clear history</button>
        </footer>
      </dialog>

      <button class="hl-clear" title="Clear highlights (Esc)">
        <span>Clear highlights</span>
        <span class="x">×</span>
      </button>

      <div class="flashcard-backdrop"></div>
      <div class="flashcard" role="dialog" aria-modal="true" aria-label="Saved item">
        <div class="fc-head">
          <span class="fc-title">Untitled</span>
          <button class="theme-toggle themeToggleFc" title="Toggle light / dark mode" aria-label="Toggle theme">
            <span class="icon">🌙</span>
          </button>
          <button class="x fcX" title="Close (Esc)">×</button>
        </div>
        <div class="fc-body"></div>
        <div class="fc-meta">
          <span class="when fcWhen"></span>
          <a class="src fcSrc" target="_blank" rel="noopener"></a>
        </div>
        <div class="fc-actions">
          <button class="fc-edit">✏️ Edit label</button>
          <button class="fc-find">Jump to source</button>
          <button class="fc-use">Use in next question</button>
          <button class="fc-rm">Remove</button>
        </div>
      </div>

      <aside id="squeebo-saved" class="stash-sidebar" aria-label="Your saved list" inert>
        <div class="ss-head">
          <div class="ss-title">
            <span>Your list</span>
            <span class="count-pill ssCount">0</span>
          </div>
          <button class="theme-toggle themeToggleStash" title="Toggle light / dark mode" aria-label="Toggle theme">
            <span class="icon">🌙</span>
          </button>
          <button class="head-btn ssExport" title="Export your list">⤓</button>
          <button class="head-btn x ssX" title="Close (Esc)">×</button>
        </div>
        <div class="ss-export-menu" role="menu">
          <button class="ss-exp-md-all">📋 Copy all as Markdown</button>
          <button class="ss-exp-md-sel">📋 Copy selected as Markdown</button>
          <div class="sep"></div>
          <button class="ss-exp-json-all">💾 Download all as JSON</button>
          <button class="ss-exp-json-sel">💾 Download selected as JSON</button>
        </div>
        <div class="ss-search-row">
          <input type="text" class="ss-search" placeholder="Search your saved items…" />
          <select class="ss-sort" title="Sort">
            <option value="newest">Newest</option>
            <option value="oldest">Oldest</option>
            <option value="alpha">A → Z</option>
            <option value="source">By source</option>
          </select>
        </div>
        <div class="ss-tagfilter"></div>
        <div class="ss-actions">
          <button class="ss-use-all" disabled>Use all in next question →</button>
          <button class="ss-clear" title="Clear all items">Clear all</button>
        </div>
        <div class="ss-empty">
          Right-click any text on a page →<br><b>"Save selection to Squeebo"</b><br><br>
          Saved bits gather here until you use or remove them.
        </div>
        <div class="ss-empty-search">
          <span class="big">🔍</span>
          No saved snippets match.<br>
          <button class="ss-clear-search">Clear search &amp; filters</button>
        </div>
        <div class="ss-list" tabindex="0"></div>
        <div class="ss-foot">
          local-only · no sync · <kbd>↑</kbd><kbd>↓</kbd> nav · <kbd>Space</kbd> select · <kbd>/</kbd> search
        </div>
      </aside>

      <button class="stash-edge-tab" type="button"
              aria-label="Open your list"
              title="Open your saved list">
        <span class="set-count seCount zero">0</span>
      </button>

      <div class="modal" role="dialog" aria-modal="true" aria-label="Squeebo answer">
        <div class="modal-head">
          <div class="modal-title">
            <span class="dot"></span>
            <span>Answer</span>
            <span class="badge mBadge" style="display:none"></span>
          </div>
          <button type="button" class="quiet-button history-open">History</button>
          <button class="theme-toggle themeToggleModal" title="Toggle light / dark mode" aria-label="Toggle theme">
            <span class="icon">🌙</span>
          </button>
          <button class="x" aria-label="Minimize answer" title="Minimize (Esc)">×</button>
        </div>
        <div class="modal-question"></div>
        <div class="modal-thinking">
          <span class="dots"><span></span><span></span><span></span></span>
          <span class="modal-thinking-text">Reading the page…</span>
          <span class="modal-thinking-url"></span>
          <div class="crawl-progress">
            <div class="crawl-progress-bar"></div>
          </div>
        </div>
        <div class="modal-body empty"></div>
        <div class="followup">
          <input type="text" class="fuInput" aria-label="Ask a follow-up" placeholder="Ask a follow-up…" />
          <button class="fuSend">Send</button>
        </div>
        <div class="modal-foot">
          <div class="actions">
            <button class="save-primary stashSave" disabled title="Copy and save to your list">Save</button>
            <button class="ghost again">New question</button>
          </div>
        </div>
      </div>

      <div class="corner">
        <div class="card">
          <div class="card-head">
            <span class="brand card-drag-handle"><span class="brand-mark" aria-hidden="true"></span>Squeebo</span>
            <div class="header-actions">
              <button type="button" class="quiet-button history-open">History</button>
              <button type="button" class="stash-btn quiet-button" aria-label="Saved" aria-controls="squeebo-saved" aria-expanded="false">
                <span>Saved</span><span class="count">0</span>
              </button>
              <button class="theme-toggle themeToggle" title="Toggle light / dark mode" aria-label="Toggle theme">
                <span class="icon">🌙</span>
              </button>
              <button class="x cardX" aria-label="Close Squeebo" title="Close">×</button>
            </div>
          </div>
          <div class="composer">
            <textarea class="prompt" rows="3" aria-label="Ask Squeebo" placeholder="What do you want to find?"></textarea>
            <div class="docs"></div>
            <div class="controls">
              <div class="scope-toggle scanModeToggle" role="group" aria-label="Search scope"></div>
              <button class="go">Ask</button>
            </div>
          </div>
          <div class="composer-tools">
            <div class="drop" role="button" tabindex="0">Attach PDF</div>
            <input type="file" class="fileInput" accept="application/pdf,.pdf" multiple style="display:none" />
            <button class="quick-summarize quiet-button" type="button">Summarize &amp; save</button>
            <button class="resume-answer quiet-button" type="button" hidden>Resume answer</button>
          </div>
          <div class="scope-hint scanModeHint" aria-live="polite"></div>
          <div class="related-stash" hidden>
            <button class="related-stash-pill" type="button"
                    title="Include these saved items as extra context for your question">
              <span class="rs-label">0 related saved items</span>
              <span class="rs-toggle">+ include</span>
            </button>
          </div>
          <div class="resurface" hidden>
            <div class="resurface-head">
              <span>From your list</span>
              <button class="resurface-reroll" type="button" title="Show a different one">↻</button>
            </div>
            <button class="resurface-card" type="button"></button>
          </div>
        </div>
        <div class="mascot" title="Squeebo (drag to move, click to open)">${SQUEEBO_SVG}</div>
      </div>

      <div class="mini-handle" role="button" tabindex="0" title="Click to open Squeebo">
        <span class="mh-dot"></span>
        <span class="mh-label">Squeebo</span>
        <button class="mh-x" type="button" aria-label="Close Squeebo" title="Close Squeebo">×</button>
      </div>
    </div>
  `;

  function bindUI() {
    const $ = (s) => shadow.querySelector(s);
    ui = {
      root: $(".root"), cornerEl: $(".corner"),
      mascot: $(".mascot"), card: $(".card"),
      prompt: $(".prompt"), go: $(".go"),
      backdrop: $(".backdrop"), modal: $(".modal"),
      modalBody: $(".modal-body"), modalThinking: $(".modal-thinking"),
      modalThinkingText: $(".modal-thinking-text"),
      modalThinkingUrl: $(".modal-thinking-url"),
      crawlProgress: $(".crawl-progress"),
      crawlProgressBar: $(".crawl-progress-bar"),
      modalQuestion: $(".modal-question"),
      modalBadge: $(".mBadge"), modalX: $(".modal .x"),
      stashSave: $(".stashSave"), again: $(".again"), cardX: $(".cardX"),
      themeToggle: $(".themeToggle"),
      themeToggleIcon: $(".themeToggle .icon"),
      miniHandle: $(".mini-handle"),
      quickSummarize: $(".quick-summarize"),
      relatedStash: $(".related-stash"),
      relatedStashPill: $(".related-stash-pill"),
      rsLabel: $(".rs-label"),
      rsToggle: $(".rs-toggle"),
      resurface: $(".resurface"),
      resurfaceCard: $(".resurface-card"),
      resurfaceReroll: $(".resurface-reroll"),
      drop: $(".drop"), fileInput: $(".fileInput"), docs: $(".docs"),
      resumeAnswer: $(".resume-answer"),
      history: $(".history-dialog"),
      historySearch: $(".history-search"),
      historyList: $(".history-list"),
      historyStatus: $(".history-status"),
      historyClear: $(".history-clear"),
      historyCancelClear: $(".history-cancel-clear"),
      historyBack: $(".history-back"),
      historyDetail: $(".history-detail"),
      historyQuestion: $(".history-question"),
      historyMeta: $(".history-meta"),
      historyAnswer: $(".history-answer"),
      historySources: $(".history-sources"),
      stashBtn: $(".stash-btn"),
      stashSidebar: $(".stash-sidebar"),
      stashEdgeTab: $(".stash-edge-tab"),
      seCount: $(".seCount"),
      ssX: $(".ssX"), ssCount: $(".ssCount"),
      ssExport: $(".ssExport"),
      ssExportMenu: $(".ss-export-menu"),
      ssExpMdAll: $(".ss-exp-md-all"),
      ssExpMdSel: $(".ss-exp-md-sel"),
      ssExpJsonAll: $(".ss-exp-json-all"),
      ssExpJsonSel: $(".ss-exp-json-sel"),
      ssSearch: $(".ss-search"),
      ssSort: $(".ss-sort"),
      ssTagFilter: $(".ss-tagfilter"),
      ssUseAll: $(".ss-use-all"), ssClear: $(".ss-clear"),
      ssEmpty: $(".ss-empty"),
      ssEmptySearch: $(".ss-empty-search"),
      ssClearSearch: $(".ss-clear-search"),
      ssList: $(".ss-list"),
      hlClear: $(".hl-clear"),
      fuInput: $(".fuInput"), fuSend: $(".fuSend"),
      flashcard: $(".flashcard"),
      fcBackdrop: $(".flashcard-backdrop"),
      fcTitle: $(".fc-title"),
      fcBody: $(".fc-body"),
      fcWhen: $(".fcWhen"),
      fcSrc: $(".fcSrc"),
      fcX: $(".fcX"),
      fcEdit: $(".fc-edit"),
      fcFind: $(".fc-find"),
      fcUse: $(".fc-use"),
      fcRm: $(".fc-rm"),
    };

    ui.drop.addEventListener("click", () => ui.fileInput.click());
    ui.drop.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); ui.fileInput.click(); }
    });
    ui.fileInput.addEventListener("change", (e) => handleFiles(e.target.files));
    ui.drop.addEventListener("dragover", (e) => { e.preventDefault(); ui.drop.classList.add("dragging"); });
    ui.drop.addEventListener("dragleave", () => ui.drop.classList.remove("dragging"));
    ui.drop.addEventListener("drop", (e) => {
      e.preventDefault();
      ui.drop.classList.remove("dragging");
      handleFiles(e.dataTransfer.files);
    });

    let dropRevealTimer = 0;
    function isFileDrag(e) {
      const t = e.dataTransfer && e.dataTransfer.types;
      if (!t) return false;
      for (let i = 0; i < t.length; i++) {
        if (t[i] === "Files" || t[i] === "application/x-moz-file") return true;
      }
      return false;
    }
    document.addEventListener("dragenter", (e) => {
      if (!isFileDrag(e) || state === "hidden" || state === "mini") return;
      clearTimeout(dropRevealTimer);
      ui.drop.classList.add("show");
    }, true);
    document.addEventListener("dragleave", () => {
      clearTimeout(dropRevealTimer);
      dropRevealTimer = setTimeout(() => {
        if (!attachedDocs.length) ui.drop.classList.remove("show");
      }, 350);
    }, true);
    document.addEventListener("drop", () => {
      clearTimeout(dropRevealTimer);
      dropRevealTimer = setTimeout(() => {
        if (!attachedDocs.length) ui.drop.classList.remove("show");
      }, 600);
    }, true);

    bindHistory();
    try {
      const persistedSort = localStorage.getItem("__squeebo_stash_sort");
      if (persistedSort && ["newest","oldest","alpha","source"].includes(persistedSort)) {
        stashSort = persistedSort;
        if (ui.ssSort) ui.ssSort.value = persistedSort;
      }
    } catch (_) {}
    loadStashItems().then(() => { renderStashBadge(); renderStash(); });

    ui.stashBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleStash();
    });
    ui.ssX.addEventListener("click", () => toggleStash(false));
    ui.stashEdgeTab.addEventListener("click", () => toggleStash(true));
    ui.ssUseAll.addEventListener("click", () => useStashPrimary());
    ui.ssClear.addEventListener("click", () => clearStashStep());

    ui.ssSearch.addEventListener("input", (e) => {
      stashSearch = e.target.value;
      stashFocusIdx = -1;
      renderStash();
    });
    ui.ssSearch.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (stashSearch) { e.stopPropagation(); ui.ssSearch.value = ""; stashSearch = ""; renderStash(); }
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        ui.ssList.focus();
        moveStashFocus(0);
      }
    });
    ui.ssSort.addEventListener("change", (e) => {
      stashSort = e.target.value;
      try { localStorage.setItem("__squeebo_stash_sort", stashSort); } catch (_) {}
      stashFocusIdx = -1;
      renderStash();
    });
    ui.ssClearSearch.addEventListener("click", () => {
      stashSearch = "";
      stashTagFilter = "";
      ui.ssSearch.value = "";
      renderStash();
    });

    ui.ssExport.addEventListener("click", (e) => {
      e.stopPropagation();
      ui.ssExportMenu.classList.toggle("show");
    });
    document.addEventListener("click", (e) => {
      if (!ui || !ui.ssExportMenu.classList.contains("show")) return;
      if (!ui.ssExportMenu.contains(e.target) && e.target !== ui.ssExport) {
        ui.ssExportMenu.classList.remove("show");
      }
    });
    ui.ssExpMdAll.addEventListener("click", () => { exportStashMarkdown(false); ui.ssExportMenu.classList.remove("show"); });
    ui.ssExpMdSel.addEventListener("click", () => { exportStashMarkdown(true); ui.ssExportMenu.classList.remove("show"); });
    ui.ssExpJsonAll.addEventListener("click", () => { exportStashJson(false); ui.ssExportMenu.classList.remove("show"); });
    ui.ssExpJsonSel.addEventListener("click", () => { exportStashJson(true); ui.ssExportMenu.classList.remove("show"); });

    ui.ssList.addEventListener("keydown", handleStashListKey);

    ui.fcX.addEventListener("click", closeFlashcard);
    ui.fcBackdrop.addEventListener("click", closeFlashcard);
    ui.fcTitle.addEventListener("click", () => editFlashcardTitleInline());
    ui.fcEdit.addEventListener("click", () => editFlashcardTitleInline());
    ui.fcFind.addEventListener("click", () => {
      const i = activeFlashcard;
      if (i < 0) return;
      const item = stashCache[i];
      closeFlashcard();
      findStashOnPage(item);
    });
    ui.fcUse.addEventListener("click", () => {
      const i = activeFlashcard;
      if (i < 0) return;
      closeFlashcard();
      useStashItem(i);
    });
    ui.fcRm.addEventListener("click", () => {
      const i = activeFlashcard;
      if (i < 0) return;
      closeFlashcard();
      removeStashItem(i);
    });

    let dragMoved = false;
    ui.mascot.addEventListener("click", () => {
      if (dragMoved) { dragMoved = false; return; }
      if (state === "mini") setState("expanded");
      else if (state === "expanded") setState("mini");
      else if (state === "results" || state === "scanning") setState("expanded");
    });
    let drag = null;
    ui.mascot.addEventListener("pointerdown", (e) => {
      drag = { x: e.clientX, y: e.clientY,
               hostRight: parseFloat(host.style.right || "24"),
               hostBottom: parseFloat(host.style.bottom || "24") };
      ui.mascot.classList.add("dragging");
      ui.mascot.setPointerCapture(e.pointerId);
    });
    ui.mascot.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) dragMoved = true;
      const r = Math.max(8, drag.hostRight - dx);
      const b = Math.max(8, drag.hostBottom - dy);
      host.style.right = r + "px"; host.style.bottom = b + "px";
    });
    ui.mascot.addEventListener("pointerup", (e) => {
      if (!drag) return;
      ui.mascot.classList.remove("dragging");
      try { ui.mascot.releasePointerCapture(e.pointerId); } catch (_) {}
      savePos();
      drag = null;
    });

    ui.cardX.addEventListener("click", () => closeCardWithAnimation("mini"));
    function flipTheme(e) {
      e.stopPropagation(); 
      chrome.storage.local.get("theme", (s) => {
        const current = s.theme || "system";
        const showingDark = resolveEffectiveTheme(current) === "dark";
        chrome.storage.local.set({ theme: showingDark ? "light" : "dark" });
      });
    }
    shadow.querySelectorAll(".theme-toggle").forEach((btn) => {
      btn.addEventListener("click", flipTheme);
    });
    ui.modalX.addEventListener("click", () => setState("mini"));
    ui.backdrop.addEventListener("click", () => setState("mini"));
    ui.go.addEventListener("click", runQuery);
    ui.prompt.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        runQuery();
      }
    });

    ui.quickSummarize.addEventListener("click", () => {
      const FIXED_PROMPT =
        "Give me a 5-bullet TL;DR of this page. Each bullet should be one sentence " +
        "capturing a distinct key point. Pull out names, numbers, and quoted phrases verbatim.";
      ui.prompt.value = FIXED_PROMPT;
      autoStashOnDone = true;
      nextScopeOverride = "page"; 
      runQuery();
    });

    try {
      const saved = localStorage.getItem("__squeebo_scan_mode");
      if (saved === "quick") {
        scanMode = "deep";
        try { localStorage.setItem("__squeebo_scan_mode", "deep"); } catch (_) {}
      } else if (saved && SCAN_MODES[saved]) {
        scanMode = saved;
      } else {
        const legacy = localStorage.getItem("__squeebo_scope_pref");
        if (legacy === "page") scanMode = "page";
        else if (legacy === "site") scanMode = "deep";
        try {
          chrome.storage.local.get("defaultScanMode", (s) => {
            if (s && !localStorage.getItem("__squeebo_scan_mode")) {
              const resolved = s.defaultScanMode === "quick" ? "deep" : s.defaultScanMode;
              if (resolved && SCAN_MODES[resolved]) {
                scanMode = resolved;
                renderScanModeButtons();
              }
            }
          });
        } catch (_) {}
      }
    } catch (_) {}
    renderScanModeButtons();

    ui.prompt.addEventListener("input", () => {
      if (relatedStashTimer) clearTimeout(relatedStashTimer);
      relatedStashTimer = setTimeout(updateRelatedStashPill, 350);
    });
    ui.relatedStashPill.addEventListener("click", () => {
      includeRelatedStash = !includeRelatedStash;
      ui.relatedStashPill.classList.toggle("on", includeRelatedStash);
      ui.rsToggle.textContent = includeRelatedStash ? "✓ included" : "+ include";
    });

    ui.resurfaceReroll.addEventListener("click", () => renderResurface(true));
    ui.resurfaceCard.addEventListener("click", () => {
      const id = ui.resurfaceCard.dataset.id;
      if (id) openFlashcardById(id);
    });

    ui.modalBody.addEventListener("click", (e) => {
      const pill = e.target.closest(".quote-jump");
      if (!pill) return;
      const quoteText = pill.getAttribute("data-quote") || "";
      if (!quoteText) return;
      setState("mini");
      jumpToQuoteText(quoteText);
    });

    ui.stashSave.addEventListener("click", async () => {
      if (!lastAnswer) return;
      try { await navigator.clipboard.writeText(lastAnswer); } catch (_) {}
      saveAnswerToStash();
      flash(ui.stashSave, "Copied + saved ✓");
    });
    ui.again.addEventListener("click", () => { ui.prompt.value = ""; setState("expanded"); });
    makeDraggable({
      target: ui.cornerEl,
      handle: $(".card-drag-handle"),
      storageKey: "__squeebo_card_pos"
    });
    miniHandleDragController = makeDraggable({
      target: ui.miniHandle,
      handle: ui.miniHandle,
      storageKey: "__squeebo_mini_pos",
      isInteractive: (el) => !!(el && el.closest && el.closest(".mh-x"))
    });

    ui.miniHandle.addEventListener("click", (e) => {
      if (e.target.closest(".mh-x")) return; 
      if (miniHandleDragController && miniHandleDragController.wasDragged()) return;
      setState("expanded");
    });
    ui.miniHandle.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        setState("expanded");
      }
    });
    const mhX = shadow.querySelector(".mh-x");
    if (mhX) {
      mhX.addEventListener("click", (e) => {
        e.stopPropagation();
        closeMiniHandleWithAnimation("hidden");
      });
    }

    ui.fuSend.addEventListener("click", runFollowUp);
    ui.fuInput.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); runFollowUp(); }
    });

    ui.hlClear.addEventListener("click", () => { clearHighlights(); updateHlClear(); });

    setInterval(() => {
      if (state !== "hidden") {
        ui.mascot.classList.add("blink");
        setTimeout(() => ui.mascot.classList.remove("blink"), 260);
      }
    }, 6000);

    setState(state);
  }

  function renderScanModeButtons() {
    if (!shadow) return;
    const toggleEl = shadow.querySelector(".scanModeToggle");
    const hintEl = shadow.querySelector(".scanModeHint");
    if (!toggleEl) return;
    const focusedMode = shadow.activeElement?.dataset?.mode;
    toggleEl.innerHTML = "";
    Object.values(SCAN_MODES).forEach((mode) => {
      const btn = document.createElement("button");
      btn.className = "scope-opt" + (mode.id === scanMode ? " active" : "");
      btn.type = "button";
      btn.dataset.mode = mode.id;
      btn.setAttribute("aria-pressed", String(mode.id === scanMode));
      btn.title = mode.description;
      btn.textContent = mode.label;
      btn.addEventListener("click", () => {
        scanMode = mode.id;
        try { localStorage.setItem("__squeebo_scan_mode", scanMode); } catch (_) {}
        try { chrome.storage.local.set({ defaultScanMode: scanMode }); } catch (_) {}
        renderScanModeButtons();
      });
      toggleEl.appendChild(btn);
      if (mode.id === focusedMode) btn.focus();
    });
    if (hintEl) hintEl.textContent = (SCAN_MODES[scanMode] || {}).description || "";
  }

  function bindGlobalKeys() {
    document.addEventListener("keydown", (e) => {
      if (ui.history.open) return;
      if (e.key === "Escape") {
        if (activeFlashcard >= 0) { closeFlashcard(); return; }
        if (stashOpen) {
          if (pendingClear) { resetClearConfirm(); return; }
          if (selectedStashIds.size > 0) { clearSelection(); return; }
          toggleStash(false); return;
        }
        if (state === "scanning" || state === "results") { setState("mini"); return; }
        if (lastHighlights.length > 0) { clearHighlights(); return; }
      }
      if (e.key === "/" && stashOpen) {
        const t = e.target;
        const tag = t && t.tagName;
        const inField = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (t && t.isContentEditable);
        if (!inField) {
          e.preventDefault();
          ui.ssSearch.focus();
          ui.ssSearch.select();
        }
      }
      if (e.key === "k" && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
        const target = e.target;
        const isSqueeboField = target && shadow && shadow.contains(target);
        if (!isSqueeboField) {
          e.preventDefault();
          if (state === "hidden") setState("mini");
          else if (state === "mini") setState("expanded");
          else setState("mini");
        }
      }
    });
    document.addEventListener("selectionchange", () => {
      if (!ui || !ui.modalBody) return;
      let sel = null;
      try { sel = shadow.getSelection ? shadow.getSelection() : window.getSelection(); }
      catch (_) { return; }
      if (!sel || sel.rangeCount === 0) { setModalSelection(""); return; }
      const text = sel.toString().trim();
      if (!text) { setModalSelection(""); return; }
      try {
        const range = sel.getRangeAt(0);
        const node = range.commonAncestorContainer;
        const el = node.nodeType === 3 ? node.parentElement : node;
        if (el && (el === ui.modalBody || ui.modalBody.contains(el))) setModalSelection(text);
        else setModalSelection("");
      } catch (_) { setModalSelection(""); }
    });
  }

  function setModalSelection(text) {
    modalSelection = text || "";
    if (!ui || !ui.hl) return;
    if (modalSelection.length >= 3) {
      ui.hl.textContent = "Highlight selection";
      ui.hl.title = `Find your selected text on the page (${modalSelection.length} chars)`;
    } else {
      ui.hl.textContent = "Highlight on page";
      ui.hl.title = "Highlight what Squeebo cited on the page (or select text in the answer first to target just that)";
    }
  }

  function flash(btn, txt) {
    if (!btn) return; 
    const orig = btn.textContent;
    btn.textContent = txt;
    setTimeout(() => (btn.textContent = orig), 1100);
  }

  function bindHistory() {
    shadow.querySelectorAll(".history-open").forEach((button) => {
      button.addEventListener("click", async () => {
        historyEntryId = null;
        ui.historySearch.value = "";
        resetHistoryClear();
        ui.history.showModal();
        ui.historySearch.focus();
        renderHistory();
        try {
          await refreshHistory();
        } catch {
          ui.historyStatus.textContent = "History couldn’t be loaded. Close and reopen to try again.";
        }
      });
    });
    shadow.querySelector(".history-close").addEventListener("click", () => ui.history.close());
    ui.historySearch.addEventListener("input", renderHistory);
    ui.historyBack.addEventListener("click", () => {
      const id = historyEntryId;
      historyEntryId = null;
      renderHistory();
      (ui.historyList.querySelector('[data-history-id="' + CSS.escape(id) + '"]') ||
        ui.historySearch).focus();
    });
    ui.historyCancelClear.addEventListener("click", () => {
      resetHistoryClear();
      ui.historyClear.focus();
    });
    ui.historyClear.addEventListener("click", () => {
      if (ui.historyCancelClear.hidden) {
        ui.historyCancelClear.hidden = false;
        ui.historyClear.textContent = "Delete all";
        ui.historyStatus.textContent = "Delete all saved searches and answers?";
        ui.historyCancelClear.focus();
        return;
      }
      deleteHistory(null);
    });
    ui.resumeAnswer.addEventListener("click", restoreLastAnswer);
  }

  async function refreshHistory() {
    const revision = historyRevision;
    const { searchHistory = [] } = await chrome.storage.local.get("searchHistory");
    if (revision !== historyRevision) return;
    historyEntries = searchHistory;
    if (ui.history.open) renderHistory();
  }

  function resetHistoryClear() {
    ui.historyCancelClear.hidden = true;
    ui.historyClear.textContent = "Clear history";
    ui.historyStatus.textContent = "";
  }

  async function deleteHistory(id) {
    if (historyWrite) return;
    historyWrite = chrome.runtime.sendMessage({ type: "SQUEEBO_HISTORY_DELETE", id });
    ui.historyClear.disabled = true;
    try {
      const result = await historyWrite;
      if (!result?.ok) throw new Error("History write failed");
      await refreshHistory();
      resetHistoryClear();
      ui.historyStatus.textContent = id === null ? "History cleared." : "Search removed.";
      if (ui.history.open) ui.historySearch.focus();
    } catch {
      ui.historyStatus.textContent = "Couldn’t delete history. Try again.";
    } finally {
      historyWrite = null;
      ui.historyClear.disabled = false;
    }
  }

  function historyDescription(entry) {
    return [entry.followUp ? "Follow-up" : "", entry.site, historyDate.format(entry.time)]
      .filter(Boolean).join(" · ");
  }

  function renderHistory() {
    const entry = historyEntries.find((item) => item.id === historyEntryId);
    const showDetail = Boolean(entry);
    const index = ui.historySearch.parentElement;
    index.hidden = showDetail;
    ui.historyDetail.hidden = !showDetail;
    ui.historyBack.hidden = !showDetail;
    ui.historyClear.hidden = showDetail || historyEntries.length === 0;
    if (ui.historyClear.hidden) ui.historyCancelClear.hidden = true;

    if (entry) {
      ui.historyQuestion.textContent = entry.question;
      ui.historyMeta.textContent = historyDescription(entry);
      ui.historyAnswer.innerHTML = renderMarkdown(entry.answer, { jumpQuotes: false });
      ui.historySources.replaceChildren();
      for (const source of entry.sources) {
        if (!/^https?:\/\//i.test(source.url)) continue;
        const item = document.createElement("li");
        const link = document.createElement("a");
        link.href = source.url;
        link.rel = "noopener noreferrer";
        link.target = "_blank";
        link.textContent = source.title || source.url;
        item.appendChild(link);
        ui.historySources.appendChild(item);
      }
      ui.historySources.previousElementSibling.hidden = !ui.historySources.childElementCount;
      return;
    }

    historyEntryId = null;
    const query = ui.historySearch.value.trim().toLocaleLowerCase();
    const matches = historyEntries.filter((item) =>
      !query || [item.question, item.answer, item.site].some((text) =>
        text.toLocaleLowerCase().includes(query)));
    ui.historyList.replaceChildren();
    if (!matches.length) {
      const empty = document.createElement("p");
      empty.className = "history-empty";
      empty.textContent = query ? "No searches match." : "Your completed searches will appear here.";
      ui.historyList.appendChild(empty);
      return;
    }
    const list = document.createElement("ul");
    for (const item of matches) {
      const row = document.createElement("li");
      const open = document.createElement("button");
      open.type = "button";
      open.className = "history-row";
      open.dataset.historyId = item.id;
      const question = document.createElement("strong");
      question.textContent = item.question;
      const meta = document.createElement("span");
      meta.textContent = historyDescription(item);
      open.append(question, meta);
      open.addEventListener("click", () => {
        historyEntryId = item.id;
        resetHistoryClear();
        renderHistory();
        ui.historyDetail.scrollTop = 0;
        ui.historyQuestion.focus();
      });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "quiet-button history-remove";
      remove.textContent = "×";
      remove.setAttribute("aria-label", "Delete search: " + item.question);
      remove.addEventListener("click", () => deleteHistory(item.id));
      row.append(open, remove);
      list.appendChild(row);
    }
    ui.historyList.appendChild(list);
  }

  function renderCurrentAnswerButton() {
    ui.resumeAnswer.hidden = !lastAnswer || queryInFlight;
  }

  function restoreLastAnswer() {
    if (queryInFlight || !lastAnswer) return;
    setState("results");
    ui.modalBody.classList.remove("error", "streaming", "empty");
    ui.modalBody.innerHTML = renderMarkdown(lastAnswer, { jumpQuotes: true });
    applyQuoteVerifications(quoteVerifications);
    ui.modalBody.scrollTop = 0;
    ui.modalQuestion.textContent = answerQuestion;
    ui.modalQuestion.classList.toggle("show", Boolean(answerQuestion));
    renderSources(lastSources);
    ui.stashSave.disabled = false;
    setBusy(false);
    ui.modalBadge.style.display = "none";
    ui.fuInput.focus();
  }


  function genStashId() {
    return "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  function migrateStashItems(items) {
    let changed = false;
    const out = (items || []).map((raw) => {
      if (!raw || typeof raw !== "object") return raw;
      const item = { ...raw };
      if (!item.id) { item.id = genStashId(); changed = true; }
      if (!Array.isArray(item.tags)) { item.tags = []; changed = true; }
      if (typeof item.pinned !== "boolean") { item.pinned = false; changed = true; }
      return item;
    });
    return { items: out, changed };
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
  function pruneToCap(items) {
    const pinned = items.filter((x) => x.pinned);
    const unpinned = items.filter((x) => !x.pinned);
    if (unpinned.length <= STASH_CAP) return { items, dropped: 0 };
    unpinned.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
    const keep = unpinned.slice(0, STASH_CAP);
    const dropped = unpinned.length - STASH_CAP;
    pinned.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
    return { items: [...pinned, ...keep], dropped };
  }

  async function loadStashItems() {
    const { stash = [] } = await chrome.storage.local.get("stash");
    const { items, changed } = migrateStashItems(stash);
    stashCache = items;
    if (changed) {
      try { await chrome.storage.local.set({ stash: items }); } catch (_) {}
    }
    return items;
  }
  async function saveStash(items, opts) {
    opts = opts || {};
    stashCache = items;
    try { await chrome.storage.local.set({ stash: items }); } catch (_) {}
    renderStashBadge();
    if (stashOpen) renderStash();
    if (opts.toast) flashSavedToast(opts.toast);
  }

  let resurfaceShownIds = new Set(); 
  function pickResurfaceItem() {
    const candidates = stashCache.filter((x) => !pendingRemovals.has(x.id) && (x.text || "").length > 0);
    if (candidates.length === 0) return null;
    const now = new Date();
    const today = now.getDate();
    const thisMonth = now.getMonth();
    const onThisDay = candidates.filter((it) => {
      if (!it.savedAt) return false;
      const d = new Date(it.savedAt);
      const ageMs = now.getTime() - it.savedAt;
      return d.getDate() === today &&
             ageMs > 14 * 24 * 60 * 60 * 1000 && 
             !resurfaceShownIds.has(it.id);
    });
    if (onThisDay.length) return onThisDay[Math.floor(Math.random() * onThisDay.length)];
    const old = candidates.filter((it) => {
      const ageMs = now.getTime() - (it.savedAt || 0);
      return ageMs > 7 * 24 * 60 * 60 * 1000 && !resurfaceShownIds.has(it.id);
    });
    if (old.length) return old[Math.floor(Math.random() * old.length)];
    const remaining = candidates.filter((it) => !resurfaceShownIds.has(it.id));
    if (remaining.length) return remaining[Math.floor(Math.random() * remaining.length)];
    resurfaceShownIds.clear();
    return candidates[Math.floor(Math.random() * candidates.length)];
  }
  function renderResurface(force) {
    if (!ui) return;
    const eligible = stashCache.filter((x) => !pendingRemovals.has(x.id)).length;
    if (eligible < 5) {
      ui.resurface.hidden = true;
      return;
    }
    const item = pickResurfaceItem();
    if (!item) { ui.resurface.hidden = true; return; }
    resurfaceShownIds.add(item.id);
    ui.resurface.hidden = false;
    ui.resurfaceCard.dataset.id = item.id;
    const labelTxt = (item.label || "").trim() || "(untitled)";
    const bodyTxt = (item.text || "").replace(/\s+/g, " ").trim().slice(0, 220);
    const ageMs = Date.now() - (item.savedAt || Date.now());
    const ageDays = Math.floor(ageMs / (24 * 60 * 60 * 1000));
    let whenTxt = "saved " + timeAgo(item.savedAt || Date.now());
    if (ageDays >= 14) {
      const d = new Date(item.savedAt);
      if (d.getDate() === new Date().getDate()) {
        whenTxt = "📅 on this day · " + whenTxt;
      }
    }
    ui.resurfaceCard.innerHTML = "";
    const lab = document.createElement("div");
    lab.className = "rc-label"; lab.textContent = labelTxt;
    const txt = document.createElement("div");
    txt.className = "rc-text"; txt.textContent = bodyTxt;
    const when = document.createElement("div");
    when.className = "rc-when"; when.textContent = whenTxt;
    ui.resurfaceCard.appendChild(lab);
    ui.resurfaceCard.appendChild(txt);
    ui.resurfaceCard.appendChild(when);
  }

  function findRelevantStashItems(query, limit) {
    const q = String(query || "").toLowerCase().replace(/[^\w\s'-]/g, " ");
    const tokens = q.split(/\s+/)
      .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
    if (tokens.length < 2) return [];
    const tokenSet = new Set(tokens);
    const scored = [];
    for (const item of stashCache) {
      if (pendingRemovals.has(item.id)) continue;
      const hay = ((item.label || "") + " " + (item.tags || []).join(" ") + " " + (item.text || "").slice(0, 800))
        .toLowerCase();
      let score = 0;
      for (const t of tokenSet) {
        if (hay.includes(t)) score++;
      }
      const labelHay = ((item.label || "") + " " + (item.tags || []).join(" ")).toLowerCase();
      for (const t of tokenSet) {
        if (labelHay.includes(t)) score += 2;
      }
      if (score >= 2) scored.push({ item, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit || 5).map((s) => s.item);
  }
  function updateRelatedStashPill() {
    if (!ui) return;
    const q = ui.prompt.value.trim();
    if (q.length < 4 || stashCache.length === 0) {
      ui.relatedStash.hidden = true;
      relatedStashCache = [];
      return;
    }
    const matches = findRelevantStashItems(q, 5);
    relatedStashCache = matches;
    if (matches.length === 0) {
      ui.relatedStash.hidden = true;
      includeRelatedStash = false;
      ui.relatedStashPill.classList.remove("on");
      return;
    }
    ui.relatedStash.hidden = false;
    ui.rsLabel.textContent = `${matches.length} related saved snippet${matches.length === 1 ? "" : "s"}`;
    ui.rsToggle.textContent = includeRelatedStash ? "✓ included" : "+ include";
  }

  function getFilteredStash() {
    const q = stashSearch.trim().toLowerCase();
    const tag = stashTagFilter;
    let arr = stashCache.filter((item) => {
      if (pendingRemovals.has(item.id)) return false;
      if (tag && !(item.tags || []).includes(tag)) return false;
      if (!q) return true;
      const hay = [
        item.label || "",
        item.text || "",
        item.title || "",
        item.url || "",
        ...(item.tags || [])
      ].join(" ").toLowerCase();
      return hay.includes(q);
    });
    const cmpNewest = (a, b) => (b.savedAt || 0) - (a.savedAt || 0);
    const cmpOldest = (a, b) => (a.savedAt || 0) - (b.savedAt || 0);
    const cmpAlpha  = (a, b) => (a.label || a.text || "").localeCompare(b.label || b.text || "");
    const cmpSource = (a, b) => {
      const ah = safeHost(a.url), bh = safeHost(b.url);
      if (ah !== bh) return ah.localeCompare(bh);
      return cmpNewest(a, b);
    };
    const cmp = stashSort === "oldest" ? cmpOldest
              : stashSort === "alpha"  ? cmpAlpha
              : stashSort === "source" ? cmpSource
              : cmpNewest;
    const pinned = arr.filter((x) => x.pinned).sort(cmpNewest);
    const rest   = arr.filter((x) => !x.pinned).sort(cmp);
    return [...pinned, ...rest];
  }
  function safeHost(u) {
    try { return new URL(u).host.replace(/^www\./, ""); } catch (_) { return "(no source)"; }
  }
  function getAllTagsWithCounts() {
    const counts = new Map();
    for (const item of stashCache) {
      if (pendingRemovals.has(item.id)) continue;
      for (const t of (item.tags || [])) {
        counts.set(t, (counts.get(t) || 0) + 1);
      }
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }
  function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

  function safeSourceUrl(value) {
    try {
      const url = new URL(value);
      return /^(https?|file):$/.test(url.protocol) ? url.href : "";
    } catch {
      return "";
    }
  }

  function renderStashBadge() {
    if (!ui) return;
    const visible = stashCache.filter((x) => !pendingRemovals.has(x.id)).length;
    ui.stashBtn.classList.toggle("empty", visible === 0);
    ui.stashBtn.classList.toggle("active", stashOpen);
    ui.stashBtn.querySelector(".count").textContent = visible;
    ui.ssCount.textContent = visible;
    if (ui.stashEdgeTab) {
      ui.stashEdgeTab.classList.toggle("empty", visible === 0);
      ui.seCount.textContent = visible;
      ui.seCount.classList.toggle("zero", visible === 0);
    }
  }
  function toggleStash(open) {
    stashOpen = open === undefined ? !stashOpen : open;
    const focusWasInside = ui.stashSidebar.contains(shadow.activeElement);
    ui.stashSidebar.classList.toggle("show", stashOpen);
    ui.stashSidebar.inert = !stashOpen;
    ui.stashBtn.setAttribute("aria-expanded", String(stashOpen));
    ui.stashBtn.classList.toggle("active", stashOpen);
    if (!stashOpen && focusWasInside) {
      if (state === "expanded") ui.stashBtn.focus();
      else if (state === "mini" && !ui.stashEdgeTab.classList.contains("empty")) {
        ui.stashEdgeTab.focus();
      }
    }
    if (ui.stashEdgeTab) ui.stashEdgeTab.classList.toggle("hidden-by-sidebar", stashOpen);
    if (stashOpen) {
      renderStash();
      resetClearConfirm();
    } else {
      if (ui.ssExportMenu) ui.ssExportMenu.classList.remove("show");
    }
  }
  function bumpEdgeTab() {
    if (!ui || !ui.stashEdgeTab) return;
    if (stashOpen) return; 
    ui.stashEdgeTab.classList.remove("bump");
    void ui.stashEdgeTab.offsetWidth;
    ui.stashEdgeTab.classList.add("bump");
    setTimeout(() => ui.stashEdgeTab && ui.stashEdgeTab.classList.remove("bump"), 700);
  }
  function timeAgo(ts) {
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return "just now";
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    const d = Math.floor(h / 24);
    if (d < 30) return `${d}d ago`;
    const mo = Math.floor(d / 30);
    if (mo < 12) return `${mo}mo ago`;
    const y = Math.floor(mo / 12);
    return `${y}y ago`;
  }

  function renderTagFilter() {
    if (!ui) return;
    ui.ssTagFilter.classList.remove("show");
    if (stashTagFilter) stashTagFilter = "";
  }

  function renderStash() {
    if (!ui) return;
    ui.ssList.innerHTML = "";
    renderTagFilter();

    const total = stashCache.filter((x) => !pendingRemovals.has(x.id)).length;
    if (total === 0) {
      ui.ssEmpty.style.display = "block";
      ui.ssEmptySearch.classList.remove("show");
      ui.ssUseAll.disabled = true;
      ui.ssClear.style.display = "none";
      ui.ssUseAll.textContent = "Save your first snippet to get started";
      updateUseAllLabel(0);
      return;
    }
    ui.ssEmpty.style.display = "none";
    ui.ssClear.style.display = "inline-block";

    const filtered = getFilteredStash();
    if (filtered.length === 0) {
      ui.ssEmptySearch.classList.add("show");
      ui.ssUseAll.disabled = true;
      ui.ssUseAll.textContent = "No matches";
      return;
    }
    ui.ssEmptySearch.classList.remove("show");
    ui.ssUseAll.disabled = false;
    updateUseAllLabel(filtered.length);

    const q = stashSearch.trim();
    filtered.forEach((item, visibleIdx) => {
      const wrap = buildStashItemEl(item, visibleIdx, q);
      ui.ssList.appendChild(wrap);
    });

    if (stashFocusIdx >= 0 && stashFocusIdx < filtered.length) {
      const els = ui.ssList.querySelectorAll(".ss-item");
      els[stashFocusIdx]?.classList.add("kb-focused");
    }
  }
  function updateUseAllLabel(visibleCount) {
    const sel = selectedStashIds.size;
    if (sel > 0) {
      ui.ssUseAll.textContent = `Use selected (${sel}) →`;
    } else if (visibleCount > 0) {
      ui.ssUseAll.textContent = `Use all ${visibleCount} in next question →`;
    } else {
      ui.ssUseAll.textContent = "Use all →";
    }
  }

  function buildStashItemEl(item, visibleIdx, q) {
    const wrap = document.createElement("div");
    wrap.className = "ss-item";
    if (item.pinned) wrap.classList.add("pinned");
    if (selectedStashIds.has(item.id)) wrap.classList.add("selected");
    wrap.dataset.id = item.id;

    const top = document.createElement("div");
    top.className = "ss-row";
    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.className = "ss-checkbox";
    cb.checked = selectedStashIds.has(item.id);
    cb.title = "Select for batch use / export";
    cb.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleSelect(item.id, e.shiftKey ? visibleIdx : null);
    });
    top.appendChild(cb);

    const labelWrap = document.createElement("div");
    labelWrap.className = "ss-label-wrap";
    const label = document.createElement("div");
    label.className = "ss-label";
    label.title = "Click to label this snippet";
    if (item.label && item.label.trim()) {
      label.textContent = item.label;
    } else {
      label.textContent = "Untitled — click to add a label";
      label.classList.add("placeholder");
    }
    label.addEventListener("click", () => startEditLabelById(item.id));
    labelWrap.appendChild(label);
    top.appendChild(labelWrap);

    const pin = document.createElement("button");
    pin.className = "ss-pin" + (item.pinned ? " on" : "");
    pin.type = "button";
    pin.textContent = item.pinned ? "📌" : "📍";
    pin.title = item.pinned ? "Unpin (currently pinned to top, exempt from cap)" : "Pin to top — won't be auto-removed when stash is full";
    pin.addEventListener("click", (e) => { e.stopPropagation(); togglePinById(item.id); });
    top.appendChild(pin);
    wrap.appendChild(top);

    const txt = document.createElement("div");
    txt.className = "ss-text";
    txt.title = "Click to view full text";
    if (q) {
      txt.appendChild(highlightSearchHits(item.text || "", q));
    } else {
      txt.textContent = item.text || "";
    }
    txt.addEventListener("click", () => openFlashcardById(item.id));
    wrap.appendChild(txt);

    const meta = document.createElement("div");
    meta.className = "ss-meta";
    const sourceUrl = safeSourceUrl(item.url);
    const source = document.createElement(sourceUrl ? "a" : "span");
    if (sourceUrl) {
      source.href = sourceUrl;
      source.target = "_blank";
      source.rel = "noopener noreferrer";
    }
    source.textContent = item.title || sourceUrl || "(no source)";
    meta.appendChild(source);
    const when = document.createElement("span");
    when.className = "when";
    when.textContent = "· " + timeAgo(item.savedAt || Date.now());
    meta.appendChild(when);
    wrap.appendChild(meta);

    const acts = document.createElement("div");
    acts.className = "ss-item-actions";

    const findBtn = document.createElement("button");
    findBtn.className = "find";
    const onSamePage = sameLocation(item.url, location.href);
    findBtn.textContent = onSamePage ? "Jump to source" : "Open source & jump";
    findBtn.title = onSamePage
      ? "Find and highlight this passage on the current page"
      : `Open the source page (${item.url}) and auto-highlight this passage`;
    findBtn.addEventListener("click", (e) => { e.stopPropagation(); findStashOnPage(item); });

    const useBtn = document.createElement("button");
    useBtn.className = "use"; useBtn.textContent = "Use";
    useBtn.title = "Add this snippet to the next question's context";
    useBtn.addEventListener("click", (e) => { e.stopPropagation(); useStashItemById(item.id); });

    const rmBtn = document.createElement("button");
    rmBtn.className = "rm"; rmBtn.textContent = "Remove";
    rmBtn.title = `Remove (you'll have ${Math.round(UNDO_MS/1000)}s to undo)`;
    rmBtn.addEventListener("click", (e) => { e.stopPropagation(); removeStashByIds([item.id]); });

    acts.appendChild(findBtn);
    acts.appendChild(useBtn);
    acts.appendChild(rmBtn);
    wrap.appendChild(acts);

    return wrap;
  }

  function highlightSearchHits(text, q) {
    const frag = document.createDocumentFragment();
    if (!q) { frag.appendChild(document.createTextNode(text)); return frag; }
    const re = new RegExp(escapeRegExp(q), "gi");
    let last = 0; let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      const mk = document.createElement("mark");
      mk.className = "search-hit"; mk.textContent = m[0];
      frag.appendChild(mk);
      last = m.index + m[0].length;
      if (m.index === re.lastIndex) re.lastIndex++; 
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    return frag;
  }

  function findItemIdx(id) { return stashCache.findIndex((x) => x.id === id); }
  function findItemById(id) { return stashCache.find((x) => x.id === id) || null; }

  function useStashItemById(id) {
    const item = findItemById(id);
    if (!item) return;
    attachedDocs.push({
      name: `Saved · ${(item.label || item.title || "snippet").slice(0, 40)}`,
      text: item.text
    });
    renderDocChips();
    flashDrop("Added 1 saved item to your question");
    toggleStash(false);
    if (state === "mini" || state === "hidden") setState("expanded");
  }
  function useStashItem(i) { 
    const item = stashCache[i];
    if (item) useStashItemById(item.id);
  }
  function useStashByIds(ids) {
    if (!ids.length) return;
    const items = ids.map(findItemById).filter(Boolean);
    items.forEach((item) => {
      attachedDocs.push({
        name: `Saved · ${(item.label || item.title || "snippet").slice(0, 40)}`,
        text: item.text
      });
    });
    renderDocChips();
    flashDrop(`Added ${items.length} saved item${items.length === 1 ? "" : "s"} to your question`);
    toggleStash(false);
    if (state === "mini" || state === "hidden") setState("expanded");
  }
  function useStashPrimary() {
    if (selectedStashIds.size > 0) {
      useStashByIds(Array.from(selectedStashIds));
      selectedStashIds.clear();
      return;
    }
    const visible = getFilteredStash();
    useStashByIds(visible.map((x) => x.id));
  }
  function useAllStash() { useStashPrimary(); } 

  function toggleSelect(id, rangeAnchorVisibleIdx) {
    if (selectedStashIds.has(id)) selectedStashIds.delete(id);
    else selectedStashIds.add(id);
    if (rangeAnchorVisibleIdx != null && lastSelectedIdx >= 0) {
      const visible = getFilteredStash();
      const start = Math.min(lastSelectedIdx, rangeAnchorVisibleIdx);
      const end   = Math.max(lastSelectedIdx, rangeAnchorVisibleIdx);
      for (let i = start; i <= end; i++) {
        if (visible[i]) selectedStashIds.add(visible[i].id);
      }
    }
    if (rangeAnchorVisibleIdx != null) lastSelectedIdx = rangeAnchorVisibleIdx;
    renderStash();
  }
  function clearSelection() { selectedStashIds.clear(); renderStash(); }

  async function togglePinById(id) {
    const idx = findItemIdx(id);
    if (idx < 0) return;
    stashCache[idx].pinned = !stashCache[idx].pinned;
    await saveStash(stashCache, { toast: stashCache[idx].pinned ? "📌 Pinned" : "📍 Unpinned" });
  }

  async function removeTagFromItem(id, tag) {
    const idx = findItemIdx(id);
    if (idx < 0) return;
    stashCache[idx].tags = (stashCache[idx].tags || []).filter((t) => t !== tag);
    await saveStash(stashCache);
  }
  function startEditTagsById(id) {
    const idx = findItemIdx(id);
    if (idx < 0) return;
    const wrap = ui.ssList.querySelector(`.ss-item[data-id="${CSS.escape(id)}"]`);
    if (!wrap) return;
    const tagsRow = wrap.querySelector(".ss-tags");
    if (!tagsRow) return;
    const input = document.createElement("input");
    input.type = "text"; input.className = "ss-tag-input";
    input.value = (stashCache[idx].tags || []).join(", ");
    input.placeholder = "comma-separated tags (e.g. research, important, q3-2026)";
    input.maxLength = 200;
    tagsRow.replaceWith(input);
    input.focus(); input.select();
    let done = false;
    const save = async () => {
      if (done) return; done = true;
      const tags = input.value.split(",")
        .map((t) => t.trim().toLowerCase().replace(/^#/, ""))
        .filter((t) => t && t.length <= 32);
      stashCache[idx].tags = Array.from(new Set(tags));
      await saveStash(stashCache);
    };
    const cancel = () => { if (done) return; done = true; renderStash(); };
    input.addEventListener("blur", save);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); save(); }
      else if (e.key === "Escape") { e.preventDefault(); cancel(); }
    });
  }

  let saveInFlight = false;
  async function saveAnswerToStash() {
    if (saveInFlight) return;
    const md = (lastAnswer || "").trim();
    if (!md) return;
    saveInFlight = true;
    const sourceQuotes = (md.match(/^>\s?.+$/gm) || [])
      .map((l) => l.replace(/^>\s?/, "").trim())
      .filter((q) => q.length >= 12);
    const stripBlockquotes = (s) => s
      .replace(/^>\s?.*$/gm, "")        
      .replace(/\n{3,}/g, "\n\n")       
      .trim();
    const cleanMd = stripBlockquotes(md);
    const plain = cleanMd
      .replace(/\*\*([^*\n]+?)\*\*/g, "$1")
      .replace(/(^|[^*])\*([^*\n]+?)\*/g, "$1$2")
      .replace(/`([^`\n]+?)`/g, "$1")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    const item = {
      id: genStashId(),
      text: plain,
      formatted: cleanMd,
      sourceQuotes,                     
      url: location.href,
      title: document.title || location.href,
      label: "",
      tags: [],
      pinned: false,
      savedAt: Date.now()
    };
    const { stash = [] } = await chrome.storage.local.get("stash");
    const { items: migrated } = migrateStashItems(stash);
    const key = normalizeStashKey(item.formatted || item.text);
    const filtered = migrated.filter((x) => normalizeStashKey(x.formatted || x.text) !== key);
    const { items: updated, dropped } = pruneToCap([item, ...filtered]);
    await saveStash(updated);
    flash(ui.stashSave, "Saved ✓");
    flashSavedToast("Saved answer to your list");
    bumpEdgeTab();
    if (dropped > 0) {
      setTimeout(() => flashSavedToast(`List full — dropped ${dropped} oldest unpinned`), 800);
    }
    chrome.runtime.sendMessage({ type: "SQUEEBO_AUTO_LABEL", itemId: item.id }).catch(() => {});
    setTimeout(() => { saveInFlight = false; }, 500);
  }

  async function removeStashByIds(ids) {
    if (!ids || !ids.length) return;
    const items = ids.map(findItemById).filter(Boolean);
    if (!items.length) return;
    for (const it of items) {
      if (pendingRemovals.has(it.id)) continue;
      pendingRemovals.set(it.id, { item: it, timer: null });
    }
    selectedStashIds = new Set(Array.from(selectedStashIds).filter((id) => !pendingRemovals.has(id)));
    renderStashBadge();
    renderStash();
    showUndoToast(items);
  }
  async function removeStashItem(i) {
    const item = stashCache[i];
    if (!item) return;
    return removeStashByIds([item.id]);
  }
  function showUndoToast(items) {
    document.querySelectorAll(".ss-undo-toast").forEach((el) => el.remove());
    const toast = document.createElement("div");
    toast.className = "ss-undo-toast";
    const ids = items.map((x) => x.id);
    const msg = document.createElement("span");
    msg.className = "msg";
    msg.textContent = items.length === 1
      ? `Removed: ${(items[0].label || items[0].text || "").slice(0, 60)}`
      : `Removed ${items.length} items`;
    const undo = document.createElement("button");
    undo.className = "undo"; undo.textContent = "Undo";
    undo.addEventListener("click", () => undoRemoval(ids, toast));
    toast.appendChild(msg);
    toast.appendChild(undo);
    document.documentElement.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add("show"));
    const timer = setTimeout(async () => {
      for (const id of ids) pendingRemovals.delete(id);
      stashCache = stashCache.filter((x) => !ids.includes(x.id));
      try { await chrome.storage.local.set({ stash: stashCache }); } catch (_) {}
      renderStashBadge();
      if (stashOpen) renderStash();
      toast.classList.remove("show");
      setTimeout(() => toast.remove(), 320);
    }, UNDO_MS);
    for (const id of ids) {
      const p = pendingRemovals.get(id);
      if (p) { p.timer = timer; p.toastEl = toast; }
    }
  }
  function undoRemoval(ids, toast) {
    let timerCleared = false;
    for (const id of ids) {
      const p = pendingRemovals.get(id);
      if (p && p.timer && !timerCleared) { clearTimeout(p.timer); timerCleared = true; }
      pendingRemovals.delete(id);
    }
    if (toast) {
      toast.classList.remove("show");
      setTimeout(() => toast.remove(), 320);
    }
    renderStashBadge();
    if (stashOpen) renderStash();
  }

  function clearStashStep() {
    if (!pendingClear) {
      pendingClear = true;
      ui.ssClear.classList.add("confirming");
      ui.ssClear.textContent = "Click again to confirm";
      setTimeout(resetClearConfirm, 4000);
      return;
    }
    resetClearConfirm();
    performClearStash();
  }
  function resetClearConfirm() {
    if (!pendingClear || !ui) return;
    pendingClear = false;
    ui.ssClear.classList.remove("confirming");
    ui.ssClear.textContent = "Clear all";
  }
  async function performClearStash() {
    const pinned = stashCache.filter((x) => x.pinned);
    const removed = stashCache.filter((x) => !x.pinned);
    if (!removed.length) {
      flashSavedToast("Nothing to clear (all items pinned)");
      return;
    }
    stashCache = pinned;
    selectedStashIds.clear();
    try { await chrome.storage.local.set({ stash: stashCache }); } catch (_) {}
    renderStashBadge();
    renderStash();
    flashSavedToast(`Cleared ${removed.length} item${removed.length === 1 ? "" : "s"}${pinned.length ? ` (kept ${pinned.length} pinned)` : ""}`);
  }
  function clearStash() { clearStashStep(); }

  function startEditLabelById(id) {
    const idx = findItemIdx(id);
    if (idx < 0) return;
    const wrap = ui.ssList.querySelector(`.ss-item[data-id="${CSS.escape(id)}"]`);
    if (!wrap) return;
    const labelEl = wrap.querySelector(".ss-label");
    if (!labelEl) return;
    const input = document.createElement("input");
    input.type = "text"; input.className = "ss-label-input";
    input.value = stashCache[idx].label || "";
    input.placeholder = "title for this snippet (e.g. 'methodology', 'key finding')";
    input.maxLength = 80;
    labelEl.replaceWith(input);
    input.focus(); input.select();
    let done = false;
    const save = async () => {
      if (done) return; done = true;
      stashCache[idx].label = input.value.trim();
      await saveStash(stashCache);
    };
    const cancel = () => { if (done) return; done = true; renderStash(); };
    input.addEventListener("blur", save);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); save(); }
      else if (e.key === "Escape") { e.preventDefault(); cancel(); }
    });
  }
  function startEditLabel(i) {
    const item = stashCache[i];
    if (item) startEditLabelById(item.id);
  }

  function openFlashcardById(id) {
    const idx = findItemIdx(id);
    if (idx >= 0) openFlashcard(idx);
  }

  function selectedOrAllForExport(selectedOnly) {
    if (selectedOnly) {
      const ids = Array.from(selectedStashIds);
      return stashCache.filter((x) => ids.includes(x.id));
    }
    return getFilteredStash();
  }
  function exportStashMarkdown(selectedOnly) {
    const items = selectedOrAllForExport(selectedOnly);
    if (!items.length) {
      flashSavedToast(selectedOnly ? "Nothing selected to export" : "No items to export");
      return;
    }
    const lines = [];
    lines.push(`# Squeebo stash export`);
    lines.push(`*${items.length} item${items.length === 1 ? "" : "s"} · ${new Date().toLocaleString()}*`);
    lines.push("");
    items.forEach((item, i) => {
      const head = item.label || `Snippet ${i + 1}`;
      lines.push(`## ${head}`);
      if (item.pinned) lines.push("📌 *pinned*");
      const body = (item.formatted || item.text || "").trim();
      lines.push("");
      lines.push(body);
      lines.push("");
      if (item.url) lines.push(`Source: [${item.title || item.url}](${item.url})`);
      if (item.savedAt) lines.push(`*Saved ${new Date(item.savedAt).toLocaleString()}*`);
      lines.push("");
      lines.push("---");
      lines.push("");
    });
    const md = lines.join("\n");
    navigator.clipboard.writeText(md).then(
      () => flashSavedToast(`📋 Copied ${items.length} item${items.length === 1 ? "" : "s"} as Markdown`),
      () => downloadAsFile(md, `squeebo-stash-${Date.now()}.md`, "text/markdown")
    );
  }
  function exportStashJson(selectedOnly) {
    const items = selectedOrAllForExport(selectedOnly);
    if (!items.length) {
      flashSavedToast(selectedOnly ? "Nothing selected to export" : "No items to export");
      return;
    }
    const json = JSON.stringify({
      exportedAt: new Date().toISOString(),
      version: 1,
      count: items.length,
      items: items.map((x) => ({
        id: x.id,
        label: x.label || "",
        text: x.text || "",
        formatted: x.formatted || "",
        url: x.url || "",
        title: x.title || "",
        tags: x.tags || [],
        pinned: !!x.pinned,
        savedAt: x.savedAt || null
      }))
    }, null, 2);
    downloadAsFile(json, `squeebo-stash-${Date.now()}.json`, "application/json");
  }
  function downloadAsFile(content, filename, mime) {
    try {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = filename;
      document.documentElement.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      flashSavedToast(`💾 Downloaded ${filename}`);
    } catch (e) {
      flashSavedToast("Couldn't download — try Markdown copy instead");
    }
  }

  function moveStashFocus(delta) {
    const visible = getFilteredStash();
    if (!visible.length) { stashFocusIdx = -1; return; }
    if (stashFocusIdx < 0) stashFocusIdx = delta >= 0 ? 0 : visible.length - 1;
    else stashFocusIdx = Math.max(0, Math.min(visible.length - 1, stashFocusIdx + delta));
    setStashFocusVisual();
  }
  function setStashFocusVisual() {
    const els = ui.ssList.querySelectorAll(".ss-item");
    els.forEach((el) => el.classList.remove("kb-focused"));
    const target = els[stashFocusIdx];
    if (target) {
      target.classList.add("kb-focused");
      target.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }
  function handleStashListKey(e) {
    const key = e.key;
    if (key === "ArrowDown") { e.preventDefault(); moveStashFocus(+1); return; }
    if (key === "ArrowUp")   { e.preventDefault(); moveStashFocus(-1); return; }
    if (key === "Home")      { e.preventDefault(); stashFocusIdx = 0; setStashFocusVisual(); return; }
    if (key === "End")       { e.preventDefault(); stashFocusIdx = getFilteredStash().length - 1; setStashFocusVisual(); return; }
    if (key === "Enter") {
      const visible = getFilteredStash();
      const it = visible[stashFocusIdx];
      if (it) { e.preventDefault(); openFlashcardById(it.id); }
      return;
    }
    if (key === " ") {
      const visible = getFilteredStash();
      const it = visible[stashFocusIdx];
      if (it) { e.preventDefault(); toggleSelect(it.id, stashFocusIdx); }
      return;
    }
    if (key === "p" || key === "P") {
      const visible = getFilteredStash();
      const it = visible[stashFocusIdx];
      if (it) { e.preventDefault(); togglePinById(it.id); }
      return;
    }
    if (key === "Delete" || key === "Backspace") {
      const visible = getFilteredStash();
      const it = visible[stashFocusIdx];
      if (it) { e.preventDefault(); removeStashByIds([it.id]); }
      return;
    }
  }

  function openFlashcard(index) {
    const item = stashCache[index];
    if (!item) return;
    activeFlashcard = index;
    const labelTxt = (item.label || "").trim();
    if (labelTxt) { ui.fcTitle.textContent = labelTxt; ui.fcTitle.classList.remove("placeholder"); }
    else { ui.fcTitle.textContent = "Untitled snippet"; ui.fcTitle.classList.add("placeholder"); }
    if (item.formatted && item.formatted.trim()) {
      ui.fcBody.classList.remove("plain");
      ui.fcBody.innerHTML = renderMarkdown(autoNumberRecipeSteps(item.formatted));
    } else if (item.text && item.text.trim()) {
      const upgraded = autoNumberRecipeSteps(item.text);
      if (/^\s*\d+\.\s/m.test(upgraded)) {
        ui.fcBody.classList.remove("plain");
        ui.fcBody.innerHTML = renderMarkdown(upgraded);
      } else {
        ui.fcBody.classList.add("plain");
        ui.fcBody.textContent = item.text;
      }
    } else {
      ui.fcBody.classList.add("plain");
      ui.fcBody.textContent = "";
    }
    ui.fcWhen.textContent = "saved " + timeAgo(item.savedAt || Date.now());
    const sourceUrl = safeSourceUrl(item.url);
    if (sourceUrl) ui.fcSrc.href = sourceUrl;
    else ui.fcSrc.removeAttribute("href");
    ui.fcSrc.textContent = item.title || sourceUrl || "(no source)";
    ui.fcFind.disabled = !sourceUrl;
    const onSamePage = sameLocation(item.url, location.href);
    ui.fcFind.textContent = onSamePage ? "Jump to source" : "Open source & jump";
    ui.flashcard.classList.add("show");
    ui.fcBackdrop.classList.add("show");
  }
  function closeFlashcard() {
    ui.flashcard.classList.remove("show");
    ui.fcBackdrop.classList.remove("show");
    activeFlashcard = -1;
  }
  function editFlashcardTitleInline() {
    const i = activeFlashcard;
    if (i < 0) return;
    const item = stashCache[i];
    if (!item) return;
    const headEl = ui.fcTitle.parentElement;
    const titleEl = ui.fcTitle;
    const input = document.createElement("input");
    input.type = "text"; input.className = "fc-title-input";
    input.value = item.label || "";
    input.placeholder = "Title for this snippet (e.g. 'methodology', 'key finding')";
    input.maxLength = 80;
    headEl.replaceChild(input, titleEl);
    input.focus(); input.select();
    let done = false;
    const save = async () => {
      if (done) return; done = true;
      item.label = input.value.trim();
      await chrome.storage.local.set({ stash: stashCache });
      restore(item.label);
      renderStash();
    };
    const cancel = () => { if (done) return; done = true; restore(item.label || ""); };
    function restore(txt) {
      headEl.replaceChild(titleEl, input);
      if (txt) { titleEl.textContent = txt; titleEl.classList.remove("placeholder"); }
      else { titleEl.textContent = "Untitled snippet"; titleEl.classList.add("placeholder"); }
    }
    input.addEventListener("blur", save);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); save(); }
      else if (e.key === "Escape") { e.preventDefault(); cancel(); }
    });
  }

  function findStashOnPage(item) {
    if (sameLocation(item.url, location.href)) {
      jumpToStashOnSamePage(item);
      return;
    }
    chrome.runtime.sendMessage({
      type: "SQUEEBO_OPEN_AND_HIGHLIGHT", url: item.url, text: item.text
    }).catch(() => {});
    flashSavedToast(`Opening source page — Squeebo will jump to it when it loads`);
  }

  function jumpToStashOnSamePage(item) {
    clearHighlights();
    const snippet = (item.text || "").trim();
    if (!snippet) return;
    const meta = item.sourceMeta || {};

    if (Array.isArray(item.sourceQuotes) && item.sourceQuotes.length) {
      dlog("jump: trying", item.sourceQuotes.length, "saved source quote(s)");
      let hitCount = 0;
      for (const q of item.sourceQuotes) {
        const before = lastHighlights.length;
        findFullPhraseOnPage(q);
        hitCount += lastHighlights.length - before;
      }
      if (hitCount > 0) {
        const clean = lastHighlights.filter((m) => !isInsideNoiseArea(m));
        if (clean.length > 0 && clean.length !== lastHighlights.length) {
          pruneNoiseAreaHighlights();
        }
        const block = applyBlockHighlight(lastHighlights);
        if (block) scrollBlockIntoCenter(block);
        else lastHighlights[0].scrollIntoView({ behavior: "smooth", block: "center" });
        flashSavedToast(`Found ${lastHighlights.length} verbatim source match${lastHighlights.length === 1 ? "" : "es"}`);
        return;
      }
    }

    if (meta.domPath) {
      try {
        const el = document.querySelector(meta.domPath);
        if (el && el.textContent && containsFuzzy(el.textContent, snippet)) {
          ensureBlockHighlightStyles();
          el.classList.add("squeebo-block-hl");
          blockHighlights.push(el);
          findFullPhraseOnPage(snippet);
          scheduleBlockHighlightFade();
          scrollBlockIntoCenter(el);
          flashSavedToast("Found via stored DOM path");
          return;
        }
      } catch (_) {}
    }

    findAllPhrasesOnPage(snippet);
    if (lastHighlights.length > 0) {
      const block = applyBlockHighlight(lastHighlights);
      const target = block || lastHighlights[0];
      dlog("jump:   chosen block:",
                  block ? `<${block.tagName.toLowerCase()}>` : "(none)",
                  block ? `with ${(block.textContent || "").length} chars` : "");
      if (block) scrollBlockIntoCenter(block);
      else target.scrollIntoView({ behavior: "smooth", block: "center" });
      flashSavedToast(`Found ${lastHighlights.length} match${lastHighlights.length === 1 ? "" : "es"} from your list`);
      return;
    }

    if (meta.nearbyHeading) {
      const headingEl = findElementByHeadingText(meta.nearbyHeading);
      if (headingEl) {
        const section = findHeadingSection(headingEl);
        if (section) {
          const sectionText = (section.textContent || "");
          if (containsFuzzy(sectionText, snippet)) {
            ensureBlockHighlightStyles();
            section.classList.add("squeebo-block-hl");
            blockHighlights.push(section);
            findFullPhraseOnPage(snippet);
            scheduleBlockHighlightFade();
            scrollBlockIntoCenter(section);
            flashSavedToast(`Found via heading "${meta.nearbyHeading.slice(0, 40)}"`);
            return;
          }
        }
      }
    }

    const fuzzyCount = highlightTextOnPage([snippet]);
    if (fuzzyCount > 0 && lastHighlights[0]) {
      const block = applyBlockHighlight(lastHighlights);
      const target = block || lastHighlights[0];
      if (block) scrollBlockIntoCenter(block);
      else target.scrollIntoView({ behavior: "smooth", block: "center" });
      flashSavedToast(`Found ${fuzzyCount} fuzzy match${fuzzyCount === 1 ? "" : "es"}`);
      return;
    }

    const sentences = snippet.split(/(?<=[.!?])\s+/).filter((s) => s.length > 12);
    for (const s of sentences.slice(0, 3)) {
      if (findFullPhraseOnPage(s) > 0) {
        const block = applyBlockHighlight(lastHighlights);
        const target = block || lastHighlights[0];
        if (block) scrollBlockIntoCenter(block);
        else if (target) target.scrollIntoView({ behavior: "smooth", block: "center" });
        flashSavedToast("Found a partial match");
        return;
      }
    }
    flashSavedToast("Couldn't locate the saved passage on this page");
  }

  function containsFuzzy(haystack, needle) {
    const h = normalizeSearch(haystack).toLowerCase();
    const n = normalizeSearch(needle).toLowerCase();
    if (n.length < 12) return h.includes(n);
    const head = n.slice(0, 40);
    return h.includes(head);
  }

  function findElementByHeadingText(headingText) {
    if (!headingText) return null;
    const target = headingText.replace(/\s+/g, " ").trim().toLowerCase();
    if (!target) return null;
    const headings = document.querySelectorAll("h1, h2, h3, h4, h5, h6");
    let best = null;
    let bestLen = Infinity;
    for (const h of headings) {
      const txt = (h.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (!txt) continue;
      if (txt === target || txt.includes(target) || target.includes(txt)) {
        if (txt.length < bestLen) { best = h; bestLen = txt.length; }
      }
    }
    return best;
  }

  function findHeadingSection(headingEl) {
    if (!headingEl) return null;
    const sec = headingEl.closest("section, article, aside, main");
    if (sec && (sec.textContent || "").length <= SQUEEBO_BLOCK_MAX_CHARS * 2) return sec;
    return headingEl.parentElement || headingEl;
  }

  function scheduleBlockHighlightFade() {
    if (blockHighlightFadeTimer) clearTimeout(blockHighlightFadeTimer);
    if (blockHighlightClearTimer) clearTimeout(blockHighlightClearTimer);
    blockHighlightFadeTimer = setTimeout(() => {
      blockHighlights.forEach((el) => el && el.classList.add("squeebo-block-hl-fading"));
    }, 5000);
    blockHighlightClearTimer = setTimeout(() => {
      clearBlockHighlights();
    }, 6800);
  }

  function flashSavedToast(snippet) {
    const existing = document.querySelectorAll("[data-squeebo-toast='1']");
    if (existing.length >= 2) {
      const oldest = existing[0];
      oldest.style.opacity = "0";
      setTimeout(() => oldest.remove(), 200);
    }
    const toast = document.createElement("div");
    toast.dataset.squeeboToast = "1";
    toast.style.cssText = [
      "all: initial",
      "position: fixed", "right: 24px", "bottom: 130px", "z-index: 2147483647",
      "background: #1A1A1A", "color: white",
      "padding: 10px 16px", "border-radius: 999px",
      "font: 500 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif",
      "box-shadow: 0 8px 24px rgba(0,0,0,0.25)",
      "opacity: 0", "transform: translateY(10px)",
      "transition: opacity 0.25s ease, transform 0.25s ease",
      "pointer-events: none",
      "max-width: 360px", "overflow: hidden", "text-overflow: ellipsis", "white-space: nowrap"
    ].join(";");
    const text = (snippet || "").trim();
    toast.textContent = `${text.slice(0, 80)}${text.length > 80 ? "…" : ""}`;
    document.documentElement.appendChild(toast);
    requestAnimationFrame(() => {
      toast.style.opacity = "1";
      toast.style.transform = "translateY(0)";
    });
    setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transform = "translateY(10px)";
      setTimeout(() => toast.remove(), 320);
    }, 2400);
  }

  async function handleFiles(fileList) {
    const files = Array.from(fileList || []).filter(
      (f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name)
    );
    if (!files.length) { flashDrop("Only PDF files for now."); return; }
    ui.drop.classList.add("parsing");
    for (const file of files) {
      ui.drop.textContent = `📄 reading ${file.name}…`;
      try {
        const text = await parsePdf(file);
        attachedDocs.push({ name: file.name, text });
        renderDocChips();
      } catch (e) {
        console.warn("PDF parse failed:", e);
        flashDrop(`Couldn't parse ${file.name}: ${String(e.message || e)}`);
      }
    }
    ui.drop.classList.remove("parsing");
    resetDropLabel();
    ui.fileInput.value = "";
  }
  function flashDrop(msg) {
    ui.drop.textContent = msg;
    setTimeout(resetDropLabel, 2200);
  }
  function resetDropLabel() {
    ui.drop.textContent = "Attach PDF";
  }
  function renderDocChips() {
    ui.docs.innerHTML = "";
    attachedDocs.forEach((doc, i) => {
      const chip = document.createElement("span");
      chip.className = "doc-chip";
      const name = document.createElement("span");
      name.className = "name"; name.textContent = doc.name;
      const rm = document.createElement("button");
      rm.className = "rm"; rm.title = "Remove"; rm.textContent = "×";
      rm.addEventListener("click", () => {
        attachedDocs.splice(i, 1);
        renderDocChips();
      });
      chip.appendChild(name);
      chip.appendChild(rm);
      ui.docs.appendChild(chip);
    });
    if (ui.drop) ui.drop.classList.toggle("show", attachedDocs.length > 0);
  }
  async function loadPdfJs() {
    if (pdfjsCache) return pdfjsCache;
    const url = chrome.runtime.getURL("pdf.mjs");
    const mod = await import(url);
    const lib = mod.default || mod;
    if (lib.GlobalWorkerOptions) {
      lib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("pdf.worker.mjs");
    }
    pdfjsCache = lib;
    return lib;
  }
  async function parsePdf(file) {
    const pdfjs = await loadPdfJs();
    const buf = await file.arrayBuffer();
    const pdf = await pdfjs.getDocument({ data: buf, useWorkerFetch: false, isEvalSupported: false }).promise;
    const out = [];
    const limit = Math.min(pdf.numPages, 200);
    for (let i = 1; i <= limit; i++) {
      const page = await pdf.getPage(i);
      const tc = await page.getTextContent();
      const text = tc.items.map((it) => ("str" in it ? it.str : "")).join(" ").replace(/\s+/g, " ").trim();
      if (text) out.push(`--- Page ${i} ---\n${text}`);
    }
    return out.join("\n\n");
  }

  const SAVE_INTENT_RE = new RegExp(
    "^\\s*(?:please\\s+|pls\\s+|hey\\s+squeebo[,\\s]+)?" +
      "(?:save|bookmark|remember|stash|keep|pin|store|add)" +
      "(?:\\s+(?:this|that|it|me|us)?\\s*(?:answer|response|reply|snippet|note|result|one)?(?:\\s+(?:to|in|on)\\s+(?:my\\s+)?(?:list|stash|library|bookmarks?))?(?:\\s+(?:for|please|pls)\\s*(?:me|us)?)?)?" +
      "[.!\\s]*$",
    "i"
  );
  function isSaveCommand(text) {
    if (!text) return false;
    const s = String(text).trim();
    if (!s) return false;
    if (s.length > 40) return false;
    if (/^(?:save|bookmark|remember|stash|keep|pin|store)[.!\s]*$/i.test(s)) return true;
    return SAVE_INTENT_RE.test(s);
  }
  async function isCurrentAnswerAlreadySaved() {
    const md = (lastAnswer || "").trim();
    if (!md) return false;
    const cleanMd = md.replace(/^>\s?.*$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
    const plain = cleanMd
      .replace(/\*\*([^*\n]+?)\*\*/g, "$1")
      .replace(/(^|[^*])\*([^*\n]+?)\*/g, "$1$2")
      .replace(/`([^`\n]+?)`/g, "$1")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    const targetKey = normalizeStashKey(cleanMd || plain);
    try {
      const { stash = [] } = await chrome.storage.local.get("stash");
      return stash.some((x) => normalizeStashKey(x.formatted || x.text) === targetKey);
    } catch (_) {
      return false;
    }
  }
  async function runConversationalSave() {
    if (!lastAnswer) {
      flashSavedToast("Nothing to save yet — ask a question first");
      return;
    }
    if (await isCurrentAnswerAlreadySaved()) {
      flashSavedToast("Already saved ✓");
      ui.prompt.value = "";
      try { ui.prompt.dispatchEvent(new Event("input", { bubbles: true })); } catch (_) {}
      if (ui.stashSave) flash(ui.stashSave, "Already saved");
      return;
    }
    try { await navigator.clipboard.writeText(lastAnswer); } catch (_) {}
    await saveAnswerToStash();
    ui.prompt.value = "";
    try { ui.prompt.dispatchEvent(new Event("input", { bubbles: true })); } catch (_) {}
  }

  let queryInFlight = false;
  async function runQuery() {
    if (queryInFlight) return;
    const prompt = ui.prompt.value.trim();
    if (!prompt) { ui.prompt.focus(); return; }
    if (isSaveCommand(prompt)) {
      await runConversationalSave();
      return;
    }
    queryInFlight = true;
    const overrideModeKey = nextScopeOverride === "page" ? "page" : null;
    nextScopeOverride = null;
    const activeMode = SCAN_MODES[overrideModeKey] || SCAN_MODES[scanMode] || SCAN_MODES[DEFAULT_SCAN_MODE];
    const scope = activeMode.scope;
    const modeMaxPages = activeMode.maxPages;
    const modeMaxDepth = activeMode.maxDepth;
    const modeEstimate = activeMode.estimatedSeconds;

    scanMemory = null;
    lastQuestion = prompt;
    answerQuestion = prompt;
    lastAnswer = ""; lastSources = [];
    resetStreamRender();
    conversationMessages = []; conversationSources = [];
    conversationModel = ""; conversationPageCount = 0; conversationTurnIndex = 0;
    if (ui.fuInput) ui.fuInput.value = "";

    ui.modalBody.classList.remove("error", "streaming");
    ui.modalBody.classList.add("empty");
    ui.modalBody.innerHTML = "";
    ui.modalBadge.style.display = "none";
    ui.modalQuestion.textContent = prompt;
    ui.modalQuestion.classList.add("show");
    ui.modalThinkingText.textContent =
      scope === "stash" ? "Searching your list…"
    : scope === "site"  ? "Scanning site…"
    : "Reading this page…";
    ui.modalThinkingUrl.textContent = modeEstimate ? `Usually about ${modeEstimate}s` : "";
    ui.stashSave.disabled = true;
    if (ui.crawlProgress && ui.crawlProgressBar) {
      ui.crawlProgress.classList.remove("show");
      ui.crawlProgressBar.style.width = "0%";
    }

    setState("scanning");
    setBusy(true);
    startScanFx();

    const extraDocs = [];
    if (includeRelatedStash && relatedStashCache.length && scope !== "stash") {
      relatedStashCache.forEach((it, i) => {
        extraDocs.push({
          name: `Related from your list · ${(it.label || it.title || "snippet").slice(0, 50)}`,
          text: it.formatted || it.text || "",
          url: it.url || ""
        });
      });
    }
    if (scope === "stash") {
      const items = (stashOpen && stashSearch) ? getFilteredStash() : stashCache.filter((x) => !pendingRemovals.has(x.id));
      const capped = items.slice(0, 50);
      capped.forEach((it, i) => {
        extraDocs.push({
          name: `List #${i + 1} · ${(it.label || it.title || "snippet").slice(0, 60)}`,
          text: it.formatted || it.text || "",
          url: it.url || ""
        });
      });
      if (!capped.length) {
        showError("Your stash is empty — save some snippets first, then ask them questions.");
        return;
      }
    }

    try {
      const resp = await chrome.runtime.sendMessage({
        type: "SQUEEBO_QUERY", prompt, scope,
        maxPages: modeMaxPages,
        maxDepth: modeMaxDepth,
        attachedDocs: [
          ...attachedDocs.map((d) => ({ name: d.name, text: d.text })),
          ...extraDocs
        ]
      });
      if (!resp || !resp.ok) showError(resp?.error || "Squeebo couldn't complete that.");
    } catch (e) {
      showError(String(e && e.message || e));
    }
  }

  async function runFollowUp() {
    if (queryInFlight) return;       
    const text = ui.fuInput.value.trim();
    if (!text) return;
    if (isSaveCommand(text)) {
      ui.fuInput.value = "";
      await runConversationalSave();
      return;
    }
    if (!conversationMessages.length) return;
    queryInFlight = true;
    answerQuestion = text;

    let targetedPage = null;
    let targetedError = null;
    if (hasScanMemory()) {
      const isDetail = looksLikeDetailQuestion(text);
      const match = detectTargetPageForFollowUp(text);
      dlog("Follow-up debug ────────────────────────────");
      dlog("  query:", JSON.stringify(text));
      dlog("  detail question?:", isDetail);
      if (match) {
        dlog("  matched title:", JSON.stringify(match.page.title));
        dlog("  matched url:  ", match.page.url);
        dlog("  match score:  ", match.score.toFixed(2),
                    "(hits:", match.hits, "; reason:", match.reason + ")");
      } else {
        dlog("  matched page: none (no cached page title/URL matches query or recent turns)");
      }
      if (match && isDetail) {
        const cached = getCachedFetchedPage(match.page.url);
        dlog("  cached content:",
                    cached ? `HIT (${cached.text.length} chars from ${new Date(cached.fetchedAt).toLocaleTimeString()})` : "MISS");
        ui.modalQuestion.textContent = text;
        ui.modalQuestion.classList.add("show");
        ui.modalBody.classList.remove("error");
        ui.modalBody.classList.add("streaming");
        ui.modalBody.innerHTML =
          `<p class="follow-up-status" style="opacity:0.7;font-style:italic;">` +
          `Opening that page… <span style="opacity:0.6">(${escapeHtml(match.page.title)})</span></p>`;
        ui.stashSave.disabled = true;
        ui.fuInput.disabled = true;
        ui.fuSend.disabled = true;
        dlog("  targeted fetch: TRIGGERED for", match.page.url);
        const result = await fetchTargetPage(match.page.url);
        if (result && result.ok && result.page && result.page.text) {
          dlog("  fetch result: OK",
                      result.fromCache ? "(from cache)" : "(from network)",
                      "→ extracted", result.page.text.length, "chars");
          targetedPage = result.page;
        } else {
          const reason = (result && result.error) || "unknown error";
          dwarn("  fetch result: FAIL →", reason);
          targetedError = reason;
        }
      } else {
        dlog("  targeted fetch: skipped",
                    !match ? "(no page match)" : "(not a detail question)");
      }
      dlog("─────────────────────────────────────────────");
    }

    let outboundUserContent = text;
    if (targetedPage) {
      outboundUserContent =
        `<freshly-fetched-page url="${targetedPage.url}" title="${(targetedPage.title || "").replace(/"/g, "&quot;")}">\n` +
        targetedPage.text +
        `\n</freshly-fetched-page>\n\n` +
        `The above page was fetched just now in full to answer this follow-up. ` +
        `Prefer it over the original crawl snippet for "${targetedPage.title}".\n\n` +
        `User's question:\n${text}`;
    }
    conversationMessages.push({ role: "user", content: outboundUserContent });

    ui.fuInput.value = "";
    ui.fuInput.disabled = true;
    ui.fuSend.disabled = true;

    resetStreamRender();

    ui.modalBody.classList.remove("error");
    ui.modalBody.classList.add("streaming");
    let followUpStatus;
    if (targetedPage) {
      followUpStatus = `Reading <em>${escapeHtml(targetedPage.title || targetedPage.url)}</em>…`;
    } else if (targetedError) {
      followUpStatus =
        `<span class="follow-up-warning">⚠️ Couldn't open that page: ${escapeHtml(targetedError)}.</span><br>` +
        `Answering from what I already found…`;
    } else if (hasScanMemory()) {
      followUpStatus = "Checking what I found…";
    } else {
      followUpStatus = "Thinking…";
    }
    ui.modalBody.innerHTML =
      `<p class="follow-up-status" style="opacity:0.75;font-style:italic;">${followUpStatus}</p>`;
    ui.stashSave.disabled = true;
    ui.modalQuestion.textContent = text;
    ui.modalQuestion.classList.add("show");
    conversationTurnIndex++;
    ui.modalBadge.style.display = "inline-block";
    ui.modalBadge.textContent = targetedPage
      ? `follow-up #${conversationTurnIndex} · ${truncateForBadge(targetedPage.title)}`
      : `follow-up #${conversationTurnIndex}`;

    try {
      const resp = await chrome.runtime.sendMessage({
        type: "SQUEEBO_QUERY",
        isFollowUp: true,
        messages: conversationMessages,
        model: conversationModel,
        sources: conversationSources,
        pageCount: conversationPageCount
      });
      if (!resp || !resp.ok) showError(resp?.error || "Squeebo couldn't complete that.");
    } catch (e) {
      showError(String(e && e.message || e));
    }
  }
  function truncateForBadge(s) {
    const t = String(s || "");
    return t.length > 40 ? t.slice(0, 38) + "…" : t;
  }

  function setBusy(b) {
    ui.go.disabled = b;
    ui.go.textContent = b ? "Thinking…" : "Ask";
  }
  const SCAN_TIPS = [
    "Right-click any text on a page to save it to your list.",
    "Click the 📖 pill on each answer to jump to its exact source.",
    "Choose “This page” when you only need the current page.",
    "You can drag the chatbox anywhere — its position saves automatically.",
    "Press / inside the list sidebar to jump straight to search.",
    "Your list works across any site you visit."
  ];
  let scanTipIdx = 0;
  let scanTipTimer = 0;
  function startScanTips() {
    if (!ui || !ui.modalThinkingUrl) return;
    scanTipIdx = Math.floor(Math.random() * SCAN_TIPS.length);
    clearInterval(scanTipTimer);
    scanTipTimer = setInterval(() => {
      scanTipIdx = (scanTipIdx + 1) % SCAN_TIPS.length;
      const el = ui && ui.modalThinkingUrl;
      if (!el) return;
      el.style.opacity = "0";
      setTimeout(() => {
        if (ui && ui.modalThinkingUrl) {
          ui.modalThinkingUrl.textContent = "💡 " + SCAN_TIPS[scanTipIdx];
          ui.modalThinkingUrl.style.opacity = "0.8";
        }
      }, 220);
    }, 4200);
  }
  function stopScanTips() {
    clearInterval(scanTipTimer);
    scanTipTimer = 0;
  }
  function renderProgress(msg) {
    if (msg.stage === "crawling") {
      ui.modalThinkingText.textContent = `Reading page ${msg.current} of ${msg.max}…`;
      if (!scanTipTimer && msg.max > 3) {
        ui.modalThinkingUrl.textContent = "💡 " + SCAN_TIPS[Math.floor(Math.random() * SCAN_TIPS.length)];
        ui.modalThinkingUrl.style.opacity = "0.8";
        startScanTips();
      }
      if (ui.crawlProgress && ui.crawlProgressBar) {
        ui.crawlProgress.classList.add("show");
        const pct = Math.max(2, Math.min(100, Math.floor((msg.current / msg.max) * 100)));
        ui.crawlProgressBar.style.width = pct + "%";
      }
    } else if (msg.stage === "querying") {
      ui.modalThinkingText.textContent = `Reading ${msg.pageCount} page${msg.pageCount === 1 ? "" : "s"}…`;
      stopScanTips();
      if (ui.crawlProgress && ui.crawlProgressBar) {
        ui.crawlProgressBar.style.width = "100%";
        setTimeout(() => ui.crawlProgress && ui.crawlProgress.classList.remove("show"), 600);
      }
    }
  }

  function onStreamStart(msg) {
    setState("results");
    resetStreamRender();
    stopScanTips();
    lastSources = msg.sources || [];
    ui.modalBody.classList.add("streaming");
    ui.modalBody.classList.remove("empty", "error");
    if (msg.firstUserMessage) {
      ui.modalBody.innerHTML = "";
    }
    renderSources(lastSources);
    if (msg.firstUserMessage) {
      conversationMessages = [{ role: "user", content: msg.firstUserMessage }];
      conversationSources = msg.sources || [];
      conversationModel = msg.model || "";
      conversationPageCount = msg.pageCount || 1;
      conversationTurnIndex = 0;
      ui.modalBadge.style.display = "none";
    }
  }
  function resetStreamRender() {
    clearTimeout(streamRenderTimer);
    streamRenderTimer = 0;
    pendingText = "";
    visibleText = "";
    quoteVerifications = [];
  }

  function onStreamChunk(text) {
    if (!queryInFlight) return;
    pendingText += text;
    if (!streamRenderTimer) {
      streamRenderTimer = setTimeout(renderStreamText, STREAM_RENDER_INTERVAL_MS);
    }
  }

  function renderStreamText() {
    clearTimeout(streamRenderTimer);
    streamRenderTimer = 0;
    if (!pendingText) return;
    const body = ui.modalBody;
    const atBottom = body.scrollHeight - body.clientHeight - body.scrollTop < 32;
    visibleText += pendingText;
    pendingText = "";
    body.innerHTML = renderMarkdown(visibleText, { jumpQuotes: true });
    if (atBottom) body.scrollTop = body.scrollHeight;
  }

  function onStreamDone() {
    if (!queryInFlight) return;
    renderStreamText();
    if (!visibleText.trim()) {
      showError("Squeebo received an empty answer. Try asking again.");
      return;
    }
    applyQuoteVerifications(quoteVerifications);
    finalizeStream();
  }

  function finalizeStream() {
    ui.modalBody.classList.remove("streaming");
    lastAnswer = visibleText;
    renderCurrentAnswerButton();
    chrome.runtime.sendMessage({
      type: "SQUEEBO_HISTORY_ADD",
      question: answerQuestion,
      answer: lastAnswer,
      sources: lastSources,
      followUp: conversationTurnIndex > 0
    }).then((result) => {
      if (!result?.ok) ui.historyStatus.textContent = "This answer couldn’t be added to history.";
    }).catch(() => {
      ui.historyStatus.textContent = "This answer couldn’t be added to history.";
    });
    setBusy(false); stopScanFx();
    queryInFlight = false;
    ui.stashSave.disabled = !visibleText;
    if (visibleText) conversationMessages.push({ role: "assistant", content: visibleText });
    const MAX_FOLLOWUP_TURNS = 8;
    const maxMessages = 1 + MAX_FOLLOWUP_TURNS * 2;
    if (conversationMessages.length > maxMessages) {
      const initial = conversationMessages[0];
      const tail = conversationMessages.slice(-(MAX_FOLLOWUP_TURNS * 2));
      conversationMessages = [initial, ...tail];
      dlog("conversation: trimmed to", conversationMessages.length, "messages");
    }
    if (
      visibleText &&
      conversationTurnIndex === 0 &&
      conversationSources.length > 1
    ) {
      recordScanMemory({
        query: lastQuestion,
        sources: conversationSources,
        model: conversationModel,
        pageCount: conversationPageCount,
        answerMd: visibleText
      });
    }
    if (ui.fuInput) {
      ui.fuInput.disabled = false;
      ui.fuSend.disabled = false;
      setTimeout(() => {
        if (state === "results" && !ui.history.open) ui.fuInput.focus();
      }, 100);
    }
    blinkMascot();
    if (autoStashOnDone && visibleText) {
      autoStashOnDone = false;
      setTimeout(() => saveAnswerToStash(), 600);
    }
  }
  function classifyError(raw) {
    const s = String(raw || "").toLowerCase();
    if (!s) return "generic";
    if (/claude api (401|403)\b/.test(s)) return "auth";
    if (s.includes("received an empty answer")) return "empty-answer";
    if (s.includes("stash is empty") || s.includes("list is empty")) return "empty-stash";
    if (s.includes("only search web") || s.includes("only work on") ||
        s.includes("chrome://") || s.includes("about:") || s.includes("not http"))
      return "unsupported";
    if (s.includes("failed to fetch") || s.includes("networkerror") ||
        s.includes("network error") || s.includes("err_") ||
        s.includes("offline"))
      return "network";
    if (s.includes("timeout") || s.includes("timed out") ||
        s.includes("took too long") || s.includes("aborted"))
      return "timeout";
    if (s.includes("couldn't extract") || s.includes("no text") ||
        s.includes("empty") || s.includes("blocked") ||
        s.includes("paywall") || s.includes("forbidden"))
      return "blocked";
    if (/5\d\d/.test(s) || s.includes("internal server") ||
        s.includes("service unavailable") || s.includes("bad gateway") ||
        s.includes("server is")) return "server-down";
    if (/4\d\d/.test(s) || s.includes("rejected") || s.includes("bad request"))
      return "server-reject";
    return "generic";
  }

  const ERROR_TEMPLATES = {
    "empty-answer": {
      icon: "💬",
      title: "No answer came back",
      message: "Try sending your question again.",
      actions: ["retry"]
    },
    network: {
      icon: "📡",
      title: "Can't reach the internet",
      message: "Squeebo needs a connection to think. Check your network, then try again.",
      actions: ["retry", "refresh"]
    },
    timeout: {
      icon: "⏱",
      title: "That took too long",
      message: "The scan timed out. Try a narrower question, or switch to This page for a quicker answer.",
      actions: ["retry", "this-page"]
    },
    blocked: {
      icon: "🚫",
      title: "Can't read this page",
      message: "This page might block extensions, sit behind a paywall, or use a layout I don't recognize yet. Try Whole site to look across related pages.",
      actions: ["deep-scan", "retry", "refresh"]
    },
    unsupported: {
      icon: "🌐",
      title: "Page not supported",
      message: "Squeebo works on regular web pages (https) and local files. Chrome's built-in pages and the new-tab page aren't supported.",
      actions: []
    },
    "server-down": {
      icon: "🔧",
      title: "Squeebo's server is having issues",
      message: "Try again in a moment — this usually clears up quickly. If it keeps failing, the proxy may be temporarily down.",
      actions: ["retry"]
    },
    "server-reject": {
      icon: "⚠️",
      title: "Squeebo couldn't process that",
      message: "The request was rejected. Try simplifying your question, or refresh the page and try again.",
      actions: ["retry", "refresh"]
    },
    auth: {
      icon: "🔑",
      title: "Squeebo’s server rejected the request",
      message: "Try again in a moment. If this keeps happening, contact the extension maintainer.",
      actions: ["retry"]
    },
    "empty-stash": {
      icon: "📭",
      title: "Your list is empty",
      message: "Right-click any text on a page → \"Save selection to Squeebo\" to stash it. Then come back and ask questions about your saved items.",
      actions: []
    },
    "no-match": {
      icon: "🔍",
      title: "Couldn't find anything useful here yet",
      message: "Try Whole site to look across related pages, or rephrase with more specific keywords.",
      actions: ["deep-scan", "retry"]
    },
    generic: {
      icon: "⚠️",
      title: "Something went wrong",
      message: "Try again — if it keeps failing, refresh the page or restart Squeebo.",
      actions: ["retry", "refresh"]
    }
  };

  function getErrorActions() {
    return {
      retry: {
        label: "Try again",
        primary: true,
        run: () => {
          if (lastQuestion) {
            ui.prompt.value = lastQuestion;
            runQuery();
          } else {
            setState("expanded");
            setTimeout(() => ui.prompt && ui.prompt.focus(), 80);
          }
        }
      },
      refresh: {
        label: "Refresh page",
        primary: false,
        run: () => { try { location.reload(); } catch (_) {} }
      },
      "deep-scan": {
        label: "Search whole site",
        primary: false,
        run: () => {
          scanMode = "deep";
          try { localStorage.setItem("__squeebo_scan_mode", "deep"); } catch (_) {}
          if (typeof renderScanModeButtons === "function") renderScanModeButtons();
          if (lastQuestion) {
            ui.prompt.value = lastQuestion;
            runQuery();
          }
        }
      },
      "this-page": {
        label: "Search this page only",
        primary: false,
        run: () => {
          scanMode = "page";
          try { localStorage.setItem("__squeebo_scan_mode", "page"); } catch (_) {}
          if (typeof renderScanModeButtons === "function") renderScanModeButtons();
          if (lastQuestion) {
            ui.prompt.value = lastQuestion;
            runQuery();
          }
        }
      }
    };
  }

  function renderErrorCard(template, rawErrorString) {
    if (!ui || !ui.modalBody) return;
    const actionsRegistry = getErrorActions();
    const card = document.createElement("div");
    card.className = "error-card";

    const icon = document.createElement("div");
    icon.className = "icon";
    icon.textContent = template.icon || "⚠️";
    card.appendChild(icon);

    const title = document.createElement("div");
    title.className = "title";
    title.textContent = template.title;
    card.appendChild(title);

    const message = document.createElement("div");
    message.className = "message";
    message.textContent = template.message;
    card.appendChild(message);

    if (template.actions && template.actions.length) {
      const actionsRow = document.createElement("div");
      actionsRow.className = "actions";
      template.actions.forEach((key, idx) => {
        const def = actionsRegistry[key];
        if (!def) return;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "err-btn" + (idx === 0 && def.primary !== false ? " primary" : "");
        btn.textContent = def.label;
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          try { def.run(); } catch (err) { derror("recovery action failed:", err); }
        });
        actionsRow.appendChild(btn);
      });
      card.appendChild(actionsRow);
    }

    const rawStr = String(rawErrorString || "").trim();
    if (rawStr && rawStr !== template.message) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "debug-toggle";
      toggle.textContent = "Details";
      const detail = document.createElement("div");
      detail.className = "debug-detail";
      detail.textContent = rawStr;
      toggle.addEventListener("click", () => {
        detail.classList.toggle("show");
        toggle.textContent = detail.classList.contains("show") ? "Hide details" : "Details";
      });
      card.appendChild(toggle);
      card.appendChild(detail);
    }

    ui.modalBody.innerHTML = "";
    ui.modalBody.appendChild(card);
  }

  function showError(raw) {
    resetStreamRender();
    setState("results");
    lastAnswer = ""; lastSources = [];
    stopScanTips();
    ui.modalBody.classList.remove("streaming", "empty");
    ui.modalBody.classList.add("error");
    setBusy(false); stopScanFx();
    queryInFlight = false;     
    if (ui.fuInput) { ui.fuInput.disabled = false; ui.fuSend.disabled = false; }
    try {
      const type = classifyError(raw);
      const template = ERROR_TEMPLATES[type] || ERROR_TEMPLATES.generic;
      renderErrorCard(template, raw);
      dlog("error: type =", type, "| raw =", raw);
    } catch (rendererErr) {
      derror("error renderer failed:", rendererErr);
      ui.modalBody.textContent = String(raw || "Something went wrong. Try again.");
    }
  }
  function friendlyError(raw) {
    const t = classifyError(raw);
    return (ERROR_TEMPLATES[t] || ERROR_TEMPLATES.generic).message;
  }
  function renderSources(_sources) {
  }
  function blinkMascot() {
    ui.mascot.classList.add("blink");
    setTimeout(() => ui.mascot.classList.remove("blink"), 260);
  }

  let scanEl = null;
  function startScanFx() {
    stopScanFx();
    scanEl = document.createElement("div");
    scanEl.id = "squeebo-scan";
    Object.assign(scanEl.style, {
      position: "fixed", left: "0", top: "0", width: "120px", height: "120px",
      pointerEvents: "none", zIndex: "2147483646",
      filter: "drop-shadow(0 4px 10px rgba(0, 0, 0, 0.08))",
      transition: "transform 1.1s cubic-bezier(.45,.05,.55,.95), opacity 0.3s ease",
      opacity: "0",
    });
    scanEl.innerHTML = SCAN_SVG;
    document.documentElement.appendChild(scanEl);
    const scan = scanEl;
    requestAnimationFrame(() => {
      if (scan !== scanEl) return;
      scan.style.opacity = "1";
      sweepLoop(scan);
    });
  }
  function sweepLoop(scan) {
    if (scan !== scanEl) return;
    const w = window.innerWidth, h = window.innerHeight;
    const x = Math.random() * (w - 200) + 40;
    const y = Math.random() * (h - 200) + 40;
    scan.style.transform = `translate(${x}px, ${y}px)`;
    setTimeout(() => sweepLoop(scan), 1100);
  }
  function stopScanFx() {
    if (!scanEl) return;
    scanEl.style.opacity = "0";
    const dead = scanEl;
    scanEl = null;
    setTimeout(() => dead.remove(), 350);
  }


  const SQUEEBO_BLOCK_TAGS_LEAF = new Set([
    "LI","DD","DT","TR","P","BLOCKQUOTE","FIGURE","FIGCAPTION","PRE",
    "H1","H2","H3","H4","H5","H6","SUMMARY","DETAILS","ADDRESS"
  ]);
  const SQUEEBO_BLOCK_TAGS_CONTAINER = new Set([
    "UL","OL","DL","TABLE","TBODY","THEAD","SECTION","ARTICLE","ASIDE","MAIN","NAV","FORM"
  ]);
  const SQUEEBO_BLOCK_MAX_CHARS = 5000;

  let blockHighlights = [];
  let blockHighlightFadeTimer = 0;
  let blockHighlightClearTimer = 0;

  function ensureBlockHighlightStyles() {
    if (document.getElementById("squeebo-block-hl-styles")) return;
    const style = document.createElement("style");
    style.id = "squeebo-block-hl-styles";
    style.textContent = `
      @keyframes squeebo-block-pulse {
        0%   { box-shadow: 0 0 0 0 rgba(153,61,60,0.55), 0 0 28px 4px rgba(153,61,60,0.35); }
        100% { box-shadow: 0 0 0 4px rgba(153,61,60,0.30), 0 0 18px 2px rgba(153,61,60,0.18); }
      }
      .squeebo-block-hl {
        outline: 3px solid #993d3c !important;
        outline-offset: 2px !important;
        border-radius: 6px !important;
        box-shadow: 0 0 0 4px rgba(153,61,60,0.30), 0 0 18px 2px rgba(153,61,60,0.18) !important;
        animation: squeebo-block-pulse 1.4s ease-out 0s 2 alternate !important;
        scroll-margin-top: 80px !important;
        scroll-margin-bottom: 80px !important;
        transition: outline-color 1.2s ease, box-shadow 1.2s ease !important;
        position: relative;
        z-index: 2147483646 !important;
      }
      .squeebo-block-hl.squeebo-block-hl-fading {
        outline-color: transparent !important;
        box-shadow: 0 0 0 0 transparent, 0 0 0 0 transparent !important;
        animation: none !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function applyBlockHighlight(matchNodes) {
    ensureBlockHighlightStyles();
    if (!matchNodes || !matchNodes.length) return null;
    const live = matchNodes.filter((n) => n && document.contains(n));
    if (!live.length) return null;

    const first = live[0];
    if (!first.parentElement) return null;

    let chosen = null;
    let current = first.parentElement;
    while (current && current !== document.body && current !== document.documentElement) {
      const tag = current.tagName;
      const containsAll = live.every((n) => current.contains(n));
      if (containsAll) {
        if (SQUEEBO_BLOCK_TAGS_LEAF.has(tag)) {
          chosen = current;
          break;
        }
        const len = (current.textContent || "").length;
        if (!chosen && len > 40 && len <= SQUEEBO_BLOCK_MAX_CHARS) {
          chosen = current;
        }
      }
      current = current.parentElement;
    }
    if (!chosen) chosen = first.parentElement;

    if (chosen.tagName === "LI") {
      const liSet = new Set();
      live.forEach((n) => { const li = n.closest && n.closest("li"); if (li) liSet.add(li); });
      if (liSet.size > 1) {
        const list = chosen.closest("ul, ol, dl");
        if (list && Array.from(liSet).every((li) => list.contains(li))) chosen = list;
      }
    } else if (chosen.tagName === "TR") {
      const trSet = new Set();
      live.forEach((n) => { const tr = n.closest && n.closest("tr"); if (tr) trSet.add(tr); });
      if (trSet.size > 1) {
        const table = chosen.closest("table");
        if (table) chosen = table;
      }
    } else if (chosen.tagName === "P") {
      const pSet = new Set();
      live.forEach((n) => { const p = n.closest && n.closest("p"); if (p) pSet.add(p); });
      if (pSet.size > 1) {
        const parent = chosen.parentElement;
        if (parent && Array.from(pSet).every((p) => parent.contains(p))) {
          const len = (parent.textContent || "").length;
          if (len <= SQUEEBO_BLOCK_MAX_CHARS) chosen = parent;
        }
      }
    }

    if (chosen === document.body || chosen === document.documentElement) return null;
    const finalLen = (chosen.textContent || "").length;
    if (finalLen > SQUEEBO_BLOCK_MAX_CHARS * 2) {
      return null;
    }

    chosen.classList.add("squeebo-block-hl");
    blockHighlights.push(chosen);

    if (blockHighlightFadeTimer) clearTimeout(blockHighlightFadeTimer);
    if (blockHighlightClearTimer) clearTimeout(blockHighlightClearTimer);
    blockHighlightFadeTimer = setTimeout(() => {
      blockHighlights.forEach((el) => el && el.classList.add("squeebo-block-hl-fading"));
    }, 5000);
    blockHighlightClearTimer = setTimeout(() => {
      clearBlockHighlights();
    }, 6800);
    return chosen;
  }

  function clearBlockHighlights() {
    blockHighlights.forEach((el) => {
      if (el && el.classList) {
        el.classList.remove("squeebo-block-hl");
        el.classList.remove("squeebo-block-hl-fading");
      }
    });
    blockHighlights = [];
    if (blockHighlightFadeTimer) { clearTimeout(blockHighlightFadeTimer); blockHighlightFadeTimer = 0; }
    if (blockHighlightClearTimer) { clearTimeout(blockHighlightClearTimer); blockHighlightClearTimer = 0; }
  }

  function scrollBlockIntoCenter(block) {
    if (!block || !block.scrollIntoView) return;
    try { block.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" }); }
    catch (_) { block.scrollIntoView(); }
  }

  function clearHighlights() {
    lastHighlights.forEach((node) => {
      const parent = node.parentNode;
      if (!parent) return;
      parent.replaceChild(document.createTextNode(node.textContent), node);
      parent.normalize();
    });
    lastHighlights = [];
    clearBlockHighlights();
    updateHlClear();
  }
  function updateHlClear() {
    if (!ui) return;
    ui.hlClear.classList.toggle("show", lastHighlights.length > 0);
  }

  function applyQuoteVerifications(verifications) {
    if (!ui || !ui.modalBody || !verifications.length) return;
    const pills = ui.modalBody.querySelectorAll(".quote-jump");
    pills.forEach((pill, i) => {
      const v = verifications[i];
      if (!v) return;
      if (v.verified) {
        pill.classList.remove("unverified");
      } else {
        pill.classList.add("unverified");
        pill.title = "Source quote couldn't be verified on the page — Squeebo may have paraphrased.";
      }
    });
  }

  function detectSnippetShape(text) {
    const t = String(text || "").trim();
    if (!t) return "empty";
    const lines = t.split(/\n/).map((l) => l.trim()).filter(Boolean);
    const listMarkerLines = lines.filter((l) => /^([-*•·–—]|\d+[.)])\s+/.test(l));
    if (listMarkerLines.length >= 2) return "list";
    if (/\n\s*\n/.test(t)) {
      const paragraphs = t.split(/\n\s*\n/).filter((p) => p.trim().length >= 12);
      if (paragraphs.length >= 2) return "multi-paragraph";
    }
    const sentences = t.split(/(?<=[.!?])\s+/).filter((s) => s.trim().length >= 18);
    if (sentences.length >= 3) return "multi-sentence";
    return "single";
  }

  function splitSnippetIntoPhrases(text, shape) {
    const t = String(text || "").trim();
    if (!t) return [];
    if (shape === "list") {
      return t.split(/\n/)
        .map((l) => l.replace(/^\s*([-*•·–—]|\d+[.)])\s*/, "").trim())
        .filter((l) => l.length >= 8);
    }
    if (shape === "multi-paragraph") {
      return t.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim()).filter((p) => p.length >= 12);
    }
    if (shape === "multi-sentence") {
      return t.split(/(?<=[.!?])\s+/).map((s) => s.replace(/\s+/g, " ").trim()).filter((s) => s.length >= 12);
    }
    return [t];
  }

  const NOISE_AREA_SELECTOR =
    "nav, footer, aside, [role='navigation'], [role='banner'], [role='complementary'], " +
    "[aria-hidden='true'], " +
    "[class*='sidebar' i], [class*='related' i], [class*='breadcrumb' i], " +
    "[class*='advert' i], [class*='promo' i], [class*='newsletter' i], " +
    "[class*='comment' i], [class*='social' i], [class*='share' i], " +
    "[id*='sidebar' i], [id*='related' i], [id*='advert' i], [id*='comment' i]";
  function isInsideNoiseArea(node) {
    if (!node) return false;
    const el = node.nodeType === 3 ? node.parentElement : node;
    if (!el || !el.closest) return false;
    try { return !!el.closest(NOISE_AREA_SELECTOR); } catch (_) { return false; }
  }

  function pruneNoiseAreaHighlights() {
    if (!lastHighlights.length) return 0;
    let pruned = 0;
    const kept = [];
    for (const mark of lastHighlights) {
      if (isInsideNoiseArea(mark)) {
        const parent = mark.parentNode;
        if (parent) {
          parent.replaceChild(document.createTextNode(mark.textContent), mark);
          parent.normalize && parent.normalize();
        }
        pruned++;
      } else {
        kept.push(mark);
      }
    }
    lastHighlights = kept;
    return pruned;
  }

  function findAllPhrasesOnPage(snippet) {
    const shape = detectSnippetShape(snippet);
    const phrases = splitSnippetIntoPhrases(snippet, shape);
    dlog("jump: ─── matching snippet ─────────────");
    dlog("jump:   shape:", shape, "→", phrases.length, "phrase(s)");

    let totalHits = 0;
    for (const phrase of phrases) {
      if (phrase.length < 8) continue;
      const before = lastHighlights.length;
      findFullPhraseOnPage(phrase);
      const added = lastHighlights.length - before;
      dlog(`jump:   phrase: ${JSON.stringify(phrase.slice(0, 60))}${phrase.length > 60 ? "…" : ""} → ${added} match(es)`);
      totalHits += added;
    }
    if (totalHits === 0 && phrases.length > 1) {
      dlog("jump:   per-phrase split missed — trying full snippet");
      findFullPhraseOnPage(snippet);
      totalHits = lastHighlights.length;
      dlog(`jump:   full snippet: ${totalHits} match(es)`);
    }
    if (totalHits > 0) {
      const noisyMarks = lastHighlights.filter(isInsideNoiseArea);
      const cleanMarks = lastHighlights.filter((m) => !isInsideNoiseArea(m));
      if (cleanMarks.length > 0 && noisyMarks.length > 0) {
        const pruned = pruneNoiseAreaHighlights();
        dlog(`jump:   pruned ${pruned} match(es) inside nav/footer/sidebar/ads`);
      } else if (cleanMarks.length === 0 && noisyMarks.length > 0) {
        dwarn(`jump:   all ${noisyMarks.length} matches in noise areas — keeping anyway`);
      }
    }
    dlog("jump:   total inline matches:", lastHighlights.length);
    return lastHighlights.length;
  }

  function jumpToQuoteText(quoteText) {
    clearHighlights();
    let count = findAllPhrasesOnPage(quoteText);
    if (count === 0) {
      dlog("jump:   fallback → highlightTextOnPage");
      count = highlightTextOnPage([quoteText]);
      if (count > 0) {
        const noisy = lastHighlights.filter(isInsideNoiseArea);
        const clean = lastHighlights.filter((m) => !isInsideNoiseArea(m));
        if (clean.length > 0 && noisy.length > 0) pruneNoiseAreaHighlights();
      }
    }
    if (count > 0 && lastHighlights[0]) {
      const block = applyBlockHighlight(lastHighlights);
      const target = block || lastHighlights[0];
      dlog("jump:   chosen block:",
                  block ? `<${block.tagName.toLowerCase()}>` : "(none — scrolling to first mark)",
                  block ? `with ${(block.textContent || "").length} chars` : "");
      dlog("jump: ────────────────────────────────");
      setTimeout(() => {
        if (block) scrollBlockIntoCenter(block);
        else target.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 100);
    } else {
      dlog("jump:   no matches found");
      dlog("jump: ────────────────────────────────");
      flashSavedToast("Couldn't find that exact passage on the page");
    }
  }

  function splitQuoteForJump(text) {
    if (!text) return [];
    return text
      .split(/[,;\n]\s+/)
      .map((s) => s.replace(/^[-*\d.\s]+/, "").trim())
      .filter((s) => s.length >= 6);
  }

  function highlightOnPage(selectionText) {
    if (!lastAnswer) return;
    setState("mini");
    clearHighlights();
    if (selectionText && selectionText.length >= 3) {
      let count = findFullPhraseOnPage(selectionText);
      if (count === 0) count = highlightTextOnPage([selectionText]);
      if (count > 0 && lastHighlights[0]) {
        const block = applyBlockHighlight(lastHighlights);
        setTimeout(() => {
          if (block) scrollBlockIntoCenter(block);
          else lastHighlights[0].scrollIntoView({ behavior: "smooth", block: "center" });
        }, 100);
      }
      flash(ui.hl, count > 0
        ? `${count} match${count === 1 ? "" : "es"} for selection`
        : "selection not found on page");
      return;
    }
    const terms = pickHighlightTerms(lastAnswer);
    const longTerms  = terms.filter((t) => t.length >= 30);
    const shortTerms = terms.filter((t) => t.length < 30);
    longTerms.forEach((t) => findFullPhraseOnPage(t));
    if (shortTerms.length) highlightTextOnPage(shortTerms);
    const count = lastHighlights.length;
    if (count > 0 && lastHighlights[0]) {
      const block = applyBlockHighlight(lastHighlights);
      setTimeout(() => {
        if (block) scrollBlockIntoCenter(block);
        else lastHighlights[0].scrollIntoView({ behavior: "smooth", block: "center" });
      }, 100);
    }
    flash(ui.hl, count > 0 ? `${count} match${count === 1 ? "" : "es"}` : "no matches found");
  }

  function highlightTextOnPage(input) {
    const rawTerms = Array.isArray(input) ? input : [input];
    const terms = expandTerms(rawTerms);
    if (!terms.length) return 0;

    const acceptText = {
      acceptNode: (n) => {
        const p = n.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        if (p.closest && p.closest("#squeebo-host, #squeebo-scan")) return NodeFilter.FILTER_REJECT;
        if (["SCRIPT","STYLE","NOSCRIPT","TEXTAREA","INPUT"].includes(p.tagName)) return NodeFilter.FILTER_REJECT;
        if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    };
    let flat = "";
    const segments = [];
    for (const root of allTextWalkRoots()) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, acceptText);
      while (walker.nextNode()) {
        const n = walker.currentNode;
        const text = n.nodeValue;
        let normNode = "";
        const map = [];
        let lastWasSpace = false;
        for (let i = 0; i < text.length; i++) {
          const c = normChar(text[i]);
          if (c === "") continue;
          if (/\s/.test(c)) {
            if (!lastWasSpace && normNode.length > 0) {
              normNode += " "; map.push(i);
            }
            lastWasSpace = true;
          } else {
            for (let k = 0; k < c.length; k++) {
              normNode += c[k]; map.push(i);
            }
            lastWasSpace = false;
          }
        }
        if (normNode.endsWith(" ")) { normNode = normNode.slice(0, -1); map.pop(); }
        if (normNode.length === 0) continue;
        const flatStart = flat.length;
        flat += normNode + " ";
        segments.push({ node: n, flatStart, charMap: map, length: normNode.length });
      }
    }
    const lowerFlat = flat.toLowerCase();

    const matches = [];
    for (const rawTerm of terms) {
      const lowerTerm = normalizeSearch(rawTerm).toLowerCase();
      if (lowerTerm.length < 2) continue;
      let from = 0;
      while (true) {
        const idx = lowerFlat.indexOf(lowerTerm, from);
        if (idx < 0) break;
        if (lowerTerm.length < 8) {
          const before = lowerFlat[idx - 1] || "";
          const after = lowerFlat[idx + lowerTerm.length] || "";
          const isWordChar = (c) => /[a-z0-9_]/.test(c);
          if (isWordChar(before) || isWordChar(after)) {
            from = idx + 1;
            continue;
          }
        }
        matches.push({ start: idx, end: idx + lowerTerm.length });
        from = idx + lowerTerm.length;
      }
    }
    if (!matches.length) { updateHlClear(); return 0; }

    matches.sort((a, b) => a.start - b.start || a.end - b.end);
    const merged = [];
    for (const m of matches) {
      if (merged.length && m.start <= merged[merged.length - 1].end) {
        merged[merged.length - 1].end = Math.max(merged[merged.length - 1].end, m.end);
      } else {
        merged.push({ start: m.start, end: m.end });
      }
    }

    const perNode = new Map(); 
    for (const seg of segments) {
      const segEnd = seg.flatStart + seg.length;
      const ranges = [];
      for (const m of merged) {
        if (m.end <= seg.flatStart) continue;
        if (m.start >= segEnd) break;
        const localStart = Math.max(0, m.start - seg.flatStart);
        const localEnd = Math.min(seg.length, m.end - seg.flatStart);
        if (localEnd <= localStart) continue;
        const origStart = seg.charMap[localStart];
        const origEnd = localEnd < seg.charMap.length
          ? seg.charMap[localEnd]
          : (seg.node.nodeValue ? seg.node.nodeValue.length : 0);
        if (origStart < origEnd) ranges.push([origStart, origEnd]);
      }
      if (ranges.length) perNode.set(seg.node, ranges);
    }

    for (const [node, ranges] of perNode) {
      if (!node.parentNode) continue;
      const text = node.nodeValue;
      const frag = document.createDocumentFragment();
      let last = 0;
      for (const [s, e] of ranges) {
        if (s > last) frag.appendChild(document.createTextNode(text.slice(last, s)));
        const mark = document.createElement("mark");
        mark.style.cssText = HL_STYLE;
        mark.textContent = text.slice(s, e);
        frag.appendChild(mark);
        lastHighlights.push(mark);
        last = e;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(frag, node);
    }
    updateHlClear();
    return lastHighlights.length;
  }
  function expandTerms(rawTerms) {
    const seen = new Set();
    const out = [];
    const push = (t) => {
      if (!t) return;
      const trimmed = t.trim();
      if (trimmed.length < 4) return;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key); out.push(trimmed);
    };
    rawTerms.forEach((raw) => {
      if (!raw) return;
      const t = String(raw).trim();
      push(t);
      if (t.length > 50) {
        t.split(/[,;:.—–]\s+/g).forEach((p) => {
          if (p.length >= 18 && p.length <= 200) push(p);
        });
        const words = t.split(/\s+/);
        const lim = Math.min(words.length - 4, 6);
        for (let i = 0; i < lim; i++) {
          const slice = words.slice(i, i + 5).join(" ");
          if (slice.length >= 16) push(slice);
        }
      }
    });
    return out.slice(0, 30);
  }
  function pickHighlightTerms(text) {
    const out = [];
    const seen = new Set();
    const add = (s) => {
      if (!s) return;
      const k = s.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k); out.push(s);
    };
    (text.match(/^>\s+(.+)$/gm) || [])
      .map((l) => l.replace(/^>\s+/, "").trim())
      .map((l) => l.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/[*_`]/g, ""))
      .filter((q) => q.length >= 10 && q.length <= 280)
      .forEach(add);
    const stripped = text.replace(/[*_`#>]/g, " ");
    (stripped.match(/\b\d+(?:[.,]\d+)?\s?(?:°[CF]|degrees?|min(?:utes?)?|hrs?|hours?|seconds?|cups?|tbsp|tsp|grams?|g|kg|ml|l|oz|lb|lbs?)\b/gi) || [])
      .forEach((t) => add(t.trim()));
    (stripped.match(/"([^"]{3,40})"/g) || [])
      .forEach((q) => add(q.replace(/"/g, "").trim()));
    (stripped.match(/\b([A-Z][a-z]+(?:\s[A-Z][a-z]+){0,2})\b/g) || [])
      .slice(0, 8).forEach(add);
    return out.slice(0, 16);
  }

  function* allTextWalkRoots() {
    yield document.body;
    if (!document.body) return;
    const all = document.body.querySelectorAll("*");
    for (const el of all) {
      if (el.id === "squeebo-host") continue;
      if (el.shadowRoot && el.shadowRoot.mode === "open") yield el.shadowRoot;
    }
  }

  function normChar(c) {
    if (c === "​" || c === "‌" || c === "‍" ||
        c === "‎" || c === "‏" || c === "⁠" ||
        c === "﻿" || c === "­" || c === "͏") return "";
    if (c === " " || c === " " || c === " ") return " ";
    if (c === " ") return " ";
    if (c === "‘" || c === "’" || c === "ʼ" || c === "‚") return "'";
    if (c === "“" || c === "”" || c === "„") return '"';
    if (c === "–" || c === "—" || c === "−") return "-";
    if (c === "…") return "...";
    if (c === "ﬀ") return "ff";
    if (c === "ﬁ") return "fi";
    if (c === "ﬂ") return "fl";
    if (c === "ﬃ") return "ffi";
    if (c === "ﬄ") return "ffl";
    if (c === "ﬅ") return "ft";
    if (c === "ﬆ") return "st";
    if (c === "æ") return "ae";
    if (c === "Æ") return "AE";
    if (c === "œ") return "oe";
    if (c === "Œ") return "OE";
    if (c === "ß") return "ss";
    return c;
  }
  function normalizeSearch(s) {
    if (!s) return "";
    let out = "";
    let lastSpace = false;
    for (let i = 0; i < s.length; i++) {
      const n = normChar(s[i]);
      if (n === "") continue; 
      if (/\s/.test(n)) {
        if (!lastSpace && out.length > 0) out += " ";
        lastSpace = true;
      } else {
        out += n;
        lastSpace = false;
      }
    }
    return out.trim();
  }

  function findFullPhraseOnPage(searchText) {
    const fullNorm = normalizeSearch(searchText);
    if (fullNorm.length < 8) return 0;

    const acceptText = {
      acceptNode: (n) => {
        const p = n.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        if (p.closest && p.closest("#squeebo-host, #squeebo-scan")) return NodeFilter.FILTER_REJECT;
        if (["SCRIPT","STYLE","NOSCRIPT","TEXTAREA","INPUT"].includes(p.tagName)) return NodeFilter.FILTER_REJECT;
        if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    };

    let flat = "";
    const segments = [];
    for (const root of allTextWalkRoots()) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, acceptText);
      while (walker.nextNode()) {
        processWalkerNode(walker.currentNode);
      }
    }
    function processWalkerNode(n) {
      const text = n.nodeValue;
      let normNode = "";
      const map = [];
      let lastWasSpace = false;
      for (let i = 0; i < text.length; i++) {
        const c = normChar(text[i]);
        if (c === "") continue; 
        if (/\s/.test(c)) {
          if (!lastWasSpace && normNode.length > 0) {
            normNode += " "; map.push(i);
          }
          lastWasSpace = true;
        } else {
          for (let k = 0; k < c.length; k++) {
            normNode += c[k]; map.push(i);
          }
          lastWasSpace = false;
        }
      }
      if (normNode.endsWith(" ")) { normNode = normNode.slice(0, -1); map.pop(); }
      if (normNode.length === 0) return;
      const flatStart = flat.length;
      flat += normNode + " ";
      segments.push({ node: n, flatStart, charMap: map, length: normNode.length });
    }

    const lowerFlat = flat.toLowerCase();
    const tryMatch = (phrase) => {
      const lowerSearch = phrase.toLowerCase();
      const idx = lowerFlat.indexOf(lowerSearch);
      if (idx < 0) return false;
      const matchStart = idx;
      const matchEnd = idx + lowerSearch.length;
      for (const seg of segments) {
        const segEnd = seg.flatStart + seg.length;
        if (segEnd <= matchStart) continue;
        if (seg.flatStart >= matchEnd) break;
        const localStart = Math.max(0, matchStart - seg.flatStart);
        const localEnd = Math.min(seg.length, matchEnd - seg.flatStart);
        if (localEnd <= localStart) continue;
        const origStart = seg.charMap[localStart];
        const origEnd = localEnd < seg.charMap.length
          ? seg.charMap[localEnd]
          : seg.node.nodeValue.length;
        splitAndMark(seg.node, origStart, origEnd);
      }
      return true;
    };

    if (tryMatch(fullNorm)) { updateHlClear(); return lastHighlights.length; }

    const words = fullNorm.split(" ");
    if (words.length >= 5) {
      const maxTrim = Math.min(Math.floor(words.length / 2), 8);
      for (let trim = 1; trim <= maxTrim; trim++) {
        const fromStart = words.slice(trim).join(" ");
        if (fromStart.length >= 12 && tryMatch(fromStart)) { updateHlClear(); return lastHighlights.length; }
        const fromEnd = words.slice(0, words.length - trim).join(" ");
        if (fromEnd.length >= 12 && tryMatch(fromEnd)) { updateHlClear(); return lastHighlights.length; }
        if (trim * 2 < words.length) {
          const both = words.slice(trim, words.length - trim).join(" ");
          if (both.length >= 12 && tryMatch(both)) { updateHlClear(); return lastHighlights.length; }
        }
      }
    }

    if (tryWordSkipMatch(fullNorm, lowerFlat, segments)) {
      updateHlClear(); return lastHighlights.length;
    }

    updateHlClear();
    return 0;
  }

  function splitAndMark(node, start, end) {
    if (start >= end) return;
    const text = node.nodeValue;
    const before = text.slice(0, start);
    const middle = text.slice(start, end);
    const after  = text.slice(end);
    if (!middle) return;
    const frag = document.createDocumentFragment();
    if (before) frag.appendChild(document.createTextNode(before));
    const mark = document.createElement("mark");
    mark.style.cssText = HL_STYLE;
    mark.textContent = middle;
    frag.appendChild(mark);
    lastHighlights.push(mark);
    if (after) frag.appendChild(document.createTextNode(after));
    node.parentNode.replaceChild(frag, node);
  }

  const STOPWORDS = new Set([
    "the","a","an","and","or","but","is","are","was","were","be","been","being",
    "has","have","had","do","does","did","will","would","could","should","can",
    "may","must","to","of","in","on","at","by","for","with","about","as","it",
    "its","this","that","these","those","i","you","he","she","we","they","them",
    "his","her","their","our","my","your","not","no","so","if","than","then"
  ]);
  function tryWordSkipMatch(searchText, lowerFlat, segments) {
    const tokens = searchText.toLowerCase()
      .replace(/[^\w\s'-]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
    if (tokens.length < 3) return false;
    const sig = tokens.slice(0, 12);
    const escaped = sig.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const gap = "(?:\\W+\\w{1,20}){0,3}\\W+";
    const pattern = "\\b" + escaped.join(gap) + "\\b";
    let re;
    try { re = new RegExp(pattern, "i"); } catch (_) { return false; }
    const m = lowerFlat.match(re);
    if (!m) return false;
    const matchStart = m.index;
    const matchEnd = matchStart + m[0].length;
    if (m[0].length > searchText.length * 3.5) return false;
    for (const seg of segments) {
      const segEnd = seg.flatStart + seg.length;
      if (segEnd <= matchStart) continue;
      if (seg.flatStart >= matchEnd) break;
      const localStart = Math.max(0, matchStart - seg.flatStart);
      const localEnd = Math.min(seg.length, matchEnd - seg.flatStart);
      if (localEnd <= localStart) continue;
      const origStart = seg.charMap[localStart];
      const origEnd = localEnd < seg.charMap.length
        ? seg.charMap[localEnd]
        : seg.node.nodeValue.length;
      splitAndMark(seg.node, origStart, origEnd);
    }
    return true;
  }

  function savePos() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        right: parseFloat(host.style.right) || 24,
        bottom: parseFloat(host.style.bottom) || 24
      }));
    } catch (_) {}
  }
  function restorePos() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const p = JSON.parse(raw);
      if (p && typeof p.right === "number") host.style.right = p.right + "px";
      if (p && typeof p.bottom === "number") host.style.bottom = p.bottom + "px";
    } catch (_) {}
  }

  function makeDraggable(opts) {
    const { target, handle, storageKey, isInteractive } = opts;
    let drag = null;
    let lastWasDrag = false;
    function applyPosition(left, top) {
      target.style.left = left + "px";
      target.style.top = top + "px";
      target.style.right = "auto";
      target.style.bottom = "auto";
      target.style.transform = "none";
    }
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) {
        const p = JSON.parse(raw);
        if (p && Number.isFinite(p.left) && Number.isFinite(p.top)) {
          applyPosition(p.left, p.top);
        }
      }
    } catch (_) {}
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (isInteractive && isInteractive(e.target)) return;
      const rect = target.getBoundingClientRect();
      drag = {
        offsetX: e.clientX - rect.left,
        offsetY: e.clientY - rect.top,
        startX: e.clientX, startY: e.clientY,
        moved: false
      };
      handle.classList.add("dragging");
      try { handle.setPointerCapture(e.pointerId); } catch (_) {}
    });
    handle.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
      if (!drag.moved) return;
      const rect = target.getBoundingClientRect();
      let left = e.clientX - drag.offsetX;
      let top  = e.clientY - drag.offsetY;
      left = Math.max(-(rect.width - 60), Math.min(window.innerWidth - 60, left));
      top  = Math.max(0, Math.min(window.innerHeight - 40, top));
      applyPosition(left, top);
    });
    handle.addEventListener("pointerup", (e) => {
      if (!drag) return;
      handle.classList.remove("dragging");
      try { handle.releasePointerCapture(e.pointerId); } catch (_) {}
      lastWasDrag = drag.moved;
      if (drag.moved) {
        try {
          const rect = target.getBoundingClientRect();
          localStorage.setItem(storageKey, JSON.stringify({ left: rect.left, top: rect.top }));
        } catch (_) {}
      }
      drag = null;
    });
    return {
      wasDragged() {
        const r = lastWasDrag;
        lastWasDrag = false;
        return r;
      }
    };
  }
  let miniHandleDragController = null;
})();
