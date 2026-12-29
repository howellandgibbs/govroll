"use client";

import type { RepVotingStats } from "@/types";

interface RepQuickStatsProps {
  stats: RepVotingStats;
  sponsoredBillsCount: number;
}

/** A share as a whole percentage. Rounding never turns "nearly all" into 100%,
 *  and somebody just sworn in has no votes to take a share of. */
function percent(part: number, whole: number): string {
  if (whole === 0) return "—";
  const rounded = Math.round((part / whole) * 100);
  return `${part < whole ? Math.min(rounded, 99) : rounded}%`;
}

export function RepQuickStats({
  stats,
  sponsoredBillsCount,
}: RepQuickStatsProps) {
  const { totalVotes, missedVotes, yeaCount, nayCount } = stats;
  const votesCast = totalVotes - missedVotes;
  const yeaOrNay = yeaCount + nayCount;

  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <StatCard
        value={percent(votesCast, totalVotes)}
        label="Attendance"
        sublabel={`${missedVotes} missed`}
      />
      <StatCard
        value={votesCast.toLocaleString("en-US")}
        label="Votes Cast"
        sublabel="on tracked bills"
      />
      <StatCard
        value={percent(yeaCount, yeaOrNay)}
        label="Voted Yea"
        sublabel={`${yeaCount} of ${yeaOrNay}`}
      />
      <StatCard
        value={sponsoredBillsCount.toLocaleString("en-US")}
        label="Bills Sponsored"
        sublabel="in our database"
      />
    </div>
  );
}

/**
 * Stats are facts, not verdicts — every figure is set in ink. (The old
 * green/amber/red attendance colouring read as a grade; Roll Call never
 * colour-codes a number.)
 */
function StatCard({
  value,
  label,
  sublabel,
}: {
  value: string;
  label: string;
  sublabel: string;
}) {
  return (
    <div className="border-rule bg-paper border p-4 text-center">
      <p className="text-ink text-3xl font-bold tabular-nums">{value}</p>
      <p className="text-ink-muted mt-1 text-sm font-medium">{label}</p>
      <p className="text-ink-muted mt-0.5 text-xs">{sublabel}</p>
    </div>
  );
}
