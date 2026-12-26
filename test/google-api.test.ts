import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUser, login, resetDb, send, type SessionCookies } from "./helpers";
import { fetchLandingPage, fetchPageReferrers, fetchPageViews, referrerKey, splitReferrer } from "../src/google/analytics";
import { SERVICE_ACCOUNT_EMAIL, sharedServiceAccount } from "./google";

let cookies: SessionCookies;

beforeEach(async () => {
  await resetDb();
  const user = await createUser({ email: "member@example.com" });
  cookies = await login(user.email);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await resetDb();
});

describe("GET /api/v1/google", () => {
  it("returns 401 without a session", async () => {
    const res = await send("/api/v1/google");
    expect(res.status).toBe(401);
  });

  it("shows the email of a configured service account, never the key", async () => {
    const { key } = await sharedServiceAccount();
    const res = await send("/api/v1/google", { cookies, env: { GOOGLE_SERVICE_ACCOUNT_KEY: key } });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ configured: true, client_email: SERVICE_ACCOUNT_EMAIL, error: null });
    expect(text).not.toContain("PRIVATE KEY");
  });

  it("is not configured without a key", async () => {
    const res = await send("/api/v1/google", { cookies, env: { GOOGLE_SERVICE_ACCOUNT_KEY: "" } });
    expect(await res.json()).toEqual({ configured: false, client_email: null, error: null });
  });

  it("reports an invalid key without its content", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await send("/api/v1/google", { cookies, env: { GOOGLE_SERVICE_ACCOUNT_KEY: '{"private_key": "SECRET' } });
    expect(await res.json()).toEqual({ configured: false, client_email: null, error: "invalid" });
    expect(warn).toHaveBeenCalledWith("google service account key is invalid", { reason: "json" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SECRET");
  });
});

describe("fetchPageViews", () => {
  const DATE = "2026-10-20";

  function answering(body: unknown, status = 200): { fetcher: typeof fetch; bodies: unknown[] } {
    const bodies: unknown[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      bodies.push(JSON.parse(await new Request(input, init).text()) as unknown);
      return typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status });
    };
    return { fetcher, bodies };
  }

  function fetchWith(body: unknown, offset = 0) {
    const fake = answering(body);
    return { result: fetchPageViews({ accessToken: "t", property: "123", date: DATE, offset, fetcher: fake.fetcher }), fake };
  }

  const row = (host: string, path: string, views: string, seconds: string, date = "20261020") => ({
    dimensionValues: [{ value: date }, { value: host }, { value: path }],
    metricValues: [{ value: views }, { value: seconds }],
  });

  it("asks for the views and the engagement time by host name and page path, without users", async () => {
    const { result, fake } = fetchWith({ rows: [] }, 4000);
    await result;
    expect(fake.bodies).toEqual([
      {
        dateRanges: [{ startDate: DATE, endDate: DATE }],
        dimensions: [{ name: "date" }, { name: "hostName" }, { name: "pagePath" }],
        metrics: [{ name: "screenPageViews" }, { name: "userEngagementDuration" }],
        orderBys: [{ dimension: { dimensionName: "hostName" } }, { dimension: { dimensionName: "pagePath" } }],
        limit: 2000,
        offset: 4000,
        keepEmptyRows: false,
      },
    ]);
    expect(JSON.stringify(fake.bodies)).not.toContain("activeUsers");
  });

  it("returns the rows as GA4 returned them, with the time zone", async () => {
    const { result } = fetchWith({
      rows: [row("example.com", "/a%2Fb", "12", "30.25"), row("(not set)", "(not set)", "1", "0")],
      metadata: { timeZone: "Asia/Tokyo" },
    });
    expect(await result).toEqual({
      ok: true,
      rows: [
        ["example.com", "/a%2Fb", 12, 30.25],
        ["(not set)", "(not set)", 1, 0],
      ],
      timeZone: "Asia/Tokyo",
      thresholded: false,
    });
  });

  it("reads subjectToThresholding and dataLossFromOtherRow", async () => {
    for (const [metadata, thresholded] of [
      [{ subjectToThresholding: true }, true],
      [{ dataLossFromOtherRow: true }, true],
      [{ subjectToThresholding: false, dataLossFromOtherRow: false }, false],
      [{ subjectToThresholding: "true" }, false],
      [undefined, false],
    ] as const) {
      const { result } = fetchWith({ rows: [], ...(metadata === undefined ? {} : { metadata }) });
      expect(await result, JSON.stringify(metadata)).toMatchObject({ ok: true, thresholded, timeZone: null });
    }
  });

  it("rejects rows of another date, of another shape or with values that are not numbers", async () => {
    const invalid = { ok: false, retryable: false, code: "invalid_response", message: null };
    for (const body of [
      { rows: [row("example.com", "/", "1", "1", "20261021")] },
      { rows: [{ dimensionValues: [{ value: "20261020" }, { value: "/" }], metricValues: [{ value: "1" }, { value: "1" }] }] },
      { rows: [{ ...row("example.com", "/", "1", "1"), metricValues: [{ value: "1" }] }] },
      { rows: [row("example.com", "/", "x", "1")] },
      { rows: [row("example.com", "/", "1", "")] },
      { rows: {} },
      [],
    ]) {
      const { result } = fetchWith(body);
      expect(await result, JSON.stringify(body)).toEqual(invalid);
    }
  });

  it("returns thresholded from fetchLandingPage as well, without changing its rows", async () => {
    const fake = answering({
      rows: [
        {
          dimensionValues: [{ value: "20261020" }, { value: "/a" }, { value: "Direct" }],
          metricValues: [{ value: "5" }, { value: "2" }, { value: "1.5" }],
        },
      ],
      metadata: { timeZone: "Asia/Tokyo", subjectToThresholding: true },
    });
    expect(await fetchLandingPage({ accessToken: "t", property: "123", date: DATE, offset: 0, fetcher: fake.fetcher })).toEqual({
      ok: true,
      rows: [["/a", "Direct", 5, 2, 1.5]],
      timeZone: "Asia/Tokyo",
      thresholded: true,
    });
  });
});

