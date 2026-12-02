"use client";

import { integrationsApi, projectsApi } from "@/lib/api";
import { getActiveMockDatabaseWorkspaceId } from "@/lib/api/mock-persistence";
import {
  GOOGLE_CALENDAR_LIST_SCOPE,
  GOOGLE_CALENDAR_SCOPE,
  GOOGLE_CALENDAR_SCOPES,
  GoogleAuthError,
  googleTokenOmitsScope,
  preloadGoogleIdentity,
  readGoogleToken,
  requestGoogleToken,
  revokeGoogleToken,
  writeGoogleToken,
  type GoogleStoredToken
} from "@/lib/integrations/google-auth";
import {
  readGoogleSignInSettings,
  readGoogleSignInTokenRelaxed,
  resolveGoogleClientId
} from "@/lib/integrations/google-signin";

import {
  forgetGoogleDriveAccessToken,
  isGoogleDriveConnected,
  readGoogleDriveSettings
} from "@/lib/storage/google-drive/google-drive-client";

// Shared Google Identity Services plumbing lives in google-auth.ts; these
// re-exports keep the Calendar card and auto-sync component unchanged.
export { preloadGoogleIdentity, GoogleAuthError as GoogleCalendarAuthError };
import type { Project } from "@/lib/types";
import { projectPath, withBasePath } from "@/lib/utils/app-routes";
import { isWorkspaceSyncConflictError } from "@/lib/storage/workspace-write-guard";

/**
 * Google Calendar direct push.
 *
 * Runs entirely in the browser: Google Identity Services hands us a short-lived
 * access token, and we write one all-day date range per project into a dedicated
 * secondary calendar. Each event ID is derived from the workspace and project
 * IDs. The workspace database stores the calendar binding so devices share it.
 */

export { GOOGLE_CALENDAR_SCOPE };
const CALENDAR_API = "https://www.googleapis.com/calendar/v3";
const CALENDAR_SUMMARY = "Studio Map OS";
const MAX_EVENT_LABELS = 200;
const EVENT_LABEL_VERSION_QUERY = "eventLabelVersion=1";
const SETTINGS_KEY_PREFIX = "studio-map-os.google-calendar:";
const TOKEN_KEY_PREFIX = "studio-map-os.google-calendar-token:";
export const GOOGLE_CALENDAR_STATUS_EVENT = "smos:google-calendar-status";
export const DATABASE_PERSISTED_EVENT = "smos:database-persisted";

export type GoogleCalendarSettings = {
  clientId: string;
  /** Device-local mirror of the workspace binding, kept so sync checks stay synchronous. */
  calendarId: string;
  connectedAt: string;
  /** Set once Google has granted consent on this device, so later prompts skip the consent screen. */
  consentGranted: boolean;
  autoSync: boolean;
  lastSyncAt: string;
  /** Event id → content hash of what was last written, used for incremental sync. */
  syncedEvents: Record<string, string>;
  /** The bound calendar has been reconciled with the one-event-per-project model. */
  projectEventsMigrated: boolean;
  /** The user turned Calendar push off; Google sign-in must not turn it back on. */
  pushDisabled: boolean;
};

export type GoogleCalendarSyncState = "idle" | "syncing" | "synced" | "reconnect" | "error";

export type GoogleCalendarStatus = {
  state: GoogleCalendarSyncState;
  message?: string;
  eventCount?: number;
  failedCount?: number;
};

type StoredToken = GoogleStoredToken;

const canUseBrowser = () => typeof window !== "undefined";

const defaultSettings = (): GoogleCalendarSettings => ({
  clientId: process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID ?? "",
  calendarId: "",
  connectedAt: "",
  consentGranted: false,
  autoSync: true,
  lastSyncAt: "",
  syncedEvents: {},
  projectEventsMigrated: false,
  pushDisabled: false
});

const settingsKey = (workspaceId: string) => `${SETTINGS_KEY_PREFIX}${workspaceId}`;
const tokenKey = (workspaceId: string) => `${TOKEN_KEY_PREFIX}${workspaceId}`;

