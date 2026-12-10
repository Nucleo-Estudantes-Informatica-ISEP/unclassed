import { env } from "@/lib/env";
import { logger, safeError, withJobExecution } from "@/lib/logger";
import { updatePartitionRequestCount } from "@/application/services/graphPartitionService";
import {
  emailService,
  type MatchNotificationData,
} from "@/services/emailService";
import * as matchNotificationDeliveryService from "@/services/matchNotificationDeliveryService";
import { buildPartitionKey } from "@/services/partitionKey";
import {
  lockPartition,
  PARTITION_LOCK_STALE_MS,
  unlockPartition,
} from "@/services/partitionLock";
import { isUniqueConstraintError } from "@/services/swapRequestConflicts";
import * as bundleSwapRequestRepo from "@/application/repositories/bundleSwapRequestRepository";
import * as classRepo from "@/application/repositories/classRepository";
import * as graphPartitionRepo from "@/application/repositories/graphPartitionRepository";
import type { JsonValue } from "@/application/repositories/matchRepository";
import * as matchRepo from "@/application/repositories/matchRepository";
import * as singleSwapRequestRepo from "@/application/repositories/singleSwapRequestRepository";
import * as subjectRepo from "@/application/repositories/subjectRepository";
import * as txRepo from "@/application/repositories/transactionRepository";
import * as userRepo from "@/application/repositories/userRepository";
import type { Graph } from "@/domain/graph/graph";
import {
  areAllRequestsAvailable,
  buildCompatibilityGraph,
  calculateCycleSatisfaction,
  canSwapDirectly,
  cycleToMatch,
  decideMatchOverlap,
  findCycles,
  getIndividualSatisfaction,
  type CompatibilityEdge,
  type CycleMatch,
  type MatchingRequest,
  type MatchParticipant,
} from "@/domain/matching/algorithms";

// ===== INTERFACES =====

type MatchResult = Omit<CycleMatch, "isProvisional"> & {
  isProvisional: boolean;
};

interface ProcessingContext {
  timeLimit: number; // Max processing time in ms
  startTime: number;
  processId: string;
  partition: GraphPartition;
}

interface GraphPartition {
  id: string;
  partitionKey: string;
  ticketType: "SPECIFIC_CLASS" | "ALL_CLASSES";
  subjectId?: string | null;
  year?: number | null;
  activeRequests: number;
  priority: number;
  lastProcessed?: Date | null;
  avgProcessingTime?: number | null;
  successRate?: number | null;
}

type ParticipantStatus = "accepted" | "rejected" | "pending" | undefined;

interface StoredParticipant {
  userId: string;
  fromClass: string;
  toClass: string;
  requestId: string;
  requestType: "single" | "bundle";
  satisfactionScore: number;
  status?: ParticipantStatus;
}

interface StoredMatch {
  id: string;
  status: "PROPOSED" | "ACCEPTED" | "REJECTED" | "UPGRADED" | string;
  isProvisional: boolean;
  provisionalUntil?: Date | null;
  satisfactionScore?: number | null;
  processingTime?: number | null;
  graphPartition?: string | null;
  participants: StoredParticipant[];
  singleSwapRequestIds?: string[];
  bundleSwapRequestIds?: string[];
  createdAt?: Date;
}

interface SingleSwapRequestRecord {
  id: string;
  userId: string;
  currentClassId: string;
  preferredClassIds: string[];
  preferenceOrderMatters?: boolean;
  requestType?: "single";
  priority: number;
  createdAt: Date;
  subjectId: string;
  graphPartition?: string;
  status?: string;
}

interface BundleSwapRequestRecord {
  id: string;
  userId: string;
  currentClassId: string;
  preferredClassIds: string[];
  preferenceOrderMatters?: boolean;
  requestType?: "bundle";
  priority: number;
  createdAt: Date;
  graphPartition?: string;
  status?: string;
}

function toMatchingRequest(
  request: SingleSwapRequestRecord | BundleSwapRequestRecord
): MatchingRequest {
  const matchingRequest = {
    requestId: request.id,
    userId: request.userId,
    currentClassId: request.currentClassId,
    preferredClassIds: request.preferredClassIds,
    preferenceOrderMatters: request.preferenceOrderMatters,
    priority: request.priority,
    createdAt: request.createdAt,
  };

  return "subjectId" in request
    ? {
        ...matchingRequest,
        requestType: "single",
        subjectId: request.subjectId,
      }
    : { ...matchingRequest, requestType: "bundle" };
}

interface UserRecord {
  id: string;
  name: string;
  email: string;
  emailVerified?: boolean | null;
  emailNotifications?: boolean | null;
}

interface ClassRecord {
  id: string;
  name: string;
  year?: number | null;
}

interface BatchProcessingResult {
  processedPartitions: number;
  matchesFound: number;
  totalProcessingTime: number;
  errors: string[];
}

interface AdvancedStats {
  partitions: number;
  activePartitions: number;
  totalActiveRequests: number;
  matches24h: number;
  provisionalMatches: number;
  averageSatisfactionScore: number;
  averageProcessingTime: number;
  partitionStats: Array<{
    partitionKey: string;
    ticketType: GraphPartition["ticketType"];
    activeRequests: number;
    successRate: number | null;
    avgProcessingTime: number | null;
  }>;
}

