import "dotenv/config";
import {
  fetchAllTextVersions,
  downloadTextFormats,
  parseXmlIntoSections,
  fetchOfficialBillTitle,
  billMetadataColumns,
  fetchBillMetadata,
  isQuotaError,
} from "../lib/congress-api";
import type { TextVersionMeta } from "../lib/congress-api";
import {
  extractVersionCode,
  isSubstantiveVersion,
} from "../lib/version-helpers";
import { parseBillId } from "../lib/parse-bill-id";
import { createStandalonePrisma } from "../lib/prisma-standalone";
import { fetchBillTextFromGovInfo } from "../lib/govinfo";
import { PARSER_REPAIRED_AT } from "../lib/stale-bill-content";
import { Prisma } from "../generated/prisma/client";

/**
 * Parse raw XML or text into a consolidated fullText string.
 */
async function parseToFullText(
  rawXml: string | null,
  rawText: string | null,
  billId: string,
): Promise<string> {
  let fullText = rawText || "";
  if (rawXml) {
    try {
      const sections = await parseXmlIntoSections(rawXml);
      if (sections.length > 0) {
        fullText = sections
          .map((s) => {
            const heading = s.path.length > 0 ? s.path.join(" > ") + "\n" : "";
            return heading + s.content;
          })
          .join("\n\n");
      }
    } catch {
      console.warn(`XML parse failed for ${billId}, using raw text.`);
    }
  }
  return fullText;
}

/** Outcome of a fetchBillTextFunction run. `errorCount` counts bills whose
 *  processing threw a genuine (non-quota) exception — NOT bills that simply
 *  had no text available yet, which is a legitimate empty result. A quota
 *  rejection is systemic and re-thrown rather than counted here. */
export interface FetchBillTextSummary {
  processed: number;
  errorCount: number;
  errors: Array<{ billId: string; error: string }>;
}

/**
 * Fetch bill text versions from congress.gov and store each version.
 * Also updates Bill.fullText with the latest version's text for backward compatibility.
 */
