/**
 * The page inside the boady APK (src/android): install the native-backed Web Serial and
 * File System Access shims before the hardware layer starts, and pass app events on.
 */
import { androidBridge, isAndroidApp } from "./bridge";
import { showSafDirectoryPicker } from "./safShim";
import { AndroidSerial } from "./serialShim";

export { isAndroidApp };

/** Returns true in the APK. Call before `new DeviceManager()` (it reads the capabilities). */
export function installAndroid(): boolean {
  const b = androidBridge();
  if (!b) return false;
  Object.defineProperty(navigator, "serial", { value: new AndroidSerial(b), configurable: true });
  (window as any).showDirectoryPicker = showSafDirectoryPicker;
  return true;
}

/**
 * The launcher dot (spec「对话角标」in the APK): a notification when a turn ends or an approval
 * waits while boady is in the background. In the foreground the tab badge is enough.
 */
export function notifyInBackground(kind: "turn_end" | "approval"): void {
  const b = androidBridge();
  if (!b || typeof document === "undefined" || document.visibilityState !== "hidden") return;
  void b.call("app.notify", { kind }).catch(() => {});
}

export function openTerminalApp(): void {
  void androidBridge()?.call("app.openTerminal").catch(() => {});
}

export function openBatterySettings(): void {
  void androidBridge()?.call("app.batterySettings").catch(() => {});
}
