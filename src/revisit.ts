import { key, object, time } from "./activity.js";
import { archived, digest, writeOnce } from "./dispatch.js";
import { readJSON } from "./ingest.js";
import { compare } from "./observations.js";

type Report = Awaited<ReturnType<typeof archived>>["report"];

interface Question {
  id: string;
  topic: string;
}
interface Sample {
  id: string;
  question: string;
  session: string;
  clip: string;
  subject: string;
  version: string;
  note: string;
}
type AnswerKind = "direct" | "fragment" | "imported_question" | "on_site_note";
interface RevisitAnswer {
  id: string;
  question: string;
  sample: string | null;
  seat: string;
  kind: AnswerKind;
  received: number;
  text: string;
}
interface Consent {
  id: string;
  session: string;
  clip: string;
  audience: string;
  granted: boolean;
  recorded: number;
}
interface Closure {
  closedAt: number;
}
interface RevisitFile {
  schema: string;
  show: string;
  report: string;
  questions: Question[];
  samples: Sample[];
  answers: RevisitAnswer[];
  consents: Consent[];
  closure: Closure | null;
}

const invalidKinds: AnswerKind[] = ["fragment", "imported_question", "on_site_note"];

function list<T>(raw: unknown, maximum: number, label: string, read: (x: unknown) => T) {
  if (!Array.isArray(raw) || raw.length > maximum) throw new Error("invalid " + label + " collection");
  return raw.map(read);
}

function description(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value) > 2048) {
    throw new Error("invalid " + label);
  }
  return value.normalize("NFC");
}

function hash64(value: unknown, label: string) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error("invalid " + label + " hash");
  return value;
}

function question(raw: unknown): Question {
  const row = object(raw, ["id", "topic"], "revisit question");
  return { id: key(row.id, "revisit question"), topic: key(row.topic, "topic") };
}

function sample(raw: unknown): Sample {
  const row = object(raw, ["id", "question", "session", "clip", "subject", "version", "note"], "revisit sample");
  return {
    id: key(row.id, "revisit sample"), question: key(row.question, "question"),
    session: key(row.session, "session"), clip: key(row.clip, "clip"),
    subject: key(row.subject, "sample subject"), version: key(row.version, "sample version"),
    note: description(row.note, "sample note"),
  };
}

function answer(raw: unknown): RevisitAnswer {
  const row = object(raw, ["id", "question", "sample", "seat", "kind", "received", "text"], "revisit answer");
  if (row.kind !== "direct" && !invalidKinds.includes(row.kind as AnswerKind)) {
    throw new Error("invalid revisit answer kind");
  }
  return {
    id: key(row.id, "revisit answer"), question: key(row.question, "question"),
    sample: row.sample === null ? null : key(row.sample, "answer sample"),
    seat: key(row.seat, "answer seat"), kind: row.kind as AnswerKind,
    received: time(row.received, "answer receipt"), text: description(row.text, "answer text"),
  };
}

function consent(raw: unknown): Consent {
  const row = object(raw, ["id", "session", "clip", "audience", "granted", "recorded"], "clip consent");
  if (typeof row.granted !== "boolean") throw new Error("invalid consent grant");
  return {
    id: key(row.id, "consent"), session: key(row.session, "session"), clip: key(row.clip, "clip"),
    audience: key(row.audience, "audience"), granted: row.granted,
    recorded: time(row.recorded, "consent receipt"),
  };
}

