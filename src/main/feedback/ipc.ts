// IPC of Send feedback (window.spark.feedback, src/preload/areas/feedback.ts).
// Every channel goes through the trusted-sender `handle`. The service code
// loads on first use, so feedback costs the startup bundle only these lines.

import type {
  FeedbackAdminTokenState,
  FeedbackAsk,
  FeedbackInfo,
  FeedbackSendResult,
  MaintainerDone,
  MaintainerPage,
  MaintainerSignIn,
  MaintainerState,
} from "@shared/feedback";
import type { IpcHandle } from "../ipc";

export function registerFeedbackIpc(handle: IpcHandle): void {
  handle("feedback:info", async (): Promise<FeedbackInfo> => (await import("./service")).feedbackInfo());
  handle("feedback:send", async (_event, raw: unknown): Promise<FeedbackSendResult> => {
    const service = await import("./service");
    const draft = service.feedbackDraftOf(raw);
    if (!draft) return { ok: false, error: "invalid", message: "Choose Bug, Idea or Other and write a message." };
    return service.sendStudioFeedback(draft, "user");
  });
  // An agent's report waits on the person's click here (agent-tool.ts).
  handle("feedback:pending", async (): Promise<FeedbackAsk[]> => (await import("./asks")).feedbackAsks().list());
  handle("feedback:answer", async (_event, raw: unknown): Promise<boolean> => {
    const value = raw as { id?: unknown; answer?: unknown } | null;
    if (!value || typeof value.id !== "string" || (value.answer !== "yes" && value.answer !== "no")) return false;
    return (await import("./asks")).feedbackAsks().answer(value.id, value.answer);
  });
  // The admin token goes in and never comes back out: only its state does.
  handle("feedback:adminTokenState", async (): Promise<FeedbackAdminTokenState> => (await import("./admin-token")).feedbackAdminTokenState());
  handle("feedback:adminTokenSave", async (_event, raw: unknown) => (await import("./admin-token")).saveFeedbackAdminToken(raw));
  handle("feedback:adminTokenRemove", async (): Promise<FeedbackAdminTokenState> => (await import("./admin-token")).removeFeedbackAdminToken());
  // Reports from users (maintainer.ts). The session token stays in main.
  const maintainer = async () => (await import("./maintainer-app")).maintainer;
  handle("feedback:maintainerState", async (): Promise<MaintainerState> => (await maintainer()).state());
  handle("feedback:maintainerSignIn", async (): Promise<MaintainerSignIn> => (await maintainer()).signIn());
  handle("feedback:maintainerCancel", async (): Promise<void> => (await maintainer()).cancelSignIn());
  handle("feedback:maintainerSignOut", async (): Promise<void> => (await maintainer()).signOut());
  handle("feedback:maintainerReports", async (_event, raw: unknown): Promise<MaintainerPage> => {
    const query = raw as { status?: unknown; cursor?: unknown } | null;
    const cursor = typeof query?.cursor === "string" ? query.cursor : null;
    return (await maintainer()).reports(query?.status === "done" ? "done" : "open", cursor);
  });
  handle("feedback:maintainerDone", async (_event, raw: unknown): Promise<MaintainerDone> => {
    const ids = Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
    return (await maintainer()).markDone(ids);
  });
}
