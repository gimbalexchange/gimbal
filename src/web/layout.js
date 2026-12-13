import { esc, short, compact } from '../../public/js/format.js';

export const BRAND_MARK = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#16181c" stroke-width="1.5" aria-hidden="true"><circle cx="12" cy="12" r="10"/><ellipse cx="12" cy="12" rx="10" ry="4.2"/><ellipse cx="12" cy="12" rx="4.2" ry="10"/><circle cx="12" cy="12" r="2.2" fill="#16181c"/></svg>';

const DESCRIPTION = 'Gimbal is a Solana launchpad where every coin trades on its own living AMM with a market making engine compiled into the pool program.';

function nav({ app }) {
  const action = app
    ? '<button class="btn" type="button" data-wallet>Connect wallet</button>'
    : '<a class="btn" href="/app">Launch app</a>';
  return `<nav class="top">
  <a class="brand" href="/">${BRAND_MARK}Gimbal</a>
  <div class="links"><a class="t" href="/app">Pools</a><a class="t" href="/app/launch">Launch</a><a class="t" href="/docs">Docs</a><a class="t" href="https://github.com/gimbalexchange/gimbal" target="_blank" rel="noopener">GitHub</a>${action}</div>
</nav>`;
}

function footer({ programId, programLink }) {
  return `<footer class="foot"><span>Gimbal</span><div>${programId ? `<a href="${esc(programLink)}" target="_blank" rel="noopener">Program ${esc(short(programId))}</a>` : ''}<a href="/docs">Docs</a><a href="https://github.com/gimbalexchange/gimbal" target="_blank" rel="noopener">GitHub</a><a href="https://x.com/gimbalexchange" target="_blank" rel="noopener">X</a></div></footer>`;
}

// The token's own engine, in the site's words. Values still at zero are left out.
function engineLine(e) {
  if (!e) return '';
  const parts = [
    [e.catches, (v) => `${v.toLocaleString('en-US')} absorbed`],
    [e.releases, (v) => `${v.toLocaleString('en-US')} distributed`],
    [e.burned, (v) => `${compact(v)} burned`],
  ].filter(([v]) => Number(v) > 0).map(([v, f]) => f(Number(v)));
  return parts.length ? `<span class="ca-stats">${esc(parts.join(' · '))}</span>` : '';
}

// The platform token box: only rendered when there is a token (TOKEN_CA, or the launched token on the site).
export function tokenBox(token, extraClass = '') {
  if (!token) return '';
  const label = token.symbol ? `$${token.symbol}` : 'CA';
  return `<div class="ca-box ${extraClass}"><div class="ca-row"><b>${esc(label)}</b><a href="${esc(token.link)}" target="_blank" rel="noopener" title="${esc(token.ca)}">${esc(short(token.ca))}</a><button type="button" data-copy="${esc(token.ca)}">Copy</button></div><a class="btn pill" href="${esc(token.buyUrl)}" target="_blank" rel="noopener">${token.symbol ? `Buy $${esc(token.symbol)}` : 'Buy'}</a>${engineLine(token.engine)}</div>`;
}

export function page({ title, body, styles = [], scripts = [], app = false, site, bodyClass = '' }) {
  const css = ['/assets/css/base.css', ...styles].map((h) => `<link rel="stylesheet" href="${h}">`).join('');
  const js = scripts.map((s) => `<script type="module" src="${s}"></script>`).join('');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<script>document.documentElement.classList.add('js')</script>
<title>${esc(title ? `${title} · Gimbal` : 'Gimbal')}</title>
<meta name="description" content="${esc(DESCRIPTION)}">
<link rel="icon" href="/assets/img/favicon-32.png" type="image/png" sizes="32x32">
<link rel="apple-touch-icon" href="/assets/img/apple-touch-icon.png">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;450;500;600&display=swap" rel="stylesheet">
${css}
</head>
<body class="${esc(bodyClass)}" data-cluster="${esc(site.cluster)}">
${nav({ app })}
${body}
${footer(site)}
<script type="module" src="/assets/js/common.js"></script>${js}
</body>
</html>`;
}
