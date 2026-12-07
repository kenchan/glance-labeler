export function github({ apiUrl = 'https://api.github.com', token, repository, fetch = globalThis.fetch }) {
  const request = async (method, path, body) => {
    const response = await fetch(`${apiUrl}/repos/${repository}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'glance-labeler',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).trim().slice(0, 300);
      throw Object.assign(new Error(`GitHub ${method} ${path} returned ${response.status}${detail ? `: ${detail}` : ''}`), {
        status: response.status,
      });
    }
    return response.json();
  };

  const all = async (path) => {
    const items = [];
    for (let page = 1; ; page++) {
      const batch = await request('GET', `${path}?per_page=100&page=${page}`);
      items.push(...batch);
      if (batch.length < 100) return items;
    }
  };

  return {
    labels: async () => (await all('/labels')).map(({ name, description }) => ({ name, description })),
    repository: () => request('GET', ''),
    issue: (number) => request('GET', `/issues/${number}`),
    pull: (number) => request('GET', `/pulls/${number}`),
    diffStat: async (number) =>
      (await all(`/pulls/${number}/files`)).map(({ filename, status, additions, deletions }) => ({
        path: filename,
        status,
        additions,
        deletions,
      })),
    addLabels: (number, labels) => request('POST', `/issues/${number}/labels`, { labels }),
  };
}
