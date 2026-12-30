import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import dayjs from "dayjs";
import { GET } from "@/app/api/cron/fetch-votes/route";
import { congressForYear, sessionYears } from "@/lib/official-votes";
import { server } from "../msw-server";
import { getTestPrisma } from "../db";
import { seedBill, seedRepresentative } from "../fixtures";
import { invokeCron } from "../invoke";
import {
  DARLINE_GRAHAM,
  HERN,
  LAMALFA,
  legislator,
  LINDSEY_GRAHAM,
  serveLegislators,
  TEDFORD,
} from "../legislators";

/**
 * fetch-votes reads the chambers' own XML: the House Clerk's per-roll-call
 * files and senate.gov's per-session vote menu + per-vote files + member
 * roster — or, when senate.gov refuses, Voteview's roll-call index CSV and
 * per-vote JSON. These helpers render minimal versions of each format (shapes
 * taken from the live files) and serve them through MSW.
 */

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const LONG_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** An ET calendar date `daysAgo` days back, as "YYYY-MM-DD". */
function etDay(daysAgo: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(dayjs().subtract(daysAgo, "day").toDate());
}

function parts(day: string) {
  const [y, m, d] = day.split("-").map(Number);
  return { y, m, d };
}

/** The year the session a vote was cast in began. A vote on Jan 3 is taken to
 *  be the new session's unless it says otherwise. */
function sessionOf(v: { day: string; session?: number }): number {
  return v.session ?? sessionYears(v.day).at(-1)!;
}

type HouseVoter = { bioguideId: string; state?: string; vote: string };

