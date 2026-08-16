import { getSettings, getProfile, setProfile } from "../lib/storage.js";
import { createEmptyProfile, mergeProfile, DOCUMENT_TYPES } from "../lib/schema.js";
import { matchSection } from "../lib/sections.js";
import { extractDocumentFields, suggestFieldValues, getProviderMeta, MissingApiKeyError, MissingConfigError } from "../lib/providers/index.js";
import { extractionPromptFor } from "../lib/prompts.js";
import { parseIbkrCsv } from "../lib/csv/parseIbkr.js";

// -- message protocol shared (by convention, not import) with content/content-script.js --
const MSG = {
  PING: "ZHTA_PING",
  SCAN_FIELDS: "ZHTA_SCAN_FIELDS",
  FILL_FIELD: "ZHTA_FILL_FIELD",
  SECTION_CHANGED: "ZHTA_SECTION_CHANGED",
  SECURITY_DETAIL_STATE: "ZHTA_SECURITY_DETAIL_STATE",
  ENABLE_ADDITIONS_TOGGLE: "ZHTA_ENABLE_ADDITIONS_TOGGLE",
  IMPORT_TRANSACTIONS: "ZHTA_IMPORT_TRANSACTIONS",
  IMPORT_PROGRESS: "ZHTA_IMPORT_PROGRESS",
};

let profile = null;
let currentStep = "upload";
let currentSectionMeta = null;
const knowledgeCache = {};
let chatDocIndex = 0;
let securitiesChatIndex = 0;
let securitiesChatStarted = false;
const activeBulkImportBubbles = new Set(); // bubbles still waiting on the user to open a security's detail page

// The Documents tab chat only handles doc types outside the securities
// section - those are handled by the Fill In tab's securities chat instead
// (see startSecuritiesChat), scoped to the section the user is actually on.
const CHAT_DOCUMENT_TYPES = DOCUMENT_TYPES.filter((dt) => dt.section !== "securities");
const SECURITIES_DOC_TYPES = DOCUMENT_TYPES.filter((dt) => dt.section === "securities");

const el = (id) => document.getElementById(id);

async function init() {
  profile = (await getProfile()) || createEmptyProfile();
  await refreshNoKeyBanner();
  el("openOptions").addEventListener("click", () => chrome.runtime.openOptionsPage());

  startDocumentChat();
  renderProfileSummary();

  document.querySelectorAll(".step").forEach((btn) =>
    btn.addEventListener("click", () => goToStep(btn.dataset.step))
  );
  el("toReview").addEventListener("click", () => goToStep("review"));
  el("toFill").addEventListener("click", () => goToStep("fill"));
  el("scanPage").addEventListener("click", scanActiveTab);

  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (msg?.type === MSG.SECTION_CHANGED) {
      updateSectionHeader(msg.hash, sender?.tab?.id);
    }
  });

  // Settings are edited on a separate options page/tab - pick up changes live.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.zhta_ai_settings) refreshNoKeyBanner();
  });

  goToStep("upload");
}

/** True once the current provider has everything it needs to be called. */
function settingsAreReady(settings) {
  const meta = getProviderMeta(settings.providerId);
  if (!meta) return false;
  if (meta.requiresApiKey && !settings.apiKey) return false;
  if (meta.needsBaseUrl && !settings.baseUrl) return false;
  if (meta.needsModel && !settings.model) return false;
  return true;
}

async function refreshNoKeyBanner() {
  const settings = await getSettings();
  const meta = getProviderMeta(settings.providerId);
  const ready = settingsAreReady(settings);
  el("noKeyBanner").classList.toggle("hidden", ready);
  if (!ready) {
    el("noKeyBanner").querySelector("p").textContent = meta
      ? `${meta.label} isn't fully configured yet.`
      : "No AI provider configured yet.";
  }
}

function goToStep(step) {
  currentStep = step;
  document.querySelectorAll(".step").forEach((b) => b.classList.toggle("active", b.dataset.step === step));
  document.querySelectorAll(".step-panel").forEach((p) => p.classList.add("hidden"));
  el(`step${capitalize(step)}`).classList.remove("hidden");
  if (step === "review") renderProfileSummary();
  if (step === "fill") pingActiveTab();
}

