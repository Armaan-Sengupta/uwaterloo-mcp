/**
 * Student-facing Learn routes that the original read tools did not cover, plus the writes.
 *
 * Routes follow the Brightspace Valence HTTP table (LE calendar, dropbox, content completions,
 * discussions, checklists, surveys, locker; LP user alerts). Writes go through `leMutate`,
 * which attaches the XSRF token. Every write checks `confirm` before it touches the network.
 *
 * The published API has no student email inbox and no classic pager thread list. `list_alerts`
 * is the documented notification feed (`/d2l/api/lp/.../alerts/user/(userId)`).
 */

import { requireConfirm } from "../confirm.js";
import { D2LClient } from "./client.js";
import { getCourseGroups } from "./classlist.js";
import { getContent } from "./coursework.js";
import { richText } from "./format.js";
import { getCourseFile, getFeedbackAttachment, type CourseFile } from "./files.js";
import { getSubmissionHistory } from "./submissions.js";
import type { DropboxFolder } from "./types.js";

export interface SubmissionFileInput {
  filename: string;
  contentBase64: string;
  mediaType?: string | undefined;
}

export interface PreparedFile {
  filename: string;
  mediaType: string;
  bytes: Buffer;
}

const MAX_SUBMISSION_BYTES = 15 * 1024 * 1024;

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export function safeFilename(name: string): string {
  const cleaned = name.replace(/[\r\n"]/g, "").replace(/[/\\]/g, "_").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error("Each uploaded file needs a file name.");
  }
  return cleaned.slice(0, 180);
}

export function decodeSubmissionFiles(files: SubmissionFileInput[]): PreparedFile[] {
  let total = 0;
  return files.map((file) => {
    const filename = safeFilename(file.filename);
    const cleaned = file.contentBase64.replace(/\s/g, "");
    if (!cleaned || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
      throw new Error(`File ${filename} is not valid base64.`);
    }
    const bytes = Buffer.from(cleaned, "base64");
    if (bytes.length === 0) throw new Error(`File ${filename} is empty.`);
    total += bytes.length;
    if (total > MAX_SUBMISSION_BYTES) {
      throw new Error(`Submission files exceed ${MAX_SUBMISSION_BYTES / 1024 / 1024} MB.`);
    }
    const mediaType = file.mediaType?.trim() || MIME_BY_EXTENSION[filename.split(".").pop()?.toLowerCase() ?? ""] || "application/octet-stream";
    return { filename, mediaType, bytes };
  });
}

/**
 * Multipart body for
 * `POST .../dropbox/folders/(folderId)/submissions/mysubmissions/`.
 *
 * Brightspace requires `multipart/mixed`, a JSON RichText part first (`Text` / `Html`),
 * then each file with an empty form name, and a Content-Length of the whole body.
 */
export function buildDropboxMultipart(
  comment: string,
  files: PreparedFile[],
): { contentType: string; body: Buffer } {
  const boundary = `uwaterloo${Buffer.from(String(Date.now())).toString("hex")}${files.length}`;
  const chunks: Buffer[] = [];
  const json = JSON.stringify({ Text: comment, Html: null });
  chunks.push(Buffer.from(`--${boundary}\r\nContent-Type: application/json\r\n\r\n${json}\r\n`));
  for (const file of files) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name=""; filename="${file.filename}"\r\nContent-Type: ${file.mediaType}\r\n\r\n`,
      ),
    );
    chunks.push(file.bytes);
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  const body = Buffer.concat(chunks);
  return { contentType: `multipart/mixed; boundary=${boundary}`, body };
}

export interface DropboxSubmitResult {
  folderId: number;
  folderName: string;
  groupId: number | null;
  submissionId: number | null;
  submittedAt: string | null;
  fileNames: string[];
  comment: string;
}

export async function submitDropbox(
  client: D2LClient,
  courseId: number,
  folder: DropboxFolder,
  comment: string,
  files: SubmissionFileInput[],
  confirm: boolean,
): Promise<DropboxSubmitResult> {
  requireConfirm(confirm, `submit files to assignment "${folder.Name}"`);
  const prepared = decodeSubmissionFiles(files);
  const text = comment.trim();
  if (prepared.length === 0 && !text) {
    throw new Error("A dropbox submission needs at least one file or a comment. Nothing was submitted.");
  }

  let path = `/${courseId}/dropbox/folders/${folder.Id}/submissions/mysubmissions/`;
  let groupId: number | null = null;
  if (folder.GroupTypeId != null) {
    const [user, groups] = await Promise.all([client.whoami(), getCourseGroups(client, courseId)]);
    const group = groups.find(
      (candidate) =>
        candidate.categoryId === folder.GroupTypeId &&
        candidate.memberIds.includes(String(user.Identifier)),
    );
    if (!group) {
      throw new Error(`${folder.Name} is a group assignment, and the signed-in user is not in one of its groups. Nothing was submitted.`);
    }
    groupId = group.id;
    path = `/${courseId}/dropbox/folders/${folder.Id}/submissions/group/${group.id}/`;
  }

  const { contentType, body } = buildDropboxMultipart(text, prepared);
  // fetch sets Content-Length from the byte body. Brightspace requires that length; do not
  // also set the header here — Node rejects it as a forbidden header.
  const response = await client.leMutate<unknown>(path, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: new Uint8Array(body),
  });
  const submission = newestSubmission(response);
  return {
    folderId: folder.Id,
    folderName: folder.Name,
    groupId,
    submissionId: submission?.id ?? null,
    submittedAt: submission?.submittedAt ?? null,
    fileNames: prepared.map((file) => file.filename),
    comment: text,
  };
}

function newestSubmission(payload: unknown): { id: number; submittedAt: string | null } | null {
  const records = Array.isArray(payload) ? payload : payload ? [payload] : [];
  const attempts: Array<{ id: number; submittedAt: string | null }> = [];
  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    const submissions = (record as { Submissions?: unknown }).Submissions;
    const list = Array.isArray(submissions) ? submissions : [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const id = (item as { Id?: unknown }).Id;
      if (typeof id !== "number") continue;
      const submittedAt = (item as { SubmissionDate?: unknown }).SubmissionDate;
      attempts.push({ id, submittedAt: typeof submittedAt === "string" ? submittedAt : null });
    }
  }
  return attempts.at(-1) ?? null;
}

export interface DiscussionDraft {
  parentPostId: number | null;
  subject: string;
  message: string;
  html?: boolean | undefined;
}

/** Body for `POST .../discussions/forums/(forumId)/topics/(topicId)/posts/`. */
export function buildDiscussionPost(draft: DiscussionDraft): {
  ParentPostId: number | null;
  Subject: string;
  Message: { Content: string; Type: "Html" | "Text" };
  IsAnonymous: false;
} {
  const subject = draft.subject.trim();
  const message = draft.message.trim();
  if (!subject) throw new Error("A discussion post needs a subject. Nothing was posted.");
  if (!message) throw new Error("A discussion post needs a message. Nothing was posted.");
  return {
    ParentPostId: draft.parentPostId,
    Subject: subject.slice(0, 400),
    Message: { Content: message, Type: draft.html ? "Html" : "Text" },
    IsAnonymous: false,
  };
}

export async function postDiscussion(
  client: D2LClient,
  courseId: number,
  forumId: number,
  topicId: number,
  draft: DiscussionDraft,
  confirm: boolean,
  action: string,
): Promise<{ postId: number | null; subject: string }> {
  requireConfirm(confirm, action);
  const body = buildDiscussionPost(draft);
  const created = await client.leMutate<{ PostId?: number }>(
    `/${courseId}/discussions/forums/${forumId}/topics/${topicId}/posts/`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return { postId: typeof created.PostId === "number" ? created.PostId : null, subject: body.Subject };
}

/** Body for `PUT .../content/topics/(topicId)/completions/users/(userId)`. */
export function contentCompletionBody(completedAt: string): { CompletedDate: string } {
  return { CompletedDate: completedAt };
}

export async function markContentRead(
  client: D2LClient,
  courseId: number,
  topicId: number,
  confirm: boolean,
): Promise<{ topicId: number; userId: string; completedAt: string }> {
  requireConfirm(confirm, `mark content topic ${topicId} read`);
  const user = await client.whoami();
  const completedAt = new Date().toISOString();
  await client.leMutate(
    `/${courseId}/content/topics/${topicId}/completions/users/${encodeURIComponent(user.Identifier)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(contentCompletionBody(completedAt)),
    },
  );
  return { topicId, userId: String(user.Identifier), completedAt };
}

