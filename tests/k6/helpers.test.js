import { beforeEach, expect, test, vi } from "vitest";

let http;
let sleep;
let rateMetrics;
let CookieJar;

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  ({ http, sleep, rateMetrics, CookieJar } = await import("./mocks/k6.js"));
  for (const key of Object.keys(rateMetrics)) {
    delete rateMetrics[key];
  }
  globalThis.__ENV = { E2E_TEST_SECRET: "isolated-test-secret" };
  globalThis.__VU = 1;
  http.del.mockReturnValue({ status: 200 });
});

function response(id, cookieName = "authjs.session-token") {
  return {
    status: 200,
    json: () => id,
    cookies: { [cookieName]: [{ value: id }] },
  };
}

function jsonRes(body, status = 200, extra = {}) {
  return {
    status,
    json: () => body,
    ...extra,
  };
}

function makeHealthyScenarioMocks(userId = "user-1") {
  const fixture = {
    subjectId: "subj-1",
    currentClassId: "cls-a",
    preferredClassId: "cls-b",
  };
  let createdRequest = null;

  http.post.mockImplementation((url, rawBody) => {
    if (url.endsWith("/api/swap-requests/single")) {
      const payload = JSON.parse(rawBody);
      createdRequest = {
        id: "req-created",
        userId,
        subjectId: payload.subjectId,
        currentClassId: payload.currentClassId,
        preferredClassIds: payload.preferredClassIds,
        status: "ACTIVE",
      };
      return jsonRes(createdRequest, 201);
    }
    return jsonRes({}, 404);
  });

  http.get.mockImplementation((url) => {
    if (url.endsWith("/api/health")) {
      return jsonRes({
        status: "healthy",
        services: { database: { status: "healthy" } },
      });
    }
    if (url.endsWith("/api/dashboard/stats")) {
      return jsonRes({ popularInto: [], popularLeave: [] });
    }
    if (url.endsWith("/api/swap-requests/single")) {
      return jsonRes(createdRequest ? [createdRequest] : []);
    }
    if (url.endsWith("/api/matches")) {
      return jsonRes([]);
    }
    if (url.endsWith("/api/admin/cron")) {
      return jsonRes({ success: true });
    }
    return jsonRes({}, 404);
  });

  http.del.mockImplementation((url) => {
    if (url.endsWith("/api/swap-requests/single/req-created")) {
      createdRequest = null;
      return jsonRes({ message: "ok" }, 200);
    }
    return jsonRes({ ok: true }, 200);
  });

  return {
    users: [{ userId, cookie: "authjs.session-token=user", owned: true }],
    admins: [
      { userId: "admin-1", cookie: "authjs.session-token=admin", owned: true },
    ],
    fixture,
  };
}

test("failed ADMIN setup removes preceding USERs and the partially created ADMIN", async () => {
  http.post.mockReturnValueOnce(response("user-1"));
  http.post.mockReturnValueOnce({
    status: 200,
    json: () => "admin-1",
    cookies: {},
  });
  const { createScenarioSessions } = await import("./lib/auth.js");
  expect(() => createScenarioSessions(1)).toThrow(
    "Test session creation failed"
  );
  expect(http.del.mock.calls.map((args) => JSON.parse(args[1]).userId)).toEqual(
    ["user-1", "admin-1"]
  );
});

test("cleanup attempts remaining users even when one deletion fails", async () => {
  http.del.mockImplementationOnce(() => {
    throw new Error("network");
  });
  const { destroySessions } = await import("./lib/auth.js");
  expect(() =>
    destroySessions([
      { userId: "a", owned: true },
      { userId: "b", owned: true },
    ])
  ).toThrow("cleanup failed");
  expect(http.del).toHaveBeenCalledTimes(2);
});

