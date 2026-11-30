/**
 * Per-question Crowdmark scores and annotated-PDF links.
 *
 * Crowdmark's student app (`app.crowdmark.com`) speaks JSON:API under `/api/v2`. Question
 * points show up on `questions`, `responses`, and `scores` resources depending on the include
 * set, so this walks the document rather than assuming one shape. PDF links are kept only when
 * they resolve on the same Crowdmark host.
 */

export interface QuestionScore {
  questionId: string;
  label: string | null;
  prompt: string | null;
  maxPoints: number | null;
  score: number | null;
  comment: string | null;
}

interface Resource {
  id?: string | number;
  type?: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: { id?: string | number; type?: string } | Array<{ id?: string | number; type?: string }> | null }>;
}

export function extractQuestionScores(payload: unknown): QuestionScore[] {
  const resources = collectResources(payload);
  const questions = resources.filter((resource) => /question/i.test(resource.type ?? ""));
  const scores = resources.filter((resource) => /score/i.test(resource.type ?? ""));
  const responses = resources.filter((resource) => /response/i.test(resource.type ?? ""));

  const scoreByQuestion = new Map<string, { score: number | null; comment: string | null }>();
  const attach = (questionId: string | null, score: number | null, comment: string | null) => {
    if (!questionId) return;
    const existing = scoreByQuestion.get(questionId);
    if (!existing || (existing.score === null && score !== null)) {
      scoreByQuestion.set(questionId, { score, comment });
    }
  };

  for (const score of scores) {
    attach(
      relId(score, "question"),
      numberAttr(score, "points", "value", "score", "earned-points", "earned_points"),
      stringAttr(score, "comment", "feedback", "annotation"),
    );
  }
  for (const response of responses) {
    attach(
      relId(response, "question"),
      numberAttr(response, "score", "points", "earned-points", "earned_points"),
      stringAttr(response, "comment", "feedback"),
    );
  }

  const rows = (questions.length > 0 ? questions : resources.filter((resource) => numberAttr(resource, "max-points", "max_points", "points-possible") !== null))
    .map((question): QuestionScore => {
      const id = String(question.id ?? "");
      const linked = scoreByQuestion.get(id);
      return {
        questionId: id,
        label: stringAttr(question, "label", "name", "title"),
        prompt: stringAttr(question, "text", "prompt", "body"),
        maxPoints: numberAttr(question, "max-points", "max_points", "points-possible", "points_possible"),
        score: linked?.score ?? numberAttr(question, "score", "points", "earned-points"),
        comment: linked?.comment ?? stringAttr(question, "comment", "feedback"),
      };
    })
    .filter((row) => row.questionId || row.label || row.score !== null);

  rows.sort((a, b) => (a.label ?? a.questionId).localeCompare(b.label ?? b.questionId, undefined, { numeric: true }));
  return rows;
}

/** Same-origin PDF paths mentioned on a Crowdmark document, plus booklet PDF fallbacks. */
export function annotatedPdfCandidates(payload: unknown, host: string): string[] {
  const found: string[] = [];
  const visit = (value: unknown, keyHint: string): void => {
    if (typeof value === "string") {
      if (!/pdf|annotated|booklet|download|results/i.test(`${keyHint} ${value}`)) return;
      const path = sameOriginPath(host, value);
      if (path && /pdf|annotated|booklet|download|results/i.test(`${keyHint} ${path}`)) found.push(path);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, keyHint);
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) visit(child, key);
    }
  };
  visit(payload, "");

  for (const resource of collectResources(payload)) {
    if (!/booklet/i.test(resource.type ?? "") || resource.id === undefined) continue;
    const id = encodeURIComponent(String(resource.id));
    found.push(`/api/v2/booklets/${id}/pdf`, `/api/v2/booklets/${id}.pdf`);
  }
  return [...new Set(found)];
}

function sameOriginPath(host: string, value: string): string | null {
  try {
    const base = new URL(host);
    const target = new URL(value, base);
    if (target.protocol !== "https:" || target.origin !== base.origin) return null;
    if (target.username || target.password) return null;
    return `${target.pathname}${target.search}`;
  } catch {
    return null;
  }
}

function collectResources(payload: unknown): Resource[] {
  const out: Resource[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Resource & { data?: unknown; included?: unknown };
    if (record.type || record.attributes) out.push(record);
    if ("data" in record) visit(record.data);
    if ("included" in record) visit(record.included);
  };
  visit(payload);
  return out;
}

function relId(resource: Resource, key: string): string | null {
  const data = resource.relationships?.[key]?.data;
  if (data && !Array.isArray(data) && data.id !== undefined) return String(data.id);
  return null;
}

function attrs(resource: Resource): Record<string, unknown> {
  return resource.attributes ?? (resource as unknown as Record<string, unknown>);
}

function stringAttr(resource: Resource, ...keys: string[]): string | null {
  const source = attrs(resource);
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function numberAttr(resource: Resource, ...keys: string[]): number | null {
  const source = attrs(resource);
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}
