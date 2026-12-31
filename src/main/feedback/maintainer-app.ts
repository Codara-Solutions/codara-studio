// The maintainer sign-in in the running app: the keyring, feedback.json and
// the person's own browser. The rules are in maintainer.ts.

import { shell } from "electron";
import { keyring } from "./admin-token";
import { createMaintainer } from "./maintainer";
import { feedbackStore } from "./service";

export const maintainer = createMaintainer({
  store: {
    read: () => feedbackStore().read(),
    update: (patch) => feedbackStore().update(patch),
  },
  keyring,
  openExternal: (url) => shell.openExternal(url),
});