export async function fetchBillTextFunction(
  targetBillId?: string,
  limit = 10,
  injectedClient?: ReturnType<typeof createStandalonePrisma>,
): Promise<FetchBillTextSummary> {
  console.log(
    `Fetching bill text for: ${targetBillId || `up to ${limit} bills without text`}`,
  );
  // Borrow an injected client when a long-lived caller provides one — the
  // cron route, on-demand fetch, and admin route all pass @/lib/prisma so a
  // single pooled client is shared across calls. We must NOT disconnect a
  // client we didn't create: the cron runs this with bounded concurrency over
  // one shared client, and a per-call $disconnect() would tear the pool out
  // from under sibling calls still mid-query (and churn connect/disconnect).
  // Only the CLI path (no injected client) owns the client it creates and is
  // responsible for disconnecting it.
  const prisma = injectedClient ?? createStandalonePrisma();
  const ownsClient = injectedClient === undefined;
  try {
    const bills = targetBillId
      ? await prisma.bill.findMany({ where: { billId: targetBillId }, take: 1 })
      : await prisma.bill.findMany({
          where: { fullText: null },
          orderBy: { introducedDate: "desc" },
          take: limit,
        });

    console.log(`Found ${bills.length} bills to process.`);

    // Per-bill errors are counted and surfaced (this is what the
    // backfill-bill-text route reports as errorCount — previously dead because
    // this function swallowed everything internally and never threw).
    const errors: Array<{ billId: string; error: string }> = [];

    for (const bill of bills) {
      // Mark this bill as attempted regardless of what happens below — a
      // parse failure, network error, or just "no text available yet" all
      // count as attempts. Without this, the backfill cursor re-picks the
      // same stuck bills forever and new-bill ingestion starves.
      //
      // `contentRead` turns true once Congress.gov has answered for the title,
      // the summary and the text. A bill that has changed is retried until it
      // does (lib/stale-bill-content).
      let attemptRecorded = false;
      let contentRead = false;
      const attemptStamps = () => {
        const now = new Date();
        return {
          textFetchAttemptedAt: now,
          ...(contentRead ? { contentReadAt: now } : {}),
        };
      };
      const recordAttempt = async () => {
        if (attemptRecorded) return;
        attemptRecorded = true;
        await prisma.bill.update({
          where: { id: bill.id },
          data: attemptStamps(),
        });
      };

      try {
        const { congress, apiBillType, billNumber } = parseBillId(bill.billId);
        if (!congress || !apiBillType || !billNumber) {
          console.warn(`Skipping bill ${bill.billId} — invalid parse.`);
          await recordAttempt();
          continue;
        }

        // Fire every network call in parallel — title, metadata, Congress.gov
        // /text, and the GovInfo probe. Previously these ran serially: title
        // + metadata → then /text → then (if empty) GovInfo. Running GovInfo
        // speculatively adds ~1s of network when Congress.gov has the text,
        // but saves ~1-2s on the common case where Congress.gov /text returns
        // an empty array for a bill GovInfo has fully published. Given that
        // ~90% of our backlog has empty Congress.gov /text responses, the
        // net effect is fewer seconds per bill and a much higher hit rate.
        const [officialTitle, metadata, allVersions, govInfoResult] =
          await Promise.all([
            fetchOfficialBillTitle(congress, apiBillType, billNumber),
            fetchBillMetadata(congress, apiBillType, billNumber),
            fetchAllTextVersions(congress, apiBillType, billNumber),
            fetchBillTextFromGovInfo(congress, apiBillType, billNumber),
          ]);

        contentRead =
          allVersions !== null &&
          metadata !== null &&
          metadata.displayTitle !== undefined &&
          metadata.shortText !== undefined;

        const updates: Record<string, unknown> = {};
        if (
          officialTitle &&
          officialTitle.trim() &&
          officialTitle.trim() !== bill.title.trim()
        ) {
          console.warn(
            `  Title mismatch for ${bill.billId}:\n    stored:   ${bill.title}\n    official: ${officialTitle}\n  Updating stored title to match Congress.gov.`,
          );
          updates.title = officialTitle;
        }
        if (metadata) Object.assign(updates, billMetadataColumns(metadata));
        if (Object.keys(updates).length > 0) {
          await prisma.bill.update({ where: { id: bill.id }, data: updates });
          if (updates.title) bill.title = updates.title as string;
        }

        if (allVersions === null || allVersions.length === 0) {
          // Congress.gov /text returned empty — fall through to the GovInfo
          // result we fetched speculatively above. The congress.gov API's
          // /text endpoint is inconsistent — many published bills return
          // an empty textVersions array even though the XML is available
          // at https://www.govinfo.gov/content/pkg/BILLS-*/xml/*.xml.
          const gi = govInfoResult;
          if (!gi) {
            console.warn(
              `No text versions found for ${bill.billId} on Congress.gov or GovInfo.`,
            );
            await recordAttempt();
            continue;
          }

          // GovInfo's copy carries no date, so it's saved under today's, which
          // makes it the bill's latest text. That's wrong for a version we
          // already have, and may be for any when Congress.gov (which lists
          // them all) just failed to answer for a bill whose text we hold.
          const stored = await prisma.billTextVersion.findMany({
            where: { billId: bill.id, fullText: { not: null } },
            select: { versionCode: true },
          });
          if (
            stored.some((v) => v.versionCode === gi.versionCode) ||
            (allVersions === null && stored.length > 0)
          ) {
            await recordAttempt();
            continue;
          }

          // Parse the GovInfo XML through our existing section parser and
          // persist as a BillTextVersion row so subsequent runs skip the
          // expensive fetch.
          let fullText = "";
          try {
            const sections = await parseXmlIntoSections(gi.xml);
            if (sections.length > 0) {
              fullText = sections
                .map((s) => {
                  const heading =
                    s.path.length > 0 ? s.path.join(" > ") + "\n" : "";
                  return heading + s.content;
                })
                .join("\n\n");
            }
          } catch {
            // Fall back to raw xml — the AI can still work with it even
            // unstructured.
            fullText = gi.xml;
          }

          if (!fullText) {
            console.warn(`GovInfo XML parsed empty for ${bill.billId}.`);
            await recordAttempt();
            continue;
          }

          await prisma.billTextVersion.upsert({
            where: {
              billId_versionCode: {
                billId: bill.id,
                versionCode: gi.versionCode,
              },
            },
            update: {
              fullText,
              textLength: fullText.length,
              versionType: gi.versionCode,
              versionDate: new Date(),
            },
            create: {
              billId: bill.id,
              versionCode: gi.versionCode,
              versionType: gi.versionCode,
              versionDate: new Date(),
              fullText,
              textLength: fullText.length,
              isSubstantive: isSubstantiveVersion(gi.versionCode),
            },
          });
          await prisma.bill.update({
            where: { id: bill.id },
            data: { fullText, ...attemptStamps() },
          });
          attemptRecorded = true;
          console.log(
            `${bill.billId}: recovered via GovInfo (${gi.versionCode.toUpperCase()}, ${fullText.length} chars).`,
          );
          continue;
        }

        let latestFullText = "";
        let newVersionsCount = 0;

        for (const version of allVersions) {
          const versionCode = extractVersionCode(version.formats);
          if (!versionCode) {
            console.warn(
              `Could not extract version code for ${bill.billId} version: ${version.type}`,
            );
            continue;
          }

          // Check if we already have this version
          const existing = await prisma.billTextVersion.findUnique({
            where: { billId_versionCode: { billId: bill.id, versionCode } },
          });

          if (existing?.fullText) {
            // Already have this version with text — skip download, but track for latestFullText
            latestFullText = existing.fullText;
            // A copy from GovInfo was dated the day we fetched it, and named
            // by its code. Left that way, the introduced text can outrank a
            // version passed since. Congress.gov doesn't date an enrolled bill.
            const versionDate = version.date
              ? new Date(version.date)
              : existing.versionDate;
            if (
              versionDate.getTime() !== existing.versionDate.getTime() ||
              version.type !== existing.versionType
            ) {
              await prisma.billTextVersion.update({
                where: { id: existing.id },
                data: { versionDate, versionType: version.type },
              });
            }
            if (existing.createdAt >= PARSER_REPAIRED_AT) continue;
          }

          // Download and parse text for this version
          const fullText = await downloadAndParse(version, bill.billId);
          // Rate limit between downloads
          await new Promise((resolve) => setTimeout(resolve, 1000));

          if (existing?.fullText) {
            if (!fullText) contentRead = false; // still to be checked
            // The old parser only ever left words out, so a copy that isn't
            // longer has nothing to add. One that starts with a tag is the page
            // as it came, for want of XML we can read.
            if (
              !fullText ||
              fullText.startsWith("<") ||
              fullText.length <= existing.fullText.length
            )
              continue;
            // The AI's account of what changed compared this text with the
            // version before, or the version after with this one.
            await prisma.billTextVersion.updateMany({
              where: { billId: bill.id, changeSummary: { not: null } },
              data: { changeSummary: null },
            });
          }

          // Upsert the version record. textLength mirrors fullText: set it
          // whenever we write text so the size-threshold scans never need
          // to detoast fullText (downloadAndParse returns a non-empty
          // string or null, so a truthy check is sufficient).
          await prisma.billTextVersion.upsert({
            where: { billId_versionCode: { billId: bill.id, versionCode } },
            update: {
              fullText: fullText || undefined,
              textLength: fullText ? fullText.length : undefined,
              versionType: version.type,
              versionDate: version.date ? new Date(version.date) : undefined,
              // Captions describe the text they were written from.
              sectionCaptions: Prisma.DbNull,
              captionsModel: null,
              captionsCreatedAt: null,
            },
            create: {
              billId: bill.id,
              versionCode,
              versionType: version.type,
              versionDate: version.date ? new Date(version.date) : new Date(),
              fullText,
              textLength: fullText ? fullText.length : null,
              isSubstantive: isSubstantiveVersion(versionCode),
            },
          });

          if (fullText) latestFullText = fullText;
          else if (version.formats.some((f) => f.type === "Formatted XML"))
            contentRead = false; // there's a text, and we didn't get it
          newVersionsCount++;

          console.log(
            `  ${versionCode.toUpperCase()} (${version.type}) — ${fullText ? `${fullText.length} chars` : "no text"}`,
          );
        }

        // The old parser's texts have been checked. That includes one
        // Congress.gov no longer lists, which can't be read again.
        if (contentRead) {
          await prisma.billTextVersion.updateMany({
            where: { billId: bill.id, createdAt: { lt: PARSER_REPAIRED_AT } },
            data: { createdAt: new Date() },
          });
        }

        // Update Bill.fullText with the latest version's text, and stamp
        // the attempt timestamp in the same write to avoid a second update.
        await prisma.bill.update({
          where: { id: bill.id },
          data: {
            // Skip an unchanged text: changed bills are re-read for a few days,
            // and every write counts against Cloud Run's free egress.
            ...(latestFullText && latestFullText !== bill.fullText
              ? { fullText: latestFullText }
              : {}),
            ...attemptStamps(),
          },
        });
        attemptRecorded = true;

        console.log(
          `${bill.billId}: ${allVersions.length} versions total, ${newVersionsCount} new.`,
        );
      } catch (error: unknown) {
        // A quota rejection (429) is systemic, not a property of this bill —
        // every remaining bill will hit it too. Re-throw WITHOUT stamping the
        // attempt clock: stamping would launder a transient outage into a
        // multi-day text cooldown for a bill we never actually got to read.
        if (isQuotaError(error)) throw error;
        const msg = error instanceof Error ? error.message : String(error);
        console.error(`Error processing bill ${bill.billId}:`, msg);
        // Still stamp the attempt so a permanently-broken bill (bad billId,
        // congress.gov 5xx, XML parse crash) doesn't block the queue.
        await recordAttempt().catch(() => {});
        errors.push({ billId: bill.billId, error: msg });
      }

      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    console.log(
      `Finished fetching bill texts: ${bills.length - errors.length} ok, ${errors.length} errored.`,
    );
    return {
      processed: bills.length - errors.length,
      errorCount: errors.length,
      errors: errors.slice(0, 5),
    };
  } catch (error: unknown) {
    // Systemic failure — the batch query threw (DB down) or a per-bill quota
    // error bubbled up. Re-throw so the cron route returns 500 + reportError
    // instead of reporting a green {ok:true} over a broken run.
    console.error(
      "Error in fetchBillText:",
      error instanceof Error ? error.message : error,
    );
    throw error;
  } finally {
    if (ownsClient) await prisma.$disconnect();
  }
}

/**
 * Download text formats for a version and parse into a string.
 */
async function downloadAndParse(
  version: TextVersionMeta,
  billId: string,
): Promise<string | null> {
  // Need a TextVersion-compatible object for downloadTextFormats
  const textVersion = {
    date: version.date || "",
    formats: version.formats,
  };

  const { rawXml, rawText } = await downloadTextFormats(textVersion, billId);
  if (!rawXml && !rawText) return null;

  const fullText = await parseToFullText(rawXml, rawText, billId);
  return fullText || null;
}

if (require.main === module) {
  // Usage:
  //   tsx fetch-bill-text.ts                        → 10 bills without text
  //   tsx fetch-bill-text.ts <billId>               → just that bill
  //   tsx fetch-bill-text.ts --limit 100            → 100 bills without text
  const args = process.argv.slice(2);
  const limitIdx = args.indexOf("--limit");
  const limit = limitIdx >= 0 ? parseInt(args[limitIdx + 1] || "10", 10) : 10;
  const billId =
    limitIdx === 0
      ? undefined
      : args[0]?.startsWith("--")
        ? undefined
        : args[0];
  fetchBillTextFunction(billId, limit);
}
