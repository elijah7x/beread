import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { installCompositionRecovery } from './utils/compositionRecovery';
import './styles/tokens.css';
import './styles/themes.css';
import './styles/app.css';
import './styles/assistant.css';
import './styles/blockEditor.css';
import './styles/outlineAndFind.css';

installCompositionRecovery();

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
