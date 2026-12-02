import { CITY } from '../config/data-paths.js';
import { fail, key, CLOSED_ASSIGNMENT_STATUSES } from './rules/agency.rules.js';

function createAgencyDashboard(context) {
  const { repo, actor } = context;
  return {
    // The signed-in responder's own account for the responder app: profile and role, agency, station, and team
    // (type, leader, vehicle, members with their roles). Teammates' personal details are not included.
    async responderProfile(uid) {
      const user = await repo.read(`${CITY}/users/${key(uid)}`);
      if (user?.role !== 'RESPONDER') fail('Responder account required.', 403);
      if (user.active !== true) fail('This account is inactive.', 403);
      const agencyId = key(user.agencyId, 'agency');
      const agency = await repo.read(`${CITY}/agency/${agencyId}`);
      if (!agency?.profile) fail('Agency not found.', 404);
      const member = agency.members?.[uid] || {};
      const teamId = member.teamId || user.teamId || null;
      const stationId = member.stationId || user.stationId || null;
      const teamRecord = teamId && agency.teams?.[teamId] && !agency.teams[teamId].removedAt ? agency.teams[teamId] : null;
      const stationRecord = stationId && agency.stations?.[stationId]?.active !== false ? agency.stations?.[stationId] : null;
      const vehicleRecord = teamRecord?.vehicleId && agency.vehicles?.[teamRecord.vehicleId]?.active !== false ? agency.vehicles?.[teamRecord.vehicleId] : null;
      const memberUids = teamRecord ? Object.keys(agency.members || {}).filter(memberUid => agency.members[memberUid]?.role === 'RESPONDER' && agency.members[memberUid]?.teamId === teamId) : [];
      const profiles = Object.fromEntries(await Promise.all(memberUids.map(async memberUid => [memberUid, await repo.read(`${CITY}/users/${key(memberUid)}`) || {}])));
      const positionOf = (memberUid, record) => agency.members?.[memberUid]?.position || record?.position || 'MEMBER';
      const location = stationRecord ? (typeof stationRecord.location === 'string' ? stationRecord.location : stationRecord.location?.address || stationRecord.location?.displayLabel || '') : '';
      return {
        account: {
          uid, role: 'RESPONDER', displayName: user.displayName || '', email: user.email || '', phoneNumber: user.phoneNumber || '',
          position: positionOf(uid, user), isTeamLeader: Boolean(teamRecord && teamRecord.leaderUid === uid), active: true,
          birthdate: user.birthdate || '', sex: user.sex || '', residentialAddress: user.residentialAddress || '',
          emergencyContactName: user.emergencyContactName || '', emergencyContactPhone: user.emergencyContactPhone || '',
        },
        agency: { id: agencyId, name: agency.profile.name || agencyId, type: agency.profile.type || '', hotline: agency.profile.hotline || '' },
        station: stationRecord ? { id: stationId, name: stationRecord.name || '', location, latitude: stationRecord.latitude ?? null, longitude: stationRecord.longitude ?? null, hotline: stationRecord.hotline || '' } : null,
        team: teamRecord ? {
          id: teamId, name: teamRecord.name || '', teamType: teamRecord.teamType || null, active: teamRecord.active === true, status: teamRecord.status || 'UNAVAILABLE',
          leaderUid: teamRecord.leaderUid || null,
          vehicle: vehicleRecord ? { id: teamRecord.vehicleId, unitCode: vehicleRecord.unitCode || '', type: vehicleRecord.type || 'OTHER', plateNumber: vehicleRecord.plateNumber || '',
            crew: vehicleRecord.crew ?? null, equipment: vehicleRecord.equipment || '', status: vehicleRecord.status || 'READY' } : null,
          members: memberUids.map(memberUid => ({ uid: memberUid, displayName: profiles[memberUid].displayName || agency.members[memberUid].displayName || '',
            position: positionOf(memberUid, profiles[memberUid]), isTeamLeader: teamRecord.leaderUid === memberUid, isYou: memberUid === uid }))
            .sort((a, b) => Number(b.isTeamLeader) - Number(a.isTeamLeader) || Number(b.position === 'DRIVER') - Number(a.position === 'DRIVER') || a.displayName.localeCompare(b.displayName)),
        } : null,
      };
    },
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
