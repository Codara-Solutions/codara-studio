export interface NotebookSessionRequest {
  path: string;
  session: string;
}

export interface NotebookRunRequest extends NotebookSessionRequest {
  code: string;
}

export interface NotebookRunResult {
  outputs: unknown[];
  executionCount: number;
  failed: boolean;
  elapsedMs?: number;
}
