import { fail } from '../../utils/http-error.js';

const roles = ['SYSTEM_ADMIN', 'COMMAND_ADMIN', 'AGENCY_ADMIN', 'RESPONDER'];
// Only used to transition previously registered accounts and invitations.
const retiredRoleTargets = Object.assign(Object.create(null), { COMMAND_DISPATCHER: 'COMMAND_ADMIN', AGENCY_DISPATCHER: 'AGENCY_ADMIN' });
const str = (v, name, required = true) => {
  if (typeof v !== 'string' || v.length > 500 || (required && !v.trim())) fail(`Invalid ${name}.`);
  return v.trim();
};
const key = (v, name = 'identifier') => {
  v = str(v, name);
  if (/[.#$\[\]/\u0000-\u001f\u007f]/.test(v)) fail(`Invalid ${name}.`);
  return v;
};
const code = v => {
  v = str(v, 'agency ID').toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{1,31}$/.test(v)) fail('Agency ID must contain 2–32 letters, numbers or underscores.');
  if (v === 'CDRRMC') fail('Use CDRRMO. Review and migrate legacy CDRRMC records first.');
  return v;
};
const email = v => {
  v = str(v, 'email').toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) fail('Invalid email.');
  return v;
};
// A public emergency hotline: a short code (911, 160), a landline such as (074) 627-1234,
// a mobile number such as 0917 123 4567, or a toll-free number.
// Empty means no hotline. Returns the number as typed, with spaces tidied.
const hotline = value => {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > 40) fail('Invalid hotline.');
  const text = value.trim().replace(/\s+/g, ' ');
  if (!text) return '';
  const digits = text.replace(/\D/g, '');
  if (!/^\+?[\d\s().-]+$/.test(text) || digits.length < 3 || digits.length > 15) fail('Enter a hotline such as 911, (074) 627-1234 or 0917 123 4567.');
  return text;
};
// The hotline list citizens read, at server/City of Tabuk/public_hotlines (rebuilt by syncPublicHotlines). One entry
// per number:
// - each active agency's hotline (kind AGENCY);
// - each of its active stations' hotlines (kind STATION, with the agency);
// - each active Command Center station's hotline (kind COMMAND_CENTER).
// Names and numbers only, nothing private. Entries without a number are left out.
function publicHotlines(city) {
  const entries = {};
  const add = (id, entry) => { if (entry.hotline) entries[id] = entry; };
  for (const [agencyId, agency] of Object.entries(city?.agency || {})) {
    const profile = agency?.profile;
    if (!profile || profile.active !== true) continue;
    const agencyName = profile.name || agencyId;
    const types = Array.isArray(profile.types) && profile.types.length ? profile.types : profile.type ? [profile.type] : [];
    add(`agency_${agencyId}`, { kind: 'AGENCY', agencyId, agencyName, name: agencyName, types, hotline: profile.hotline || '' });
    for (const [stationId, station] of Object.entries(agency.stations || {})) {
      if (!station || typeof station !== 'object' || station.active === false || station.isSimulation === true) continue;
      add(`station_${stationId}`, { kind: 'STATION', agencyId, agencyName, name: station.name || agencyName, types, hotline: station.hotline || '' });
    }
  }
  for (const [stationId, station] of Object.entries(city?.command_stations || {})) {
    if (!station || typeof station !== 'object' || station.active === false) continue;
    add(`command_${stationId}`, { kind: 'COMMAND_CENTER', agencyName: 'Command Center', name: station.name || 'Command Center', types: [], hotline: station.hotline || '' });
  }
  return entries;
}
// Rebuilds the citizens' hotline list inside a transaction on the city branch.
const syncPublicHotlines = city => { if (city && typeof city === 'object') city.public_hotlines = publicHotlines(city); };

function stationInput(input) {
  if (input.latitude === '' || input.longitude === '' || input.latitude == null || input.longitude == null
    || !Number.isFinite(Number(input.latitude)) || !Number.isFinite(Number(input.longitude))
    || Math.abs(Number(input.latitude)) > 90 || Math.abs(Number(input.longitude)) > 180) fail('Valid latitude and longitude are required.');
  // Only a request that sends a hotline changes it, so other station edits keep the saved one.
  return { name: str(input.name, 'station name'), location: str(input.location, 'station location'), latitude: Number(input.latitude), longitude: Number(input.longitude),
    ...(input.hotline !== undefined ? { hotline: hotline(input.hotline) } : {}) };
}

