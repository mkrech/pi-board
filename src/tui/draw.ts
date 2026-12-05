// Zeichen-Helfer: Farben, Breiten, Rahmen, Overlays. Alle Zeilen sind exakt so breit wie verlangt.

import { sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const ESC = "\u001b[";
const wrap = (code: string) => (text: string) => `${ESC}${code}m${text}${ESC}0m`;

export const c = {
  bold: wrap("1"),
  dim: wrap("2"),
  italic: wrap("3"),
  inverse: wrap("7"),
  red: wrap("38;5;203"),
  green: wrap("38;5;78"),
  yellow: wrap("38;5;221"),
  orange: wrap("38;5;214"),
  blue: wrap("38;5;75"),
  lightBlue: wrap("38;5;117"),
  cyan: wrap("38;5;80"),
  magenta: wrap("38;5;177"),
  gray: wrap("38;5;245"),
  darkGray: wrap("38;5;240"),
  white: wrap("38;5;255"),
  selBg: wrap("48;5;236"),
};

export { visibleWidth };

/** Auf exakt `width` Spalten kürzen oder auffüllen */
export function fit(text: string, width: number): string {
  if (width <= 0) return "";
  const clean = text.replace(/[\r\n\t]/g, " ");
  const w = visibleWidth(clean);
  if (w === width) return clean;
  if (w < width) return clean + " ".repeat(width - w);
  return truncateToWidth(clean, width, "…", true);
}

/** Links- und rechtsbündigen Text in einer Zeile kombinieren */
export function spread(left: string, right: string, width: number): string {
  const rw = visibleWidth(right);
  if (rw >= width) return fit(right, width);
  return fit(left, width - rw - 1) + " " + right;
}

export function wrapText(text: string, width: number): string[] {
  if (width <= 0) return [];
  const out: string[] = [];
  for (const line of text.replace(/\t/g, "  ").split("\n")) {
    if (line === "") {
      out.push("");
      continue;
    }
    out.push(...wrapTextWithAnsi(line, width));
  }
  return out;
}

export interface BoxStyle {
  border: (s: string) => string;
  title?: string;
  footer?: string;
}

/** Rahmen um Inhaltszeilen; Breite inkl. Rahmen */
export function box(content: string[], width: number, style: BoxStyle, height?: number): string[] {
  const inner = Math.max(0, width - 2);
  const b = style.border;
  const label = (text: string | undefined) => {
    if (!text || inner < 4) return "";
    const s = ` ${text} `;
    return fit(s, Math.min(visibleWidth(s), inner - 1));
  };
  const title = label(style.title);
  const footer = label(style.footer);
  const top = b("┌─") + title + b("─".repeat(Math.max(0, inner - 1 - visibleWidth(title)))) + b("┐");
  const bottom = b("└") + b("─".repeat(Math.max(0, inner - 1 - visibleWidth(footer)))) + footer + b("─┘");
  const rows = height !== undefined ? Math.max(0, height - 2) : content.length;
  const body: string[] = [];
  for (let i = 0; i < rows; i++) body.push(b("│") + fit(content[i] ?? "", inner) + b("│"));
  return [fit(top, width), ...body, fit(bottom, width)];
}

/** Dialog zentriert über die Hintergrundzeilen legen */
export function overlay(base: string[], dialog: string[], width: number): string[] {
  const dw = dialog.reduce((m, l) => Math.max(m, visibleWidth(l)), 0);
  const top = Math.max(0, Math.floor((base.length - dialog.length) / 2));
  const left = Math.max(0, Math.floor((width - dw) / 2));
  const out = [...base];
  for (let i = 0; i < dialog.length && top + i < out.length; i++) {
    const row = out[top + i] ?? "";
    const before = sliceByColumn(row, 0, left);
    const after = sliceByColumn(row, left + dw, Math.max(0, width - left - dw));
    out[top + i] = fit(`${fit(before, left)}${fit(dialog[i]!, dw)}${after}`, width);
  }
  return out;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

export function formatCost(cost: number): string {
  return `$${cost.toFixed(2)}`;
}

/** Tokens verbraucht, aber keine Kosten gemeldet: der Provider liefert keine Preise (z. B. kiro) */
export function costUnknown(stats: { tokens: number; cost: number }): boolean {
  return stats.tokens > 0 && stats.cost === 0;
}

/** Kosten eines Runs; "Kosten ?" statt $0.00, wenn der Provider keine Preise meldet */
export function formatRunCost(stats: { tokens: number; cost: number }): string {
  return costUnknown(stats) ? "Kosten ?" : formatCost(stats.cost);
}

/** Summe über mehrere Runs; "+?" markiert Runs ohne Preisangabe */
export function formatTotalCost(runs: { stats: { tokens: number; cost: number } }[]): string {
  const total = runs.reduce((s, r) => s + r.stats.cost, 0);
  return `${formatCost(total)}${runs.some((r) => costUnknown(r.stats)) ? " +?" : ""}`;
}

/** Steuerzeichen entfernen (Ausgaben von Tools/Commands können ANSI enthalten) */
export function sanitize(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}
