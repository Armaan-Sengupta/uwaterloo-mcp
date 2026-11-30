/**
 * A student's assignment submission history.
 *
 * Brightspace calls assignments "dropbox folders" in Valence. The student-facing submissions
 * route is unusually complete: every attempt has its own comment and file list, while the
 * published feedback sits once on the enclosing user/group record. Keeping those levels intact
 * matters for assignments that allow retries — collapsing to the newest submission would hide
 * exactly the earlier code or document an AI may have been asked to compare.
 */

import { D2LError, type D2LClient } from "./client.js";
import { describeUnparsedPage, readHistoryPage } from "./submissionHistoryPage.js";
import { getCourseGroups } from "./classlist.js";
import { listCourses, type Course } from "./courses.js";
import { extractRubrics, type RubricCriterion } from "./feedback.js";
import { richText } from "./format.js";
import type { DropboxFolder } from "./types.js";

export interface SubmissionFileRef {
  id: number;
  name: string;
  size: number;
  isRead: boolean;
  isFlagged: boolean;
  isDeleted: boolean;
}

export interface SubmissionAttempt {
  id: number;
  number: number;
  submittedAt: string | null;
  submittedBy: { id: string; name: string };
  comment: string;
  files: SubmissionFileRef[];
}

export interface SubmissionFeedback {
  score: number | null;
  outOf: number | null;
  comment: string;
  isGraded: boolean;
  gradedSymbol: string | null;
  rubrics: RubricCriterion[];
  attachments: Array<{ id: number; name: string; size: number }>;
  links: Array<{ id: number; name: string; type: string; url: string | null }>;
}

export interface AssignmentSubmissionHistory {
  assignment: {
    id: number;
    name: string;
    instructions: string;
    dueDate: string | null;
    availableFrom: string | null;
    availableUntil: string | null;
    outOf: number | null;
    isGroup: boolean;
    submissionType: "file" | "text" | "on_paper" | "observed" | "file_or_text" | "unknown";
    instructionFiles: Array<{ id: number; name: string; size: number }>;
    instructionLinks: Array<{ id: number; name: string; url: string | null }>;
  };
  entity: { id: number; type: "user" | "group"; name: string } | null;
  status: "unsubmitted" | "submitted" | "draft" | "published" | "unknown";
  completedAt: string | null;
  submissions: SubmissionAttempt[];
  feedback: SubmissionFeedback | null;
}

interface RawFile {
  FileId?: number;
  FileName?: string;
  Size?: number;
  IsRead?: boolean;
  isRead?: boolean;
  IsFlagged?: boolean;
  isFlagged?: boolean;
  IsDeleted?: boolean;
}

interface RawEntityDropbox {
  Entity?: {
    EntityId?: number;
    EntityType?: string;
    DisplayName?: string;
    Name?: string;
  };
  Status?: number;
  CompletionDate?: string | null;
  Feedback?: {
    Score?: number | null;
    Feedback?: { Text?: string; Html?: string } | null;
    RubricAssessments?: Parameters<typeof extractRubrics>[0];
    IsGraded?: boolean;
    GradedSymbol?: string | null;
    Files?: RawFile[] | null;
    Links?: Array<{
      Type?: string;
      LinkId?: number;
      LinkName?: string;
      Href?: string | null;
    }> | null;
  } | null;
  Submissions?: Array<{
    Id?: number;
    SubmittedBy?: { Identifier?: string | number; Id?: string | number; DisplayName?: string };
    SubmissionDate?: string | null;
    Comment?: { Text?: string; Html?: string } | null;
    Files?: RawFile[] | null;
  }> | null;
}

const SUBMISSION_TYPES: Record<number, AssignmentSubmissionHistory["assignment"]["submissionType"]> = {
  0: "file",
  1: "text",
  2: "on_paper",
  3: "observed",
  4: "file_or_text",
};

const STATUSES: Record<number, AssignmentSubmissionHistory["status"]> = {
  0: "unsubmitted",
  1: "submitted",
  2: "draft",
  3: "published",
};

