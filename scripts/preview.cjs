// Isolated UI preview: never opens a database or sends account/booking requests.
const express = require('express');
const path = require('node:path');
const app = express();
app.use('/api', (_req, res) => res.status(503).json({ success: false, error: 'Local preview: booking service is not connected.' }));
app.use(express.static(path.resolve(__dirname, '../public'), { extensions: ['html'] }));
app.use((_req, res) => res.status(404).sendFile(path.resolve(__dirname, '../public/404.html')));
app.listen(4173, '127.0.0.1', () => console.log('Frontend preview: http://127.0.0.1:4173'));
