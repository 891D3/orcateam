import { migrate, pool } from './db.js';

try { await migrate(); console.log('OrcaTeam database migrations are current.'); }
catch (error) { console.error('Migration failed:', error); process.exitCode = 1; }
finally { await pool.end(); }