test("hosted sessions accept chunked cookies, carry refreshed Set-Cookie tokens, store userId, and are never deleted", async () => {
  globalThis.__ENV = {
    K6_SESSIONS_JSON: JSON.stringify({
      users: [
        "__Secure-authjs.session-token.0=part0; __Secure-authjs.session-token.1=part1",
      ],
      admins: ["__Secure-authjs.session-token=admin-old"],
    }),
  };
  http.get
    .mockReturnValueOnce(
      jsonRes({ user: { id: "user-id", role: "USER" } }, 200, {
        cookies: {
          "__Secure-authjs.session-token.0": [{ value: "refreshed0" }],
          "__Secure-authjs.session-token.1": [{ value: "refreshed1" }],
        },
      })
    )
    .mockReturnValueOnce(
      jsonRes({ user: { id: "admin-id", role: "ADMIN" } }, 200, {
        cookies: {
          "__Secure-authjs.session-token": [{ value: "admin-refreshed" }],
        },
      })
    );
  const { createScenarioSessions, destroySessions } =
    await import("./lib/auth.js");
  const data = createScenarioSessions(1);
  expect(data.users[0]).toEqual({
    userId: "user-id",
    cookie:
      "__Secure-authjs.session-token.0=refreshed0; __Secure-authjs.session-token.1=refreshed1",
    owned: false,
  });
  expect(data.admins[0]).toEqual({
    userId: "admin-id",
    cookie: "__Secure-authjs.session-token=admin-refreshed",
    owned: false,
  });
  // Every hosted validation request uses an isolated CookieJar and disables redirects.
  for (const [, params] of http.get.mock.calls) {
    expect(params.jar).toBeInstanceOf(CookieJar);
    expect(params.redirects).toBe(0);
    expect(params.timeout).toBe("10s");
  }
  destroySessions([...data.users, ...data.admins]);
  expect(http.post).not.toHaveBeenCalled();
  expect(http.del).not.toHaveBeenCalled();
});

test("rejects duplicate or insufficient hosted session pools before requests", async () => {
  globalThis.__ENV.K6_SESSIONS_JSON = JSON.stringify({
    users: ["authjs.session-token=same"],
    admins: ["authjs.session-token=same"],
  });
  const { createScenarioSessions } = await import("./lib/auth.js");
  expect(() => createScenarioSessions(1)).toThrow("distinct");
  expect(() => createScenarioSessions(2)).toThrow("requires 2");
  expect(http.post).not.toHaveBeenCalled();
});

test("rejects different cookies for the same hosted account", async () => {
  globalThis.__ENV.K6_SESSIONS_JSON = JSON.stringify({
    users: ["authjs.session-token=user-one", "authjs.session-token=user-two"],
    admins: [
      "authjs.session-token=admin-one",
      "authjs.session-token=admin-two",
    ],
  });
  http.get.mockReturnValue(
    jsonRes({ user: { id: "same-account", role: "USER" } })
  );

  const { createScenarioSessions } = await import("./lib/auth.js");
  expect(() => createScenarioSessions(2)).toThrow("different account");
  expect(http.get).toHaveBeenCalledTimes(2);
  expect(http.del).not.toHaveBeenCalled();
});

test("rejects a hosted session from the wrong role", async () => {
  globalThis.__ENV.K6_SESSIONS_JSON = JSON.stringify({
    users: ["authjs.session-token=user"],
    admins: ["authjs.session-token=admin"],
  });
  http.get.mockReturnValue(
    jsonRes({ user: { id: "wrong-role", role: "ADMIN" } })
  );

  const { createScenarioSessions } = await import("./lib/auth.js");
  expect(() => createScenarioSessions(1)).toThrow("active USER sessions");
});

test("local HTTPS sessions preserve secure cookie names and are owned", async () => {
  http.post.mockReturnValueOnce(
    response("user", "__Secure-authjs.session-token")
  );
  http.post.mockReturnValueOnce(
    response("admin", "__Secure-authjs.session-token")
  );
  const { createScenarioSessions } = await import("./lib/auth.js");
  const data = createScenarioSessions(1);
  expect(data.admins[0]).toEqual({
    userId: "admin",
    owned: true,
    cookie: "__Secure-authjs.session-token=admin",
  });
});

