import { check, sleep } from "k6";
import http from "k6/http";
import { Rate } from "k6/metrics";

import {
  createScenarioSessions,
  destroySessions,
  sessionParams,
  sessionWriteParams,
  unauthParams,
} from "./auth.js";
import {
  BASE_URL,
  SYNTHETIC_SUBJECT_CODE,
  WRITE_INTERVAL_MS,
} from "./config.js";

const serverErrors = new Rate("server_errors");
const invariantViolations = new Rate("invariant_violations");

// Per-VU state (k6 isolates module state per VU).
let lastWriteAt = -Infinity;
let pendingDeleteId = null;

function parseJson(res) {
  try {
    return res.json();
  } catch {
    return null;
  }
}

function pickCycleFreeFixture(
  subjects,
  classes,
  activeRequests,
  scenarioUserIds,
  reservedSubjectCode = ""
) {
  if (!Array.isArray(subjects) || subjects.length === 0) {
    throw new Error(
      "Need at least 1 seeded subject to run swap-request creation (run pnpm seed)"
    );
  }
  if (!Array.isArray(classes) || classes.length < 2) {
    throw new Error(
      "Need at least 2 seeded classes to run swap-request creation (run pnpm seed)"
    );
  }

  const subjectsWithScenarioActive = new Set();
  const activeBySubject = new Map();
  for (const req of activeRequests) {
    if (scenarioUserIds.has(req.userId)) {
      subjectsWithScenarioActive.add(req.subjectId);
    }
    const bucket = activeBySubject.get(req.subjectId) || [];
    bucket.push(req);
    activeBySubject.set(req.subjectId, bucket);
  }

  if (subjectsWithScenarioActive.size > 0) {
    console.warn(
      `[k6 setup] Scenario accounts already have ACTIVE swap requests on ${subjectsWithScenarioActive.size} subject(s); inspect staging for orphaned requests.`
    );
  }

  const classesByYear = new Map();
  for (const cls of classes) {
    const bucket = classesByYear.get(cls.year) || [];
    bucket.push(cls);
    classesByYear.set(cls.year, bucket);
  }

  let candidateSubjects = subjects;
  if (reservedSubjectCode) {
    candidateSubjects = subjects.filter(
      (s) =>
        typeof s.code === "string" &&
        s.code.trim().toUpperCase() === reservedSubjectCode
    );
    if (candidateSubjects.length === 0) {
      throw new Error(
        `Configured K6_SUBJECT_CODE "${reservedSubjectCode}" was not found in /api/subjects`
      );
    }
  }

  const eligibleSubjects = candidateSubjects.filter(
    (s) => !subjectsWithScenarioActive.has(s.id)
  );
  // Prefer subjects with zero active requests so synthetic writes cannot match existing users.
  eligibleSubjects.sort(
    (a, b) =>
      (activeBySubject.get(a.id)?.length || 0) -
      (activeBySubject.get(b.id)?.length || 0)
  );

  for (const subject of eligibleSubjects) {
    const sameYear = classesByYear.get(subject.year) || [];
    const pool = sameYear.length >= 2 ? sameYear : classes;
    const existing = activeBySubject.get(subject.id) || [];
    const occupiedSources = new Set(existing.map((r) => r.currentClassId));

    // Choosing a target with out-degree 0 guarantees no swap cycle of any length can form.
    const preferredClass = pool.find((cls) => !occupiedSources.has(cls.id));
    if (!preferredClass) continue;
    const currentClass = pool.find((cls) => cls.id !== preferredClass.id);
    if (!currentClass) continue;

    return {
      subjectId: subject.id,
      currentClassId: currentClass.id,
      preferredClassId: preferredClass.id,
    };
  }

  throw new Error(
    "Unable to find a conflict-free subject/class pair for synthetic swap requests"
  );
}

