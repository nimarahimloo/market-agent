import { COOKIE_NAME, ONE_YEAR_MS } from "@shared/const";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { protectedProcedure, publicProcedure, router } from "./_core/trpc";
import { z } from "zod";
import { appendAuditEventToDb, createAgentRun, createAgentRunEvent, getAgentOutputsByOwner, getAgentRunEventsByOwner, getAgentRunsByOwner, getAuditEventsByOwner, getHistoricalDataRunsByOwner, getHistoricalDatasetsByOwner, getIntegrationsByOwner, getIntelligenceByOwner, getInstrumentsByOwner, getOpportunityHistoryByOwner, getOpportunityRecordsByOwner, getRecentWatchdogEventsByOwner, getPaperAlertsByOwner, getRiskControlsByOwner, getSignalsByOwner, getSimulationsByOwner, getWalletConnectionByOwner, getWalletConnectionByTaskUid, markWalletHeartbeat, markWalletReadAt, recordAgentOutput, recordHistoricalDataRun, recordHistoricalDataset, recordPaperAlert, updateAgentRun, updateOpportunityRecord, updateWalletMonitor, upsertOpportunityRecord, upsertWalletConnection, upsertUser, getUserByOpenId } from "./db";
import { fetchMassiveHistorical } from "./massiveData";
import { runAgentArmy, runAgentArmyBatch } from "./agentOrchestrator";
import { parseFlatFileChunks, type FlatFileMapping } from "../shared/flatFile";
import { createHash } from "node:crypto";
import { storagePut } from "./storage";
import { ENV } from "./_core/env";
import { fetchEarlyWarnings, type EarlyWarningItem } from "./intelligence";
import { listLLMModels } from "./_core/llm";
import { buildAgentBatchCancelledAudit, buildCancelledRunPatch } from "../shared/agentRun";
import { buildMacroContext } from "./macroContext";
import { calculatePostReleaseReaction, calibrateSurpriseSeverity } from "../shared/marketReaction";
import { fetchReadOnlyWalletPortfolio, validatePublicWalletAddress, walletNetworkSchema } from "./wallet";
import { getSessionTokenFromRequest } from "./sessionToken";
import { deriveWalletMonitorState, shouldChangeWalletMonitor } from "../shared/walletMonitor";
import { createHeartbeatJob, deleteHeartbeatJob, updateHeartbeatJob } from "./_core/heartbeat";
import { sdk } from "./_core/sdk";
import { TRPCError } from "@trpc/server";

// Local username/password sign-in. AUTH_USERNAME / AUTH_PASSWORD override these
// defaults, which keep sign-in working when no environment variables are set.
const LOCAL_USERNAME = process.env.AUTH_USERNAME?.trim() || "admin";
const LOCAL_PASSWORD = process.env.AUTH_PASSWORD?.trim() || "admin123";
const LOCAL_OPEN_ID = "local-admin";

const radarEventInput = z.object({ provider: z.enum(["gdelt", "google-news", "bbc-news", "stale-cache"]).default("gdelt"), id: z.string().max(160), title: z.string().min(1).max(500), url: z.string().url(), publishedAt: z.string(), retrievedAt: z.string(), source: z.string(), sourceTier: z.enum(["discovery", "financial-media", "official"]), severity: z.enum(["low", "medium", "high"]), markets: z.array(z.string()).max(12), entities: z.array(z.string()).max(24).default([]), tone: z.number().default(0), corroboration: z.enum(["single-source", "cross-source"]).default("single-source"), confidence: z.number().min(0).max(100).default(50), leadTimeEstimateMinutes: z.number().min(0).max(60 * 24 * 30).default(0), freshness: z.enum(["fresh", "aging", "stale"]).default("aging") });
const agentRunOptionsInput = z.object({ agentBudget: z.number().int().min(1).max(20).optional(), retryCount: z.number().int().min(0).max(3).optional(), modelId: z.string().max(120).optional() }).optional();

const activeBatchCancels = new Map<number, { cancelled: boolean }>();

