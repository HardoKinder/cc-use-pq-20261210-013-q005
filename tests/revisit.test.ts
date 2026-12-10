import assert from "node:assert/strict";
import { test } from "node:test";
import { digest, issue } from "../src/dispatch.js";
import {
  issueRevisit, issuedRevisit, revisit, revisitChanges, revisitPublic, verifyRevisit,
} from "../src/revisit.js";
import {
  answer, available, checksumSource, close, fixture,
} from "./fixture.js";

const secondSession = (checksumSource + answer + close).replaceAll("Demo", "Other");
const secondCheck = { ...available, id: "Other", session: "Other" };

async function desk() {
  const w = await fixture(
    checksumSource + secondSession.replace(answer + close, ""),
    answer + close + (answer + close).replaceAll("Demo", "Other"),
    [available, secondCheck]);
  const archive = w.get("report.json");
  const sealed = await issue(w.input, 25, archive);
  return { w, archive, checksum: sealed.checksum };
}

function doc(checksum: string, overrides: Record<string, unknown> = {}) {
  return {
    schema: "show-revisit/1", show: "SchoolShow", report: checksum,
    questions: [{ id: "Q1", topic: "MissingTopic" }],
    samples: [
      { id: "S1", question: "Q1", session: "Demo", clip: "Main", subject: "Math",
        version: "Graph", note: "主版本现场", },
      { id: "S2", question: "Q1", session: "Demo", clip: "Main", subject: "Math",
        version: "Table", note: "另一展示版本" },
    ],
    answers: [], consents: [], closure: null, ...overrides,
  };
}

test("revisit binds to a real missed question and comparable archive clips", async t => {
  const { w, archive, checksum } = await desk();
  t.after(w.close);
  const path = w.get("revisit.json");
  await w.json("revisit.json", doc(checksum));
  const review = await revisit(archive, path, 30);
  assert.equal(review.closed, false);
  assert.deepEqual(review.questions, [{ id: "Q1", topic: "MissingTopic", missed: true }]);
  assert.deepEqual(review.samples.map(row => row.status), ["pending", "pending"]);
  assert.deepEqual(review.samples.map(row => row.finalized), [false, false]);

  await w.json("revisit.json", doc(checksum, { questions: [{ id: "Q1", topic: "Limits" }] }));
  const covered = await revisit(archive, path, 30);
  assert.equal(covered.questions[0].missed, false);

  await w.json("revisit.json", doc(checksum, {
    samples: [{ id: "S1", question: "Q1", session: "Demo", clip: "Ghost", subject: "Math",
      version: "Graph", note: "不存在的片段" }],
  }));
  await assert.rejects(revisit(archive, path, 30), /comparable clip/);

  await w.json("revisit.json", doc(checksum, { report: "0".repeat(64) }));
  await assert.rejects(revisit(archive, path, 30), /another archive/);
});

test("fragmented, imported and on-site material never counts as a valid answer", async t => {
  const { w, archive, checksum } = await desk();
  t.after(w.close);
  const path = w.get("revisit.json");
  const answers = [
    { id: "A1", question: "Q1", sample: "S1", seat: "Host", kind: "fragment",
      received: 26, text: "分块回答的第一段" },
    { id: "A2", question: "Q1", sample: "S1", seat: "Host", kind: "imported_question",
      received: 26, text: "其它队现场的提问" },
    { id: "A3", question: "Q1", sample: "S1", seat: "Host", kind: "on_site_note",
      received: 27, text: "此前的现场摘录" },
  ];
  await w.json("revisit.json", doc(checksum, { answers }));
  const open = await revisit(archive, path, 30);
  assert.deepEqual(open.invalid.map(row => row.reason),
    ["not_a_direct_answer", "not_a_direct_answer", "not_a_direct_answer"]);
  assert.equal(open.samples.find(row => row.id === "S1")!.status, "pending");

  await w.json("revisit.json", doc(checksum, { answers: [
    ...answers,
    { id: "A4", question: "Q1", sample: "S1", seat: "Host", kind: "direct",
      received: 28, text: "针对漏问问题的正面答复" },
  ] }));
  const answered = await revisit(archive, path, 30);
  assert.equal(answered.samples.find(row => row.id === "S1")!.status, "answered");
  assert.equal(answered.samples.find(row => row.id === "S2")!.status, "pending");
});

