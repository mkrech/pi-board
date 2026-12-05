// Minimaler Client für `pi --mode rpc` (https://pi.dev, docs/rpc.md).
// Eigener Client statt des exportierten RpcClient: der startet `node dist/cli.js`, wir starten das
// installierte `pi`-Binary und brauchen zusätzlich die Extension-UI-Dialoge.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { LlmResult, LlmSession, LlmSessionOptions, RunStats, UiRequest } from "../engine/types.ts";

export interface PiRpcOptions {
  /** pi-Kommando, Standard "pi" (überschreibbar mit PI_BOARD_PI) */
  command?: string;
  cwd: string;
  args: string[];
  env?: Record<string, string>;
}

type Json = Record<string, unknown>;

interface Pending {
  resolve: (value: Json) => void;
  reject: (err: Error) => void;
}

/** Liest stdout zeilenweise, getrennt nur an LF (nicht readline, siehe pi-Doku) */
function attachLineReader(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  stream.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let idx: number;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
  });
  stream.on("end", () => {
    buffer += decoder.end();
    if (buffer) onLine(buffer);
  });
}

export class PiRpcProcess {
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<(event: Json) => void>();
  private nextId = 0;
  private stderr = "";
  private exitError: Error | undefined;
  private readonly options: PiRpcOptions;
  onUiRequest: ((request: UiRequest) => Promise<Record<string, unknown>>) | undefined;

  constructor(options: PiRpcOptions) {
    this.options = options;
  }

  start(): Promise<void> {
    const command = this.options.command ?? process.env.PI_BOARD_PI ?? "pi";
    const child = spawn(command, ["--mode", "rpc", ...this.options.args], {
      cwd: this.options.cwd,
      env: { ...process.env, PI_BOARD: "1", ...this.options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stderr.on("data", (d: Buffer) => {
      this.stderr = (this.stderr + d.toString()).slice(-8000);
    });
    attachLineReader(child.stdout, (line) => this.handleLine(line));
    child.stdin.on("error", () => {});

    return new Promise((resolve, reject) => {
      let settled = false;
      child.once("error", (err) => {
        this.exitError = new Error(`pi konnte nicht gestartet werden (${command}): ${err.message}`);
        this.rejectAll(this.exitError);
        if (!settled) {
          settled = true;
          reject(this.exitError);
        }
      });
      child.once("exit", (code, signal) => {
        this.exitError = new Error(`pi beendet (code ${code ?? "–"}${signal ? `, ${signal}` : ""})${this.stderr ? `: ${this.stderr.trim().slice(-500)}` : ""}`);
        this.rejectAll(this.exitError);
        for (const l of this.listeners) l({ type: "__exit" });
        if (!settled) {
          settled = true;
          reject(this.exitError);
        }
      });
      // pi ist bereit, sobald es auf ein Kommando antwortet
      this.send({ type: "get_state" }).then(
        () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        },
        (err: Error) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        },
      );
    });
  }

  onEvent(listener: (event: Json) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(command: Json): Promise<Json> {
    if (this.exitError) return Promise.reject(this.exitError);
    const child = this.child;
    if (!child) return Promise.reject(new Error("pi läuft nicht"));
    const id = `b${++this.nextId}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    });
  }

  async request(command: Json): Promise<unknown> {
    const response = await this.send(command);
    if (response.success === false) throw new Error(String(response.error ?? `${String(command.type)} fehlgeschlagen`));
    return response.data;
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 5000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.end();
      child.kill("SIGTERM");
    });
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let record: Json;
    try {
      record = JSON.parse(line) as Json;
    } catch {
      return;
    }
    if (record.type === "response" && typeof record.id === "string") {
      const p = this.pending.get(record.id);
      if (p) {
        this.pending.delete(record.id);
        p.resolve(record);
      }
      return;
    }
    if (record.type === "extension_ui_request") {
      this.handleUiRequest(record);
      return;
    }
    for (const l of this.listeners) l(record);
  }

  private handleUiRequest(record: Json): void {
    const method = String(record.method);
    if (!["select", "confirm", "input", "editor"].includes(method)) return; // notify, setStatus … ignorieren
    const id = String(record.id);
    const request: UiRequest = {
      id,
      method: method as UiRequest["method"],
      title: String(record.title ?? "Frage von pi"),
      ...(typeof record.message === "string" ? { message: record.message } : {}),
      ...(Array.isArray(record.options) ? { options: record.options.map(String) } : {}),
      ...(typeof record.placeholder === "string" ? { placeholder: record.placeholder } : {}),
      ...(typeof record.prefill === "string" ? { prefill: record.prefill } : {}),
    };
    const reply = (payload: Record<string, unknown>) => {
      this.child?.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id, ...payload })}\n`);
    };
    if (!this.onUiRequest) {
      reply({ cancelled: true });
      return;
    }
    this.onUiRequest(request).then(reply, () => reply({ cancelled: true }));
  }