// A station's vehicles. "In use" is not stored: a vehicle is in use while its team is on an active assignment.
const VEHICLE_TYPES = ['FIRE_TRUCK', 'WATER_TANKER', 'AMBULANCE', 'RESCUE_VEHICLE', 'PATROL_CAR', 'MOTORCYCLE', 'BOAT', 'OTHER'];
const VEHICLE_STATUSES = ['READY', 'UNDER_MAINTENANCE'];
function vehicleInput(input) {
  if (!input || typeof input !== 'object') fail('Vehicle details are required.');
  const unitCode = str(input.unitCode, 'call sign');
  if (unitCode.length > 20) fail('Call sign must be 20 characters or fewer.');
  if (!VEHICLE_TYPES.includes(input.type)) fail('Choose a vehicle type.');
  const status = input.status ?? 'READY';
  if (!VEHICLE_STATUSES.includes(status)) fail('Invalid vehicle status.');
  const plateNumber = str(input.plateNumber ?? '', 'plate number', false);
  if (plateNumber.length > 20) fail('Plate number must be 20 characters or fewer.');
  let crew = null;
  if (input.crew !== undefined && input.crew !== null && input.crew !== '') {
    crew = Number(input.crew);
    if (!Number.isInteger(crew) || crew < 1 || crew > 60) fail('Crew must be a whole number from 1 to 60.');
  }
  const equipment = str(input.equipment ?? '', 'equipment and notes', false);
  if (equipment.length > 300) fail('Keep equipment and notes to 300 characters or fewer.');
  let backOn = null;
  if (status === 'UNDER_MAINTENANCE' && input.backOn) {
    backOn = str(input.backOn, 'return date');
    const parsed = new Date(`${backOn}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(backOn) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== backOn) fail('Invalid return date.');
  }
  return { unitCode, type: input.type, plateNumber, crew, equipment, status, backOn, stationId: key(input.stationId, 'station') };
}

// A responder's role, kept on their profile. "Team leader" is set on the team instead.
const RESPONDER_POSITIONS = ['DRIVER', 'FIREFIGHTER', 'EMT', 'RESCUER', 'POLICE_OFFICER', 'MEMBER'];

// A team's kind of work. The web app fills it from the team's vehicle when none is chosen yet.
const TEAM_TYPES = ['FIRE_SUPPRESSION', 'MEDICAL_RESPONSE', 'RESCUE', 'WATER_SUPPLY', 'WATER_RESCUE', 'POLICE_PATROL', 'RAPID_RESPONSE', 'GENERAL'];
// The team editor saves name, type, vehicle and the full member list with each member's role in one request.
// Role LEADER makes the member the team leader; any other role is saved on the responder's profile.
function teamSetupInput(input) {
  if (!input || typeof input !== 'object') fail('Team details are required.');
  const teamType = input.teamType ? String(input.teamType) : '';
  if (teamType && !TEAM_TYPES.includes(teamType)) fail('Choose a team type.');
  if (!Array.isArray(input.members ?? []) || (input.members ?? []).length > 60) fail('Invalid team members.');
  const members = (input.members ?? []).map(item => {
    const role = item?.role || 'MEMBER';
    if (role !== 'LEADER' && !RESPONDER_POSITIONS.includes(role)) fail('Invalid responder role.');
    return { uid: key(item?.uid, 'responder'), role };
  });
  if (new Set(members.map(item => item.uid)).size !== members.length) fail('A responder is listed twice.');
  return { name: str(input.name, 'team name'), teamType, vehicleId: input.vehicleId ? key(input.vehicleId, 'vehicle') : null, members };
}

// Personal details kept on a responder's profile. Phone is required; the rest is optional.
const PH_MOBILE = /^(?:\+63|0)9\d{9}$/;
const phone = (value, name, required) => {
  const raw = typeof value === 'string' ? value.replace(/[\s-]/g, '') : '';
  if (!raw) { if (required) fail(`Enter the ${name}.`); return ''; }
  if (!PH_MOBILE.test(raw)) fail(`Enter a valid Philippine mobile number for the ${name} (09XXXXXXXXX or +639XXXXXXXXX).`);
  return raw.startsWith('+63') ? `0${raw.slice(3)}` : raw;
};
function responderProfileInput(input, today = new Date()) {
  if (!input || typeof input !== 'object') fail('Responder details are required.');
  const optional = (value, name, max = 500) => {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value !== 'string' || value.length > max) fail(`Invalid ${name}.`);
    return value.trim();
  };
  const birthdate = optional(input.birthdate, 'birthdate', 10);
  if (birthdate) {
    const parsed = new Date(`${birthdate}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(birthdate) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== birthdate) fail('Invalid birthdate.');
    const age = (today.getTime() - parsed.getTime()) / (365.25 * 24 * 60 * 60 * 1000);
    if (age < 16 || age > 100) fail('Birthdate must make the responder 16 to 100 years old.');
  }
  const sex = optional(input.sex, 'sex', 10);
  if (sex && !['MALE', 'FEMALE'].includes(sex)) fail('Invalid sex.');
  // Only a request that sends a role changes it, so older clients keep the saved one.
  if (input.position !== undefined && input.position !== '' && !RESPONDER_POSITIONS.includes(input.position)) fail('Invalid responder role.');
  return {
    ...(input.position !== undefined ? { position: input.position || 'MEMBER' } : {}),
    phoneNumber: phone(input.phoneNumber, 'phone number', true),
    residentialAddress: optional(input.residentialAddress, 'residential address'),
    birthdate,
    sex,
    emergencyContactName: optional(input.emergencyContactName, 'emergency contact name', 200),
    emergencyContactPhone: phone(input.emergencyContactPhone, 'emergency contact phone', false),
  };
}
function responderInput(input) {
  if (!input || typeof input !== 'object') fail('Responder details are required.');
  if (input.role !== undefined && input.role !== 'RESPONDER') fail('Only responder accounts can be registered.');
  if (input.active !== undefined && typeof input.active !== 'boolean') fail('Account status must be a boolean.');
  if (typeof input.password !== 'string' || input.password.length < 6 || input.password.length > 128) {
    fail('Password must contain 6–128 characters.');
  }
  return {
    displayName: str(input.displayName, 'full name'),
    email: email(input.email),
    stationId: input.stationId ? key(input.stationId, 'station') : null,
    active: input.active !== false,
  };
}

