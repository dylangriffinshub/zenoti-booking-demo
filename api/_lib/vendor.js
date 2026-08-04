/**
 * Vendor simulator standing in for the Zenoti REST API.
 *
 * Why a simulator: Zenoti API keys are per-account and cannot be published,
 * so a public demo cannot call the real thing. This mirrors the parts of
 * Zenoti's model that actually shape an integration:
 *
 *  - centers (locations) are separate, and every call is scoped to one
 *  - there is no cross-center availability endpoint: slots only exist once a
 *    booking has been created against a single center, so availability is a
 *    two-call sequence per location
 *  - slots go stale between read and reserve, and reserve is the only source
 *    of truth
 *  - the account has one shared rate limit
 *
 * Swapping this for the real client means replacing these functions with
 * HTTP calls. Nothing in the middleware layer changes.
 */

const CENTERS = [
  { id: "ctr-nyc-flatiron", name: "Flatiron", city: "New York", tz: "America/New_York" },
  { id: "ctr-nyc-uws", name: "Upper West Side", city: "New York", tz: "America/New_York" },
  { id: "ctr-nyc-soho", name: "SoHo", city: "New York", tz: "America/New_York" },
  { id: "ctr-nyc-midtown", name: "Midtown", city: "New York", tz: "America/New_York" },
  { id: "ctr-nyc-brooklyn", name: "Brooklyn Heights", city: "New York", tz: "America/New_York" },
  { id: "ctr-dc-logan", name: "Logan Circle", city: "Washington DC", tz: "America/New_York" },
  { id: "ctr-dc-georgetown", name: "Georgetown", city: "Washington DC", tz: "America/New_York" },
  { id: "ctr-dc-dupont", name: "Dupont Circle", city: "Washington DC", tz: "America/New_York" },
  { id: "ctr-mia-brickell", name: "Brickell", city: "Miami", tz: "America/New_York" },
  { id: "ctr-mia-wynwood", name: "Wynwood", city: "Miami", tz: "America/New_York" }
];

const SERVICES = [
  { id: "svc-signature", name: "Signature Facial", duration: 50, price: 155 },
  { id: "svc-deep-clean", name: "Deep Cleansing Facial", duration: 60, price: 185 },
  { id: "svc-hydrafacial", name: "HydraFacial", duration: 45, price: 225 },
  { id: "svc-microneedle", name: "Microneedling", duration: 75, price: 350 },
  { id: "svc-peel", name: "Chemical Peel", duration: 40, price: 165 }
];

/** Deterministic pseudo-random so the demo is reproducible. */
function seeded(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000) / 1000;
}

/** Simulated network latency, so caching shows a visible difference. */
const latency = (ms = 120) => new Promise(r => setTimeout(r, ms));

/** Slots reserved during this process's lifetime. */
const reserved = new Set();

async function listCenters() {
  await latency(90);
  return CENTERS;
}

async function listServices() {
  await latency(90);
  return SERVICES;
}

/**
 * Zenoti's two-step availability: create a booking against one center, then
 * read that booking's slots. Counted as two upstream calls because that is
 * what it costs against the real API.
 */
async function createBooking({ centerId, serviceId, date }) {
  await latency(110);
  return { id: `bkg-${centerId}-${serviceId}-${date}` };
}

async function getSlots({ bookingId, centerId, serviceId, date }) {
  await latency(110);

  const base = seeded(`${centerId}|${serviceId}|${date}`);

  // A couple of locations are deliberately busy, so the merged view is not
  // uniform and "next available" means something.
  const density = base > 0.75 ? 0.25 : base > 0.4 ? 0.6 : 0.85;

  const slots = [];
  for (let hour = 9; hour <= 18; hour++) {
    for (const minute of [0, 30]) {
      const key = `${centerId}|${date}|${hour}:${minute}`;
      if (seeded(key) > density) continue;
      if (reserved.has(key)) continue;
      slots.push({
        time: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
        key
      });
    }
  }

  return slots;
}

/**
 * Reserve is the source of truth. A cached slot is only a hint, and this is
 * where staleness surfaces: another guest may have taken the slot since the
 * availability read.
 */
async function reserveSlot({ centerId, date, time }) {
  await latency(130);

  const [hour, minute] = time.split(":").map(Number);
  const key = `${centerId}|${date}|${hour}:${minute}`;

  if (reserved.has(key)) {
    const error = new Error("That time was just taken.");
    error.code = "SLOT_TAKEN";
    throw error;
  }

  reserved.add(key);
  return { confirmationId: `apt-${Math.random().toString(36).slice(2, 9)}`, key };
}

/**
 * Hosted payment session.
 *
 * The real integration returns a Zenoti-hosted URL and the guest enters card
 * details there. Card data never crosses this origin, which is what keeps the
 * merchant in SAQ A rather than SAQ A-EP. No endpoint in this demo accepts a
 * card number, by design.
 */
async function createHostedPaymentSession({ invoiceId, amount }) {
  await latency(100);
  return {
    invoiceId,
    amount,
    redirectUrl: `https://payments.example-vendor.com/hosted/${invoiceId}`,
    scope: "SAQ A: card entry happens on the vendor origin, not this one"
  };
}

module.exports = {
  CENTERS,
  SERVICES,
  listCenters,
  listServices,
  createBooking,
  getSlots,
  reserveSlot,
  createHostedPaymentSession,
  reserved
};
