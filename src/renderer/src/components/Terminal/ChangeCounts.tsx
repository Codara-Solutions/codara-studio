import type { PaneChatFile } from "@shared/pane-chat-files";

export default function ChangeCounts({ files }: { files: PaneChatFile[] }) {
  if (files.some(file => file.added == null || file.removed == null)) return null;
  return <span className="chat-change-count" title="Lines added and removed across recorded edits">
    <span>+{files.reduce((sum, file) => sum + file.added!, 0)}</span>
    <span>−{files.reduce((sum, file) => sum + file.removed!, 0)}</span>
  </span>;
}
