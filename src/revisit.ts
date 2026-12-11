import { key, object, time } from "./activity.js";
import { archived, digest, writeOnce } from "./dispatch.js";
import { readJSON } from "./ingest.js";
import { compare } from "./observations.js";

const responseKinds = ["answer", "fragment", "imported", "excerpt"] as const;
type ResponseKind = (typeof responseKinds)[number];
type CaseResult = "open" | "answered" | "disputed" | "unanswered";
type ReleaseStatus = "consented" | "missing_consent" | "denied" | "internal_clip";

export interface SampleRef {
  session: string;
  clip: string;
  subject: string;
  version: string;
}
export interface RevisitResponse {
  id: string;
  sample: SampleRef;
  kind: ResponseKind;
  seat: string;
  received: number;
  parts: string[];
  topic?: string;
  note: string;
}
interface Consent {
  id: string;
  session: string;
  clip: string;
  audience: string;
  granted: boolean;
  received: number;
}
interface Release {
  id: string;
  session: string;
  clip: string;
  audience: string;
  issued: number;
}
interface Campaign {
  id: string;
  topic: string;
  opened: number;
  closed: number | null;
  moderators: string[];
  samples: SampleRef[];
  responses: RevisitResponse[];
  consents: Consent[];
  releases: Release[];
}
interface RevisitDocument {
  show: string;
  report: string;
  campaigns: Campaign[];
}

interface CaseState {
  sample: SampleRef;
  clipStatus: string;
  result: CaseResult;
  answer: string | null;
  accepted: string[];
  history: { response: RevisitResponse; status: string }[];
}

interface CaseFinding {
  sample: SampleRef;
  clipStatus: string;
  result: CaseResult;
  answer: string | null;
  history: { response: RevisitResponse; status: string }[];
}
interface ReleaseFinding {
  id: string;
  session: string;
  clip: string;
  audience: string;
  issued: number;
  status: ReleaseStatus;
}
interface CampaignFinding {
  id: string;
  topic: string;
  status: "open" | "closed" | "unknown_topic";
  cases: CaseFinding[];
  releases: ReleaseFinding[];
}
export interface CaseChange {
  campaign: string;
  sample: SampleRef;
  result: CaseResult;
}
export interface RevisitDiff {
  changed: { campaign: string; sample: SampleRef; before: CaseResult; after: CaseResult }[];
  opened: CaseChange[];
  closed: CaseChange[];
}
export interface RevisitAudit {
  schema: "show-revisit-review/1";
  show: string;
  report: string;
  cutoff: number;
  source: string;
  baseline: string | null;
  changed: RevisitDiff | null;
  campaigns: CampaignFinding[];
  extras: unknown[];
  ignored: unknown[];
}

function description(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value) > 2048) {
    throw new Error("invalid " + label);
  }
  return value.normalize("NFC");
}

function list<T>(raw: unknown, maximum: number, label: string, read: (item: unknown) => T) {
  if (!Array.isArray(raw) || raw.length > maximum) throw new Error("invalid " + label + " collection");
  return raw.map(read);
}

function sampleRef(raw: unknown, label: string): SampleRef {
  const row = object(raw, ["session", "clip", "subject", "version"], label);
  return {
    session: key(row.session, "session"), clip: key(row.clip, "clip"),
    subject: key(row.subject, "subject"), version: key(row.version, "version"),
  };
}

function partKey(ref: SampleRef) {
  return ref.session + "/" + ref.clip + "/" + ref.subject + "/" + ref.version;
}

function response(raw: unknown): RevisitResponse {
  const row = object(raw, ["id", "sample", "kind", "seat", "received", "parts", "topic", "note"],
    "revisit response");
  if (typeof row.kind !== "string" || !responseKinds.includes(row.kind as ResponseKind)) {
    throw new Error("invalid revisit response kind");
  }
  const parsed: RevisitResponse = {
    id: key(row.id, "response"), sample: sampleRef(row.sample, "response sample"),
    kind: row.kind as ResponseKind, seat: key(row.seat, "moderator seat"),
    received: time(row.received, "response receipt"),
    parts: list(row.parts, 64, "response part", item => description(item, "response part")),
    note: description(row.note, "response note"),
  };
  if (row.topic !== undefined) parsed.topic = key(row.topic, "response topic");
  return parsed;
}

function consent(raw: unknown): Consent {
  const row = object(raw, ["id", "session", "clip", "audience", "granted", "received"], "audience consent");
  if (typeof row.granted !== "boolean") throw new Error("invalid consent grant");
  return {
    id: key(row.id, "consent"), session: key(row.session, "session"), clip: key(row.clip, "clip"),
    audience: key(row.audience, "audience"), granted: row.granted,
    received: time(row.received, "consent receipt"),
  };
}

