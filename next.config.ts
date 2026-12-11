import type { NextConfig } from "next";
import { EDGE_CACHE_HEADER_RULES } from "./src/lib/edge-cache";

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
];

const nextConfig: NextConfig = {
  // Self-hosted on Google Cloud Run (see Dockerfile): emit a minimal server.js
  // plus only the node_modules it needs, so the image stays small.
  output: "standalone",
  // Turns off /_next/image, Next's image-resizing endpoint. It downloads and
  // decodes images for anyone who asks, and has had several critical
  // vulnerabilities (sharp's SVG and AVIF decoders, SSRF). Nothing here uses
  // it: rep photos, the only next/image, are already the right size.
  images: { unoptimized: true },
  // Vercel's domain settings used to send the apex to www; on Cloud Run both
  // hostnames reach this server, so the app does it.
  redirects: async () => [
    {
      source: "/:path*",
      has: [{ type: "host", value: "govroll.com" }],
      destination: "https://www.govroll.com/:path*",
      permanent: true,
    },
  ],
  headers: async () => [
    {
      source: "/:path*",
      headers: securityHeaders,
    },
    // Cache-Control for public pages so Cloudflare can serve them; see
    // src/lib/edge-cache.ts for which requests count and why.
    ...EDGE_CACHE_HEADER_RULES,
  ],
};

export default nextConfig;