function stationMapRecords(legacy = {}, shared = {}, agencies = {}, agencyScope = null) {
  const merged = { ...legacy, ...shared };
  for (const [agencyId, agency] of Object.entries(agencies || {})) {
    for (const [stationId, value] of Object.entries(agency?.stations || {})) {
      const station = value && typeof value === 'object' ? value : merged[stationId];
      if (station && typeof station === 'object') merged[stationId] = { ...station, agencyId };
    }
  }
  const coordinate = value => typeof value === 'number' && Number.isFinite(value) ? value
    : typeof value === 'string' && value.trim() && Number.isFinite(Number(value)) ? Number(value) : undefined;
  return Object.fromEntries(Object.entries(merged).filter(([, station]) => station && typeof station === 'object'
    && (!agencyScope || station.agencyId === agencyScope)
    && station.active !== false && agencies?.[station.agencyId]?.profile?.active !== false).map(([id, station]) => {
    const nested = station.location && typeof station.location === 'object' ? station.location : {};
    const latitude = coordinate(nested.latitude) ?? coordinate(station.latitude);
    const longitude = coordinate(nested.longitude) ?? coordinate(station.longitude);
    const isSimulation = station.isSimulation === true || station.isSimulated === true || nested.isSimulation === true || nested.isSimulated === true || nested.source === 'SIMULATION_ONLY';
    return [id, { ...station, id, stationId: id, latitude, longitude, isSimulation,
      location: { ...nested, latitude, longitude, address: typeof station.location === 'string' ? station.location : nested.address || '', displayLabel: nested.displayLabel || station.name || id } }];
  }));
}

