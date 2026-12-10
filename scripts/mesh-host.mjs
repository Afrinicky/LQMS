/**
 * One host, booted on its own database, for the two-host check.
 *
 * Started by scripts/mesh-check.mjs with SECH_LIMS_DB_PATH, MESH_PORT,
 * MESH_ROLE and MESH_SECRET in the environment. It mounts the real mesh
 * routes on a real HTTP server: nothing in the check is a stand-in for what
 * a second machine in the laboratory would run.
 */
import express from 'express';

const { getDb } = await import('../server/db/database.ts');
const { saveMeshSettings } = await import('../server/services/mesh.ts');
const { meshRoutes } = await import('../server/routes/mesh.ts');

getDb();
saveMeshSettings(getDb, {
  role: process.env.MESH_ROLE ?? 'mother',
  secret: process.env.MESH_SECRET ?? '',
  hostName: process.env.MESH_NAME ?? 'Mother',
});

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use('/api/mesh', meshRoutes());
app.listen(Number(process.env.MESH_PORT), '127.0.0.1', () => {
  process.stdout.write('listening\n');
});
