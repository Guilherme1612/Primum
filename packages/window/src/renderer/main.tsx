import { createRoot } from 'react-dom/client';
import type { PrimumApi } from '../api.ts';
import { App } from './app.tsx';

declare global {
  interface Window {
    primum: PrimumApi;
  }
}

const root = document.getElementById('root');
if (!root) throw new Error('index.html has no #root.');
createRoot(root).render(<App />);