function release(raw: unknown): Release {
  const row = object(raw, ["id", "session", "clip", "audience", "issued"], "clip release");
  return {
    id: key(row.id, "release"), session: key(row.session, "session"), clip: key(row.clip, "clip"),
    audience: key(row.audience, "audience"), issued: time(row.issued, "release time"),
  };
}

function campaign(raw: unknown): Campaign {
  const row = object(raw, ["id", "topic", "opened", "closed", "moderators", "samples",
    "responses", "consents", "releases"], "revisit campaign");
  const opened = time(row.opened, "campaign opening");
  const moderators = list(row.moderators, 500, "moderator", item => key(item, "moderator"))
    .sort(compare);
  if (!moderators.length || new Set(moderators).size !== moderators.length) {
    throw new Error("invalid campaign moderators");
  }
  const samples = list(row.samples, 2000, "sample", item => sampleRef(item, "campaign sample"));
  const identities = samples.map(partKey);
  if (new Set(identities).size !== identities.length) throw new Error("duplicate campaign sample");
  return {
    id: key(row.id, "campaign"), topic: key(row.topic, "topic"), opened,
    closed: row.closed === undefined || row.closed === null
      ? null : time(row.closed, "campaign closure", opened),
    moderators, samples,
    responses: list(row.responses, 20_000, "response", response),
    consents: list(row.consents, 10_000, "consent", consent),
    releases: list(row.releases, 10_000, "release", release),
  };
}

async function source(path: string): Promise<RevisitDocument> {
  const record = object(await readJSON(path), ["schema", "show", "report", "campaigns"], "revisit file");
  if (record.schema !== "show-revisits/1" || typeof record.report !== "string"
      || !/^[a-f0-9]{64}$/.test(record.report)) {
    throw new Error("unsupported revisit document");
  }
  const campaigns = list(record.campaigns, 200, "campaign", campaign)
    .sort((a, b) => compare(a.id, b.id));
  if (new Set(campaigns.map(row => row.id)).size !== campaigns.length) {
    throw new Error("duplicate revisit campaign");
  }
  return { show: key(record.show, "show"), report: record.report, campaigns };
}

function dedupe<T extends { id: string }>(rows: T[]) {
  const hashesById = new Map<string, Set<string>>();
  for (const row of rows) {
    const set = hashesById.get(row.id) ?? new Set<string>();
    set.add(digest(row));
    hashesById.set(row.id, set);
  }
  const seen = new Set<string>();
  const accepted: T[] = [];
  const competing: T[] = [];
  for (const row of rows) {
    const hash = digest(row);
    if (seen.has(hash)) continue;
    seen.add(hash);
    if (hashesById.get(row.id)!.size > 1) competing.push(row);
    else accepted.push(row);
  }
  return { accepted, competing };
}

type Report = Awaited<ReturnType<typeof archived>>["report"];

function answerTopics(report: Report) {
  const topics = new Set<string>();
  for (const session of report.sessions) {
    for (const event of session.events) {
      if (event.type === "answer") topics.add(event.topic);
    }
  }
  return topics;
}

function rankResponse(a: RevisitResponse, b: RevisitResponse) {
  return a.received - b.received || compare(a.id, b.id) || compare(digest(a), digest(b));
}

function reviewReleases(campaign: Campaign, clipStatus: ReadonlyMap<string, string>,
  cutoff: number, extras: unknown[], ignored: unknown[]) {
  const findings: ReleaseFinding[] = [];
  for (const row of campaign.releases) {
    if (row.issued > cutoff) {
      ignored.push({ campaign: campaign.id, release: row.id, reason: "after_cutoff" });
      continue;
    }
    const id = row.session + "/" + row.clip;
    const status = clipStatus.get(id);
    if (!status) {
      extras.push({ campaign: campaign.id, release: row.id, reason: "unknown_sample" });
      continue;
    }
    let result: ReleaseStatus;
    if (status !== "public") {
      result = "internal_clip";
    } else {
      const grants = campaign.consents.filter(item => item.session === row.session && item.clip === row.clip
        && item.audience === row.audience && item.received <= row.issued);
      if (!grants.length) result = "missing_consent";
      else result = grants.some(item => item.granted) ? "consented" : "denied";
    }
    findings.push({ id: row.id, session: row.session, clip: row.clip,
      audience: row.audience, issued: row.issued, status: result });
  }
  return findings.sort((a, b) => compare(a.id, b.id));
}