test("setupScenario picks a cycle-free fixture and skips subjects with scenario active requests", async () => {
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  http.post
    .mockReturnValueOnce(response("user-1"))
    .mockReturnValueOnce(response("admin-1"));
  http.get
    .mockReturnValueOnce(
      jsonRes([
        { id: "subj-blocked", code: "BLK", year: 1 },
        { id: "subj-busy", code: "BSY", year: 1 },
        { id: "subj-clean", code: "CLN", year: 1 },
      ])
    )
    .mockReturnValueOnce(
      jsonRes([
        { id: "cls-1", year: 1 },
        { id: "cls-2", year: 1 },
      ])
    )
    .mockReturnValueOnce(
      jsonRes([
        {
          id: "r1",
          userId: "user-1",
          subjectId: "subj-blocked",
          currentClassId: "cls-1",
        },
        {
          id: "r2",
          userId: "other-user",
          subjectId: "subj-busy",
          currentClassId: "cls-1",
        },
      ])
    )
    .mockReturnValueOnce(jsonRes([]));

  const { setupScenario } = await import("./lib/workflow.js");
  const data = setupScenario(1);
  expect(data.fixture).toEqual({
    subjectId: "subj-clean",
    currentClassId: "cls-2",
    preferredClassId: "cls-1",
  });
  expect(warnSpy).toHaveBeenCalledTimes(1);
  warnSpy.mockRestore();
});

test("setupScenario pins to K6_SUBJECT_CODE when configured", async () => {
  globalThis.__ENV.K6_SUBJECT_CODE = "k6syn";
  http.post
    .mockReturnValueOnce(response("user-1"))
    .mockReturnValueOnce(response("admin-1"));
  http.get
    .mockReturnValueOnce(
      jsonRes([
        { id: "subj-1", code: "ALGAN", year: 1 },
        { id: "subj-syn", code: "K6SYN", year: 1 },
      ])
    )
    .mockReturnValueOnce(
      jsonRes([
        { id: "cls-1", year: 1 },
        { id: "cls-2", year: 1 },
      ])
    )
    .mockReturnValueOnce(jsonRes([]))
    .mockReturnValueOnce(jsonRes([]));

  const { setupScenario } = await import("./lib/workflow.js");
  const data = setupScenario(1);
  expect(data.fixture.subjectId).toBe("subj-syn");
});

test("setupScenario selects an out-degree-0 target class when all subjects have existing requests", async () => {
  http.post
    .mockReturnValueOnce(response("user-1"))
    .mockReturnValueOnce(response("admin-1"));
  http.get
    .mockReturnValueOnce(jsonRes([{ id: "subj-1", code: "S1", year: 2 }]))
    .mockReturnValueOnce(
      jsonRes([
        { id: "cls-a", year: 2 },
        { id: "cls-b", year: 2 },
      ])
    )
    .mockReturnValueOnce(
      jsonRes([
        {
          id: "r1",
          userId: "someone-else",
          subjectId: "subj-1",
          currentClassId: "cls-a",
        },
      ])
    )
    .mockReturnValueOnce(jsonRes([]));

  const { setupScenario } = await import("./lib/workflow.js");
  const data = setupScenario(1);
  expect(data.fixture).toEqual({
    subjectId: "subj-1",
    currentClassId: "cls-a",
    preferredClassId: "cls-b",
  });
});

test("setupScenario fails fast and cleans up if a scenario account has a blocking ACCEPTED match", async () => {
  http.post
    .mockReturnValueOnce(response("user-1"))
    .mockReturnValueOnce(response("admin-1"));
  http.get
    .mockReturnValueOnce(jsonRes([{ id: "subj-1", code: "S1", year: 1 }]))
    .mockReturnValueOnce(
      jsonRes([
        { id: "cls-1", year: 1 },
        { id: "cls-2", year: 1 },
      ])
    )
    .mockReturnValueOnce(jsonRes([]))
    .mockReturnValueOnce(
      jsonRes([
        {
          id: "m1",
          status: "ACCEPTED",
          participants: [{ userId: "user-1" }, { userId: "other" }],
        },
      ])
    );

  const { setupScenario } = await import("./lib/workflow.js");
  expect(() => setupScenario(1)).toThrow("blocking ACCEPTED match");
  expect(http.del.mock.calls.map((args) => JSON.parse(args[1]).userId)).toEqual(
    ["user-1", "admin-1"]
  );
});