test("subject and version groups are judged separately and closure finalizes results", async t => {
  const { w, archive, checksum } = await desk();
  t.after(w.close);
  const path = w.get("revisit.json");
  const answers = [
    { id: "A1", question: "Q1", sample: "S1", seat: "Host", kind: "direct",
      received: 26, text: "只回应 Graph 版本" },
    { id: "A2", question: "Q1", sample: "S2", seat: "Host", kind: "direct",
      received: 26, text: "另一版本的答复" },
  ];
  await w.json("revisit.json", doc(checksum, { answers }));
  const before = await issueRevisit(archive, path, 30, w.get("open.json"));
  assert.equal(before.review.closed, false);
  await assert.rejects(revisitPublic(w.get("open.json")), /not closed/);
  assert.deepEqual(before.review.samples.map(row => row.status), ["answered", "answered"]);

  await w.json("revisit.json", doc(checksum, { answers: [answers[0]], closure: { closedAt: 31 } }));
  const sealed = await issueRevisit(archive, path, 32, w.get("closed.json"));
  assert.equal(sealed.review.closed, true);
  assert.deepEqual(sealed.review.samples.map(row => [row.status, row.finalized]),
    [["answered", true], ["unanswered", true]]);
  assert.equal((await verifyRevisit(archive, path, w.get("closed.json"))).verified, true);

  await w.json("revisit.json", doc(checksum, { answers: [answers[0]], closure: { closedAt: 40 } }));
  await assert.rejects(revisit(archive, path, 32), /closure beyond/);
});

test("same-session supplements show which samples changed and audience consent for releases", async t => {
  const { w, archive, checksum } = await desk();
  t.after(w.close);
  const path = w.get("revisit.json");
  await w.json("revisit.json", doc(checksum, {
    answers: [{ id: "A1", question: "Q1", sample: "S1", seat: "Host", kind: "direct",
      received: 26, text: "先答复 S1" }],
    consents: [
      { id: "C1", session: "Demo", clip: "Main", audience: "HallA", granted: true, recorded: 27 },
      { id: "C2", session: "Demo", clip: "Main", audience: "HallB", granted: false, recorded: 27 },
      { id: "C3", session: "Other", clip: "Main", audience: "HallA", granted: true, recorded: 27 },
      { id: "C4", session: "Ghost", clip: "Main", audience: "HallA", granted: true, recorded: 27 },
    ],
  }));
  const first = w.get("round1.json");
  await issueRevisit(archive, path, 30, first);
  const review = await issuedRevisit(first);
  assert.deepEqual(review.review.consentExtras.map(row => [row.consent.id, row.reason]),
    [["C4", "unknown_clip"]]);
  const demoConsent = review.review.publicConsent.find(row => row.id === "Demo/Main")!;
  assert.deepEqual(demoConsent.audiences, [
    { audience: "HallA", granted: true, recorded: 27 },
    { audience: "HallB", granted: false, recorded: 27 },
  ]);

  await w.json("revisit.json", doc(checksum, {
    answers: [
      { id: "A1", question: "Q1", sample: "S1", seat: "Host", kind: "direct",
        received: 26, text: "先答复 S1" },
      { id: "A2", question: "Q1", sample: "S2", seat: "Host", kind: "direct",
        received: 29, text: "补录时答复 S2" },
    ],
    consents: [
      { id: "C1", session: "Demo", clip: "Main", audience: "HallA", granted: true, recorded: 27 },
      { id: "C2", session: "Demo", clip: "Main", audience: "HallB", granted: true, recorded: 29 },
      { id: "C3", session: "Other", clip: "Main", audience: "HallA", granted: true, recorded: 27 },
    ],
  }));
  const second = w.get("round2.json");
  await issueRevisit(archive, path, 31, second);
  const delta = await revisitChanges(first, second);
  assert.deepEqual(delta.changed.map(row => [row.id, row.before!.status, row.after!.status]),
    [["S2", "pending", "answered"]]);
  assert.equal(delta.consentChanged, true);

  const same = await revisitChanges(first, first);
  assert.deepEqual(same.changed, []);
  assert.equal(same.consentChanged, false);
  await assert.rejects(revisitChanges(second, first), /out of receipt order/);
});

