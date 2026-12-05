// Placeholders in goal, prompt, script and model_stylesheet.
// Supports the Fabro subset {{ goal }}, {{ inputs.NAME }}, {{ vars.NAME }}.
// Not a full MiniJinja: there are no filters, loops or conditions.

export interface TemplateScope {
  goal?: string;
  inputs: Record<string, string>;
  vars: Record<string, string>;
}

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_\-]*)?)\s*\}\}/g;

export class TemplateError extends Error {
  readonly missing: string[];
  constructor(missing: string[]) {
    super(`Unbound variables: ${missing.join(", ")}`);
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

/** Names of all placeholders in a text */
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

/** Quoting for sh: one argument in single quotes */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Python string literal (JSON strings are valid Python literals) */
export function pythonQuote(value: string): string {
  return JSON.stringify(value);
}
