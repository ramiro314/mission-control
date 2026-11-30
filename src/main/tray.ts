// Menu-bar presence. The tray shows a live one-line session summary and a menu of
// app-level actions. Counts come from polling the daemon's /api/report (the same
// projection the Roundup panel uses) - simple and robust; sub-second latency
// isn't needed for a status glance.

import { Tray, Menu, nativeImage, app } from "electron";
import type { MenuItemConstructorOptions } from "electron";
import { existsSync } from "node:fs";
import { BASE_URL } from "@shared/harness-runtime.mjs";
import { trayIcon } from "./platform-icons.ts";
import { startAtLogin } from "./login-item.ts";

import { join } from "node:path";
import { hotkeySpeechJob } from "./voice-hotkey-tap.ts";
import { voiceTray, type TrayVoiceState } from "./voice-tray.ts";

interface ReportCounts {
  needsYou: number;
  working: number;
  idle: number;
  backlog: number;
}

export interface TrayHandlers {
  setMuted: (muted: boolean) => Promise<boolean>;
  onRecentlyHeard: () => void;
  onOpen: () => void;
  onCheckForUpdates: () => void;
  onInstallIntegrations: () => void;
  onRemoveIntegrations: () => void;
  onQuit: () => void;
}

let presentation: ReturnType<typeof voiceTray> = null;
let menu: Menu | null = null;
let muteConfirmation: NodeJS.Timeout | undefined;
let muteError = "";
let stopErrorJob: string | undefined;
let updateImage: ((image: string | undefined) => void) | null = null;
let refreshMenu: (() => void) | null = null;

export function showVoiceMuteError(message: string, speechJob?: string): void {
  if (!presentation) return;
  stopErrorJob = speechJob;
  muteError = message;
  refreshMenu?.();
  if (menu) tray?.popUpContextMenu(menu);
}

export function setTrayVoice(state: TrayVoiceState): void {
  const next = voiceTray(state.mode, state.muted ?? state.mode === "muted", state.pushToTalkSession);
  const stopExpired = !!stopErrorJob && stopErrorJob !== hotkeySpeechJob(state);
  if (next?.nextMuted !== presentation?.nextMuted || next?.action !== presentation?.action) {
    clearTimeout(muteConfirmation);
    muteConfirmation = undefined;
    muteError = "";
  }
  if (stopExpired) {
    muteError = "";
    stopErrorJob = undefined;
  }
  if (presentation?.image !== next?.image) updateImage?.(next?.image);
  if (!stopExpired && presentation?.status === next?.status && presentation?.action === next?.action) return;
  presentation = next;
  refreshMenu?.();
}

let tray: Tray | null = null;
let poll: ReturnType<typeof setInterval> | null = null;
let last: ReportCounts = { needsYou: 0, working: 0, idle: 0, backlog: 0 };
let buildDir = "";
let voiceDir = "";
let voiceImage: string | undefined;
let shownIcon = "";

/** A voice mode's image while it shows one, otherwise this platform's (possibly badged) icon. */
function currentIcon(): { path: string; template: boolean } {
  if (voiceImage) return { path: join(voiceDir, voiceImage), template: true };
  return trayIcon(process.platform, buildDir, last.needsYou);
}

function showIcon(): void {
  if (!tray) return;
  const icon = currentIcon();
  if (icon.path === shownIcon) return;
  tray.setImage(trayImage(icon.path, icon.template));
  shownIcon = icon.path;
}

export function voiceTrayBounds() { return tray?.getBounds(); }

function trayImage(iconPath: string, template: boolean): Electron.NativeImage {
  if (iconPath && existsSync(iconPath)) {
    const img = nativeImage.createFromPath(iconPath);
    if (!img.isEmpty()) {
      if (template) img.setTemplateImage(true); // recolors for light/dark menu bars
      return img;
    }
  }
  return nativeImage.createEmpty();
}

function summary(c: ReportCounts): string {
  return `${c.needsYou} need you · ${c.working} working · ${c.idle} idle`;
}

async function requestMute(handlers: TrayHandlers, muted: boolean): Promise<void> {
  if (muteConfirmation || presentation?.nextMuted !== muted) return;
  // The POST can succeed before the state event arrives. Keep both click paths
  // disabled until the published mute bit changes, or offer retry after a missed event.
  const deadline = setTimeout(failed, 5000);
  muteConfirmation = deadline;
  muteError = "";
  render(handlers);
  if (!await handlers.setMuted(muted)) failed();

  function failed() {
    if (muteConfirmation !== deadline) return;
    clearTimeout(deadline);
    muteConfirmation = undefined;
    showVoiceMuteError(`${muted ? "Mute" : "Unmute"} not confirmed. Try again.`);
  }
}

