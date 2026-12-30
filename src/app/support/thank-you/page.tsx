import { pageMetadata } from "@/lib/page-metadata";
import { ThankYouClient } from "./thank-you-client";

export const metadata = pageMetadata({
  path: "/support/thank-you",
  title: "Thank You — Govroll",
});

export default function ThankYouPage() {
  return <ThankYouClient />;
}