export const readGoogleCalendarSettings = (workspaceId: string): GoogleCalendarSettings => {
  const fallback = defaultSettings();
  if (!canUseBrowser()) {
    return fallback;
  }

  try {
    const raw = window.localStorage.getItem(settingsKey(workspaceId));
    if (!raw) {
      return fallback;
    }
    const parsed = JSON.parse(raw) as Partial<GoogleCalendarSettings>;
    return {
      clientId: typeof parsed.clientId === "string" && parsed.clientId ? parsed.clientId : fallback.clientId,
      calendarId: typeof parsed.calendarId === "string" ? parsed.calendarId : "",
      connectedAt: typeof parsed.connectedAt === "string" ? parsed.connectedAt : "",
      consentGranted: parsed.consentGranted === true,
      autoSync: parsed.autoSync !== false,
      lastSyncAt: typeof parsed.lastSyncAt === "string" ? parsed.lastSyncAt : "",
      syncedEvents:
        parsed.syncedEvents && typeof parsed.syncedEvents === "object"
          ? Object.fromEntries(
              Object.entries(parsed.syncedEvents).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string"
              )
            )
          : {},
      projectEventsMigrated: parsed.projectEventsMigrated === true,
      pushDisabled: parsed.pushDisabled === true
    };
  } catch {
    return fallback;
  }
};

export const writeGoogleCalendarSettings = (
  workspaceId: string,
  patch: Partial<GoogleCalendarSettings>
): GoogleCalendarSettings => {
  const next = { ...readGoogleCalendarSettings(workspaceId), ...patch };
  if (canUseBrowser()) {
    window.localStorage.setItem(settingsKey(workspaceId), JSON.stringify(next));
  }
  return next;
};

export const isGoogleCalendarConnected = (settings: GoogleCalendarSettings) =>
  Boolean(settings.clientId && settings.calendarId && settings.connectedAt);

const readToken = (workspaceId: string): StoredToken | null => readGoogleToken(tokenKey(workspaceId));

const writeToken = (workspaceId: string, token: StoredToken | null) =>
  writeGoogleToken(tokenKey(workspaceId), token);

/** True while a usable token is cached, i.e. auto-sync can run without any popup. */
export const hasGoogleAccessToken = (workspaceId: string) => readToken(workspaceId) !== null;

/**
 * Returns a usable access token for the Calendar scope.
 *
 * `silent` never opens Google UI: it returns the cached token or rejects with
 * `interactive = true` so callers can ask for a click. `interactive` reuses a
 * cached token when there is one and otherwise opens Google's popup — only the
 * very first connection shows the full consent screen.
 */
export const requestGoogleAccessToken = async (
  workspaceId: string,
  clientId: string,
  mode: "interactive" | "silent",
  options: { ignoreCache?: boolean } = {}
): Promise<StoredToken> => {
  const settings = readGoogleCalendarSettings(workspaceId);
  return requestGoogleToken({
    storageKey: tokenKey(workspaceId),
    clientId,
    scope: GOOGLE_CALENDAR_SCOPES.join(" "),
    mode,
    ensureScopes: GOOGLE_CALENDAR_SCOPES,
    consentGranted: settings.consentGranted || Boolean(settings.connectedAt),
    ignoreCache: options.ignoreCache,
    allowStaleOnFailure: options.ignoreCache ? false : undefined,
    onGranted: () => {
      writeGoogleCalendarSettings(workspaceId, { consentGranted: true });
    }
  });
};

/**
 * Drops the Calendar token. The OAuth grant is shared with Google Drive
 * storage, so it is only revoked when Drive is not connected on this device.
 */
export const revokeGoogleAccessToken = async (workspaceId: string) => {
  const drive = readGoogleDriveSettings(workspaceId);
  const revokeGrant = !(
    isGoogleDriveConnected(drive) && drive.clientId === readGoogleCalendarSettings(workspaceId).clientId
  );
  await revokeGoogleToken(tokenKey(workspaceId), { revokeGrant });
  if (revokeGrant) {
    forgetGoogleDriveAccessToken(workspaceId);
  }
};

class GoogleCalendarApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason: string
  ) {
    super(message);
    this.name = "GoogleCalendarApiError";
  }
}

const RETRYABLE_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
  "backendError",
  "internalError"
]);

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