async function source(path: string): Promise<RevisitFile> {
  const data = object(await readJSON(path),
    ["schema", "show", "report", "questions", "samples", "answers", "consents", "closure"], "revisit file");
  if (data.schema !== "show-revisit/1") throw new Error("unknown revisit log");
  const questions = list(data.questions, 1000, "revisit question", question)
    .sort((a, b) => compare(a.id, b.id));
  if (new Set(questions.map(row => row.id)).size !== questions.length) {
    throw new Error("duplicate revisit question");
  }
  const samples = list(data.samples, 10_000, "revisit sample", sample)
    .sort((a, b) => compare(a.id, b.id));
  if (new Set(samples.map(row => row.id)).size !== samples.length) {
    throw new Error("duplicate revisit sample");
  }
  const answers = list(data.answers, 40_000, "revisit answer", answer)
    .sort((a, b) => a.received - b.received || compare(a.id, b.id));
  const consents = list(data.consents, 20_000, "consent", consent)
    .sort((a, b) => compare(a.id, b.id));
  if (new Set(consents.map(row => row.id)).size !== consents.length) {
    throw new Error("duplicate consent record");
  }
  let closure: Closure | null = null;
  if (data.closure !== null && data.closure !== undefined) {
    const row = object(data.closure, ["closedAt"], "revisit closure");
    closure = { closedAt: time(row.closedAt, "closure time") };
  }
  return {
    schema: data.schema, show: key(data.show, "show"), report: hash64(data.report, "report"),
    questions, samples, answers, consents, closure,
  };
}

export type SampleStatus = "answered" | "pending" | "unanswered";

interface SampleView {
  id: string;
  question: string;
  session: string;
  clip: string;
  subject: string;
  version: string;
  note: string;
  access: "public" | "internal";
  window: { start: number; end: number };
  status: SampleStatus;
  finalized: boolean;
  direct: { id: string; seat: string; received: number; text: string }[];
}

export interface RevisitReview {
  schema: "show-revisit-review/1";
  show: string;
  report: string;
  cutoff: number;
  source: string;
  closed: boolean;
  questions: { id: string; topic: string; missed: boolean }[];
  samples: SampleView[];
  invalid: { answer: RevisitAnswer; reason: string }[];
  extras: { answer: RevisitAnswer; reason: string }[];
  consents: {
    id: string;
    session: string;
    clip: string;
    audience: string;
    granted: boolean;
    recorded: number;
  }[];
  consentExtras: { consent: Consent; reason: string }[];
  publicConsent: { id: string; audiences: { audience: string; granted: boolean; recorded: number }[] }[];
}

function uniqueAnswers(answers: RevisitAnswer[]) {
  const present = new Set<string>();
  const byId = new Map<string, Set<string>>();
  for (const row of answers) {
    const fingerprint = digest(row);
    present.add(fingerprint);
    const values = byId.get(row.id) ?? new Set<string>();
    values.add(fingerprint);
    byId.set(row.id, values);
  }
  const extras: { answer: RevisitAnswer; reason: string }[] = [];
  const accepted: RevisitAnswer[] = [];
  for (const row of answers) {
    const fingerprint = digest(row);
    if (!present.delete(fingerprint)) continue;
    if ((byId.get(row.id)?.size ?? 0) > 1) extras.push({ answer: row, reason: "competing_answer_id" });
    else accepted.push(row);
  }
  return { accepted, extras };
}