test("setupScenario cleans up created sessions when no conflict-free subject/class pair exists", async () => {
  http.post
    .mockReturnValueOnce(response("user-1"))
    .mockReturnValueOnce(response("admin-1"));
  http.get
    .mockReturnValueOnce(jsonRes([{ id: "subj-1", code: "S1", year: 1 }]))
    .mockReturnValueOnce(
      jsonRes([
        { id: "cls-1", year: 1 },
        { id: "cls-2", year: 1 },
      ])
    )
    .mockReturnValueOnce(
      jsonRes([
        { id: "r1", userId: "a", subjectId: "subj-1", currentClassId: "cls-1" },
        { id: "r2", userId: "b", subjectId: "subj-1", currentClassId: "cls-2" },
      ])
    )
    .mockReturnValueOnce(jsonRes([]));

  const { setupScenario } = await import("./lib/workflow.js");
  expect(() => setupScenario(1)).toThrow("conflict-free");
  expect(http.del.mock.calls.map((args) => JSON.parse(args[1]).userId)).toEqual(
    ["user-1", "admin-1"]
  );
});

test("teardownScenario sweeps leftover synthetic swap requests (including 404 tolerance), verifies removal, and destroys sessions", async () => {
  http.get
    .mockReturnValueOnce(
      jsonRes([
        { id: "leftover-1", userId: "user-1", subjectId: "subj-1" },
        { id: "leftover-gone", userId: "user-1", subjectId: "subj-1" },
        { id: "other-subject", userId: "user-1", subjectId: "subj-2" },
        { id: "other-user", userId: "stranger", subjectId: "subj-1" },
      ])
    )
    .mockReturnValueOnce(
      jsonRes([
        { id: "other-subject", userId: "user-1", subjectId: "subj-2" },
        { id: "other-user", userId: "stranger", subjectId: "subj-1" },
      ])
    );
  http.del
    .mockReturnValueOnce({ status: 200 })
    .mockReturnValueOnce({ status: 404 })
    .mockReturnValue({ status: 200 });

  const { teardownScenario } = await import("./lib/workflow.js");
  teardownScenario({
    users: [{ userId: "user-1", cookie: "authjs.session-token=u1", owned: true }],
    admins: [
      { userId: "admin-1", cookie: "authjs.session-token=a1", owned: true },
    ],
    fixture: {
      subjectId: "subj-1",
      currentClassId: "cls-a",
      preferredClassId: "cls-b",
    },
  });

  expect(http.del.mock.calls.map(([url]) => url)).toEqual([
    "http://localhost:3000/api/swap-requests/single/leftover-1",
    "http://localhost:3000/api/swap-requests/single/leftover-gone",
    "http://localhost:3000/api/auth/test-session",
    "http://localhost:3000/api/auth/test-session",
  ]);
  expect(http.del.mock.calls[0][2].headers.Origin).toBe(
    "http://localhost:3000"
  );
});

test("teardownScenario fails when a synthetic request survives deletion while still destroying owned sessions", async () => {
  http.get
    .mockReturnValueOnce(
      jsonRes([{ id: "stuck-1", userId: "user-1", subjectId: "subj-1" }])
    )
    .mockReturnValueOnce(
      jsonRes([{ id: "stuck-1", userId: "user-1", subjectId: "subj-1" }])
    );

  const { teardownScenario } = await import("./lib/workflow.js");
  expect(() =>
    teardownScenario({
      users: [
        { userId: "user-1", cookie: "authjs.session-token=u1", owned: true },
      ],
      admins: [
        { userId: "admin-1", cookie: "authjs.session-token=a1", owned: true },
      ],
      fixture: {
        subjectId: "subj-1",
        currentClassId: "cls-a",
        preferredClassId: "cls-b",
      },
    })
  ).toThrow("Synthetic swap-request cleanup failed");

  // Owned user/admin sessions are still deleted despite sweep failure.
  expect(
    http.del.mock.calls.filter(([url]) => url.endsWith("/api/auth/test-session"))
  ).toHaveLength(2);
});

