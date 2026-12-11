import assert from "node:assert/strict";
import { test } from "node:test";
import { issue } from "../src/dispatch.js";
import {
  compareRevisits, issuedAudit, issueRevisit, revisit, revisitPublic, verifyRevisit,
} from "../src/revisit.js";
import {
  available, checksumSource, fixture, frame,
} from "./fixture.js";
import type { RevisitResponse, SampleRef } from "../src/revisit.js";

const internalClip = frame("clip", 4, { seat: "Presenter", clip: "Private", start: 12, end: 18,
  access: "internal", minute: 19, received: 19 });
const answer5 = frame("answer", 5, { seat: "Host", topic: "Limits", text: "答辩内容",
  minute: 20, received: 20 });
const close6 = frame("close", 6, { seat: "Host", outcome: "complete", minute: 21, received: 24 });

async function desk() {
  const w = await fixture(checksumSource + internalClip, answer5 + close6, [available]);
  const report = w.get("handoff.json");
  const issued = await issue(w.input, 30, report);
  return { ...w, report, checksum: issued.checksum };
}

const mainSample: SampleRef = { session: "Demo", clip: "Main", subject: "ClassA", version: "V1" };
const privateSample: SampleRef = { session: "Demo", clip: "Private", subject: "ClassA", version: "V1" };
const otherVersion: SampleRef = { ...mainSample, version: "V2" };

function reply(id: string, sample: SampleRef, kind: RevisitResponse["kind"], received: number,
  extra: Partial<RevisitResponse> = {}): RevisitResponse {
  return {
    id, sample, kind, seat: "Host", received,
    parts: [id + " 正文"], note: "回访说明", ...extra,
  };
}

function campaign(overrides: Record<string, unknown> = {}) {
  return {
    id: "Callback1", topic: "Limits", opened: 31, closed: 40, moderators: ["Host"],
    samples: [mainSample, privateSample, otherVersion],
    responses: [], consents: [], releases: [], ...overrides,
  };
}

function document(campaigns: unknown[], checksum: string) {
  return { schema: "show-revisits/1", show: "SchoolShow", report: checksum, campaigns };
}

test("only complete answers on the bound question close a revisit case", async t => {
  const w = await desk();
  t.after(w.close);
  const rows: RevisitResponse[] = [
    reply("R1", mainSample, "fragment", 32),
    reply("R2", mainSample, "imported", 33),
    reply("R3", mainSample, "excerpt", 34),
    { ...reply("R4", mainSample, "answer", 35), topic: "OtherTopic" },
    reply("R5", mainSample, "answer", 36),
  ];
  await w.json("revisits.json", document([campaign({ responses: rows })], w.checksum));
  const open = await revisit(w.report, w.get("revisits.json"), 38);
  const openCampaign = open.campaigns[0];
  assert.equal(openCampaign.status, "open");
  assert.equal(openCampaign.cases
    .find(x => x.sample.clip === "Main" && x.sample.version === "V1")!.result, "open");
  const done = await revisit(w.report, w.get("revisits.json"), 40);
  const mainCase = done.campaigns[0].cases
    .find(x => x.sample.clip === "Main" && x.sample.version === "V1")!;
  assert.equal(mainCase.result, "answered");
  assert.deepEqual(mainCase.history.map(x => x.status),
    ["fragment_only", "imported_question", "excerpt_only", "topic_mismatch", "accepted"]);
  assert.equal(mainCase.answer, "R5 正文");
  const second = done.campaigns[0].cases
    .find(x => x.sample.clip === "Main" && x.sample.version === "V2")!;
  assert.equal(second.result, "unanswered");
});

test("appended chunks never assemble and conflicting full answers dispute the case", async t => {
  const w = await desk();
  t.after(w.close);
  const rows = [
    reply("F1", mainSample, "fragment", 32, { parts: ["半段"] }),
    reply("F2", mainSample, "fragment", 33, { parts: ["另半段"] }),
    reply("A1", otherVersion, "answer", 34, { parts: ["说法一"] }),
    reply("A2", otherVersion, "answer", 35, { parts: ["说法二"] }),
  ];
  await w.json("revisits.json", document([campaign({ responses: rows })], w.checksum));
  const review = await revisit(w.report, w.get("revisits.json"), 40);
  const cases = review.campaigns[0].cases;
  assert.equal(cases.find(x => x.sample.version === "V1")!.result, "unanswered");
  assert.equal(cases.find(x => x.sample.version === "V2")!.result, "disputed");
});