function requireAgencyDispatch(state, uid) {
  const city = state.server?.['City of Tabuk'];
  const user = city?.users?.[uid] ?? state.users?.[uid];
  if (user?.role !== 'AGENCY_ADMIN' || user.active !== true || user.authProvisioned !== true
    || !user.agencyId || city?.agency?.[user.agencyId]?.profile?.active !== true) fail('Active agency administrator required.', 403);
  return user;
}
function agencyIncident(state, user, incidentId) {
  const incident = state.incidents?.[incidentId];
  return incident && (incident.leadAgencyId === user.agencyId || incident.recommendedAgencies?.[user.agencyId] === true
    || Object.values(state.dispatch_assignments || {}).some(item => item.incidentId === incidentId && item.agencyId === user.agencyId));
}
// Response reports may be filed by any agency involved in the incident: the lead or a
// recommended agency, an agency whose staff acknowledged (responded to) it, or one whose team
// or responders were dispatched to it, including dispatches made by the Command Center.
const INVOLVEMENT_EVENTS = new Set(['INCIDENT_ACKNOWLEDGED', 'TEAM_DISPATCHED']);
function agencyInvolvedInIncident(state, agencyId, incidentId, incident, assignments = {}) {
  if (!agencyId || !incident) return false;
  const city = state.server?.['City of Tabuk'] || {};
  const agencyOfUser = uid => (city.users?.[uid] ?? state.users?.[uid])?.agencyId;
  if (incident.leadAgencyId === agencyId || incident.recommendedAgencies?.[agencyId] === true) return true;
  if (incident.acknowledgedByAgencyId === agencyId || Boolean(incident.agencyAcknowledgements?.[agencyId])) return true;
  if (incident.acknowledgedBy && agencyOfUser(incident.acknowledgedBy) === agencyId) return true;
  if (state.agency_incidents?.[agencyId]?.[incidentId] === true) return true;
  const events = { ...state.incident_events?.[incidentId], ...city.command_center?.incident_events?.[incidentId] };
  if (Object.values(events).some(event => INVOLVEMENT_EVENTS.has(event?.type) && event.isSimulation !== true
    && (event.agencyId === agencyId || agencyOfUser(event.actorId) === agencyId))) return true;
  const teamAgency = teamId => state.teams?.[teamId]?.agencyId || city.teams?.[teamId]?.agencyId
    || (city.agency?.[agencyId]?.teams?.[teamId] ? agencyId : undefined);
  return Object.values(assignments).some(item => item?.incidentId === incidentId && item.isSimulation !== true
    && (item.agencyId === agencyId || teamAgency(item.teamId) === agencyId));
}
// Resolving records who resolved (resolvedBy...); cancelling records closedBy... The Command
// Center's close of a resolved incident later records closedBy...
const outcomeFields = (status, uid, timestamp, { agencyId, agencyName }) => {
  const prefix = status === 'RESOLVED' ? 'resolved' : 'closed';
  return { [`${prefix}By`]: uid, [`${prefix}At`]: timestamp, [`${prefix}ByAgencyId`]: agencyId, [`${prefix}ByAgencyName`]: agencyName };
};
// Several teams, from one or more agencies, can respond to one incident. While another team is still on it (an
// assignment that is not finished), resolving finishes only the caller's part: a responder's own team, or an agency
// administrator's agency's teams. The last one to finish resolves the incident. The Command Center's resolve
// (applyCommandCenterClosure) still finishes every team.
const assignmentAgency = (state, item) => item.agencyId || state.teams?.[item.teamId]?.agencyId;
const ownsAssignment = (state, user, responder) => item => (responder ? item.teamId === user.teamId : assignmentAgency(state, item) === user.agencyId);
function othersStillResponding(state, incidentId, user, responder = false) {
  const owns = ownsAssignment(state, user, responder);
  return Object.values(state.dispatch_assignments || {}).some(item => item?.incidentId === incidentId && item.status
    && !CLOSED_ASSIGNMENT_STATUSES.includes(item.status) && !owns(item));
}
// Agency administrators acknowledge, dispatch, resolve and cancel. A responder (an active RESPONDER
// account, checked by the caller and passed as `responder`) may only resolve an incident their team
// is actively assigned to. A resolved incident waits for the Command Center, which closes it from
// the web console; agencies and responders never close.
function applyAgencyCommand(state, uid, input, ids, timestamp, responder = null) {
  const user = responder || requireAgencyDispatch(state, uid);
  if (input.action === 'close' && input.status === 'CLOSED') fail('Only the Command Center can close incidents.', 403);
  if (responder && (input.action !== 'close' || input.status !== 'RESOLVED')) fail('Responders can only resolve incidents.', 403);
  const incidentId = key(input.incidentId, 'incident ID');
  // Any agency may dispatch its own teams to an incident once it has acknowledged it; recommendations only guide.
  const incident = state.incidents?.[incidentId];
  if (!incident) fail('Incident no longer exists.');
  if (['CANCELLED', 'CLOSED'].includes(incident.status)) fail('Incident is already closed.');
  if (incident.status === 'RESOLVED') fail('Incident is already resolved. The Command Center closes it.');
  const activeAssignment = item => item.status && !['COMPLETED', 'CANCELLED', 'REJECTED', 'DECLINED', 'EXPIRED'].includes(item.status);
  const simulation = incident.isSimulation === true;
  const agencyName = state.server['City of Tabuk'].agency[user.agencyId].profile.name || user.agencyId;
  const attribution = { agencyId: user.agencyId, agencyName };
  let partOnly = false;
  if (input.action === 'acknowledge') {
    if (incident.agencyAcknowledgements?.[user.agencyId] || incident.acknowledgedByAgencyId === user.agencyId) return state;
    incident.agencyAcknowledgements ||= {};
    incident.agencyAcknowledgements[user.agencyId] = { ...attribution, acknowledgedAt: timestamp, acknowledgedBy: uid };
    if (!incident.acknowledgedAt) {
      incident.acknowledgedAt = timestamp; incident.acknowledgedBy = uid;
      incident.acknowledgedByAgencyId = user.agencyId; incident.acknowledgedByAgencyName = agencyName;
    }
  } else {
    if ((incident.version || 0) !== input.expectedVersion) fail('Incident changed. Refresh and review its latest details.', 409);
    if (input.action === 'dispatch') {
      if (!incident.agencyAcknowledgements?.[user.agencyId] && incident.acknowledgedByAgencyId !== user.agencyId) fail('Your agency must acknowledge this incident before dispatching a team.', 403);
      const teamId = key(input.teamId, 'team ID'); const team = state.teams?.[teamId];
      if (!team || team.agencyId !== user.agencyId) fail('You may dispatch teams only from your agency.', 403);
      // Read the team the way the dispatch screen shows it: the agency's own team record wins
      // over the root copy, whose status can be left at DISPATCHED after an assignment ends.
      const current = { ...team, ...state.server['City of Tabuk'].agency[user.agencyId].teams?.[teamId] };
      if (current.active !== true) fail('Team is inactive.');
      if (Boolean(current.isSimulation) !== simulation) fail('Simulation and live operations must use separate teams.');
      // Readiness alone decides dispatch; responder GPS location is not required.
      if (current.status !== 'AVAILABLE') fail('Team is not marked available.');
      if (Object.values(state.dispatch_assignments || {}).some(item => item.teamId === teamId && activeAssignment(item))) fail('Team already has an active assignment.');
      state.dispatch_assignments ||= {};
      state.dispatch_assignments[ids.assignmentId] = { incidentId, teamId, agencyId: user.agencyId, agencyName, status: 'PENDING_ACKNOWLEDGMENT', assignedBy: uid, assignedAt: timestamp, isSimulation: simulation };
      for (const [collection, parent, child] of [['incident_assignments', incidentId, ids.assignmentId], ['team_assignments', teamId, ids.assignmentId], ['agency_incidents', user.agencyId, incidentId]]) {
        state[collection] ||= {}; state[collection][parent] ||= {}; state[collection][parent][child] = true;
      }
      state.notification_jobs ||= {};
      state.notification_jobs[ids.jobId] = { incidentId, assignmentId: ids.assignmentId, targetType: 'TEAM', targetId: teamId, status: simulation ? 'SIMULATED' : 'PENDING', attempts: 0, createdAt: timestamp, isSimulation: simulation };
      team.status = 'DISPATCHED';
      if (['RECEIVED', 'VERIFIED'].includes(incident.status)) incident.status = 'DISPATCHED';
    } else if (input.action === 'close') {
      if (responder) {
        const assigned = Object.values(state.dispatch_assignments || {}).some(item => item.incidentId === incidentId && user.teamId && item.teamId === user.teamId && activeAssignment(item));
        if (!assigned) fail('Your team must be assigned to this incident before you can resolve it.', 403);
      } else if (input.status === 'RESOLVED') {
        const dispatchedOwnTeam = Object.values(state.dispatch_assignments || {}).some(item => item.incidentId === incidentId && item.agencyId === user.agencyId && Boolean(item.isSimulation) === simulation);
        if (!dispatchedOwnTeam) fail('Your agency must dispatch one of its own teams to this incident before resolving it.', 403);
      } else if (incident.leadAgencyId !== user.agencyId) fail('Only the lead agency can cancel this incident.', 403);
      if (!['RESOLVED', 'CANCELLED'].includes(input.status)) fail('Invalid closing status.');
      partOnly = input.status === 'RESOLVED' && othersStillResponding(state, incidentId, user, Boolean(responder));
      const owns = ownsAssignment(state, user, Boolean(responder));
      const finishing = Object.keys(state.dispatch_assignments || {}).filter(assignmentId => {
        const item = state.dispatch_assignments[assignmentId];
        return item?.incidentId === incidentId && activeAssignment(item) && (!partOnly || owns(item));
      });
      if (partOnly && !finishing.length) fail("Your agency's teams are already done. The incident is resolved when the other teams finish.", 409);
      for (const assignment of finishing.map(assignmentId => state.dispatch_assignments[assignmentId])) {
        assignment.status = input.status === 'RESOLVED' ? 'COMPLETED' : 'CANCELLED'; assignment.completedAt = timestamp;
        const team = state.teams?.[assignment.teamId];
        if (team?.active === true && (!simulation || team.isSimulation) && ['DISPATCHED', 'BUSY', 'ON_SCENE', 'EN_ROUTE', 'RESPONDING'].includes(team.status)
          && !Object.values(state.dispatch_assignments).some(other => other.teamId === assignment.teamId && activeAssignment(other))) team.status = 'AVAILABLE';
      }
      releasePatrolUnits(state, Object.values(state.dispatch_assignments || {}).filter(item => item.incidentId === incidentId).map(item => item.teamId), timestamp);
      for (const job of Object.values(state.notification_jobs || {})) {
        if (job.incidentId === incidentId && job.status === 'PENDING' && (!partOnly || finishing.includes(job.assignmentId))) { job.status = 'CANCELLED'; job.cancelledAt = timestamp; }
      }
      const points = state.server?.['City of Tabuk']?.responder_locations || {};
      for (const [responderUid, point] of Object.entries(points)) {
        const assignment = state.dispatch_assignments?.[point.assignmentId];
        if (point.mode === 'ASSIGNMENT' && assignment?.incidentId === incidentId &&
          assignment.teamId === point.teamId && !activeAssignment(assignment)) delete points[responderUid];
      }
      if (!partOnly) {
        incident.status = input.status;
        Object.assign(incident, outcomeFields(input.status, uid, timestamp, attribution));
      }
    } else fail('Unsupported agency command.');
  }
  incident.version = (incident.version || 0) + 1; incident.updatedAt = timestamp;
  if (input.action === 'close' && !partOnly) {
    const commandCenter = state.server['City of Tabuk'].command_center;
    const closure = { status: incident.status, ...outcomeFields(input.status, uid, timestamp, attribution), version: incident.version, updatedAt: timestamp };
    if (commandCenter?.incidents?.[incidentId]) Object.assign(commandCenter.incidents[incidentId], closure);
    for (const [feedId, entry] of Object.entries(commandCenter?.incident_feed || {})) {
      if (entry && typeof entry === 'object' && (entry.incidentId || feedId) === incidentId) Object.assign(entry, closure);
    }
  }
  const type = input.action === 'dispatch' ? 'TEAM_DISPATCHED' : partOnly ? (responder ? 'TEAM_RESPONSE_RESOLVED' : 'AGENCY_RESPONSE_RESOLVED')
    : input.action === 'close' ? `INCIDENT_${input.status}` : 'INCIDENT_ACKNOWLEDGED';
  const detail = input.action === 'dispatch' ? { assignmentId: ids.assignmentId, teamId: input.teamId }
    : partOnly && responder ? { teamId: user.teamId } : {};
  state.incident_events ||= {}; state.incident_events[incidentId] ||= {};
  state.incident_events[incidentId][ids.eventId] = { type, actorId: uid, timestamp, isSimulation: simulation, ...attribution, ...detail };
  state.audit_logs ||= {}; state.audit_logs[ids.auditId] = { action: type, actorId: uid, resourceId: incidentId, timestamp, isSimulation: simulation, ...attribution, ...detail };
  return state;
}
// The Command Center ends an incident: RESOLVED (field work done, teams released), CANCELLED (final) or CLOSED (final
// sign-off on a resolved incident). Same rules as the web's buildIncidentClosure, which used to write this from the
// browser; running it here means database rules can't refuse it. Agency checks (lead agency, own team) don't apply.
const COMMAND_ROLES = ['SYSTEM_ADMIN', 'COMMAND_ADMIN'];
// An active Command Center or System Administrator account (the city profile wins over the older root copy).
function requireCommandCenter(state, uid) {
  const city = state.server?.['City of Tabuk'] || {};
  const user = city.users?.[uid] ?? state.users?.[uid];
  if (!(user?.active === true && COMMAND_ROLES.includes(user.role))) fail('Command Center access is required.', 403);
  const attribution = { agencyId: user.agencyId || null, agencyName: (user.agencyId && city.agency?.[user.agencyId]?.profile?.name) || user.agencyId || 'Command Center' };
  return { city, user, attribution };
}
const INCIDENT_PRIORITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const RESPONSE_FINISHED = ['RESOLVED', 'CANCELLED', 'CLOSED'];

