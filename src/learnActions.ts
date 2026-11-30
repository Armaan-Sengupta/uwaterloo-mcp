/**
 * Extra Learn tools: reads Brightspace did not already expose, and the writes.
 *
 * Every write is named for the action, described as acting as the signed-in user, and refused
 * unless `confirm` is exactly true. Piazza is not registered here.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { confirmArg } from "./confirm.js";
import type { D2LClient } from "./d2l/client.js";
import { D2LAuthError, D2LError, D2LSignedOutError } from "./d2l/client.js";
import { listCourses, type Course } from "./d2l/courses.js";
import { listQuizzes, type Quiz } from "./d2l/coursework.js";
import { resolveDropboxFolder } from "./d2l/submissions.js";
import {
  downloadFeedbackFile,
  downloadLockerFile,
  getContentProgress,
  listAlerts,
  listCalendarEvents,
  listChecklists,
  listLocker,
  listSurveys,
  markContentRead,
  postDiscussion,
  submitDropbox,
} from "./d2l/studentApi.js";

type CourseResolver = (reference: string) => Promise<Course>;

const courseArg = z
  .string()
  .describe("Course id, name, or code. Ids come from list_courses.");

const ACTS_AS_USER =
  "Acts as the signed-in user. Refused unless confirm is exactly true. Nothing is changed otherwise.";

type ToolResult = {
  content: [{ type: "text"; text: string }];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

async function guard(run: () => Promise<{ text: string; data: Record<string, unknown> }>): Promise<ToolResult> {
  try {
    const { text, data } = await run();
    return { content: [{ type: "text", text }], structuredContent: data };
  } catch (err) {
    const message =
      err instanceof D2LSignedOutError || err instanceof D2LAuthError
        ? err.message
        : err instanceof D2LError
          ? `D2L request failed: ${err.message}`
          : `Error: ${err instanceof Error ? err.message : String(err)}`;
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const writes = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export function registerLearnActions(
  server: McpServer,
  client: D2LClient,
  course: CourseResolver,
): void {
  registerListQuizzes(server, client, course);
  registerCalendar(server, client, course);
  registerProgress(server, client, course);
  registerChecklists(server, client, course);
  registerSurveys(server, client, course);
  registerLocker(server, client);
  registerFeedbackFile(server, client, course);
  registerAlerts(server, client);
  registerSubmitDropbox(server, client, course);
  registerDiscussionPosts(server, client, course);
  registerMarkRead(server, client, course);
}

function registerListQuizzes(server: McpServer, client: D2LClient, course: CourseResolver): void {
  server.registerTool(
    "list_quizzes",
    {
      title: "List quizzes",
      description:
        "Lists quizzes in a Learn course (name, id, due window, attempts allowed). Read-only. " +
        "Use get_quiz_attempts with a quiz id to read how a finished attempt was marked. " +
        "The attempts API itself is instructor-only; attempt detail is read from the student's result page.",
      inputSchema: { course: courseArg },
      annotations: readOnly,
    },
    async ({ course: reference }) =>
      guard(async () => {
        const target = await course(reference);
        const quizzes = await listQuizzes(client, target.id);
        const lines = quizzes.length
          ? quizzes.map(renderQuiz)
          : ["No quizzes are visible in this course."];
        return {
          text: [`${target.name}`, "", ...lines].join("\n"),
          data: { course: { id: target.id, name: target.name }, quizzes },
        };
      }),
  );
}

function renderQuiz(quiz: Quiz): string {
  const due = quiz.dueDate ? ` due ${quiz.dueDate}` : "";
  const attempts = quiz.attempts ? ` attempts ${quiz.attempts}` : "";
  return `${quiz.id}  ${quiz.name}${due}${attempts}`;
}

function registerCalendar(server: McpServer, client: D2LClient, course: CourseResolver): void {
  server.registerTool(
    "list_calendar_events",
    {
      title: "List Learn calendar events",
      description:
        "Reads the signed-in user's Brightspace calendar (LE calendar/events/myEvents), " +
        "including events associated with dropboxes, quizzes, and other tools. Read-only. " +
        "This is the Learn calendar, separate from export_due_dates_ics, which builds an .ics file from assignment and quiz due dates.",
      inputSchema: {
        course: courseArg.optional().describe("Limit to one course. Omit to search every enrolled course."),
        within_days: z.number().int().min(1).max(180).optional().describe("How many days ahead to include. Default 30."),
      },
      annotations: readOnly,
    },
    async ({ course: reference, within_days }) =>
      guard(async () => {
        const withinDays = within_days ?? 30;
        if (reference) {
          const target = await course(reference);
          const events = await listCalendarEvents(client, { courseId: target.id, withinDays });
          return {
            text: renderEvents(target.name, events),
            data: { courseId: target.id, events },
          };
        }
        const courses = await listCourses(client);
        if (courses.length === 0) {
          return { text: "No enrolled courses to search for calendar events.", data: { events: [] } };
        }
        const events = await listCalendarEvents(client, {
          orgUnitIds: courses.map((item) => item.id),
          withinDays,
        });
        return { text: renderEvents("all enrolled courses", events), data: { events } };
      }),
  );
}

function renderEvents(scope: string, events: Array<{ id: number; title: string; start: string | null; end: string | null; location: string | null }>): string {
  if (events.length === 0) return `No calendar events in ${scope} for that window.`;
  return [
    `Calendar events (${scope})`,
    ...events.map(
      (event) =>
        `${event.id}  ${event.title}  ${event.start ?? "unscheduled"}${event.end ? ` → ${event.end}` : ""}${event.location ? ` @ ${event.location}` : ""}`,
    ),
  ].join("\n");
}

function registerProgress(server: McpServer, client: D2LClient, course: CourseResolver): void {
  server.registerTool(
    "get_content_progress",
    {
      title: "Get content topic progress",
      description:
        "Reads Brightspace content completion for the signed-in user (content/completions, or one topic's completions/users/(userId)). Read-only. A null completedAt means the topic is not marked complete.",
      inputSchema: {
        course: courseArg,
        topic_id: z.number().int().positive().optional().describe("One topic id from get_course_content. Omit to list the course."),
      },
      annotations: readOnly,
    },
    async ({ course: reference, topic_id }) =>
      guard(async () => {
        const target = await course(reference);
        const progress = await getContentProgress(client, target.id, topic_id);
        const lines = progress.topics.map(
          (topic) => `${topic.topicId}  ${topic.title}  ${topic.completedAt ? `complete ${topic.completedAt}` : "not complete"}`,
        );
        return {
          text: [target.name, progress.note ?? "", ...lines].filter(Boolean).join("\n"),
          data: { courseId: target.id, ...progress },
        };
      }),
  );
}

function registerChecklists(server: McpServer, client: D2LClient, course: CourseResolver): void {
  server.registerTool(
    "list_checklists",
    {
      title: "List checklists",
      description: "Lists Brightspace checklists and their items for a course (LE checklists). Read-only.",
      inputSchema: { course: courseArg },
      annotations: readOnly,
    },
    async ({ course: reference }) =>
      guard(async () => {
        const target = await course(reference);
        const checklists = await listChecklists(client, target.id);
        const lines = checklists.flatMap((list) => [
          `${list.id}  ${list.name}`,
          ...list.items.map(
            (item) =>
              `  ${item.id}  ${item.name}${item.dueDate ? ` due ${item.dueDate}` : ""}${item.completed === null ? "" : item.completed ? " [done]" : " [not done]"}`,
          ),
        ]);
        return {
          text: lines.length ? lines.join("\n") : "No checklists are visible in this course.",
          data: { courseId: target.id, checklists },
        };
      }),
  );
}

function registerSurveys(server: McpServer, client: D2LClient, course: CourseResolver): void {
  server.registerTool(
    "list_surveys",
    {
      title: "List surveys",
      description: "Lists Brightspace surveys in a course (LE surveys). Read-only. Does not submit a survey.",
      inputSchema: { course: courseArg },
      annotations: readOnly,
    },
    async ({ course: reference }) =>
      guard(async () => {
        const target = await course(reference);
        const surveys = await listSurveys(client, target.id);
        const lines = surveys.map(
          (survey) =>
            `${survey.id}  ${survey.name}${survey.isActive === false ? " [inactive]" : ""}${survey.endDate ? ` until ${survey.endDate}` : ""}`,
        );
        return {
          text: lines.length ? lines.join("\n") : "No surveys are visible in this course.",
          data: { courseId: target.id, surveys },
        };
      }),
  );
}

function registerLocker(server: McpServer, client: D2LClient): void {
  server.registerTool(
    "list_locker",
    {
      title: "List locker files",
      description:
        "Lists files and folders in the signed-in user's Brightspace locker (LE locker/myLocker). Read-only.",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe("Folder inside the locker, relative to the locker root. Omit for the root."),
      },
      annotations: readOnly,
    },
    async ({ path }) =>
      guard(async () => {
        const entries = await listLocker(client, path ?? "");
        const lines = entries.map(
          (entry) =>
            `${entry.isDirectory ? "dir" : "file"}  ${entry.path}${entry.size !== null ? `  ${entry.size} bytes` : ""}`,
        );
        return {
          text: lines.length ? lines.join("\n") : "The locker folder is empty.",
          data: { path: path ?? "", entries },
        };
      }),
  );

  server.registerTool(
    "get_locker_file",
    {
      title: "Download a locker file",
      description:
        "Downloads one file from the signed-in user's Brightspace locker. Read-only. Returns base64, same as get_file. Paths stay inside locker/myLocker.",
      inputSchema: {
        path: z.string().describe("File path relative to the locker root, from list_locker."),
      },
      annotations: readOnly,
    },
    async ({ path }) =>
      guard(async () => {
        const file = await downloadLockerFile(client, path);
        return {
          text: file.blob
            ? `${file.fileName} (${file.bytes} bytes, ${file.mimeType})`
            : (file.note ?? "File could not be returned."),
          data: { file },
        };
      }),
  );
}

function registerFeedbackFile(server: McpServer, client: D2LClient, course: CourseResolver): void {
  server.registerTool(
    "get_feedback_file",
    {
      title: "Download assignment feedback attachment",
      description:
        "Downloads one feedback attachment from an assignment (LE dropbox feedback attachments). Read-only. " +
        "File ids come from get_submissions, which already includes rubric criteria on the feedback object. " +
        "get_rubric reads the filled-in rubric; get_grades reads the gradebook.",
      inputSchema: {
        course: courseArg,
        assignment: z.string().describe("Assignment name or folder id, from list_assignments."),
        file_id: z.number().int().positive().describe("Feedback attachment id from get_submissions."),
      },
      annotations: readOnly,
    },
    async ({ course: reference, assignment, file_id }) =>
      guard(async () => {
        const target = await course(reference);
        const folder = await resolveDropboxFolder(client, target.id, assignment);
        const file = await downloadFeedbackFile(client, target.id, folder, file_id);
        return {
          text: file.blob
            ? `${file.fileName} (${file.bytes} bytes, ${file.mimeType})`
            : (file.note ?? "File could not be returned."),
          data: { courseId: target.id, folderId: folder.Id, file },
        };
      }),
  );
}

function registerAlerts(server: McpServer, client: D2LClient): void {
  server.registerTool(
    "list_alerts",
    {
      title: "List Brightspace alerts",
      description:
        "Reads the signed-in user's Brightspace alerts (LP alerts/user). Read-only. " +
        "The published Valence API has no student email inbox and no classic pager thread route, so those are not available; this is the notification feed the API does expose.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () =>
      guard(async () => {
        const alerts = await listAlerts(client);
        const lines = alerts.map((alert) => `${alert.id}  ${alert.at ?? ""}  ${alert.title} — ${alert.message}`.trim());
        return {
          text: lines.length ? lines.join("\n") : "No Brightspace alerts.",
          data: { alerts },
        };
      }),
  );
}

function registerSubmitDropbox(server: McpServer, client: D2LClient, course: CourseResolver): void {
  server.registerTool(
    "submit_dropbox",
    {
      title: "Submit files to an assignment dropbox",
      description:
        `${ACTS_AS_USER} Uploads files to a Learn assignment folder ` +
        `(POST .../dropbox/folders/(id)/submissions/mysubmissions/, or the group route for a group folder) ` +
        `as multipart/mixed with a text comment. This hands in coursework as the signed-in student.`,
      inputSchema: {
        course: courseArg,
        assignment: z.string().describe("Assignment name or folder id, from list_assignments."),
        comment: z.string().optional().describe("Submission comment. Sent as RichText Text."),
        files: z
          .array(
            z.object({
              filename: z.string().describe("File name Brightspace should store."),
              content_base64: z.string().describe("File bytes, base64-encoded."),
              media_type: z.string().optional().describe("MIME type. Guessed from the file name when omitted."),
            }),
          )
          .describe("Files to upload. At least one file or a comment is required."),
        confirm: confirmArg,
      },
      annotations: writes,
    },
    async ({ course: reference, assignment, comment, files, confirm }) =>
      guard(async () => {
        const target = await course(reference);
        const folder = await resolveDropboxFolder(client, target.id, assignment);
        const result = await submitDropbox(
          client,
          target.id,
          folder,
          comment ?? "",
          files.map((file) => ({
            filename: file.filename,
            contentBase64: file.content_base64,
            mediaType: file.media_type,
          })),
          confirm,
        );
        return {
          text: [
            `Submitted to ${result.folderName} as the signed-in user.`,
            result.submissionId !== null ? `Submission id ${result.submissionId}.` : "Brightspace did not return a submission id.",
            result.fileNames.length ? `Files: ${result.fileNames.join(", ")}` : "No files (comment only).",
          ].join("\n"),
          data: { courseId: target.id, ...result },
        };
      }),
  );
}

function registerDiscussionPosts(server: McpServer, client: D2LClient, course: CourseResolver): void {
  server.registerTool(
    "post_discussion",
    {
      title: "Post a new discussion message",
      description:
        `${ACTS_AS_USER} Creates a new top-level post in a Learn discussion topic ` +
        `(POST .../discussions/forums/(forumId)/topics/(topicId)/posts/) as the signed-in user. ` +
        "Forum and topic ids come from list_discussions.",
      inputSchema: {
        course: courseArg,
        forum_id: z.number().int().positive(),
        topic_id: z.number().int().positive(),
        subject: z.string(),
        message: z.string().describe("Post body. Sent as plain text unless html is true."),
        html: z.boolean().optional().describe("Send the message as HTML. Default false."),
        confirm: confirmArg,
      },
      annotations: writes,
    },
    async ({ course: reference, forum_id, topic_id, subject, message, html, confirm }) =>
      guard(async () => {
        const target = await course(reference);
        const created = await postDiscussion(
          client,
          target.id,
          forum_id,
          topic_id,
          { parentPostId: null, subject, message, html },
          confirm,
          "post a new discussion message",
        );
        return {
          text: `Posted "${created.subject}" as the signed-in user${created.postId !== null ? ` (post ${created.postId})` : ""}.`,
          data: { courseId: target.id, forumId: forum_id, topicId: topic_id, ...created },
        };
      }),
  );

  server.registerTool(
    "post_discussion_reply",
    {
      title: "Reply to a discussion post",
      description:
        `${ACTS_AS_USER} Replies to an existing Learn discussion post as the signed-in user. ` +
        "parent_post_id comes from list_discussion_posts or get_discussion_thread.",
      inputSchema: {
        course: courseArg,
        forum_id: z.number().int().positive(),
        topic_id: z.number().int().positive(),
        parent_post_id: z.number().int().positive().describe("The post being replied to."),
        subject: z.string().optional().describe("Reply subject. Defaults to Re: <parent id>."),
        message: z.string(),
        html: z.boolean().optional(),
        confirm: confirmArg,
      },
      annotations: writes,
    },
    async ({ course: reference, forum_id, topic_id, parent_post_id, subject, message, html, confirm }) =>
      guard(async () => {
        const target = await course(reference);
        const created = await postDiscussion(
          client,
          target.id,
          forum_id,
          topic_id,
          {
            parentPostId: parent_post_id,
            subject: subject?.trim() || `Re: ${parent_post_id}`,
            message,
            html,
          },
          confirm,
          `reply to discussion post ${parent_post_id}`,
        );
        return {
          text: `Replied to post ${parent_post_id} as the signed-in user${created.postId !== null ? ` (post ${created.postId})` : ""}.`,
          data: { courseId: target.id, forumId: forum_id, topicId: topic_id, parentPostId: parent_post_id, ...created },
        };
      }),
  );
}

function registerMarkRead(server: McpServer, client: D2LClient, course: CourseResolver): void {
  server.registerTool(
    "mark_content_read",
    {
      title: "Mark a content topic read",
      description:
        `${ACTS_AS_USER} Marks a Learn content topic complete for the signed-in user ` +
        `(PUT .../content/topics/(topicId)/completions/users/(userId) with CompletedDate). ` +
        "Brightspace uses that completion record as the topic's read/progress state when completion tracking is on.",
      inputSchema: {
        course: courseArg,
        topic_id: z.number().int().positive().describe("Topic id from get_course_content."),
        confirm: confirmArg,
      },
      annotations: { ...writes, destructiveHint: false, idempotentHint: true },
    },
    async ({ course: reference, topic_id, confirm }) =>
      guard(async () => {
        const target = await course(reference);
        const result = await markContentRead(client, target.id, topic_id, confirm);
        return {
          text: `Marked topic ${result.topicId} complete for user ${result.userId} at ${result.completedAt}.`,
          data: { courseId: target.id, ...result },
        };
      }),
  );
}