function capitalize(s) {
  return s[0].toUpperCase() + s.slice(1);
}

// ---------- Step 1: documents (chat-like, one document type at a time) ----------

async function extractDocument(docType, file) {
  const settings = await getSettings();
  const { base64, mediaType } = await readFileAsBase64(file);
  const docId = crypto.randomUUID();
  console.log(`[ZH Tax Assistant] extracting "${file.name}" as ${docType.id} via ${settings.providerId}, mediaType=${mediaType}, size=${file.size}B`);
  const extracted = await extractDocumentFields(settings, { base64, mediaType }, docType.id, extractionPromptFor(docType.id));
  applyExtractionToProfile(docType.id, docId, extracted);
  await setProfile(profile);
  return extracted;
}

function chatLog() {
  return el("chatLog");
}

function securitiesChatLog() {
  return el("securitiesChatLog");
}

function appendBubble(container, role, html) {
  const div = document.createElement("div");
  div.className = `chat-msg ${role}`;
  div.innerHTML = html;
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
  return div;
}

function uploadControlHtml(label) {
  return `
    <label class="upload-btn">${label}
      <input type="file" accept="image/*,application/pdf" style="display:none" />
    </label>
  `;
}

function startDocumentChat() {
  chatLog().innerHTML = "";
  chatDocIndex = 0;
  appendBubble(
    chatLog(),
    "assistant",
    `<div class="bubble">Let's get your documents in one at a time — I'll pull out the numbers as we go and tell you
      what I found before moving on. You can always switch tabs above if you'd rather do this a different way.</div>`
  );
  askForDocType();
}

/**
 * Builds the "ask for doc type -> upload -> extract -> ask for another" loop
 * shared by the Documents tab chat and the Fill In tab's securities chat -
 * they differ only in which chat log/doc-type list/index they use, and what
 * (if anything) happens right after a successful extraction.
 */
function createDocChat({ log, docTypes, getIndex, incIndex, doneHtml, afterExtract }) {
  function askForType() {
    if (getIndex() >= docTypes.length) {
      appendBubble(log(), "assistant", doneHtml);
      return;
    }
    const dt = docTypes[getIndex()];
    const bubble = appendBubble(
      log(),
      "assistant",
      `<div class="bubble">Do you have a <strong>${escapeHtml(dt.label)}</strong> to upload?</div>
       <div class="msg-actions">
         ${uploadControlHtml("Upload")}
         <button type="button" class="small secondary skip-btn">I don't have this</button>
       </div>`
    );
    const lock = () => bubble.querySelector(".msg-actions")?.remove();

    bubble.querySelector("input[type=file]").addEventListener("change", (e) => {
      const file = e.target.files[0];
      e.target.value = "";
      if (!file) return;
      lock();
      appendBubble(log(), "user", `<div class="bubble"><span class="file-tag">FILE</span>${escapeHtml(file.name)}</div>`);
      handleUpload(dt, file);
    });
    bubble.querySelector(".skip-btn").addEventListener("click", () => {
      lock();
      appendBubble(log(), "user", `<div class="bubble">I don't have this document.</div>`);
      incIndex();
      askForType();
    });
  }

  async function handleUpload(dt, file) {
    const thinking = appendBubble(log(), "assistant", `<div class="bubble">Reading the document…</div>`);
    try {
      const extracted = await extractDocument(dt, file);
      thinking.remove();
      appendBubble(
        log(),
        "assistant",
        `<div class="bubble">I managed to extract the following from your ${escapeHtml(dt.label.toLowerCase())}:</div>
         <div class="bubble extract-summary">${formatExtractedSummary(extracted)}</div>`
      );
      renderProfileSummary();
      afterExtract?.(dt, extracted);
      promptNext(dt);
    } catch (err) {
      thinking.remove();
      console.error(`[ZH Tax Assistant] extraction failed for "${file.name}":`, err);
      const bubble = appendBubble(
        log(),
        "assistant",
        `<div class="bubble error">Sorry, I couldn't read that: ${escapeHtml(err?.message || String(err))}</div>
         <div class="msg-actions">${uploadControlHtml("Try again")}</div>`
      );
      bubble.querySelector("input[type=file]").addEventListener("change", (e) => {
        const f = e.target.files[0];
        e.target.value = "";
        if (!f) return;
        bubble.querySelector(".msg-actions")?.remove();
        appendBubble(log(), "user", `<div class="bubble"><span class="file-tag">FILE</span>${escapeHtml(f.name)}</div>`);
        handleUpload(dt, f);
      });
      if (err instanceof MissingApiKeyError || err instanceof MissingConfigError) {
        await refreshNoKeyBanner();
      }
    }
  }

  function promptNext(dt) {
    const bubble = appendBubble(
      log(),
      "assistant",
      `<div class="bubble">Got it. Do you have another ${escapeHtml(dt.label.toLowerCase())} to add, or should we move on?</div>
       <div class="msg-actions">
         ${uploadControlHtml("Add another")}
         <button type="button" class="small secondary next-btn">Next</button>
       </div>`
    );
    const lock = () => bubble.querySelector(".msg-actions")?.remove();

    bubble.querySelector("input[type=file]").addEventListener("change", (e) => {
      const file = e.target.files[0];
      e.target.value = "";
      if (!file) return;
      lock();
      appendBubble(log(), "user", `<div class="bubble"><span class="file-tag">FILE</span>${escapeHtml(file.name)}</div>`);
      handleUpload(dt, file);
    });
    bubble.querySelector(".next-btn").addEventListener("click", () => {
      lock();
      incIndex();
      askForType();
    });
  }

  return askForType;
}

