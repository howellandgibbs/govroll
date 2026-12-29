const BILL_TYPE_MAP: Record<string, string> = {
  house_bill: "hr",
  senate_bill: "s",
  house_concurrent_resolution: "hconres",
  house_joint_resolution: "hjres",
  house_resolution: "hres",
  senate_concurrent_resolution: "sconres",
  senate_joint_resolution: "sjres",
  senate_resolution: "sres",
};

/** Every type we store, as Congress.gov's addresses name it: "hr", "s", … */
export const API_BILL_TYPES = Object.values(BILL_TYPE_MAP);

const TYPE_FROM_API = new Map(
  Object.entries(BILL_TYPE_MAP).map(([ours, api]) => [api, ours]),
);

/**
 * The billId of a bill as Congress.gov's lists name it: "HR", "3684" and 117
 * give "house_bill-3684-117". Null for a type we don't store.
 */
export function toBillId(
  apiBillType: string,
  number: string | number,
  congress: number,
): string | null {
  const ours = TYPE_FROM_API.get(apiBillType.toLowerCase());
  return ours ? `${ours}-${number}-${congress}` : null;
}

/**
 * Parses a billId like "house_bill-30-119" into components for the Congress.gov API.
 */
export function parseBillId(billId: string): {
  congress: number | null;
  apiBillType: string | null;
  billNumber: number | null;
} {
  try {
    const parts = billId.split("-");
    if (parts.length < 3) {
      return { congress: null, apiBillType: null, billNumber: null };
    }

    const [billTypeRaw, numberRaw, congressRaw] = parts;
    const apiBillType = BILL_TYPE_MAP[billTypeRaw] || null;
    const billNumber = parseInt(numberRaw, 10) || null;
    const congress = parseInt(congressRaw, 10) || null;

    return { congress, apiBillType, billNumber };
  } catch {
    return { congress: null, apiBillType: null, billNumber: null };
  }
}
