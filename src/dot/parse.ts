// Parser für die DOT-Teilmenge, die Fabro verwendet (https://docs.fabro.sh/reference/dot-language).
//
// Abweichend vom Standard-DOT erlaubt Fabro unquotierte Werte mit Bindestrichen, Punkten und
// Einheiten (claude-sonnet-4-5, gpt-5.4, 900s). Deshalb ein eigener kleiner Parser statt einer
// Graphviz-Bibliothek. Ergebnis ist ein flaches Modell: Graph-Attribute, deklarierte Knoten mit
// bereits angewendeten Defaults und Klassen aus Subgraph-Labels, sowie expandierte Kanten.

export interface AttrValue {
  /** Rohtext ohne Anführungszeichen, Escapes aufgelöst */
  text: string;
  quoted: boolean;
}

export type Attrs = Record<string, AttrValue>;

export interface DotNode {
  id: string;
  attrs: Attrs;
  /** Klassen aus Subgraph-Labels (zusätzlich zu einem class-Attribut) */
  subgraphClasses: string[];
  line: number;
}

export interface DotEdge {
  from: string;
  to: string;
  attrs: Attrs;
  line: number;
}

export interface DotGraph {
  name: string;
  attrs: Attrs;
  nodes: Map<string, DotNode>;
  edges: DotEdge[];
  /** Knoten, die nur in Kanten vorkommen, aber nie deklariert wurden (mit erster Zeile) */
  undeclared: Map<string, number>;
}

export class DotParseError extends Error {
  readonly line: number;
  readonly column: number;
  constructor(message: string, line: number, column: number) {
    super(`${message} (Zeile ${line}, Spalte ${column})`);
    this.name = "DotParseError";
    this.line = line;
    this.column = column;
  }
}

type TokenKind = "word" | "string" | "punct" | "arrow" | "eof";

interface Token {
  kind: TokenKind;
  text: string;
  line: number;
  column: number;
}

const PUNCT = new Set(["{", "}", "[", "]", "=", ",", ";"]);

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9_.\-+]/.test(ch);
}

export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const advance = (n = 1) => {
    for (let k = 0; k < n; k++) {
      if (source[i] === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  };

  while (i < source.length) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      advance();
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") advance();
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const startLine = line;
      const startCol = col;
      advance(2);
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) advance();
      if (i >= source.length) throw new DotParseError("Blockkommentar nicht geschlossen", startLine, startCol);
      advance(2);
      continue;
    }
    const startLine = line;
    const startCol = col;
    if (ch === "-" && source[i + 1] === ">") {
      tokens.push({ kind: "arrow", text: "->", line: startLine, column: startCol });
      advance(2);
      continue;
    }
    if (PUNCT.has(ch)) {
      tokens.push({ kind: "punct", text: ch, line: startLine, column: startCol });
      advance();
      continue;
    }
    if (ch === '"') {
      advance();
      let text = "";
      while (i < source.length && source[i] !== '"') {
        if (source[i] === "\\" && i + 1 < source.length) {
          const next = source[i + 1]!;
          const map: Record<string, string> = { n: "\n", t: "\t", '"': '"', "\\": "\\" };
          // Unbekannte Escapes bleiben erhalten (z. B. \d in Regex-Bedingungen)
          text += map[next] ?? `\\${next}`;
          advance(2);
          continue;
        }
        text += source[i];
        advance();
      }
      if (i >= source.length) throw new DotParseError("String nicht geschlossen", startLine, startCol);
      advance();
      tokens.push({ kind: "string", text, line: startLine, column: startCol });
      continue;
    }
    if (isWordChar(ch)) {
      let text = "";
      while (i < source.length && isWordChar(source[i]!) && !(source[i] === "-" && source[i + 1] === ">")) {
        text += source[i];
        advance();
      }
      tokens.push({ kind: "word", text, line: startLine, column: startCol });
      continue;
    }
    throw new DotParseError(`Unerwartetes Zeichen '${ch}'`, startLine, startCol);
  }
  tokens.push({ kind: "eof", text: "", line, column: col });
  return tokens;
}

const ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface Scope {
  nodeDefaults: Attrs;
  edgeDefaults: Attrs;
  /** Knoten, die in diesem Subgraph (oder tiefer) deklariert wurden */
  members: Set<string>;
  attrs: Attrs;
}