export function discoverSwapFixture(sessions) {
  const user = sessions.users[0];
  const admin = sessions.admins[0];

  const subjectsRes = http.get(`${BASE_URL}/api/subjects`, sessionParams(user));
  const classesRes = http.get(`${BASE_URL}/api/classes`, sessionParams(user));
  const activeRes = http.get(
    `${BASE_URL}/api/swap-requests/single?status=ACTIVE`,
    sessionParams(admin)
  );
  const acceptedMatchesRes = http.get(
    `${BASE_URL}/api/matches?status=ACCEPTED`,
    sessionParams(admin)
  );

  if (
    subjectsRes.status !== 200 ||
    classesRes.status !== 200 ||
    activeRes.status !== 200 ||
    acceptedMatchesRes.status !== 200
  ) {
    throw new Error(
      `Failed to load synthetic swap fixture (subjects=${subjectsRes.status}, classes=${classesRes.status}, active=${activeRes.status}, matches=${acceptedMatchesRes.status})`
    );
  }

  const subjects = parseJson(subjectsRes);
  const classes = parseJson(classesRes);
  const activeRequests = parseJson(activeRes);
  const acceptedMatches = parseJson(acceptedMatchesRes);
  if (!Array.isArray(activeRequests) || !Array.isArray(acceptedMatches)) {
    throw new Error("Invalid setup payload while discovering synthetic swap fixture");
  }

  const scenarioUserIds = new Set(
    sessions.users.map((entry) => entry.userId).filter(Boolean)
  );

  for (const match of acceptedMatches) {
    if (
      Array.isArray(match?.participants) &&
      match.participants.some((p) => scenarioUserIds.has(p?.userId))
    ) {
      throw new Error(
        "Scenario USER account has a blocking ACCEPTED match; clear or replace the synthetic account before running k6"
      );
    }
  }

  return pickCycleFreeFixture(
    subjects,
    classes,
    activeRequests,
    scenarioUserIds,
    SYNTHETIC_SUBJECT_CODE
  );
}

export function setupScenario(count) {
  const sessions = createScenarioSessions(count);
  try {
    const fixture = discoverSwapFixture(sessions);
    return { ...sessions, fixture };
  } catch (error) {
    destroySessions([...sessions.users, ...sessions.admins]);
    throw error;
  }
}

export function teardownScenario(data) {
  let leftoverCleanupFailed = false;
  try {
    if (data?.fixture?.subjectId && data?.admins?.[0] && data?.users?.length) {
      const scenarioUserIds = new Set(
        data.users.map((entry) => entry.userId).filter(Boolean)
      );
      if (scenarioUserIds.size > 0) {
        const res = http.get(
          `${BASE_URL}/api/swap-requests/single`,
          sessionParams(data.admins[0])
        );
        const allRequests = res.status === 200 ? parseJson(res) : null;
        if (!Array.isArray(allRequests)) {
          leftoverCleanupFailed = true;
        } else {
          const leftovers = allRequests.filter(
            (req) =>
              req.subjectId === data.fixture.subjectId &&
              scenarioUserIds.has(req.userId)
          );
          for (const req of leftovers) {
            const delRes = http.del(
              `${BASE_URL}/api/swap-requests/single/${req.id}`,
              null,
              sessionWriteParams(data.admins[0])
            );
            if (delRes.status !== 200 && delRes.status !== 404) {
              leftoverCleanupFailed = true;
            }
          }
          if (leftovers.length > 0 && !leftoverCleanupFailed) {
            const verifyRes = http.get(
              `${BASE_URL}/api/swap-requests/single`,
              sessionParams(data.admins[0])
            );
            const remaining =
              verifyRes.status === 200 ? parseJson(verifyRes) : null;
            if (
              !Array.isArray(remaining) ||
              remaining.some(
                (req) =>
                  req.subjectId === data.fixture.subjectId &&
                  scenarioUserIds.has(req.userId)
              )
            ) {
              leftoverCleanupFailed = true;
            }
          }
        }
      }
    }
  } catch {
    leftoverCleanupFailed = true;
  } finally {
    destroySessions([...(data?.users || []), ...(data?.admins || [])]);
  }

  if (leftoverCleanupFailed) {
    throw new Error(
      "Synthetic swap-request cleanup failed; inspect the isolated test database"
    );
  }
}

export function hasValidCreatedSwapRequest(created, userId, fixture) {
  return Boolean(
    created &&
      typeof created.id === "string" &&
      created.id.length > 0 &&
      created.userId === userId &&
      created.subjectId === fixture.subjectId &&
      created.currentClassId === fixture.currentClassId &&
      Array.isArray(created.preferredClassIds) &&
      created.preferredClassIds.includes(fixture.preferredClassId) &&
      created.status === "ACTIVE"
  );
}

