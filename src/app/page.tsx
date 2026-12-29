import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { AddressHero } from "@/components/address-hero";
import { HAS_ADDRESS_COOKIE } from "@/lib/address-cookie";
import { pageMetadata } from "@/lib/page-metadata";

export const metadata = pageMetadata({ path: "/" });

export default async function HomePage() {
  // Server-side redirect for returning users: avoids the hero flash
  // while localStorage is read on the client. The cookie only signals
  // presence (1), never the address itself.
  //
  // Without the cookie this page is public at Cloudflare (edge-cache.ts).
  // A returning user served that cached hero still lands on /bills:
  // AddressHero redirects once it reads the address from localStorage.
  if ((await cookies()).get(HAS_ADDRESS_COOKIE)) {
    redirect("/bills");
  }
  return <AddressHero />;
}