for (const scenario of ["smoke", "load", "stress", "spike"]) {
  test(`${scenario} executes paced write lifecycle with isolated cookie jars, post-delete verification, and explicit setup/teardown timeouts`, async () => {
    const data = makeHealthyScenarioMocks();
    const mod = await import(`./scenarios/${scenario}.js`);
    expect(mod.options.setupTimeout).toBeTruthy();
    expect(mod.options.teardownTimeout).toBeTruthy();

    mod.default(data);
    const wait = sleep.mock.calls[0][0];
    expect(wait).toBeGreaterThanOrEqual(3);
    expect(
      http.get.mock.calls.filter(([url]) =>
        url.endsWith("/api/dashboard/stats")
      )
    ).toHaveLength(1);
    expect(
      http.get.mock.calls.filter(([url]) => url.endsWith("/api/admin/cron"))
    ).toHaveLength(1);
    expect(Math.ceil(60 / wait)).toBeLessThan(30);

    // Every request (including unauthenticated /api/health) uses a fresh CookieJar and timeout.
    for (const [, params] of http.get.mock.calls) {
      expect(params.jar).toBeInstanceOf(CookieJar);
      expect(params.timeout).toBe("10s");
    }
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(http.post.mock.calls[0][2].jar).toBeInstanceOf(CookieJar);
    expect(http.post.mock.calls[0][2].redirects).toBe(0);
    expect(http.post.mock.calls[0][2].headers.Origin).toBe(
      "http://localhost:3000"
    );
    expect(http.del).toHaveBeenCalledTimes(1);
    expect(http.del.mock.calls[0][2].jar).toBeInstanceOf(CookieJar);
    expect(http.del.mock.calls[0][2].redirects).toBe(0);

    // Read-back + post-delete verification GETs both ran.
    expect(
      http.get.mock.calls.filter(([url]) =>
        url.endsWith("/api/swap-requests/single")
      )
    ).toHaveLength(2);

    expect(rateMetrics.invariant_violations).toHaveBeenCalled();
    expect(
      rateMetrics.invariant_violations.mock.calls.every(([v]) => v === false)
    ).toBe(true);
  });
}

test("write pacing samples clock at POST so slow health/stats preamble never compresses spacing below 16s", async () => {
  const data = makeHealthyScenarioMocks();
  const { runScenarioIteration } = await import("./lib/workflow.js");
  const { WRITE_INTERVAL_MS } = await import("./lib/config.js");

  expect(Math.ceil(60_000 / WRITE_INTERVAL_MS)).toBeLessThan(5);

  let clock = 1_000;
  const origGet = http.get.getMockImplementation();
  http.get.mockImplementation((url) => {
    // Simulate a 4s slow health/stats preamble on the first iteration.
    if (url.endsWith("/api/health")) clock += 4_000;
    return origGet(url);
  });

  runScenarioIteration(data, { now: () => clock }); // POST runs at clock=5_000
  expect(http.post).toHaveBeenCalledTimes(1);

  clock = 16_999; // +4_000 in /api/health -> 20_999 (15_999 ms after POST)
  runScenarioIteration(data, { now: () => clock });
  expect(http.post).toHaveBeenCalledTimes(1);

  clock = 17_000; // +4_000 in /api/health -> 21_000 (16_000 ms after POST)
  runScenarioIteration(data, { now: () => clock });
  expect(http.post).toHaveBeenCalledTimes(2);
});

