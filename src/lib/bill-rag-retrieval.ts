/**
 * Vector retrieval (RAG) at chat time.
 *
 * Replaces the Haiku-name-filter pre-pass for bills that have been
 * embedded into `BillEmbeddingChunk`. The previous filter looked at
 * section *headings* and tried to keyword-match user questions against
 * them — fast, but blind to questions that don't share vocabulary with
 * the bill. The HR 7567 "what does this bill do for bayer" failure was
 * the canonical case: the relevant sections (pesticide registration,
 * agrichemical fast-track, EPA review) don't contain the word "bayer"
 * anywhere, so name-matching missed them entirely.
 *
 * Vector retrieval over Voyage embeddings catches that kind of
 * semantic linkage. The contextual-retrieval prefix added at embed
 * time ("Section 5(a) of HR 7567 covers pesticide registration for
 * fast-track applicants") gives chunks a search-friendly framing
 * beyond their raw text.
 *
 * The retrieval result feeds the same `BillSection[]` shape the
 * existing prompt builder consumes, so the prompt structure +
 * citation rules stay identical regardless of which path produced
 * the sections.
 */
import type { PrismaClient } from "@/generated/prisma/client";

import type { BillSection } from "./bill-sections";
import { voyageEmbedQuery, VOYAGE_EMBED_MODEL } from "./voyage";

/** Default top-K for retrieval. The section budget after overhead +
 *  history reserves is ~165K tokens. Real chunk sizes from the HR
 *  7567 backfill averaged ~70 tokens (parsed sections include lots
 *  of small (a)(1)(A)-style sub-enumerators, not just full sections).
 *  K=60 is ~4-20K tokens depending on the bill's chunk profile —
 *  comfortably under the section budget while giving the model
 *  meaningfully more context than K=30, which was sized for an
 *  imagined 3K-tokens-per-chunk world that doesn't exist in our
 *  data. The pack acts as the safety ceiling if a particular bill's
 *  chunks are unusually large. */
export const DEFAULT_RAG_TOP_K = 60;

/** Whether the chat path should attempt RAG retrieval at all. Toggled
 *  by `AI_CHAT_RAG_ENABLED` env var so we can ship the code dark and
 *  flip it on per-bill or globally once HR 7567 quality is proven.
 *
 *  Trimmed before comparison — a real outage was caused by a piped
 *  `echo true | vercel env add` storing the value as "true\n", which
 *  silently failed the strict equality and kept RAG dark for hours.
 *  We still hard-string-equal "true" (case-sensitive) so accidental
 *  truthy values like "1"/"yes"/"on" don't enable the path; we just
 *  no longer trip over whitespace.
 *
 *  Read at call time (not module load) so the env can be flipped
 *  without redeploying — the chat route picks up the new value on the
 *  next request. */
export function isRagPathEnabled(): boolean {
  return (process.env.AI_CHAT_RAG_ENABLED ?? "").trim() === "true";
}

/** Does this bill have a COMPLETE set of embeddings ready for retrieval?
 *  Used by the chat path to choose RAG vs. the Haiku-name-filter fallback
 *  for bills too large to inline.
 *
 *  Checks the `embeddingsTextVersionId` completion marker rather than
 *  "any chunk row exists for the bill". `embedBill` sets that marker only
 *  after every chunk for the version has landed (persistChunks writes in
 *  many small non-atomic transactions), so this stays false throughout
 *  the minutes-long (re-)embed of a bill. Without the marker check, a
 *  single inserted chunk would flip this true and the chat path would run
 *  RAG over a half-written index. A PK lookup on Bill — single-row read.
 *
 *  The marker must also name the bill's latest text version. Embedding is a
 *  manual job, so after Congress amends a bill its embeddings are of the old
 *  text, and answers from them would describe a bill that no longer exists. */
export async function billHasEmbeddings(
  prisma: PrismaClient,
  billId: number,
  latestVersionId: number | undefined,
): Promise<boolean> {
  const bill = await prisma.bill.findUnique({
    where: { id: billId },
    select: { embeddingsTextVersionId: true },
  });
  return (
    bill?.embeddingsTextVersionId != null &&
    bill.embeddingsTextVersionId === latestVersionId
  );
}