/** Resolve a visible assignment by id, exact name, or unambiguous partial name. */
export async function resolveDropboxFolder(
  client: D2LClient,
  courseId: number,
  reference: string,
): Promise<DropboxFolder> {
  const folders = await client.le<DropboxFolder[]>(`/${courseId}/dropbox/folders/`);
  const query = reference.trim();
  const byId = folders.find((folder) => String(folder.Id) === query);
  if (byId) return byId;

  const normalise = (value: string): string => value.toLowerCase().replace(/[\s_-]+/g, "");
  const target = normalise(query);
  const exact = folders.filter((folder) => normalise(folder.Name) === target);
  if (exact.length === 1) return exact[0]!;

  const partial = folders.filter((folder) => normalise(folder.Name).includes(target));
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1) {
    throw new Error(
      `"${reference}" matches several assignments: ${partial.map((folder) => folder.Name).join(", ")}. Use the assignment id.`,
    );
  }
  throw new Error(`No assignment matches "${reference}". Call list_assignments to see them.`);
}

/** Every submission attempt made by the current user, or by their group for a group folder. */
export async function getSubmissionHistory(
  client: D2LClient,
  courseId: number,
  folder: DropboxFolder,
): Promise<AssignmentSubmissionHistory> {
  let raw: RawEntityDropbox[];

  if (folder.GroupTypeId != null) {
    const [user, groups] = await Promise.all([client.whoami(), getCourseGroups(client, courseId)]);
    const group = groups.find(
      (candidate) =>
        candidate.categoryId === folder.GroupTypeId &&
        candidate.memberIds.includes(String(user.Identifier)),
    );
    if (!group) {
      throw new Error(
        `${folder.Name} is a group assignment, but the signed-in user is not in one of its groups.`,
      );
    }

    const response = await client.le<RawEntityDropbox | RawEntityDropbox[]>(
      `/${courseId}/dropbox/folders/${folder.Id}/submissions/group/${group.id}`,
    );
    raw = Array.isArray(response) ? response : [response];
  } else {
    try {
      raw = await client.le<RawEntityDropbox[]>(
        `/${courseId}/dropbox/folders/${folder.Id}/submissions/mysubmissions/`,
      );
    } catch (err) {
      // Past a folder's end date Brightspace refuses this route to students (403), though the
      // student can still open Dropbox > View History. Read that page instead.
      if (!(err instanceof D2LError) || err.status !== 403) throw err;
      try {
        return await historyFromPage(client, courseId, folder);
      } catch (pageErr) {
        if (pageErr instanceof D2LError) throw err;
        throw pageErr;
      }
    }
  }

  return makeHistory(folder, raw);
}

async function historyFromPage(
  client: D2LClient,
  courseId: number,
  folder: DropboxFolder,
): Promise<AssignmentSubmissionHistory> {
  const { submissions, html } = await readHistoryPage(client, courseId, folder.Id);
  // A folder with nothing submitted renders the folder picker but no submissions table at all.
  // Only a page that has the table header yet yields no rows is a parse failure.
  if (submissions.length === 0 && /Submission ID/i.test(html) && !/no submissions/i.test(html)) {
    throw new Error(
      `The API refused this folder and its View History page could not be read.\n${describeUnparsedPage(html)}`,
    );
  }
  const history = makeHistory(folder, []);
  history.status = submissions.length > 0 ? "submitted" : "unsubmitted";
  history.submissions = submissions
    .slice()
    .sort((a, b) => Date.parse(a.submittedAt ?? "") - Date.parse(b.submittedAt ?? "") || a.id - b.id)
    .map((submission, index) => ({
      id: submission.id,
      number: index + 1,
      submittedAt: submission.submittedAt,
      submittedBy: { id: "", name: "You" },
      comment: "(read from Learn's View History page; this folder is closed to the API)",
      files: submission.files.flatMap((file) =>
        file.id === null
          ? []
          : [
              {
                id: file.id,
                name: file.name,
                size: parseSize(file.sizeText),
                isRead: false,
                isFlagged: false,
                isDeleted: false,
              },
            ],
      ),
    }));
  return history;
}