test("lost-response POST recovers created ID from list GET and cleans up; transient DELETE failure retries before next POST", async () => {
  const data = makeHealthyScenarioMocks();
  const active = {
    id: "req-committed",
    userId: "user-1",
    subjectId: "subj-1",
    currentClassId: "cls-a",
    preferredClassIds: ["cls-b"],
    status: "ACTIVE",
  };
  let exists = false;
  let deleteAttempts = 0;

  http.post.mockImplementation(() => {
    // Server committed, client timed out (status 0).
    exists = true;
    return { status: 0, json: () => null };
  });
  http.get.mockImplementation((url) => {
    if (url.endsWith("/api/health")) {
      return jsonRes({
        status: "healthy",
        services: { database: { status: "healthy" } },
      });
    }
    if (url.endsWith("/api/swap-requests/single")) {
      return jsonRes(exists ? [active] : []);
    }
    if (url.endsWith("/api/matches")) return jsonRes([]);
    if (url.endsWith("/api/admin/cron")) return jsonRes({ success: true });
    return jsonRes({});
  });
  http.del.mockImplementation(() => {
    deleteAttempts++;
    if (deleteAttempts === 1) return { status: 503 };
    exists = false;
    return { status: 200 };
  });

  const { runScenarioIteration } = await import("./lib/workflow.js");
  // Iteration 1: POST times out, GET recovers req-committed, first DELETE fails (503).
  runScenarioIteration(data, { now: 1_000 });
  expect(http.post).toHaveBeenCalledTimes(1);
  expect(http.del).toHaveBeenCalledTimes(1);
  expect(http.del.mock.calls[0][0]).toBe(
    "http://localhost:3000/api/swap-requests/single/req-committed"
  );

  // Iteration 2: retries DELETE of req-committed first and succeeds without hitting 409.
  runScenarioIteration(data, { now: 5_000 });
  expect(http.post).toHaveBeenCalledTimes(1);
  expect(http.del).toHaveBeenCalledTimes(2);
  expect(exists).toBe(false);
});

test("no-op 200 DELETE that leaves request active flags an invariant violation", async () => {
  const data = makeHealthyScenarioMocks();
  http.del.mockReturnValue({ status: 200 }); // does NOT clear createdRequest

  const { runScenarioIteration } = await import("./lib/workflow.js");
  runScenarioIteration(data, { now: 1_000 });
  expect(rateMetrics.invariant_violations).toHaveBeenCalledWith(true);
});

test("HTTP transport/5xx errors do not falsely trigger invariant_violations", async () => {
  const data = makeHealthyScenarioMocks();
  http.get.mockReturnValue({ status: 503, json: () => null });
  http.post.mockReturnValue({ status: 503, json: () => null });

  const { runScenarioIteration } = await import("./lib/workflow.js");
  runScenarioIteration(data, { now: 1_000 });
  expect(rateMetrics.server_errors).toHaveBeenCalledWith(true);
  expect(rateMetrics.invariant_violations).not.toHaveBeenCalled();
});

