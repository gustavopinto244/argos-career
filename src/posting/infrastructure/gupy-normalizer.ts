import { RawPosting } from "../domain/raw-posting";
import {
  createPosting,
  Location,
  Posting,
  Seniority,
  WorkMode,
} from "../domain/posting";
import { GupyJob, GupyJobSchema } from "./gupy-schema";

/**
 * Reads only Gupy's explicit vacancy-type enum (ADR-083) — never infers
 * seniority from prose. `vacancy_type_talent_pool`, `vacancy_type_effective`,
 * and unknown values remain `null` so Stage A stays authoritative for them.
 */
function mapSeniority(type: string | undefined): Seniority | null {
  switch (type) {
    case "vacancy_type_internship":
      return "internship";
    case "vacancy_type_trainee":
      return "trainee";
    default:
      return null;
  }
}

function mapWorkMode(workplaceType: string | undefined): WorkMode {
  switch (workplaceType) {
    case "remote":
      return "remote";
    case "hybrid":
      return "hybrid";
    case "on-site":
      return "onsite";
    default:
      return "unknown";
  }
}

function mapLocation(job: GupyJob): Location {
  return job.city ? { kind: "known", city: job.city } : { kind: "unknown" };
}

/**
 * Null on anything unparseable, not a thrown error — an unexpected deadline
 * format must not fail normalization over one optional field. The pre-filter
 * treats a null deadline as unknown, not automatically expired or current
 * (M5).
 */
function mapApplicationDeadline(job: GupyJob): Date | null {
  if (!job.applicationDeadline) return null;
  const parsed = new Date(job.applicationDeadline);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Gupy states `publishedDate` on every posting observed so far (300/300 in
 * the real corpus), ISO-8601. Null on anything unparseable, same tolerance
 * as the deadline above — the recency window treats null as "unknown, keep".
 */
function mapPublishedAt(job: GupyJob): Date | null {
  if (!job.publishedDate) return null;
  const parsed = new Date(job.publishedDate);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * `RawPosting` → `Posting`, for Gupy specifically. `firstSeenAt` and
 * `lastSeenAt` are both set to `now` here — this is a fresh, not-yet-persisted
 * observation; deciding whether an existing row's `firstSeenAt` survives is
 * the postings repository's job (ADR-007 amendment), not Normalize's.
 *
 * Returns `null` rather than throwing when the payload cannot become a valid
 * `Posting` — missing `careerPageName`, or an invariant `createPosting`
 * enforces. Rare (every item observed in `test/fixtures/gupy-jobs.md` had
 * one), but principle 1 applies to Normalize too: one bad item must not take
 * the batch down.
 */
export function normalizeGupyJob(raw: RawPosting, now: Date): Posting | null {
  const parsed = GupyJobSchema.safeParse(raw.payload);
  if (!parsed.success) return null;

  const job = parsed.data;
  if (!job.careerPageName) return null;

  try {
    return createPosting({
      source: raw.source,
      sourceId: raw.sourceId,
      company: job.careerPageName,
      title: job.name,
      location: mapLocation(job),
      workMode: mapWorkMode(job.workplaceType),
      seniority: mapSeniority(job.type),
      applicationDeadline: mapApplicationDeadline(job),
      publishedAt: mapPublishedAt(job),
      sourceUrl: job.jobUrl ?? null,
      description: job.description ?? null,
      collectedAt: now,
      firstSeenAt: now,
      lastSeenAt: now,
      rawPayload: job,
    });
  } catch {
    return null;
  }
}
