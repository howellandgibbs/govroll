import type { Representative } from "@/generated/prisma/client";
import { isFormerMember, isSittingMember } from "@/lib/member-status";
import { prisma } from "@/lib/prisma";
import { memberName, seatLabel } from "@/lib/representative-utils";
import { notFound } from "next/navigation";
import { RepHero } from "@/components/representatives/rep-hero";
import { RepDetailInteractive } from "@/components/representatives/rep-detail-interactive";

async function findRep(slug: string) {
  // Try slug first, fall back to bioguideId for old/shared URLs
  return (
    (await prisma.representative.findUnique({ where: { slug } })) ??
    (await prisma.representative.findUnique({ where: { bioguideId: slug } }))
  );
}

/** The page in a sentence, for search results and shared links. The votes on it
 *  can come from both chambers, so it says "Congress". */
function pageDescription(rep: Representative): string {
  const from = [rep.party, rep.state].filter(Boolean).join("-");
  const verb = isSittingMember(rep.chamber) ? "votes" : "voted";
  const summary = `See how ${memberName(rep)} (${from}) ${verb} in Congress and compare with public opinion.`;
  return isFormerMember(rep.chamber)
    ? `${seatLabel(rep)}. ${summary}`
    : summary;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const rep = await findRep(slug);

  const name = rep ? memberName(rep) : "Representative";
  const title = `${name} — Govroll`;
  const description = rep
    ? pageDescription(rep)
    : "See how this representative votes and compare with public opinion.";
  // The page opens under a bioguide id too.
  const canonical = rep
    ? `/representatives/${rep.slug || rep.bioguideId}`
    : undefined;

  return {
    title,
    description,
    alternates: canonical ? { canonical } : undefined,
    openGraph: {
      title,
      description,
      siteName: "Govroll",
      type: "profile",
      ...(canonical ? { url: canonical } : {}),
    },
    twitter: {
      card: "summary",
      title,
      description,
    },
  };
}

export default async function RepresentativeDetailPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const rep = await findRep(slug);

  if (!rep) notFound();

  return (
    <div className="mx-auto max-w-4xl space-y-8 px-6 py-8">
      <RepHero rep={rep} />
      <RepDetailInteractive
        bioguideId={rep.bioguideId}
        repName={memberName(rep)}
      />
    </div>
  );
}
