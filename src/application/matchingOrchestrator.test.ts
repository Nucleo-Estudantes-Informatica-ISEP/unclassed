import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";

import { logger } from "@/lib/logger";
import * as partitionLock from "@/services/partitionLock";
import * as bundleSwapRequestRepo from "@/application/repositories/bundleSwapRequestRepository";
import * as classRepo from "@/application/repositories/classRepository";
import * as graphPartitionRepo from "@/application/repositories/graphPartitionRepository";
import * as matchRepo from "@/application/repositories/matchRepository";
import * as singleSwapRequestRepo from "@/application/repositories/singleSwapRequestRepository";
import * as subjectRepo from "@/application/repositories/subjectRepository";
import * as txRepo from "@/application/repositories/transactionRepository";
import * as userRepo from "@/application/repositories/userRepository";
import type { Graph } from "@/domain/graph/graph";
import {
  buildCompatibilityGraph,
  type CompatibilityEdge,
  type MatchingRequest,
} from "@/domain/matching/algorithms";

import {
  assembleCycleMatch,
  MatchingOrchestrator,
} from "./matchingOrchestrator";

vi.mock("@/services/emailService", () => ({ emailService: {} }));

const requests: MatchingRequest[] = [
  {
    requestId: "a",
    userId: "user-a",
    currentClassId: "class-a",
    preferredClassIds: ["class-b"],
    preferenceOrderMatters: true,
    requestType: "single",
    priority: 1,
    createdAt: new Date("2026-08-28T00:00:00.000Z"),
    subjectId: "subject-1",
  },
  {
    requestId: "b",
    userId: "user-b",
    currentClassId: "class-b",
    preferredClassIds: ["class-a"],
    preferenceOrderMatters: true,
    requestType: "single",
    priority: 1,
    createdAt: new Date("2026-08-28T00:00:00.000Z"),
    subjectId: "subject-1",
  },
];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("assembles cycle processing time from the orchestration start", () => {
  vi.spyOn(Date, "now").mockReturnValue(1_500);

  const match = assembleCycleMatch(
    ["a", "b"],
    buildCompatibilityGraph(requests),
    "subject-1",
    1_000
  );

  assert.equal(match?.processingTime, 500);
});

test("warns when a malformed cycle has no edge", () => {
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

  const match = assembleCycleMatch(
    ["a", "missing"],
    buildCompatibilityGraph(requests),
    "subject-1",
    1_000
  );

  assert.equal(match, null);
  assert.deepEqual(warn.mock.calls, [["Missing edge from to"]]);
});

test("warns when a malformed cycle has no request details", () => {
  const edge = buildCompatibilityGraph(requests).outgoingEdges("a")[0];
  assert.ok(edge);

  const graph: Graph<MatchingRequest, CompatibilityEdge> = {
    size: 0,
    edgeCount: 1,
    addVertex: () => undefined,
    addEdge: () => undefined,
    vertex: () => undefined,
    vertices: () => new Map<string, MatchingRequest>().entries(),
    outgoingEdges: () => [edge],
  };

  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

  const match = assembleCycleMatch(["a", "b"], graph, "subject-1", 1_000);

  assert.equal(match, null);
  assert.deepEqual(warn.mock.calls, [["Request details not found for"]]);
});

