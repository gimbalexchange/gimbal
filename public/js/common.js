// Shared page behaviour: copy buttons, the nav wallet button and toasts.
import { short, esc } from './format.js';
import { connect, disconnect, address, onChange } from './wallet.js';

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  await navigator.clipboard?.writeText(b.dataset.copy).catch(() => {});
  const label = b.textContent;
  b.textContent = 'Copied';
  setTimeout(() => { b.textContent = label; }, 1400);
});

const navWallet = document.querySelector('[data-wallet]');
if (navWallet) {
  const paint = (a) => { navWallet.textContent = a ? short(a) : 'Connect wallet'; navWallet.title = a ? 'Disconnect' : ''; };
  paint(address());
  onChange(paint);
  navWallet.addEventListener('click', async () => {
    try {
      if (address()) await disconnect();
      else await connect();
    } catch (err) { toast(err.message); }
  });
}

let toastTimer;
export function toast(message, link) {
  let el = document.querySelector('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; el.setAttribute('role', 'status'); document.body.append(el); }
  el.innerHTML = `${esc(message)}${link ? ` <a href="${esc(link)}" target="_blank" rel="noopener">View on Solscan</a>` : ''}`;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), link ? 9000 : 4000);
}
