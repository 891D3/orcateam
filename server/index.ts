import { startApi } from './app.js';

startApi().catch((error) => { console.error('OrcaTeam API startup failed:', error); process.exitCode=1; });