export interface CalendarEvent {
  id: number;
  orgUnitId: number | null;
  title: string;
  description: string;
  start: string | null;
  end: string | null;
  allDay: boolean;
  location: string | null;
  associated: { type: string; id: number } | null;
}

export function mapCalendarEvents(payload: unknown): CalendarEvent[] {
  const items = unwrapList(payload);
  const events: CalendarEvent[] = [];
  for (const item of items) {
    const id = numberField(item, "CalendarEventId", "Id");
    if (id === null) continue;
    const associatedRaw = item.AssociatedEntity;
    let associated: CalendarEvent["associated"] = null;
    if (associatedRaw && typeof associatedRaw === "object") {
      const type = stringField(associatedRaw as Record<string, unknown>, "AssociatedEntityType");
      const associatedId = numberField(associatedRaw as Record<string, unknown>, "AssociatedEntityId");
      if (type && associatedId !== null) associated = { type, id: associatedId };
    }
    events.push({
      id,
      orgUnitId: numberField(item, "OrgUnitId"),
      title: stringField(item, "Title") ?? "(untitled)",
      description: richText(item.Description as { Text?: string; Html?: string } | null),
      start: stringField(item, "StartDateTime", "StartDate"),
      end: stringField(item, "EndDateTime", "EndDate"),
      allDay: item.IsAllDayEvent === true || item.IsAllDay === true,
      location: stringField(item, "LocationName", "Location"),
      associated,
    });
  }
  return events;
}