test("getGraphSnapshot preserves nodes and compatibility edges", async () => {
  const createdAt = new Date("2026-09-01T12:00:00.000Z");

  vi.spyOn(graphPartitionRepo, "findUnique").mockResolvedValue({
    id: "partition-1",
    partitionKey: "subject-1",
    ticketType: "SPECIFIC_CLASS",
    subjectId: "subject-1",
    year: null,
    activeRequests: 3,
    priority: 1,
    lastProcessed: null,
    avgProcessingTime: null,
    successRate: null,
    isLocked: false,
    lockedAt: null,
    lockedBy: null,
    createdAt,
    updatedAt: createdAt,
  });

  vi.spyOn(singleSwapRequestRepo, "findMany").mockResolvedValue([
    {
      id: "single-a",
      userId: "user-a",
      currentClassId: "class-a",
      preferredClassIds: ["class-b"],
      preferenceOrderMatters: true,
      priority: 1,
      createdAt,
      subjectId: "subject-1",
      graphPartition: "subject-1",
      status: "ACTIVE",
    },
    {
      id: "single-b",
      userId: "user-b",
      currentClassId: "class-b",
      preferredClassIds: ["class-a"],
      preferenceOrderMatters: true,
      priority: 1,
      createdAt,
      subjectId: "subject-1",
      graphPartition: "subject-1",
      status: "ACTIVE",
    },
  ] as never);

  vi.spyOn(bundleSwapRequestRepo, "findMany").mockResolvedValue([
    {
      id: "bundle-c",
      userId: "user-c",
      currentClassId: "class-c",
      preferredClassIds: ["class-a"],
      preferenceOrderMatters: true,
      priority: 2,
      createdAt,
      graphPartition: "subject-1",
      status: "ACTIVE",
    },
  ] as never);

  // No users are excluded by an already accepted permanent match.
  vi.spyOn(matchRepo, "findMany").mockResolvedValue([]);

  vi.spyOn(userRepo, "findMany").mockResolvedValue([
    { id: "user-a", name: "Alice" },
    { id: "user-b", name: "Bob" },
    { id: "user-c", name: "Carol" },
  ] as never);

  vi.spyOn(classRepo, "findManyByIds").mockResolvedValue([
    { id: "class-a", name: "Class A" },
    { id: "class-b", name: "Class B" },
    { id: "class-c", name: "Class C" },
  ] as never);

  vi.spyOn(subjectRepo, "findManyByIds").mockResolvedValue([
    { id: "subject-1", name: "Algorithms" },
  ] as never);

  const orchestrator = new MatchingOrchestrator();
  const snapshot = await orchestrator.getGraphSnapshot("subject-1");

  assert.deepEqual(
    snapshot.nodes.map((node) => ({
      id: node.id,
      userId: node.userId,
      userName: node.userName,
      currentClassId: node.currentClassId,
      currentClassName: node.currentClassName,
      requestType: node.requestType,
      subjectName: node.subjectName,
    })),
    [
      {
        id: "single-a",
        userId: "user-a",
        userName: "Alice",
        currentClassId: "class-a",
        currentClassName: "Class A",
        requestType: "single",
        subjectName: "Algorithms",
      },
      {
        id: "single-b",
        userId: "user-b",
        userName: "Bob",
        currentClassId: "class-b",
        currentClassName: "Class B",
        requestType: "single",
        subjectName: "Algorithms",
      },
      {
        id: "bundle-c",
        userId: "user-c",
        userName: "Carol",
        currentClassId: "class-c",
        currentClassName: "Class C",
        requestType: "bundle",
        subjectName: undefined,
      },
    ]
  );

  assert.deepEqual(
    snapshot.edges.map((edge) => ({
      from: edge.from,
      to: edge.to,
      weight: edge.weight,
      satisfactionScore: edge.satisfactionScore,
      fromClassId: edge.fromClassId,
      fromClassName: edge.fromClassName,
      toClassId: edge.toClassId,
      toClassName: edge.toClassName,
    })),
    [
      {
        from: "single-a",
        to: "single-b",
        weight: 1,
        satisfactionScore: 1,
        fromClassId: "class-a",
        fromClassName: "Class A",
        toClassId: "class-b",
        toClassName: "Class B",
      },
      {
        from: "single-b",
        to: "single-a",
        weight: 1,
        satisfactionScore: 1,
        fromClassId: "class-b",
        fromClassName: "Class B",
        toClassId: "class-a",
        toClassName: "Class A",
      },
      {
        from: "bundle-c",
        to: "single-a",
        weight: 0.6666666666666666,
        satisfactionScore: 1,
        fromClassId: "class-c",
        fromClassName: "Class C",
        toClassId: "class-a",
        toClassName: "Class A",
      },
    ]
  );
});

