import { useSyncExternalStore } from "react";
import type { DeviceManager } from "./device";

/** Re-renders the component whenever the DeviceManager's state changes. */
export function useDevice(dm: DeviceManager): DeviceManager {
  useSyncExternalStore(dm.subscribe, dm.getVersion);
  return dm;
}
