import fs from 'node:fs';
import { CITY } from '../config/data-paths.js';
import { fail, key, syncPublicHotlines } from './rules/agency.rules.js';
import { profileOf, profilePath, transactCity } from './rules/layout.rules.js';

// Tabuk City barangay boundaries (GeoJSON), read once: barangay units see the incidents inside their boundary.
const TABUK_BARANGAYS = JSON.parse(fs.readFileSync(new URL('../config/tabuk-barangays.json', import.meta.url), 'utf8'));

function createAgencyContext({ repository: repo, auth, files, roadRouting, id, now = Date.now, boundaries = TABUK_BARANGAYS }) {
  // A signed-in person's profile, found through their access_control entry.
  const profile = async uid => {
    const path = profilePath(uid, await repo.read(`${CITY}/access_control/${uid}`));
    return path ? repo.read(`${CITY}/${path}`) : null;
  };
  const permit = (actor, agencyId, systemOnly = false, stationAccess = false) => {
    if (stationAccess && !systemOnly && actor?.active === true && actor.role === 'COMMAND_ADMIN') return;
    if (actor?.active !== true || !['SYSTEM_ADMIN', 'AGENCY_ADMIN'].includes(actor.role)) fail('Administrator permission required.', 403);
    if (actor.role !== 'SYSTEM_ADMIN' && (systemOnly || actor.agencyId !== agencyId || actor.authProvisioned !== true)) fail('Access to this agency is denied.', 403);
  };
  async function actor(uid) {
    const value = await profile(uid);
    if (value?.role === 'COMMAND_ADMIN' && value.active === true) return value;
    if (value?.role === 'AGENCY_ADMIN') {
      permit(value, value.agencyId);
      if (!(await repo.read(`${CITY}/agency/${key(value.agencyId)}/profile/active`))) fail('Agency is inactive.', 403);
    } else permit(value, null, true);
    return value;
  }
  // A checked write to the city branch: the operator is checked again inside the transaction, the change is applied,
  // the citizens' hotline list is rebuilt and an audit entry is added.
  async function mutate(uid, agencyId, systemOnly, action, targetUid, change, stationAccess = false) {
    const operator = await actor(uid); permit(operator, agencyId, systemOnly, stationAccess);
    const auditId = id(); const timestamp = now();
    await transactCity(repo, state => {
      const current = profileOf(state, uid) ?? operator;
      permit(current, agencyId, systemOnly, stationAccess);
      if (current.role === 'AGENCY_ADMIN' && !state.agency?.[current.agencyId]?.profile?.active) fail('Agency is inactive.', 403);
      change(state, current);
      // Agency, station and hotline changes all pass here: keep the citizens' hotline list current.
      syncPublicHotlines(state);
      state.audit_logs ||= {};
      state.audit_logs[auditId] = { actorUid: uid, targetUid: targetUid || null, agencyId: agencyId || null, action, timestamp };
      return state;
    });
  }
  const pending = item => item.status.startsWith('PENDING_') && item.expiresAt > now();
  return { repo, auth, files, roadRouting, id, now, boundaries, profile, permit, actor, mutate, pending };
}

export { createAgencyContext };