  private rejectAll(err: Error): void {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}

function toolSummary(name: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  const main = a.command ?? a.path ?? a.file_path ?? a.pattern ?? a.url;
  return typeof main === "string" ? `${name}  ${main.split("\n")[0]}` : name;
}

function resultText(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] } | undefined)?.content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => c.type === "text" && c.text).map((c) => c.text).join("\n");
}

/** Eine pi-Session für einen Agent- oder Prompt-Knoten (bzw. einen ganzen Thread) */
export class PiSession implements LlmSession {
  private readonly proc: PiRpcProcess;
  private readonly options: LlmSessionOptions;
  private running = false;
  sessionFile: string | undefined;
  resumed = false;

  private constructor(proc: PiRpcProcess, options: LlmSessionOptions) {
    this.proc = proc;
    this.options = options;
  }

  static async open(options: LlmSessionOptions, sessionDir: string, command?: string): Promise<PiSession> {
    const resume = options.resumeSessionFile && existsSync(options.resumeSessionFile) ? options.resumeSessionFile : undefined;
    const args = ["--session-dir", sessionDir, "--name", options.sessionName];
    if (resume) args.push("--session", resume);
    if (options.kind === "prompt") args.push("--no-tools");
    if (options.provider) args.push("--provider", options.provider);
    if (options.model) args.push("--model", options.model);
    if (options.thinking) args.push("--thinking", options.thinking);
    if (options.resourceArgs) args.push(...options.resourceArgs);
    const proc = new PiRpcProcess({ cwd: options.cwd, args, ...(options.env ? { env: options.env } : {}), ...(command ? { command } : {}) });
    proc.onUiRequest = async (req) => ({ ...(await options.onUiRequest(req)) });
    await proc.start();
    const session = new PiSession(proc, options);
    proc.onEvent((event) => session.handleEvent(event));
    try {
      const state = (await proc.request({ type: "get_state" })) as { sessionFile?: string } | undefined;
      if (typeof state?.sessionFile === "string") session.sessionFile = state.sessionFile;
    } catch {
      // ohne Session-Datei lässt sich der Thread nur nicht fortsetzen
    }
    session.resumed = resume !== undefined && session.sessionFile !== undefined;
    return session;
  }

  private handleEvent(event: Json): void {
    const log = this.options.onLog;
    switch (event.type) {
      case "message_update": {
        const e = event.assistantMessageEvent as Json | undefined;
        if (e?.type === "text_delta" && typeof e.delta === "string") log({ kind: "text", text: e.delta, append: true });
        else if (e?.type === "thinking_delta" && typeof e.delta === "string") log({ kind: "thinking", text: e.delta, append: true });
        else if (e?.type === "text_start") log({ kind: "text", text: "" });
        break;
      }
      case "tool_execution_start":
        log({ kind: "tool", text: toolSummary(String(event.toolName), event.args) });
        break;
      case "tool_execution_end": {
        const text = resultText(event.result).split("\n").filter(Boolean);
        const tail = text.length > 3 ? [...text.slice(0, 2), `… (${text.length} Zeilen)`] : text;
        log({ kind: "tool_end", text: `${event.isError ? "✗" : "✓"} ${tail.join(" ⏎ ").slice(0, 300)}` });
        break;
      }
      case "auto_retry_start":
      case "compaction_start":
        log({ kind: "info", text: String(event.type).replace(/_/g, " ") });
        break;
    }
  }

  async prompt(text: string): Promise<LlmResult> {
    if (this.running) throw new Error("Session ist schon beschäftigt");
    this.running = true;
    try {
      const settled = new Promise<{ aborted: boolean }>((resolve, reject) => {
        const off = this.proc.onEvent((event) => {
          if (event.type === "agent_settled") {
            off();
            resolve({ aborted: event.aborted === true });
          } else if (event.type === "__exit") {
            off();
            reject(new Error("pi wurde während der Stage beendet"));
          }
        });
      });
      const data = (await this.proc.request({ type: "prompt", message: text })) as { disposition?: string } | undefined;
      if (data?.disposition === "handled") return { text: "", aborted: false };
      const { aborted } = await settled;
      const last = (await this.proc.request({ type: "get_last_assistant_text" }).catch(() => null)) as
        | { text?: string | null }
        | string
        | null;
      const lastText = typeof last === "string" ? last : (last?.text ?? "");
      await this.refreshStats();
      return { text: lastText ?? "", aborted };
    } finally {
      this.running = false;
    }
  }

  private async refreshStats(): Promise<void> {
    try {
      const stats = (await this.proc.request({ type: "get_session_stats" })) as {
        tokens?: { total?: number };
        cost?: number;
      };
      const s: RunStats = { tokens: stats.tokens?.total ?? 0, cost: stats.cost ?? 0 };
      this.options.onStats(s);
    } catch {
      // Statistik ist optional
    }
  }

  async steer(text: string): Promise<void> {
    await this.proc.request({ type: "steer", message: text });
  }

  async followUp(text: string): Promise<void> {
    await this.proc.request({ type: "follow_up", message: text });
  }

  async abort(): Promise<void> {
    await this.proc.request({ type: "abort" }).catch(() => {});
  }

  async close(): Promise<void> {
    await this.proc.stop();
  }
}
