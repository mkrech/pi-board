// Zustand eines Runs und die Schnittstelle zu den Ausführern (pi, Shell, git).

import type { Outcome } from "../workflow/routing.ts";

export type RunStatus = "running" | "waiting" | "succeeded" | "failed" | "cancelled" | "interrupted";

/** Phase eines Knotens für die Board-Spalte (Knoten-Attribut phase, pi-board-Erweiterung) */
export type Phase = "plan" | "work" | "verify";
export const PHASES: ReadonlySet<string> = new Set<Phase>(["plan", "work", "verify"]);

export type StageStatus = Outcome | "running" | "waiting" | "cancelled";

export interface StageRecord {
  nodeId: string;
  type: string;
  label: string;
  visit: number;
  status: StageStatus;
  startedAt: number;
  endedAt?: number;
  model?: string;
  /** kurze Zusammenfassung für die Detailansicht (z. B. "exit 1", "[A] Accept") */
  summary?: string;
  /** Grund der Kantenwahl, z. B. "Bedingung outcome=succeeded" */
  route?: string;
  next?: string;
  error?: string;
  attempts?: number;
}

export interface QuestionOption {
  key?: string;
  text: string;
  /** Wert, der bei Auswahl zurückgegeben wird */
  value: string;
}

export interface PendingQuestion {
  id: string;
  /** gate = Human-Knoten des Workflows, extension = Dialog einer pi-Extension */
  kind: "gate" | "extension";
  nodeId: string;
  title: string;
  message?: string;
  /** Ausgabe der vorigen Stage, die beim Entscheiden hilft */
  details?: string;
  options: QuestionOption[];
  freeform: boolean;
  method?: UiRequest["method"];
  createdAt: number;
}

export interface QuestionAnswer {
  /** gewählte Option (value) */
  value?: string;
  /** Freitext bzw. Notiz */
  text?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

export interface RunStats {
  tokens: number;
  cost: number;
}

export interface DiffStat {
  files: number;
  added: number;
  removed: number;
}

export interface RunState {
  id: string;
  title: string;
  workflowPath: string;
  workflowName: string;
  repo: string;
  repoName: string;
  worktree: string;
  branch: string;
  baseBranch: string;
  inputs: Record<string, string>;
  goal: string;
  status: RunStatus;
  currentNode?: string;
  /** aktueller Knotentyp, für die Spaltenzuordnung */
  currentType?: string;
  /** phase-Attribut des aktuellen Knotens (plan, work, verify), falls gesetzt */
  currentPhase?: Phase;
  /** true, sobald der erste Verify-Knoten lief: phase="verify", ohne phase ein Command-Knoten */
  verifyStarted: boolean;
  history: StageRecord[];
  visits: Record<string, number>;
  context: Record<string, unknown>;
  pending?: PendingQuestion;
  stats: RunStats;
  diff?: DiffStat;
  model?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  merged?: boolean;
  /** Thread-Sessions (thread_id + fidelity=full), damit ein Run nach einem Neustart weiterlaufen kann */
  threads?: Record<string, ThreadInfo>;
  /** Zahl der Fortsetzungen nach Unterbrechung oder Abbruch */
  resumes?: number;
  /** Zeitbudget in ms (Graph-Attribut budget, im Lauf änderbar) */
  budgetMs?: number;
  /** bisherige reine Laufzeit in ms, ohne Pausen zwischen Unterbrechung und Fortsetzen */
  activeMs?: number;
  /** Start der aktuellen Laufphase (nicht persistent sinnvoll, wird beim Start gesetzt) */
  activeSince?: number;
  /** weicher Stopp: nach der laufenden Version aufhören */
  stopRequested?: boolean;
  /** veröffentlichte Versionen (Knoten mit version=true) */
  versions?: VersionRecord[];
}

export interface VersionRecord {
  n: number;
  tag: string;
  commit: string;
  nodeId: string;
  at: number;
  /** reine Laufzeit bei Veröffentlichung */
  elapsedMs: number;
}

export interface ThreadInfo {
  /** Session-Datei von pi, für `pi --session` */
  sessionFile?: string;
  /** Index in history der letzten Stage dieses Threads */
  lastIndex: number;
}

export type LogKind = "text" | "thinking" | "tool" | "tool_end" | "info" | "error" | "user" | "command";

export interface LogEntry {
  t: number;
  nodeId: string;
  kind: LogKind;
  text: string;
  /** für Text-Deltas: an den vorigen Eintrag gleicher Art anhängen */
  append?: boolean;
}

export interface UiRequest {
  id: string;
  method: "select" | "confirm" | "input" | "editor";
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}

export interface UiResponse {
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

export interface LlmSessionOptions {
  runId: string;
  nodeId: string;
  kind: "agent" | "prompt";
  cwd: string;
  model?: string;
  provider?: string;
  thinking?: string;
  /** zusätzliche pi-Argumente für Extensions, Skills und MCP (siehe workflow/pi-resources.ts) */
  resourceArgs?: string[];
  /** bestehende Session fortsetzen (nach einem Neustart) */
  resumeSessionFile?: string;
  /** zusätzliche Umgebungsvariablen für den pi-Prozess (PI_BOARD_RUN_ID, PI_BOARD_BASE_BRANCH, …) */
  env?: Record<string, string>;
  sessionName: string;
  onLog: (entry: Omit<LogEntry, "t" | "nodeId">) => void;
  onStats: (stats: RunStats) => void;
  onUiRequest: (request: UiRequest) => Promise<UiResponse>;
}

export interface LlmResult {
  text: string;
  aborted: boolean;
}

export interface LlmSession {
  /** Datei, unter der der Agent die Session speichert (falls bekannt) */
  readonly sessionFile?: string;
  /** true, wenn eine gespeicherte Session wirklich fortgesetzt wurde */
  readonly resumed?: boolean;
  prompt(text: string): Promise<LlmResult>;
  steer(text: string): Promise<void>;
  followUp(text: string): Promise<void>;
  abort(): Promise<void>;
  close(): Promise<void>;
}

export interface CommandOptions {
  cwd: string;
  script: string;
  language: "shell" | "python";
  timeoutMs?: number;
  /** zusätzliche Umgebungsvariablen (PI_BOARD_RUN_ID, PI_BOARD_BASE_BRANCH, …) */
  env?: Record<string, string>;
  signal: AbortSignal;
  onOutput: (chunk: string) => void;
}

export interface CommandResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
}

export interface Executors {
  openSession(options: LlmSessionOptions): Promise<LlmSession>;
  runCommand(options: CommandOptions): Promise<CommandResult>;
  /** Commit aller Änderungen im Worktree; true, wenn etwas committet wurde */
  checkpoint?(cwd: string, message: string): Promise<boolean>;
  /** Annotierten Tag auf HEAD setzen; liefert den Commit (SHA) */
  tag?(cwd: string, name: string, message: string): Promise<string>;
  /** aktueller Commit (SHA) im Worktree */
  head?(cwd: string): Promise<string>;
}