test("subject and version partitions are judged separately and never merged", async t => {
  const w = await desk();
  t.after(w.close);
  const alternateSubject: SampleRef = { ...mainSample, subject: "ClassB" };
  const rows = [
    reply("P1", mainSample, "answer", 32),
    reply("P2", alternateSubject, "answer", 33, { parts: ["同样正文"] }),
  ];
  await w.json("revisits.json",
    document([campaign({ samples: [mainSample, alternateSubject], responses: rows })], w.checksum));
  const review = await revisit(w.report, w.get("revisits.json"), 40);
  assert.deepEqual(review.campaigns[0].cases.map(x => [x.sample.subject, x.result]),
    [["ClassA", "answered"], ["ClassB", "answered"]]);
});

test("unknown questions, samples and unauthorized seats are rejected rather than counted", async t => {
  const w = await desk();
  t.after(w.close);
  const ghost: SampleRef = { session: "Demo", clip: "Ghost", subject: "ClassA", version: "V1" };
  const rows = [
    reply("Bad", ghost, "answer", 32),
    { ...reply("Stranger", mainSample, "answer", 33), seat: "OtherHost" },
  ];
  await w.json("revisits.json", document([
    campaign({ id: "Real", samples: [mainSample, ghost], responses: rows }),
    campaign({ id: "Imagined", topic: "Unasked", samples: [mainSample] }),
  ], w.checksum));
  const review = await revisit(w.report, w.get("revisits.json"), 40);
  assert.deepEqual(review.extras.map(x => (x as { reason: string }).reason).sort(),
    ["undeclared_partition", "unknown_sample", "unknown_topic"]);
  const real = review.campaigns.find(x => x.id === "Real")!;
  assert.equal(real.cases[0].history[0].status, "seat_not_authorized");
  assert.equal(real.cases[0].result, "unanswered");
  assert.equal(review.campaigns.find(x => x.id === "Imagined")!.status, "unknown_topic");
});

test("replays collapse and competing response ids never decide a case", async t => {
  const w = await desk();
  t.after(w.close);
  const one = reply("Dup", mainSample, "answer", 32);
  const rows = [one, one, { ...reply("Dup", mainSample, "answer", 33), parts: ["不同内容"] }];
  await w.json("revisits.json", document([campaign({ responses: rows })], w.checksum));
  const review = await revisit(w.report, w.get("revisits.json"), 40);
  assert.deepEqual(review.extras.map(x => (x as { reason: string }).reason),
    ["competing_response_id", "competing_response_id"]);
  assert.equal(review.campaigns[0].cases[0].result, "unanswered");
});

test("baseline issuance lists samples whose conclusion changed and checks audience consent", async t => {
  const w = await desk();
  t.after(w.close);
  const base = w.get("base.json");
  const next = w.get("next.json");
  const releases = [
    { id: "Rel1", session: "Demo", clip: "Main", audience: "Parents", issued: 37 },
    { id: "Rel2", session: "Demo", clip: "Main", audience: "Public", issued: 37 },
    { id: "Rel3", session: "Demo", clip: "Private", audience: "Staff", issued: 37 },
  ];
  const consents = [
    { id: "C1", session: "Demo", clip: "Main", audience: "Parents", granted: true, received: 36 },
    { id: "C2", session: "Demo", clip: "Main", audience: "Public", granted: false, received: 36 },
  ];
  await w.json("revisits.json",
    document([campaign({ samples: [mainSample], consents, releases })], w.checksum));
  const first = await issueRevisit(w.report, w.get("revisits.json"), 36, base);
  assert.equal(first.audit.campaigns[0].status, "open");
  await w.json("revisits.json",
    document([campaign({ samples: [mainSample], responses: [reply("Win", mainSample, "answer", 38)],
      consents, releases })],
      w.checksum));
  const second = await issueRevisit(w.report, w.get("revisits.json"), 40, next, base);
  assert.equal(second.audit.baseline, first.checksum);
  assert.deepEqual(second.audit.changed!.changed,
    [{ campaign: "Callback1", sample: mainSample, before: "open", after: "answered" }]);
  assert.deepEqual(second.audit.changed!.opened, []);
  assert.deepEqual(second.audit.changed!.closed, []);
  const statuses = Object.fromEntries(second.audit.campaigns[0].releases.map(x => [x.id, x.status]));
  assert.deepEqual(statuses, { Rel1: "consented", Rel2: "denied", Rel3: "internal_clip" });
  await w.json("revisits.json",
    document([campaign({ samples: [mainSample], responses: [reply("Win", mainSample, "answer", 38)],
      releases })], w.checksum));
  const noConsent = await issueRevisit(w.report, w.get("revisits.json"), 40, w.get("noconsent.json"));
  assert.equal(noConsent.audit.campaigns[0].releases.find(x => x.id === "Rel1")!.status,
    "missing_consent");
});