export function calendarWindow(now: Date, withinDays: number): { start: string; end: string } {
  const days = Math.min(Math.max(withinDays, 1), 180);
  const start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const end = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  return { start: start.toISOString(), end: end.toISOString() };
}

export async function listCalendarEvents(
  client: D2LClient,
  options: { courseId?: number | undefined; orgUnitIds?: number[] | undefined; withinDays: number; now?: Date },
): Promise<CalendarEvent[]> {
  const window = calendarWindow(options.now ?? new Date(), options.withinDays);
  const query = `startDateTime=${encodeURIComponent(window.start)}&endDateTime=${encodeURIComponent(window.end)}`;
  const payload = options.courseId
    ? await client.le(`/${options.courseId}/calendar/events/myEvents/?${query}`)
    : await client.le(
        `/calendar/events/myEvents/?orgUnitIdsCSV=${encodeURIComponent((options.orgUnitIds ?? []).join(","))}&${query}`,
      );
  return mapCalendarEvents(payload);
}

export interface TopicProgress {
  topicId: number;
  title: string;
  completedAt: string | null;
}

export function joinTopicProgress(
  topics: Array<{ id: number; title: string; kind: string }>,
  payload: unknown,
): TopicProgress[] {
  const byTopic = new Map<number, string | null>();
  for (const item of unwrapList(payload)) {
    const topicId = numberField(item, "ObjectId", "TopicId", "ContentObjectId");
    if (topicId === null) continue;
    byTopic.set(topicId, stringField(item, "CompletionDate", "CompletedDate"));
  }
  return topics
    .filter((topic) => topic.kind === "topic")
    .map((topic) => ({
      topicId: topic.id,
      title: topic.title,
      completedAt: byTopic.get(topic.id) ?? null,
    }));
}

