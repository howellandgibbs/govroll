/**
 * The footer is on every page, so a link here that loads its page in the
 * background does so on every view that reaches the footer. `next dev` never
 * prefetches, so a browser test there would pass either way.
 */
import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { LinkProps } from "next/link";
import { Footer } from "./footer";

const links = vi.hoisted(() => [] as LinkProps[]);

vi.mock("next/link", () => ({
  default: (props: LinkProps) => {
    links.push(props);
    return null;
  },
}));

it("doesn't load its links' pages in the background", () => {
  renderToStaticMarkup(<Footer />);

  expect(links).not.toHaveLength(0);
  expect(
    links.filter((link) => link.prefetch !== false).map((link) => link.href),
  ).toEqual([]);
});