const apiFetch = async (token: string, path: string, init: RequestInit = {}, attempt = 0): Promise<unknown> => {
  const response = await fetch(`${CALENDAR_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {})
    }
  });
  if (!response.ok) {
    let detail = "";
    let reason = "";
    try {
      const body = (await response.json()) as {
        error?: { message?: string; errors?: { reason?: string }[]; status?: string };
      };
      detail = body.error?.message ?? "";
      reason = body.error?.errors?.[0]?.reason ?? body.error?.status ?? "";
    } catch {
      // Non-JSON error bodies carry nothing useful.
    }
    const retryable =
      response.status === 429 || response.status >= 500 || (response.status === 403 && RETRYABLE_REASONS.has(reason));
    // A failed create response may follow a successful insert. The next sync
    // checks Calendar for the resource before trying another create.
    if (retryable && init.method !== "POST" && attempt < 2) {
      await sleep(1_200 * (attempt + 1));
      return apiFetch(token, path, init, attempt + 1);
    }
    throw new GoogleCalendarApiError(
      detail || `Google Calendar request failed (${response.status})`,
      response.status,
      reason
    );
  }
  if (response.status === 204) {
    return null;
  }
  return (await response.json()) as unknown;
};

const canAccessCalendar = async (token: string, calendarId: string) => {
  try {
    await apiFetch(token, `/calendars/${encodeURIComponent(calendarId)}`);
    return true;
  } catch (error) {
    if (
      error instanceof GoogleCalendarApiError &&
      (error.status === 404 || error.status === 410 || (error.status === 403 && error.reason === "forbidden"))
    ) {
      return false;
    }
    throw error;
  }
};

type CalendarListEntry = {
  id: string;
  summary?: string;
  accessRole?: string;
  primary?: boolean;
  deleted?: boolean;
};

type CalendarListPage = { items?: CalendarListEntry[]; nextPageToken?: string };

const findGoogleCalendarByName = async (token: StoredToken) => {
  const consentRequired = () => new GoogleAuthError(
    "Reconnect Google Calendar and allow read-only access to your calendar list.",
    true
  );
  if (googleTokenOmitsScope(token, GOOGLE_CALENDAR_LIST_SCOPE)) {
    throw consentRequired();
  }

  const matchingCalendars: CalendarListEntry[] = [];
  const query = new URLSearchParams({
    maxResults: "250",
    showHidden: "true",
    fields: "nextPageToken,items(id,summary,accessRole,primary,deleted)"
  });
  do {
    let page: CalendarListPage;
    try {
      page = (await apiFetch(token.accessToken, `/users/me/calendarList?${query}`)) as CalendarListPage;
    } catch (error) {
      if (
        error instanceof GoogleCalendarApiError && error.status === 403 &&
        (error.reason === "insufficientPermissions" || error.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT")
      ) {
        throw consentRequired();
      }
      throw error;
    }
    matchingCalendars.push(...(page.items ?? []).filter((entry) =>
      entry.summary === CALENDAR_SUMMARY && !entry.deleted
    ));
    if (!page.nextPageToken) {
      break;
    }
    query.set("pageToken", page.nextPageToken);
  } while (true);

  // Use a stable choice across devices if the account already has duplicates.
  const candidateIds = matchingCalendars.filter((entry) =>
    !entry.primary && entry.id && (entry.accessRole === "owner" || entry.accessRole === "writer")
  ).map((entry) => entry.id).sort();
  for (const id of candidateIds) {
    if (await canAccessCalendar(token.accessToken, id)) {
      return id;
    }
  }
  if (matchingCalendars.length) {
    throw new Error(`Google Calendar already has a calendar named “${CALENDAR_SUMMARY}”, but SMOS cannot write to it.`);
  }
  return "";
};

const ensureGoogleCalendar = async (token: StoredToken, knownIds: string[]) => {
  for (const id of new Set(knownIds.filter(Boolean))) {
    if (await canAccessCalendar(token.accessToken, id)) {
      return id;
    }
  }

  const found = await findGoogleCalendarByName(token);
  if (found) {
    return found;
  }

  const created = (await apiFetch(token.accessToken, "/calendars", {
    method: "POST",
    body: JSON.stringify({ summary: CALENDAR_SUMMARY })
  })) as { id?: string };
  if (!created.id) {
    throw new Error("Google Calendar did not return a calendar id");
  }
  return created.id;
};

const isTransientCalendarFailure = (error: unknown) => {
  if (error instanceof GoogleAuthError) {
    return error.transient;
  }
  if (error instanceof TypeError) {
    return true;
  }
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && (status === 0 || status === 429 || status >= 500)) {
      return true;
    }
  }
  return error instanceof Error && /timed out|timeout|network|failed to fetch|offline/i.test(error.message);
};

/**
 * Resolves the calendar for this workspace + client: the synced workspace
 * binding wins, then a device-local ID, then a calendar found by name.
 */
const bindCalendar = async (workspaceId: string, clientId: string, token: StoredToken) => {
  const settings = readGoogleCalendarSettings(workspaceId);
  if (settings.pushDisabled) {
    return { calendarId: settings.calendarId, calendarChanged: false };
  }
  const link = await integrationsApi.getGoogleCalendarLink(clientId);
  const calendarId = await ensureGoogleCalendar(token, [link?.calendarId ?? "", settings.calendarId]);
  // The user may have turned push off while the calendar request was in flight.
  if (readGoogleCalendarSettings(workspaceId).pushDisabled) {
    return { calendarId: settings.calendarId, calendarChanged: false };
  }
  const connectedAt = link?.connectedAt || settings.connectedAt || new Date().toISOString();
  const calendarChanged = settings.calendarId !== calendarId;
  // The device binding is written before the workspace link. A timeout or a
  // storage conflict must not leave Calendar looking disconnected after the
  // calendar itself exists, and the saved id is reused instead of creating
  // another one.
  writeGoogleCalendarSettings(workspaceId, {
    calendarId,
    connectedAt,
    ...(calendarChanged ? { syncedEvents: {}, projectEventsMigrated: false } : {})
  });

  if (!link || link.calendarId !== calendarId) {
    try {
      await integrationsApi.setGoogleCalendarLink(clientId, { calendarId, connectedAt });
    } catch (error) {
      if (!isWorkspaceSyncConflictError(error) && !isTransientCalendarFailure(error)) {
        throw error;
      }
    }
  }
  return { calendarId, calendarChanged };
};

const bindingsInFlight = new Map<string, ReturnType<typeof bindCalendar>>();

const resolveCalendarBinding = (workspaceId: string, clientId: string, token: StoredToken) => {
  const key = `${workspaceId}:${clientId}`;
  const existing = bindingsInFlight.get(key);
  if (existing) {
    return existing;
  }
  const bind = () => bindCalendar(workspaceId, clientId, token);
  const withBrowserLock = async () => {
    if (typeof navigator !== "undefined" && navigator.locks) {
      return await navigator.locks.request("smos:google-calendar-binding", bind);
    }
    return bind();
  };
  const pending = withBrowserLock().finally(() => bindingsInFlight.delete(key));
  bindingsInFlight.set(key, pending);
  return pending;
};

type CalendarEventPayload = {
  id: string;
  summary: string;
  description: string;
  start: { date: string };
  end: { date: string };
  status: "confirmed";
  transparency: "transparent";
  eventLabelId?: string;
  extendedProperties: { private: { smosKey: string; smosWorkspaceId: string } };
};

type ProjectCalendarEvent = { event: CalendarEventPayload; color: string };

type CalendarEventLabel = { id: string; backgroundColor: string; name?: string };

const normalizeCalendarColor = (value: string | undefined) => {
  const color = value?.trim().toLowerCase() ?? "";
  if (/^#[0-9a-f]{6}$/.test(color)) {
    return color;
  }
  return /^#[0-9a-f]{3}$/.test(color) ? color.replace(/[0-9a-f]/g, (digit) => digit.repeat(2)) : "";
};

const ensureCalendarColorLabels = async (
  token: string,
  calendarPath: string,
  colors: ReadonlySet<string>,
  attempt = 0
): Promise<Map<string, string>> => {
  const idsByColor = new Map<string, string>();
  if (!colors.size) {
    return idsByColor;
  }

  const calendar = (await apiFetch(token, `${calendarPath}?fields=etag,labelProperties(eventLabels)`)) as {
    etag?: string;
    labelProperties?: { eventLabels?: CalendarEventLabel[] };
  };
  const labels = calendar.labelProperties?.eventLabels ?? [];
  for (const label of labels) {
    const color = normalizeCalendarColor(label.backgroundColor);
    if (label.id && colors.has(color) && !idsByColor.has(color)) {
      idsByColor.set(color, label.id);
    }
  }

  const missingColors = [...colors].filter((color) => !idsByColor.has(color));
  if (!missingColors.length) {
    return idsByColor;
  }
  if (labels.length + missingColors.length > MAX_EVENT_LABELS) {
    throw new Error("Google Calendar has reached its custom color label limit");
  }
  if (!calendar.etag) {
    throw new Error("Google Calendar did not return a version for its color labels");
  }

  const additions = missingColors.map((color): CalendarEventLabel => ({
    id: crypto.randomUUID(),
    backgroundColor: color,
    name: `SMOS ${color.toUpperCase()}`
  }));
  try {
    // Google replaces the entire label list. Keep existing labels and re-read
    // before retrying if another client added or changed a label meanwhile.
    await apiFetch(token, calendarPath, {
      method: "PATCH",
      headers: { "If-Match": calendar.etag },
      body: JSON.stringify({ labelProperties: { eventLabels: [...labels, ...additions] } })
    });
  } catch (error) {
    if (error instanceof GoogleCalendarApiError && error.status === 412 && attempt < 2) {
      return ensureCalendarColorLabels(token, calendarPath, colors, attempt + 1);
    }
    throw error;
  }
  for (const label of additions) {
    idsByColor.set(label.backgroundColor, label.id);
  }
  return idsByColor;
};

const isDateKey = (value: string | undefined): value is string => /^\d{4}-\d{2}-\d{2}$/.test(value ?? "");

/** Google all-day events end on the day AFTER the last day (exclusive). */
const nextDay = (dateKey: string) => {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
};

const sha256Hex = async (value: string) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** Google event ids must match [a-v0-9]{5,1024}; hex output fits inside that alphabet. */
const eventIdFor = async (smosKey: string) => `smos${await sha256Hex(smosKey)}`;

const buildProjectEvent = async (project: Project, workspaceId: string): Promise<ProjectCalendarEvent | null> => {
  if (!isDateKey(project.startDate) || !isDateKey(project.endDate)) {
    return null;
  }

  const smosKey = `project:${workspaceId}:${project.id}`;
  const phase = project.timelineConfigured === false
    ? undefined
    : project.phases.find((item) => item.id === project.currentPhaseId);
  const phaseName = phase?.name.trim();
  const endDate = project.endDate < project.startDate ? project.startDate : project.endDate;
  const projectUrl = `${window.location.origin}${withBasePath(projectPath(project.id))}`;
  return {
    color: normalizeCalendarColor(phase?.color),
    event: {
      id: await eventIdFor(smosKey),
      summary: phaseName ? `${project.name} + ${phaseName}` : project.name,
      description: `${project.description}\n${projectUrl}`.trim(),
      start: { date: project.startDate },
      end: { date: nextDay(endDate) },
      status: "confirmed",
      transparency: "transparent",
      extendedProperties: { private: { smosKey, smosWorkspaceId: workspaceId } }
    }
  };
};

const hashEvent = (event: Pick<CalendarEventPayload, "summary" | "description" | "start" | "end" | "eventLabelId">, workspaceId: string) => {
  const content = [event.summary, event.description, event.start.date, event.end.date, workspaceId];
  if (event.eventLabelId) {
    content.push(event.eventLabelId);
  }
  return JSON.stringify(content);
};

const isMissingCalendarEvent = (error: unknown) =>
  error instanceof GoogleCalendarApiError && (error.status === 404 || error.status === 410);

const readCalendarEvent = async (token: string, eventPath: string) => {
  try {
    return (await apiFetch(token, `${eventPath}?fields=extendedProperties`)) as {
      extendedProperties?: { private?: { smosWorkspaceId?: string } };
    };
  } catch (error) {
    if (isMissingCalendarEvent(error)) {
      return null;
    }
    throw error;
  }
};

const writeCalendarEvent = async (token: string, calendarPath: string, event: CalendarEventPayload) => {
  const { id, ...changes } = event;
  const eventPath = `${calendarPath}/${encodeURIComponent(id)}`;
  let existing = await readCalendarEvent(token, eventPath);
  if (!existing) {
    try {
      await apiFetch(token, `${calendarPath}?${EVENT_LABEL_VERSION_QUERY}`, { method: "POST", body: JSON.stringify(event) });
      return;
    } catch (error) {
      if (!(error instanceof GoogleCalendarApiError) || error.status !== 409) {
        throw error;
      }
      // Another sync may have inserted it, or Google may still reserve the ID
      // of a cancelled event. Check ownership before updating that ID.
      existing = await readCalendarEvent(token, eventPath);
    }
  }

  const owner = existing?.extendedProperties?.private?.smosWorkspaceId;
  if (owner && owner !== event.extendedProperties.private.smosWorkspaceId) {
    throw new Error("This Google Calendar event belongs to another SMOS workspace");
  }
  await apiFetch(token, `${eventPath}?${EVENT_LABEL_VERSION_QUERY}`, { method: "PATCH", body: JSON.stringify(changes) });
};

/** Recover this workspace's cache without claiming events synced by another workspace. */
const readCalendarEventHashes = async (token: string, calendarPath: string, workspaceId: string) => {
  const found: Record<string, string> = {};
  let pageToken = "";
  do {
    const query = new URLSearchParams({
      maxResults: "2500",
      showDeleted: "false",
      privateExtendedProperty: `smosWorkspaceId=${workspaceId}`,
      fields: "nextPageToken,items(id,summary,description,start,end,eventLabelId,extendedProperties(private))"
    });
    if (pageToken) {
      query.set("pageToken", pageToken);
    }
    const page = (await apiFetch(token, `${calendarPath}?${query.toString()}`)) as {
      items?: {
        id?: string;
        summary?: string;
        description?: string;
        start?: { date?: string };
        end?: { date?: string };
        eventLabelId?: string;
        extendedProperties?: { private?: { smosWorkspaceId?: string } };
      }[];
      nextPageToken?: string;
    };
    for (const item of page.items ?? []) {
      if (item.id?.startsWith("smos") && item.extendedProperties?.private?.smosWorkspaceId === workspaceId) {
        found[item.id] = hashEvent({
          summary: item.summary ?? "",
          description: item.description ?? "",
          start: { date: item.start?.date ?? "" },
          end: { date: item.end?.date ?? "" },
          eventLabelId: item.eventLabelId
        }, workspaceId);
      }
    }
    pageToken = page.nextPageToken ?? "";
  } while (pageToken);
  return found;
};

const statusListeners = new Set<(status: GoogleCalendarStatus) => void>();
let latestStatus: GoogleCalendarStatus = { state: "idle" };

export const getGoogleCalendarStatus = () => latestStatus;

export const subscribeGoogleCalendarStatus = (listener: (status: GoogleCalendarStatus) => void) => {
  statusListeners.add(listener);
  listener(latestStatus);
  return () => {
    statusListeners.delete(listener);
  };
};

const publishStatus = (status: GoogleCalendarStatus) => {
  latestStatus = status;
  statusListeners.forEach((listener) => listener(status));
  if (canUseBrowser()) {
    window.dispatchEvent(new CustomEvent(GOOGLE_CALENDAR_STATUS_EVENT, { detail: status }));
  }
};

const assertWorkspaceStillActive = (workspaceId: string) => {
  if (getActiveMockDatabaseWorkspaceId() !== workspaceId) {
    throw new Error("The workspace changed while Google Calendar was syncing");
  }
};

type SyncMode = "interactive" | "silent";

const runSync = async (
  workspaceId: string,
  mode: SyncMode,
  authRetried = false
): Promise<GoogleCalendarStatus> => {
  const settings = readGoogleCalendarSettings(workspaceId);
  if (!settings.clientId || (mode === "silent" && !isGoogleCalendarConnected(settings))) {
    const status: GoogleCalendarStatus = { state: "idle" };
    publishStatus(status);
    return status;
  }

  const knownCount = Object.keys(settings.syncedEvents).length;
  let token: StoredToken;
  try {
    token = await requestGoogleAccessToken(workspaceId, settings.clientId, mode, {
      ignoreCache: mode === "interactive" && latestStatus.state === "reconnect"
    });
  } catch (error) {
    // A timed-out silent refresh is not a signed-out calendar. Keep the token
    // and surface a retryable error instead of asking the user to log in again.
    const transient = error instanceof GoogleAuthError && error.transient;
    const status: GoogleCalendarStatus = {
      state: transient ? "error" : "reconnect",
      message: error instanceof Error ? error.message : String(error),
      eventCount: knownCount
    };
    publishStatus(status);
    return status;
  }

  publishStatus({ state: "syncing", eventCount: knownCount });

  try {
    assertWorkspaceStillActive(workspaceId);
    const { calendarId, calendarChanged } = await resolveCalendarBinding(workspaceId, settings.clientId, token);
    if (!calendarId || readGoogleCalendarSettings(workspaceId).pushDisabled) {
      const status: GoogleCalendarStatus = { state: "idle" };
      publishStatus(status);
      return status;
    }
    const calendarPath = `/calendars/${encodeURIComponent(calendarId)}`;
    const eventsPath = `${calendarPath}/events`;

    assertWorkspaceStillActive(workspaceId);
    const projects = await projectsApi.listProjects();
    assertWorkspaceStillActive(workspaceId);

    const projectEvents: ProjectCalendarEvent[] = [];
    for (const project of projects) {
      if (project.isExample || project.archivedAt) {
        continue;
      }
      const projectEvent = await buildProjectEvent(project, workspaceId);
      if (projectEvent) {
        projectEvents.push(projectEvent);
      }
    }
    const colors = new Set(projectEvents.map(({ color }) => color).filter(Boolean));
    const labels = await ensureCalendarColorLabels(token.accessToken, calendarPath, colors);
    assertWorkspaceStillActive(workspaceId);
    const desired = new Map(projectEvents.map(({ event, color }) => [
      event.id,
      { ...event, eventLabelId: labels.get(color) ?? "" }
    ]));

    const syncSettings = readGoogleCalendarSettings(workspaceId);
    // The old cache may be incomplete or predate workspace ownership markers.
    // Reconcile from Google on migration so cleanup only touches owned events.
    const reconcile = calendarChanged || !syncSettings.projectEventsMigrated || !Object.keys(syncSettings.syncedEvents).length;
    const previous = reconcile
      ? await readCalendarEventHashes(token.accessToken, eventsPath, workspaceId)
      : syncSettings.syncedEvents;
    const next: Record<string, string> = {};
    const failures: string[] = [];

    for (const [id, event] of desired) {
      const hash = hashEvent(event, workspaceId);
      if (previous[id] === hash) {
        next[id] = hash;
        continue;
      }
      try {
        await writeCalendarEvent(token.accessToken, eventsPath, event);
        next[id] = hash;
        // Persist progress as we go so an interrupted sync never re-creates what already landed.
        writeGoogleCalendarSettings(workspaceId, { syncedEvents: { ...previous, ...next } });
      } catch (error) {
        if (error instanceof GoogleCalendarApiError && error.status === 401) {
          throw error;
        }
        failures.push(event.summary);
      }
    }

    const writesSucceeded = failures.length === 0;
    for (const [id, hash] of Object.entries(previous)) {
      if (desired.has(id)) {
        continue;
      }
      // Keep the previous schedule if its replacement did not reach Google.
      if (!writesSucceeded) {
        next[id] = hash;
        continue;
      }
      try {
        await apiFetch(token.accessToken, `${eventsPath}/${id}`, { method: "DELETE" });
      } catch (error) {
        if (isMissingCalendarEvent(error)) {
          continue;
        }
        if (error instanceof GoogleCalendarApiError && error.status === 401) {
          throw error;
        }
        // Keep the id so the next run retries the deletion.
        next[id] = hash;
        failures.push(id);
      }
    }

    writeGoogleCalendarSettings(workspaceId, {
      syncedEvents: next,
      projectEventsMigrated: failures.length === 0 || syncSettings.projectEventsMigrated,
      lastSyncAt: new Date().toISOString()
    });
    const status: GoogleCalendarStatus = failures.length
      ? {
          state: "error",
          message: failures.slice(0, 3).join(", "),
          eventCount: Object.keys(next).length,
          failedCount: failures.length
        }
      : { state: "synced", eventCount: Object.keys(next).length };
    publishStatus(status);
    return status;
  } catch (error) {
    if (error instanceof GoogleAuthError && error.interactive) {
      const status: GoogleCalendarStatus = { state: "reconnect", message: error.message, eventCount: knownCount };
      publishStatus(status);
      return status;
    }
    if (error instanceof GoogleCalendarApiError && error.status === 401) {
      if (!authRetried) {
        try {
          await requestGoogleAccessToken(workspaceId, settings.clientId, "silent", { ignoreCache: true });
          return runSync(workspaceId, mode, true);
        } catch (refreshError) {
          if (refreshError instanceof GoogleAuthError && refreshError.transient) {
            const status: GoogleCalendarStatus = {
              state: "error",
              message: refreshError.message,
              eventCount: knownCount
            };
            publishStatus(status);
            return status;
          }
        }
      }
      writeToken(workspaceId, null);
      const status: GoogleCalendarStatus = { state: "reconnect", message: error.message, eventCount: knownCount };
      publishStatus(status);
      return status;
    }
    const status: GoogleCalendarStatus = {
      state: "error",
      message: error instanceof Error ? error.message : String(error),
      eventCount: knownCount
    };
    publishStatus(status);
    return status;
  }
};

let inFlight: Promise<GoogleCalendarStatus> | null = null;
let pendingMode: SyncMode | null = null;

/**
 * Pushes one date range per project, updating changes and pruning superseded
 * events. A request that arrives mid-run queues one follow-up run.
 */
export const syncGoogleCalendar = (
  workspaceId: string,
  options: { mode?: SyncMode } = {}
): Promise<GoogleCalendarStatus> => {
  const mode = options.mode ?? "silent";
  if (inFlight) {
    pendingMode = pendingMode === "interactive" || mode === "interactive" ? "interactive" : "silent";
    return inFlight;
  }

  inFlight = (async () => {
    let currentMode: SyncMode = mode;
    let status = await runSync(workspaceId, currentMode);
    while (pendingMode) {
      currentMode = pendingMode;
      pendingMode = null;
      status = await runSync(workspaceId, currentMode);
    }
    return status;
  })();

  return inFlight.finally(() => {
    inFlight = null;
  });
};

/** Interactive connection: consent, bind (or reuse) the calendar, then sync. */
export const connectGoogleCalendar = async (workspaceId: string, clientId: string) => {
  const trimmedClientId = clientId.trim();
  if (!trimmedClientId) {
    throw new GoogleAuthError("Missing Google OAuth client id", true);
  }
  writeGoogleCalendarSettings(workspaceId, { clientId: trimmedClientId });
  return syncGoogleCalendar(workspaceId, { mode: "interactive" });
};

/**
 * Forgets the connection on this device and revokes its token. The calendar
 * binding stays in the workspace so reconnecting (here or elsewhere) reuses it.
 */
export const disconnectGoogleCalendar = async (workspaceId: string) => {
  await revokeGoogleAccessToken(workspaceId);
  const settings = readGoogleCalendarSettings(workspaceId);
  writeGoogleCalendarSettings(workspaceId, {
    clientId: settings.clientId,
    calendarId: "",
    connectedAt: "",
    lastSyncAt: "",
    syncedEvents: {}
  });
  publishStatus({ state: "idle" });
};

/** Whether another device already bound a calendar for this client id (so Connect will reuse it). */
export const getGoogleCalendarLinkForClient = (clientId: string) =>
  clientId ? integrationsApi.getGoogleCalendarLink(clientId) : Promise.resolve(null);

/**
 * Lets Calendar push ride on the Google sign-in: the sign-in token already
 * carries the Calendar scope (when the user granted it), so it becomes this
 * workspace's Calendar token and no separate connection is needed. Returns
 * whether a usable token is now cached for Calendar.
 */
export const adoptGoogleSignInTokenForCalendar = (
  workspaceId: string,
  token: GoogleStoredToken | null = readGoogleSignInTokenRelaxed()
) => {
  // A scope string that leaves Calendar out is a refusal. A token with no
  // scope field is an older grant: try it, and let the API answer.
  if (!token || googleTokenOmitsScope(token, GOOGLE_CALENDAR_SCOPE)) {
    return hasGoogleAccessToken(workspaceId);
  }
  const current = readToken(workspaceId);
  if (!current || current.expiresAt < token.expiresAt || (
    googleTokenOmitsScope(current, GOOGLE_CALENDAR_LIST_SCOPE) &&
    !googleTokenOmitsScope(token, GOOGLE_CALENDAR_LIST_SCOPE)
  )) {
    writeToken(workspaceId, token);
  }
  const settings = readGoogleCalendarSettings(workspaceId);
  const clientId = readGoogleSignInSettings().clientId || resolveGoogleClientId() || settings.clientId;
  writeGoogleCalendarSettings(workspaceId, {
    ...(clientId ? { clientId } : {}),
    consentGranted: true
  });
  return true;
};

/** Turns Calendar push back on after the user switched it off. */
export const enableGoogleCalendarPush = (workspaceId: string) =>
  writeGoogleCalendarSettings(workspaceId, { pushDisabled: false });

/**
 * Connects Calendar from the Google sign-in token and remembers that binding
 * on this device. A timeout keeps whatever was already stored. When the user
 * has turned push off, this does not turn it back on.
 */
export const bindGoogleCalendarFromSignIn = async (workspaceId: string, token: GoogleStoredToken) => {
  const settings = readGoogleCalendarSettings(workspaceId);
  if (settings.pushDisabled || googleTokenOmitsScope(token, GOOGLE_CALENDAR_SCOPE)) {
    return isGoogleCalendarConnected(settings);
  }
  adoptGoogleSignInTokenForCalendar(workspaceId, token);
  const notify = () => {
    if (getGoogleCalendarStatus().state !== "syncing") {
      publishStatus({ state: "idle" });
    }
  };
  if (isGoogleCalendarConnected(readGoogleCalendarSettings(workspaceId))) {
    notify();
    return true;
  }
  const clientId = readGoogleCalendarSettings(workspaceId).clientId;
  if (!clientId) {
    return false;
  }
  try {
    await resolveCalendarBinding(workspaceId, clientId, token);
  } catch (error) {
    // Keep the stored binding and let Google sign-in finish independently.
    if (getGoogleCalendarStatus().state !== "syncing") {
      publishStatus({
        state: error instanceof GoogleAuthError && error.interactive ? "reconnect" : "error",
        message: error instanceof Error ? error.message : String(error)
      });
    }
    return isGoogleCalendarConnected(readGoogleCalendarSettings(workspaceId));
  }
  const connected = isGoogleCalendarConnected(readGoogleCalendarSettings(workspaceId));
  notify();
  return connected;
};

/**
 * Turns Calendar push off for an account that signs in with Google. The OAuth
 * grant is the sign-in's, so it is never revoked here; the calendar binding
 * stays in the workspace so turning push back on reuses the same calendar.
 */
export const disableGoogleCalendarPush = (workspaceId: string) => {
  writeToken(workspaceId, null);
  const settings = readGoogleCalendarSettings(workspaceId);
  writeGoogleCalendarSettings(workspaceId, {
    clientId: settings.clientId,
    calendarId: "",
    connectedAt: "",
    lastSyncAt: "",
    syncedEvents: {},
    pushDisabled: true
  });
  publishStatus({ state: "idle" });
};