async function persistArmyResults(ownerId: number, runId: number | null | undefined, entries: Array<{ event: z.infer<typeof radarEventInput>; result?: Awaited<ReturnType<typeof runAgentArmy>> }>) {
  if (!runId) return;
  for (const entry of entries) {
    if (!entry.result) continue;
    const runEventId = await createAgentRunEvent({ ownerId, runId, eventId: entry.result.eventId, eventTitle: entry.event.title, eventUrl: entry.event.url, severity: entry.event.severity, status: entry.result.consensus.canPaperTest ? "completed" : "failed", consensus: entry.result.consensus as unknown as Record<string, unknown>, analyses: entry.result.analyses as unknown as unknown[] });
    if (runEventId) {
      await appendAuditEventToDb({ ownerId, eventType: "agent_army_consensus", entityType: "early_warning", entityId: runEventId, payload: { eventId: entry.result.eventId, runId: entry.result.runId, model: entry.result.model, consensus: entry.result.consensus } });
    }
  }
}

export const appRouter = router({
  system: systemRouter,
  auth: router({
    me: publicProcedure.query(opts => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      try { /* client also clears sessionStorage */ } catch {}
      return { success: true } as const;
    }),
    login: publicProcedure
      .input(z.object({
        username: z.string().min(1).max(64),
        password: z.string().min(1).max(128),
      }))
      .mutation(async ({ ctx, input }) => {
        if (input.username !== LOCAL_USERNAME || input.password !== LOCAL_PASSWORD) {
          throw new TRPCError({ code: "UNAUTHORIZED", message: "Invalid username or password" });
        }
        try {
          await upsertUser({
            openId: LOCAL_OPEN_ID,
            name: "Admin",
            email: "admin@local",
            loginMethod: "local",
            role: "admin",
            lastSignedIn: new Date(),
          });
        } catch (err) {
          console.warn("[Auth] upsertUser on login failed (DB may be offline):", err);
        }
        let sessionToken: string;
        try {
          sessionToken = await sdk.createSessionToken(LOCAL_OPEN_ID, {
            name: "Admin",
            expiresInMs: ONE_YEAR_MS,
          });
        } catch (err) {
          console.error("[Auth] createSessionToken failed:", err);
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Could not create session. Check JWT_SECRET is set.",
          });
        }
        const cookieOptions = getSessionCookieOptions(ctx.req);
        try {
          ctx.res.cookie(COOKIE_NAME, sessionToken, {
            ...cookieOptions,
            maxAge: ONE_YEAR_MS,
          });
        } catch (cookieErr) {
          console.warn("[Auth] res.cookie failed (client will use Bearer fallback):", cookieErr);
        }
        const user = await getUserByOpenId(LOCAL_OPEN_ID);
        const now = new Date();
        return {
          success: true as const,
          sessionToken,
          user: user ?? {
            id: 1,
            openId: LOCAL_OPEN_ID,
            name: "Admin",
            email: "admin@local",
            loginMethod: "local",
            role: "admin" as const,
            createdAt: now,
            updatedAt: now,
            lastSignedIn: now,
          },
        };
      }),
  }),
  market: router({
    watchlist: protectedProcedure.query(({ ctx }) => getInstrumentsByOwner(ctx.user.id)),
    audit: protectedProcedure.query(({ ctx }) => getAuditEventsByOwner(ctx.user.id)),
    watchdog: protectedProcedure.query(({ ctx }) => getRecentWatchdogEventsByOwner(ctx.user.id)),
    signals: protectedProcedure.query(({ ctx }) => getSignalsByOwner(ctx.user.id)),
    intelligence: protectedProcedure.query(({ ctx }) => getIntelligenceByOwner(ctx.user.id)),
    earlyWarnings: protectedProcedure.input(z.object({ query: z.string().min(3).max(240).optional() }).optional()).query(({ input }) => fetchEarlyWarnings(input?.query)),
    agentRuns: protectedProcedure.query(({ ctx }) => getAgentRunsByOwner(ctx.user.id)),
    agentRunEvents: protectedProcedure.input(z.object({ runId: z.number().int().positive().optional() }).optional()).query(({ ctx, input }) => getAgentRunEventsByOwner(ctx.user.id, input?.runId)),
    agentModels: protectedProcedure.query(async () => (await listLLMModels()).data.map(model => ({ id: model.id, owner: model.owned_by }))),
    macroContext: protectedProcedure.query(() => buildMacroContext()),
    analyzeEvent: protectedProcedure.input(z.object({ event: radarEventInput, options: agentRunOptionsInput })).mutation(async ({ ctx, input }) => { const startedAt = new Date(); const runId = await createAgentRun({ ownerId: ctx.user.id, mode: "single", status: "running", requestedCount: 1, maxCalls: (input.options?.agentBudget ?? 6) * (1 + (input.options?.retryCount ?? 1)), budgetUnits: input.options?.agentBudget ?? 6, startedAt }); try { const result = await runAgentArmy(input.event, input.options ?? {}); await persistArmyResults(ctx.user.id, runId, [{ event: input.event, result }]); await updateAgentRun(ctx.user.id, runId ?? 0, { status: result.consensus.canPaperTest ? "completed" : "partial", completedCount: result.analyses.filter(agent => agent.status === "completed").length, failedCount: result.analyses.filter(agent => agent.status === "failed").length, finishedAt: new Date() }); return result; } catch (error) { if (runId) await updateAgentRun(ctx.user.id, runId, { status: "failed", failedCount: 1, finishedAt: new Date() }); throw error; } }),
    analyzeBatch: protectedProcedure.input(z.object({ events: z.array(radarEventInput).min(1).max(5), options: agentRunOptionsInput })).mutation(async ({ ctx, input }) => { const startedAt = new Date(); const runId = await createAgentRun({ ownerId: ctx.user.id, mode: "batch", status: "running", requestedCount: input.events.length, maxCalls: input.events.length * (input.options?.agentBudget ?? 6) * (1 + (input.options?.retryCount ?? 1)), budgetUnits: (input.options?.agentBudget ?? 6) * input.events.length, startedAt }); const cancelToken = { cancelled: false }; if (runId) activeBatchCancels.set(runId, cancelToken); try { const results = await runAgentArmyBatch(input.events, { ...input.options, shouldCancel: () => cancelToken.cancelled }); await persistArmyResults(ctx.user.id, runId, results); await updateAgentRun(ctx.user.id, runId ?? 0, { status: cancelToken.cancelled ? "cancelled" : "completed", completedCount: results.filter(r => r.result?.consensus.canPaperTest).length, failedCount: results.filter(r => !r.result || !r.result.consensus.canPaperTest).length, finishedAt: new Date() }); return { runId, results }; } catch (error) { if (runId) await updateAgentRun(ctx.user.id, runId, { status: "failed", failedCount: input.events.length, finishedAt: new Date() }); throw error; } finally { if (runId) activeBatchCancels.delete(runId); } }),
    cancelBatch: protectedProcedure.input(z.object({ runId: z.number().int().positive() })).mutation(async ({ ctx, input }) => { const token = activeBatchCancels.get(input.runId); if (token) token.cancelled = true; await updateAgentRun(ctx.user.id, input.runId, buildCancelledRunPatch()); await appendAuditEventToDb(buildAgentBatchCancelledAudit(ctx.user.id, input.runId)); return { runId: input.runId, cancelled: true }; }),
    paperAlerts: protectedProcedure.query(({ ctx }) => getPaperAlertsByOwner(ctx.user.id)),
    recordPaperAlert: protectedProcedure.input(z.object({ warningId: z.string().max(160), headline: z.string().min(1).max(500), severity: z.enum(["low", "medium", "high"]), confidence: z.number().int().min(0).max(100), reason: z.string().min(1).max(500) })).mutation(({ ctx, input }) => recordPaperAlert({ ...input, ownerId: ctx.user.id })),
    opportunities: protectedProcedure.query(({ ctx }) => getOpportunityRecordsByOwner(ctx.user.id)),
    saveOpportunity: protectedProcedure.input(z.object({ externalKey: z.string().max(64), title: z.string().min(1).max(180), url: z.string().url(), source: z.string().min(1).max(180), verification: z.string().min(1).max(1000), status: z.enum(["new", "reviewing", "verified", "dismissed"]).optional(), note: z.string().max(2000).nullable().optional() })).mutation(({ ctx, input }) => upsertOpportunityRecord({ ...input, ownerId: ctx.user.id })),
    updateOpportunity: protectedProcedure.input(z.object({ id: z.number().int().positive(), status: z.enum(["new", "reviewing", "verified", "dismissed"]).optional(), note: z.string().max(2000).nullable().optional() })).mutation(({ ctx, input }) => updateOpportunityRecord({ ...input, ownerId: ctx.user.id })),
    opportunityHistory: protectedProcedure.input(z.object({ id: z.number().int().positive() })).query(({ ctx, input }) => getOpportunityHistoryByOwner(ctx.user.id, input.id)),
    agents: protectedProcedure.query(({ ctx }) => getAgentOutputsByOwner(ctx.user.id)),
    risk: protectedProcedure.query(({ ctx }) => getRiskControlsByOwner(ctx.user.id)),
    simulations: protectedProcedure.query(({ ctx }) => getSimulationsByOwner(ctx.user.id)),
    integrations: protectedProcedure.query(({ ctx }) => getIntegrationsByOwner(ctx.user.id)),
    walletConnection: protectedProcedure.query(async ({ ctx }) => {
      const connection = await getWalletConnectionByOwner(ctx.user.id);
      if (!connection) return null;
      return { ...connection, monitorStatus: deriveWalletMonitorState({ enabled: connection.monitorEnabled, status: connection.monitorStatus, lastHeartbeatAt: connection.lastHeartbeatAt }) };
    }),
    historicalRuns: protectedProcedure.query(({ ctx }) => getHistoricalDataRunsByOwner(ctx.user.id)),
    historicalBars: protectedProcedure.input(z.object({ symbol: z.string().min(1).max(40), from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "from must be an ISO date (YYYY-MM-DD)"), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "to must be an ISO date (YYYY-MM-DD)"), multiplier: z.number().int().min(1).max(375).optional(), timespan: z.enum(["minute", "hour", "day", "week", "month"]).optional(), adjusted: z.boolean().optional(), limit: z.number().int().min(1).max(50_000).optional() })).query(async ({ ctx, input }) => {
      const result = await fetchMassiveHistorical(input);
      await recordHistoricalDataRun({ ownerId: ctx.user.id, provider: result.provider, symbol: result.symbol, fromDate: input.from, toDate: input.to, timespan: input.timespan ?? "day", adjusted: input.adjusted ?? true, barsCount: result.bars.length, provenance: result.provenance });
      return result;
    }),
    flatFileDatasets: protectedProcedure.query(({ ctx }) => getHistoricalDatasetsByOwner(ctx.user.id)),
    uploadFlatFile: protectedProcedure.input(z.object({ name: z.string().min(1).max(160), format: z.enum(["csv", "ndjson"]), symbol: z.string().min(1).max(40), contentBase64: z.string().min(1), timezone: z.string().max(64).optional() })).mutation(async ({ ctx, input }) => {
      const content = Buffer.from(input.contentBase64, "base64");
      if (content.length > 25 * 1024 * 1024) throw new TRPCError({ code: "BAD_REQUEST", message: "Flat File upload exceeds the 25 MB limit" });
      const chunks = async function* () { for (let offset = 0; offset < content.length; offset += 256 * 1024) yield content.subarray(offset, Math.min(offset + 256 * 1024, content.length)); };
      const parsed = await parseFlatFileChunks(chunks(), input.format);
      const sha256 = createHash("sha256").update(content).digest("hex");
      const stored = await storagePut(`${ctx.user.id}-datasets/${input.name}`, content, input.format === "csv" ? "text/csv" : "application/x-ndjson");
      const status = parsed.errors.length ? "rejected" : "validated";
      await recordHistoricalDataset({ ownerId: ctx.user.id, name: input.name, format: input.format, source: "user-upload", storageKey: stored.key, sha256, byteSize: content.length, rowCount: parsed.bars.length, symbol: input.symbol, timezone: input.timezone ?? "UTC", firstTimestamp: parsed.firstTimestamp ? new Date(parsed.firstTimestamp) : null, lastTimestamp: parsed.lastTimestamp ? new Date(parsed.lastTimestamp) : null, status, warnings: parsed.warnings, errors: parsed.errors });
      return { status, bars: parsed.bars, rowCount: parsed.bars.length, warnings: parsed.warnings, errors: parsed.errors, firstTimestamp: parsed.firstTimestamp, lastTimestamp: parsed.lastTimestamp, symbol: input.symbol, name: input.name, sha256, storageKey: stored.key, storageUrl: stored.url, byteSize: content.length };
    }),
    saveWalletConnection: protectedProcedure.input(z.object({ network: walletNetworkSchema, publicAddress: z.string().min(8).max(120) })).mutation(async ({ ctx, input }) => {
      if (!validatePublicWalletAddress(input.network, input.publicAddress)) throw new TRPCError({ code: "BAD_REQUEST", message: `Invalid public ${input.network} address` });
      const connection = await upsertWalletConnection({ ownerId: ctx.user.id, network: input.network, publicAddress: input.publicAddress });
      if (!connection) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database is not available" });
      return { ...connection, monitorStatus: deriveWalletMonitorState({ enabled: connection.monitorEnabled, status: connection.monitorStatus, lastHeartbeatAt: connection.lastHeartbeatAt }) };
    }),
    walletMonitor: protectedProcedure.input(z.object({ enabled: z.boolean() })).mutation(async ({ ctx, input }) => {
      const existing = await getWalletConnectionByOwner(ctx.user.id);
      if (!existing?.publicAddress) throw new TRPCError({ code: "BAD_REQUEST", message: "Save a public wallet address before enabling the monitor" });
      let taskUid = existing.monitorTaskUid ?? null;
      if (shouldChangeWalletMonitor({ enabled: existing.monitorEnabled, taskUid }, input.enabled)) {
        if (input.enabled) {
          const job = await createHeartbeatJob({ name: `wallet-monitor-${ctx.user.id}`, cron: "0 * * * * *", path: "/api/scheduled/walletMonitor", method: "POST", description: `Read-only wallet heartbeat for owner ${ctx.user.id}` }, "");
          taskUid = job.taskUid;
        } else if (taskUid) {
          try { await deleteHeartbeatJob(taskUid, ""); } catch (error) { console.warn("[WalletMonitor] heartbeat job delete failed:", error); }
          taskUid = null;
        }
      }
      const connection = await updateWalletMonitor(ctx.user.id, { monitorEnabled: input.enabled, monitorTaskUid: taskUid, monitorStatus: input.enabled ? "scheduled" : "off" });
      if (!connection) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database is not available" });
      return { ...connection, monitorStatus: deriveWalletMonitorState({ enabled: connection.monitorEnabled, status: connection.monitorStatus, lastHeartbeatAt: connection.lastHeartbeatAt }) };
    }),
    walletPortfolio: protectedProcedure.input(z.object({ network: walletNetworkSchema, address: z.string().min(1).max(120) })).query(async ({ input }) => {
      try { return await fetchReadOnlyWalletPortfolio(input); } catch (error) {
        const code = (error as { code?: string }).code;
        throw new TRPCError({ code: code === "UNAUTHORIZED" ? "UNAUTHORIZED" : code === "TOO_MANY_REQUESTS" ? "TOO_MANY_REQUESTS" : "BAD_GATEWAY", message: error instanceof Error ? error.message : "Wallet provider unavailable" });
      }
    }),
    providerStatus: protectedProcedure.query(() => ({ provider: "Massive" as const, configured: Boolean(ENV.massiveApiKey), liveTradingEnabled: false as const })),
  }),
});

export type AppRouter = typeof appRouter;
