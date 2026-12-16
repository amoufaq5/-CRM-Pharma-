import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";

/**
 * The native shell's plugins, as far as this app uses them (ADR-0006).
 *
 * Declared here rather than imported from each plugin's package, so the web bundle carries one
 * small dependency (`@capacitor/core`) and none of the plugins' web fallbacks: in a browser every
 * one of these is unavailable and the app takes its web path instead. The NATIVE half of each
 * plugin is in `apps/mobile`, which is what registers it under these names.
 *
 * Only the members this app calls are declared — a narrower surface is a smaller promise.
 */

export function isNative(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export function nativePlatform(): "ios" | "android" | null {
  const p = isNative() ? Capacitor.getPlatform() : "web";
  return p === "ios" || p === "android" ? p : null;
}

export interface AppPlugin {
  addListener(event: "appUrlOpen", fn: (e: { url: string }) => void): Promise<PluginListenerHandle>;
  addListener(event: "resume", fn: () => void): Promise<PluginListenerHandle>;
  getLaunchUrl(): Promise<{ url: string } | undefined>;
}

export interface BrowserPlugin {
  open(opts: { url: string; presentationStyle?: "fullscreen" | "popover" }): Promise<void>;
  close(): Promise<void>;
}

export type PushPermission = "prompt" | "prompt-with-rationale" | "granted" | "denied";

export interface PushNotificationsPlugin {
  checkPermissions(): Promise<{ receive: PushPermission }>;
  requestPermissions(): Promise<{ receive: PushPermission }>;
  register(): Promise<void>;
  unregister(): Promise<void>;
  addListener(event: "registration", fn: (token: { value: string }) => void): Promise<PluginListenerHandle>;
  addListener(event: "registrationError", fn: (err: { error: string }) => void): Promise<PluginListenerHandle>;
  addListener(
    event: "pushNotificationActionPerformed",
    fn: (action: { notification: { data?: Record<string, unknown> } }) => void,
  ): Promise<PluginListenerHandle>;
  createChannel?(channel: { id: string; name: string; importance?: number; visibility?: number }): Promise<void>;
}

/** `takePhoto` (the non-deprecated call): the photo comes back as a URL the WebView can fetch. */
export interface CameraMediaResult {
  readonly webPath?: string;
  readonly uri?: string;
}

export interface CameraPlugin {
  takePhoto(opts: {
    quality?: number;
    targetWidth?: number;
    correctOrientation?: boolean;
    /** 0 = JPEG. */
    encodingType?: 0 | 1;
    saveToGallery?: boolean;
  }): Promise<CameraMediaResult>;
}

export const App = registerPlugin<AppPlugin>("App");
export const Browser = registerPlugin<BrowserPlugin>("Browser");
export const PushNotifications = registerPlugin<PushNotificationsPlugin>("PushNotifications");
export const Camera = registerPlugin<CameraPlugin>("Camera");