// The Command Center acknowledges, dispatches any agency's team, or changes an incident's priority. Same rules as the
// web's buildIncidentAcknowledgement, buildDispatch and buildIncidentPriorityChange, which used to write these from
// the browser. Input: { action: 'acknowledge' | 'dispatch' | 'priority', incidentId, teamId?, priority?, expectedVersion? }.
function applyCommandCenterCommand(state, uid, input, ids, timestamp) {
  const { city, attribution } = requireCommandCenter(state, uid);
  const incidentId = key(input?.incidentId, 'incident ID');
  const incident = state.incidents?.[incidentId];
  if (!incident) fail('Incident no longer exists.', 404);
  const simulation = incident.isSimulation === true;
  let type; let detail = {};
  if (input.action === 'acknowledge') {
    // The first acknowledgement is kept; acknowledging again, or a finished incident, changes nothing.
    if (RESPONSE_FINISHED.includes(incident.status) || incident.status === 'ACKNOWLEDGED' || (Number.isFinite(incident.acknowledgedAt) && incident.acknowledgedAt > 0)) return state;
    Object.assign(incident, { acknowledgedAt: timestamp, acknowledgedBy: uid, acknowledgedByAgencyId: attribution.agencyId, acknowledgedByAgencyName: attribution.agencyName });
    type = 'INCIDENT_ACKNOWLEDGED';
  } else if (input.action === 'dispatch') {
    if (RESPONSE_FINISHED.includes(incident.status)) fail('Resolved or closed incidents cannot be dispatched.', 409);
    if ((incident.version || 0) !== input.expectedVersion) fail('Incident changed. Review its latest details before dispatching.', 409);
    const teamId = key(input.teamId, 'team ID');
    const team = state.teams?.[teamId];
    // The agency's current profile decides whether it is active; the old root agencies/ copy only when there is none.
    const agencyProfile = city.agency?.[team?.agencyId]?.profile;
    const agencyActive = agencyProfile ? agencyProfile.active === true : state.agencies?.[team?.agencyId]?.active === true;
    if (!team || !agencyActive) fail('Team agency is inactive or missing.');
    // The agency's own team record wins over the root copy, as on the agency dispatch screen.
    const current = { ...team, ...city.agency?.[team.agencyId]?.teams?.[teamId] };
    if (current.active !== true || current.removedAt) fail('Team is inactive.');
    if (Boolean(current.isSimulation) !== simulation) fail('Simulation and live operations must use separate teams.');
    if (current.status !== 'AVAILABLE') fail('Team is not marked available.');
    if (Object.values(state.dispatch_assignments || {}).some(item => item.teamId === teamId && item.status && !CLOSED_ASSIGNMENT_STATUSES.includes(item.status))) fail('Team already has an active assignment.');
    const agencyName = agencyProfile?.name || state.agencies?.[team.agencyId]?.name || team.agencyId;
    state.dispatch_assignments ||= {};
    state.dispatch_assignments[ids.assignmentId] = { incidentId, teamId, agencyId: team.agencyId, agencyName, status: 'PENDING_ACKNOWLEDGMENT', assignedBy: uid, assignedAt: timestamp, isSimulation: simulation };
    for (const [collection, parent, child] of [['incident_assignments', incidentId, ids.assignmentId], ['team_assignments', teamId, ids.assignmentId], ['agency_incidents', team.agencyId, incidentId]]) {
      state[collection] ||= {}; state[collection][parent] ||= {}; state[collection][parent][child] = true;
    }
    state.notification_jobs ||= {};
    state.notification_jobs[ids.jobId] = { incidentId, assignmentId: ids.assignmentId, targetType: 'TEAM', targetId: teamId, status: simulation ? 'SIMULATED' : 'PENDING', attempts: 0, createdAt: timestamp, isSimulation: simulation };
    team.status = 'DISPATCHED';
    if (city.agency?.[team.agencyId]?.teams?.[teamId]) city.agency[team.agencyId].teams[teamId].status = 'DISPATCHED';
    if (['RECEIVED', 'VERIFIED'].includes(incident.status)) incident.status = 'DISPATCHED';
    type = 'TEAM_DISPATCHED';
    // The dispatch is attributed to the team's agency, as before.
    Object.assign(attribution, { agencyId: team.agencyId, agencyName });
    detail = { assignmentId: ids.assignmentId, teamId };
  } else if (input.action === 'priority') {
    if (!INCIDENT_PRIORITIES.includes(input.priority)) fail('Choose Critical, High, Medium or Low priority.');
    if (RESPONSE_FINISHED.includes(incident.status)) fail('Resolved or closed incidents cannot change priority.', 409);
    if ((incident.version || 0) !== input.expectedVersion) fail('Incident changed. Review its latest details before changing the priority.', 409);
    if (incident.priority === input.priority) return state;
    detail = { fromPriority: incident.priority || null, toPriority: input.priority };
    Object.assign(incident, { priority: input.priority, priorityChangedAt: timestamp, priorityChangedBy: uid });
    type = 'PRIORITY_CHANGED';
  } else fail('Unsupported Command Center command.');
  incident.version = (incident.version || 0) + 1; incident.updatedAt = timestamp;
  state.incident_events ||= {}; state.incident_events[incidentId] ||= {};
  state.incident_events[incidentId][ids.eventId] = { type, actorId: uid, timestamp, isSimulation: simulation, ...attribution, ...detail };
  state.audit_logs ||= {}; state.audit_logs[ids.auditId] = { action: type, actorId: uid, resourceId: incidentId, timestamp, isSimulation: simulation, ...attribution, ...detail };
  return state;
}
export { applyCommandCenterCommand };