export async function getContentProgress(
  client: D2LClient,
  courseId: number,
  topicId?: number,
): Promise<{ topics: TopicProgress[]; note: string | null }> {
  if (topicId !== undefined) {
    const user = await client.whoami();
    const one = await client.le<Record<string, unknown>>(
      `/${courseId}/content/topics/${topicId}/completions/users/${encodeURIComponent(user.Identifier)}`,
    );
    return {
      topics: [
        {
          topicId,
          title: stringField(one, "Title") ?? `Topic ${topicId}`,
          completedAt: stringField(one, "CompletionDate", "CompletedDate"),
        },
      ],
      note: null,
    };
  }

  const topics = await getContent(client, courseId);
  try {
    const payload = await client.le(`/${courseId}/content/completions/`);
    return { topics: joinTopicProgress(topics, payload), note: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      topics: topics
        .filter((topic) => topic.kind === "topic")
        .map((topic) => ({ topicId: topic.id, title: topic.title, completedAt: null })),
      note:
        "Brightspace did not return a course-wide completion summary. Pass topic_id to read one topic. " +
        message,
    };
  }
}

export interface ChecklistItem {
  id: number;
  name: string;
  dueDate: string | null;
  completed: boolean | null;
}

export interface ChecklistSummary {
  id: number;
  name: string;
  description: string;
  items: ChecklistItem[];
}

export function mapChecklistItem(raw: Record<string, unknown>): ChecklistItem | null {
  const id = numberField(raw, "ChecklistItemId", "Id");
  if (id === null) return null;
  const completed =
    typeof raw.IsCompleted === "boolean"
      ? raw.IsCompleted
      : typeof raw.Completed === "boolean"
        ? raw.Completed
        : null;
  return {
    id,
    name: stringField(raw, "Name", "Title") ?? `Item ${id}`,
    dueDate: stringField(raw, "DueDate"),
    completed,
  };
}

export async function listChecklists(client: D2LClient, courseId: number): Promise<ChecklistSummary[]> {
  const lists = unwrapList(await client.le(`/${courseId}/checklists/`));
  const summaries = await Promise.all(
    lists.slice(0, 30).map(async (raw): Promise<ChecklistSummary | null> => {
      const id = numberField(raw, "ChecklistId", "Id");
      if (id === null) return null;
      const itemsPayload = await client.le(`/${courseId}/checklists/${id}/items/`).catch(() => []);
      const items = unwrapList(itemsPayload)
        .map(mapChecklistItem)
        .filter((item): item is ChecklistItem => item !== null);
      return {
        id,
        name: stringField(raw, "Name", "Title") ?? `Checklist ${id}`,
        description: richText(raw.Description as { Text?: string; Html?: string } | null),
        items,
      };
    }),
  );
  return summaries.filter((item): item is ChecklistSummary => item !== null);
}

export interface SurveySummary {
  id: number;
  name: string;
  description: string;
  isActive: boolean | null;
  startDate: string | null;
  endDate: string | null;
}

export function mapSurvey(raw: Record<string, unknown>): SurveySummary | null {
  const id = numberField(raw, "SurveyId", "Id");
  if (id === null) return null;
  return {
    id,
    name: stringField(raw, "Name", "Title") ?? `Survey ${id}`,
    description: richText(raw.Description as { Text?: string; Html?: string } | null),
    isActive: typeof raw.IsActive === "boolean" ? raw.IsActive : null,
    startDate: stringField(raw, "StartDate"),
    endDate: stringField(raw, "EndDate"),
  };
}

export async function listSurveys(client: D2LClient, courseId: number): Promise<SurveySummary[]> {
  return unwrapList(await client.le(`/${courseId}/surveys/`))
    .map(mapSurvey)
    .filter((item): item is SurveySummary => item !== null);
}

export interface LockerEntry {
  name: string;
  path: string;
  size: number | null;
  lastModified: string | null;
  isDirectory: boolean;
}