function makePartition(overrides: Record<string, unknown> = {}) {
  const createdAt = new Date("2026-09-01T12:00:00.000Z");
  return {
    id: "partition-1",
    partitionKey: "subject-subject-1",
    ticketType: "SPECIFIC_CLASS" as const,
    subjectId: "subject-1",
    year: 1,
    activeRequests: 2,
    priority: 1,
    lastProcessed: null,
    avgProcessingTime: null,
    successRate: null,
    isLocked: false,
    lockedAt: null,
    lockedBy: null,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

test("processImmediateMatches retries brief partition lock contention and unlocks after matching", async () => {
  vi.useFakeTimers();
  const createdAt = new Date("2026-09-01T12:00:00.000Z");
  const requestRecord = {
    id: "single-b",
    userId: "user-b",
    currentClassId: "class-b",
    preferredClassIds: ["class-a"],
    preferenceOrderMatters: true,
    priority: 1,
    createdAt,
    subjectId: "subject-1",
    graphPartition: "subject-subject-1",
    status: "ACTIVE",
  };
  const peerRecord = {
    id: "single-a",
    userId: "user-a",
    currentClassId: "class-a",
    preferredClassIds: ["class-b"],
    preferenceOrderMatters: true,
    priority: 1,
    createdAt,
    subjectId: "subject-1",
    graphPartition: "subject-subject-1",
    status: "ACTIVE",
  };

  vi.spyOn(singleSwapRequestRepo, "findUnique").mockResolvedValue(
    requestRecord as never
  );
  vi.spyOn(subjectRepo, "findById").mockResolvedValue({
    id: "subject-1",
    year: 1,
  } as never);
  vi.spyOn(graphPartitionRepo, "findUnique").mockResolvedValue(makePartition());
  const lockSpy = vi
    .spyOn(partitionLock, "lockPartition")
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  const unlockSpy = vi
    .spyOn(partitionLock, "unlockPartition")
    .mockResolvedValue(undefined);
  vi.spyOn(singleSwapRequestRepo, "findMany")
    .mockResolvedValueOnce([peerRecord] as never)
    .mockResolvedValueOnce([
      { id: "single-b", status: "ACTIVE", provisionalMatchId: null },
      { id: "single-a", status: "ACTIVE", provisionalMatchId: null },
    ] as never)
    .mockResolvedValueOnce([{ subject: { name: "Algorithms" } }] as never);
  vi.spyOn(matchRepo, "findMany").mockResolvedValue([]);
  vi.spyOn(txRepo, "executeInTransaction").mockImplementation(async (fn) =>
    fn({} as never)
  );
  const createMatchSpy = vi
    .spyOn(matchRepo, "create")
    .mockResolvedValue({ id: "match-1" } as never);
  vi.spyOn(singleSwapRequestRepo, "updateMany").mockResolvedValue({
    count: 2,
  } as never);
  vi.spyOn(userRepo, "findMany").mockResolvedValue([] as never);
  vi.spyOn(classRepo, "findManyByIds").mockResolvedValue([
    { id: "class-a", name: "1DA" },
    { id: "class-b", name: "1DB" },
  ] as never);
  vi.spyOn(singleSwapRequestRepo, "count").mockResolvedValue(0);
  vi.spyOn(bundleSwapRequestRepo, "count").mockResolvedValue(0);
  vi.spyOn(graphPartitionRepo, "update").mockResolvedValue(
    makePartition({ activeRequests: 0 })
  );

  const orchestrator = new MatchingOrchestrator();

  const pending = orchestrator.processImmediateMatches("single-b");
  await vi.runAllTimersAsync();
  const matches = await pending;

  assert.equal(lockSpy.mock.calls.length, 2);
  assert.equal(createMatchSpy.mock.calls.length, 1);
  assert.equal(matches.length, 1);
  assert.deepEqual(matches[0].singleSwapRequestIds, ["single-b", "single-a"]);
  assert.deepEqual(unlockSpy.mock.calls, [
    ["partition-1", "immediate-single-b"],
  ]);
});

test("processImmediateMatches skips matching when the request is already permanently matched on retry", async () => {
  vi.useFakeTimers();
  const createdAt = new Date("2026-09-01T12:00:00.000Z");

  vi.spyOn(singleSwapRequestRepo, "findUnique")
    .mockResolvedValueOnce({
      id: "single-b",
      userId: "user-b",
      currentClassId: "class-b",
      preferredClassIds: ["class-a"],
      preferenceOrderMatters: true,
      priority: 1,
      createdAt,
      subjectId: "subject-1",
      graphPartition: "subject-subject-1",
      status: "ACTIVE",
      provisionalUntil: null,
    } as never)
    .mockResolvedValueOnce({
      id: "single-b",
      userId: "user-b",
      currentClassId: "class-b",
      preferredClassIds: ["class-a"],
      preferenceOrderMatters: true,
      priority: 1,
      createdAt,
      subjectId: "subject-1",
      graphPartition: "subject-subject-1",
      status: "MATCHED",
      provisionalUntil: null,
    } as never);
  vi.spyOn(subjectRepo, "findById").mockResolvedValue({
    id: "subject-1",
    year: 1,
  } as never);
  vi.spyOn(graphPartitionRepo, "findUnique").mockResolvedValue(makePartition());
  vi.spyOn(partitionLock, "lockPartition")
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  const unlockSpy = vi
    .spyOn(partitionLock, "unlockPartition")
    .mockResolvedValue(undefined);
  const findManySpy = vi.spyOn(singleSwapRequestRepo, "findMany");

  const orchestrator = new MatchingOrchestrator();
  const pending = orchestrator.processImmediateMatches("single-b");
  await vi.runAllTimersAsync();
  const matches = await pending;

  assert.deepEqual(matches, []);
  assert.equal(findManySpy.mock.calls.length, 0);
  assert.deepEqual(unlockSpy.mock.calls, [
    ["partition-1", "immediate-single-b"],
  ]);
});

test("processImmediateMatches returns empty when the partition stays locked past retries", async () => {
  vi.useFakeTimers();
  const createdAt = new Date("2026-09-01T12:00:00.000Z");

  vi.spyOn(singleSwapRequestRepo, "findUnique").mockResolvedValue({
    id: "single-b",
    userId: "user-b",
    currentClassId: "class-b",
    preferredClassIds: ["class-a"],
    preferenceOrderMatters: true,
    priority: 1,
    createdAt,
    subjectId: "subject-1",
    graphPartition: "subject-subject-1",
    status: "ACTIVE",
  } as never);
  vi.spyOn(subjectRepo, "findById").mockResolvedValue({
    id: "subject-1",
    year: 1,
  } as never);
  vi.spyOn(graphPartitionRepo, "findUnique").mockResolvedValue(makePartition());
  const lockSpy = vi
    .spyOn(partitionLock, "lockPartition")
    .mockResolvedValue(false);
  const unlockSpy = vi
    .spyOn(partitionLock, "unlockPartition")
    .mockResolvedValue(undefined);

  const orchestrator = new MatchingOrchestrator();
  const pending = orchestrator.processImmediateMatches("single-b");
  await vi.runAllTimersAsync();
  const matches = await pending;

  assert.deepEqual(matches, []);
  assert.equal(lockSpy.mock.calls.length, 6);
  assert.equal(unlockSpy.mock.calls.length, 0);
});

test("updateRequestPartition recovers from a concurrent partition creation race", async () => {
  const createdAt = new Date("2026-09-01T12:00:00.000Z");
  const partition = makePartition();

  vi.spyOn(singleSwapRequestRepo, "findUnique").mockResolvedValue({
    id: "single-a",
    userId: "user-a",
    currentClassId: "class-a",
    preferredClassIds: ["class-b"],
    preferenceOrderMatters: true,
    priority: 1,
    createdAt,
    subjectId: "subject-1",
    graphPartition: "subject-subject-1",
    status: "ACTIVE",
  } as never);
  vi.spyOn(subjectRepo, "findById").mockResolvedValue({
    id: "subject-1",
    year: 1,
  } as never);
  vi.spyOn(graphPartitionRepo, "findUnique")
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(partition);
  vi.spyOn(graphPartitionRepo, "create").mockRejectedValueOnce({
    code: "P2002",
  });
  const updateRequestSpy = vi
    .spyOn(singleSwapRequestRepo, "update")
    .mockResolvedValue({} as never);
  vi.spyOn(singleSwapRequestRepo, "count").mockResolvedValue(1);
  vi.spyOn(bundleSwapRequestRepo, "count").mockResolvedValue(0);
  vi.spyOn(graphPartitionRepo, "update").mockResolvedValue(
    makePartition({ activeRequests: 1 })
  );

  const orchestrator = new MatchingOrchestrator();
  await orchestrator.updateRequestPartition("single-a", "single");

  assert.equal(updateRequestSpy.mock.calls.length, 1);
});

test("processImmediateMatches still upgrades a provisionally matched request", async () => {
  const createdAt = new Date("2026-09-01T12:00:00.000Z");
  const provisionalUntil = new Date("2026-09-01T18:00:00.000Z");
  const provisionalRequest = {
    id: "single-a",
    userId: "user-a",
    currentClassId: "class-a",
    preferredClassIds: ["class-b", "class-c"],
    preferenceOrderMatters: true,
    priority: 1,
    createdAt,
    subjectId: "subject-1",
    graphPartition: "subject-subject-1",
    status: "MATCHED",
    provisionalUntil,
  };
  const betterPeer = {
    id: "single-b",
    userId: "user-b",
    currentClassId: "class-b",
    preferredClassIds: ["class-a"],
    preferenceOrderMatters: true,
    priority: 1,
    createdAt,
    subjectId: "subject-1",
    graphPartition: "subject-subject-1",
    status: "ACTIVE",
    provisionalUntil: null,
  };
  const existingProvisionalMatch = {
    id: "match-provisional",
    status: "PROPOSED",
    isProvisional: true,
    provisionalUntil,
    satisfactionScore: 0.75,
    participants: [
      {
        userId: "user-a",
        fromClass: "class-a",
        toClass: "class-c",
        requestId: "single-a",
        requestType: "single",
        satisfactionScore: 0.5,
      },
      {
        userId: "user-c",
        fromClass: "class-c",
        toClass: "class-a",
        requestId: "single-c",
        requestType: "single",
        satisfactionScore: 1,
      },
    ],
    singleSwapRequestIds: ["single-a", "single-c"],
    bundleSwapRequestIds: [],
  };

  vi.spyOn(singleSwapRequestRepo, "findUnique").mockResolvedValue(
    provisionalRequest as never
  );
  vi.spyOn(subjectRepo, "findById").mockResolvedValue({
    id: "subject-1",
    year: 1,
  } as never);
  vi.spyOn(graphPartitionRepo, "findUnique").mockResolvedValue(makePartition());
  vi.spyOn(partitionLock, "lockPartition").mockResolvedValue(true);
  vi.spyOn(partitionLock, "unlockPartition").mockResolvedValue(undefined);
  vi.spyOn(singleSwapRequestRepo, "findMany")
    .mockResolvedValueOnce([betterPeer] as never)
    .mockResolvedValueOnce([
      { id: "single-a", status: "ACTIVE", provisionalMatchId: null },
      { id: "single-b", status: "ACTIVE", provisionalMatchId: null },
    ] as never)
    .mockResolvedValueOnce([{ subject: { name: "Algorithms" } }] as never);
  vi.spyOn(matchRepo, "findMany")
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([existingProvisionalMatch] as never);
  const upgradeMatchSpy = vi
    .spyOn(matchRepo, "update")
    .mockResolvedValue({ ...existingProvisionalMatch, status: "UPGRADED" } as never);
  const reactivateSpy = vi
    .spyOn(singleSwapRequestRepo, "updateMany")
    .mockResolvedValue({ count: 2 } as never);
  vi.spyOn(txRepo, "executeInTransaction").mockImplementation(async (fn) =>
    fn({} as never)
  );
  const createMatchSpy = vi
    .spyOn(matchRepo, "create")
    .mockResolvedValue({ id: "match-upgraded" } as never);
  vi.spyOn(userRepo, "findMany").mockResolvedValue([] as never);
  vi.spyOn(classRepo, "findManyByIds").mockResolvedValue([
    { id: "class-a", name: "1DA" },
    { id: "class-b", name: "1DB" },
  ] as never);
  vi.spyOn(singleSwapRequestRepo, "count").mockResolvedValue(1);
  vi.spyOn(bundleSwapRequestRepo, "count").mockResolvedValue(0);
  vi.spyOn(graphPartitionRepo, "update").mockResolvedValue(
    makePartition({ activeRequests: 1 })
  );

  const orchestrator = new MatchingOrchestrator();
  const matches = await orchestrator.processImmediateMatches("single-a");

  assert.equal(matches.length, 1);
  assert.equal(matches[0].isProvisional, false);
  assert.deepEqual(matches[0].singleSwapRequestIds, ["single-a", "single-b"]);
  assert.equal(upgradeMatchSpy.mock.calls.length, 1);
  assert.equal(reactivateSpy.mock.calls.length, 2);
  assert.equal(createMatchSpy.mock.calls.length, 1);
});
