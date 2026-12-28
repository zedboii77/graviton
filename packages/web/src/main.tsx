import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/app.css';
import './styles/openui.css';
import './styles/panels.css';
import './styles/mobile-views.css';
import './styles/swarm-board.css';
import './styles/panel-kit.css';
import './styles/settings.css';
import './styles/orbit.css';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { reconcileChunkReloadGuardOnBoot } from './lib/lazy-retry';

reconcileChunkReloadGuardOnBoot();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary variant="page" title="Graviton">
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
