import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from './api.ts';
import { App } from './App.tsx';
import { mondayOf, today } from './format.ts';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    const week = `/weeks/${mondayOf(today())}`;
    for (const path of ['/me', week, `${week}/grocery`, '/recipes']) void api(path).catch(() => {});
  });
  void navigator.serviceWorker.register(`/sw.js?v=${__BUILD_ID__}`);
}
