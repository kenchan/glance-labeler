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

  return {
    async labels() {
      const labels = [];
      for (let page = 1; ; page++) {
        const batch = await request('GET', `/labels?per_page=100&page=${page}`);
        labels.push(...batch.map(({ name, description }) => ({ name, description })));
        if (batch.length < 100) return labels;
      }
    },
    repository: () => request('GET', ''),
    issue: (number) => request('GET', `/issues/${number}`),
    pull: (number) => request('GET', `/pulls/${number}`),
    // One page only: the total comes from the pull request's changed_files, so paging further would add nothing sent.
    files: (number) => request('GET', `/pulls/${number}/files?per_page=100`),
    addLabels: (number, labels) => request('POST', `/issues/${number}/labels`, { labels }),
  };
}