export async function revisit(archive: string, incoming: string, cutoff: number): Promise<RevisitReview> {
  const [issued, paper] = await Promise.all([archived(archive), source(incoming)]);
  if (paper.report !== issued.checksum || paper.show !== issued.report.show) {
    throw new Error("revisit file cites another archive");
  }
  time(cutoff, "revisit cutoff", issued.report.cutoff);
  const closed = paper.closure !== null && paper.closure.closedAt <= cutoff;
  if (paper.closure !== null && paper.closure.closedAt > cutoff) {
    throw new Error("closure beyond revisit cutoff");
  }

  const questionRows = new Map(paper.questions.map(row => [row.id, row]));
  const topicsAnswered = new Set(
    issued.report.sessions.flatMap(session =>
      session.events.filter(event => event.type === "answer").map(event => event.topic)));
  const questions = paper.questions.map(row => ({
    id: row.id, topic: row.topic, missed: !topicsAnswered.has(row.topic),
  }));

  const clipIndex = new Map(issued.report.clips.map(row => [row.session + "/" + row.id, row]));
  const seats = new Set(
    issued.report.sessions.flatMap(session => session.events.map(event => event.seat)));
  const sampleRows = new Map<string, Sample>();
  for (const row of paper.samples) {
    if (!questionRows.has(row.question)) throw new Error("sample binds unknown question");
    const clip = clipIndex.get(row.session + "/" + row.clip);
    if (!clip || clip.status === "duplicate_clip" || clip.status === "conflicting_evidence") {
      throw new Error("sample is not a comparable clip in the archive");
    }
    sampleRows.set(row.id, row);
  }

  const invalid: RevisitReview["invalid"] = [];
  const { accepted, extras } = uniqueAnswers(paper.answers);
  const directBySample = new Map<string, RevisitAnswer[]>();
  for (const row of accepted) {
    if (row.received > cutoff) continue;
    let reason: string | undefined;
    if (row.received < issued.report.cutoff) reason = "before_revisit";
    else if (!questionRows.has(row.question)) reason = "unknown_question";
    else if (!seats.has(row.seat)) reason = "unknown_seat";
    else if (row.sample === null) reason = "sample_required";
    else if (!sampleRows.has(row.sample)) reason = "unknown_sample";
    else if (sampleRows.get(row.sample)!.question !== row.question) reason = "question_sample_mismatch";
    else if (row.kind !== "direct") reason = "not_a_direct_answer";
    if (reason) {
      invalid.push({ answer: row, reason });
      continue;
    }
    const group = directBySample.get(row.sample!) ?? [];
    group.push(row);
    directBySample.set(row.sample!, group);
  }

  const samples: SampleView[] = paper.samples.map(row => {
    const clip = clipIndex.get(row.session + "/" + row.clip)!;
    const direct = (directBySample.get(row.id) ?? [])
      .sort((a, b) => a.received - b.received || compare(a.id, b.id))
      .map(item => ({ id: item.id, seat: item.seat, received: item.received, text: item.text }));
    const status: SampleStatus = direct.length ? "answered" : closed ? "unanswered" : "pending";
    return {
      id: row.id, question: row.question, session: row.session, clip: row.clip,
      subject: row.subject, version: row.version, note: row.note,
      access: (clip.status === "internal" ? "internal" : "public") as "internal" | "public",
      window: clip.window, status, finalized: closed, direct,
    };
  }).sort((a, b) => compare(a.id, b.id));

  const consentExtras: RevisitReview["consentExtras"] = [];
  const validConsents: RevisitReview["consents"] = [];
  for (const row of paper.consents) {
    if (row.recorded > cutoff) continue;
    if (!clipIndex.has(row.session + "/" + row.clip)) {
      consentExtras.push({ consent: row, reason: "unknown_clip" });
      continue;
    }
    validConsents.push({ id: row.id, session: row.session, clip: row.clip,
      audience: row.audience, granted: row.granted, recorded: row.recorded });
  }
  const consentByClip = new Map<string, RevisitReview["consents"]>();
  for (const row of validConsents) {
    const id = row.session + "/" + row.clip;
    const group = consentByClip.get(id) ?? [];
    group.push(row);
    consentByClip.set(id, group);
  }
  const publicConsent: RevisitReview["publicConsent"] = [...consentByClip.keys()]
    .sort(compare)
    .filter(id => clipIndex.get(id)?.status === "public")
    .map(id => ({
      id,
      audiences: [...new Map(consentByClip.get(id)!.map(row => [row.audience, row])).values()]
        .sort((a, b) => compare(a.audience, b.audience))
        .map(row => ({ audience: row.audience, granted: row.granted, recorded: row.recorded })),
    }));

  return {
    schema: "show-revisit-review/1", show: paper.show, report: issued.checksum, cutoff,
    source: digest(paper), closed, questions, samples,
    invalid: invalid.sort((a, b) => compare(a.answer.id, b.answer.id)),
    extras: extras.sort((a, b) => compare(a.answer.id, b.answer.id)),
    consents: validConsents.sort((a, b) => compare(a.id, b.id)),
    consentExtras: consentExtras.sort((a, b) => compare(a.consent.id, b.consent.id)),
    publicConsent,
  };
}

