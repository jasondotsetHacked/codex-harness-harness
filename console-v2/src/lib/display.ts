import DOMPurify from "dompurify";
import { marked } from "marked";
import type { Row } from "./api";

export function read(row: Row | undefined, ...keys: string[]): string {
  for (const key of keys) {
    const value = row?.[key];
    if (typeof value === "string" && value.length) return value;
  }
  return "";
}

export function list(row: Row | undefined, key: string): string[] {
  const values = row?.[key];
  return Array.isArray(values) ? values.filter((value): value is string => typeof value === "string") : [];
}

export function count(row: Row | undefined, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = row?.[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
}

export function label(row: Row | undefined, fallback = "") {
  return read(row, "name", "title", "label", "description", "key") || fallback || row?.id || "—";
}

export function status(row: Row | undefined) {
  return read(row, "status", "state") || "unknown";
}

export function words(value: string) {
  return value.replace(/[._-]+/g, " ").replace(/^./, (letter) => letter.toUpperCase());
}

const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

export function timestamp(value: unknown, compact = false) {
  if ((typeof value !== "string" || !value) && typeof value !== "number") return "—";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? "—" : (compact ? time : date).format(parsed);
}

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });

export function currency(micros?: number) {
  return micros === undefined ? "Unavailable" : dollars.format(micros / 1_000_000);
}

export function markdown(text: string) {
  return DOMPurify.sanitize(marked.parse(text, { async: false, breaks: true }), {
    ALLOWED_TAGS: ["a", "blockquote", "br", "code", "del", "em", "h1", "h2", "h3", "h4", "li", "ol", "p", "pre", "strong", "table", "tbody", "td", "th", "thead", "tr", "ul"],
    ALLOWED_ATTR: ["href", "title"],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOWED_URI_REGEXP: /^https?:\/\//i
  });
}
