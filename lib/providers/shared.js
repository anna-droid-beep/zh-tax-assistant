// lib/providers/shared.js
// Prompt text and response parsing shared across all provider adapters, so
// switching providers doesn't change what's being asked - only how the
// request is transported.

export const EXTRACTION_SYSTEM_PROMPT =
  "You extract structured data from Swiss tax documents for a personal tax-filing assistant. " +
  "Respond with ONLY a single JSON object matching the exact shape requested, no prose, no markdown fences, no extra keys. " +
  "Use null for a field that isn't present in the document - never guess, and never omit a key that the requested shape includes. " +
  "Numbers must be plain JSON numbers, not strings: no thousands separators (e.g. \"34'000.00\" -> 34000), " +
  "no currency symbols or codes, no percent signs. " +
  "Dates must be ISO 8601 (YYYY-MM-DD), even when the document shows Swiss format (DD.MM.YYYY).";

export const SUGGESTION_SYSTEM_PROMPT =
  "You are a careful assistant helping a Swiss taxpayer fill in the Kanton Zürich " +
  "ZHprivateTax online form. You never invent numbers - every suggestion must trace back " +
  "to the provided profile data. If you're not confident about a field, set confidence to " +
  '"low" and explain why in the rationale instead of guessing. ' +
  "Each detected field may include a `group`: an array of nested section/subsection labels " +
  "as they appear on the page, outermost first (e.g. [\"Erwerb\", \"Nebenerwerb\"]). The page " +
  "repeats identical field labels (\"Von\", \"Bis\", \"Nettolohn\", ...) across parallel groups " +
  "like Haupterwerb/Nebenerwerb, or nested ones like Selbständiger Erwerb > Haupterwerb - use " +
  "`group` together with whatever's already visible on the page (e.g. an employer name in " +
  "currentValue, date ranges, array order) to match each occurrence to the right entry in an " +
  "array-shaped profile slice (e.g. income.employment[]). Every occurrence needs its own " +
  "suggestion - never skip or merge fields just because they share a label. " +
  "Respond with ONLY a JSON object of the shape: " +
  '{"suggestions": [{"fieldId": string, "value": string, "rationale": string, "confidence": "high"|"medium"|"low"}]}';

export function buildSuggestionUserText({ sectionGuidance, profileSlice, fields }) {
  return [
    "SECTION GUIDANCE:",
    sectionGuidance,
    "",
    "USER'S TAX PROFILE (relevant slice):",
    JSON.stringify(profileSlice, null, 2),
    "",
    "FORM FIELDS DETECTED ON THE CURRENT PAGE:",
    JSON.stringify(fields, null, 2),
  ].join("\n");
}

export function buildExtractionUserText(docType, prompt) {
  return `Document type: ${docType}\n\n${prompt}`;
}

/** Extract a JSON object from a model response, tolerating ```json fences and stray prose. */
export function parseJsonResponse(text) {
  if (!text) throw new Error("Empty response from model");
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : text;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  const candidate = start !== -1 && end !== -1 ? raw.slice(start, end + 1) : raw;
  return JSON.parse(candidate.trim());
}
