"use strict";
// Electron app for test-cdp-crashed-page: sends the guarded commands to a
// page whose renderer is gone, then to the same page after a reload.

const { app, BrowserWindow, crashReporter } = require("electron");
app.setPath("userData", process.env.CRASHED_PAGE_USER_DATA);
// A crash here is a test result, not something to show the user a dialog for.
crashReporter.start({ uploadToServer: false, ignoreSystemCrashHandler: true });
const { sendCdpCommand } = require(process.env.CRASHED_PAGE_GUARD);

const COMMANDS = [
  ["Emulation.setDeviceMetricsOverride", { width: 500, height: 700, deviceScaleFactor: 1, mobile: false }],
  ["Emulation.setVisibleSize", { width: 500, height: 700 }],
  ["Input.synthesizeScrollGesture", { x: 5, y: 5, yDistance: -50 }],
];

app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
  app.dock?.hide();
  const window = new BrowserWindow({ show: false, focusable: false });
  const contents = window.webContents;
  await contents.loadURL("data:text/html,<p>page");
  contents.debugger.attach("1.3");
  const gone = new Promise((resolve) => contents.once("render-process-gone", resolve));
  contents.forcefullyCrashRenderer();
  await gone;
  const crashed = [];
  for (const [method, params] of COMMANDS) {
    crashed.push(await sendCdpCommand(contents, method, params).then(() => "sent", (error) => error.message));
  }
  await contents.loadURL("data:text/html,<p>again");
  await sendCdpCommand(contents, ...COMMANDS[0]);
  const width = await contents.executeJavaScript("innerWidth");
  process.stdout.write(`RESULT ${JSON.stringify({ crashed, width })}\n`);
  window.destroy();
  app.quit();
}).catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  app.exit(1);
});