test("internal-only samples stay out of the public list and carry no original byte references", async t => {
  const internalClip = checksumSource.replace('"public"', '"internal"');
  const w2 = await fixture(internalClip, answer + close, [available]);
  t.after(w2.close);
  const archive = w2.get("internal-report.json");
  const sealed = await issue(w2.input, 25, archive);
  const path = w2.get("revisit.json");
  await w2.json("revisit.json", {
    schema: "show-revisit/1", show: "SchoolShow", report: sealed.checksum,
    questions: [{ id: "Q1", topic: "MissingTopic" }],
    samples: [{ id: "S1", question: "Q1", session: "Demo", clip: "Main", subject: "Math",
      version: "Graph", note: "仅内部复盘" }],
    answers: [{ id: "A1", question: "Q1", sample: "S1", seat: "Host", kind: "direct",
      received: 26, text: "正确但内部的答复" }],
    consents: [], closure: { closedAt: 28 },
  });
  const audit = w2.get("audit.json");
  await issueRevisit(archive, path, 30, audit);
  const full = await issuedRevisit(audit);
  assert.equal(full.review.samples[0].access, "internal");
  const open = await revisitPublic(audit);
  assert.deepEqual(open.available, []);
  const serialized = JSON.stringify(open);
  assert.ok(!serialized.includes("span"));
  assert.ok(!serialized.includes("begin"));
  assert.ok(!/note|说明/.test(serialized));
});

test("public projection exposes only closed public samples without answer text or source spans", async t => {
  const { w, archive, checksum } = await desk();
  t.after(w.close);
  const path = w.get("revisit.json");
  await w.json("revisit.json", doc(checksum, {
    answers: [{ id: "A1", question: "Q1", sample: "S1", seat: "Host", kind: "direct",
      received: 26, text: "公开答复正文不得外泄到投影" }],
    closure: { closedAt: 28 },
  }));
  const audit = w.get("audit.json");
  await issueRevisit(archive, path, 30, audit);
  const open = await revisitPublic(audit);
  assert.equal(open.schema, "show-revisit-public/1");
  const ids = open.available.map(row => row.id);
  assert.deepEqual(ids, ["S1", "S2"]);
  assert.equal(open.available[0].status, "answered");
  assert.equal(open.available[1].status, "unanswered");
  const serialized = JSON.stringify(open);
  assert.ok(!serialized.includes("span"));
  assert.ok(!serialized.includes("公开答复正文不得外泄到投影"));
  assert.ok(!serialized.includes("note"));
  assert.ok(open.available.every(row => !("direct" in row)));
});

test("misplaced, early and duplicate answer identifiers are quarantined", async t => {
  const { w, archive, checksum } = await desk();
  t.after(w.close);
  const path = w.get("revisit.json");
  const base = { question: "Q1", seat: "Host", kind: "direct", received: 26, text: "答复" };
  await w.json("revisit.json", doc(checksum, { answers: [
    { ...base, id: "A1", sample: "S1" },
    { ...base, id: "A1", sample: "S2", text: "同号不同内容" },
    { ...base, id: "A2", sample: "Ghost" },
    { ...base, id: "A3", sample: "S1", seat: "Unregistered" },
    { ...base, id: "A4", sample: "S1", received: 10 },
    { ...base, id: "A5", sample: null, text: "没有样本的答复" },
  ] }));
  const review = await revisit(archive, path, 30);
  assert.deepEqual(review.extras.map(row => [row.answer.id, row.reason]),
    [["A1", "competing_answer_id"], ["A1", "competing_answer_id"]]);
  assert.deepEqual(review.invalid.map(row => [row.answer.id, row.reason]),
    [["A2", "unknown_sample"], ["A3", "unknown_seat"],
      ["A4", "before_revisit"], ["A5", "sample_required"]]);
  assert.equal(review.samples.find(row => row.id === "S1")!.status, "pending");
  assert.equal(digest(await revisit(archive, path, 30)), digest(review));
});