function render(handlers: TrayHandlers): void {
  if (!tray) return;
  const c = last;
  tray.setToolTip(`Mission Control - ${summary(c)}`);
  // A short title next to the icon draws the eye when something needs you. It is
  // macOS-only, so elsewhere the icon itself swaps to a badged image.
  tray.setTitle(c.needsYou > 0 ? ` ${c.needsYou}` : "");
  showIcon();

  const login = startAtLogin(process.platform, {
    get: () => app.getLoginItemSettings().openAtLogin,
    set: (openAtLogin) => app.setLoginItemSettings({ openAtLogin }),
  });
  const template: MenuItemConstructorOptions[] = [
    { label: `Mission Control`, enabled: false },
    { label: summary(c), enabled: false },
    { type: "separator" },
    { label: "Open Dashboard", click: () => handlers.onOpen() },
    { label: "Check for Updates…", click: () => handlers.onCheckForUpdates() },
    { type: "separator" },
    {
      label: "Start at login",
      type: "checkbox",
      checked: login.checked,
      enabled: login.enabled,
      click: (item) => {
        try {
          login.set(item.checked);
        } catch (error) {
          console.error("[mission-control] could not change Start at login:", error);
        }
        // Show what is on disk now, whether or not the change took.
        render(handlers);
      },
    },
    ...(login.hint ? [{ label: login.hint, enabled: false }] : []),
    { label: "Install Claude integrations…", click: () => handlers.onInstallIntegrations() },
    { label: "Remove Claude integrations", click: () => handlers.onRemoveIntegrations() },
    { type: "separator" },
    { label: "Quit Mission Control", click: () => handlers.onQuit() },
  ];
  if (presentation) {
    const { status, action, nextMuted } = presentation;
    template.splice(3, 0,
      { label: status, enabled: false },
      ...(muteError ? [{ label: muteError, enabled: false }] : []),
      ...(action ? [{ label: action, enabled: !muteConfirmation, click: () => void requestMute(handlers, nextMuted) }] : []),
      { label: "Recently Heard", click: handlers.onRecentlyHeard },
      { type: "separator" },
    );
  }
  menu = Menu.buildFromTemplate(template);
  tray.setContextMenu(presentation ? null : menu);
}

async function refresh(handlers: TrayHandlers): Promise<void> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1500);
    const res = await fetch(`${BASE_URL}/api/report`, { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return;
    const report = (await res.json()) as { counts?: Partial<ReportCounts> };
    const c = report.counts ?? {};
    last = {
      needsYou: c.needsYou ?? 0,
      working: c.working ?? 0,
      idle: c.idle ?? 0,
      backlog: c.backlog ?? 0,
    };
    render(handlers);
  } catch {
    /* daemon momentarily unreachable - keep the last summary */
  }
}

/**
 * `dir` holds the images `scripts/gen-icons.mjs` generates; `voiceImageDir` holds the voice
 * mode images, which replace the platform icon while a voice mode shows one.
 */
export function createTray(dir: string, voiceImageDir: string, handlers: TrayHandlers): Tray {
  buildDir = dir;
  voiceDir = voiceImageDir;
  const icon = currentIcon();
  tray = new Tray(trayImage(icon.path, icon.template));
  shownIcon = icon.path;
  updateImage = image => {
    voiceImage = image;
    showIcon();
  };
  refreshMenu = () => render(handlers);
  tray.on("click", () => {
    if (presentation?.action) void requestMute(handlers, presentation.nextMuted);
    else handlers.onOpen();
  });
  tray.on("right-click", () => {
    if (presentation && menu) tray?.popUpContextMenu(menu);
  });
  render(handlers);
  void refresh(handlers);
  poll = setInterval(() => void refresh(handlers), 3000);
  return tray;
}

export function destroyTray(): void {
  if (poll) clearInterval(poll);
  poll = null;
  menu = null;
  clearTimeout(muteConfirmation);
  muteConfirmation = undefined;
  muteError = "";
  stopErrorJob = undefined;
  presentation = null;
  updateImage = refreshMenu = null;
  voiceImage = undefined;
  tray?.destroy();
  tray = null;
  shownIcon = "";
}