test("invariant checks flag leaks, duplicates, empty lists, self-swaps, and ACCEPTED phone opt-out leaks", async () => {
  const {
    hasValidCreatedSwapRequest,
    hasValidSwapRequestList,
    hasValidMatchesList,
  } = await import("./lib/workflow.js");

  const fixture = {
    subjectId: "s1",
    currentClassId: "c1",
    preferredClassId: "c2",
  };

  expect(
    hasValidCreatedSwapRequest(
      {
        id: "r1",
        userId: "u1",
        subjectId: "s1",
        currentClassId: "c1",
        preferredClassIds: ["c2"],
        status: "ACTIVE",
      },
      "u1",
      fixture
    )
  ).toBe(true);
  expect(
    hasValidCreatedSwapRequest(
      {
        id: "r1",
        userId: "u2",
        subjectId: "s1",
        currentClassId: "c1",
        preferredClassIds: ["c2"],
        status: "ACTIVE",
      },
      "u1",
      fixture
    )
  ).toBe(false);

  // Empty id or empty preferredClassIds or duplicate preferredClassIds
  expect(
    hasValidSwapRequestList(
      [
        {
          id: "",
          userId: "u1",
          subjectId: "s1",
          currentClassId: "c1",
          preferredClassIds: ["c2"],
          status: "ACTIVE",
        },
      ],
      "u1"
    )
  ).toBe(false);
  expect(
    hasValidSwapRequestList(
      [
        {
          id: "r1",
          userId: "u1",
          subjectId: "s1",
          currentClassId: "c1",
          preferredClassIds: [],
          status: "ACTIVE",
        },
      ],
      "u1"
    )
  ).toBe(false);
  expect(
    hasValidSwapRequestList(
      [
        {
          id: "r1",
          userId: "u1",
          subjectId: "s1",
          currentClassId: "c1",
          preferredClassIds: ["c2", "c2"],
          status: "ACTIVE",
        },
      ],
      "u1"
    )
  ).toBe(false);

  // Duplicate active request on same subject
  expect(
    hasValidSwapRequestList(
      [
        {
          id: "r1",
          userId: "u1",
          subjectId: "s1",
          currentClassId: "c1",
          preferredClassIds: ["c2"],
          status: "ACTIVE",
        },
        {
          id: "r2",
          userId: "u1",
          subjectId: "s1",
          currentClassId: "c1",
          preferredClassIds: ["c3"],
          status: "ACTIVE",
        },
      ],
      "u1"
    )
  ).toBe(false);

  // Cross-user leak & self-swap & missing expectedId & lingering absentId
  expect(
    hasValidSwapRequestList(
      [
        {
          id: "r1",
          userId: "u2",
          subjectId: "s1",
          currentClassId: "c1",
          preferredClassIds: ["c2"],
          status: "ACTIVE",
        },
      ],
      "u1"
    )
  ).toBe(false);
  expect(
    hasValidSwapRequestList(
      [
        {
          id: "r1",
          userId: "u1",
          subjectId: "s1",
          currentClassId: "c1",
          preferredClassIds: ["c1"],
          status: "ACTIVE",
        },
      ],
      "u1"
    )
  ).toBe(false);
  expect(
    hasValidSwapRequestList([], "u1", { expectedId: "r-missing" })
  ).toBe(false);
  expect(
    hasValidSwapRequestList(
      [
        {
          id: "r-deleted",
          userId: "u1",
          subjectId: "s1",
          currentClassId: "c1",
          preferredClassIds: ["c2"],
          status: "ACTIVE",
        },
      ],
      "u1",
      { absentId: "r-deleted" }
    )
  ).toBe(false);

  // Valid PROPOSED match (no contact info)
  expect(
    hasValidMatchesList(
      [
        {
          id: "m1",
          status: "PROPOSED",
          participants: [
            { userId: "u1", user: { id: "u1", name: "User 1" } },
            { userId: "u2", user: { id: "u2", name: "User 2" } },
          ],
        },
      ],
      "u1"
    )
  ).toBe(true);

  // Valid ACCEPTED match respecting phone opt-out (other user phone is null; caller sees own phone)
  expect(
    hasValidMatchesList(
      [
        {
          id: "m1",
          status: "ACCEPTED",
          participants: [
            {
              userId: "u1",
              user: {
                id: "u1",
                name: "User 1",
                email: "u1@example.test",
                phone: "911111111",
                sharePhoneOnMatch: false,
              },
            },
            {
              userId: "u2",
              user: {
                id: "u2",
                name: "User 2",
                email: "u2@example.test",
                phone: null,
                sharePhoneOnMatch: false,
              },
            },
          ],
        },
      ],
      "u1"
    )
  ).toBe(true);

  // ACCEPTED match leaking opted-out participant's phone
  expect(
    hasValidMatchesList(
      [
        {
          id: "m1",
          status: "ACCEPTED",
          participants: [
            {
              userId: "u1",
              user: {
                id: "u1",
                name: "User 1",
                email: "u1@example.test",
                phone: null,
                sharePhoneOnMatch: false,
              },
            },
            {
              userId: "u2",
              user: {
                id: "u2",
                name: "User 2",
                email: "u2@example.test",
                phone: "922222222",
                sharePhoneOnMatch: false,
              },
            },
          ],
        },
      ],
      "u1"
    )
  ).toBe(false);

  // Contact leak on non-ACCEPTED match (email or sharePhoneOnMatch)
  expect(
    hasValidMatchesList(
      [
        {
          id: "m1",
          status: "PROPOSED",
          participants: [
            { userId: "u1", user: { id: "u1", name: "User 1" } },
            {
              userId: "u2",
              user: { id: "u2", name: "User 2", sharePhoneOnMatch: true },
            },
          ],
        },
      ],
      "u1"
    )
  ).toBe(false);

  // Duplicate match IDs, <2 participants, duplicate participant IDs, cross-user leak
  expect(
    hasValidMatchesList(
      [
        { id: "m1", status: "PROPOSED", participants: [{ userId: "u1" }, { userId: "u2" }] },
        { id: "m1", status: "PROPOSED", participants: [{ userId: "u1" }, { userId: "u3" }] },
      ],
      "u1"
    )
  ).toBe(false);
  expect(
    hasValidMatchesList(
      [{ id: "m1", status: "PROPOSED", participants: [{ userId: "u1" }] }],
      "u1"
    )
  ).toBe(false);
  expect(
    hasValidMatchesList(
      [
        {
          id: "m1",
          status: "PROPOSED",
          participants: [{ userId: "u1" }, { userId: "u1" }],
        },
      ],
      "u1"
    )
  ).toBe(false);
  expect(
    hasValidMatchesList(
      [
        {
          id: "m1",
          status: "PROPOSED",
          participants: [{ userId: "u2" }, { userId: "u3" }],
        },
      ],
      "u1"
    )
  ).toBe(false);
});

