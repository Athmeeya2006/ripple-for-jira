import { invoke } from '@forge/bridge';

/** Call a resolver. Resolvers return { ok, data } or { ok: false, error }. */
export async function call(name, payload = {}) {
  let res;
  try {
    res = await invoke(name, payload);
  } catch (e) {
    throw Object.assign(new Error('We could not reach Ripple. Check your connection and try again.'), { status: 0, cause: e });
  }
  if (res && res.ok) return res.data;
  const err = res?.error || {};
  throw Object.assign(new Error(err.message || 'Something went wrong.'), { status: err.status || 500 });
}