const askForDocType = createDocChat({
  log: chatLog,
  docTypes: CHAT_DOCUMENT_TYPES,
  getIndex: () => chatDocIndex,
  incIndex: () => chatDocIndex++,
  doneHtml: `<div class="bubble">That's every document type I know how to read here. Head to Review when you're ready,
    or come back here any time to add more. Bank/broker/e-tax statements for Wertschriften are handled in the
    Fill In tab instead, once you're on that section.</div>`,
});

// ---------- Fill In: securities document chat (Wertschriften) ----------
//
// Scoped to the Fill In tab when the user is on the securities section (see
// updateSectionHeader below). Asks for the same two securities doc types the
// Documents chat used to handle up front, but now paired with live guidance
// on where to enter each one, plus a "Fill it for me" bulk-import shortcut
// for IBKR statements (see renderBulkImportUI/runBulkImport further down).

function startSecuritiesChat() {
  securitiesChatLog().innerHTML = "";
  securitiesChatIndex = 0;
  activeBulkImportBubbles.clear();
  appendBubble(
    securitiesChatLog(),
    "assistant",
    `<div class="bubble">Let's get your Wertschriften documents in one at a time — upload each one and I'll tell you
      exactly where it goes on this page.</div>`
  );
  // Carries the "Fill it for me" offer across a sidepanel reload - the chat
  // itself doesn't persist, but profile.securities.bulkImportBrokers does.
  if (profile.securities.bulkImportBrokers.some((b) => b.brokerId === "ibkr")) {
    const reminder = appendBubble(
      securitiesChatLog(),
      "assistant",
      `<div class="bubble">I still have an Interactive Brokers statement on file from earlier — once its security
        is added and open, I can bulk-import the transactions.</div>
       <div class="msg-actions"><button type="button" class="small fill-for-me-btn">Fill it for me</button></div>`
    );
    reminder.querySelector(".fill-for-me-btn")?.addEventListener("click", () => startFillItForMe(reminder));
  }
  askForSecuritiesDocType();
}

const askForSecuritiesDocType = createDocChat({
  log: securitiesChatLog,
  docTypes: SECURITIES_DOC_TYPES,
  getIndex: () => securitiesChatIndex,
  incIndex: () => securitiesChatIndex++,
  doneHtml: `<div class="bubble">That's every securities document type I know how to read. Come back here any time to add more.</div>`,
  afterExtract: (dt, extracted) => {
    const guidance = appendBubble(securitiesChatLog(), "assistant", securitiesGuidanceHtml(dt, extracted));
    guidance.querySelector(".fill-for-me-btn")?.addEventListener("click", () => startFillItForMe(guidance));
  },
});