test("THRESHOLDS enforces zero invariant violations, zero 5xx, <1% failures, and 100% checks", async () => {
  const { THRESHOLDS } = await import("./lib/config.js");
  expect(THRESHOLDS).toEqual({
    checks: ["rate==1.0"],
    http_req_failed: ["rate<0.01"],
    server_errors: ["rate==0"],
    invariant_violations: ["rate==0"],
  });
});

test.each([
  [undefined, undefined, "http://localhost:3000"],
  ["http://localhost:3000", undefined, "http://localhost:3000"],
  ["http://127.0.0.1:3000/", undefined, "http://127.0.0.1:3000"],
  ["http://[::1]:3000", undefined, "http://[::1]:3000"],
  ["https://staging.example.com", "1", "https://staging.example.com"],
  ["https://staging.example.com/app/", "1", "https://staging.example.com"],
])(
  "accepts target %s (allowRemote=%s) with origin %s",
  async (url, allowRemote, expectedOrigin) => {
    const { resolveBaseUrl, resolveOrigin } = await import("./lib/config.js");
    const resolved = resolveBaseUrl(url, allowRemote);
    expect(resolveOrigin(resolved)).toBe(expectedOrigin);
  }
);

test.each([
  "https://unclassed.example.com",
  "http://localhost.evil.com",
  "http://localhost@evil.com",
  "http://127.0.0.1.evil.com",
])("refuses remote target %s without K6_ALLOW_REMOTE", async (url) => {
  const { resolveBaseUrl } = await import("./lib/config.js");
  expect(() => resolveBaseUrl(url, undefined)).toThrow("K6_ALLOW_REMOTE");
  expect(() => resolveBaseUrl(url, "true")).toThrow("K6_ALLOW_REMOTE");
});

test("refuses plain HTTP remote target even with K6_ALLOW_REMOTE=1", async () => {
  const { resolveBaseUrl } = await import("./lib/config.js");
  expect(() => resolveBaseUrl("http://staging.example.com", "1")).toThrow(
    "https://"
  );
});
