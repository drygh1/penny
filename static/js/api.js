// Talking to Penny's JSON API (app/routes).

export async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json" },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) location.replace("/login");  // on a phone whose sign-in ran out
  if (!res.ok) throw new Error(data.detail || `Request failed (${res.status})`);
  return data;
}