/** Where/how to enter an extracted securities document on the live ZHprivateTax page. */
function securitiesGuidanceHtml(dt, extracted) {
  if (dt.id === "etax-statement") {
    return `<div class="bubble">This is a native e-Tax statement — the fastest way in is to open
      <strong>Wertschriftenverzeichnis</strong> and use <strong>"eSteuerauszug importieren"</strong> to upload this
      same file directly; the app reads it and adds every position for you.</div>`;
  }
  if (extracted?.brokerId === "ibkr") {
    return `<div class="bubble">This looks like an Interactive Brokers statement. IBKR doesn't export a Swiss
      e-tax statement, so you'd normally have to add the security via <strong>"Wertschrift suchen"</strong> and
      type every buy/sell by hand — instead, I can bulk-import the transactions for you once the security is
      added and its detail page is open.</div>
      <div class="msg-actions"><button type="button" class="small fill-for-me-btn">Fill it for me</button></div>`;
  }
  return `<div class="bubble">This isn't a native Swiss e-tax statement, so add these positions by hand on
    <strong>Wertschriftenverzeichnis</strong>: use <strong>"Wertschrift suchen"</strong> to look each one up by
    ISIN, or the manual entry forms ("Bankkonto" / "Wertschrift und Guthaben" / "Wertschrift mit ausl. QS") for
    anything not found there — use the values above.</div>`;
}

function formatExtractedSummary(extracted) {
  const rows = Object.entries(extracted)
    .filter(([k, v]) => k !== "sourceDocumentId" && v !== null && v !== undefined && v !== "")
    .map(([k, v]) => {
      let display;
      if (Array.isArray(v)) display = `${v.length} item${v.length === 1 ? "" : "s"}`;
      else if (typeof v === "boolean") display = v ? "Yes" : "No";
      else display = escapeHtml(String(v));
      return `<div class="kv"><span class="k">${escapeHtml(humanizeKey(k))}</span><span class="v">${display}</span></div>`;
    });
  return rows.join("") || `<div class="kv"><span class="k">—</span><span class="v">Nothing extracted</span></div>`;
}

function humanizeKey(key) {
  const spaced = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const [, base64] = reader.result.split(",");
      // Some OSes/browsers hand back an empty file.type for PDFs picked from
      // certain file dialogs - fall back to the extension so we don't
      // accidentally send a PDF tagged as a generic binary/image.
      let mediaType = file.type;
      if (!mediaType && /\.pdf$/i.test(file.name)) mediaType = "application/pdf";
      resolve({ base64, mediaType: mediaType || "application/octet-stream" });
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function applyExtractionToProfile(docTypeId, docId, extracted) {
  const record = { ...extracted, sourceDocumentId: docId };
  const patch = {};

  switch (docTypeId) {
    case "lohnausweis":
      patch.income = { employment: [...profile.income.employment, record] };
      break;
    case "pillar3a":
      patch.deductions = { pillar3a: [...profile.deductions.pillar3a, record] };
      break;
    case "insurance-premium":
      patch.deductions = { insurancePremiums: [...profile.deductions.insurancePremiums, record] };
      break;
    case "donation-receipt":
      patch.deductions = { charitableDonations: [...profile.deductions.charitableDonations, record] };
      break;
    case "etax-statement":
      patch.securities = { eTaxStatements: [...profile.securities.eTaxStatements, record] };
      break;
    case "broker-statement":
      // Only IBKR gets the bulk-import treatment (see securitiesGuidanceHtml)
      // - flagging other brokers here would advertise a "Fill it for me"
      // capability the securities chat never actually offers them.
      if (extracted.brokerId === "ibkr") {
        patch.securities = {
          bulkImportBrokers: [
            ...profile.securities.bulkImportBrokers,
            {
              brokerId: extracted.brokerId,
              label: extracted.brokerName || extracted.brokerId,
              accountId: extracted.accountId || null,
              sourceDocumentId: docId,
            },
          ],
        };
      } else if (Array.isArray(extracted.positions)) {
        patch.securities = { securitiesList: [...profile.securities.securitiesList, ...extracted.positions] };
      }
      break;
    default:
      break; // prior-year-return / other: kept only in profile.documents below
  }

  patch.documents = [
    ...profile.documents,
    { id: docId, docType: docTypeId, extractedAt: new Date().toISOString(), extractedFields: extracted },
  ];

  profile = mergeProfile(profile, patch);
}

// ---------- Step 2: review ----------

function renderProfileSummary() {
  const container = el("profileSummary");
  container.innerHTML = "";
  const sections = [
    {
      title: "Persönliches",
      rows: [
        ["Refund IBAN", profile.personal.refundAccount.iban || "—"],
        ["Refund account holder", profile.personal.refundAccount.accountHolder || "—"],
      ],
    },
    {
      title: "Einkünfte",
      rows: [
        ["Employment documents", String(profile.income.employment.length)],
        [
          "Total Nettolohn",
          formatChf(profile.income.employment.reduce((sum, e) => sum + (Number(e.nettolohn) || 0), 0)),
        ],
      ],
    },
    {
      title: "Abzüge",
      rows: [
        ["3a certificates", String(profile.deductions.pillar3a.length)],
        [
          "3a total",
          formatChf(profile.deductions.pillar3a.reduce((sum, e) => sum + (Number(e.amount) || 0), 0)),
        ],
        ["Donation receipts", String(profile.deductions.charitableDonations.length)],
      ],
    },
    {
      title: "Wertschriften",
      rows: [
        ["Native e-tax statements", String(profile.securities.eTaxStatements.length)],
        [
          "Bulk-import brokers detected",
          profile.securities.bulkImportBrokers.length
            ? profile.securities.bulkImportBrokers.map((b) => b.label).join(", ")
            : "None",
        ],
      ],
    },
  ];

  for (const s of sections) {
    const div = document.createElement("div");
    div.className = "profile-section";
    div.innerHTML =
      `<h4>${s.title}</h4>` +
      s.rows.map(([k, v]) => `<div class="kv"><span class="k">${k}</span><span class="v">${v}</span></div>`).join("");
    container.appendChild(div);
  }
}

function formatChf(n) {
  if (!n) return "CHF 0";
  return "CHF " + n.toLocaleString("de-CH");
}

// ---------- Step 3: guided fill ----------

async function getActiveZhTaxTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url || !tab.url.includes("zhp.services.zh.ch")) return null;
  return tab;
}

