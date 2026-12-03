const bearer = /^[A-Za-z0-9_.-]{1,8192}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A source-native membership check, not a central grant or employee binding.
export class NativeEntryError extends Error {
  constructor(status) {
    super(status === 401 ? 'sign_in_required' : status === 403 ? 'forbidden' : 'source_unavailable');
    this.status = status;
  }
}

export async function readNativeEntry({ token, rpc } = {}) {
  if (typeof token !== 'string' || !bearer.test(token)) throw new NativeEntryError(401);
  if (typeof rpc !== 'function') throw new NativeEntryError(503);
  let profile;
  try { profile = await rpc(token, 'profile'); }
  catch (error) { throw new NativeEntryError(error?.status === 401 ? 401 : error?.status === 403 ? 403 : 503); }
  if (!profile || typeof profile.user_id !== 'string' || !uuid.test(profile.user_id)) throw new NativeEntryError(503);
  return { subjectId: profile.user_id.toLowerCase() };
}
