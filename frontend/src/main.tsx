import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { watchWebUpdates } from './lib/webUpdate';
import './index.css';

watchWebUpdates();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