export async function issueRevisit(archive: string, incoming: string, cutoff: number, path: string) {
  const review = await revisit(archive, incoming, cutoff);
  const envelope = { checksum: digest(review), review };
  await writeOnce(path, envelope);
  return envelope;
}

export async function issuedRevisit(path: string) {
  const envelope = object(await readJSON(path, 32 * 1024 * 1024), ["checksum", "review"], "revisit envelope");
  const checksum = hash64(envelope.checksum, "revisit");
  if (checksum !== digest(envelope.review)) throw new Error("revisit checksum mismatch");
  const review = object(envelope.review,
    ["schema", "show", "report", "cutoff", "source", "closed", "questions", "samples",
      "invalid", "extras", "consents", "consentExtras", "publicConsent"], "revisit review");
  if (review.schema !== "show-revisit-review/1") throw new Error("invalid revisit review version");
  key(review.show, "show");
  hash64(review.report, "report");
  hash64(review.source, "revisit source");
  time(review.cutoff, "cutoff");
  if (typeof review.closed !== "boolean") throw new Error("invalid revisit closure flag");
  for (const name of ["questions", "samples", "invalid", "extras", "consents", "consentExtras", "publicConsent"]) {
    if (!Array.isArray(review[name])) throw new Error("invalid revisit section " + name);
  }
  return { checksum, review: review as unknown as RevisitReview };
}

export async function verifyRevisit(archive: string, incoming: string, path: string) {
  const sealed = await issuedRevisit(path);
  const checksum = digest(await revisit(archive, incoming, sealed.review.cutoff));
  if (checksum !== sealed.checksum) throw new Error("revisit review has changed");
  return { verified: true, checksum: sealed.checksum };
}

export async function revisitChanges(before: string, after: string) {
  const [a, b] = await Promise.all([issuedRevisit(before), issuedRevisit(after)]);
  if (a.review.show !== b.review.show || a.review.report !== b.review.report) {
    throw new Error("revisit reviews belong to different rounds");
  }
  if (a.review.cutoff > b.review.cutoff) throw new Error("revisit reviews are out of receipt order");
  const left = new Map(a.review.samples.map(row => [row.id, row]));
  const right = new Map(b.review.samples.map(row => [row.id, row]));
  const changed = [...new Set([...left.keys(), ...right.keys()])].sort(compare)
    .flatMap(id => {
      const old = left.get(id) ?? null;
      const next = right.get(id) ?? null;
      if (digest(old) === digest(next)) return [];
      return [{
        id,
        before: old ? { status: old.status, finalized: old.finalized } : null,
        after: next ? { status: next.status, finalized: next.finalized } : null,
      }];
    });
  return {
    show: a.review.show, report: a.review.report,
    before: a.checksum, after: b.checksum,
    closedBefore: a.review.closed, closedAfter: b.review.closed,
    changed,
    consentChanged: digest(a.review.publicConsent) !== digest(b.review.publicConsent),
  };
}

export async function revisitPublic(path: string) {
  const { checksum, review } = await issuedRevisit(path);
  if (!review.closed) throw new Error("revisit is not closed");
  return {
    schema: "show-revisit-public/1",
    show: review.show, report: review.report, checksum,
    questions: review.questions.map(row => ({ id: row.id, topic: row.topic, missed: row.missed })),
    available: review.samples
      .filter(row => row.access === "public")
      .map(row => ({
        id: row.id, question: row.question, session: row.session, clip: row.clip,
        subject: row.subject, version: row.version, window: row.window, status: row.status,
        answers: row.direct.map(item => ({ id: item.id, seat: item.seat, received: item.received })),
      })),
  };
}
