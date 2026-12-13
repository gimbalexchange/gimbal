// Coin board: first render comes from the page, then it refreshes in place.
import { coinCard } from './format.js';

const grid = document.getElementById('grid');
const REFRESH_MS = 10000;

async function refresh() {
  try {
    const res = await fetch('/api/coins?limit=60');
    if (!res.ok) return;
    const { coins } = await res.json();
    if (!coins.length) return;
    if (!grid.classList.contains('grid')) { grid.className = 'grid'; }
    grid.innerHTML = coins.map(coinCard).join('');
  } finally {
    setTimeout(refresh, REFRESH_MS);
  }
}
setTimeout(refresh, REFRESH_MS);