/** Wandelt ein Subgraph-Label in einen CSS-Klassennamen: "Loop A" -> "loop-a" */
export function labelToClass(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function parseDot(source: string): DotGraph {
  const tokens = tokenize(source);
  let pos = 0;

  const peek = (offset = 0): Token => tokens[Math.min(pos + offset, tokens.length - 1)]!;
  const next = (): Token => tokens[pos++] ?? tokens[tokens.length - 1]!;
  const fail = (message: string, tok = peek()): never => {
    throw new DotParseError(message, tok.line, tok.column);
  };
  const expectPunct = (p: string) => {
    const tok = next();
    if (tok.kind !== "punct" || tok.text !== p) fail(`'${p}' erwartet, '${tok.text || "Dateiende"}' gefunden`, tok);
  };
  const isPunct = (p: string, tok = peek()) => tok.kind === "punct" && tok.text === p;
  const isWord = (w: string, tok = peek()) => tok.kind === "word" && tok.text.toLowerCase() === w;

  const graph: DotGraph = {
    name: "",
    attrs: {},
    nodes: new Map(),
    edges: [],
    undeclared: new Map(),
  };

  // Kopf: digraph Name {
  if (isWord("strict")) fail("'strict' wird nicht unterstützt");
  if (isWord("graph")) fail("Nur 'digraph' wird unterstützt, nicht 'graph'");
  if (!isWord("digraph")) fail("'digraph' erwartet");
  next();
  const nameTok = peek();
  if (nameTok.kind === "word" || nameTok.kind === "string") {
    graph.name = next().text;
  } else {
    fail("Graph-Name fehlt");
  }
  expectPunct("{");

  const scopes: Scope[] = [{ nodeDefaults: {}, edgeDefaults: {}, members: new Set(), attrs: graph.attrs }];
  const current = () => scopes[scopes.length - 1]!;

  const parseValue = (): AttrValue => {
    const tok = next();
    if (tok.kind === "string") return { text: tok.text, quoted: true };
    if (tok.kind === "word") return { text: tok.text, quoted: false };
    return fail(`Wert erwartet, '${tok.text || "Dateiende"}' gefunden`, tok);
  };

  const parseAttrList = (): Attrs => {
    const attrs: Attrs = {};
    while (isPunct("[")) {
      next();
      while (!isPunct("]")) {
        const keyTok = next();
        if (keyTok.kind !== "word" && keyTok.kind !== "string") fail("Attributname erwartet", keyTok);
        expectPunct("=");
        attrs[keyTok.text] = parseValue();
        if (isPunct(",") || isPunct(";")) next();
        if (peek().kind === "eof") fail("']' erwartet");
      }
      next();
    }
    return attrs;
  };

  const parseNodeId = (): Token => {
    const tok = next();
    if (tok.kind !== "word" && tok.kind !== "string") fail("Knoten-ID erwartet", tok);
    if (!ID_RE.test(tok.text)) {
      fail(`Ungültige Knoten-ID '${tok.text}' (Buchstabe oder _ am Anfang, dann Buchstaben, Ziffern, _)`, tok);
    }
    return tok;
  };

  const declareNode = (id: string, attrs: Attrs, line: number) => {
    const existing = graph.nodes.get(id);
    if (existing) {
      Object.assign(existing.attrs, attrs);
    } else {
      // Defaults aller umschließenden Scopes, innere überschreiben äußere
      const merged: Attrs = {};
      for (const scope of scopes) Object.assign(merged, scope.nodeDefaults);
      Object.assign(merged, attrs);
      graph.nodes.set(id, { id, attrs: merged, subgraphClasses: [], line });
      graph.undeclared.delete(id);
    }
    for (const scope of scopes) scope.members.add(id);
  };

  const referenceNode = (id: string, line: number) => {
    if (!graph.nodes.has(id) && !graph.undeclared.has(id)) graph.undeclared.set(id, line);
  };

  const parseStatements = (): void => {
    while (!isPunct("}")) {
      if (peek().kind === "eof") fail("'}' erwartet");
      if (isPunct(";")) {
        next();
        continue;
      }
      const tok = peek();

      if (isWord("subgraph") || isPunct("{")) {
        if (isWord("subgraph")) {
          next();
          if (peek().kind === "word" || peek().kind === "string") next(); // Name ist optional
        }
        expectPunct("{");
        const scope: Scope = { nodeDefaults: {}, edgeDefaults: {}, members: new Set(), attrs: {} };
        scopes.push(scope);
        parseStatements();
        expectPunct("}");
        scopes.pop();
        const label = scope.attrs.label?.text;
        if (label) {
          const cls = labelToClass(label);
          if (cls) {
            for (const id of scope.members) {
              const node = graph.nodes.get(id);
              if (node && !node.subgraphClasses.includes(cls)) node.subgraphClasses.push(cls);
            }
          }
        }
        continue;
      }

      if ((isWord("graph") || isWord("node") || isWord("edge")) && isPunct("[", peek(1))) {
        const kind = next().text.toLowerCase();
        const attrs = parseAttrList();
        if (kind === "graph") Object.assign(current().attrs, attrs);
        else if (kind === "node") Object.assign(current().nodeDefaults, attrs);
        else Object.assign(current().edgeDefaults, attrs);
        continue;
      }

      // key = value (Graph- bzw. Subgraph-Attribut)
      if ((tok.kind === "word" || tok.kind === "string") && isPunct("=", peek(1))) {
        const key = next().text;
        next();
        current().attrs[key] = parseValue();
        continue;
      }

      // Knoten oder Kantenkette
      const first = parseNodeId();
      if (peek().kind === "arrow") {
        const chain: Token[] = [first];
        while (peek().kind === "arrow") {
          next();
          if (isPunct("{") || isWord("subgraph")) fail("Subgraphen als Kantenziel werden nicht unterstützt");
          chain.push(parseNodeId());
        }
        const explicit = parseAttrList();
        const attrs: Attrs = {};
        for (const scope of scopes) Object.assign(attrs, scope.edgeDefaults);
        Object.assign(attrs, explicit);
        for (const t of chain) referenceNode(t.text, t.line);
        for (let k = 0; k < chain.length - 1; k++) {
          graph.edges.push({ from: chain[k]!.text, to: chain[k + 1]!.text, attrs: { ...attrs }, line: chain[k]!.line });
        }
      } else {
        declareNode(first.text, parseAttrList(), first.line);
      }
    }
  };

  parseStatements();
  expectPunct("}");
  if (peek().kind !== "eof") fail("Nach dem Graph darf nichts mehr folgen");

  // Knoten, die erst nach ihrer Verwendung in einer Kante deklariert wurden, sind deklariert.
  for (const id of graph.nodes.keys()) graph.undeclared.delete(id);
  return graph;
}
