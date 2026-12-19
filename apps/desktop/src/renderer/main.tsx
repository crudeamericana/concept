import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { BubbleView } from './BubbleView.js';
import { HudView } from './HudView.js';

function RootRouter() {
  const hash = window.location.hash;
  if (hash === '#/bubble') return <BubbleView />;
  if (hash === '#/hud') return <HudView />;
  return <App />;
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <RootRouter />
    </StrictMode>
  );
}
