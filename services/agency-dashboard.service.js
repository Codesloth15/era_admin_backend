import { CITY, INCIDENTS } from '../config/data-paths.js';
import { fail, key, CLOSED_ASSIGNMENT_STATUSES } from './rules/agency.rules.js';
import { agencyPeople } from './rules/layout.rules.js';

function createAgencyDashboard(context) {
  const { repo, actor, profile } = context;
  return {
    // The signed-in responder's own account for the responder app: profile and role, agency, station, and team
    // (type, leader, vehicle, members with their roles). Teammates' personal details are not included.
    async responderProfile(uid) {
      const user = await profile(key(uid));
      if (user?.role !== 'RESPONDER' || user.deletedAt) fail('Responder account required.', 403);
      if (user.active !== true) fail('This account is inactive.', 403);
      const agencyId = key(user.agencyId, 'agency');
      const agency = await repo.read(`${CITY}/agency/${agencyId}`);
      if (!agency?.profile) fail('Agency not found.', 404);
      const teamId = user.teamId || null;
      const stationId = user.stationId || null;
      const teamRecord = teamId && agency.teams?.[teamId] && !agency.teams[teamId].removedAt ? agency.teams[teamId] : null;
      const stationRecord = stationId && agency.stations?.[stationId]?.active !== false ? agency.stations?.[stationId] : null;
      const vehicleRecord = teamRecord?.vehicleId && agency.vehicles?.[teamRecord.vehicleId]?.active !== false ? agency.vehicles?.[teamRecord.vehicleId] : null;
      const people = agencyPeople(agency);
      const memberUids = teamRecord ? Object.keys(people).filter(memberUid => people[memberUid].role === 'RESPONDER' && people[memberUid].teamId === teamId) : [];
      const positionOf = record => record?.position || 'MEMBER';
      const location = stationRecord ? (typeof stationRecord.location === 'string' ? stationRecord.location : stationRecord.location?.address || stationRecord.location?.displayLabel || '') : '';
      return {
        account: {
          uid, role: 'RESPONDER', displayName: user.displayName || '', email: user.email || '', phoneNumber: user.phoneNumber || '',
          position: positionOf(user), isTeamLeader: Boolean(teamRecord && teamRecord.leaderUid === uid), active: true,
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
          members: memberUids.map(memberUid => ({ uid: memberUid, displayName: people[memberUid].displayName || '',
            position: positionOf(people[memberUid]), isTeamLeader: teamRecord.leaderUid === memberUid, isYou: memberUid === uid }))
            .sort((a, b) => Number(b.isTeamLeader) - Number(a.isTeamLeader) || Number(b.position === 'DRIVER') - Number(a.position === 'DRIVER') || a.displayName.localeCompare(b.displayName)),
        } : null,
      };
    },
    async dashboard(uid) {
      const operator = await actor(uid);
      if (operator.role !== 'AGENCY_ADMIN') fail('Agency administrator required.', 403);
      const agency = await repo.read(`${CITY}/agency/${operator.agencyId}`);
      const feed = (await repo.read(INCIDENTS)) ?? {};
      // A read-only summary excludes citizen contact details and simulated operations.
      const live = Object.fromEntries(Object.entries(feed).filter(([, entry]) => entry && entry.isSimulation !== true)
        .map(([id, entry]) => [id, { incidentId: entry.incidentId || id, title: entry.title || '', type: entry.type || entry.emergencyType || '', locationName: entry.locationName || entry.location?.address || '', status: entry.status || 'REPORTED', createdAt: entry.createdAt || null }]));
      const fields = ['displayName', 'email', 'phoneNumber', 'residentialAddress', 'birthdate', 'sex', 'emergencyContactName', 'emergencyContactPhone', 'stationId', 'teamId', 'position'];
      const members = Object.fromEntries(Object.entries(agencyPeople(agency)).map(([memberUid, member]) => [memberUid,
        { ...member, ...Object.fromEntries(fields.map(field => [field, member[field] || ''])) }]));
      // Live assignments of this agency's teams, so station and team pages can show who is responding and to what.
      const teamIds = new Set(Object.entries(agency?.teams || {}).filter(([, team]) => team && !team.removedAt).map(([teamId]) => teamId));
      const active = Object.entries(await repo.read(`${CITY}/dispatch_assignments`) || {}).filter(([, item]) => item && item.agencyId === operator.agencyId
        && teamIds.has(item.teamId) && item.incidentId && item.status && !CLOSED_ASSIGNMENT_STATUSES.includes(item.status) && item.isSimulation !== true);
      const assignments = Object.fromEntries(await Promise.all(active.map(async ([assignmentId, item]) => {
        const incident = await repo.read(`${INCIDENTS}/${key(item.incidentId)}`) || {};
        // Who dispatched the team, by name only (station page "Units on incidents").
        const dispatcher = item.assignedBy ? await profile(key(item.assignedBy)) : null;
        return [assignmentId, { teamId: item.teamId, incidentId: item.incidentId, status: item.status, assignedAt: item.assignedAt || null, acknowledgedAt: item.acknowledgedAt || null, assignedByName: dispatcher?.displayName || '',
          incidentTitle: incident.title || '', incidentType: incident.type || incident.emergencyType || '',
          // Whether this agency leads the incident or supports another agency (station page "On incidents").
          incidentLeadAgencyId: incident.leadAgencyId || null,
          incidentPlace: incident.location?.barangay || incident.locationName || incident.location?.address || '' }];
      })));
      // Removed stations stay in the data for past reports but are hidden from agency pages, like the agency list.
      const stations = Object.fromEntries(Object.entries(agency?.stations || {}).filter(([, station]) => station && station.active !== false));
      const teams = Object.fromEntries(Object.entries(agency?.teams || {}).filter(([, team]) => team && !team.removedAt));
      // People are sent once, as members; reports have their own page.
      const { admins, responders, response_reports: reports, ...rest } = agency || {};
      return { agency: agency ? { ...rest, members, stations, teams } : agency, feed: live, assignments };
    },
  };
}

export { createAgencyDashboard };