export function lockerApiPath(relativePath: string): string {
  const cleaned = relativePath.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleaned) return "/locker/myLocker/";
  const parts = cleaned.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0"))) {
    throw new Error("Locker path cannot be empty, absolute, or contain . or .. segments.");
  }
  return `/locker/myLocker/${parts.map((part) => encodeURIComponent(part)).join("/")}`;
}

export function mapLockerListing(payload: unknown, directory: string): LockerEntry[] {
  const prefix = directory.replace(/^\/+|\/+$/g, "");
  return unwrapList(payload).flatMap((item) => {
    const name = stringField(item, "Name", "FileName");
    if (!name || name === "." || name === "..") return [];
    const isDirectory = item.IsDirectory === true || item.Type === 1 || item.FileSystemObjectType === 1;
    const path = prefix ? `${prefix}/${name}` : name;
    return [
      {
        name,
        path,
        size: numberField(item, "Size"),
        lastModified: stringField(item, "LastModified", "LastModifiedDate"),
        isDirectory,
      },
    ];
  });
}

export async function listLocker(client: D2LClient, relativePath = ""): Promise<LockerEntry[]> {
  const path = lockerApiPath(relativePath);
  const payload = await client.le(path);
  return mapLockerListing(payload, relativePath);
}

export async function downloadLockerFile(client: D2LClient, relativePath: string): Promise<CourseFile> {
  const apiPath = lockerApiPath(relativePath);
  if (apiPath.endsWith("/")) throw new Error("Name a file inside the locker, not the folder itself.");
  const full = `/d2l/api/le/${D2LClient.pinnedVersions.le}${apiPath}`;
  return getCourseFile(client, full);
}

export interface UserAlert {
  id: string;
  title: string;
  message: string;
  at: string | null;
  orgUnitId: number | null;
}

export function mapAlerts(payload: unknown): UserAlert[] {
  return unwrapList(payload).flatMap((item) => {
    const id = stringField(item, "AlertId", "Id") ?? (numberField(item, "AlertId", "Id")?.toString() ?? null);
    if (!id) return [];
    return [
      {
        id,
        title: stringField(item, "Title", "Subject", "Category") ?? "Alert",
        message: stringField(item, "Message", "Body", "Text") ?? richText(item.Message as { Text?: string; Html?: string } | null),
        at: stringField(item, "Timestamp", "CreatedDate", "Date", "StartDate"),
        orgUnitId: numberField(item, "OrgUnitId"),
      },
    ];
  });
}

export async function listAlerts(client: D2LClient): Promise<UserAlert[]> {
  const user = await client.whoami();
  const payload = await client.lp(`/alerts/user/${encodeURIComponent(user.Identifier)}`);
  return mapAlerts(payload);
}

export async function downloadFeedbackFile(
  client: D2LClient,
  courseId: number,
  folder: DropboxFolder,
  fileId: number,
): Promise<CourseFile> {
  const history = await getSubmissionHistory(client, courseId, folder);
  const known = history.feedback?.attachments.some((file) => file.id === fileId) ?? false;
  if (history.feedback && history.feedback.attachments.length > 0 && !known) {
    const listed = history.feedback.attachments.map((file) => `${file.id} (${file.name})`).join(", ");
    throw new Error(`Feedback file ${fileId} is not on this assignment. Available: ${listed}`);
  }
  const user = await client.whoami();
  const entityType = history.entity?.type === "group" ? "Group" : "User";
  const entityId = history.entity?.type === "group" ? history.entity.id : Number(user.Identifier);
  if (!Number.isFinite(entityId)) {
    throw new Error("Could not determine whose feedback attachment to download.");
  }
  return getFeedbackAttachment(client, courseId, folder.Id, entityType, entityId, fileId);
}

function unwrapList(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) return payload.filter(isRecord);
  if (!isRecord(payload)) return [];
  for (const key of ["Items", "Objects", "items"]) {
    const value = payload[key];
    if (Array.isArray(value)) return value.filter(isRecord);
  }
  return [payload];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function numberField(record: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  }
  return null;
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}
