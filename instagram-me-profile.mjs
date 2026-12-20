// Instagram Login GET /me can return a flat object or a Graph API data[] wrapper.
// Normalize both shapes before reading user_id, username, or the app-scoped id.

function firstObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

export function unwrapInstagramMePayload(payload = {}) {
  const source = firstObject(payload) || {};
  const nested = Array.isArray(source.data) ? firstObject(source.data[0]) : firstObject(source.data);
  const row = nested || source;
  const id = String(row.id || source.id || "").trim();
  const userId = String(row.user_id || row.userId || source.user_id || source.userId || "").trim();
  const username = String(row.username || source.username || "").trim();
  return {
    ...row,
    ...(id ? { id } : {}),
    ...(userId ? { user_id: userId, userId } : {}),
    ...(username ? { username } : {})
  };
}

export function instagramMeUserId(payload = {}) {
  return String(unwrapInstagramMePayload(payload).user_id || "").trim();
}

export function instagramMeUsername(payload = {}) {
  return String(unwrapInstagramMePayload(payload).username || "").trim();
}

export function instagramMeAppScopedId(payload = {}) {
  const profile = unwrapInstagramMePayload(payload);
  return String(profile.id || profile.user_id || "").trim();
}