async function pingActiveTab() {
  const tab = await getActiveZhTaxTab();
  if (!tab) {
    el("notOnSiteBanner").classList.remove("hidden");
    el("sectionHeader").classList.add("hidden");
    el("securitiesChatLog").classList.add("hidden");
    return;
  }
  el("notOnSiteBanner").classList.add("hidden");
  try {
    const res = await chrome.tabs.sendMessage(tab.id, { type: MSG.PING });
    await updateSectionHeader(res.hash, tab.id);
  } catch {
    el("notOnSiteBanner").classList.remove("hidden");
  }
}

async function updateSectionHeader(hash, tabId) {
  currentSectionMeta = matchSection(hash || "");
  const isSecurities = currentSectionMeta?.id === "securities";

  el("sectionHeader").classList.remove("hidden");
  el("sectionName").textContent = currentSectionMeta ? currentSectionMeta.label : "Overview";
  el("scanPage").classList.toggle("hidden", isSecurities);
  el("suggestions").classList.toggle("hidden", isSecurities);
  el("suggestions").innerHTML = "";
  el("scanEmpty").classList.add("hidden");
  el("securitiesChatLog").classList.toggle("hidden", !isSecurities);

  if (isSecurities) {
    if (!securitiesChatStarted) {
      securitiesChatStarted = true;
      startSecuritiesChat();
    }
    // Any "Fill it for me" bubble still waiting on the user to open a
    // security's detail page re-checks itself on navigation, same as the
    // old always-visible bulk-import card did - see renderBulkImportUI.
    if (tabId) {
      for (const bubble of [...activeBulkImportBubbles]) await renderBulkImportUI(bubble, tabId);
    }
  }
}

// ---------- Wertschriften bulk transaction import (IBKR) ----------
//
// Instead of asking the user to install a second Chrome extension, this
// replicates the same technique natively: once a security is added and its
// detail page is open with "Zu- oder Abgänge erfassen" enabled, we can parse
// an IBKR Flex Query export ourselves and drive the app's own add-row/set-
// field API directly (see content/content-script.js) - no manual per-row
// typing. Triggered from the securities chat's "Fill it for me" button
// (see securitiesGuidanceHtml above) rather than a standalone always-visible
// card, so it renders into the chat bubble that was clicked.

