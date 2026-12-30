import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * The two floor pages behind the "Is Congress working right now?" line, for
 * tests at a fixed time.
 */

/** A House Clerk floor log, cut down to its gavels and roll calls. With
 *  `until` ("20261221T14:10"), only what had happened by then. */
export function realHouseLog(
  day: "20250103" | "20261221" | "20261228",
  until = "9",
): string {
  return readFileSync(resolve(__dirname, `house-floor-${day}.xml`), "utf-8")
    .split(/(?=<floor_action )|(?=<\/floor_actions>)/)
    .filter((part) => {
      const at = part.match(/^<floor_action [\s\S]*for-search="([\dT:]+)"/);
      return !at || at[1] <= until;
    })
    .join("");
}

/** A log in the Clerk's shape for a day still to come: the gavels, oldest
 *  first, and when the House meets next. */
export function houseLog(
  next: string | null,
  ...gavels: [at: string, text: string][]
): string {
  const finished = next
    ? `<legislative_day_finished next-legislative-day-convenes="${next}">Yes</legislative_day_finished>`
    : "";
  const actions = gavels.reverse().map(
    ([at, text]) =>
      `<floor_action act-id="${/convened/.test(text) ? "H20100" : "H61000"}">
<action_time for-search="${at}">-</action_time>
<action_description>
${text}
</action_description>
</floor_action>`,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>
<legislative_activity>
<floor_actions>
${finished}
${actions.join("\n")}
</floor_actions>
</legislative_activity>`;
}

/** The part of the Senate's floor page that lists its next and last meetings,
 *  in the page's own markup. */
export function senatePage(
  [nextDay, nextLine]: [day: string, line: string],
  [lastDay, lastLine]: [day: string, line: string],
): string {
  return `<h1>Floor Proceedings</h1>
<div>
<!--****** floor_activity_floor_webcast.xml Version: 5.0 was generated at: Thursday, September 3, 2026: 10:49 AM EDT in folder: /Company Home/Sites/senategov **--><div class="contenttitle">Floor Webcast</div>
</div>
<div>
<!--****** floor_schedule.xml Version: 1.0 was generated at: Monday, December 28, 2026: 1:05 PM EST in folder: /Company Home/Sites/senategov **--><table width="100%" cellspacing="0" cellpadding="0" border="0">
<tr>
<td>
<p class="contentsubtitle" align="left">
<b>${nextDay}</b>
</p>
<p>${nextLine} </p>
<p>
<i>Previous Meeting</i>
</p>
<p class="contentsubtitle" align="left">
<b>${lastDay}</b>
</p>
<p>${lastLine} </p>
</td>
</tr>
</table>
</div>
<div class="contentsubtitle">Congressional Record <a name="congressional-record">&nbsp;</a></div>`;
}
