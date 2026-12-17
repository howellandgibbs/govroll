import { redirect } from "next/navigation";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { safeNextPath } from "@/lib/safe-redirect";
import type { EmailOtpType } from "@supabase/supabase-js";

/**
 * Handles email confirmation via OTP token_hash.
 * Supabase sends this link format for email verification and password recovery.
 *
 * Redirects use a path, for the reason given in ../callback/route.ts.
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const token_hash = searchParams.get("token_hash");
  const type = searchParams.get("type") as EmailOtpType | null;
  const next = safeNextPath(searchParams.get("next"));

  if (token_hash && type) {
    const supabase = await createSupabaseServerClient();
    const { error } = await supabase.auth.verifyOtp({ token_hash, type });

    if (!error) {
      if (type === "recovery") {
        redirect("/auth/update-password");
      }
      redirect(next);
    }
  }

  redirect("/?auth_error=true");
}
