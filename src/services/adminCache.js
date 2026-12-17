const adminActivitiesInFlight = new Map();
const adminActivitiesCache = new Map();
export const ADMIN_ACTIVITIES_CACHE_TTL_MS = 4000;

let lastAuthUid = null;

export const syncAdminCacheAuthUid = (nextUid = null) => {
  const normalized = nextUid || null;
  if (normalized !== lastAuthUid) {
    adminActivitiesCache.clear();
    adminActivitiesInFlight.clear();
    lastAuthUid = normalized;
  }
};

export const getCachedAdminActivities = (adminUid) => {
  if (!adminUid) return null;
  if (lastAuthUid && lastAuthUid !== adminUid) {
    adminActivitiesCache.clear();
    adminActivitiesInFlight.clear();
    return null;
  }
  const entry = adminActivitiesCache.get(adminUid);
  if (!entry) return null;
  if (Date.now() - entry.ts >= ADMIN_ACTIVITIES_CACHE_TTL_MS) {
    adminActivitiesCache.delete(adminUid);
    return null;
  }
  return entry.data;
};

export const setCachedAdminActivities = (adminUid, data) => {
  if (!adminUid) return;
  adminActivitiesCache.set(adminUid, { ts: Date.now(), data });
};

export const getInFlightAdminActivities = (adminUid) => {
  if (!adminUid) return null;
  return adminActivitiesInFlight.get(adminUid) || null;
};

export const setInFlightAdminActivities = (adminUid, promise) => {
  if (!adminUid || !promise) return;
  adminActivitiesInFlight.set(adminUid, promise);
};

export const deleteInFlightAdminActivities = (adminUid) => {
  if (!adminUid) return;
  adminActivitiesInFlight.delete(adminUid);
};

/**
 * Invalidates cached admin activities for a specific user (or all users if omitted).
 */
export const invalidateAdminActivitiesCache = (adminUid = null) => {
  if (adminUid) {
    adminActivitiesCache.delete(adminUid);
    adminActivitiesInFlight.delete(adminUid);
  } else {
    adminActivitiesCache.clear();
    adminActivitiesInFlight.clear();
  }
};
