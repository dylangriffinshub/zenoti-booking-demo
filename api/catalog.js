const { bucket, cache } = require("./_lib/middleware");
const vendor = require("./_lib/vendor");

/**
 * Catalog read: locations and services.
 *
 * Catalog data barely changes, so it caches for an hour. On a cold start this
 * spends two vendor calls; every guest after that spends none.
 */
module.exports = async (req, res) => {
  const started = Date.now();

  const { value: centers, cached: centersCached } = await cache.readThrough(
    "catalog:centers",
    60 * 60 * 1000,
    async () => {
      await bucket.take();
      return vendor.listCenters();
    }
  );

  const { value: services, cached: servicesCached } = await cache.readThrough(
    "catalog:services",
    60 * 60 * 1000,
    async () => {
      await bucket.take();
      return vendor.listServices();
    }
  );

  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      centers,
      services,
      meta: {
        servedFromCache: centersCached && servicesCached,
        elapsedMs: Date.now() - started,
        rateLimit: bucket.stats(),
        cache: cache.stats()
      }
    })
  );
};
