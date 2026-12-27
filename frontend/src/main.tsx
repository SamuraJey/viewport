import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { AppToaster } from './components/AppToaster';
import { DeferredLenis } from './app/DeferredLenis.tsx';
import { ReadabilityInitializer } from './components/ReadabilityInitializer';
import { ThemeInitializer } from './components/ThemeInitializer';
import './index.css';
import App, { RouteFallback } from './App.tsx';
import { initializeLocale } from './i18n';

// Set to false if you want to disable duplicate requests in development
const ENABLE_STRICT_MODE = false;

const AppWrapper = ENABLE_STRICT_MODE
  ? StrictMode
  : ({ children }: { children: ReactNode }) => <>{children}</>;

const root = createRoot(document.getElementById('root')!);
const app = (
  <AppWrapper>
    <DeferredLenis>
      <BrowserRouter>
        <ReadabilityInitializer />
        <ThemeInitializer />
        <App />
        <AppToaster />
      </BrowserRouter>
    </DeferredLenis>
  </AppWrapper>
);

const initialLocale = initializeLocale();
if (initialLocale) {
  root.render(<RouteFallback />);
  void initialLocale.then(() => root.render(app));
} else {
  root.render(app);
}