export function hasValidSwapRequestList(
  requests,
  userId,
  { expectedId = null, absentId = null } = {}
) {
  if (!Array.isArray(requests)) return false;
  const activeSubjects = new Set();
  let sawExpected = expectedId === null;

  for (const req of requests) {
    if (
      !req ||
      typeof req.id !== "string" ||
      req.id.length === 0 ||
      req.userId !== userId
    ) {
      return false;
    }
    if (req.id === expectedId) sawExpected = true;
    if (absentId !== null && req.id === absentId) return false;
    if (!Array.isArray(req.preferredClassIds) || req.preferredClassIds.length === 0) {
      return false;
    }
    if (req.preferredClassIds.includes(req.currentClassId)) return false;
    if (new Set(req.preferredClassIds).size !== req.preferredClassIds.length) {
      return false;
    }
    if (req.status === "ACTIVE") {
      if (activeSubjects.has(req.subjectId)) return false;
      activeSubjects.add(req.subjectId);
    }
  }

  return sawExpected;
}

export function hasValidMatchesList(matches, userId) {
  if (!Array.isArray(matches)) return false;
  const seenMatchIds = new Set();

  for (const match of matches) {
    if (
      !match ||
      typeof match.id !== "string" ||
      match.id.length === 0 ||
      seenMatchIds.has(match.id)
    ) {
      return false;
    }
    seenMatchIds.add(match.id);
    if (!Array.isArray(match.participants) || match.participants.length < 2) {
      return false;
    }

    const participantUsers = new Set();
    let includesCaller = false;
    for (const participant of match.participants) {
      if (
        !participant ||
        typeof participant.userId !== "string" ||
        participant.userId.length === 0 ||
        participantUsers.has(participant.userId)
      ) {
        return false;
      }
      participantUsers.add(participant.userId);
      if (participant.userId === userId) includesCaller = true;

      if (participant.user) {
        if (match.status !== "ACCEPTED") {
          // Contact info and opt-in flag must only be projected on ACCEPTED matches.
          if (
            participant.user.email !== undefined ||
            participant.user.phone !== undefined ||
            participant.user.sharePhoneOnMatch !== undefined
          ) {
            return false;
          }
        } else if (
          participant.userId !== userId &&
          !participant.user.sharePhoneOnMatch &&
          participant.user.phone !== null &&
          participant.user.phone !== undefined
        ) {
          // On ACCEPTED matches, another participant's phone must be masked unless opted in.
          return false;
        }
      }
    }

    if (!includesCaller) return false;
  }

  return true;
}

function recordInvariant(label, ok) {
  invariantViolations.add(!ok);
  check(ok, { [`invariant: ${label}`]: (value) => value === true });
}

function deleteSyntheticRequest(user, requestId) {
  const delRes = http.del(
    `${BASE_URL}/api/swap-requests/single/${requestId}`,
    null,
    sessionWriteParams(user)
  );
  serverErrors.add(delRes.status >= 500);
  check(delRes, {
    "swap-requests/single DELETE → 200": (r) => r.status === 200,
  });
  if (delRes.status !== 200 && delRes.status !== 404) {
    return false;
  }

  // Verify the deleted request is actually gone rather than trusting a 200 blindly.
  const verifyRes = http.get(
    `${BASE_URL}/api/swap-requests/single`,
    sessionParams(user)
  );
  serverErrors.add(verifyRes.status >= 500);
  check(verifyRes, {
    "swap-requests/single post-delete → 200": (r) => r.status === 200,
  });
  if (verifyRes.status !== 200) return false;

  const verifyBody = parseJson(verifyRes);
  const removed = hasValidSwapRequestList(verifyBody, user.userId, {
    absentId: requestId,
  });
  recordInvariant("deleted swap request no longer appears in list", removed);
  return removed;
}