export async function revisit(reportPath: string, revisitPath: string, cutoff: number,
  baselinePath?: string): Promise<RevisitAudit> {
  const [archive, doc] = await Promise.all([archived(reportPath), source(revisitPath)]);
  if (doc.report !== archive.checksum || doc.show !== archive.report.show) {
    throw new Error("revisit file cites another archive");
  }
  time(cutoff, "revisit cutoff", archive.report.cutoff);
  const topics = answerTopics(archive.report);
  const clipStatus = new Map(archive.report.clips.map(row => [row.session + "/" + row.id, row.status]));
  const extras: unknown[] = [];
  const ignored: unknown[] = [];
  const campaignsOut: CampaignFinding[] = [];
  for (const campaign of doc.campaigns) {
    if (campaign.opened < archive.report.cutoff) {
      throw new Error("revisit opened before handoff cutoff");
    }
    if (!topics.has(campaign.topic)) {
      extras.push({ campaign: campaign.id, reason: "unknown_topic" });
      campaignsOut.push({ id: campaign.id, topic: campaign.topic, status: "unknown_topic",
        cases: [], releases: [] });
      continue;
    }
    const cases = new Map<string, CaseState>();
    for (const sample of campaign.samples) {
      const status = clipStatus.get(sample.session + "/" + sample.clip);
      if (!status) {
        extras.push({ campaign: campaign.id, sample, reason: "unknown_sample" });
        continue;
      }
      cases.set(partKey(sample), { sample, clipStatus: status, result: "open", answer: null,
        accepted: [], history: [] });
    }
    for (const item of campaign.consents) {
      if (!clipStatus.has(item.session + "/" + item.clip)) {
        extras.push({ campaign: campaign.id, consent: item.id, reason: "unknown_sample" });
      }
    }
    const cleaned = dedupe(campaign.responses);
    for (const row of cleaned.competing) {
      extras.push({ campaign: campaign.id, response: row.id, reason: "competing_response_id" });
    }
    for (const row of cleaned.accepted.slice().sort(rankResponse)) {
      if (row.received > cutoff) {
        ignored.push({ campaign: campaign.id, response: row.id, reason: "after_cutoff" });
        continue;
      }
      if (row.received < campaign.opened) {
        ignored.push({ campaign: campaign.id, response: row.id, reason: "before_campaign" });
        continue;
      }
      const target = cases.get(partKey(row.sample));
      if (!target) {
        extras.push({ campaign: campaign.id, response: row.id, reason: "undeclared_partition" });
        continue;
      }
      let status: string;
      if (!campaign.moderators.includes(row.seat)) status = "seat_not_authorized";
      else if (row.topic !== undefined && row.topic !== campaign.topic) status = "topic_mismatch";
      else if (row.kind === "fragment") status = "fragment_only";
      else if (row.kind === "imported") status = "imported_question";
      else if (row.kind === "excerpt") status = "excerpt_only";
      else status = "accepted";
      target.history.push({ response: row, status });
      if (status === "accepted") target.accepted.push(row.parts.join(""));
    }
    const closed = campaign.closed !== null && campaign.closed <= cutoff;
    for (const target of [...cases.values()]) {
      if (!closed) {
        target.result = "open";
      } else if (!target.accepted.length) {
        target.result = "unanswered";
      } else if (new Set(target.accepted).size > 1) {
        target.result = "disputed";
      } else {
        target.result = "answered";
        target.answer = target.accepted[0];
      }
    }
    const releases = reviewReleases(campaign, clipStatus, cutoff, extras, ignored);
    campaignsOut.push({
      id: campaign.id, topic: campaign.topic,
      status: closed ? "closed" : "open",
      cases: [...cases.values()].map(({ sample, clipStatus, result, answer, history }) =>
        ({ sample, clipStatus, result, answer, history }))
        .sort((a, b) => compare(partKey(a.sample), partKey(b.sample))),
      releases,
    });
  }
  const audit: RevisitAudit = {
    schema: "show-revisit-review/1",
    show: doc.show,
    report: archive.checksum,
    cutoff,
    source: digest(doc),
    baseline: null,
    changed: null,
    campaigns: campaignsOut.sort((a, b) => compare(a.id, b.id)),
    extras: extras.sort((a, b) => compare(digest(a), digest(b))),
    ignored: ignored.sort((a, b) => compare(digest(a), digest(b))),
  };
  if (baselinePath) {
    const prior = await issuedAudit(baselinePath);
    if (prior.audit.report !== audit.report) throw new Error("baseline revisit cites another archive");
    if (prior.audit.cutoff > audit.cutoff) throw new Error("baseline revisit is newer");
    audit.baseline = prior.checksum;
    audit.changed = diffAudits(prior.audit, audit);
  }
  return audit;
}