function houseRollXml(rc: {
  roll: number;
  day: string;
  session?: number;
  time?: string; // 24h ET "HH:MM"
  legisNum: string;
  question: string;
  desc?: string;
  voters: HouseVoter[];
}): string {
  const { y, m, d } = parts(rc.day);
  const voters = rc.voters
    .map(
      (v) => `
    <recorded-vote>
      <legislator name-id="${v.bioguideId}" sort-field="X" unaccented-name="X" party="D" state="${v.state ?? "CA"}" role="legislator">X</legislator>
      <vote>${v.vote}</vote>
    </recorded-vote>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="utf-8"?>
<rollcall-vote>
  <vote-metadata>
    <congress>${congressForYear(sessionOf(rc)).congress}</congress>
    <session>2nd</session>
    <chamber>U.S. House of Representatives</chamber>
    <rollcall-num>${rc.roll}</rollcall-num>
    <legis-num>${rc.legisNum}</legis-num>
    <vote-question>${rc.question}</vote-question>
    <vote-type>YEA-AND-NAY</vote-type>
    <vote-result>Passed</vote-result>
    <action-date>${d}-${MONTHS[m - 1]}-${y}</action-date>
    <action-time time-etz="${rc.time ?? "14:30"}">2:30 PM</action-time>
    <vote-desc>${rc.desc ?? ""}</vote-desc>
  </vote-metadata>
  <vote-data>${voters}
  </vote-data>
</rollcall-vote>`;
}

type SenateMember = { lis: string; last: string; state: string; vote: string };

function senateVoteXml(rc: {
  n: number;
  day: string;
  question: string;
  title?: string;
  docType?: string;
  docNumber?: number;
  amendmentNumber?: string;
  amendmentTo?: string;
  members: SenateMember[];
}): string {
  const { y, m, d } = parts(rc.day);
  const { congress, session } = congressForYear(sessionOf(rc));
  const members = rc.members
    .map(
      (mem) => `
    <member>
      <last_name>${mem.last}</last_name>
      <state>${mem.state}</state>
      <vote_cast>${mem.vote}</vote_cast>
      <lis_member_id>${mem.lis}</lis_member_id>
    </member>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><roll_call_vote>
  <congress>${congress}</congress>
  <session>${session}</session>
  <vote_number>${rc.n}</vote_number>
  <vote_date>${LONG_MONTHS[m - 1]} ${d}, ${y},  12:51 PM</vote_date>
  <question>${rc.question}</question>
  <vote_title>${rc.title ?? ""}</vote_title>
  <document>
    <document_congress>${congress}</document_congress>
    <document_type>${rc.docType ?? ""}</document_type>
    <document_number>${rc.docNumber ?? ""}</document_number>
  </document>
  <amendment>
    <amendment_number>${rc.amendmentNumber ?? ""}</amendment_number>
    <amendment_to_document_number>${rc.amendmentTo ?? ""}</amendment_to_document_number>
  </amendment>
  <members>${members}
  </members>
</roll_call_vote>`;
}

function senateMenuXml(year: number, votes: { n: number; day: string }[]) {
  const items = votes
    .map(({ n, day }) => {
      const { m, d } = parts(day);
      return `<vote><vote_number>${String(n).padStart(5, "0")}</vote_number><vote_date>${String(d).padStart(2, "0")}-${MONTHS[m - 1]}</vote_date></vote>`;
    })
    .join("");
  const { congress, session } = congressForYear(year);
  return `<?xml version="1.0" encoding="UTF-8"?><vote_summary><congress>${congress}</congress><session>${session}</session><congress_year>${year}</congress_year><votes>${items}</votes></vote_summary>`;
}

function rosterXml(senators: { lis: string; bioguide: string }[]) {
  const items = senators
    .map(
      (s) =>
        `<senator lis_member_id="${s.lis}"><bioguideId>${s.bioguide}</bioguideId></senator>`,
    )
    .join("");
  return `<senators>${items}</senators>`;
}

/** The live Clerk's answer for a vote it has no file for, since Dec 29 2026.
 *  Before that it was a 200 with a one-line error document. */
const noSuchVote = () =>
  HttpResponse.text(
    "The vote file could not be read. Please try again later.",
    { status: 500 },
  );

/**
 * Serve House roll calls by number for the session they fall in. The votes
 * before a session's first one here are on file too, as quorum calls, and so
 * is the first vote of a year that's over; past its last one there's no file.
 * Returns the files requested, as "2026/314".
 */
function mockHouse(
  rolls: Parameters<typeof houseRollXml>[0][],
  noFile = noSuchVote,
): string[] {
  const requested: string[] = [];
  server.use(
    http.get("https://clerk.house.gov/evs/:year/:file", ({ params }) => {
      const year = Number(params.year);
      const n = Number(String(params.file).replace(/\D/g, ""));
      requested.push(`${year}/${n}`);
      const session = rolls.filter((r) => sessionOf(r) === year);
      const rc = session.find((r) => r.roll === n);
      if (rc) return HttpResponse.text(houseRollXml(rc));
      const newest =
        session.length > 0
          ? Math.max(...session.map((r) => r.roll))
          : year < new Date().getUTCFullYear()
            ? 1
            : 0;
      return n <= newest
        ? HttpResponse.text(
            houseRollXml({
              roll: n,
              day: `${year}-01-10`,
              legisNum: "QUORUM",
              question: "Call by States",
              voters: [],
            }),
          )
        : noFile();
    }),
  );
  return requested;
}

const SENATE_NOT_AVAILABLE =
  "https://www.senate.gov/legislative/roll-call-vote-not-available.htm";

/** The year a session began in, from a senate.gov file name such as
 *  "vote_menu_119_2.xml". */
function sessionInName(file: string): number {
  const [congress, session] = file.match(/\d+/g)!.map(Number);
  return 1789 + 2 * (congress - 1) + (session - 1);
}

/**
 * Serve senate.gov's menus, vote files and roster. A session with no votes yet
 * is answered with the latest menu there is, as the live site does. `unposted`
 * votes are listed in the menu but, like the live site before it posts a
 * vote's file, their file answers a 301 to an HTML "not available" page
 * (served too, so a client that follows the redirect gets HTML its XML parser
 * rejects).
 */
function mockSenate(
  votes: Parameters<typeof senateVoteXml>[0][],
  roster: { lis: string; bioguide: string }[],
  unposted: { n: number; day: string }[] = [],
) {
  const listed = [...votes, ...unposted];
  const latest = Math.max(...listed.map(sessionOf));
  server.use(
    http.get(
      "https://www.senate.gov/legislative/LIS/roll_call_lists/:file",
      ({ params }) => {
        const year = Math.min(sessionInName(String(params.file)), latest);
        return HttpResponse.text(
          senateMenuXml(
            year,
            listed.filter((v) => sessionOf(v) === year),
          ),
        );
      },
    ),
    http.get(
      "https://www.senate.gov/legislative/LIS/roll_call_votes/:dir/:file",
      ({ params }) => {
        const file = String(params.file);
        const n = Number(file.split("_").pop()!.replace(/\D/g, ""));
        if (unposted.some((u) => u.n === n)) {
          return new HttpResponse(null, {
            status: 301,
            headers: { Location: SENATE_NOT_AVAILABLE },
          });
        }
        const v = votes.find(
          (x) => x.n === n && sessionOf(x) === sessionInName(file),
        );
        return v
          ? HttpResponse.text(senateVoteXml(v))
          : HttpResponse.text("", { status: 404 });
      },
    ),
    http.get(SENATE_NOT_AVAILABLE, () =>
      HttpResponse.html(
        "<html><head><title>Vote Not Available</title></head><body><p>This roll call vote is not yet available.</div></body></html>",
      ),
    ),
    http.get(
      "https://www.senate.gov/legislative/LIS_MEMBER/cvc_member_data.xml",
      () => HttpResponse.text(rosterXml(roster)),
    ),
  );
}

type VoteviewVote = {
  /** The Senate's vote number in its session (Voteview's clerk_rollnumber). */
  n: number;
  /** Voteview's own per-Congress sequence number. */
  seq: number;
  day: string;
  billNumber: string;
  questionText: string;
  members: {
    bioguide?: string;
    lis?: string;
    last: string;
    state: string;
    cast: string;
  }[];
};

function voteviewIndexCsv(votes: VoteviewVote[]): string {
  const rows = votes.map((v) => {
    const { congress, session } = congressForYear(sessionOf(v));
    return `${congress},Senate,${v.seq},${v.day},${session},${v.n},1/2,1,0,${v.billNumber},Agreed to,"A bill, with commas",On the Motion,`;
  });
  return [
    "congress,chamber,rollnumber,date,session,clerk_rollnumber,majority_requirement,yea_count,nay_count,bill_number,vote_result,vote_desc,vote_question,dtl_desc",
    ...rows,
    "",
  ].join("\n");
}

function voteviewRollCallJson(v: VoteviewVote) {
  const { congress } = congressForYear(sessionOf(v));
  return {
    apitype: "Web 2019-10",
    rollcalls: [
      {
        id: `RS${congress}${String(v.seq).padStart(4, "0")}`,
        chamber: "Senate",
        congress,
        rollnumber: v.seq,
        clerk_rollnumber: v.n,
        date: v.day,
        bill_number: v.billNumber,
        question: "On the Motion",
        vote_question_text: v.questionText,
        vote_title: "",
        votes: v.members.map((m) => ({
          bioguide_id: m.bioguide ?? null,
          lis_member_id: m.lis ?? null,
          last_name: m.last,
          state_abbrev: m.state,
          cast_str: m.cast,
          vote: m.cast,
        })),
      },
    ],
  };
}

/** Serve Voteview's Senate index and per-vote JSON. Returns the ids fetched. */
function mockVoteview(votes: VoteviewVote[]): string[] {
  const fetched: string[] = [];
  server.use(
    http.get("https://voteview.com/static/data/out/rollcalls/:file", () =>
      HttpResponse.text(voteviewIndexCsv(votes)),
    ),
    http.get("https://voteview.com/api/download", ({ request }) => {
      const id = new URL(request.url).searchParams.get("rollcall_id") ?? "";
      fetched.push(id);
      const v = votes.find((x) => id.endsWith(String(x.seq).padStart(4, "0")));
      return HttpResponse.json(
        v
          ? voteviewRollCallJson(v)
          : { errormessage: "Invalid Rollcall ID specified." },
      );
    }),
  );
  return fetched;
}

/** senate.gov's answer to every server-side client since 2026-10-23. Returns
 *  a counter of the requests it refused. */
function refuseSenateGov(): { count: number } {
  const refused = { count: 0 };
  server.use(
    http.get("https://www.senate.gov/*", () => {
      refused.count++;
      return new HttpResponse("Access Denied", { status: 403 });
    }),
  );
  return refused;
}

async function cursorKeys(): Promise<string[]> {
  const rows = await getTestPrisma().ingestCursor.findMany({
    orderBy: { key: "asc" },
  });
  return rows.map((r) => r.key);
}

describe("GET /api/cron/fetch-votes", () => {
  // The middle of a session, so that "yesterday" is never in another one.
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-12-10T17:00:00Z"),
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects missing auth", async () => {
    const res = await invokeCron(GET, { auth: null });
    expect(res.status).toBe(401);
  });

  it("returns ok with no votes published and advances both chambers' cursors", async () => {
    const res = await invokeCron(GET);
    expect(res.status).toBe(200);
    expect(await getTestPrisma().representativeVote.count()).toBe(0);
    expect(await cursorKeys()).toEqual([
      "fetch-votes-house",
      "fetch-votes-senate",
    ]);
  });

  it("stores House votes for known members on bill-linked roll calls", async () => {
    const day = etDay(1);
    const [a, b] = await Promise.all([
      seedRepresentative({ bioguideId: "A000370", chamber: "representative" }),
      seedRepresentative({ bioguideId: "B000001", chamber: "representative" }),
    ]);
    const bill = await seedBill({
      billId: "senate_bill-2403-119",
      billType: "senate_bill",
    });

    mockHouse([
      {
        roll: 1,
        day,
        legisNum: "QUORUM",
        question: "Call of the House",
        voters: [{ bioguideId: a.bioguideId, vote: "Present" }],
      },
      {
        roll: 2,
        day,
        time: "19:05",
        legisNum: "S 2403",
        question: "On Motion to Suspend the Rules and Pass",
        voters: [
          { bioguideId: a.bioguideId, vote: "Yea" },
          { bioguideId: b.bioguideId, vote: "Nay" },
        ],
      },
    ]);

    const res = await invokeCron(GET);
    expect(res.status).toBe(200);

    const votes = await getTestPrisma().representativeVote.findMany({
      orderBy: { representativeId: "asc" },
    });
    // The quorum call has no bill.
    expect(votes).toHaveLength(2);
    expect(votes.map((v) => v.vote)).toEqual(["Yea", "Nay"]);
    for (const v of votes) {
      expect(v.billId).toBe(bill.id);
      expect(v.rollCallNumber).toBe(2);
      expect(v.chamber).toBe("house");
      expect(v.category).toBe("passage_suspension");
      // ET wall clock stored in UTC fields, matching GovTrack-era rows.
      expect(v.votedAt?.toISOString()).toBe(`${day}T19:05:00.000Z`);
    }
  });

  it("maps Senate LIS ids to members and links amendment votes to the amended bill", async () => {
    const day = etDay(1);
    const schumer = await seedRepresentative({
      bioguideId: "S000148",
      lastName: "Schumer",
      state: "NY",
      chamber: "senator",
    });
    // Not on the Senate's roster of sitting senators any more.
    const departed = await seedRepresentative({
      bioguideId: "G000359",
      lastName: "Graham",
      state: "SC",
      chamber: "former_senator",
    });
    serveLegislators({ historical: [LINDSEY_GRAHAM] });
    const bill = await seedBill({
      billId: "house_bill-9340-119",
      billType: "house_bill",
    });

    const members: SenateMember[] = [
      { lis: "S270", last: "Schumer", state: "NY", vote: "Nay" },
      { lis: "S293", last: "Graham", state: "SC", vote: "Yea" },
    ];
    mockSenate(
      [
        {
          n: 254,
          day,
          question: "On Cloture on the Motion to Proceed",
          docType: "H.R.",
          docNumber: 9340,
          members,
        },
        {
          n: 255,
          day,
          question: "On the Amendment",
          amendmentNumber: "S.Amdt. 12",
          amendmentTo: "H.R. 9340",
          members,
        },
        {
          n: 256,
          day,
          question: "On the Nomination",
          docType: "PN",
          docNumber: 1129,
          members,
        },
      ],
      [{ lis: "S270", bioguide: "S000148" }],
    );

    const res = await invokeCron(GET);
    expect(res.status).toBe(200);

    const votes = await getTestPrisma().representativeVote.findMany({
      orderBy: [{ rollCallNumber: "asc" }, { representativeId: "asc" }],
    });
    // Two bill-linked roll calls × two senators; the nomination is skipped.
    expect(
      votes.map((v) => [v.rollCallNumber, v.representativeId, v.category]),
    ).toEqual([
      [254, schumer.id, "cloture"],
      [254, departed.id, "cloture"],
      [255, schumer.id, "amendment"],
      [255, departed.id, "amendment"],
    ]);
    expect(new Set(votes.map((v) => v.billId))).toEqual(new Set([bill.id]));
    expect(new Set(votes.map((v) => v.chamber))).toEqual(new Set(["senate"]));
  });

  it("reads the Senate from Voteview when senate.gov refuses, without fetching non-bill votes", async () => {
    const day = etDay(1);
    const schumer = await seedRepresentative({
      bioguideId: "S000148",
      lastName: "Schumer",
      state: "NY",
      chamber: "senator",
    });
    const bill = await seedBill({
      billId: "house_bill-6644-119",
      billType: "house_bill",
    });
    const refused = refuseSenateGov();
    const member = {
      bioguide: schumer.bioguideId,
      last: "Schumer",
      state: "NY",
      cast: "Nay",
    };
    const fetched = mockVoteview([
      {
        n: 182,
        seq: 524,
        day,
        billNumber: "HR6644",
        questionText:
          "On the Motion (Motion to Concur in the House Amendment to the Senate Amendment to H.R. 6644)",
        members: [member],
      },
      {
        n: 183,
        seq: 525,
        day,
        billNumber: "PN1129",
        questionText: "On the Nomination PN1129",
        members: [member],
      },
    ]);

    const res = await invokeCron(GET);
    expect(res.status).toBe(200);

    // One refused request moves the run over: no retries, no per-vote tries.
    expect(refused.count).toBe(1);
    // The index already says the nomination has no bill, so it isn't fetched.
    expect(fetched).toEqual(["RS1190524"]);
    const votes = await getTestPrisma().representativeVote.findMany();
    expect(votes).toHaveLength(1);
    expect(votes[0]).toMatchObject({
      representativeId: schumer.id,
      billId: bill.id,
      vote: "Nay",
      rollCallNumber: 182,
      chamber: "senate",
      category: "passage",
    });
    // Voteview has the date but not the time of day.
    expect(votes[0].votedAt?.toISOString()).toBe(`${day}T00:00:00.000Z`);
    expect(await cursorKeys()).toEqual([
      "fetch-votes-house",
      "fetch-votes-senate",
    ]);
  });

  it("keeps ingesting the House while the Senate is unreachable at both sources", async () => {
    const day = etDay(1);
    const rep = await seedRepresentative({
      bioguideId: "H000321",
      chamber: "representative",
    });
    await seedBill({ billId: "house_bill-321-119" });
    mockHouse([
      {
        roll: 1,
        day,
        legisNum: "H R 321",
        question: "On Passage",
        voters: [{ bioguideId: rep.bioguideId, vote: "Yea" }],
      },
    ]);
    refuseSenateGov();
    server.use(
      http.get(
        "https://voteview.com/*",
        () => new HttpResponse(null, { status: 403 }),
      ),
    );

    const res = await invokeCron(GET);
    // A block at both sources is sustained, not backpressure: the run fails
    // and alerts (as GovTrack's bot challenge should have)…
    expect(res.status).toBe(500);
    expect((await res.json()).ok).toBe(false);
    // …but only the Senate stops. The House votes land and its cursor moves.
    expect(await getTestPrisma().representativeVote.count()).toBe(1);
    expect(await cursorKeys()).toEqual(["fetch-votes-house"]);
  });

  it("creates a bill it hasn't ingested yet through fetch-bills, then stores the votes", async () => {
    const day = etDay(1);
    const rep = await seedRepresentative({
      bioguideId: "H000123",
      chamber: "representative",
    });

    mockHouse([
      {
        roll: 1,
        day,
        legisNum: "H RES 1075",
        question: "On Agreeing to the Resolution",
        voters: [{ bioguideId: rep.bioguideId, vote: "Aye" }],
      },
    ]);
    server.use(
      http.get(
        "https://api.congress.gov/v3/bill/119/hres/1075",
        () =>
          HttpResponse.json({
            bill: {
              title: "Providing for consideration of a bill.",
              introducedDate: "2026-02-20",
              updateDate: "2026-02-26T09:06:14Z",
              latestAction: {
                actionDate: "2026-02-25",
                text: "Motion to reconsider laid on the table Agreed to without objection.",
              },
            },
          }),
        // Were it asked again and that failed, the bill would seem to have been
        // introduced on the day of its latest action.
        { once: true },
      ),
      http.get("https://api.congress.gov/v3/bill/119/hres/1075/actions", () =>
        HttpResponse.json({
          actions: [
            {
              actionDate: "2026-02-25",
              type: "Floor",
              text: "On agreeing to the resolution Agreed to by the Yeas and Nays: 215 - 209 (Roll no. 71).",
              sourceSystem: { name: "House floor actions" },
            },
            {
              actionDate: "2026-02-20",
              type: "IntroReferral",
              text: "Submitted in House",
              sourceSystem: { name: "Library of Congress" },
            },
          ],
        }),
      ),
    );

    const res = await invokeCron(GET);
    expect(res.status).toBe(200);

    const bill = await getTestPrisma().bill.findUnique({
      where: { billId: "house_resolution-1075-119" },
    });
    expect(bill).toMatchObject({
      congressNumber: 119,
      title: "Providing for consideration of a bill.",
      introducedDate: new Date("2026-02-20"),
      latestActionDate: new Date("2026-02-25"),
      congressUpdatedAt: new Date("2026-02-26T09:06:14Z"),
      // Not "introduced", which its page would show until its log was read.
      currentStatus: "passed_simpleres",
    });
    const votes = await getTestPrisma().representativeVote.findMany();
    expect(votes).toHaveLength(1);
    expect(votes[0].billId).toBe(bill?.id);
    expect(votes[0].category).toBe("passage");
  });

  it("does not clobber existing bill metadata (that belongs to fetch-bills)", async () => {
    const day = etDay(1);
    const rep = await seedRepresentative({
      bioguideId: "H000999",
      chamber: "representative",
    });
    const preexisting = await seedBill({
      billId: "house_bill-5555-119",
      title: "Authoritative Title From Fetch-Bills",
      currentStatus: "enacted",
    });
    mockHouse([
      {
        roll: 1,
        day,
        legisNum: "H R 5555",
        question: "On Passage",
        voters: [{ bioguideId: rep.bioguideId, vote: "Yea" }],
      },
    ]);

    const res = await invokeCron(GET);
    expect(res.status).toBe(200);
    const bill = await getTestPrisma().bill.findUnique({
      where: { id: preexisting.id },
    });
    expect(bill?.title).toBe("Authoritative Title From Fetch-Bills");
    expect(bill?.currentStatus).toBe("enacted");
    expect(await getTestPrisma().representativeVote.count()).toBe(1);
  });

  it("is idempotent — running twice yields the same rows", async () => {
    const day = etDay(1);
    const rep = await seedRepresentative({
      bioguideId: "H000042",
      chamber: "representative",
    });
    await seedBill({ billId: "house_bill-1-119" });
    const setup = () =>
      mockHouse([
        {
          roll: 1,
          day,
          legisNum: "H R 1",
          question: "On Passage",
          voters: [{ bioguideId: rep.bioguideId, vote: "Yea" }],
        },
      ]);

    setup();
    expect((await invokeCron(GET)).status).toBe(200);
    server.resetHandlers();
    setup();
    expect((await invokeCron(GET)).status).toBe(200);

    expect(await getTestPrisma().representativeVote.count()).toBe(1);
  });

  it("resumes the House walk just past the newest roll call already stored", async () => {
    const rep = await seedRepresentative({
      bioguideId: "H000007",
      chamber: "representative",
    });
    const bill = await seedBill({ billId: "house_bill-7-119" });
    const earlier = etDay(10);
    await getTestPrisma().representativeVote.create({
      data: {
        representativeId: rep.id,
        billId: bill.id,
        vote: "Yea",
        rollCallNumber: 7,
        chamber: "house",
        votedAt: new Date(`${earlier}T15:00:00Z`),
        category: "passage",
      },
    });

    const requested = mockHouse([
      {
        roll: 7,
        day: earlier,
        legisNum: "H R 7",
        question: "On Passage",
        voters: [{ bioguideId: rep.bioguideId, vote: "Yea" }],
      },
    ]);
    const res = await invokeCron(GET);
    expect(res.status).toBe(200);
    // Then the votes around it, to be sure that 8 is the next one.
    expect(requested).toEqual(["2026/8", "2026/7", "2026/9"]);
  });

  it("resumes from the stale pre-split cursor and advances each chamber's (outage recovery)", async () => {
    const db = getTestPrisma();
    // The shared cursor the chambers split from is 5 days stale, beyond the
    // 2-day self-heal overlap. A Senate vote cast 4 days ago must still be
    // picked up.
    await db.ingestCursor.create({
      data: {
        key: "fetch-votes",
        cursor: dayjs().subtract(5, "day").toDate(),
      },
    });
    const sen = await seedRepresentative({
      bioguideId: "S000005",
      lastName: "Stale",
      state: "WA",
      chamber: "senator",
    });
    await seedBill({ billId: "senate_bill-55-119", billType: "senate_bill" });
    mockSenate(
      [
        {
          n: 40,
          day: etDay(4),
          question: "On Passage of the Bill",
          docType: "S.",
          docNumber: 55,
          members: [{ lis: "S500", last: "Stale", state: "WA", vote: "Yea" }],
        },
      ],
      [{ lis: "S500", bioguide: sen.bioguideId }],
    );

    const res = await invokeCron(GET);
    expect(res.status).toBe(200);
    expect(await db.representativeVote.count()).toBe(1);

    for (const key of ["fetch-votes-house", "fetch-votes-senate"]) {
      const row = await db.ingestCursor.findUnique({ where: { key } });
      expect(row!.cursor.getTime()).toBeGreaterThan(
        dayjs().subtract(1, "day").valueOf(),
      );
    }
  });

  describe("a Senate vote listed before senate.gov posts its file", () => {
    async function rollCallsStored(): Promise<(number | null)[]> {
      const votes = await getTestPrisma().representativeVote.findMany({
        orderBy: { rollCallNumber: "asc" },
      });
      return votes.map((v) => v.rollCallNumber);
    }

    async function senateCursor() {
      return (await getTestPrisma().ingestCursor.findUnique({
        where: { key: "fetch-votes-senate" },
      }))!;
    }

    async function seedSenator(n: number) {
      const sen = await seedRepresentative({
        bioguideId: `S00${n}`,
        lastName: "Waiting",
        state: "ME",
        chamber: "senator",
      });
      await seedBill({
        billId: `senate_bill-${n}-119`,
        billType: "senate_bill",
      });
      return {
        roster: [{ lis: "S410", bioguide: sen.bioguideId }],
        vote: (rollCall: number, day: string) => ({
          n: rollCall,
          day,
          question: "On Passage of the Bill",
          docType: "S.",
          docNumber: n,
          members: [{ lis: "S410", last: "Waiting", state: "ME", vote: "Yea" }],
        }),
      };
    }

    it("stores the rest of the day and succeeds (the 2026-12-03 failure)", async () => {
      // Before the fix the client followed the redirect, the XML parser threw
      // on the HTML page, and the whole Senate walk failed with a 500.
      const today = etDay(0);
      const { roster, vote } = await seedSenator(300);
      mockSenate([vote(300, today)], roster, [{ n: 301, day: today }]);

      const res = await invokeCron(GET);
      expect(res.status).toBe(200);
      expect((await res.json()).ok).toBe(true);
      expect(await rollCallsStored()).toEqual([300]);
      // From senate.gov, not Voteview: the vote has its time of day.
      const stored = await getTestPrisma().representativeVote.findFirst();
      expect(stored!.votedAt?.toISOString()).toBe(`${today}T12:51:00.000Z`);
      // Held at today, which the next run re-walks.
      expect((await senateCursor()).cursor.toISOString()).toBe(
        `${today}T12:00:00.000Z`,
      );
    });

    it("holds the cursor at that day, still storing later days, and picks the vote up once it's posted", async () => {
      const db = getTestPrisma();
      // A stale cursor (an outage) starts the walk 5 days back, past the
      // 2-day overlap: only the cursor brings the held day back next run.
      await db.ingestCursor.create({
        data: {
          key: "fetch-votes-senate",
          cursor: dayjs().subtract(5, "day").toDate(),
          updatedAt: dayjs().subtract(20, "hour").toDate(),
        },
      });
      const { roster, vote } = await seedSenator(41);
      const held = etDay(4);
      mockSenate([vote(40, held), vote(42, etDay(1))], roster, [
        { n: 41, day: held },
      ]);

      expect((await invokeCron(GET)).status).toBe(200);
      expect(await rollCallsStored()).toEqual([40, 42]);
      const row = await senateCursor();
      expect(row.cursor.toISOString()).toBe(`${held}T12:00:00.000Z`);
      // The row is still written, so ingest-health's stale-cursor check sees
      // the run complete rather than paging 12h into the wait.
      expect(row.updatedAt.getTime()).toBeGreaterThan(
        dayjs().subtract(1, "minute").valueOf(),
      );

      // senate.gov posts the file: the next run reads it and moves on.
      server.resetHandlers();
      mockSenate([vote(40, held), vote(41, held), vote(42, etDay(1))], roster);
      expect((await invokeCron(GET)).status).toBe(200);
      expect(await rollCallsStored()).toEqual([40, 41, 42]);
      expect((await senateCursor()).cursor.getTime()).toBeGreaterThan(
        dayjs().subtract(1, "day").valueOf(),
      );
    });

    it("moves the cursor back to that day when it had already passed it", async () => {
      // A healthy cursor from an earlier run today: the overlap re-walks
      // yesterday, but once yesterday leaves the overlap only the cursor
      // would bring it back.
      await getTestPrisma().ingestCursor.create({
        data: {
          key: "fetch-votes-senate",
          cursor: dayjs().subtract(1, "hour").toDate(),
        },
      });
      const { roster, vote } = await seedSenator(55);
      const yesterday = etDay(1);
      mockSenate([vote(55, yesterday)], roster, [{ n: 56, day: yesterday }]);

      expect((await invokeCron(GET)).status).toBe(200);
      expect(await rollCallsStored()).toEqual([55]);
      expect((await senateCursor()).cursor.toISOString()).toBe(
        `${yesterday}T12:00:00.000Z`,
      );
    });

    it("moves on once the vote is older than the hold window", async () => {
      await getTestPrisma().ingestCursor.create({
        data: {
          key: "fetch-votes-senate",
          cursor: dayjs().subtract(10, "day").toDate(),
        },
      });
      mockSenate([], [], [{ n: 77, day: etDay(9) }]);

      expect((await invokeCron(GET)).status).toBe(200);
      expect((await senateCursor()).cursor.getTime()).toBeGreaterThan(
        dayjs().subtract(1, "day").valueOf(),
      );
    });
  });

  /** Every stored vote as "chamber number bioguideId: vote", in that order. */
  async function storedVotes(): Promise<string[]> {
    const votes = await getTestPrisma().representativeVote.findMany({
      include: { representative: true },
    });
    return votes
      .map(
        (v) =>
          `${v.chamber} ${v.rollCallNumber} ${v.representative.bioguideId}: ${v.vote}`,
      )
      .sort();
  }

  async function cursorOf(chamber: string): Promise<Date> {
    const row = await getTestPrisma().ingestCursor.findUnique({
      where: { key: `fetch-votes-${chamber}` },
    });
    return row!.cursor;
  }

  describe("a voter we hold no row for", () => {
    const member = (bioguideId: string) =>
      getTestPrisma().representative.findUnique({ where: { bioguideId } });

    const passage = (roll: number, day: string, voters: HouseVoter[]) => ({
      roll,
      day,
      legisNum: "H R 185",
      question: "On Passage",
      voters,
    });

    it("adds somebody sworn in since the roster job ran, and somebody who has left", async () => {
      await seedBill({ billId: "house_bill-185-119" });
      serveLegislators({ current: [TEDFORD], historical: [LAMALFA] });
      mockHouse([
        passage(1, etDay(1), [
          { bioguideId: "L000578", vote: "Nay" },
          { bioguideId: "T000493", vote: "Yea" },
        ]),
      ]);

      expect((await invokeCron(GET)).status).toBe(200);
      expect(await storedVotes()).toEqual([
        "house 1 L000578: Nay",
        "house 1 T000493: Yea",
      ]);
      expect(await member("T000493")).toMatchObject({
        slug: "mark-tedford",
        chamber: "representative",
        state: "OK",
        district: "1",
        phone: "202-225-2211",
        termEnd: new Date("2027-01-03"),
      });
      expect(await member("L000578")).toMatchObject({
        slug: "doug-lamalfa",
        chamber: "former_representative",
        state: "CA",
        district: "1",
        termEnd: new Date("2026-01-05"),
      });
    });

    // Both Grahams are "Graham, SC" in the Senate's files, and matching on
    // that would give Lindsey Graham's votes to his successor.
    it.each(["senate.gov", "Voteview"])(
      "tells two senators of one name and state apart (%s)",
      async (source) => {
        await seedRepresentative({
          bioguideId: "G000608",
          lastName: "Graham",
          state: "SC",
          chamber: "senator",
        });
        await seedBill({
          billId: "senate_bill-4784-119",
          billType: "senate_bill",
        });
        const downloads = serveLegislators({
          current: [DARLINE_GRAHAM],
          historical: [LINDSEY_GRAHAM],
        });
        const casts = [
          { n: 198, day: etDay(2), lis: "S293", vote: "Nay" },
          { n: 199, day: etDay(1), lis: "S293", vote: "Nay" },
          { n: 340, day: etDay(1), lis: "S441", vote: "Yea" },
        ];
        if (source === "senate.gov") {
          mockSenate(
            casts.map(({ n, day, lis, vote }) => ({
              n,
              day,
              question: "On the Cloture Motion",
              docType: "S.",
              docNumber: 4784,
              members: [{ lis, last: "Graham", state: "SC", vote }],
            })),
            [{ lis: "S441", bioguide: "G000608" }],
          );
        } else {
          refuseSenateGov();
          mockVoteview(
            casts.map(({ n, day, lis, vote }) => ({
              n,
              seq: 659 + n,
              day,
              billNumber: "S4784",
              questionText: "On the Cloture Motion S. 4784",
              members: [{ lis, last: "Graham", state: "SC", cast: vote }],
            })),
          );
        }

        expect((await invokeCron(GET)).status).toBe(200);
        expect(await storedVotes()).toEqual([
          "senate 198 G000359: Nay",
          "senate 199 G000359: Nay",
          "senate 340 G000608: Yea",
        ]);
        expect(await member("G000359")).toMatchObject({
          chamber: "former_senator",
          termEnd: new Date("2026-07-11"),
        });
        // Both days needed the files; each was downloaded once.
        expect(downloads).toEqual(["current", "historical"]);
      },
    );

    it("skips only the vote of somebody the files don't list, says who, and comes back for it", async () => {
      await seedRepresentative({
        bioguideId: "A000370",
        chamber: "representative",
      });
      await seedBill({ billId: "house_bill-185-119" });
      const day = etDay(1);
      mockHouse([
        passage(1, day, [
          { bioguideId: "A000370", vote: "Yea" },
          { bioguideId: "T000493", state: "OK", vote: "Nay" },
        ]),
      ]);
      serveLegislators({});
      const log = vi.spyOn(console, "log");

      expect((await invokeCron(GET)).status).toBe(200);
      expect(await storedVotes()).toEqual(["house 1 A000370: Yea"]);
      expect(log.mock.calls.flat().join("\n")).toMatch(/OK, T000493/);
      expect((await cursorOf("house")).toISOString()).toBe(
        `${day}T12:00:00.000Z`,
      );

      serveLegislators({ current: [TEDFORD] });
      expect((await invokeCron(GET)).status).toBe(200);
      expect(await storedVotes()).toEqual([
        "house 1 A000370: Yea",
        "house 1 T000493: Nay",
      ]);
      expect(await cursorOf("house")).toEqual(new Date());
      log.mockRestore();
    });

    it("leaves the day for the next run when the files can't be read", async () => {
      await seedBill({ billId: "house_bill-185-119" });
      mockHouse([
        passage(1, etDay(1), [{ bioguideId: "T000493", vote: "Yea" }]),
      ]);
      server.use(
        http.get(
          "https://unitedstates.github.io/congress-legislators/*",
          () => new HttpResponse(null, { status: 503 }),
        ),
      );

      const res = await invokeCron(GET);
      expect(await res.json()).toMatchObject({
        ok: true,
        upstreamPaused: true,
      });
      expect((await cursorOf("house")).toISOString()).toBe(
        `${etDay(1)}T12:00:00.000Z`,
      );
    });
  });

  it("comes back for a vote on a bill Congress.gov doesn't have yet", async () => {
    const day = etDay(1);
    await seedRepresentative({
      bioguideId: "A000370",
      chamber: "representative",
    });
    mockHouse([
      {
        roll: 1,
        day,
        legisNum: "H RES 5",
        question: "On Agreeing to the Resolution",
        voters: [{ bioguideId: "A000370", vote: "Nay" }],
      },
    ]);

    // By default Congress.gov answers 404.
    expect((await invokeCron(GET)).status).toBe(200);
    expect(await storedVotes()).toEqual([]);
    expect((await cursorOf("house")).toISOString()).toBe(
      `${day}T12:00:00.000Z`,
    );
  });

  it("stops a backfill at a bill Congress.gov fails to serve, not at one it doesn't have", async () => {
    // Passing over the day, as for a file that never appears, would leave its
    // votes out for good.
    vi.setSystemTime(new Date("2024-02-05T17:00:00Z"));
    await seedRepresentative({
      bioguideId: "A000370",
      chamber: "representative",
    });
    const votes = ["H RES 947", "H RES 957"].map((legisNum, i) => ({
      roll: i + 1,
      day: `2024-01-1${i}`,
      legisNum,
      question: "On Agreeing to the Resolution",
      voters: [{ bioguideId: "A000370", vote: "Nay" }],
    }));
    mockHouse(votes);
    const status = (number: number, code: number) =>
      http.get(`https://api.congress.gov/v3/bill/118/hres/${number}`, () =>
        HttpResponse.json({}, { status: code }),
      );
    server.use(status(947, 404), status(957, 503));

    const res = await invokeCron(GET, { search: { since: "2024-01-10" } });
    expect(await res.json()).toMatchObject({ ok: true, upstreamPaused: true });
    const stop = new Date("2024-01-11T12:00:00Z");
    expect(await cursorOf("house")).toEqual(stop);

    // It never serves some. After a day the walk goes on without this one.
    vi.setSystemTime(new Date("2024-02-06T16:00:00Z"));
    await invokeCron(GET);
    expect(await cursorOf("house")).toEqual(stop);
    vi.setSystemTime(new Date("2024-02-06T18:00:00Z"));
    expect(await (await invokeCron(GET)).json()).not.toHaveProperty(
      "upstreamPaused",
    );
    expect(await cursorOf("house")).toEqual(new Date());
  });

  it("doesn't stop at a day it has already held for a week", async () => {
    await seedRepresentative({
      bioguideId: "A000370",
      chamber: "representative",
    });
    await seedBill({ billId: "house_bill-8-119", billType: "house_bill" });
    mockHouse(
      [8, 1].map((daysAgo, i) => ({
        roll: i + 1,
        day: etDay(daysAgo),
        legisNum: ["H R 999", "H R 8"][i],
        question: "On Passage",
        voters: [{ bioguideId: "A000370", vote: "Yea" }],
      })),
    );
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/999", () =>
        HttpResponse.json({}, { status: 500 }),
      ),
    );
    // Every run of the week wrote the cursor, the last one an hour ago.
    await getTestPrisma().ingestCursor.create({
      data: {
        key: "fetch-votes-house",
        cursor: new Date(`${etDay(8)}T12:00:00Z`),
      },
    });

    const res = await invokeCron(GET);
    expect(await res.json()).not.toHaveProperty("upstreamPaused");
    expect(await storedVotes()).toHaveLength(1);
  });

  it("comes back to a backfill that stopped on its first day", async () => {
    vi.setSystemTime(new Date("2024-02-05T17:00:00Z"));
    await invokeCron(GET);
    expect(await cursorOf("house")).toEqual(new Date());

    server.use(
      http.get(
        "https://clerk.house.gov/evs/:year/:file",
        () => new HttpResponse(null, { status: 503 }),
      ),
    );
    await invokeCron(GET, { search: { since: "2024-01-10" } });
    expect(await cursorOf("house")).toEqual(new Date("2024-01-10T12:00:00Z"));
  });

  // The 119th Congress ends, and the 120th begins, at noon on Jan 3 2027.
  describe("around New Year", () => {
    /** Every stored roll call as "billId number time". */
    async function storedRollCalls(): Promise<string[]> {
      const votes = await getTestPrisma().representativeVote.findMany({
        include: { bill: true },
        orderBy: { votedAt: "asc" },
      });
      return votes.map(
        (v) =>
          `${v.bill.billId} ${v.rollCallNumber} ${v.votedAt?.toISOString().slice(0, 16)}`,
      );
    }

    /** One member, H.R. 8 of the 119th Congress and H.R. 29 of the 120th. */
    async function seed(chamber: string) {
      const member = await seedRepresentative({
        bioguideId: "S000033",
        chamber,
      });
      const bill = await seedBill({ billId: "house_bill-8-119" });
      await seedBill({ billId: "house_bill-29-120", congressNumber: 120 });
      return { member, bill };
    }

    it("reads each session of the House from its own files", async () => {
      const { member, bill } = await seed("representative");
      await getTestPrisma().representativeVote.create({
        data: {
          representativeId: member.id,
          billId: bill.id,
          vote: "Yea",
          rollCallNumber: 383,
          chamber: "house",
          votedAt: new Date("2026-12-16T18:30:00Z"),
          category: "passage",
        },
      });
      const vote = {
        question: "On Passage",
        voters: [{ bioguideId: member.bioguideId, vote: "Yea" }],
      };
      const old = { ...vote, legisNum: "H R 8", session: 2026 };
      const opening = { ...vote, legisNum: "H R 29", session: 2027 };
      const rolls = [
        { ...old, roll: 384, day: "2026-12-17" },
        { ...old, roll: 385, day: "2027-01-01" },
        { ...old, roll: 386, day: "2027-01-03", time: "10:30" },
        { ...opening, roll: 1, day: "2027-01-03", legisNum: "QUORUM" },
        { ...opening, roll: 2, day: "2027-01-03", time: "16:00" },
        { ...opening, roll: 3, day: "2027-01-04" },
      ];

      vi.setSystemTime(new Date("2027-01-05T17:00:00Z"));
      mockHouse(rolls);
      const res = await invokeCron(GET, { search: { since: "2026-12-17" } });
      expect(res.status).toBe(200);
      const stored = [
        "house_bill-8-119 383 2026-12-16T18:30",
        "house_bill-8-119 384 2026-12-17T14:30",
        "house_bill-8-119 385 2027-01-01T14:30",
        "house_bill-8-119 386 2027-01-03T10:30",
        "house_bill-29-120 2 2027-01-03T16:00",
        "house_bill-29-120 3 2027-01-04T14:30",
      ];
      expect(await storedRollCalls()).toEqual(stored);

      // The walk goes on from the new session's last roll call. Going on from
      // 386, cast in the same calendar year, would skip the session's first
      // 386.
      vi.setSystemTime(new Date("2027-01-07T17:00:00Z"));
      const requested = mockHouse([
        ...rolls,
        { ...opening, roll: 4, day: "2027-01-06" },
      ]);
      expect((await invokeCron(GET)).status).toBe(200);
      expect(requested).toEqual(["2027/4", "2027/5", "2027/4", "2027/6"]);
      expect(await storedRollCalls()).toEqual([
        ...stored,
        "house_bill-29-120 4 2027-01-06T14:30",
      ]);
    });

    it.each(["senate.gov", "Voteview"])(
      "reads each session of the Senate from its own list (%s)",
      async (source) => {
        const { member } = await seed("senator");
        const serve = (votes: { n: number; day: string; bill: number }[]) => {
          const voter = { last: "Sanders", state: "VT" };
          if (source === "senate.gov") {
            mockSenate(
              votes.map(({ n, day, bill }) => ({
                n,
                day,
                question: "On Passage of the Bill",
                docType: "H.R.",
                docNumber: bill,
                members: [{ ...voter, lis: "S313", vote: "Yea" }],
              })),
              [{ lis: "S313", bioguide: member.bioguideId }],
            );
          } else {
            refuseSenateGov();
            mockVoteview(
              votes.map(({ n, day, bill }) => ({
                n,
                seq: n,
                day,
                billNumber: `HR${bill}`,
                questionText: "On Passage of the Bill",
                members: [
                  { ...voter, bioguide: member.bioguideId, cast: "Yea" },
                ],
              })),
            );
          }
        };
        const time = source === "senate.gov" ? "12:51" : "00:00";
        const last = [
          { n: 341, day: "2026-12-31", bill: 8 },
          { n: 342, day: "2027-01-01", bill: 8 },
        ];
        const stored = [
          `house_bill-8-119 341 2026-12-31T${time}`,
          `house_bill-8-119 342 2027-01-01T${time}`,
        ];

        vi.setSystemTime(new Date("2027-01-02T17:00:00Z"));
        serve(last);
        expect((await invokeCron(GET)).status).toBe(200);
        expect(await storedRollCalls()).toEqual(stored);

        // The new session opens without a vote, and takes its first on Jan 6.
        vi.setSystemTime(new Date("2027-01-04T17:00:00Z"));
        expect((await invokeCron(GET)).status).toBe(200);
        expect(await storedRollCalls()).toEqual(stored);

        vi.setSystemTime(new Date("2027-01-07T17:00:00Z"));
        serve([...last, { n: 1, day: "2027-01-06", bill: 29 }]);
        expect((await invokeCron(GET)).status).toBe(200);
        expect(await storedRollCalls()).toEqual([
          ...stored,
          `house_bill-29-120 1 2027-01-06T${time}`,
        ]);
      },
    );

    it("doesn't start on the votes of an earlier year than the backfill asks for", async () => {
      vi.setSystemTime(new Date("2024-01-05T17:00:00Z"));
      const requested = mockHouse([]);
      const res = await invokeCron(GET, { search: { since: "2024-01-01" } });
      expect(res.status).toBe(200);
      expect(requested).toEqual(["2024/1", "2023/1", "2024/2"]);
    });
  });

  describe("a roll call that is already stored", () => {
    /** Postgres gives a row a new xmin each time it's written. */
    const rowVersions = () =>
      getTestPrisma()
        .$queryRaw`SELECT id, xmin::text FROM "RepresentativeVote" ORDER BY id`;

    it("is filled in and corrected by a backfill, once", async () => {
      // The House passed H.R. 8281 by 221–198 on July 10 2024 (roll 345). The
      // first load kept 111 of its votes, none of them "Aye", dated four hours
      // late, and never the votes of anybody who left that January.
      const db = getTestPrisma();
      const adams = await seedRepresentative({
        bioguideId: "A000370",
        chamber: "representative",
      });
      const bonamici = await seedRepresentative({
        bioguideId: "B001278",
        chamber: "representative",
      });
      await seedRepresentative({
        bioguideId: "A000055",
        chamber: "representative",
      });
      const bill = await seedBill({
        billId: "house_bill-8281-118",
        congressNumber: 118,
      });
      const partial = {
        billId: bill.id,
        rollCallNumber: 345,
        chamber: "house",
        votedAt: new Date("2024-07-10T21:22:00Z"),
        category: "passage",
      };
      await db.representativeVote.createMany({
        data: [
          { ...partial, representativeId: adams.id, vote: "No" },
          // She voted "No". A wrong vote gets corrected too.
          { ...partial, representativeId: bonamici.id, vote: "Not Voting" },
        ],
      });
      serveLegislators({
        historical: [
          LAMALFA,
          legislator({
            bioguide: "B001311",
            first: "Dan",
            last: "Bishop",
            type: "rep",
            state: "NC",
            district: 8,
            start: "2023-01-03",
            end: "2025-01-03",
          }),
        ],
      });
      mockHouse([
        {
          roll: 345,
          day: "2024-07-10",
          time: "17:22",
          legisNum: "H R 8281",
          question: "On Passage",
          voters: [
            { bioguideId: "A000370", vote: "No" },
            { bioguideId: "A000055", vote: "Aye" },
            { bioguideId: "B001278", vote: "No" },
            { bioguideId: "B001311", vote: "Aye" },
            { bioguideId: "L000578", vote: "Aye" },
          ],
        },
      ]);
      // The roll call before it, so that the walk starts here.
      await db.representativeVote.create({
        data: {
          ...partial,
          representativeId: adams.id,
          vote: "No",
          rollCallNumber: 344,
          votedAt: new Date("2024-07-09T18:00:00Z"),
        },
      });

      // A backfill walks to today; a nearby one keeps the test short.
      vi.setSystemTime(new Date("2024-07-12T17:00:00Z"));
      const backfill = { search: { since: "2024-07-10" } };
      expect((await invokeCron(GET, backfill)).status).toBe(200);
      expect(await storedVotes()).toEqual([
        "house 344 A000370: No",
        "house 345 A000055: Aye",
        "house 345 A000370: No",
        "house 345 B001278: No",
        "house 345 B001311: Aye",
        "house 345 L000578: Aye",
      ]);
      const rows = await db.representativeVote.findMany({
        where: { rollCallNumber: 345 },
      });
      expect(new Set(rows.map((v) => v.votedAt?.toISOString()))).toEqual(
        new Set(["2024-07-10T17:22:00.000Z"]),
      );

      // Bytes sent to the database count against a small free allowance.
      const before = await rowVersions();
      expect((await invokeCron(GET, backfill)).status).toBe(200);
      expect(await rowVersions()).toEqual(before);
    });

    it("keeps the time senate.gov gave it when Voteview, which has only the day, is read later", async () => {
      const day = etDay(1);
      for (const bioguideId of ["S000033", "S000148"]) {
        await seedRepresentative({ bioguideId, chamber: "senator" });
      }
      await seedBill({
        billId: "senate_bill-4784-119",
        billType: "senate_bill",
      });
      const vote = { last: "Any", state: "NY", vote: "Yea" };
      mockSenate(
        [
          {
            n: 340,
            day,
            question: "On the Cloture Motion",
            docType: "S.",
            docNumber: 4784,
            members: [{ ...vote, lis: "S313" }],
          },
        ],
        [{ lis: "S313", bioguide: "S000033" }],
      );
      expect((await invokeCron(GET)).status).toBe(200);

      refuseSenateGov();
      mockVoteview([
        {
          n: 340,
          seq: 999,
          day,
          billNumber: "S4784",
          questionText: "On the Cloture Motion S. 4784",
          members: ["S000033", "S000148"].map((bioguide) => ({
            bioguide,
            last: "Any",
            state: "NY",
            cast: "Yea",
          })),
        },
      ]);
      expect((await invokeCron(GET)).status).toBe(200);

      const rows = await getTestPrisma().representativeVote.findMany();
      expect(rows.map((v) => v.votedAt?.toISOString())).toEqual([
        `${day}T12:51:00.000Z`,
        `${day}T12:51:00.000Z`,
      ]);
    });

    it("isn't overwritten by the other chamber's of the same number on the same bill", async () => {
      // Both chambers have reached the same number on a bill twice in the
      // 119th Congress. The table holds one vote per member, bill and number,
      // so somebody who moved between them can have only one of the two.
      const db = getTestPrisma();
      const [hern, sanders] = await Promise.all([
        seedRepresentative({ bioguideId: "H001082", chamber: "senator" }),
        seedRepresentative({ bioguideId: "S000033", chamber: "senator" }),
      ]);
      const bill = await seedBill({ billId: "house_bill-6938-119" });
      const inTheHouse = await db.representativeVote.create({
        data: {
          representativeId: hern.id,
          billId: bill.id,
          vote: "Yea",
          rollCallNumber: 7,
          chamber: "house",
          votedAt: new Date("2026-01-08T16:40:00Z"),
          category: "passage",
        },
      });
      mockSenate(
        [
          {
            n: 7,
            day: etDay(1),
            question: "On the Cloture Motion",
            docType: "H.R.",
            docNumber: 6938,
            members: [
              { lis: "S442", last: "Hern", state: "OK", vote: "Nay" },
              { lis: "S313", last: "Sanders", state: "VT", vote: "Nay" },
            ],
          },
        ],
        [
          { lis: HERN.id.lis!, bioguide: hern.bioguideId },
          { lis: "S313", bioguide: sanders.bioguideId },
        ],
      );

      expect((await invokeCron(GET)).status).toBe(200);
      expect(await storedVotes()).toEqual([
        "house 7 H001082: Yea",
        "senate 7 S000033: Nay",
      ]);
      expect(
        await db.representativeVote.findUnique({
          where: { id: inTheHouse.id },
        }),
      ).toEqual(inTheHouse);
    });
  });

  it("stops quietly on a transient upstream outage, leaving that chamber's cursor for the watchdog", async () => {
    // 5xx / timeouts are non-paging: 200 with upstreamPaused, and the House
    // cursor does NOT advance, so ingest-health pages if it stays stuck for
    // 12h. The Senate, a different source, carries on.
    server.use(
      http.get(
        "https://clerk.house.gov/evs/:year/:file",
        () => new HttpResponse(null, { status: 503 }),
      ),
    );

    const res = await invokeCron(GET);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.upstreamPaused).toBe(true);
    expect(await cursorKeys()).toEqual(["fetch-votes-senate"]);
  });

  describe("a number the Clerk has no file for", () => {
    const vote = (roll: number, day: string) => ({
      roll,
      day,
      legisNum: "H R 9",
      question: "On Passage",
      voters: [{ bioguideId: "H000009", vote: "Yea" }],
    });

    // Only the first may be a passing fault. The others fail the run when they
    // turn up where a vote should be.
    const answers: [string, () => HttpResponse<string>][] = [
      ['a 500, "could not be read" (since Dec 29 2026)', noSuchVote],
      [
        "an error document (before that)",
        () =>
          HttpResponse.text(
            '<xml>Error sanitizing file "roll315.xml". Please try again.</xml>',
          ),
      ],
      ["a 404", () => HttpResponse.text("", { status: 404 })],
    ];

    async function storedRolls() {
      const votes = await getTestPrisma().representativeVote.findMany({
        orderBy: { rollCallNumber: "asc" },
      });
      return votes.map((v) => v.rollCallNumber);
    }

    beforeEach(async () => {
      await seedRepresentative({
        bioguideId: "H000009",
        chamber: "representative",
      });
      await seedBill({ billId: "house_bill-9-119" });
    });

    it.each(answers)("ends the list: %s", async (_, noFile) => {
      mockHouse([vote(1, etDay(1)), vote(2, etDay(0))], noFile);

      const body = await (await invokeCron(GET)).json();
      expect(body.ok).toBe(true);
      expect(body.upstreamPaused).toBeUndefined();
      expect(await storedRolls()).toEqual([1, 2]);
      expect(await cursorKeys()).toContain("fetch-votes-house");
    });

    it.each(answers)(
      "stops the House when newer votes are on file: %s",
      async (_, noFile) => {
        mockHouse(
          [vote(1, etDay(1)), vote(2, etDay(1)), vote(3, etDay(0))],
          noFile,
        );
        server.use(
          http.get("https://clerk.house.gov/evs/2026/roll002.xml", noFile),
        );

        const body = await (await invokeCron(GET)).json();
        expect(body.ok).toBe(noFile === noSuchVote);
        expect(await storedRolls()).toEqual([1]);
        const { cursor } = await getTestPrisma().ingestCursor.findUniqueOrThrow(
          {
            where: { key: "fetch-votes-house" },
          },
        );
        expect(cursor.toISOString().slice(0, 10)).toBe(etDay(1));
      },
    );

    it.each(answers)(
      "stops the House when there's no file for any vote: %s",
      async (_, noFile) => {
        server.use(http.get("https://clerk.house.gov/evs/*", noFile));

        const body = await (await invokeCron(GET)).json();
        expect(body.ok).toBe(noFile === noSuchVote);
        expect(await cursorKeys()).toEqual(["fetch-votes-senate"]);
      },
    );

    it("stops the House at two in a row when we hold a later vote", async () => {
      mockHouse([1, 2, 3].map((roll) => vote(roll, etDay(1))));
      await invokeCron(GET);
      expect(await storedRolls()).toEqual([1, 2, 3]);

      server.use(
        ...["roll002.xml", "roll003.xml"].map((file) =>
          http.get(`https://clerk.house.gov/evs/2026/${file}`, noSuchVote),
        ),
      );
      const body = await (await invokeCron(GET)).json();
      expect(body.upstreamPaused).toBe(true);
    });

    it.each([
      { times: "once", options: { once: true }, paused: undefined },
      { times: "every time", options: {}, paused: true },
    ])(
      "asks again when the number after it fails, here $times",
      async ({ options, paused }) => {
        mockHouse([vote(1, etDay(1))]);
        server.use(
          http.get(
            "https://clerk.house.gov/evs/2026/roll003.xml",
            () => HttpResponse.text("", { status: 503 }),
            options,
          ),
        );

        const body = await (await invokeCron(GET)).json();
        expect(body.ok).toBe(true);
        expect(body.upstreamPaused).toBe(paused);
      },
    );

    it("stops the House when the answer is a new one, and stores what it read", async () => {
      mockHouse([vote(1, etDay(1)), vote(2, etDay(0))], () =>
        HttpResponse.text("", { status: 403 }),
      );

      expect((await invokeCron(GET)).status).toBe(500);
      expect(await storedRolls()).toEqual([1, 2]);
    });
  });

  it("still returns 500 on a non-transient failure (systemic failure is not laundered into ok)", async () => {
    // A 403 from the Clerk (no fallback source) is a sustained block, not
    // backpressure, so it must fail the run and alert.
    server.use(
      http.get(
        "https://clerk.house.gov/evs/:year/:file",
        () => new HttpResponse(null, { status: 403 }),
      ),
    );

    const res = await invokeCron(GET);
    expect(res.status).toBe(500);
    expect((await res.json()).ok).toBe(false);
  });

  it("accepts ?since=YYYY-MM-DD and rejects a malformed value", async () => {
    const bad = await invokeCron(GET, { search: { since: "06-2026" } });
    expect(bad.status).toBe(400);

    const good = await invokeCron(GET, { search: { since: etDay(1) } });
    expect(good.status).toBe(200);
  });
});
