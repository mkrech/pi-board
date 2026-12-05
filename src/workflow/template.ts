// Platzhalter in goal, prompt, script und model_stylesheet.
// Unterstützt wird die Fabro-Teilmenge {{ goal }}, {{ inputs.NAME }}, {{ vars.NAME }}.
// Kein vollständiges MiniJinja: Filter, Schleifen und Bedingungen gibt es nicht.

export interface TemplateScope {
  goal?: string;
  inputs: Record<string, string>;
  vars: Record<string, string>;
}

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_\-]*)?)\s*\}\}/g;

export class TemplateError extends Error {
  readonly missing: string[];
  constructor(missing: string[]) {
    super(`Nicht gebundene Variablen: ${missing.join(", ")}`);
    this.name = "TemplateError";
    this.missing = missing;
  }
}

function lookup(name: string, scope: TemplateScope): string | undefined {
  if (name === "goal") return scope.goal;
  const [ns, key] = name.split(".", 2);
  if (!key) return undefined;
  if (ns === "inputs") return scope.inputs[key];
  if (ns === "vars") return scope.vars[key];
  return undefined;
}

/** Namen aller Platzhalter in einem Text */
export function placeholders(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER_RE)].map((m) => m[1]!);
}

export function render(text: string, scope: TemplateScope, quote?: (value: string) => string): string {
  const missing: string[] = [];
  const out = text.replace(PLACEHOLDER_RE, (whole, name: string) => {
    const value = lookup(name, scope);
    if (value === undefined) {
      missing.push(name);
      return whole;
    }
    return quote ? quote(value) : value;
  });
  if (missing.length > 0) throw new TemplateError([...new Set(missing)]);
  return out;
}

/** Quoting für sh: ein Argument in einfachen Anführungszeichen */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Python-String-Literal (JSON-Strings sind gültige Python-Literale) */
export function pythonQuote(value: string): string {
  return JSON.stringify(value);
}