async function startFillItForMe(anchorBubble) {
  anchorBubble.querySelector(".msg-actions")?.remove();
  const bubble = appendBubble(securitiesChatLog(), "assistant", `<div class="bubble">Checking the page…</div>`);
  activeBulkImportBubbles.add(bubble);
  const tab = await getActiveZhTaxTab();
  if (!tab) {
    bubble.innerHTML = `<div class="bubble">Open your ZHprivateTax tab first, then click "Fill it for me" again.</div>`;
    activeBulkImportBubbles.delete(bubble);
    return;
  }
  await renderBulkImportUI(bubble, tab.id);
}

async function renderBulkImportUI(bubble, tabId) {
  let state;
  try {
    state = await chrome.tabs.sendMessage(tabId, { type: MSG.SECURITY_DETAIL_STATE });
  } catch {
    bubble.innerHTML = `<div class="bubble">Lost the connection to the ZHprivateTax tab. Navigate back there and
      click "Fill it for me" again.</div>`;
    activeBulkImportBubbles.delete(bubble);
    return;
  }

  if (!state.onDetailPage) {
    bubble.innerHTML = `
      <div class="bubble bulk-import-card">
        <strong>Bulk import ready</strong>
        <p>Add the security first via <strong>"Wertschrift suchen"</strong> (search by ISIN), then open it.
        Once you're on its detail page with the additions/disposals table, come back here to bulk-import every
        buy/sell from your IBKR export instead of typing each row by hand.</p>
        <div class="msg-actions"><button type="button" class="small secondary recheck-btn">I've opened it — check again</button></div>
      </div>`;
    bubble.querySelector(".recheck-btn")?.addEventListener("click", () => renderBulkImportUI(bubble, tabId));
    return;
  }

  // The security's detail page is open, so the enable/upload controls below
  // are now the actionable next step - stop the passive re-check-on-navigate
  // behavior above, it's only meant to carry the user to this point.
  activeBulkImportBubbles.delete(bubble);

  bubble.innerHTML = `
    <div class="bubble bulk-import-card">
      <strong>Bulk import transactions${state.isin ? ` — ${escapeHtml(state.isin)}` : ""}</strong>
      ${
        !state.additionsEnabled
          ? `<p><button type="button" id="enableAdditions" class="small">Enable "Zu- oder Abgänge erfassen"</button></p>`
          : `<div class="bulk-import-row">
              <label class="file-label">IBKR Flex Query CSV
                <input type="file" id="ibkrFile" accept=".csv" style="display:none" />
              </label>
            </div>
            <div id="importStatus" class="hint"></div>`
      }
    </div>
  `;

  bubble.querySelector("#enableAdditions")?.addEventListener("click", async () => {
    await chrome.tabs.sendMessage(tabId, { type: MSG.ENABLE_ADDITIONS_TOGGLE });
    await renderBulkImportUI(bubble, tabId);
  });
  bubble.querySelector("#ibkrFile")?.addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (file) await runBulkImport(bubble, tabId, file);
    e.target.value = "";
  });
}

async function runBulkImport(container, tabId, file) {
  const statusEl = container.querySelector("#importStatus");
  if (!statusEl) return;
  statusEl.textContent = "Parsing file…";

  let transactions;
  try {
    transactions = parseIbkrCsv(await file.text());
  } catch (err) {
    statusEl.textContent = `Couldn't read that file: ${err.message}`;
    return;
  }

  if (!transactions.length) {
    statusEl.textContent = "No transactions found in that file.";
    return;
  }

  statusEl.textContent = `Importing 0 of ${transactions.length}…`;
  const onProgress = (msg) => {
    if (msg?.type === MSG.IMPORT_PROGRESS) statusEl.textContent = `Importing ${msg.done} of ${msg.total}…`;
  };
  chrome.runtime.onMessage.addListener(onProgress);

  try {
    const result = await chrome.tabs.sendMessage(tabId, {
      type: MSG.IMPORT_TRANSACTIONS,
      transactions,
      filterByIsin: true,
    });
    if (!result.ok) {
      statusEl.textContent = `Import failed: ${result.error}`;
    } else {
      const parts = [`Imported ${result.imported} of ${result.total} transaction(s)`];
      if (result.skipped) parts.push(`skipped ${result.skipped} for a different ISIN`);
      if (result.errors.length) {
        parts.push(`${result.errors.length} failed`);
        console.error("[ZH Tax Assistant] bulk import errors:", result.errors);
      }
      statusEl.textContent = parts.join(", ") + ".";
    }
  } catch (err) {
    statusEl.textContent = `Import failed: ${err.message}`;
  } finally {
    chrome.runtime.onMessage.removeListener(onProgress);
  }
}

