/** Metadata only. File contents stay with the local checkpoint tool. */
export interface DiscardCheckpoint {
  id: string;
  createdAt: number;
  files: string[];
  restorable: boolean;
}
