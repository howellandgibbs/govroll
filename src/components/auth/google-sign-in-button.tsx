"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";

declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize: (config: {
            client_id: string;
            callback: (response: { credential: string }) => void;
            nonce?: string;
            use_fedcm_for_prompt?: boolean;
            auto_select?: boolean;
            cancel_on_tap_outside?: boolean;
          }) => void;
          renderButton: (
            parent: HTMLElement,
            options: {
              type?: "standard" | "icon";
              theme?: "outline" | "filled_blue" | "filled_black";
              size?: "large" | "medium" | "small";
              text?: "signin_with" | "signup_with" | "continue_with" | "signin";
              shape?: "rectangular" | "pill" | "circle" | "square";
              logo_alignment?: "left" | "center";
              width?: number;
            },
          ) => void;
        };
      };
    };
  }
}

const GIS_SCRIPT_SRC = "https://accounts.google.com/gsi/client";

// The widest button Google will draw.
const GOOGLE_BUTTON_MAX_WIDTH = 400;

async function generateNonce(): Promise<{ raw: string; hashed: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const raw = btoa(String.fromCharCode(...bytes));
  const hashBuffer = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(raw),
  );
  const hashed = Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return { raw, hashed };
}

function loadGisScript(): Promise<void> {
  if (window.google?.accounts?.id) return Promise.resolve();
  let script = document.querySelector<HTMLScriptElement>(
    `script[src="${GIS_SCRIPT_SRC}"]`,
  );
  if (!script) {
    script = document.createElement("script");
    script.src = GIS_SCRIPT_SRC;
    script.async = true;
    document.head.appendChild(script);
  }
  const tag = script;
  return new Promise((resolve, reject) => {
    tag.addEventListener("load", () => resolve(), { once: true });
    tag.addEventListener(
      "error",
      () => {
        // Drop the failed tag so opening the dialog again retries.
        tag.remove();
        reject(new Error("Google Identity Services failed to load"));
      },
      { once: true },
    );
  });
}

interface GoogleSignInButtonProps {
  /** Called with Google's ID token and the raw nonce it was minted for. */
  onCredential: (credential: string, rawNonce: string) => void;
  /**
   * A button that signs in by redirect. Shown until Google's button is ready,
   * and for good when it can't load (blocked script, no client ID).
   */
  fallback: React.ReactNode;
}

/**
 * Google's own "Continue with Google" button, which returns an ID token
 * without the redirect through our supabase.co domain.
 *
 * The button is a cross-origin iframe, so only a real click on it works. Don't
 * hide it behind a styled button that forwards clicks: that relied on markup
 * Google later removed, and sign-in broke in Dec 2026 with no deploy on our
 * side. e2e/google-sign-in.spec.ts checks the live site for this every day.
 */
export function GoogleSignInButton({
  onCredential,
  fallback,
}: GoogleSignInButtonProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const handleCredential = useEffectEvent(onCredential);

  useEffect(() => {
    const clientId = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID;
    const host = hostRef.current;
    if (!clientId || !host) return;

    let cancelled = false;

    (async () => {
      try {
        await loadGisScript();
        const { raw, hashed } = await generateNonce();
        const gid = window.google?.accounts?.id;
        if (cancelled || !gid) return;

        gid.initialize({
          client_id: clientId,
          callback: (response) => handleCredential(response.credential, raw),
          nonce: hashed,
          use_fedcm_for_prompt: true,
        });
        gid.renderButton(host, {
          type: "standard",
          theme: "outline",
          size: "medium",
          text: "continue_with",
          shape: "rectangular",
          logo_alignment: "center",
          width: Math.min(host.offsetWidth, GOOGLE_BUTTON_MAX_WIDTH),
        });
        setReady(true);
      } catch (err) {
        // The fallback button stays up, so sign-in still works.
        console.warn("[auth] Google sign-in button unavailable:", err);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div>
      {!ready && fallback}
      <div ref={hostRef} data-testid="google-button" />
    </div>
  );
}