function applyCommandCenterClosure(state, uid, input, ids, timestamp) {
  const { city, attribution } = requireCommandCenter(state, uid);
  const status = input?.status;
  if (!['RESOLVED', 'CANCELLED', 'CLOSED'].includes(status)) fail('Invalid closing status.');
  const incidentId = key(input.incidentId, 'incident ID');
  const incident = state.incidents?.[incidentId];
  if (!incident) fail('Incident no longer exists.', 404);
  if (['CANCELLED', 'CLOSED'].includes(incident.status)) fail('Incident is already closed.', 409);
  if (status === 'CLOSED' && incident.status !== 'RESOLVED') fail('Only resolved incidents can be closed.', 409);
  if (status !== 'CLOSED' && incident.status === 'RESOLVED') fail('Incident is already resolved.', 409);
  if ((incident.version || 0) !== input.expectedVersion) fail('Incident changed. Review its latest details before closing.', 409);
  const simulation = incident.isSimulation === true;
  const activeAssignment = item => item.status && !CLOSED_ASSIGNMENT_STATUSES.includes(item.status);
  for (const assignment of Object.values(state.dispatch_assignments || {})) {
    if (assignment.incidentId !== incidentId || !activeAssignment(assignment)) continue;
    assignment.status = status === 'CANCELLED' ? 'CANCELLED' : 'COMPLETED'; assignment.completedAt = timestamp;
    const team = state.teams?.[assignment.teamId];
    if (team?.active === true && (!simulation || team.isSimulation) && ['DISPATCHED', 'BUSY', 'ON_SCENE', 'EN_ROUTE', 'RESPONDING'].includes(team.status)
      && !Object.values(state.dispatch_assignments).some(other => other.teamId === assignment.teamId && activeAssignment(other))) team.status = 'AVAILABLE';
  }
  releasePatrolUnits(state, Object.values(state.dispatch_assignments || {}).filter(item => item.incidentId === incidentId).map(item => item.teamId), timestamp);
  for (const job of Object.values(state.notification_jobs || {})) if (job.incidentId === incidentId && job.status === 'PENDING') { job.status = 'CANCELLED'; job.cancelledAt = timestamp; }
  const points = city.responder_locations || {};
  for (const [responderUid, point] of Object.entries(points)) {
    const assignment = state.dispatch_assignments?.[point?.assignmentId];
    if (point?.mode === 'ASSIGNMENT' && assignment?.incidentId === incidentId && assignment.teamId === point.teamId && !activeAssignment(assignment)) delete points[responderUid];
  }
  // Incidents resolved before closing was separate keep their resolver in the closedBy fields: move it on close.
  const legacy = status === 'CLOSED' && !incident.resolvedAt && incident.closedAt
    ? { resolvedBy: incident.closedBy ?? null, resolvedAt: incident.closedAt, resolvedByAgencyId: incident.closedByAgencyId ?? null, resolvedByAgencyName: incident.closedByAgencyName ?? null }
    : {};
  const outcome = { ...legacy, ...outcomeFields(status, uid, timestamp, attribution) };
  Object.assign(incident, outcome, { status, version: (incident.version || 0) + 1, updatedAt: timestamp });
  const commandCenter = city.command_center;
  const closure = { status, ...outcome, version: incident.version, updatedAt: timestamp };
  if (commandCenter?.incidents?.[incidentId]) Object.assign(commandCenter.incidents[incidentId], closure);
  for (const [feedId, entry] of Object.entries(commandCenter?.incident_feed || {})) {
    if (entry && typeof entry === 'object' && (entry.incidentId || feedId) === incidentId) Object.assign(entry, closure);
  }
  const type = `INCIDENT_${status}`;
  state.incident_events ||= {}; state.incident_events[incidentId] ||= {};
  state.incident_events[incidentId][ids.eventId] = { type, actorId: uid, timestamp, isSimulation: simulation, ...attribution };
  state.audit_logs ||= {}; state.audit_logs[ids.auditId] = { action: type, actorId: uid, resourceId: incidentId, timestamp, isSimulation: simulation, ...attribution };
  return state;
}
export { applyCommandCenterClosure };

