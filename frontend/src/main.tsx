import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { AppToaster } from './components/AppToaster';
import { DeferredLenis } from './app/DeferredLenis.tsx';
import { ReadabilityInitializer } from './components/ReadabilityInitializer';
import { ThemeInitializer } from './components/ThemeInitializer';
import './index.css';
import App from './App.tsx';
import { locale } from './i18n';

document.documentElement.lang = locale;

// Set to false if you want to disable duplicate requests in development
const ENABLE_STRICT_MODE = false;

const AppWrapper = ENABLE_STRICT_MODE
  ? StrictMode
  : ({ children }: { children: ReactNode }) => <>{children}</>;

createRoot(document.getElementById('root')!).render(
  <AppWrapper>
    <DeferredLenis>
      <BrowserRouter>
        <ReadabilityInitializer />
        <ThemeInitializer />
        <App />
        <AppToaster />
      </BrowserRouter>
    </DeferredLenis>
  </AppWrapper>,
);