export function assembleCycleMatch(
  cycle: string[],
  graph: Graph<MatchingRequest, CompatibilityEdge>,
  graphPartition: string,
  startTime: number
) {
  const match = cycleToMatch(
    cycle,
    graph,
    graphPartition,
    Date.now() - startTime
  );

  if (!match || !("reason" in match)) return match;

  if (match.reason === "missing-edge") {
    logger.warn("Missing edge from to");
  } else {
    logger.warn("Request details not found for");
  }

  return null;
}

// ===== MAIN SERVICE =====

export class MatchingOrchestrator {
  private readonly PROCESSING_TIMEOUT = 30000; // 30 seconds
  private readonly DIRECT_MATCH_TIMEOUT = 5000; // 5 seconds
  private readonly IMMEDIATE_LOCK_RETRY_DELAYS_MS = [50, 100, 200, 400, 800];

  // ===== IMMEDIATE PROCESSING (<5 seconds) =====

  private async acquireImmediatePartitionLock(
    partitionId: string,
    processId: string,
    context: ProcessingContext
  ): Promise<boolean> {
    if (await lockPartition(partitionId, processId)) {
      return true;
    }

    for (const delayMs of this.IMMEDIATE_LOCK_RETRY_DELAYS_MS) {
      if (Date.now() - context.startTime + delayMs >= context.timeLimit) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (await lockPartition(partitionId, processId)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Process immediate direct matches when new request arrives
   */
  async processImmediateMatches(requestId: string): Promise<MatchResult[]> {
    return withJobExecution(async () => {
      const startTime = Date.now();
      const context: ProcessingContext = {
        timeLimit: this.DIRECT_MATCH_TIMEOUT,
        startTime,
        processId: `immediate-${requestId}`,
        partition: await this.getRequestPartition(requestId),
      };

      try {
        logger.info("Starting immediate processing for request");

        // Retry briefly so concurrent immediate passes on the same partition do not drop a match.
        const lockAcquired = await this.acquireImmediatePartitionLock(
          context.partition.id,
          context.processId,
          context
        );
        if (!lockAcquired) {
          logger.info(
            "Skipping immediate processing for: partition locked by another machine"
          );
          return [];
        }

        try {
          const matches = await this.findDirectMatches(requestId, context);

          if (matches.length > 0) {
            logger.info("Found immediate matches in ms");

            return await this.createMatches(matches); // Use the calculated isProvisional from matches
          }

          logger.info("No immediate matches found for");
          return [];
        } finally {
          // Always unlock the partition
          await unlockPartition(context.partition.id, context.processId);
        }
      } catch (error) {
        logger.error(safeError(error), "Immediate processing failed");
        return [];
      }
    });
  }

  /**
   * Find direct 2-way swaps only - Returns only the BEST match to avoid locking up other users
   */
  private async findDirectMatches(
    requestId: string,
    context: ProcessingContext
  ): Promise<MatchResult[]> {
    const request = await this.getRequestDetails(requestId, {
      eligibleOnly: true,
    });
    if (!request) return [];

    // Find compatible requests in the same partition
    const compatibleRequests = await this.findCompatibleRequests(
      request,
      context
    );
    let bestMatch: MatchResult | null = null;
    let bestSatisfactionScore = 0;

    for (const compatibleRequest of compatibleRequests) {
      // Check if processing time exceeded
      if (Date.now() - context.startTime > context.timeLimit) {
        logger.info("Direct matching timeout reached");
        break;
      }

      // Check for direct swap possibility
      if (canSwapDirectly(request, compatibleRequest)) {
        const satisfactionScore = calculateCycleSatisfaction([
          request,
          compatibleRequest,
        ]);

        // Check if this is everyone's first choice (perfect match)
        const isFirstChoiceForAll =
          getIndividualSatisfaction(
            request,
            compatibleRequest.currentClassId
          ) === 1.0 &&
          getIndividualSatisfaction(
            compatibleRequest,
            request.currentClassId
          ) === 1.0;

        const matchCandidate: MatchResult = {
          pattern: "DIRECT",
          participants: [
            {
              userId: request.userId,
              fromClass: request.currentClassId,
              toClass: compatibleRequest.currentClassId,
              requestId: request.requestId,
              requestType: request.requestType,
              satisfactionScore: getIndividualSatisfaction(
                request,
                compatibleRequest.currentClassId
              ),
            },
            {
              userId: compatibleRequest.userId,
              fromClass: compatibleRequest.currentClassId,
              toClass: request.currentClassId,
              requestId: compatibleRequest.requestId,
              requestType: compatibleRequest.requestType,
              satisfactionScore: getIndividualSatisfaction(
                compatibleRequest,
                request.currentClassId
              ),
            },
          ],
          satisfactionScore,
          processingTime: Date.now() - context.startTime,
          isProvisional: !isFirstChoiceForAll, // Provisional if not perfect for everyone
          graphPartition: context.partition.partitionKey,
          singleSwapRequestIds:
            request.requestType === "single"
              ? [request.requestId, compatibleRequest.requestId]
              : [],
          bundleSwapRequestIds:
            request.requestType === "bundle"
              ? [request.requestId, compatibleRequest.requestId]
              : [],
        };

        // If this is a perfect match (100% satisfaction for both), return immediately
        if (isFirstChoiceForAll) {
          logger.debug("Perfect direct match found");
          return [matchCandidate];
        }

        // Otherwise, keep track of the best match so far
        if (satisfactionScore > bestSatisfactionScore) {
          bestMatch = matchCandidate;
          bestSatisfactionScore = satisfactionScore;
          logger.info("Better match found (% satisfaction)");
        }
      }
    }

    // Return the single best match, or empty array if no matches found
    if (bestMatch) {
      logger.info("Best match selected with % satisfaction");
      return [bestMatch];
    }

    return [];
  }

  // ===== BATCH PROCESSING (15-30 minutes) =====

  /**
   * Run batch processing on all active partitions
   */
  async runBatchProcessing(): Promise<{
    processedPartitions: number;
    matchesFound: number;
    totalProcessingTime: number;
    errors: string[];
  }> {
    return withJobExecution(async () => {
      const startTime = Date.now();
      const results: BatchProcessingResult = {
        processedPartitions: 0,
        matchesFound: 0,
        totalProcessingTime: 0,
        errors: [],
      };

      try {
        // Get all active partitions, prioritized
        const partitions = await this.getActivePartitions();

        logger.info(
          { partitionCount: partitions.length },
          "Starting batch processing"
        );

        // Process per-class graphs first (higher frequency)
        const specificClassPartitions = partitions.filter(
          (p) => p.ticketType === "SPECIFIC_CLASS"
        );
        const allClassesPartitions = partitions.filter(
          (p) => p.ticketType === "ALL_CLASSES"
        );

        // Process specific class partitions (every 10 min)
        for (const partition of specificClassPartitions) {
          if (this.shouldProcessPartition(partition, 10 * 60 * 1000)) {
            // 10 minutes
            await this.processBatchPartition(partition, results);
          }
        }

        // Process all-classes partitions (every 7 min)
        for (const partition of allClassesPartitions) {
          if (this.shouldProcessPartition(partition, 7 * 60 * 1000)) {
            // 7 minutes
            await this.processBatchPartition(partition, results);
          }
        }

        results.totalProcessingTime = Date.now() - startTime;
        logger.info(
          {
            matchesFound: results.matchesFound,
            durationMs: results.totalProcessingTime,
          },
          "Batch processing completed"
        );
      } catch (error) {
        results.errors.push(`Batch processing failed: ${String(error)}`);
        logger.error(safeError(error), "Batch processing error:");
      }

      return results;
    });
  }

  /**
   * Process a single partition with time boxing
   */
  private async processBatchPartition(
    partition: GraphPartition,
    results: BatchProcessingResult
  ): Promise<void> {
    const startTime = Date.now();
    const context: ProcessingContext = {
      timeLimit: this.PROCESSING_TIMEOUT,
      startTime,
      processId: `batch-${partition.id}`,
      partition,
    };

    try {
      // Lock partition for processing (distributed lock)
      const acquired = await lockPartition(partition.id, context.processId);
      if (!acquired) {
        logger.info("Skipping partition: lock already held by another worker");
        return;
      }

      logger.info("Processing partition ( active requests)");

      // Build graph for this partition
      const graph = await this.buildPartitionGraph(partition);

      // Find direct and 3-way matches with greedy approach so simple swaps
      // are still recovered when immediate matching skips due to a lock.
      const matches = await this.findBatchMatches(graph, context);

      if (matches.length > 0) {
        const createdMatches = await this.createMatches(matches, false); // Not provisional
        results.matchesFound += createdMatches.length;
      }

      // Update partition statistics
      await this.updatePartitionStats(partition.id, {
        lastProcessed: new Date(),
        avgProcessingTime: Date.now() - startTime,
        successRate: matches.length / Math.max(partition.activeRequests, 1),
      });

      results.processedPartitions++;
    } catch (error) {
      results.errors.push(
        `Partition ${partition.partitionKey}: ${String(error)}`
      );
      logger.error(safeError(error), "Error processing partition:");
    } finally {
      // Always unlock partition
      await unlockPartition(partition.id, context.processId);
    }
  }

  /**
   * Find direct and 3-way matches using optimized cycle detection.
   * Direct 2-way swaps are prioritized because they are the simplest and most
   * reliable fallback when immediate matching was skipped.
   */
  private async findBatchMatches(
    graph: Graph<MatchingRequest, CompatibilityEdge>,
    context: ProcessingContext
  ): Promise<MatchResult[]> {
    const matches: MatchResult[] = [];
    const processed = new Set<string>();
    const candidateCycleLengths = [2, 3];

    for (const [nodeId] of graph.vertices()) {
      // Check timeout
      if (Date.now() - context.startTime > context.timeLimit) {
        logger.info("Batch partition timeout reached");
        break;
      }

      if (processed.has(nodeId)) continue;

      let matchedCurrentNode = false;

      for (const cycleLength of candidateCycleLengths) {
        if (matchedCurrentNode) {
          break;
        }

        const cycles = findCycles(graph, nodeId, cycleLength);

        for (const cycle of cycles) {
          if (cycle.some((id: string) => processed.has(id))) {
            continue;
          }

          const matchResult = this.convertCycleToMatch(cycle, graph, context);

          if (matchResult) {
            matches.push(matchResult);
            cycle.forEach((id: string) => processed.add(id));
            matchedCurrentNode = true;
            break;
          }
        }
      }
    }

    return matches;
  }

  // ===== PROVISIONAL MATCHING SYSTEM =====

  /**
   * Upgrade provisional matches with better alternatives
   */
  async upgradeProvisionalMatches(newMatches: MatchResult[]): Promise<void> {
    for (const newMatch of newMatches) {
      // Find existing provisional matches involving ANY of the same participants
      const existingProvisional = (
        await this.findProvisionalMatchesForUsers(
          newMatch.participants.map((p: MatchParticipant) => p.userId)
        )
      ).filter((m) => m.isProvisional);

      for (const existing of existingProvisional) {
        // Calculate satisfaction improvement threshold (must be at least 5% better)
        const improvementThreshold = 0.05;
        const satisfactionDiff =
          newMatch.satisfactionScore - (existing.satisfactionScore || 0);

        // Only upgrade when there is a real improvement.
        const shouldUpgrade = satisfactionDiff > improvementThreshold;

        if (shouldUpgrade) {
          logger.info("Upgrading provisional match: % → %");

          // Mark old match as upgraded and reactivate its requests
          await matchRepo.update({
            where: { id: existing.id },
            data: { status: "UPGRADED" },
          });

          // Reactivate requests from the old match
          await this.reactivateRequestsFromMatch(existing);
        } else {
          logger.info(
            "New match satisfaction (%) not significantly better than existing (%)"
          );
        }
      }
    }
  }

  /**
   * Expire old provisional matches
   */
  async expireProvisionalMatches(): Promise<number> {
    const now = new Date();
    const matches = (await matchRepo.findMany({
      where: {
        isProvisional: true,
        status: { in: ["PROPOSED", "PROVISIONAL"] },
        provisionalUntil: { lte: now },
      },
    })) as unknown as StoredMatch[];

    if (matches.length === 0) return 0;

    await matchRepo.updateMany({
      where: { id: { in: matches.map((m) => m.id) } },
      data: { status: "REJECTED", isProvisional: false },
    });

    for (const m of matches) {
      try {
        await this.reactivateRequestsFromMatch(m);
      } catch (e) {
        logger.error(safeError(e), "Failed to reactivate requests for match:");
      }
    }

    logger.info("Expired provisional matches");
    return matches.length;
  }

  // ===== GRAPH MANAGEMENT =====

  /**
   * Get or create graph partition for a request
   */
  private async getRequestPartition(
    requestId: string
  ): Promise<GraphPartition> {
    const request = await this.getRequestDetails(requestId);
    if (!request) throw new Error(`Request ${requestId} not found`);

    let partitionKey: string;
    let ticketType: "SPECIFIC_CLASS" | "ALL_CLASSES";
    let subjectId: string | undefined;
    let year: number | undefined;

    if (request.requestType === "single") {
      if (!request.subjectId) {
        throw new Error(`Subject missing for request ${request.requestId}`);
      }
      // Get subject info
      const subject = await subjectRepo.findById(request.subjectId);

      partitionKey = buildPartitionKey({
        ticketType: "SPECIFIC_CLASS",
        subjectId: request.subjectId,
      });
      ticketType = "SPECIFIC_CLASS";
      subjectId = request.subjectId;
      year = subject?.year ?? undefined;
    } else {
      // Get class info for year
      const currentClass = await classRepo.findById(request.currentClassId);

      if (!currentClass) {
        throw new Error(`Current class ${request.currentClassId} not found`);
      }
      partitionKey = buildPartitionKey({
        ticketType: "ALL_CLASSES",
        year: currentClass.year,
      });
      ticketType = "ALL_CLASSES";
      year = currentClass?.year ?? undefined;
    }

    // Get or create partition
    let partition = await graphPartitionRepo.findUnique({
      where: { partitionKey },
    });

    if (!partition) {
      try {
        partition = await graphPartitionRepo.create({
          data: {
            partitionKey,
            ticketType,
            subjectId,
            year,
            activeRequests: 0,
          },
        });
      } catch (error) {
        if (!isUniqueConstraintError(error)) throw error;
        partition = await graphPartitionRepo.findUnique({
          where: { partitionKey },
        });
        if (!partition) throw error;
      }
    }

    return partition;
  }

  /**
   * Update request when created/modified to set graph partition
   */
  async updateRequestPartition(
    requestId: string,
    requestType: "single" | "bundle"
  ): Promise<void> {
    const partition = await this.getRequestPartition(requestId);

    // Update request with partition info
    if (requestType === "single") {
      await singleSwapRequestRepo.update({
        where: { id: requestId },
        data: {
          graphPartition: partition.partitionKey,
          ticketType: "SPECIFIC_CLASS",
        },
      });
    } else {
      await bundleSwapRequestRepo.update({
        where: { id: requestId },
        data: {
          graphPartition: partition.partitionKey,
          ticketType: "ALL_CLASSES",
        },
      });
    }

    // Update partition request count
    await updatePartitionRequestCount(partition.partitionKey);
  }

  // ===== UTILITY METHODS =====

  private isEligibleForImmediateMatching(request: {
    status: string;
    provisionalUntil?: Date | null;
  }): boolean {
    return (
      request.status === "ACTIVE" ||
      (request.status === "MATCHED" && request.provisionalUntil != null)
    );
  }

  private async getRequestDetails(
    requestId: string,
    { eligibleOnly = false }: { eligibleOnly?: boolean } = {}
  ): Promise<MatchingRequest | null> {
    // Try single swap request first
    const singleRequest = await singleSwapRequestRepo.findUnique({
      where: { id: requestId },
      include: { subject: true },
    });

    if (singleRequest) {
      if (eligibleOnly && !this.isEligibleForImmediateMatching(singleRequest)) {
        return null;
      }
      return toMatchingRequest(
        singleRequest as unknown as SingleSwapRequestRecord
      );
    }

    // Try bundle swap request
    const bundleRequest = await bundleSwapRequestRepo.findUnique({
      where: { id: requestId },
    });

    if (bundleRequest) {
      if (eligibleOnly && !this.isEligibleForImmediateMatching(bundleRequest)) {
        return null;
      }
      return toMatchingRequest(
        bundleRequest as unknown as BundleSwapRequestRecord
      );
    }

    return null;
  }

  private async findCompatibleRequests(
    request: MatchingRequest,
    context: ProcessingContext
  ): Promise<MatchingRequest[]> {
    if (request.requestType === "single") {
      const sr = request as MatchingRequest & { subjectId: string };
      const requests = (await singleSwapRequestRepo.findMany({
        where: {
          status: "ACTIVE",
          graphPartition: context.partition.partitionKey,
          id: { not: request.requestId },
          subjectId: sr.subjectId,
        },
        include: { subject: true },
      })) as unknown as SingleSwapRequestRecord[];

      const filtered = await this.filterUsersWithAcceptedMatches(requests);

      return filtered.map(toMatchingRequest);
    }

    const requests = (await bundleSwapRequestRepo.findMany({
      where: {
        status: "ACTIVE",
        graphPartition: context.partition.partitionKey,
        id: { not: request.requestId },
      },
    })) as unknown as BundleSwapRequestRecord[];

    const filtered = await this.filterUsersWithAcceptedMatches(requests);

    return filtered.map(toMatchingRequest);
  }

  private shouldProcessPartition(
    partition: GraphPartition,
    intervalMs: number
  ): boolean {
    if (!partition.lastProcessed) return true;

    const timeSinceLastProcess = Date.now() - partition.lastProcessed.getTime();
    return timeSinceLastProcess >= intervalMs;
  }

  private async getActivePartitions(): Promise<GraphPartition[]> {
    const staleBefore = new Date(Date.now() - PARTITION_LOCK_STALE_MS);
    return await graphPartitionRepo.findMany({
      where: {
        activeRequests: { gt: 0 },
        OR: [
          { isLocked: false },
          {
            isLocked: true,
            lockedAt: { lt: staleBefore },
          },
        ],
      },
      orderBy: [{ priority: "asc" }, { activeRequests: "desc" }],
    });
  }

  private async loadActiveSingleRequests(
    partitionKey: string
  ): Promise<MatchingRequest[]> {
    const requests = (await singleSwapRequestRepo.findMany({
      where: {
        graphPartition: partitionKey,
        status: "ACTIVE",
      },
      include: { subject: true },
    })) as unknown as SingleSwapRequestRecord[];

    const filtered = await this.filterUsersWithAcceptedMatches(requests);

    return filtered.map(toMatchingRequest);
  }

  private async loadActiveBundleRequests(
    partitionKey: string
  ): Promise<MatchingRequest[]> {
    const requests = (await bundleSwapRequestRepo.findMany({
      where: {
        graphPartition: partitionKey,
        status: "ACTIVE",
      },
    })) as unknown as BundleSwapRequestRecord[];

    const filtered = await this.filterUsersWithAcceptedMatches(requests);

    return filtered.map(toMatchingRequest);
  }

  /**
   * Public: Return a snapshot of the graph for a given partitionKey
   * Includes nodes (requests) and directed edges (preferences) with weights/satisfaction
   */
  async getGraphSnapshot(partitionKey: string): Promise<{
    partition: GraphPartition | null;
    partitionLabel?: string;
    nodes: Array<{
      id: string;
      userId: string;
      userName?: string;
      currentClassId: string;
      currentClassName?: string;
      preferredClassIds: string[];
      requestType: "single" | "bundle";
      priority: number;
      createdAt: Date;
      subjectId?: string;
      subjectName?: string;
    }>;
    edges: Array<{
      from: string;
      to: string;
      weight: number;
      satisfactionScore: number;
      fromClassId: string;
      fromClassName?: string;
      toClassId: string;
      toClassName?: string;
    }>;
  }> {
    // Find partition
    const partition = await graphPartitionRepo.findUnique({
      where: { partitionKey },
    });

    if (!partition) {
      return { partition: null, nodes: [], edges: [] };
    }

    // Build the list of active requests (nodes) mirroring buildPartitionGraph
    let requests: MatchingRequest[];

    if (partition.ticketType === "SPECIFIC_CLASS") {
      const singleRequests = await this.loadActiveSingleRequests(
        partition.partitionKey
      );
      const bundleRequests = await this.loadActiveBundleRequests(
        partition.partitionKey
      );

      requests = [...singleRequests, ...bundleRequests];
    } else {
      requests = await this.loadActiveBundleRequests(partition.partitionKey);
    }

    const graph = buildCompatibilityGraph(requests);
    const edges = Array.from(graph.vertices()).flatMap(([requestId]) =>
      graph.outgoingEdges(requestId).map(({ from, to, value }) => ({
        from,
        to,
        weight: value.weight,
        satisfactionScore: value.satisfactionScore,
        fromClassId: value.fromClassId,
        toClassId: value.toClassId,
      }))
    );

    // Enrich with names
    const nodeUserIds = Array.from(new Set(requests.map((r) => r.userId)));
    const classIds = new Set<string>();
    requests.forEach((r) => classIds.add(r.currentClassId));
    edges.forEach((e) => {
      classIds.add(e.fromClassId);
      classIds.add(e.toClassId);
    });
    const subjectIds = Array.from(
      new Set(requests.map((r) => r.subjectId).filter(Boolean))
    ) as string[];

    const [users, classes, subjects] = await Promise.all([
      nodeUserIds.length > 0
        ? userRepo.findMany({
            where: { id: { in: nodeUserIds } },
            select: { id: true, name: true },
          })
        : Promise.resolve([] as { id: string; name: string }[]),
      classIds.size > 0
        ? classRepo.findManyByIds(Array.from(classIds))
        : Promise.resolve([] as { id: string; name: string }[]),
      subjectIds.length > 0
        ? subjectRepo.findManyByIds(subjectIds)
        : Promise.resolve([] as { id: string; name: string }[]),
    ]);

    const userMap = new Map(users.map((u) => [u.id, u.name]));
    const classMap = new Map(classes.map((c) => [c.id, c.name]));
    const subjectMap = new Map(subjects.map((s) => [s.id, s.name]));

    const nodes = requests.map((r) => ({
      id: r.requestId,
      userId: r.userId,
      userName: userMap.get(r.userId),
      currentClassId: r.currentClassId,
      currentClassName: classMap.get(r.currentClassId),
      preferredClassIds: r.preferredClassIds,
      requestType: r.requestType,
      priority: r.priority,
      createdAt: r.createdAt,
      subjectId: r.subjectId,
      subjectName: r.subjectId ? subjectMap.get(r.subjectId) : undefined,
    }));

    const edgesWithNames = edges.map((e) => ({
      ...e,
      fromClassName: classMap.get(e.fromClassId),
      toClassName: classMap.get(e.toClassId),
    }));

    const partitionLabel =
      partition.ticketType === "SPECIFIC_CLASS"
        ? `Subject ${partition.subjectId || ""}`
        : `Year ${partition.year ?? ""}`;

    return { partition, partitionLabel, nodes, edges: edgesWithNames };
  }

  private async updatePartitionStats(
    partitionId: string,
    data: {
      activeRequests?: number;
      lastProcessed?: Date;
      avgProcessingTime?: number;
      successRate?: number;
    }
  ): Promise<void> {
    await graphPartitionRepo.update({
      where: { id: partitionId },
      data,
    });
  }

  private async sendMatchNotifications(
    matchId: string,
    match: MatchResult
  ): Promise<void> {
    try {
      logger.info("Sending match notifications for match");

      // Get detailed user information for all participants
      const userIds = match.participants.map((p: MatchParticipant) => p.userId);
      const users = (await userRepo.findMany({
        where: {
          id: { in: userIds },
          emailVerified: true,
          emailNotifications: true,
        },
      })) as unknown as UserRecord[];

      // Get subject information if it's a single swap match
      let subjects: string[] = [];
      const singleSwapRequestIds = match.singleSwapRequestIds || [];
      if (singleSwapRequestIds.length > 0) {
        const subjectData = (await singleSwapRequestRepo.findMany({
          where: { id: { in: singleSwapRequestIds } },
          include: { subject: true },
        })) as unknown as Array<{ subject: { name: string } }>;
        subjects = Array.from(
          new Set(
            subjectData.map(
              (r: { subject: { name: string } }) => r.subject.name
            )
          )
        );
      }

      // Get class names
      const allClassIds = Array.from(
        new Set([
          ...match.participants.map((p: MatchParticipant) => p.fromClass),
          ...match.participants.map((p: MatchParticipant) => p.toClass),
        ])
      );
      const classes = (await classRepo.findManyByIds(
        allClassIds
      )) as unknown as ClassRecord[];
      const classMap = new Map<string, string>(
        classes.map((c: ClassRecord) => [c.id, c.name])
      );

      const baseUrl =
        env.APP_BASE_URL || env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

      // Send notification to each participant
      for (const participant of match.participants) {
        const user = users.find((u: UserRecord) => u.id === participant.userId);
        if (!user) {
          logger.info("User not found or notifications disabled");
          continue;
        }

        const otherParticipants = match.participants
          .filter((p: MatchParticipant) => p.userId !== participant.userId)
          .map((p: MatchParticipant) => {
            const otherUser = users.find((u: UserRecord) => u.id === p.userId);
            return otherUser ? otherUser.name : "Utilizador";
          });

        const notificationData: MatchNotificationData = {
          userName: user.name,
          matchType:
            match.singleSwapRequestIds.length > 0
              ? "Troca de Disciplina"
              : "Troca de Turma Completa",
          subjects,
          fromClass:
            classMap.get(participant.fromClass) || participant.fromClass,
          toClass: classMap.get(participant.toClass) || participant.toClass,
          otherParticipants,
          matchId,
          dashboardUrl: baseUrl,
        };

        const outcome =
          await matchNotificationDeliveryService.deliverMatchNotificationOnce(
            matchId,
            user.id,
            user.email,
            () =>
              emailService.sendMatchNotification(user.email, notificationData)
          );

        if (outcome === "skipped") {
          logger.info(
            "Match notification already handled or currently in progress for match to"
          );
          continue;
        }

        if (outcome === "sent") {
          logger.info("Match notification sent to");
          continue;
        }

        logger.info("Failed to send notification to");
      }
    } catch (error) {
      logger.error(safeError(error), "Error sending match notifications:");
    }
  }

  private async createMatches(
    matches: MatchResult[],
    globalIsProvisional?: boolean
  ): Promise<MatchResult[]> {
    const createdMatches: MatchResult[] = [];

    for (const match of matches) {
      try {
        // Use individual match isProvisional value, or fallback to global parameter
        const isProvisional =
          globalIsProvisional !== undefined
            ? globalIsProvisional
            : match.isProvisional;

        // Guard: prevent duplicate active proposals for the same participants.
        const userIds = match.participants.map(
          (p: MatchParticipant) => p.userId
        );
        const existingForUsers =
          await this.findProvisionalMatchesForUsers(userIds);
        const overlapDecision = decideMatchOverlap(
          isProvisional,
          match.satisfactionScore,
          existingForUsers
        );

        if (overlapDecision.action === "skip-committed") {
          logger.info(
            "Skipping match creation: committed overlap exists for users"
          );
          continue;
        }

        if (overlapDecision.action === "skip-not-improved") {
          logger.info(
            "Skipping provisional match creation: not better than existing for users"
          );
          continue;
        }

        for (const existing of overlapDecision.supersede) {
          try {
            await matchRepo.update({
              where: { id: existing.id },
              data: { status: "UPGRADED" },
            });
            await this.reactivateRequestsFromMatch(existing);
          } catch (error) {
            logger.warn(
              safeError(error),
              "Failed to upgrade prior provisional match:"
            );
          }
        }

        const provisionalUntil = isProvisional
          ? new Date(Date.now() + 6 * 60 * 60 * 1000) // 6 hours
          : undefined;

        // We use an explicit transaction here for atomicity
        const result = await txRepo.executeInTransaction(async (tx) => {
          // Final check that requests are still ACTIVE (within transaction lock)
          if (match.singleSwapRequestIds.length > 0) {
            const singles = await singleSwapRequestRepo.findMany(
              {
                where: { id: { in: match.singleSwapRequestIds } },
                select: { id: true, status: true, provisionalMatchId: true },
              },
              tx
            );
            const allActive = areAllRequestsAvailable(
              match.singleSwapRequestIds,
              singles
            );
            if (!allActive) {
              throw new Error(
                "Single swap requests no longer active - race condition detected"
              );
            }
          }

          if (match.bundleSwapRequestIds.length > 0) {
            const bundles = await bundleSwapRequestRepo.findMany(
              {
                where: { id: { in: match.bundleSwapRequestIds } },
                select: { id: true, status: true, provisionalMatchId: true },
              },
              tx
            );
            const allActive = areAllRequestsAvailable(
              match.bundleSwapRequestIds,
              bundles
            );
            if (!allActive) {
              throw new Error(
                "Bundle swap requests no longer active - race condition detected"
              );
            }
          }

          // Create the match atomically
          const createdMatch = await matchRepo.create(
            {
              data: {
                matchType:
                  match.singleSwapRequestIds.length > 0 ? "SINGLE" : "BUNDLE",
                swapPattern: match.pattern,
                status: "PROPOSED",
                isProvisional,
                provisionalUntil,
                satisfactionScore: match.satisfactionScore,
                processingTime: match.processingTime,
                graphPartition: match.graphPartition,
                participants: match.participants as unknown as JsonValue[],
                singleSwapRequestIds: match.singleSwapRequestIds,
                bundleSwapRequestIds: match.bundleSwapRequestIds,
              },
            },
            tx
          );

          // Update request statuses atomically in same transaction
          if (match.singleSwapRequestIds.length > 0) {
            await singleSwapRequestRepo.updateMany(
              {
                where: { id: { in: match.singleSwapRequestIds } },
                data: {
                  status: "MATCHED", // Lock request while match is proposed (provisional or not)
                  provisionalMatchId: createdMatch.id,
                  provisionalUntil,
                },
              },
              tx
            );
          }

          if (match.bundleSwapRequestIds.length > 0) {
            await bundleSwapRequestRepo.updateMany(
              {
                where: { id: { in: match.bundleSwapRequestIds } },
                data: {
                  status: "MATCHED", // Lock request while match is proposed (provisional or not)
                  provisionalMatchId: createdMatch.id,
                  provisionalUntil,
                },
              },
              tx
            );
          }

          return { createdMatch, match };
        });

        createdMatches.push(result.match);

        // Send email notifications to all participants (outside transaction)
        await this.sendMatchNotifications(result.createdMatch.id, result.match);
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.includes("race condition detected")
        ) {
          logger.debug("Match creation race detected");
        } else {
          logger.error(safeError(error), "Error creating match");
        }
      }
    }

    // Update partition active request counts after creating matches
    const affectedPartitions = Array.from(
      new Set(matches.map((m: MatchResult) => m.graphPartition))
    );
    await Promise.all(
      affectedPartitions.map((partitionKey: string) =>
        updatePartitionRequestCount(partitionKey)
      )
    );

    return createdMatches;
  }

  private async findProvisionalMatches(
    participants: MatchParticipant[]
  ): Promise<StoredMatch[]> {
    const userIds = participants.map((p: MatchParticipant) => p.userId);
    return this.findProvisionalMatchesForUsers(userIds);
  }

  /**
   * Find active matches for specific user IDs.
   * Only active states are considered; upgraded/rejected history is ignored.
   */
  private async findProvisionalMatchesForUsers(
    userIds: string[]
  ): Promise<StoredMatch[]> {
    // For MongoDB with Prisma, we need to use a different approach to query JSON arrays
    const matches = (await matchRepo.findMany({
      where: {
        status: { in: ["PROPOSED", "ACCEPTED", "PROVISIONAL"] },
      },
    })) as unknown as StoredMatch[];

    // Filter matches client-side to check if any participants overlap
    return matches.filter((match: StoredMatch) => {
      const matchParticipants = match.participants as StoredParticipant[];
      return matchParticipants.some((p: StoredParticipant) =>
        userIds.includes(p.userId)
      );
    });
  }

  /**
   * Reactivate requests from an upgraded/cancelled match
   */
  private async reactivateRequestsFromMatch(match: StoredMatch): Promise<void> {
    logger.info("Reactivating requests from upgraded match");

    // Reactivate single swap requests
    const singleSwapIds = match.singleSwapRequestIds || [];
    if (singleSwapIds.length > 0) {
      await singleSwapRequestRepo.updateMany({
        where: { id: { in: singleSwapIds } },
        data: {
          status: "ACTIVE",
          provisionalMatchId: null,
          provisionalUntil: null,
        },
      });
      logger.info("Reactivated single swap requests");
    }

    // Reactivate bundle swap requests
    const bundleSwapIds = match.bundleSwapRequestIds || [];
    if (bundleSwapIds.length > 0) {
      await bundleSwapRequestRepo.updateMany({
        where: { id: { in: bundleSwapIds } },
        data: {
          status: "ACTIVE",
          provisionalMatchId: null,
          provisionalUntil: null,
        },
      });
      logger.info("Reactivated bundle swap requests");
    }
  }

  // Graph building and cycle detection methods
  private async buildPartitionGraph(
    partitionStub: GraphPartition
  ): Promise<Graph<MatchingRequest, CompatibilityEdge>> {
    try {
      const partition = await graphPartitionRepo.findUnique({
        where: { id: partitionStub.id },
      });

      if (!partition) {
        logger.error("Partition not found");
        return buildCompatibilityGraph([]);
      }

      logger.info("Building graph for partition");

      const requests =
        partition.ticketType === "SPECIFIC_CLASS"
          ? await this.loadActiveSingleRequests(partition.partitionKey)
          : await this.loadActiveBundleRequests(partition.partitionKey);

      logger.info("Found active requests in partition");

      const builtGraph = buildCompatibilityGraph(requests);

      logger.info("Built graph with nodes and edges");

      return builtGraph;
    } catch (error) {
      logger.error(safeError(error), "Error building graph for partition:");
      return buildCompatibilityGraph([]);
    }
  }

  private convertCycleToMatch(
    cycle: string[],
    graph: Graph<MatchingRequest, CompatibilityEdge>,
    context: ProcessingContext
  ): MatchResult | null {
    try {
      logger.info("Converting cycle to match:");

      const matchResult = assembleCycleMatch(
        cycle,
        graph,
        context.partition.partitionKey,
        context.startTime
      );

      if (matchResult) {
        logger.info("Created match with satisfaction score");
      }

      return matchResult;
    } catch (error) {
      logger.error(safeError(error), "Error converting cycle to match");
      return null;
    }
  }

  /**
   * Filter out requests from users who have accepted matches
   * Keep users with provisional matches available for upgrades
   */
  private async filterUsersWithAcceptedMatches<T extends { userId: string }>(
    requests: T[]
  ): Promise<T[]> {
    if (requests.length === 0) return [];

    // Get all current matches where users have accepted (not just provisional)
    const acceptedMatches = (await matchRepo.findMany({
      where: {
        status: { in: ["PROPOSED", "ACCEPTED"] },
        isProvisional: false, // Only exclude users with permanent matches
      },
    })) as unknown as StoredMatch[];

    // Create set of user IDs who have accepted permanent matches
    const usersWithAcceptedMatches = new Set<string>();

    acceptedMatches.forEach((match: StoredMatch) => {
      const participants = match.participants as StoredParticipant[];
      participants.forEach((p: StoredParticipant) => {
        if (p.status === "accepted") {
          usersWithAcceptedMatches.add(p.userId);
        }
      });
    });

    // Filter out requests from users with accepted permanent matches
    // Users with provisional matches are still available for upgrades
    return requests.filter(
      (request: T) => !usersWithAcceptedMatches.has(request.userId)
    );
  }

  /**
   * Get comprehensive matching statistics
   */
  async getAdvancedStats(): Promise<AdvancedStats> {
    const [partitions, provisionalMatches, totalActiveRequests] =
      await Promise.all([
        graphPartitionRepo.findMany(),
        matchRepo.findMany({
          where: {
            createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
          },
        }),
        this.countActiveRequests(),
      ]);

    const m = provisionalMatches as unknown as StoredMatch[];
    const totalMatches = m.length || 1;

    return {
      partitions: partitions.length,
      activePartitions: partitions.filter(
        (p: GraphPartition) => p.activeRequests > 0
      ).length,
      totalActiveRequests,
      matches24h: m.length,
      provisionalMatches: m.filter((mm: StoredMatch) => mm.isProvisional)
        .length,
      averageSatisfactionScore:
        m.reduce(
          (sum: number, mm: StoredMatch) => sum + (mm.satisfactionScore || 0),
          0
        ) / totalMatches,
      averageProcessingTime:
        m.reduce(
          (sum: number, mm: StoredMatch) => sum + (mm.processingTime || 0),
          0
        ) / totalMatches,
      partitionStats: partitions.map((p: GraphPartition) => ({
        partitionKey: p.partitionKey,
        ticketType: p.ticketType,
        activeRequests: p.activeRequests,
        successRate: p.successRate ?? null,
        avgProcessingTime: p.avgProcessingTime ?? null,
      })),
    };
  }

  async countActiveRequests(): Promise<number> {
    const [totalSingle, totalBundle] = await Promise.all([
      singleSwapRequestRepo.count({ where: { status: "ACTIVE" } }),
      bundleSwapRequestRepo.count({ where: { status: "ACTIVE" } }),
    ]);
    return totalSingle + totalBundle;
  }
}
