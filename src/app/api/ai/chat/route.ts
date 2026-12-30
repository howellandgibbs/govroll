import { NextRequest, NextResponse } from "next/server";
import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  isTextUIPart,
  type UIMessage,
} from "ai";
import { prisma } from "@/lib/prisma";
import { getAuthenticatedUserId } from "@/lib/auth";
import {
  streamBillChatResponse,
  selectSectionsForQuestion,
  shouldFilterSections,
  type AiUsageRecord,
  type RepVoteContext,
  type CrossBillContext,
} from "@/lib/ai";
import {
  classifyChatIntent,
  type ChatIntentClassification,
} from "@/lib/ai-intent-classifier";
import { parseSectionsFromFullText } from "@/lib/bill-sections";
import { getBillStage } from "@/lib/bill-stage";
import {
  billHasEmbeddings,
  retrieveRelevantSections,
  isRagPathEnabled,
} from "@/lib/bill-rag-retrieval";
import { VOYAGE_EMBED_MODEL } from "@/lib/voyage";
import type { BillMetadata } from "@/lib/congress-api";
import { assertAiEnabled, AiDisabledError } from "@/lib/ai-gate";
import { recordSpend } from "@/lib/budget";
import {
  assertUserRateLimit,
  assertUserDailyCostCap,
  RateLimitError,
} from "@/lib/rate-limit";
import { getCachedResponse, setCachedResponse } from "@/lib/ai-cache";
import { reportError } from "@/lib/error-reporting";
import { formatStreamErrorForClient } from "@/lib/ai-chat-stream-errors";
import { memberTitle } from "@/lib/member-status";
import { hasWhyIntent } from "@/lib/rep-mention";
import { memberName, partyLetter, seatCode } from "@/lib/representative-utils";
import {
  findRollCallResult,
  readRollCallResults,
} from "@/lib/roll-call-result";
import {
  isPassageCategory,
  normalizeRepVote,
  voteContextLabel,
} from "@/lib/votes";

/** Max characters allowed in a single user message. */
const MAX_MESSAGE_LENGTH = 2000;

/** Max AI chat requests per user per hour. Kept tight while pre-launch
 *  — caps a single bad actor's monthly spend at ~$470/account. Loosen
 *  once there's real traffic data to size against. */
const MAX_CHAT_PER_USER_PER_HOUR = 5;

/** Max AI chat *cost* per user per 24 hours, in cents. The hourly request
 *  cap alone isn't enough — a single chat turn on a 400-min-read omnibus
 *  can cost ~$0.20, so 5 turns/hr × 24h = 120 turns × $0.20 = $24/day for
 *  one motivated user. The cents-based cap is the actual ceiling: 50¢/day
 *  buys ~25 small-bill turns or ~3-5 omnibus turns, plenty for a real
 *  user, painfully limiting for an attacker who specifically targets
 *  expensive bills. Loosen once we see what real engagement looks like. */
const MAX_CHAT_COST_PER_USER_PER_DAY_CENTS = 50;

/**
 * Fluid Compute lets Hobby reach 300s. Bill chat is typically 5–15s end to
 * end; we set the ceiling generously so extremely large bills don't get
 * truncated.
 */
export const maxDuration = 300;

/** Metadata streamed to the client so `useChat` can learn the conversation id. */
interface ChatMessageMetadata {
  conversationId?: string;
}

// ─────────────────────────────────────────────────────────────────────────
//  GET — hydrate the most recent conversation for this bill + user
// ─────────────────────────────────────────────────────────────────────────

