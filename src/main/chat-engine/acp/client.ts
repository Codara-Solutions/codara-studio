import type { AgentMachine } from "../machine";
import { AgentNotRunningError, AgentProcess, type AgentCommand } from "./agent-process";

/** The agent answered, and refused. What was asked did not happen. */
export class AcpRequestError extends Error {
  constructor(readonly method: string, readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

/** Written, never answered: the process ended or stayed silent. */
export class AcpUnansweredError extends Error {}

export type AcpRequestId = string | number;

export interface AcpHandlers {
  notification(method: string, params: Record<string, unknown>): void;
  /** Must end in reply() or refuse(). */
  request(id: AcpRequestId, method: string, params: Record<string, unknown>): void;
  exit(info: { code: number | null; signal: NodeJS.Signals | null }): void;
  log(message: string): void;
}

interface Pending {
  method: string;
  settle(error: Error | null, result: unknown): void;
  timer?: NodeJS.Timeout;
}

const REQUEST_TIMEOUT_MS = 120_000;
const METHOD_NOT_FOUND = -32601;

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** JSON-RPC 2.0 with an Agent Client Protocol agent over its stdio. */
export class AcpClient {
  readonly process: AgentProcess;
  private readonly pending = new Map<AcpRequestId, Pending>();
  private nextId = 1;

  constructor(command: AgentCommand, options: { cwd: string; env: NodeJS.ProcessEnv; machine?: AgentMachine }, private readonly handlers: AcpHandlers) {
    this.process = new AgentProcess(command, options, {
      message: (value) => this.receive(value),
      exit: (info) => {
        for (const id of [...this.pending.keys()]) {
          this.settle(id, new AcpUnansweredError(`The agent stopped before it answered ${this.pending.get(id)!.method}.`));
        }
        handlers.exit(info);
      },
      log: handlers.log,
    });
  }

  /**
   * `settled` runs inside the read of the answer, before the next line is
   * read. A promise would run after every line that arrived with it, and mix
   * a turn's end with what follows it.
   */
  call(method: string, params: unknown, settled: (error: Error | null, result: unknown) => void, timeoutMs?: number): void {
    const id = this.nextId++;
    const pending: Pending = { method, settle: settled };
    if (timeoutMs) {
      pending.timer = setTimeout(() => this.settle(id, new AcpUnansweredError(`The agent did not answer ${method} in time.`)), timeoutMs);
    }
    this.pending.set(id, pending);
    try {
      this.process.write({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      this.settle(id, error as Error);
    }
  }

  request<T = Record<string, unknown>>(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    return new Promise((resolve, reject) => {
      this.call(method, params, (error, result) => error ? reject(error) : resolve(record(result) as T), timeoutMs);
    });
  }

  notify(method: string, params: unknown): void {
    this.process.write({ jsonrpc: "2.0", method, params });
  }

  reply(id: AcpRequestId, result: unknown): void {
    this.process.write({ jsonrpc: "2.0", id, result });
  }

  refuse(id: AcpRequestId, code: number, message: string): void {
    this.process.write({ jsonrpc: "2.0", id, error: { code, message } });
  }

  private settle(id: AcpRequestId, error: Error | null, result?: unknown): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.settle(error, result);
  }

  private receive(message: Record<string, unknown>): void {
    const { id, method } = message;
    const known = typeof id === "string" || typeof id === "number";
    if (typeof method === "string") {
      if (!known) return this.handlers.notification(method, record(message.params));
      try {
        this.handlers.request(id, method, record(message.params));
      } catch (error) {
        // An unanswered request leaves the agent waiting for good.
        if (!(error instanceof AgentNotRunningError)) this.refuse(id, -32603, "The client could not handle this request.");
        throw error;
      }
      return;
    }
    if (!known) return;
    if (message.error !== undefined && message.error !== null) {
      const { code, message: text, data } = record(message.error);
      const method = this.pending.get(id)?.method ?? "";
      this.settle(id, new AcpRequestError(method, typeof code === "number" ? code : 0, typeof text === "string" ? text : "The agent refused.", data));
    } else this.settle(id, null, message.result);
  }

  refuseUnknown(id: AcpRequestId): void {
    this.refuse(id, METHOD_NOT_FOUND, "Method not found");
  }
}