// An agency can have several types. The first one is also kept as its main `type`.
const AGENCY_TYPES = ['PUBLIC_SAFETY', 'FIRE', 'RESCUE', 'POLICE', 'MEDICAL', 'DISASTER', 'OTHER'];
function agencyTypes(input) {
  const raw = Array.isArray(input?.types) ? input.types : [input?.type];
  const types = [...new Set(raw.map(value => str(value, 'agency type')))];
  if (!types.length) fail('Choose at least one agency type.');
  if (types.some(type => !AGENCY_TYPES.includes(type))) fail('Invalid agency type.');
  return types;
}
export { AGENCY_TYPES, agencyTypes };
const CLOSED_ASSIGNMENT_STATUSES = ['COMPLETED', 'CANCELLED', 'REJECTED', 'DECLINED', 'EXPIRED'];

// One-person patrol units (see createPatrolUnit) end with their incident: once a unit has no active assignment left,
// its responder is back to "not on a team" and the unit is removed (kept for reports, hidden everywhere else).
// The web Command Center does the same in domain/emergency/incidentCommands.js (buildIncidentClosure).
function releasePatrolUnits(state, teamIds, timestamp) {
  const city = state.server?.['City of Tabuk'];
  for (const teamId of new Set(teamIds.filter(Boolean))) {
    const root = state.teams?.[teamId];
    const agency = city?.agency?.[root?.agencyId];
    const team = agency?.teams?.[teamId];
    if (!team?.patrol || team.removedAt) continue;
    if (Object.values(state.dispatch_assignments || {}).some(item => item.teamId === teamId && item.status && !CLOSED_ASSIGNMENT_STATUSES.includes(item.status))) continue;
    for (const [memberUid, member] of Object.entries(agency.members || {})) {
      if (member?.teamId !== teamId) continue;
      member.teamId = null;
      if (city.users?.[memberUid]?.teamId === teamId) Object.assign(city.users[memberUid], { teamId: null, updatedAt: timestamp });
    }
    Object.assign(team, { active: false, status: 'UNAVAILABLE', leaderUid: null, removedAt: timestamp, updatedAt: timestamp });
    Object.assign(root, { active: false, status: 'UNAVAILABLE', removedAt: timestamp, updatedAt: timestamp });
  }
}

export { releasePatrolUnits };
export { CLOSED_ASSIGNMENT_STATUSES, VEHICLE_TYPES, VEHICLE_STATUSES, RESPONDER_POSITIONS, TEAM_TYPES, vehicleInput, teamSetupInput };
export { roles, retiredRoleTargets, fail, str, key, code, email, hotline, stationInput, responderInput, responderProfileInput, stationMapRecords, requireAgencyDispatch, agencyIncident, agencyInvolvedInIncident, applyAgencyCommand, othersStillResponding, publicHotlines, syncPublicHotlines };
