// A fake GitHub contents API for the worker tests, put in place of globalThis.fetch: nothing leaves the process.
// files is { name: data }. Each file has a sha that changes with every write, as GitHub's does, and an ETag from it:
// a read that sends the file's ETag as If-None-Match is answered 304 with no body.
const CONTENTS = 'https://api.github.com/repos/castawaypirate/grind_grid/contents/';

export function fakeGitHub(files = {}) {
  const gh = {
    files: {}, commits: [], requests: [], seq: 0,
    // Runs once, between the worker's read of a file and its write: to make another save land in that gap.
    beforePut: null,
    // Answers every request instead, when set: (url, options) => Response, or throws.
    override: null
  };
  gh.put = (file, data) => {
    gh.files[file] = { text: JSON.stringify(data, null, 2) + '\n', sha: 'sha' + (++gh.seq) };
  };
  gh.data = file => gh.files[file] && JSON.parse(gh.files[file].text);
  for (const [file, data] of Object.entries(files)) gh.put(file, data);

  globalThis.fetch = async (url, options = {}) => {
    const method = options.method || 'GET';
    gh.requests.push({ method, url, headers: options.headers || {}, body: options.body });
    if (gh.override) return gh.override(url, options);
    if (!url.startsWith(CONTENTS)) throw new Error('unexpected request ' + method + ' ' + url);
    const file = url.slice(CONTENTS.length).split('?')[0];

    if (method === 'GET') {
      const f = gh.files[file];
      if (!f) return new Response('{"message":"Not Found"}', { status: 404 });
      const etag = 'W/"' + f.sha + '"';
      if (options.headers?.['If-None-Match'] === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
      // GitHub wraps the base64 at 60 characters.
      const content = Buffer.from(f.text).toString('base64').replace(/(.{60})/g, '$1\n');
      return Response.json({ content, sha: f.sha }, { headers: { ETag: etag } });
    }
    if (method === 'PUT') {
      if (gh.beforePut) {
        const run = gh.beforePut;
        gh.beforePut = null;
        await run(file);
      }
      const body = JSON.parse(options.body);
      const f = gh.files[file];
      // A write must name the sha it read; creating a file must name none.
      if (f ? body.sha !== f.sha : body.sha !== undefined) return new Response('{}', { status: f ? 409 : 422 });
      gh.files[file] = { text: Buffer.from(body.content, 'base64').toString(), sha: 'sha' + (++gh.seq) };
      gh.commits.push({ file, message: body.message, branch: body.branch });
      return Response.json({ content: { sha: gh.files[file].sha } });
    }
    throw new Error('unexpected method ' + method);
  };
  return gh;
}

// A fake Workers KV namespace (the GITHUB_CACHE binding): get(key, 'json') and put(key, text).
export function fakeKV(entries = {}) {
  const kv = { store: new Map(Object.entries(entries).map(([k, v]) => [k, JSON.stringify(v)])), fail: false };
  kv.get = async (key, type) => {
    if (kv.fail) throw new Error('KV unavailable');
    const text = kv.store.get(key);
    return text === undefined ? null : type === 'json' ? JSON.parse(text) : text;
  };
  kv.put = async (key, value) => {
    if (kv.fail) throw new Error('KV unavailable');
    kv.store.set(key, value);
  };
  kv.data = key => kv.store.has(key) ? JSON.parse(kv.store.get(key)) : undefined;
  return kv;
}

export function makeEnv(extra = {}) {
  return { GITHUB_TOKEN: 'token', NOTES_PASSCODE: 'pw', PASSCODE_LIMITER: { limit: async () => ({ success: true }) }, ...extra };
}

// Sends a request to the worker as a page would. Answers { status, json, headers }.
export async function call(worker, env, method, path, body, { passcode = 'pw', origin = 'https://castawaypirate.github.io' } = {}) {
  const headers = { 'Content-Type': 'application/json', Origin: origin };
  if (passcode !== null) headers['X-Notes-Passcode'] = passcode;
  const request = new Request('https://worker.test' + path, {
    method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
  });
  const res = await worker.fetch(request, env);
  let json = null;
  try {
    json = await res.json();
  } catch (e) {}
  return { status: res.status, json, headers: res.headers };
}