async function scanActiveTab() {
  const tab = await getActiveZhTaxTab();
  if (!tab) return;
  const res = await chrome.tabs.sendMessage(tab.id, { type: MSG.SCAN_FIELDS });
  if (!res?.fields?.length) {
    el("scanEmpty").classList.remove("hidden");
    el("suggestions").innerHTML = "";
    return;
  }
  el("scanEmpty").classList.add("hidden");
  await requestSuggestions(res.fields, tab.id);
}

async function requestSuggestions(fields, tabId) {
  el("suggestions").innerHTML = `<div class="hint">Thinking…</div>`;
  try {
    const settings = await getSettings();
    const sectionGuidance = currentSectionMeta ? await loadKnowledge(currentSectionMeta.knowledgeFile) : "";
    const profileSlice = currentSectionMeta ? profile[currentSectionMeta.profileKey] : profile;
    const { suggestions } = await suggestFieldValues(settings, { sectionGuidance, profileSlice, fields });
    renderSuggestions(suggestions, fields, tabId);
  } catch (err) {
    el("suggestions").innerHTML = `<div class="hint">Couldn't get suggestions: ${escapeHtml(err.message)}</div>`;
    if (err instanceof MissingApiKeyError || err instanceof MissingConfigError) await refreshNoKeyBanner();
  }
}

function renderSuggestions(suggestions, fields, tabId) {
  const container = el("suggestions");
  container.innerHTML = "";
  const fieldsById = new Map(fields.map((f) => [f.id, f]));
  const fieldOrder = new Map(fields.map((f, i) => [f.id, i]));
  const ordered = suggestions
    .slice()
    .sort((a, b) => (fieldOrder.get(a.fieldId) ?? Infinity) - (fieldOrder.get(b.fieldId) ?? Infinity));

  let lastGroupKey = null;
  for (const s of ordered) {
    const field = fieldsById.get(s.fieldId);
    const group = field?.group ?? [];
    const groupKey = group.join(" › ");
    if (groupKey && groupKey !== lastGroupKey) {
      const groupHtml = group.map((g) => escapeHtml(g)).join('<span class="suggestion-group__sep"> › </span>');
      container.insertAdjacentHTML("beforeend", `<div class="suggestion-group">${groupHtml}</div>`);
    }
    lastGroupKey = groupKey;

    const div = document.createElement("div");
    div.className = "suggestion";
    const fieldLabel = field?.label ?? s.fieldId;
    div.innerHTML = `
      <div class="label">${escapeHtml(fieldLabel)} <span class="confidence ${s.confidence}">${s.confidence}</span></div>
      <div class="rationale">${escapeHtml(s.rationale || "")}</div>
      <input type="text" value="${escapeAttr(s.value ?? "")}" />
      <div class="actions">
        <button class="small apply">Apply</button>
        <button class="small secondary skip">Skip</button>
      </div>
    `;
    const input = div.querySelector("input");
    div.querySelector(".apply").addEventListener("click", async () => {
      await chrome.tabs.sendMessage(tabId, { type: MSG.FILL_FIELD, fieldId: s.fieldId, value: input.value });
      input.setAttribute("readonly", "");
      div.classList.add("applied");
      div.insertAdjacentHTML("beforeend", `<div class="stamp" aria-hidden="true">✓</div>`);
    });
    div.querySelector(".skip").addEventListener("click", () => {
      div.classList.add("applied", "skipped");
    });
    container.appendChild(div);
  }
}

async function loadKnowledge(file) {
  if (knowledgeCache[file]) return knowledgeCache[file];
  const res = await fetch(chrome.runtime.getURL(`knowledge/${file}`));
  const text = await res.text();
  knowledgeCache[file] = text;
  return text;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}
function escapeAttr(s) {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

init();