describe("fetchPageReferrers", () => {
  const DATE = "2026-10-20";

  function fetchWith(body: unknown) {
    const bodies: unknown[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      bodies.push(JSON.parse(await new Request(input, init).text()) as unknown);
      return Response.json(body);
    };
    return { result: fetchPageReferrers({ accessToken: "t", property: "123", date: DATE, offset: 2000, fetcher }), bodies };
  }

  const row = (values: string[], views: string, date = "20261020") => ({
    dimensionValues: [{ value: date }, ...values.map((value) => ({ value }))],
    metricValues: [{ value: views }],
  });

  it("asks for the views by page, referrer and session source, without the query string of the page", async () => {
    const { result, bodies } = fetchWith({ rows: [] });
    await result;
    const names = ["hostName", "pagePath", "pageReferrer", "sessionSource", "sessionMedium", "sessionManualAdContent"];
    expect(bodies).toEqual([
      {
        dateRanges: [{ startDate: DATE, endDate: DATE }],
        dimensions: [{ name: "date" }, ...names.map((name) => ({ name }))],
        metrics: [{ name: "screenPageViews" }],
        orderBys: names.map((dimensionName) => ({ dimension: { dimensionName } })),
        limit: 2000,
        offset: 2000,
        keepEmptyRows: false,
      },
    ]);
    expect(JSON.stringify(bodies)).not.toContain("pagePathPlusQueryString");
  });

  it("replaces the referrer by its key, host and path, and keeps one row for each row of GA4", async () => {
    const { result } = fetchWith({
      rows: [
        row(["example.com", "/lp/ai", "https://Example.com/blog/a?x=1#top", "google", "organic", "(not set)"], "3"),
        row(["example.com", "/lp/ai", "https://example.com/blog/a", "google", "organic", "(not set)"], "2"),
        row(["example.com", "/lp/ai", "", "(direct)", "(none)", "(not set)"], "5"),
        row(["example.com", "/lp/ai", "https://delvista.example/", "delvista", "article_end", "article-x"], "1"),
      ],
      metadata: { timeZone: "Asia/Tokyo", subjectToThresholding: true },
    });
    expect(await result).toEqual({
      ok: true,
      rows: [
        ["example.com", "/lp/ai", "c93efdb586a0117e6c6821e81f8a75006fb5ee14dd6a6e15cb8fce84fc2f564c", "google", "organic", "(not set)", "example.com", "/blog/a", 3],
        ["example.com", "/lp/ai", "047615f48b0482e4a0db4fa4c57da4e60df083c962133e352abb780917bfef18", "google", "organic", "(not set)", "example.com", "/blog/a", 2],
        ["example.com", "/lp/ai", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "(direct)", "(none)", "(not set)", "", "", 5],
        ["example.com", "/lp/ai", "420f20a04383b6b9cd54de45443165516f541c3db862ab1a6f7bf0fcca9a5f23", "delvista", "article_end", "article-x", "delvista.example", "/", 1],
      ],
      timeZone: "Asia/Tokyo",
      thresholded: true,
    });
  });

  it("passes on a failure", async () => {
    const { result } = fetchWith({ rows: [row(["example.com", "/"], "1")] });
    expect(await result).toEqual({ ok: false, retryable: false, code: "invalid_response", message: null });
  });
});

describe("referrerKey", () => {
  it("is the SHA-256 of the referrer in lowercase hex", async () => {
    expect(await referrerKey("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(await referrerKey("https://example.com/blog/a?x=1")).toBe("205c63c5f5d8219c890ff88534f9aeee2889568e90648406c192bf621c649d9d");
  });
});

describe("splitReferrer", () => {
  it("returns the lowercase host and the path of an http(s) URL, and empty strings otherwise", () => {
    expect(splitReferrer("https://WWW.Example.com/a/b?c=d#e")).toEqual({ host: "www.example.com", path: "/a/b" });
    expect(splitReferrer("http://example.com")).toEqual({ host: "example.com", path: "/" });
    for (const value of ["", "(not set)", "android-app://com.example", "javascript:alert(1)", "/relative"]) {
      expect(splitReferrer(value), value).toEqual({ host: "", path: "" });
    }
  });
});