export function runScenarioIteration(data, { now = Date.now } = {}) {
  const getNow = typeof now === "function" ? now : () => now;
  const user = data.users[(__VU - 1) % data.users.length];
  const admin = data.admins[(__VU - 1) % data.admins.length];

  // Unauthenticated health check (fresh empty jar prevents leaking session cookies)
  {
    const res = http.get(`${BASE_URL}/api/health`, unauthParams());
    serverErrors.add(res.status >= 500);
    check(res, { "health → 200": (r) => r.status === 200 });
    if (res.status === 200) {
      const body = parseJson(res);
      recordInvariant(
        "health reports healthy database",
        body?.status === "healthy" &&
          body?.services?.database?.status === "healthy"
      );
    }
  }

  // Authenticated user dashboard stats
  {
    const res = http.get(
      `${BASE_URL}/api/dashboard/stats`,
      sessionParams(user)
    );
    serverErrors.add(res.status >= 500);
    check(res, { "dashboard/stats → 200": (r) => r.status === 200 });
  }

  // Retry deleting any request stranded by an earlier transient DELETE failure before writing again.
  if (pendingDeleteId) {
    if (deleteSyntheticRequest(user, pendingDeleteId)) {
      pendingDeleteId = null;
    }
  }

  // Sample clock immediately before POST so slow health/stats calls never compress write spacing.
  const shouldWrite = Boolean(
    data.fixture &&
      !pendingDeleteId &&
      getNow() - lastWriteAt >= WRITE_INTERVAL_MS
  );
  if (shouldWrite) {
    let createdId = null;

    const createRes = http.post(
      `${BASE_URL}/api/swap-requests/single`,
      JSON.stringify({
        subjectId: data.fixture.subjectId,
        currentClassId: data.fixture.currentClassId,
        preferredClassIds: [data.fixture.preferredClassId],
        preferenceOrderMatters: true,
      }),
      sessionWriteParams(user, { json: true })
    );
    lastWriteAt = getNow();
    serverErrors.add(createRes.status >= 500);
    check(createRes, {
      "swap-requests/single POST → 201": (r) => r.status === 201,
    });

    if (createRes.status === 201) {
      const created = parseJson(createRes);
      if (typeof created?.id === "string" && created.id.length > 0) {
        createdId = created.id;
      }
      recordInvariant(
        "created swap request matches caller and payload",
        hasValidCreatedSwapRequest(created, user.userId, data.fixture)
      );
    }

    try {
      const listRes = http.get(
        `${BASE_URL}/api/swap-requests/single`,
        sessionParams(user)
      );
      serverErrors.add(listRes.status >= 500);
      check(listRes, {
        "swap-requests/single → 200": (r) => r.status === 200,
      });
      if (listRes.status === 200) {
        const listBody = parseJson(listRes);
        // If POST committed server-side but its response was lost, recover the created ID for cleanup.
        if (!createdId && Array.isArray(listBody)) {
          const recovered = listBody.find(
            (req) =>
              req?.status === "ACTIVE" &&
              req.subjectId === data.fixture.subjectId &&
              req.userId === user.userId
          );
          if (typeof recovered?.id === "string" && recovered.id.length > 0) {
            createdId = recovered.id;
          }
        }
        recordInvariant(
          "swap-requests list preserves isolation and uniqueness",
          hasValidSwapRequestList(listBody, user.userId, {
            expectedId: createdId,
          })
        );
      }
    } finally {
      if (createdId) {
        const deleted = deleteSyntheticRequest(user, createdId);
        if (!deleted) {
          pendingDeleteId = createdId;
        }
      }
    }
  } else {
    const listRes = http.get(
      `${BASE_URL}/api/swap-requests/single`,
      sessionParams(user)
    );
    serverErrors.add(listRes.status >= 500);
    check(listRes, { "swap-requests/single → 200": (r) => r.status === 200 });
    if (listRes.status === 200) {
      recordInvariant(
        "swap-requests list preserves isolation and uniqueness",
        hasValidSwapRequestList(parseJson(listRes), user.userId)
      );
    }
  }

  // Retrieving matches
  {
    const res = http.get(`${BASE_URL}/api/matches`, sessionParams(user));
    serverErrors.add(res.status >= 500);
    check(res, { "matches → 200": (r) => r.status === 200 });
    if (res.status === 200) {
      recordInvariant(
        "matches preserve isolation, uniqueness and contact privacy",
        hasValidMatchesList(parseJson(res), user.userId)
      );
    }
  }

  // Admin endpoint — read-only stats, no scheduler side-effects
  {
    const res = http.get(`${BASE_URL}/api/admin/cron`, sessionParams(admin));
    serverErrors.add(res.status >= 500);
    check(res, { "admin/cron → 200": (r) => r.status === 200 });
    if (res.status === 200) {
      const body = parseJson(res);
      recordInvariant("admin/cron reports success", body?.success === true);
    }
  }

  // Keep every scenario below the per-session stats endpoint limit (30/min).
  sleep(3 + Math.random());
}
