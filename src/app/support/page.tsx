import {
  getBudgetSnapshot,
  getTypicalDonationCents,
  trailingMonthsSpendCents,
} from "@/lib/budget";
import {
  TRAILING_WINDOW_MONTHS,
  totalMonthlyCostCents,
} from "@/lib/site-costs";
import { pageMetadata } from "@/lib/page-metadata";
import { prisma } from "@/lib/prisma";
import { unstable_cache } from "next/cache";
import { DonateForm } from "./donate-form";
import { BudgetThermometer } from "./budget-thermometer";
import Link from "next/link";

export const metadata = pageMetadata({
  path: "/support",
  title: "Support Govroll — Keep Civic Tools Free",
  description:
    "Govroll is supported by citizens, not lobbyists. See exactly what it costs to run each month — and chip in if you want to.",
});

// The budget + donor counts tolerate a 5-minute stale window, so they're
// cached in the Data Cache (getSupportData) instead of running on every
// request. The route stays dynamic: Vercel's build can't reach Postgres
// (README "Database migrations"), so a build-time prerender — which a bare
// `revalidate` triggers on a paramless route — would fail. (This page
// previously set BOTH force-dynamic and revalidate; force-dynamic always
// won, so the intended cache never applied.)
export const dynamic = "force-dynamic";

const getSupportData = unstable_cache(
  async () => {
    const [snapshot, typicalCents, donorCount, trailingSpends] =
      await Promise.all([
        getBudgetSnapshot(),
        getTypicalDonationCents(),
        prisma.donation.count({
          where: { moderationStatus: { in: ["APPROVED", "PENDING"] } },
        }),
        trailingMonthsSpendCents(TRAILING_WINDOW_MONTHS),
      ]);
    return { snapshot, typicalCents, donorCount, trailingSpends };
  },
  ["support-page-data"],
  { revalidate: 300 },
);

export default async function SupportPage() {
  const { snapshot, typicalCents, donorCount, trailingSpends } =
    await getSupportData();

  const totalCostCents = totalMonthlyCostCents(
    snapshot.spendCents,
    trailingSpends,
  );
  // Carried-forward surplus from prior months counts toward this month's
  // funding target the same way fresh donations do.
  const raisedCents = snapshot.carryoverCents + snapshot.incomeCents;
  const funded = raisedCents >= totalCostCents;

  return (
    <div className="mx-auto max-w-2xl space-y-10 px-4 py-10">
      {/* Hero */}
      <header className="space-y-3 text-center">
        <p className="text-ink-muted flex items-center justify-center gap-2 text-[11px] font-bold tracking-[0.18em] uppercase">
          <span className="brand-node" aria-hidden="true" />
          Citizen-Supported
        </p>
        <h1 className="text-4xl font-bold tracking-tight">
          Govroll is supported by citizens,{" "}
          <span className="text-sapphire">not lobbyists.</span>
        </h1>
        <p className="text-ink-muted mx-auto max-w-lg text-base">
          This site costs real money to run — hosting, database, AI&nbsp;APIs.
          No ads. No corporate sponsors. No paywalls. Just citizens chipping in
          to keep it free for everyone.
        </p>
      </header>

      {/* Budget thermometer */}
      <BudgetThermometer
        carryoverCents={snapshot.carryoverCents}
        incomeCents={snapshot.incomeCents}
        spendCents={snapshot.spendCents}
        trailingSpendsCents={trailingSpends}
        aiEnabled={snapshot.aiEnabled}
        period={snapshot.period}
      />

      {/* Context-sensitive message */}
      {funded ? (
        <p className="text-ink-muted mx-auto max-w-md text-center text-base">
          Govroll is funded this month — thank you. Extra contributions help me
          work on this full-time, but please don&apos;t feel obligated.
        </p>
      ) : (
        <p className="text-ink-muted mx-auto max-w-md text-center text-base">
          Donating is totally optional. When enough citizens chip in, AI
          features come back online for everyone — including you, for&nbsp;free.
        </p>
      )}

      {/* Donate form */}
      <DonateForm typicalDonationCents={typicalCents} donorCount={donorCount} />

      {/* Social proof */}
      {donorCount > 0 && (
        <p className="text-ink-muted text-center text-sm">
          Join{" "}
          <Link
            href="/made-possible-by"
            className="text-sapphire-deep hover:text-ink underline underline-offset-2"
          >
            {`${donorCount.toLocaleString("en-US")} citizen${donorCount !== 1 ? "s" : ""}`}
          </Link>{" "}
          keeping Govroll running.
        </p>
      )}

      {/* Other ways to help */}
      <p className="text-ink-muted text-center text-base">
        Prefer contributing time instead of money? Govroll is open source —
        browse open{" "}
        <a
          href="https://github.com/howellandgibbs/govroll/issues"
          target="_blank"
          rel="noopener noreferrer"
          className="text-sapphire-deep hover:text-ink underline underline-offset-2"
        >
          issues on GitHub
        </a>
        .
      </p>

      {/* Legal disclosure */}
      <footer className="text-ink-muted space-y-2 border-t pt-6 text-sm leading-relaxed">
        <p>
          Contributions are processed by Stripe and received by Govroll.
          Contributions are <strong>not tax-deductible</strong> for U.S. federal
          income tax purposes.
        </p>
        <p>
          Refunds are available within 14 days for accidental or duplicate
          charges. Recurring contributions can be canceled at any time.{" "}
          <Link href="/support/terms" className="hover:text-ink underline">
            Full terms
          </Link>
        </p>
      </footer>
    </div>
  );
}
