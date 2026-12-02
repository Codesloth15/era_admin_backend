import { CITY } from '../config/data-paths.js';
import { fail, key, CLOSED_ASSIGNMENT_STATUSES } from './rules/agency.rules.js';

function createAgencyDashboard(context) {
  const { repo, actor } = context;
  return {
    async dashboard(uid) {
      const operator = await actor(uid);
      if (operator.role !== 'AGENCY_ADMIN') fail('Agency administrator required.', 403);
      const agency = await repo.read(`${CITY}/agency/${operator.agencyId}`);
      const canonical = await repo.read(`${CITY}/command_center/incident_feed`);
      const feed = canonical ?? (await repo.read('incidents')) ?? {};
      const resolvedFeed = canonical ? Object.fromEntries(await Promise.all(Object.entries(feed).map(async ([id, reference]) => {
        const incidentId = typeof reference === 'object' && reference?.incidentId ? key(reference.incidentId) : key(id);
        const original = await repo.read(`${CITY}/command_center/incidents/${incidentId}`);
        return [id, original || reference];
      }))) : feed;
      // A read-only summary excludes citizen contact details and simulated operations.
      const live = Object.fromEntries(Object.entries(resolvedFeed).filter(([, entry]) => entry && entry.isSimulation !== true)
        .map(([id, entry]) => [id, { incidentId: entry.incidentId || id, title: entry.title || '', type: entry.type || entry.emergencyType || '', locationName: entry.locationName || entry.location?.address || '', status: entry.status || 'REPORTED', createdAt: entry.createdAt || null }]));
      // Membership records may hold role and status only; show names, contact and personal details from profiles.
      const profiles = await repo.read(`${CITY}/users`) || {};
      const fields = ['displayName', 'email', 'phoneNumber', 'residentialAddress', 'birthdate', 'sex', 'emergencyContactName', 'emergencyContactPhone', 'stationId', 'teamId', 'position'];
      const members = Object.fromEntries(Object.entries(agency?.members || {}).map(([memberUid, member]) => [memberUid,
        { ...member, ...Object.fromEntries(fields.map(field => [field, member?.[field] || profiles[memberUid]?.[field] || ''])) }]));
      // Live assignments of this agency's teams, so station and team pages can show who is responding and to what.
      const teamIds = new Set(Object.entries(agency?.teams || {}).filter(([, team]) => team && !team.removedAt).map(([teamId]) => teamId));
      const active = Object.entries(await repo.read('dispatch_assignments') || {}).filter(([, item]) => item && item.agencyId === operator.agencyId
        && teamIds.has(item.teamId) && item.incidentId && item.status && !CLOSED_ASSIGNMENT_STATUSES.includes(item.status) && item.isSimulation !== true);
      const assignments = Object.fromEntries(await Promise.all(active.map(async ([assignmentId, item]) => {
        const incident = await repo.read(`incidents/${key(item.incidentId)}`) || {};
        return [assignmentId, { teamId: item.teamId, incidentId: item.incidentId, status: item.status, assignedAt: item.assignedAt || null,
          incidentTitle: incident.title || '', incidentType: incident.type || incident.emergencyType || '',
          incidentPlace: incident.location?.barangay || incident.locationName || incident.location?.address || '' }];
      })));
      // Removed stations stay in the data for past reports but are hidden from agency pages, like the agency list.
      const stations = Object.fromEntries(Object.entries(agency?.stations || {}).filter(([, station]) => station && station.active !== false));
      const teams = Object.fromEntries(Object.entries(agency?.teams || {}).filter(([, team]) => team && !team.removedAt));
      return { agency: agency ? { ...agency, members, stations, teams } : agency, feed: live, assignments };
    },
  };
}

export { createAgencyDashboard };