test("internal samples and explanatory text never reach the public list, even when judged correctly",
  async t => {
    const w = await desk();
    t.after(w.close);
    const rows = [
      reply("Ok1", mainSample, "answer", 32),
      reply("Ok2", privateSample, "answer", 33),
    ];
    await w.json("revisits.json", document([campaign({ responses: rows })], w.checksum));
    const sealed = w.get("sealed.json");
    await issueRevisit(w.report, w.get("revisits.json"), 40, sealed);
    const openAudit = await revisitPublic(sealed);
    assert.deepEqual(openAudit.campaigns[0].cases, [{ sample: mainSample, result: "answered" }]);
    const raw = JSON.stringify(openAudit);
    assert.ok(!raw.includes("Private"));
    assert.ok(!raw.includes("正文"));
    assert.ok(!raw.includes("span"));
    const full = (await issuedAudit(sealed)).audit;
    assert.equal(full.campaigns[0].cases.find(x => x.sample.clip === "Private")!.result, "answered");
  });

test("open campaigns are withheld from the public list until closure", async t => {
  const w = await desk();
  t.after(w.close);
  await w.json("revisits.json", document(
    [campaign({ closed: null, responses: [reply("Ok", mainSample, "answer", 32)] })], w.checksum));
  const sealed = w.get("open-campaign.json");
  await issueRevisit(w.report, w.get("revisits.json"), 40, sealed);
  assert.deepEqual((await revisitPublic(sealed)).campaigns, []);
});

test("issued audits can be verified, compared and reject tampering or wrong baselines", async t => {
  const w = await desk();
  t.after(w.close);
  const first = w.get("v1.json");
  const second = w.get("v2.json");
  await w.json("revisits.json", document([campaign({ samples: [mainSample] })], w.checksum));
  await issueRevisit(w.report, w.get("revisits.json"), 36, first);
  await w.json("revisits.json",
    document([campaign({ samples: [mainSample], responses: [reply("Win", mainSample, "answer", 37)] })],
      w.checksum));
  await issueRevisit(w.report, w.get("revisits.json"), 40, second, first);
  assert.equal((await verifyRevisit(w.report, w.get("revisits.json"), second, first)).verified, true);
  await assert.rejects(verifyRevisit(w.report, w.get("revisits.json"), second), /requires its baseline/);
  const diff = await compareRevisits(first, second);
  assert.deepEqual(diff.changed.map(x => [x.sample.clip, x.before, x.after]),
    [["Main", "open", "answered"]]);
  await assert.rejects(compareRevisits(second, first), /receipt order/);
  await w.json("revisits.json", document([campaign({ samples: [mainSample] })], w.checksum));
  await assert.rejects(verifyRevisit(w.report, w.get("revisits.json"), second, first), /has changed/);
  await assert.rejects(issueRevisit(w.report, w.get("revisits.json"), 40, second, first), /EEXIST/);
});

test("responses before opening or after cutoff are recorded but never decide a case", async t => {
  const w = await desk();
  t.after(w.close);
  const rows = [
    reply("Early", mainSample, "answer", 30),
    reply("Late", mainSample, "answer", 41),
  ];
  await w.json("revisits.json", document([campaign({ responses: rows })], w.checksum));
  const review = await revisit(w.report, w.get("revisits.json"), 40);
  const mainCase = review.campaigns[0].cases[0];
  assert.equal(mainCase.result, "unanswered");
  assert.deepEqual(review.ignored.map(x => (x as { reason: string }).reason).sort(),
    ["after_cutoff", "before_campaign"]);
});
