import { describe, expect, it } from "vitest";
import { normalizeGupyJob } from "../../../src/posting/infrastructure/gupy-normalizer";
import { RawPosting } from "../../../src/posting/domain/raw-posting";

const NOW = new Date("2026-08-14T03:00:00Z");

function rawPosting(payload: unknown): RawPosting {
  return { source: "gupy", sourceId: "123", payload };
}

describe("normalizeGupyJob", () => {
  it("maps a well-formed job into a Posting", () => {
    const posting = normalizeGupyJob(
      rawPosting({
        id: 123,
        name: "Estágio Backend",
        careerPageName: "Empresa X",
        city: "Rio de Janeiro",
        workplaceType: "hybrid",
      }),
      NOW,
    );

    expect(posting).not.toBeNull();
    expect(posting?.company).toBe("Empresa X");
    expect(posting?.title).toBe("Estágio Backend");
    expect(posting?.location).toEqual({
      kind: "known",
      city: "Rio de Janeiro",
    });
    expect(posting?.workMode).toBe("hybrid");
    expect(posting?.source).toBe("gupy");
    expect(posting?.sourceId).toBe("123");
  });

  it("sets firstSeenAt, lastSeenAt and collectedAt all to now", () => {
    const posting = normalizeGupyJob(
      rawPosting({ id: 1, name: "x", careerPageName: "Y" }),
      NOW,
    );
    expect(posting?.firstSeenAt).toEqual(NOW);
    expect(posting?.lastSeenAt).toEqual(NOW);
    expect(posting?.collectedAt).toEqual(NOW);
  });

  it("maps workplaceType 'on-site' to the domain's 'onsite'", () => {
    const posting = normalizeGupyJob(
      rawPosting({
        id: 1,
        name: "x",
        careerPageName: "Y",
        workplaceType: "on-site",
      }),
      NOW,
    );
    expect(posting?.workMode).toBe("onsite");
  });

  it("maps an absent or unrecognized workplaceType to 'unknown'", () => {
    const withNone = normalizeGupyJob(
      rawPosting({ id: 1, name: "x", careerPageName: "Y" }),
      NOW,
    );
    const withUnrecognized = normalizeGupyJob(
      rawPosting({
        id: 1,
        name: "x",
        careerPageName: "Y",
        workplaceType: "flexible",
      }),
      NOW,
    );
    expect(withNone?.workMode).toBe("unknown");
    expect(withUnrecognized?.workMode).toBe("unknown");
  });

  it("treats an absent city as an unknown location, not a guess", () => {
    const posting = normalizeGupyJob(
      rawPosting({ id: 1, name: "x", careerPageName: "Y" }),
      NOW,
    );
    expect(posting?.location).toEqual({ kind: "unknown" });
  });

  it("returns null rather than throwing when careerPageName is absent", () => {
    const posting = normalizeGupyJob(rawPosting({ id: 1, name: "x" }), NOW);
    expect(posting).toBeNull();
  });

  it("returns null rather than throwing when careerPageName is an empty string", () => {
    const posting = normalizeGupyJob(
      rawPosting({ id: 1, name: "x", careerPageName: "" }),
      NOW,
    );
    expect(posting).toBeNull();
  });

  it("returns null rather than throwing when the payload fails the schema entirely", () => {
    const posting = normalizeGupyJob(rawPosting({ nothingUseful: true }), NOW);
    expect(posting).toBeNull();
  });

  it("retains the validated job as the raw payload", () => {
    const posting = normalizeGupyJob(
      rawPosting({ id: 1, name: "x", careerPageName: "Y" }),
      NOW,
    );
    expect(posting?.rawPayload).toMatchObject({ id: 1, name: "x" });
  });

  it("parses a well-formed applicationDeadline", () => {
    const posting = normalizeGupyJob(
      rawPosting({
        id: 1,
        name: "x",
        careerPageName: "Y",
        applicationDeadline: "2026-10-01",
      }),
      NOW,
    );
    expect(posting?.applicationDeadline).toEqual(new Date("2026-10-01"));
  });

  it("is null, not a thrown error, when applicationDeadline is absent", () => {
    const posting = normalizeGupyJob(
      rawPosting({ id: 1, name: "x", careerPageName: "Y" }),
      NOW,
    );
    expect(posting?.applicationDeadline).toBeNull();
  });

  it("is null, not a thrown error, when applicationDeadline is unparseable", () => {
    const posting = normalizeGupyJob(
      rawPosting({
        id: 1,
        name: "x",
        careerPageName: "Y",
        applicationDeadline: "not a date",
      }),
      NOW,
    );
    expect(posting?.applicationDeadline).toBeNull();
  });

  it("maps jobUrl to sourceUrl", () => {
    const posting = normalizeGupyJob(
      rawPosting({
        id: 1,
        name: "x",
        careerPageName: "Y",
        jobUrl: "https://example.gupy.io/job/1",
      }),
      NOW,
    );
    expect(posting?.sourceUrl).toBe("https://example.gupy.io/job/1");
  });

  it("is null, not a thrown error, when jobUrl is absent", () => {
    const posting = normalizeGupyJob(
      rawPosting({ id: 1, name: "x", careerPageName: "Y" }),
      NOW,
    );
    expect(posting?.sourceUrl).toBeNull();
  });

  it("maps the job description", () => {
    const posting = normalizeGupyJob(
      rawPosting({
        id: 1,
        name: "x",
        careerPageName: "Y",
        description: "Vaga para estágio em backend com Node.js.",
      }),
      NOW,
    );
    expect(posting?.description).toBe(
      "Vaga para estágio em backend com Node.js.",
    );
  });

  it("maps vacancy_type_internship and vacancy_type_trainee to seniority (ADR-083)", () => {
    const internship = normalizeGupyJob(
      rawPosting({
        id: 1,
        name: "Acelera ZG",
        careerPageName: "ZG Soluções",
        type: "vacancy_type_internship",
      }),
      NOW,
    );
    const trainee = normalizeGupyJob(
      rawPosting({
        id: 2,
        name: "Programa Trainee",
        careerPageName: "Y",
        type: "vacancy_type_trainee",
      }),
      NOW,
    );
    const talentPool = normalizeGupyJob(
      rawPosting({
        id: 3,
        name: "Banco de Talentos",
        careerPageName: "Y",
        type: "vacancy_type_talent_pool",
      }),
      NOW,
    );
    const effective = normalizeGupyJob(
      rawPosting({
        id: 4,
        name: "Desenvolvedor",
        careerPageName: "Y",
        type: "vacancy_type_effective",
      }),
      NOW,
    );

    expect(internship?.seniority).toBe("internship");
    expect(trainee?.seniority).toBe("trainee");
    expect(talentPool?.seniority).toBeNull();
    expect(effective?.seniority).toBeNull();
  });

  it("is null, not a thrown error, when the description is absent", () => {
    const posting = normalizeGupyJob(
      rawPosting({ id: 1, name: "x", careerPageName: "Y" }),
      NOW,
    );
    expect(posting?.description).toBeNull();
  });
});
