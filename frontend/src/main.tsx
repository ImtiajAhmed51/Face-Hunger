import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { App, ErrorBoundary } from './App';
import { AppProvider, applyDocumentTheme, savedTheme } from './context';
import { LanGate } from './components/LanGate';
import { queryClient } from './queryClient';
import { ViewerProvider } from './contexts/ViewerContext';
import './tailwind.css';
import './styles/index.css';
import './appearance.css';

const ViewerLibrary = lazy(() => import('./pages/ViewerLibrary').then(module => ({ default: module.ViewerLibrary })));

// Safari can keep focus-visible when a dialog restores focus after a tap.
// Track the real input so restoring focus does not draw a keyboard ring.
const root = document.documentElement;
applyDocumentTheme(savedTheme(), window.matchMedia('(prefers-color-scheme: dark)').matches);
const markPointerFocus = () => { root.dataset.pointerFocus = ''; };
window.addEventListener('pointerdown', markPointerFocus, { capture: true, passive: true });
window.addEventListener('touchstart', markPointerFocus, { capture: true, passive: true });
window.addEventListener('click', (event) => {
  if (event.detail > 0) markPointerFocus();
}, { capture: true });
window.addEventListener('keydown', (event) => {
  if (!['Alt', 'Control', 'Meta', 'Shift'].includes(event.key) && !event.isComposing) {
    delete root.dataset.pointerFocus;
  }
}, { capture: true });

createRoot(document.getElementById('root')!).render(
  <StrictMode><ErrorBoundary><HashRouter><QueryClientProvider client={queryClient}>
    <LanGate>{(sessionBanner, readOnly) => <AppProvider key={readOnly ? 'viewer' : 'admin'} readOnly={readOnly}>
      <ViewerProvider readOnly={readOnly}>{readOnly ? (
        <Suspense fallback={<p role="status">Opening viewer library…</p>}><ViewerLibrary sessionBanner={sessionBanner} /></Suspense>
      ) : <App sessionBanner={sessionBanner} />}</ViewerProvider>
    </AppProvider>}</LanGate>
  </QueryClientProvider></HashRouter></ErrorBoundary></StrictMode>,
);

if (import.meta.env.PROD) {
  // A tab can outlive a build and request a lazy bundle that the server no longer has.
  const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute('src');
  window.addEventListener('vite:preloadError', async () => {
    if (!entry) return;
    try {
      const response = await fetch('/', { cache: 'no-cache' });
      if (!response.ok) return;
      const shell = new DOMParser().parseFromString(await response.text(), 'text/html');
      const latestEntry = shell.querySelector('script[type="module"][src]')?.getAttribute('src');
      if (latestEntry && latestEntry !== entry) window.location.reload();
    } catch {
      // Keep the app's error screen available if the server is unreachable.
    }
  }, { once: true });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      void navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});
    });
  }
}
