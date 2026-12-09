import campaigns from '../../src/data/campaigns.js';

const headers = {
  'Cache-Control': 'no-store',
  'Content-Type': 'text/plain; charset=utf-8',
  'X-Robots-Tag': 'noindex',
};

function record(context, campaign, target) {
  if (!context.env.MARKETING_ANALYTICS) return;
  try {
    context.env.MARKETING_ANALYTICS.writeDataPoint({
      blobs: [campaign, target],
      indexes: [campaign],
    });
  } catch {
    return;
  }
}

export function onRequest(context) {
  if (!['GET', 'HEAD'].includes(context.request.method)) {
    return new Response('Method not allowed\n', { status: 405, headers });
  }
  const campaign = context.params.campaign;
  let target = campaigns[campaign];
  let targetKind = 'github';
  const release = /^release-v(\d+)-(\d+)-(\d+)$/.exec(campaign);
  if (!target && release) {
    target = `https://github.com/issuerd/issuerd/releases/tag/v${release.slice(1).join('.')}`;
    targetKind = 'github-release';
  }
  if (!target) return new Response('Not found\n', { status: 404, headers });
  record(context, campaign, targetKind);
  const response = new Response(null, { status: 302, headers: { ...headers, Location: target } });
  return response;
}
