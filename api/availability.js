const { bucket, cache, boundedMap } = require("./_lib/middleware");
const vendor = require("./_lib/vendor");

const SLOT_TTL_MS = 60 * 1000;
const CONCURRENCY = 4;

/**
 * Availability across every location for one service and date.
 *
 * The cost model is the point. Against Zenoti there is no cross-center
 * availability endpoint, so each location costs a booking create plus a slots
 * read. Ten locations is 20 upstream calls if run naively, and the account
 * ceiling in this scenario is 60 per minute shared with everything else.
 *
 * So: per-location results cache, the fan-out is bounded, concurrent misses
 * for the same key collapse into one call, and a warm search costs zero.
 */
module.exports = async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const serviceId = url.searchParams.get("serviceId") || "svc-signature";
  const date = url.searchParams.get("date") || "2026-09-01";

  const started = Date.now();
  const before = bucket.stats().granted;

  const centers = vendor.CENTERS;

  const rows = await boundedMap(centers, CONCURRENCY, async center => {
    const key = `slots:${center.id}:${serviceId}:${date}`;

    const { value, cached } = await cache.readThrough(key, SLOT_TTL_MS, async () => {
      // Two vendor calls per location: create the booking, then read slots.
      await bucket.take();
      const booking = await vendor.createBooking({
        centerId: center.id,
        serviceId,
        date
      });

      await bucket.take();
      return vendor.getSlots({
        bookingId: booking.id,
        centerId: center.id,
        serviceId,
        date
      });
    });

    return { center, slots: value, cached };
  });

  // One failing location degrades its own row, never the whole search.
  const locations = rows.map((row, index) => {
    if (!row.ok) {
      return {
        centerId: centers[index].id,
        name: centers[index].name,
        city: centers[index].city,
        slots: [],
        error: row.error
      };
    }

    return {
      centerId: row.value.center.id,
      name: row.value.center.name,
      city: row.value.center.city,
      cached: row.value.cached,
      slots: row.value.slots.map(s => s.time)
    };
  });

  const withAvailability = locations.filter(l => l.slots.length > 0);
  const nextAvailable = withAvailability
    .map(l => ({ name: l.name, city: l.city, time: l.slots[0], centerId: l.centerId }))
    .sort((a, b) => a.time.localeCompare(b.time))[0];

  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      date,
      serviceId,
      locations,
      nextAvailable: nextAvailable || null,
      meta: {
        locationsSearched: centers.length,
        vendorCallsThisRequest: bucket.stats().granted - before,
        vendorCallsIfUnbounded: centers.length * 2,
        concurrency: CONCURRENCY,
        elapsedMs: Date.now() - started,
        rateLimit: bucket.stats(),
        cache: cache.stats()
      }
    })
  );
};
