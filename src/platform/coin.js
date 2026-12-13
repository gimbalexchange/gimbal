// Gimbal's own token, as it is launched from the private launch page. Change here, not in env.
export const COIN = {
  name: 'Gimbal',
  symbol: 'GMBL',
  description: 'Self stabilizing markets on Solana. Every coin on Gimbal trades on its own living AMM.',
  devBuyPercent: 5,                          // percent of supply bought inside the launch transaction
  siteUrl: 'https://gimbal.exchange',
  xUrl: 'https://x.com/gimbalexchange',
};

// The LaunchLab platform the token launches under (created once by the fee wallet).
export const PLATFORM = { name: 'Gimbal', website: 'https://gimbal.exchange' };
