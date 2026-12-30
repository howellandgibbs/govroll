import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: () => null,
  useLinkStatus: () => ({ pending: false }),
}));

import { MiniRoute } from "./bill-card";

/** The dots a list card shows: x cleared, G gold, o ahead, . never reached. */
function dots(title: string, currentStatus: string): string {
  const html = renderToStaticMarkup(
    <MiniRoute
      bill={{ billType: "house_joint_resolution", title, currentStatus }}
    />,
  );
  return [...html.matchAll(/class="h-2 w-2 rounded-full ([^"]*)"/g)]
    .map(([, look]) =>
      look.includes("bg-sapphire")
        ? "x"
        : look.includes("bg-gold")
          ? "G"
          : look.includes("opacity-45")
            ? "."
            : "o",
    )
    .join("");
}

describe("the dots on a list card", () => {
  it("count the states for a constitutional amendment, not the President", () => {
    const amendment =
      "Proposing an amendment to the Constitution of the United States requiring a balanced budget for the Federal Government.";
    expect(dots(amendment, "introduced")).toBe("Goooo");
    expect(dots(amendment, "passed_bill")).toBe("xxxxG");
    expect(dots(amendment, "prov_kill_suspensionfailed")).toBe("xx...");
  });

  it("keep their six stops for any other joint resolution", () => {
    const disapproval =
      "Providing for congressional disapproval under chapter 8 of title 5, United States Code, of the rule submitted by the Environmental Protection Agency.";
    expect(dots(disapproval, "introduced")).toBe("Gooooo");
    expect(dots(disapproval, "passed_bill")).toBe("xxxxGo");
    expect(dots(disapproval, "prov_kill_suspensionfailed")).toBe("xx....");
  });
});
