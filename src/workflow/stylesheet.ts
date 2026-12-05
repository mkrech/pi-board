// CSS-like model_stylesheet rules as in Fabro.
// Selectors: * (0) < shape name (1) < .class (2) < #id (3). Per property the highest specificity
// wins, on a tie the later rule. Explicit node attributes beat the stylesheet.

export interface StyleRule {
  selector: string;
  specificity: number;
  order: number;
  props: Record<string, string>;
}

export class StylesheetError extends Error {
  constructor(message: string) {
    super(`model_stylesheet: ${message}`);
    this.name = "StylesheetError";
  }
}

export function parseStylesheet(source: string): StyleRule[] {
  // Remove block comments; an unclosed comment is an error
  let text = "";
  let i = 0;
  while (i < source.length) {
    if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) throw new StylesheetError("Unclosed comment");
      i = end + 2;
      continue;
    }
    text += source[i];
    i++;
  }

  const rules: StyleRule[] = [];
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  let order = 0;
  while ((match = ruleRe.exec(text)) !== null) {
    const selectors = match[1]!.split(",").map((s) => s.trim()).filter(Boolean);
    if (selectors.length === 0) throw new StylesheetError("Selector missing");
    const props: Record<string, string> = {};
    for (const decl of match[2]!.split(";")) {
      const trimmed = decl.trim();
      if (!trimmed) continue;
      const colon = trimmed.indexOf(":");
      if (colon <= 0) throw new StylesheetError(`Invalid declaration '${trimmed}'`);
      props[trimmed.slice(0, colon).trim()] = trimmed.slice(colon + 1).trim();
    }
    for (const selector of selectors) {
      rules.push({ selector, specificity: specificityOf(selector), order: order++, props });
    }
  }
  const rest = text.replace(ruleRe, "").trim();
  if (rest) throw new StylesheetError(`Unreadable part '${rest.slice(0, 40)}'`);
  return rules;
}

function specificityOf(selector: string): number {
  if (selector === "*") return 0;
  if (selector.startsWith("#")) return 3;
  if (selector.startsWith(".")) return 2;
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(selector)) return 1;
  throw new StylesheetError(`Unknown selector '${selector}'`);
}

export interface StyleTarget {
  id: string;
  shape: string;
  classes: string[];
}

function matches(selector: string, target: StyleTarget): boolean {
  if (selector === "*") return true;
  if (selector.startsWith("#")) return selector.slice(1) === target.id;
  if (selector.startsWith(".")) return target.classes.includes(selector.slice(1));
  return selector === target.shape;
}

export function resolveStyle(rules: StyleRule[], target: StyleTarget): Record<string, string> {
  const best: Record<string, { specificity: number; order: number; value: string }> = {};
  for (const rule of rules) {
    if (!matches(rule.selector, target)) continue;
    for (const [prop, value] of Object.entries(rule.props)) {
      const prev = best[prop];
      if (!prev || rule.specificity > prev.specificity || (rule.specificity === prev.specificity && rule.order > prev.order)) {
        best[prop] = { specificity: rule.specificity, order: rule.order, value };
      }
    }
  }
  return Object.fromEntries(Object.entries(best).map(([k, v]) => [k, v.value]));
}