export interface RagRetrievalResult {
  /** Top-K sections, in similarity order (best first). Shape matches
   *  what the existing prompt builder expects so it can be drop-in
   *  swapped with `selectSectionsForQuestion`'s output. */
  sections: BillSection[];
  /** Voyage tokens consumed by the query embedding. The chat route
   *  forwards this to `recordSpend` so the budget gate stays
   *  accurate. */
  queryEmbeddingTokens: number;
  queryEmbeddingCostCents: number;
  /** Pgvector cosine *distance* for each returned chunk (lower is
   *  more similar). Useful in logs for tuning top-K and chunk
   *  granularity later. */
  distances: number[];
  /** True when retrieval ran cleanly. False when the cosine search
   *  produced zero rows (e.g. bill embedded but query embedding
   *  failed to match anything — vanishingly rare with HNSW). */
  hadResults: boolean;
}

/** Raw row shape returned by the cosine search query. */
interface RawChunkRow {
  id: number;
  sectionRef: string;
  heading: string;
  content: string;
  contextPrefix: string;
  /** pgvector returns `embedding <=> $1` as a numeric distance. */
  distance: number;
}

/**
 * Embed the user's question and pull the top-K most similar chunks
 * from `BillEmbeddingChunk`.
 *
 * Uses Voyage's asymmetric retrieval setup: `input_type: "query"` on
 * the question side, paired with the `input_type: "document"`
 * embeddings produced at indexing time. This consistently lifts recall
 * a few points over symmetric encoding.
 *
 * Cosine distance via the `<=>` operator. The HNSW index makes this
 * a sublinear lookup; even a 5K-section bill returns top-30 in tens
 * of milliseconds.
 */
export async function retrieveRelevantSections(
  prisma: PrismaClient,
  billId: number,
  query: string,
  k: number = DEFAULT_RAG_TOP_K,
): Promise<RagRetrievalResult> {
  // ── Embed the query ───────────────────────────────────────────────
  const embedResult = await voyageEmbedQuery(query);
  const vector = embedResult.embeddings[0];
  if (!vector || vector.length === 0) {
    throw new Error(
      `voyageEmbedQuery returned no embedding for query (billId=${billId}).`,
    );
  }

  // ── Cosine search via raw SQL ─────────────────────────────────────
  // pgvector requires the query vector as a literal `'[…]'::vector`.
  // We send it parameterized to avoid SQL-injection risk, but the
  // cast suffix is part of the SQL since `::` isn't expressible
  // through Prisma's parameter binding.
  const vectorLiteral = `[${vector.join(",")}]`;

  // Two filters beyond the bill id:
  //   - `embeddingModel` so we never search across chunks indexed with a
  //     different (incompatible-dimension) model after a future swap.
  //     A no-op with one model in production, but cheap future-proofing.
  //   - `textVersionId = Bill.embeddingsTextVersionId` so retrieval only
  //     ever ranks chunks from the single completed text version. When a
  //     bill is re-embedded at a new substantive version, persistChunks
  //     deletes only the new version's tuple, so the old version's chunks
  //     linger until embedBill's post-completion cleanup runs — without
  //     this filter they'd compete in cosine ranking, letting the model
  //     quote provisions deleted from the current text and halving
  //     effective top-K coverage with near-duplicate chunks. The marker
  //     points at the last FULLY-embedded version, so during a re-embed
  //     we keep serving that complete version rather than a partial new
  //     one. If the marker is NULL (never embedded) the scalar subquery
  //     yields NULL and the predicate matches nothing → hadResults=false.
  const rows = await prisma.$queryRawUnsafe<RawChunkRow[]>(
    `SELECT
       id,
       "sectionRef" AS "sectionRef",
       heading,
       content,
       "contextPrefix" AS "contextPrefix",
       (embedding <=> $1::vector)::float8 AS distance
     FROM "BillEmbeddingChunk"
     WHERE "billId" = $2
       AND "embeddingModel" = $3
       AND "textVersionId" = (
         SELECT "embeddingsTextVersionId" FROM "Bill" WHERE id = $2
       )
     ORDER BY embedding <=> $1::vector
     LIMIT $4`,
    vectorLiteral,
    billId,
    VOYAGE_EMBED_MODEL,
    k,
  );

  const sections: BillSection[] = rows.map((r) => ({
    sectionRef: r.sectionRef,
    heading: r.heading,
    content: r.content,
  }));
  const distances = rows.map((r) => r.distance);

  return {
    sections,
    queryEmbeddingTokens: embedResult.totalTokens,
    queryEmbeddingCostCents: embedResult.costCents,
    distances,
    hadResults: rows.length > 0,
  };
}
