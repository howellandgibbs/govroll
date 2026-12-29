import type { Metadata } from "next";

const SITE_TITLE = "Govroll — See What Your Representatives Are Doing";
const SITE_DESCRIPTION =
  "Track bills, see how your elected officials vote, and make your voice heard in the legislative process.";

/** The picture beside a shared link, drawn by app/opengraph-image.tsx. */
export const SHARE_IMAGE = {
  url: "/opengraph-image",
  alt: SITE_TITLE,
  width: 1200,
  height: 630,
  type: "image/png",
};

/**
 * What a page tells search engines and shared links about itself.
 *
 * `path` is the page's own address. Only the root layout leaves it out: a page
 * that doesn't set its own `alternates` or `openGraph` takes the layout's, so
 * an address given there makes every page a copy of that one.
 */
export function pageMetadata({
  path,
  title = SITE_TITLE,
  description = SITE_DESCRIPTION,
}: {
  path?: string;
  title?: string;
  description?: string;
} = {}): Metadata {
  return {
    title,
    description,
    ...(path ? { alternates: { canonical: path } } : {}),
    openGraph: {
      siteName: "Govroll",
      title,
      description,
      ...(path ? { url: path } : {}),
      images: SHARE_IMAGE,
      locale: "en_US",
      type: "website",
    },
    twitter: { card: "summary_large_image", title, description },
  };
}
