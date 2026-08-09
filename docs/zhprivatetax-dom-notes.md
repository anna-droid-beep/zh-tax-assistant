# ZHprivateTax app — DOM structure notes

Findings from live-inspecting `https://zhp.services.zh.ch/app/ZHprivateTax2025/`
(build `1.2.1-2026-06-22T07:35Z`, per its own footer) via the Claude in
Chrome extension, an authenticated session, and read-only `querySelector`/
accessibility-tree probes. Ground truth for `content/content-script.js`'s
field-scanning logic — re-run the probes below (they're read-only) rather
than re-guessing when the app updates and something stops matching.

## App shell

- Angular SPA, hash-routed: `#/<caseId>/tax-assistant/<section>[/<subsection>]`.
- Heavy use of custom elements (no shadow DOM observed — `querySelector`
  reaches straight through them) named `zhp-*` (app-specific, e.g.
  `zhp-page-subtitle`, `zhp-form-wrapper`, `zhp-revenue-employed-revenue`,
  `zhp-revenue-selfemployed-main-revenue`, `zhp-revenue-route`) and `zhs-*`
  (shared/framework, e.g. `zhs-zhweb-tab`, `zhs-zhweb-tabs`). None carry
  stable CSS classes/ids useful for selectors — this is *why*
  `content-script.js` scans by accessible name/structure instead.
- All scannable content lives under a single `<main>` element — this is the
  root `scanFields()` already uses, and the natural boundary for any
  ancestor/sibling walk (don't walk past it — nav/header chrome lives
  outside).

## Route map (confirmed live, cross-check against `lib/sections.js`)

| Section (menu label) | `lib/sections.js` id | routeMatch regex | Confirmed live slug | Match? |
|---|---|---|---|---|
| Persönliches | personal | `/tax-assistant/personal` | `tax-assistant/personal` | ✅ |
| Einkünfte | income | `/tax-assistant/revenue` | `tax-assistant/revenue` (e.g. `/revenue/employed`) | ✅ |
| Abzüge | deductions | `/tax-assistant/deductions` | `tax-assistant/deductions` (e.g. `/deductions/provision`) | ✅ |
| Wertschriften | securities | `/tax-assistant/securities` | `tax-assistant/securities` (e.g. `/securities/security-list`) | ✅ |
| Vermögen | wealth | `/tax-assistant/assets` | `tax-assistant/assets` | ✅ |
| Abschluss | closing | `/tax-assistant/completion` | **`tax-assistant/finish`** | ❌ **bug** |

**Bug found (out of scope for the field-grouping work, flagged for a
separate pass):** `matchSection()` never matches the "Abschluss" page
because the live route is `finish`, not `completion`. `currentSectionMeta`
is silently `null` there — no `knowledgeFile` loaded, no `profileKey` slice
picked. Fix is a one-line regex change in `lib/sections.js:87` whenever it's
prioritized.

Case ID (`XTTM-F8SP-D7TL` in the URLs above) is per-taxpayer and stable
across the session; don't hardcode it.

## Page-type taxonomy

Three distinct UI patterns, by route depth:

1. **Section overview pages** (top-level route, no subsection —
   `/personal`, `/deductions`, `/assets`, `/finish`, etc.): read-only
   summary cards, one per subsection, each with a pencil "bearbeiten" link
   into the real edit route. **Zero `<input>`s on these pages** — confirmed
   `totalInputs: 0` on `/personal`, `/deductions`, `/assets`, `/finish`.
   `scanFields()` naturally finds nothing here, which is correct behavior:
   the user needs to open a subsection first.
2. **Edit-form pages** (subsection route — `/personal/personal-data`,
   `/revenue/employed`, `/deductions/provision`, etc.): the actual fillable
   forms, built from nested `<fieldset>`/`<legend>` groups. This is what
   "Fill In Section" scans and what the grouping feature targets.
3. **List/table pages** (e.g. `/securities/security-list`): a `<table>` of
   entries (confirmed: 16 securities rows, 1 `<table>`, only 1 real
   `<input>` on the page — a search box). Individual entries are
   added/edited via separate search/import flows or per-entity detail
   routes, not a scannable field-per-row form. Out of scope for field
   scanning as it exists today.

## Edit-form structure: nested `<fieldset>`/`<legend>`

The core, consistently-observed grouping mechanism. Every edit-form page
checked (`/revenue/employed`, `/personal/personal-data`,
`/deductions/provision`) used it:

```html
<fieldset>
  <legend><h4>Haupterwerb</h4></legend>
  <fieldset>
    <legend><h4>Haupterwerb 1</h4></legend>
    <!-- Von, Bis, Arbeitgeber, Nettolohn, Beleg inputs -->
  </fieldset>
  <button>Weitere Zeile hinzufügen</button> <!-- adds another nested fieldset -->
</fieldset>
```

- Repeatable groups (multiple employers, multiple Säule-3a contributions,
  etc.) are modeled as a nested `<fieldset>` per row, added dynamically by a
  "Weitere Zeile hinzufügen" button. Row legends are inconsistently named by
  the app itself — `"Haupterwerb 1"` (group name + index) for the first
  block but just `"1"` for `Nebenerwerb`'s first row. Don't assume the
  legend text repeats the parent group's name.
- Fieldsets can nest indirectly (a wrapper `<div>`/custom element in
  between, not a direct child) — confirmed depth jumped from 10 to 15
  ancestors between an outer and inner fieldset on `/revenue/employed`.
  Any ancestor-walk needs to use `parentElement` iteration, not
  `:scope > fieldset`.
- Flatter single-fieldset groups exist too, e.g. under "Selbständiger
  Erwerb": `<fieldset><legend>Haupterwerb</legend>Einkünfte, Eigenkapital
  ohne Geschäftswertschriften</fieldset>` (no nested row-fieldset — just 2
  inputs directly).
- `role="group"`/`"radiogroup"` wrappers exist too (e.g. a Ja/Nein toggle
  inside "Sind im Jahr 2025 ordentliche Beiträge…") but had no `aria-label`
  of their own in every case observed — they sit *inside* an already-named
  fieldset, so they don't need separate handling; treat them as a fallback
  only, not a primary source.

## Section-level headings as *preceding siblings*, not ancestors

The one pattern that isn't simple ancestor-walking. On `/revenue/employed`,
the H3 subtitles "Unselbständiger Erwerb" and "Selbständiger Erwerb" are
**not wrappers** around their fieldsets — they're **earlier siblings** of
the container that holds them:

```html
<zhp-revenue-selfemployed-main-revenue>
  <zhp-page-subtitle><h3>Selbständiger Erwerb</h3></zhp-page-subtitle>
  <zhp-form-wrapper>
    <fieldset><legend>Haupterwerb</legend>…</fieldset>
    <fieldset><legend>Nebenerwerb</legend>…</fieldset>
    <fieldset><legend>Betriebsvermögen Selbständigerwerbender</legend>…</fieldset>
  </zhp-form-wrapper>
</zhp-revenue-selfemployed-main-revenue>
```

Confirmed by walking `previousElementSibling` from a target fieldset's
ancestors, level by level, up to `<main>`, and finding the subtitle as a
sibling of `<zhp-form-wrapper>` (not an ancestor of the fieldset itself).
The same shape repeats one level up for `<zhp-revenue-employed-revenue>` /
"Unselbständiger Erwerb". **Important boundary:** when walking back through
preceding siblings looking for a heading, stop (return nothing) at the
first sibling that itself contains a form control — otherwise a lookup for
a "Selbständiger Erwerb" field would walk backwards far enough to
incorrectly pick up "Unselbständiger Erwerb"'s heading (its whole section is
also a preceding sibling, just further back, and it has its own inputs).

## Heading text needs cleaning before use

`<h3>` elements aren't always plain text. The "Unselbständiger Erwerb"
heading's `textContent` also includes a nested tooltip:

```html
<h3>
  Unselbständiger Erwerb
  <button>ⓘ</button>
  <dialog aria-label="Hilfetext">
    <button>Tooltip schliessen</button>
    Bitte erfassen Sie Zeitraum und Arbeitgeber, wenn Sie mehrere Arbeitgeber haben…
  </dialog>
</h3>
```

Raw `.textContent` yields `"Unselbständiger Erwerb Bitte erfassen Sie
Zeitraum und Arbeitgeber, wenn Sie mehrere Arbeitgeber hab…"` — polluted
with help text. Strip `dialog, [role="dialog"], button, [aria-hidden="true"]`
descendants (clone the node, remove those, then read `textContent`) before
treating a heading/legend's text as a label anywhere in this app.

## Other field-level chrome to be aware of

Observed sitting alongside real fields inside fieldsets — not form controls
`scanFields()` would (or should) pick up as fillable, but good to recognize
in DOM dumps so they aren't mistaken for structure:
- `<button>Kalender öffnen</button>` — date-picker trigger next to date
  inputs.
- A `role="group"` wrapping `<button>Vorjahresdaten ein-/ausblenden</button>`
  ("show/hide prior-year data") — appears per-field on some pages.
- `<button>Zeile leeren</button>` — clears one repeatable row.
- **Document-upload fields render as real `<input type="text">` with a
  label like `"Beleg: Lohnausweis Haupterwerb Annabelle Trinh"`** plus an
  adjacent "bearbeiten" button — these currently pass `scanFields()`'s
  `input/textarea/select` filter and would show up as a fillable text
  field, even though they're actually a file-attachment widget, not
  free text. Not addressed by the grouping work; worth a future look if the
  AI ever suggests a value for one of these.

## Gotchas found only by testing the algorithm live (not just reading DOM dumps)

Two bugs only surfaced by running the actual `getGroupPath` logic against the
live page and diffing its output against expectations, not from the static
DOM inspection above:

1. **One subtitle titles *every* fieldset that follows it, not just the
   first.** "Unselbständiger Erwerb" precedes *both* the Haupterwerb and
   Nebenerwerb fieldsets, as siblings of each other. An early version of
   `precedingHeadingText` stopped walking backward as soon as it hit *any*
   sibling containing a form control - correct for Haupterwerb (nothing but
   the subtitle before it), wrong for Nebenerwerb (Haupterwerb's fieldset,
   which has inputs, sits between it and the subtitle, so the search stopped
   short and Nebenerwerb's group silently lost its "Unselbständiger Erwerb"
   prefix). Fix: don't stop at *any* form-control-bearing sibling, only skip
   extracting a heading from one that is/contains a `<fieldset>` (that
   heading belongs to the fieldset's own legend, a different group) - keep
   walking past it rather than giving up.
2. **`Hauptbereich`/the page's own H2 title leak into every field's group as
   pure noise.** `getGroupPath`'s ancestor walk naturally reaches the page-level
   `<h1>Hauptbereich</h1>` and `<h2>Erwerb</h2>` (same on every ZHprivateTax
   page/section) since nothing stops it before `<main>`. Harmless
   individually, but useless for disambiguation since it's identical for
   every field on the page. Fixed generically (not page-specific) in
   `scanFields()`: after computing every field's `group`, find the longest
   prefix common to *all* of them and strip it - a prefix present on every
   field can't be disambiguating by definition.

Confirmed-correct output after both fixes, straight from the live page
(`/revenue/employed`):

```
Von/Bis/Arbeitgeber/Nettolohn  → ["Unselbständiger Erwerb", "Haupterwerb", "Haupterwerb 1"]
Von/Bis/Arbeitgeber/Nettolohn  → ["Unselbständiger Erwerb", "Nebenerwerb", "1"]
Einkünfte/Eigenkapital…        → ["Selbständiger Erwerb", "Haupterwerb"]
Einkünfte/Eigenkapital…        → ["Selbständiger Erwerb", "Nebenerwerb"]
Eigenkapital Selbständigerwerbender ohne Geschäftswertschriften
                                → ["Selbständiger Erwerb", "Betriebsvermögen Selbständigerwerbender"]
```

**Lesson for next time:** static DOM inspection (read_page, querySelector
dumps) is enough to design the *shape* of an algorithm, but always paste the
actual candidate code into `javascript_tool` and run it against the live
page before trusting it - the two bugs above were invisible from the DOM
dumps alone and only showed up by executing the real logic.

## Reusable inspection snippet

Paste into `javascript_tool` (or the page console) against any ZHprivateTax
page for a quick structural summary — this is exactly what was used to
gather the findings above:

```js
window.__zhtaSummarize = function() {
  const main = document.querySelector('main');
  if (!main) return { error: 'no main' };
  function cleanText(el) {
    const c = el.cloneNode(true);
    c.querySelectorAll('dialog,[role="dialog"],button,[aria-hidden="true"]').forEach(n=>n.remove());
    return c.textContent.trim();
  }
  const fieldsets = Array.from(main.querySelectorAll('fieldset')).map(fs => {
    const legend = fs.querySelector(':scope > legend');
    return {
      legend: legend ? cleanText(legend).slice(0,50) : null,
      numInputs: fs.querySelectorAll('input,textarea,select').length,
      nested: fs.querySelectorAll(':scope fieldset').length,
    };
  });
  const headings = Array.from(main.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]')).map(h => ({
    tag: h.tagName, text: cleanText(h).slice(0,50), inLegend: !!h.closest('legend'),
  }));
  const ariaGroups = Array.from(main.querySelectorAll('[role="group"],[role="radiogroup"],[role="region"]'))
    .map(g => ({ role: g.getAttribute('role'), ariaLabel: g.getAttribute('aria-label'),
      numInputs: g.querySelectorAll('input,textarea,select').length }))
    .filter(g => g.numInputs > 0 || g.ariaLabel);
  return {
    url: location.hash, fieldsetCount: fieldsets.length, fieldsets,
    headingCount: headings.length, headings, ariaGroupCount: ariaGroups.length, ariaGroups,
    tables: main.querySelectorAll('table').length,
    totalInputs: main.querySelectorAll('input,textarea,select').length,
  };
};
JSON.stringify(window.__zhtaSummarize(), null, 1);
```

## Pages inspected so far (extend this list in future sessions)

| Route | Type | Notes |
|---|---|---|
| `/personal` | overview | 0 inputs, cards for Steuerpflichtige Personen/Kinder/Unterstützte Personen/Vertreter/… |
| `/personal/personal-data` | edit-form | 4 fieldsets (Personalien 24 inputs, Berufliche Angaben 4 w/ 1 nested, Weitere Angaben 1); confirms nested-fieldset pattern outside Erwerb |
| `/revenue/employed` ("Erwerb") | edit-form | Haupterwerb/Nebenerwerb (unselbständig) + Haupterwerb/Nebenerwerb/Betriebsvermögen (selbständig) — the fully worked example above |
| `/deductions` | overview | 0 inputs, 6 summary tables (one per subsection card) |
| `/deductions/provision` | edit-form | 2 fieldsets (Beiträge Säule 3a 2 inputs; Beiträge an die AHV/IV/2. Säule 0 direct, 3 in a nested "Sofern nicht bereits…" fieldset) |
| `/securities` | overview | summary card w/ position counts |
| `/securities/security-list` | list/table | 1 `<table>`, 16 rows, 1 real input (search box) |
| `/assets` | overview | 0 inputs, no subsection cards rendered (user has no wealth entries) |
| `/finish` | overview | 0 inputs; **note:** `lib/sections.js` expects `completion`, not `finish` — see bug note above |

Not yet inspected: `/personal` subsections beyond personal-data (Kinder,
Unterstützte Personen, Vertreter, Schenkungen, Kapitalleistungen), other
`/revenue` subsections (Renten und Versicherungen, Übrige Einkünfte,
Liegenschaften), other `/deductions` subsections, `/securities`'s per-entity
detail page (`zhp-securities-detail-buy-sell-table`, referenced in
`content-script.js`), `/assets` subsections with real data, `/finish`
subsections (Bemerkungen, Belege, Einreichen).