export async function GET(request: NextRequest) {
  const { userId, error } = await getAuthenticatedUserId();
  if (error) return error;

  const billId = request.nextUrl.searchParams.get("billId");

  if (!billId) {
    return NextResponse.json(
      { error: "Missing required query parameter: billId." },
      { status: 400 },
    );
  }

  try {
    const conversation = await prisma.conversation.findFirst({
      where: { billId: parseInt(billId), userId },
      orderBy: { createdAt: "desc" },
      include: { messages: { orderBy: { createdAt: "asc" } } },
    });

    if (!conversation) {
      return NextResponse.json(
        { error: "Conversation not found." },
        { status: 404 },
      );
    }

    const messages = conversation.messages.map(
      ({ sender, text, createdAt }) => ({
        sender,
        text,
        createdAt,
      }),
    );

    return NextResponse.json({
      conversationId: conversation.id,
      createdAt: conversation.createdAt,
      messages,
    });
  } catch (error) {
    console.error("Error retrieving conversation:", error);
    return NextResponse.json(
      { error: "Internal server error." },
      { status: 500 },
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────
//  POST — streaming chat turn (Anthropic API via @ai-sdk/anthropic)
// ─────────────────────────────────────────────────────────────────────────

export async function POST(request: NextRequest) {
  const { userId, error: authError } = await getAuthenticatedUserId();
  if (authError) return authError;

  let body: {
    messages?: UIMessage[];
    billId?: string | number;
    conversationId?: string | null;
    /** Optional reader-side context: pre-scope the question to a
     *  specific section. Biases section selection in the AI prompt
     *  and disables the first-turn cache (since two askers may have
     *  different scopes for the same passage). */
    sectionContext?: { sectionId: string; sectionPath: string[] } | null;
    /** "reader" → AI emits markdown-link citations the reader can
     *  intercept; otherwise the default human attribution. */
    mode?: "reader" | "default" | null;
    /** When the client's intent detector identified a representative the
     *  user is asking about, the bioguideId is forwarded so the server can
     *  resolve a verified vote fact and inject it into the system prompt.
     *  We never trust client-supplied vote details — the lookup happens
     *  server-side against the same DB the UI reads. */
    mentionedRepBioguideId?: string | null;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Malformed request body." },
      { status: 400 },
    );
  }

  const uiMessages = Array.isArray(body.messages) ? body.messages : [];
  const lastMessage = uiMessages[uiMessages.length - 1];
  const userMessageText = lastMessage
    ? lastMessage.parts
        .filter(isTextUIPart)
        .map((p) => p.text)
        .join("")
        .trim()
    : "";

  if (!body.billId || !userMessageText) {
    return NextResponse.json(
      { error: "Missing required fields." },
      { status: 400 },
    );
  }

  if (userMessageText.length > MAX_MESSAGE_LENGTH) {
    return NextResponse.json(
      { error: `Message must be ${MAX_MESSAGE_LENGTH} characters or fewer.` },
      { status: 400 },
    );
  }

  const sectionContext =
    body.sectionContext && Array.isArray(body.sectionContext.sectionPath)
      ? {
          sectionId: String(body.sectionContext.sectionId ?? ""),
          sectionPath: body.sectionContext.sectionPath.filter(
            (s): s is string => typeof s === "string",
          ),
        }
      : null;
  const readerMode = body.mode === "reader";
  const mentionedRepBioguideId =
    typeof body.mentionedRepBioguideId === "string" &&
    body.mentionedRepBioguideId.trim().length > 0
      ? body.mentionedRepBioguideId.trim()
      : null;

  // When section-scoped, prepend a relevance hint to the user message
  // for AI biasing. We keep `userMessageText` as the original (for DB
  // persistence + cache lookup parity) and use `aiUserMessage` only
  // for the AI input.
  const aiUserMessage =
    sectionContext && sectionContext.sectionPath.length > 0
      ? `[Asking about ${sectionContext.sectionPath.join(" > ")}]: ${userMessageText}`
      : userMessageText;

  try {
    // ── Pre-stream gates ───────────────────────────────────────────────
    await assertUserRateLimit(userId, "chat", MAX_CHAT_PER_USER_PER_HOUR);
    await assertUserDailyCostCap(
      userId,
      "chat",
      MAX_CHAT_COST_PER_USER_PER_DAY_CENTS,
    );
    await assertAiEnabled("chat");

    const numericBillId =
      typeof body.billId === "number" ? body.billId : parseInt(body.billId);

    // ── Conversation resolution + user message persistence ─────────────
    let conversation;
    if (body.conversationId) {
      conversation = await prisma.conversation.findUnique({
        where: { id: body.conversationId },
      });
      if (!conversation || conversation.userId !== userId) {
        return NextResponse.json(
          { error: "Conversation not found." },
          { status: 404 },
        );
      }
    } else {
      conversation = await prisma.conversation.create({
        data: { userId, billId: numericBillId },
      });
    }

    // Persist the user message pre-stream so a mid-stream failure still
    // leaves the user's turn in the thread for retry. The intent columns
    // (`mentionedRepBioguideId`, `wasWhyIntent`) are written here even
    // though the verified-vote lookup happens further down — the demand
    // signal we want is "how often did users TRY to ask 'why did X vote'",
    // independent of whether we had a vote on file. That distinction
    // matters when sizing the web-search add-on: a mention with no vote
    // record points at data gaps, not at user intent.
    const wasWhyIntent =
      mentionedRepBioguideId != null && hasWhyIntent(userMessageText);
    await prisma.message.create({
      data: {
        conversationId: conversation.id,
        sender: "user",
        text: userMessageText,
        mentionedRepBioguideId,
        wasWhyIntent,
      },
    });

    // ── Bill context + intent classification (in parallel) ────────────
    // Classifier runs alongside the bill fetch so its ~300ms latency
    // overlaps the DB roundtrip. On failure it returns intent: "direct"
    // — the chat path is unaffected. See docs/ai-chat-intent-router.md.
    //
    // When bill text is missing (tier-2/3), the AI leans heavily on
    // metadata — so pull the action timeline and a cosponsor sample too.
    // Caps below keep the prompt bounded on long-running bills.
    const ACTION_HISTORY_LIMIT = 15;
    const COSPONSOR_ROSTER_LIMIT = 20;

    const [bill, latestVersion, classifierResult] = await Promise.all([
      prisma.bill.findUnique({
        where: { id: numericBillId },
        // Omit fullText — the latestVersion query below is the canonical
        // source of bill text. fetch-bill-text writes both Bill.fullText
        // and a BillTextVersion row, so latestVersion covers every bill
        // we've successfully fetched. Pulling Bill.fullText here would
        // ship megabytes per chat turn through the Postgres pooler.
        select: {
          id: true,
          title: true,
          billType: true,
          currentChamber: true,
          currentStatus: true,
          congressNumber: true,
          introducedDate: true,
          shortText: true,
          sponsor: true,
          sponsorBioguideId: true,
          cosponsorCount: true,
          cosponsorPartySplit: true,
          policyArea: true,
          latestActionText: true,
          latestActionDate: true,
          popularTitle: true,
          shortTitle: true,
          displayTitle: true,
          // All of them, because the status is read out of them. Only the
          // newest go in the prompt.
          actions: {
            orderBy: { actionDate: "desc" },
            select: {
              actionDate: true,
              chamber: true,
              text: true,
              actionType: true,
            },
          },
          cosponsors: {
            orderBy: { sponsoredAt: "asc" },
            take: COSPONSOR_ROSTER_LIMIT,
            select: {
              representative: {
                select: {
                  firstName: true,
                  lastName: true,
                  nickname: true,
                  officialName: true,
                  party: true,
                  state: true,
                  district: true,
                  chamber: true,
                },
              },
            },
          },
        },
      }),
      prisma.billTextVersion.findFirst({
        where: { billId: numericBillId, fullText: { not: null } },
        orderBy: { versionDate: "desc" },
        select: { id: true, fullText: true },
      }),
      classifyChatIntent(userMessageText),
    ]);

    // Record classifier spend + emit telemetry. Done before the cache
    // short-circuit so we measure intent on every turn, including
    // cache hits — that's the demand signal Layer 2 uses to decide
    // whether to ship cross-bill resolution.
    await tryRecordClassifierSpend(userId, classifierResult.usage);
    logClassifiedIntent({
      userId,
      billId: numericBillId,
      classification: classifierResult.classification,
      fallback: classifierResult.fallback,
    });

    // Resolve once, here, before the cache check — a cross-bill turn
    // must NOT serve a cache entry that was generated without the
    // comparison block, because the answer shape is fundamentally
    // different. Same defensive instinct as section-scoped + rep-vote
    // turns. See the isFirstTurn gate below.
    const crossBillContext: CrossBillContext | null =
      !classifierResult.fallback &&
      classifierResult.classification.intent === "cross_bill" &&
      classifierResult.classification.namedBill &&
      classifierResult.classification.namedBill.trim().length > 0
        ? { namedBill: classifierResult.classification.namedBill.trim() }
        : null;

    const rawText = latestVersion?.fullText || null;
    const allSections = rawText ? parseSectionsFromFullText(rawText) : null;
    // The bill page's own words for where the bill stands. The stored status can
    // be behind or wrong, and doesn't say when the bill's Congress has ended.
    const stage = bill && getBillStage(bill, bill.actions, []);
    const metadata: BillMetadata | null = bill
      ? {
          sponsor: bill.sponsor,
          sponsorBioguideId: bill.sponsorBioguideId,
          cosponsorCount: bill.cosponsorCount,
          cosponsorPartySplit: bill.cosponsorPartySplit,
          policyArea: bill.policyArea,
          latestActionDate: bill.latestActionDate
            ? bill.latestActionDate.toISOString().slice(0, 10)
            : null,
          latestActionText: bill.latestActionText,
          shortText: bill.shortText,
          popularTitle: bill.popularTitle,
          displayTitle: bill.displayTitle,
          shortTitle: bill.shortTitle,
          billType: bill.billType ? bill.billType.toUpperCase() : null,
          chamber: bill.currentChamber,
          introducedDate: bill.introducedDate
            ? bill.introducedDate.toISOString().slice(0, 10)
            : null,
          currentStatus:
            stage &&
            `${stage.explanation.headline}. ${stage.explanation.detail}`,
          actions: bill.actions
            // Prisma gave us newest-first; flip to chronological so the AI
            // reads it as a timeline.
            .slice(0, ACTION_HISTORY_LIMIT)
            .reverse()
            .map((a) => ({
              date: a.actionDate.toISOString().slice(0, 10),
              text: a.text,
            })),
          cosponsors: bill.cosponsors.map((c) => memberLabel(c.representative)),
        }
      : null;

    // ── Resolve verified vote fact for the mentioned rep ──────────────
    // We look up the rep + their best vote on this bill server-side so the
    // client can never spoof "Rep X voted Yes" into the prompt.
    let repVoteContext: RepVoteContext | null = null;
    if (mentionedRepBioguideId) {
      repVoteContext = await resolveRepVoteContext(
        mentionedRepBioguideId,
        numericBillId,
        bill?.actions ?? [],
        userMessageText,
      );
    }

    // ── First-turn cache short-circuit ─────────────────────────────────
    // Previously stored conversation messages (before this turn) count:
    // uiMessages length minus the one we just added. We also skip cache
    // when sectionContext is set — the same question scoped to two
    // different sections may have meaningfully different answers, and
    // collapsing them would surface the wrong one. A rep mention does the
    // same: "why did Sanders vote no" and "why did Kelly vote yes" must
    // not collide on cache. Cross-bill is the same shape: pre-classifier
    // cache entries answered a *different* question and must not be
    // served as if they answered the comparison one.
    const isFirstTurn =
      uiMessages.length <= 1 &&
      !sectionContext &&
      !repVoteContext &&
      !crossBillContext;
    if (isFirstTurn) {
      const cached = await getCachedResponse(numericBillId, userMessageText);
      if (cached) {
        // Persist AI response row + ledger entry, then synthesize a stream
        // so the client uses a single code path for cache and live paths.
        await prisma.message.create({
          data: {
            conversationId: conversation.id,
            sender: "ai",
            text: cached.response,
          },
        });
        try {
          await recordSpend({
            userId,
            feature: "chat",
            model: `${cached.model}:cache-hit`,
            inputTokens: 0,
            outputTokens: 0,
          });
        } catch {
          // non-critical
        }

        return emitSyntheticTextStream({
          text: cached.response,
          conversationId: conversation.id,
        });
      }
    }

    // ── Large-bill pre-filter ──────────────────────────────────────────
    // Three paths, picked in order:
    //   1. RAG vector retrieval — when the bill has embedded chunks AND
    //      `AI_CHAT_RAG_ENABLED=true`. Semantic match on Voyage
    //      embeddings; catches questions like "what does this bill do
    //      for bayer" where the relevant sections share no keywords
    //      with the user's words.
    //   2. Haiku name-filter — fallback when the bill is large but
    //      hasn't been embedded yet (or RAG is disabled). Same path
    //      that's been live; brittle but functional.
    //   3. Pass-through — small bills that fit in context with no
    //      narrowing needed. Prompt cache stays hot.
    let sectionsToUse = allSections;
    let retrievalPath: "rag" | "haiku" | "passthrough" = "passthrough";
    if (allSections && shouldFilterSections(allSections)) {
      const useRag =
        isRagPathEnabled() &&
        (await billHasEmbeddings(prisma, numericBillId, latestVersion?.id));

      if (useRag) {
        try {
          const ragResult = await retrieveRelevantSections(
            prisma,
            numericBillId,
            aiUserMessage,
          );
          if (ragResult.hadResults) {
            sectionsToUse = ragResult.sections;
            retrievalPath = "rag";
            await tryRecordSpend({
              userId,
              feature: "chat",
              usage: {
                model: VOYAGE_EMBED_MODEL,
                inputTokens: ragResult.queryEmbeddingTokens,
                outputTokens: 0,
              },
            });
          }
        } catch (err) {
          // Cosine search or query embedding failed — fall through to
          // the Haiku name-filter rather than 500-erroring the user.
          // The error log captures the regression for follow-up.
          console.error(
            JSON.stringify({
              event: "rag_retrieval_failed",
              route: "POST /api/ai/chat",
              billId: numericBillId,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
          reportError(err, { route: "POST /api/ai/chat rag" });
        }
      }

      if (retrievalPath === "passthrough") {
        const filtered = await selectSectionsForQuestion(
          bill?.title || "Unknown Bill",
          allSections,
          aiUserMessage,
        );
        sectionsToUse = filtered.sections;
        retrievalPath = "haiku";
        await tryRecordSpend({
          userId,
          feature: "chat",
          usage: filtered.usage,
        });
      }
    }

    // ── Main streaming call ────────────────────────────────────────────
    // Replace the last user UI message with `aiUserMessage` (the
    // section-prefixed version) so the model sees the relevance hint
    // without polluting the user-visible thread. The original text is
    // already persisted to the DB above.
    const aiUiMessages: UIMessage[] =
      sectionContext && uiMessages.length > 0
        ? uiMessages.map((m, i) =>
            i === uiMessages.length - 1
              ? {
                  ...m,
                  parts: [{ type: "text" as const, text: aiUserMessage }],
                }
              : m,
          )
        : uiMessages;

    const streamResult = await streamBillChatResponse({
      billTitle: bill?.title || "Unknown Bill",
      billSections: sectionsToUse,
      metadata,
      uiMessages: aiUiMessages,
      readerMode,
      repVoteContext,
      crossBillContext,
      // On the RAG path, tell the prompt builder how the section list
      // was assembled. Without this the model sees N disconnected
      // fragments and reasonably hedges that it "can't see the
      // complete bill text" — even when it found the right answer
      // from the retrieved subset.
      retrievalContext:
        retrievalPath === "rag" && allSections
          ? {
              totalSections: allSections.length,
              retrievedCount: sectionsToUse?.length ?? 0,
            }
          : null,
      onBudget: (diagnostics) => {
        // Only emit when something was actually trimmed — the common case
        // is silent. The signal we want is "how often do real users hit
        // truncation on what bills, and which retrieval path were they
        // on when it happened?" RAG retrieval fundamentally narrows
        // before the pack runs, so post-RAG truncation is a strong
        // signal that top-K is undersized for that bill class. Haiku-
        // path truncation is the failure mode #84 (the budget-tighten
        // PR) was already designed to catch.
        if (
          diagnostics.sectionsTruncated ||
          diagnostics.sectionsDropped > 0 ||
          diagnostics.sectionsContentTruncated > 0 ||
          diagnostics.historyDropped > 0
        ) {
          console.warn(
            JSON.stringify({
              event: "chat_context_truncated",
              route: "POST /api/ai/chat",
              userId,
              billId: numericBillId,
              billTitle: bill?.title,
              retrievalPath,
              ...diagnostics,
            }),
          );
        }
      },
      onFinish: async ({ text, usage }) => {
        await tryRecordSpend({ userId, feature: "chat", usage });

        if (isFirstTurn) {
          try {
            await setCachedResponse(
              numericBillId,
              userMessageText,
              text,
              usage.model,
            );
          } catch {
            // non-critical — cache write failure shouldn't break the response
          }
        }

        try {
          await prisma.message.create({
            data: {
              conversationId: conversation.id,
              sender: "ai",
              text,
            },
          });
        } catch (err) {
          console.error("Failed to persist AI message:", err);
          reportError(err, { route: "POST /api/ai/chat onFinish" });
        }
      },
      onError: ({ error }) => {
        console.error(
          JSON.stringify({
            event: "api_error",
            route: "POST /api/ai/chat stream",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        reportError(error, { route: "POST /api/ai/chat stream" });
      },
    });

    // Drive the stream to completion server-side regardless of whether the
    // client stays connected. Without this, a client that disconnects
    // mid-stream can prevent `onFinish` from firing — the tokens are billed by
    // Anthropic but recorded as 0 spend, which lets a deliberate connect/abort
    // loop run the model for free past the daily cents cap. We intentionally do
    // NOT await: the response below still streams to connected clients; this
    // just guarantees generation + the spend-recording onFinish run to
    // completion in the background. `consumeStream` swallows errors (already
    // surfaced via the stream's onError), so no unhandled rejection.
    void streamResult.consumeStream();

    return streamResult.toUIMessageStreamResponse<
      UIMessage<ChatMessageMetadata>
    >({
      messageMetadata: ({ part }) => {
        if (part.type === "start") {
          return { conversationId: conversation.id };
        }
        return undefined;
      },
      // Default is an opaque "An error occurred." — pass an actionable
      // string so the client can surface the real cause (billing, auth,
      // timeout, etc.) rather than a generic "Something went wrong".
      onError: formatStreamErrorForClient,
    });
  } catch (error) {
    if (error instanceof RateLimitError) {
      return NextResponse.json(error.toJSON(), { status: 429 });
    }
    if (error instanceof AiDisabledError) {
      return NextResponse.json(error.toJSON(), { status: 503 });
    }
    console.error(
      JSON.stringify({
        event: "api_error",
        route: "POST /api/ai/chat",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    reportError(error, { route: "POST /api/ai/chat" });
    return NextResponse.json(
      { error: "Internal server error." },
      { status: 500 },
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────
//  Helpers
// ─────────────────────────────────────────────────────────────────────────

async function tryRecordSpend(args: {
  userId: string;
  feature: "chat";
  usage: AiUsageRecord;
}) {
  try {
    await recordSpend({
      userId: args.userId,
      feature: args.feature,
      model: args.usage.model,
      inputTokens: args.usage.inputTokens,
      outputTokens: args.usage.outputTokens,
      cache: args.usage.cache,
    });
  } catch (err) {
    console.error("Failed to record AI spend:", err);
  }
}

/**
 * Record the intent classifier's Haiku call against the spend ledger
 * under a dedicated feature key so its cost shows up separately from
 * the main Sonnet stream in usage reports. Soft-fails — a missed
 * ledger write must never break the user's chat turn.
 *
 * Falls through silently when the classifier itself fell back (no real
 * tokens spent — `model` is suffixed `:fallback`).
 */
async function tryRecordClassifierSpend(userId: string, usage: AiUsageRecord) {
  if (usage.inputTokens === 0 && usage.outputTokens === 0) return;
  try {
    await recordSpend({
      userId,
      feature: "intent_classify",
      model: usage.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cache: usage.cache,
    });
  } catch (err) {
    console.error("Failed to record intent classifier spend:", err);
  }
}

/**
 * Structured log so we can aggregate intent distribution + named-bill
 * frequency over time without a schema migration. Two signals we'll
 * pull from this in the first weeks of Layer 1:
 *   - `intent` distribution → confirms the routing assumption (most
 *     turns are `direct`, cross-bill is a single-digit %).
 *   - `cross_bill` named bill frequency → tells us whether Layer 2
 *     resolution should hit our own bills table first (popular bills,
 *     high tsvector hit rate) or the Congress.gov API (long tail).
 *
 * Kept on console.log (info) not console.warn so it doesn't trip
 * error-rate alerts. Vercel log search picks it up by the `event`
 * field just fine.
 */
function logClassifiedIntent(args: {
  userId: string;
  billId: number;
  classification: ChatIntentClassification;
  fallback: boolean;
}) {
  console.log(
    JSON.stringify({
      event: "chat_intent_classified",
      route: "POST /api/ai/chat",
      userId: args.userId,
      billId: args.billId,
      intent: args.classification.intent,
      namedBill: args.classification.namedBill,
      reasoning: args.classification.reasoning,
      fallback: args.fallback,
    }),
  );

  if (
    args.classification.intent === "cross_bill" &&
    args.classification.namedBill &&
    args.classification.namedBill.trim().length > 0
  ) {
    // Separate event for cross-bill so the Layer 2 demand-gate query
    // is one log filter, not a JSON-path through the generic event.
    console.log(
      JSON.stringify({
        event: "chat_cross_bill_named",
        route: "POST /api/ai/chat",
        billId: args.billId,
        namedBill: args.classification.namedBill.trim(),
      }),
    );
  }
}

/** "Rep. Alexandria Ocasio-Cortez (D-NY-14)", "Former Sen. Laphonza Butler
 *  (D-CA)". */
function memberLabel(member: {
  firstName: string;
  lastName: string;
  nickname: string | null;
  officialName: string | null;
  party: string;
  state: string;
  district: string | null;
  chamber: string;
}): string {
  const { party, state, district, chamber } = member;
  const seat = [partyLetter(party), seatCode(state, district)]
    .filter(Boolean)
    .join("-");
  return [memberTitle(chamber), memberName(member), `(${seat})`]
    .filter(Boolean)
    .join(" ");
}

function chamberLabelForPrompt(chamber: string | null): string | null {
  if (!chamber) return null;
  const lower = chamber.toLowerCase();
  if (lower === "house") return "House";
  if (lower === "senate") return "Senate";
  return chamber;
}

/**
 * Look up the rep + their vote on this bill, plus a "why" intent flag
 * derived from the user's message wording. Picks the vote that
 * `/api/representatives` does (the latest on passage, or else the latest of
 * any kind), so the prompt and the rep card never disagree.
 *
 * Returns null when the rep doesn't exist or has no vote on this bill.
 * That keeps the prompt truthful — we'd rather omit the fact than inject
 * a fabricated "did not vote" line.
 */
async function resolveRepVoteContext(
  bioguideId: string,
  billId: number,
  actions: { actionDate: Date; text: string }[],
  userMessageText: string,
): Promise<RepVoteContext | null> {
  const rep = await prisma.representative.findUnique({
    where: { bioguideId },
    select: {
      firstName: true,
      lastName: true,
      nickname: true,
      officialName: true,
      party: true,
      state: true,
      district: true,
      chamber: true,
    },
  });
  if (!rep) return null;

  const allVotes = await prisma.representativeVote.findMany({
    where: { billId, representative: { bioguideId } },
    orderBy: { votedAt: "desc" },
    select: {
      vote: true,
      category: true,
      rollCallNumber: true,
      chamber: true,
      votedAt: true,
    },
  });
  const onPassage = allVotes.find((v) => isPassageCategory(v.category));
  const best = onPassage ?? allVotes[0];
  if (!best) return null;

  const official = findRollCallResult(readRollCallResults(actions), best);
  const vote = [
    normalizeRepVote(best.vote),
    voteContextLabel(best.category, official?.motion),
  ]
    .filter(Boolean)
    .join(" ");

  return {
    displayName: memberLabel(rep),
    // Or a yes to tabling the bill would be explained as a yes to the bill.
    voteLabel: onPassage ? vote : `${vote}, not on the bill itself,`,
    voteDate:
      official?.date ?? best.votedAt?.toISOString().slice(0, 10) ?? null,
    chamber: chamberLabelForPrompt(best.chamber),
    rollCallNumber: best.rollCallNumber,
    isWhyIntent: hasWhyIntent(userMessageText),
  };
}

/**
 * Produce a minimal UIMessage stream carrying a single pre-computed text
 * payload. Used for cache hits so the client gets an identical streaming
 * shape regardless of whether the answer came from the model or cache.
 */
function emitSyntheticTextStream(args: {
  text: string;
  conversationId: string;
}): Response {
  const stream = createUIMessageStream<UIMessage<ChatMessageMetadata>>({
    execute: ({ writer }) => {
      const id = "cache";
      writer.write({
        type: "start",
        messageMetadata: { conversationId: args.conversationId },
      });
      writer.write({ type: "text-start", id });
      writer.write({ type: "text-delta", id, delta: args.text });
      writer.write({ type: "text-end", id });
      writer.write({ type: "finish" });
    },
  });

  return createUIMessageStreamResponse({ stream });
}
