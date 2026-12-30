import Link from "next/link";
import { billHref, congressGovBillTextUrl } from "@/lib/bills/url";

/**
 * Friendly state for when a bill has no usable text yet (and therefore
 * nothing to render in the reader). backfill-bill-text stores the text once
 * Congress publishes it, which in December 2026 took up to three weeks; here
 * we just explain and offer the user a path back to the engagement page.
 */
export function TextNotAvailable({
  bill,
}: {
  bill: {
    billId: string;
    title: string;
    /** Display headline. Falls back to `title` when omitted. */
    headline?: string;
  };
}) {
  // Built from the billId: the legacy `Bill.link` column mostly holds
  // GovTrack URLs, which this button used to send people to under a
  // "Congress.gov" label.
  const congressGovUrl = congressGovBillTextUrl({ billId: bill.billId });
  return (
    <div className="bg-paper min-h-screen">
      {/* An empty reader shouldn't be indexed. React hoists this into
          <head>; bills that will never get text 404 before reaching here. */}
      <meta name="robots" content="noindex" />
      <div className="mx-auto max-w-2xl px-6 py-24 text-center">
        <h1 className="text-ink text-2xl font-semibold sm:text-3xl">
          {bill.headline ?? bill.title}
        </h1>
        <div className="border-hollow mx-auto mt-8 max-w-lg border-[1.5px] border-dashed px-6 py-8">
          <p className="text-ink-muted text-[11px] font-bold tracking-[0.18em] uppercase">
            Text not yet available
          </p>
          <p className="text-ink-muted mt-4 text-sm leading-relaxed">
            We don&apos;t have this bill&apos;s text yet. Congress can take two
            weeks or more to publish the text of a new bill, and we add it once
            it&apos;s out. Congress.gov may have it before we do.
          </p>
        </div>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <Link
            href={billHref(bill)}
            className="bg-primary text-primary-foreground hover:bg-primary/90 inline-flex h-10 items-center justify-center px-4 text-sm font-medium transition-colors"
          >
            Back to bill page
          </Link>
          {congressGovUrl ? (
            <a
              href={congressGovUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="border-rule text-ink hover:bg-muted inline-flex h-10 items-center justify-center border px-4 text-sm font-medium transition-colors"
            >
              View on Congress.gov ↗
            </a>
          ) : null}
        </div>
      </div>
    </div>
  );
}
