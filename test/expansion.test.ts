import assert from "node:assert/strict";
import test from "node:test";
import { annotatedPdfCandidates, extractQuestionScores } from "../src/crowdmark/scores.js";
import { requireConfirm } from "../src/confirm.js";
import { normalizeLearnPath, parsePage } from "../src/d2l/page.js";
import { parseCourseRubricIds } from "../src/d2l/rubricDefinitions.js";
import { parseHistoryPage } from "../src/d2l/submissionHistoryPage.js";
import {
  buildDiscussionPost,
  buildDropboxMultipart,
  calendarWindow,
  contentCompletionBody,
  decodeSubmissionFiles,
  joinTopicProgress,
  lockerApiPath,
  mapCalendarEvents,
  safeFilename,
  submitDropbox,
} from "../src/d2l/studentApi.js";
import type { D2LClient } from "../src/d2l/client.js";
import type { DropboxFolder } from "../src/d2l/types.js";
import { sessionBackendKindForEnv } from "../src/sessionStore.js";

const folder: DropboxFolder = {
  Id: 9,
  Name: "Assignment 1",
  DueDate: null,
  Availability: null,
  GradeItemId: null,
};

test("writes refuse confirm other than true before any Learn call", async () => {
  const client = null as unknown as D2LClient;
  await assert.rejects(
    () => submitDropbox(client, 1, folder, "note", [], false),
    /confirm=true/,
  );
  assert.throws(() => requireConfirm(false, "post a discussion"), /Nothing was changed/);
});

test("dropbox multipart is mixed, comment first, then the file bytes", () => {
  const files = decodeSubmissionFiles([
    { filename: 'notes "a".txt', contentBase64: Buffer.from("hello").toString("base64") },
  ]);
  assert.equal(files[0]?.filename, "notes a.txt");
  const { contentType, body } = buildDropboxMultipart("Here you go", files);
  assert.match(contentType, /^multipart\/mixed; boundary=/);
  const text = body.toString("utf8");
  const jsonAt = text.indexOf('{"Text":"Here you go","Html":null}');
  const fileAt = text.indexOf("hello");
  assert.ok(jsonAt >= 0 && fileAt > jsonAt);
  assert.match(text, /filename="notes a.txt"/);
  assert.equal(safeFilename("bad\r\nname.txt"), "badname.txt");
  assert.throws(() => safeFilename(".."), /file name/);
});

test("discussion posts and content completion use the documented bodies", () => {
  const post = buildDiscussionPost({
    parentPostId: 44,
    subject: "Re: question",
    message: "Answer",
  });
  assert.deepEqual(post, {
    ParentPostId: 44,
    Subject: "Re: question",
    Message: { Content: "Answer", Type: "Text" },
    IsAnonymous: false,
  });
  assert.throws(() => buildDiscussionPost({ parentPostId: null, subject: " ", message: "x" }), /subject/);
  assert.deepEqual(contentCompletionBody("2026-11-30T00:00:00.000Z"), {
    CompletedDate: "2026-11-30T00:00:00.000Z",
  });
});

test("calendar, progress, locker, and page helpers stay on the documented shapes", () => {
  const events = mapCalendarEvents({
    Items: [
      {
        CalendarEventId: 5,
        Title: "Quiz 1",
        StartDateTime: "2026-12-01T17:00:00.000Z",
        EndDateTime: "2026-12-01T18:00:00.000Z",
        OrgUnitId: 10,
        AssociatedEntity: { AssociatedEntityType: "D2L.LE.Quizzing.Quiz", AssociatedEntityId: 8 },
      },
    ],
  });
  assert.equal(events[0]?.title, "Quiz 1");
  assert.equal(events[0]?.associated?.id, 8);
  const window = calendarWindow(new Date("2026-11-30T00:00:00.000Z"), 7);
  assert.equal(window.end, "2026-12-07T00:00:00.000Z");

  const progress = joinTopicProgress(
    [
      { id: 1, title: "Week 1", kind: "topic" },
      { id: 2, title: "Module", kind: "module" },
    ],
    [{ ObjectId: 1, CompletionDate: "2026-11-01T00:00:00.000Z" }],
  );
  assert.deepEqual(progress, [
    { topicId: 1, title: "Week 1", completedAt: "2026-11-01T00:00:00.000Z" },
  ]);

  assert.equal(lockerApiPath("folder/file.pdf"), "/locker/myLocker/folder/file.pdf");
  assert.throws(() => lockerApiPath("../secret"), /\.\./);

  assert.throws(
    () => normalizeLearnPath("https://learn.uwaterloo.ca", "https://evil.example/d2l"),
    /learn\.uwaterloo\.ca/,
  );
  const page = parsePage(
    `<html><title>Rubrics</title><body><a href="/d2l/x" onclick="PreviewRubric('12')">A</a></body></html>`,
    "/d2l/lp/rubrics/list.d2l",
  );
  assert.equal(page.title, "Rubrics");
  assert.equal(page.links[0]?.onclick, "PreviewRubric('12')");
  assert.deepEqual(parseCourseRubricIds(`PreviewRubric(&#39;99&#39;, 'A1')`), [99]);
});

test("closed-folder history rows keep file ids from viewFile links", () => {
  const encoded = Buffer.from("123456", "utf8").toString("base64");
  const html = `
    <table><tr><th>Submission ID</th></tr>
    <tr><td>555001</td><td>Sep 20, 2026 5:43 PM</td><td>
      <a href="/d2l/common/viewFile.d2lfile/Database/${encoded}/a1.pdf">a1.pdf</a> (28.47 KB)
    </td></tr></table>`;
  const rows = parseHistoryPage(html);
  assert.equal(rows[0]?.id, 555001);
  assert.equal(rows[0]?.files[0]?.id, 123456);
  assert.equal(rows[0]?.files[0]?.name, "a1.pdf");
});

test("Crowdmark question scores attach to questions and PDF links stay on-host", () => {
  const scores = extractQuestionScores({
    data: { id: "a", type: "assessments" },
    included: [
      { id: "q1", type: "questions", attributes: { label: "Q1", "max-points": 10, text: "Derive it" } },
      {
        id: "s1",
        type: "scores",
        attributes: { points: 8, comment: "close" },
        relationships: { question: { data: { id: "q1", type: "questions" } } },
      },
    ],
  });
  assert.equal(scores[0]?.score, 8);
  assert.equal(scores[0]?.maxPoints, 10);
  assert.equal(scores[0]?.comment, "close");

  const host = "https://app.crowdmark.com";
  const candidates = annotatedPdfCandidates(
    {
      included: [
        { id: "b1", type: "booklets", attributes: { "pdf-url": "https://app.crowdmark.com/files/mine.pdf" } },
      ],
      links: { evil: "https://evil.example/mine.pdf" },
    },
    host,
  );
  assert.ok(candidates.includes("/files/mine.pdf"));
  assert.ok(candidates.includes("/api/v2/booklets/b1/pdf"));
  assert.equal(candidates.some((path) => path.includes("evil.example")), false);
});

test("session backend stays a local file unless https Redis is configured", () => {
  assert.equal(sessionBackendKindForEnv({}), "file");
  assert.equal(
    sessionBackendKindForEnv({
      UPSTASH_REDIS_REST_URL: "http://insecure.example",
      UPSTASH_REDIS_REST_TOKEN: "secret",
    }),
    "file",
  );
  assert.equal(
    sessionBackendKindForEnv({
      UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "secret",
    }),
    "redis",
  );
  assert.equal(sessionBackendKindForEnv({ VERCEL: "1" }), "memory");
});
