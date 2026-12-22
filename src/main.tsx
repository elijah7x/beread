import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/tokens.css';
import './styles/themes.css';
import './styles/app.css';
import './styles/assistant.css';
import './styles/blockEditor.css';
import './styles/outlineAndFind.css';

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