function caseIndex(audit: RevisitAudit) {
  const index = new Map<string, { campaign: string; sample: SampleRef; result: CaseResult }>();
  for (const row of audit.campaigns) {
    for (const item of row.cases) {
      index.set(row.id + "|" + partKey(item.sample),
        { campaign: row.id, sample: item.sample, result: item.result });
    }
  }
  return index;
}

export function diffAudits(before: RevisitAudit, after: RevisitAudit): RevisitDiff {
  const left = caseIndex(before);
  const right = caseIndex(after);
  const ids = [...new Set([...left.keys(), ...right.keys()])].sort(compare);
  const changed: RevisitDiff["changed"] = [];
  const opened: CaseChange[] = [];
  const closed: CaseChange[] = [];
  for (const id of ids) {
    const a = left.get(id) ?? null;
    const b = right.get(id) ?? null;
    if (a && b) {
      if (a.result !== b.result) {
        changed.push({ campaign: b.campaign, sample: b.sample, before: a.result, after: b.result });
      }
    } else if (b) {
      opened.push({ campaign: b.campaign, sample: b.sample, result: b.result });
    } else if (a) {
      closed.push({ campaign: a.campaign, sample: a.sample, result: a.result });
    }
  }
  return { changed, opened, closed };
}

export async function issueRevisit(reportPath: string, revisitPath: string, cutoff: number,
  path: string, baselinePath?: string) {
  const audit = await revisit(reportPath, revisitPath, cutoff, baselinePath);
  const envelope = { checksum: digest(audit), audit };
  await writeOnce(path, envelope);
  return envelope;
}

export async function issuedAudit(path: string) {
  const envelope = object(await readJSON(path, 16 * 1024 * 1024), ["checksum", "audit"], "revisit envelope");
  if (typeof envelope.checksum !== "string" || !/^[a-f0-9]{64}$/.test(envelope.checksum)) {
    throw new Error("invalid revisit checksum");
  }
  if (!envelope.audit || typeof envelope.audit !== "object" || Array.isArray(envelope.audit)) {
    throw new Error("invalid revisit audit");
  }
  const audit = envelope.audit as Record<string, unknown>;
  for (const field of ["schema", "show", "report", "cutoff", "source", "baseline",
    "campaigns", "extras", "ignored", "changed"]) {
    if (!Object.hasOwn(audit, field)) throw new Error("invalid revisit audit field " + field);
  }
  if (audit.schema !== "show-revisit-review/1" || envelope.checksum !== digest(audit)) {
    throw new Error("invalid revisit audit");
  }
  time(audit.cutoff, "cutoff");
  return { checksum: envelope.checksum, audit: audit as unknown as RevisitAudit };
}

export async function verifyRevisit(reportPath: string, revisitPath: string, path: string,
  baselinePath?: string) {
  const sealed = await issuedAudit(path);
  if (sealed.audit.baseline && !baselinePath) throw new Error("revisit audit requires its baseline");
  if (!sealed.audit.baseline && baselinePath) throw new Error("revisit audit has no baseline");
  if (baselinePath && (await issuedAudit(baselinePath)).checksum !== sealed.audit.baseline) {
    throw new Error("revisit baseline mismatch");
  }
  const cutoff = time(sealed.audit.cutoff, "cutoff");
  if (digest(await revisit(reportPath, revisitPath, cutoff, baselinePath)) !== sealed.checksum) {
    throw new Error("revisit evidence has changed");
  }
  return { verified: true, checksum: sealed.checksum };
}

export async function compareRevisits(beforePath: string, afterPath: string) {
  const [before, after] = await Promise.all([issuedAudit(beforePath), issuedAudit(afterPath)]);
  if (before.audit.show !== after.audit.show || before.audit.report !== after.audit.report) {
    throw new Error("revisit audits refer to different archives");
  }
  if (before.audit.cutoff > after.audit.cutoff) throw new Error("revisit audits are out of receipt order");
  return {
    show: before.audit.show,
    report: before.audit.report,
    before: before.checksum,
    after: after.checksum,
    ...diffAudits(before.audit, after.audit),
  };
}

export async function revisitPublic(path: string) {
  const sealed = await issuedAudit(path);
  return {
    checksum: sealed.checksum,
    show: sealed.audit.show,
    campaigns: sealed.audit.campaigns
      .filter(row => row.status === "closed")
      .map(row => ({
        id: row.id,
        topic: row.topic,
        cases: row.cases
          .filter(item => item.clipStatus === "public" && item.result === "answered")
          .map(item => ({ sample: item.sample, result: item.result }))
          .sort((a, b) => compare(partKey(a.sample), partKey(b.sample))),
      }))
      .filter(row => row.cases.length)
      .sort((a, b) => compare(a.id, b.id)),
  };
}