function parseSize(text: string | null): number {
  const match = /([\d.,]+)\s*([KMG]?)B/i.exec(text ?? "");
  if (!match?.[1]) return 0;
  const scale = { "": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[
    (match[2] ?? "").toUpperCase() as "" | "K" | "M" | "G"
  ];
  return Math.round(Number(match[1].replace(/,/g, "")) * (scale ?? 1));
}

function makeHistory(folder: DropboxFolder, entities: RawEntityDropbox[]): AssignmentSubmissionHistory {
  const entity = entities[0];
  const feedback = entity?.Feedback ?? null;
  const attempts = entities
    .flatMap((record) => record.Submissions ?? [])
    .filter((submission) => submission.Id !== undefined)
    .sort(
      (a, b) =>
        Date.parse(a.SubmissionDate ?? "1970-01-01") -
        Date.parse(b.SubmissionDate ?? "1970-01-01"),
    )
    .map(
      (submission, index): SubmissionAttempt => ({
        id: submission.Id!,
        number: index + 1,
        submittedAt: submission.SubmissionDate ?? null,
        submittedBy: {
          id: String(submission.SubmittedBy?.Identifier ?? submission.SubmittedBy?.Id ?? ""),
          name: submission.SubmittedBy?.DisplayName?.trim() || "Unknown",
        },
        comment: richText(submission.Comment),
        files: (submission.Files ?? []).flatMap((file) =>
          file.FileId === undefined ? [] : [toSubmissionFile(file)],
        ),
      }),
    );

  return {
    assignment: {
      id: folder.Id,
      name: folder.Name,
      instructions: richText(folder.CustomInstructions),
      dueDate: folder.DueDate,
      availableFrom: folder.Availability?.StartDate ?? null,
      availableUntil: folder.Availability?.EndDate ?? null,
      outOf: folder.Assessment?.ScoreDenominator ?? null,
      isGroup: folder.GroupTypeId != null,
      submissionType: SUBMISSION_TYPES[folder.SubmissionType ?? -1] ?? "unknown",
      instructionFiles: (folder.Attachments ?? []).map((file) => ({
        id: file.FileId,
        name: file.FileName,
        size: file.Size,
      })),
      instructionLinks: (folder.LinkAttachments ?? []).map((link) => ({
        id: link.LinkId,
        name: link.LinkName,
        url: link.Href,
      })),
    },
    entity: entity?.Entity?.EntityId
      ? {
          id: entity.Entity.EntityId,
          type: entity.Entity.EntityType?.toLowerCase() === "group" ? "group" : "user",
          name:
            entity.Entity.DisplayName?.trim() ||
            entity.Entity.Name?.trim() ||
            `Entity ${entity.Entity.EntityId}`,
        }
      : null,
    status: entity ? (STATUSES[entity.Status ?? -1] ?? "unknown") : "unsubmitted",
    completedAt: entity?.CompletionDate ?? null,
    submissions: attempts,
    feedback: feedback
      ? {
          score: feedback.Score ?? null,
          outOf: folder.Assessment?.ScoreDenominator ?? null,
          comment: richText(feedback.Feedback),
          isGraded: feedback.IsGraded === true,
          gradedSymbol: feedback.GradedSymbol ?? null,
          rubrics: extractRubrics(feedback.RubricAssessments ?? null),
          attachments: (feedback.Files ?? []).flatMap((file) =>
            file.FileId === undefined
              ? []
              : [{ id: file.FileId, name: file.FileName?.trim() || `File ${file.FileId}`, size: file.Size ?? 0 }],
          ),
          links: (feedback.Links ?? []).flatMap((link) =>
            link.LinkId === undefined
              ? []
              : [{
                  id: link.LinkId,
                  name: link.LinkName?.trim() || `Link ${link.LinkId}`,
                  type: link.Type?.trim() || "Unknown",
                  url: link.Href ?? null,
                }],
          ),
        }
      : null,
  };
}

function toSubmissionFile(file: RawFile): SubmissionFileRef {
  return {
    id: file.FileId!,
    name: file.FileName?.trim() || `File ${file.FileId}`,
    size: file.Size ?? 0,
    isRead: file.IsRead ?? file.isRead ?? false,
    isFlagged: file.IsFlagged ?? file.isFlagged ?? false,
    isDeleted: file.IsDeleted === true,
  };
}

export interface DropboxReceipt {
  courseId: number;
  courseName: string;
  folderId: number;
  folderName: string;
  submissionId: number;
  attemptNumber: number;
  submittedAt: string | null;
  submitter: string;
  dueDate: string | null;
  isLate: boolean | null;
  lateByMinutes: number | null;
  files: SubmissionFileRef[];
}

/** Computes lateness for a single submission against a folder's due date. */
export function computeLateStatus(
  submittedAt: string | null,
  dueDate: string | null,
): { isLate: boolean | null; lateByMinutes: number | null } {
  if (!submittedAt || !dueDate) return { isLate: null, lateByMinutes: null };
  const subMs = Date.parse(submittedAt);
  const dueMs = Date.parse(dueDate);
  if (Number.isNaN(subMs) || Number.isNaN(dueMs)) return { isLate: null, lateByMinutes: null };
  if (subMs <= dueMs) return { isLate: false, lateByMinutes: 0 };
  return {
    isLate: true,
    lateByMinutes: Math.max(1, Math.ceil((subMs - dueMs) / 60_000)),
  };
}

/** Converts an `AssignmentSubmissionHistory` into flat per-attempt receipts. */
export function receiptsFromHistory(
  course: Pick<Course, "id" | "name">,
  history: AssignmentSubmissionHistory,
): DropboxReceipt[] {
  return history.submissions.map((attempt) => {
    const late = computeLateStatus(attempt.submittedAt, history.assignment.dueDate);
    return {
      courseId: course.id,
      courseName: course.name,
      folderId: history.assignment.id,
      folderName: history.assignment.name,
      submissionId: attempt.id,
      attemptNumber: attempt.number,
      submittedAt: attempt.submittedAt,
      submitter: attempt.submittedBy.name,
      dueDate: history.assignment.dueDate,
      isLate: late.isLate,
      lateByMinutes: late.lateByMinutes,
      files: attempt.files.filter((f) => !f.isDeleted),
    };
  });
}

/**
 * Collects read-only dropbox submission receipts across one or all active courses.
 */
export async function getDropboxReceipts(
  client: D2LClient,
  options: { courseId?: number; folderId?: number } = {},
): Promise<{ receipts: DropboxReceipt[]; failures: string[] }> {
  const allCourses = await listCourses(client);
  const courses =
    options.courseId !== undefined
      ? allCourses.filter((c) => c.id === options.courseId)
      : allCourses;

  if (options.courseId !== undefined && courses.length === 0) {
    throw new Error(`Course ${options.courseId} was not found in active enrollments.`);
  }

  const failures: string[] = [];
  const perCourse = await Promise.all(
    courses.map(async (course): Promise<DropboxReceipt[]> => {
      let folders: DropboxFolder[];
      try {
        folders = await client.le<DropboxFolder[]>(`/${course.id}/dropbox/folders/`);
      } catch {
        failures.push(`${course.name}: dropbox folders unavailable`);
        return [];
      }

      const selectedFolders =
        options.folderId !== undefined
          ? folders.filter((f) => f.Id === options.folderId)
          : folders;

      const folderReceipts = await Promise.all(
        selectedFolders.map(async (folder) => {
          try {
            const history = await getSubmissionHistory(client, course.id, folder);
            return receiptsFromHistory(course, history);
          } catch {
            return [];
          }
        }),
      );
      return folderReceipts.flat();
    }),
  );

  const receipts = perCourse
    .flat()
    .sort((a, b) => Date.parse(b.submittedAt ?? "1970-01-01") - Date.parse(a.submittedAt ?? "1970-01-01"));

  return { receipts, failures };
}
