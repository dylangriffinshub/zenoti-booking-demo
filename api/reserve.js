const { bucket, cache } = require("./_lib/middleware");
const vendor = require("./_lib/vendor");

/**
 * Reserve a slot, then open a hosted payment session.
 *
 * This is where cache staleness surfaces. A cached slot is a hint; reserve is
 * the source of truth. When it fails because another guest took the time, the
 * fix is not a generic error:
 *
 *   1. invalidate that location's slot cache immediately
 *   2. re-read availability so the guest sees a fresh list
 *   3. return a specific message plus the next open times
 *
 * Without step 1 the guest retries against the same stale cache and fails
 * again, which is the exact bug I hit on a Mindbody flow in production.
 */
module.exports = async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const centerId = url.searchParams.get("centerId");
  const serviceId = url.searchParams.get("serviceId") || "svc-signature";
  const date = url.searchParams.get("date") || "2026-09-01";
  const time = url.searchParams.get("time");

  res.setHeader("content-type", "application/json");

  if (!centerId || !time) {
    res.statusCode = 400;
    res.end(JSON.stringify({ error: "centerId and time are required" }));
    return;
  }

  const cacheKey = `slots:${centerId}:${serviceId}:${date}`;

  try {
    await bucket.take();
    const reservation = await vendor.reserveSlot({ centerId, date, time });

    // The slot is gone now, so the cached view for this location is stale.
    cache.invalidate(cacheKey);

    // Booking is held. Card entry happens on the vendor's hosted page, so no
    // card data reaches this origin: SAQ A rather than SAQ A-EP.
    await bucket.take();
    const payment = await vendor.createHostedPaymentSession({
      invoiceId: reservation.confirmationId,
      amount: 155
    });

    res.end(
      JSON.stringify({
        status: "reserved",
        confirmationId: reservation.confirmationId,
        payment,
        meta: { rateLimit: bucket.stats() }
      })
    );
  } catch (error) {
    if (error.code === "SLOT_TAKEN") {
      // Step 1: drop the stale entry before re-reading.
      cache.invalidate(cacheKey);

      await bucket.take();
      const booking = await vendor.createBooking({ centerId, serviceId, date });
      await bucket.take();
      const fresh = await vendor.getSlots({
        bookingId: booking.id,
        centerId,
        serviceId,
        date
      });

      cache.set(cacheKey, fresh, 60 * 1000);

      res.statusCode = 409;
      res.end(
        JSON.stringify({
          status: "slot_taken",
          message: "That time was just taken. Here are the next available times.",
          alternatives: fresh.slice(0, 3).map(s => s.time),
          meta: { rateLimit: bucket.stats() }
        })
      );
      return;
    }

    res.statusCode = 502;
    res.end(JSON.stringify({ status: "error", message: error.message }));
  }
};
