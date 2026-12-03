import { CITY } from '../config/data-paths.js';
import { fail, str, key, code, email, hotline, stationInput, responderInput, responderProfileInput, agencyTypes } from './rules/agency.rules.js';
import { requireAgencyDispatch, applyAgencyCommand, othersStillResponding, syncPublicHotlines, retiredRoleTargets, stationMapRecords, vehicleInput, teamSetupInput, CLOSED_ASSIGNMENT_STATUSES } from './rules/agency.rules.js';
import { INCIDENT_TYPES, normalizeIncidentType } from './rules/incident.rules.js';

// The emergencies an agency responds to. At least one is required, so incidents can be routed to it.
const emergencyTypes = input => {
  const raw = Array.isArray(input?.emergencyTypes) ? input.emergencyTypes : [];
  const list = [...new Set(raw.map(value => normalizeIncidentType(str(value, 'emergency type'))))];
  if (!list.length) fail('Choose at least one emergency the agency responds to.');
  if (list.some(type => !INCIDENT_TYPES.includes(type))) fail('Invalid emergency type.');
  return list;
};

const hasActiveAssignment = (state, teamId) => Object.values(state.dispatch_assignments || {})
  .some(item => item.incidentId && item.teamId === teamId && item.status && !CLOSED_ASSIGNMENT_STATUSES.includes(item.status));
// Removed stations stay in the data for past reports but cannot be assigned again.
const activeStation = (agency, stationId) => Boolean(agency?.stations?.[stationId]) && agency.stations[stationId].active !== false;
const activeStations = stations => Object.fromEntries(Object.entries(stations || {}).filter(([, station]) => station?.active !== false));
// One Driver per team: their live position draws the team's vehicle on the map.
const teamHasOtherDriver = (agency, users, teamId, exceptUid) => Object.entries(agency?.members || {}).some(([memberUid, member]) =>
  memberUid !== exceptUid && (member?.teamId || users?.[memberUid]?.teamId) === teamId && (member?.position || users?.[memberUid]?.position) === 'DRIVER');
// The type of a team's vehicle (FIRE_TRUCK, AMBULANCE…), or null. The maps draw it when a responder's point has no marker.
const teamVehicleType = (agency, team) => {
  const vehicle = team?.vehicleId ? agency?.vehicles?.[team.vehicleId] : null;
  return vehicle && vehicle.active !== false ? vehicle.type || null : null;
};
// Command Center screens and dispatch read the root team copy, so team details are copied there too.
const mirrorTeam = (state, agencyId, teamId) => {
  const agency = state.server['City of Tabuk'].agency[agencyId];
  const team = agency.teams[teamId];
  const root = state.teams?.[teamId];
  if (root?.agencyId && root.agencyId !== agencyId) return;
  state.teams ||= {};
  state.teams[teamId] = { ...root, agencyId, name: team.name ?? null, stationId: team.stationId ?? null, vehicleId: team.vehicleId ?? null,
    vehicleType: teamVehicleType(agency, team), patrol: team.patrol === true ? true : null, patrolUid: team.patrolUid ?? null, updatedAt: team.updatedAt ?? null };
};
// Every administrator can create and choose Command Center stations. An agency administrator's writes stay in their agency.
const commandAccess = operator => {
  if (!['AGENCY_ADMIN', 'COMMAND_ADMIN', 'SYSTEM_ADMIN'].includes(operator?.role)) fail('Administrator permission required.', 403);
  return operator.role === 'AGENCY_ADMIN' ? operator.agencyId : null;
};

// Removed teams stay in the data for past reports but can't be changed, joined or dispatched.
const liveTeam = (agency, teamId) => (agency?.teams?.[teamId] && !agency.teams[teamId].removedAt ? agency.teams[teamId] : null);
// Gives a team a vehicle from its station (or none). The team's previous vehicle is freed. A vehicle used by another
// team is taken from it, unless refuseTaken. Changing a busy team's vehicle is refused.
function setTeamVehicle({ state, agency, agencyId, teamId, vehicleId, timestamp, refuseTaken = false }) {
  const team = agency.teams[teamId];
  if ((team.vehicleId || null) === vehicleId) return;
  if (hasActiveAssignment(state, teamId)) fail(`${team.name || 'The team'} is on an active assignment. Finish it before changing its vehicle.`);
  const vehicle = vehicleId ? agency.vehicles?.[vehicleId] : null;
  if (vehicleId && (!vehicle || vehicle.active === false)) fail('Vehicle does not belong to this agency.', 403);
  if (vehicle && (!team.stationId || vehicle.stationId !== team.stationId)) fail('Choose a vehicle and team at the same station.');
  const holder = vehicle?.teamId && vehicle.teamId !== teamId ? agency.teams?.[vehicle.teamId] : null;
  if (holder) {
    if (refuseTaken) fail(`${vehicle.unitCode} is used by ${holder.name || 'another team'}. Remove it there first.`);
    if (hasActiveAssignment(state, vehicle.teamId)) fail(`${holder.name || 'Its team'} is on an active assignment. Finish it before moving ${vehicle.unitCode}.`);
    Object.assign(holder, { vehicleId: null, updatedAt: timestamp });
    mirrorTeam(state, agencyId, vehicle.teamId);
  }
  const previous = team.vehicleId ? agency.vehicles?.[team.vehicleId] : null;
  if (previous) Object.assign(previous, { teamId: null, updatedAt: timestamp });
  if (vehicle) Object.assign(vehicle, { teamId, updatedAt: timestamp });
  Object.assign(team, { vehicleId, updatedAt: timestamp });
  mirrorTeam(state, agencyId, teamId);
}

// A one-person unit for a patrolling responder (not on a team) about to be dispatched. Called inside the dispatch
// transaction; the dispatch checks that follow (acknowledged incident, agency boundary) still apply.
function createPatrolUnit(state, uid, input, teamId, timestamp) {
  const city = state.server?.['City of Tabuk'];
  const operator = city?.users?.[uid];
  if (operator?.role !== 'AGENCY_ADMIN' || operator.active !== true) fail('Only agency administrators can dispatch a patrolling responder.', 403);
  const agencyId = operator.agencyId;
  const agency = city.agency?.[agencyId];
  if (agency?.profile?.active !== true) fail('An active agency is required.');
  const responderUid = key(input.responderUid, 'responder');
  const user = city.users?.[responderUid];
  const member = agency.members?.[responderUid];
  if (!user || !member || user.role !== 'RESPONDER' || user.agencyId !== agencyId) fail('Responder does not belong to this agency.', 403);
  if (user.active === false || member.active === false) fail('This responder is inactive.');
  if (member.teamId || user.teamId) fail('This responder is on a team. Dispatch their team instead.');
  const name = user.displayName || member.displayName || 'Responder';
  agency.teams ||= {};
  agency.teams[teamId] = { name: `Patrol · ${name}`, stationId: member.stationId || user.stationId || null, teamType: 'GENERAL', active: true, status: 'AVAILABLE',
    patrol: true, patrolUid: responderUid, leaderUid: responderUid, createdAt: timestamp, createdBy: uid, updatedAt: timestamp };
  Object.assign(user, { teamId, updatedAt: timestamp });
  member.teamId = teamId;
  mirrorTeam(state, agencyId, teamId);
  return teamId;
}

function createAgencyManagement(context) {
  const { repo, auth, id, now, permit, actor, mutate, pending } = context;
  // Team and vehicle changes run at root scope: they check active assignments and update the root team copy.
  async function agencyTransact(uid, agencyId, action, resourceId, change) {
    const auditId = id(); const timestamp = now();
    await repo.transact('/', state => {
      const city = state?.server?.['City of Tabuk'];
      permit(city?.users?.[uid] ?? state?.users?.[uid], agencyId);
      const agency = city?.agency?.[agencyId];
      if (agency?.profile?.active !== true) fail('An active agency is required.');
      const details = change({ state, city, agency, timestamp }) || {};
      city.command_center ||= {}; city.command_center.audit_logs ||= {};
      city.command_center.audit_logs[auditId] = { actorUid: uid, agencyId, action, resourceId, ...details, timestamp };
      return state;
    });
  }
  return {
    // Rebuilds server/City of Tabuk/public_hotlines from the current agencies and stations (run once at startup, so
    // hotlines saved before the list existed are published too).
    async syncPublicHotlines() {
      await repo.transact(CITY, state => {
        if (!state) return state;
        syncPublicHotlines(state);
        return state;
      });
    },
    async stationDirectory(uid) {
      const operator = await actor(uid);
      const [legacy, shared, agencies, commandStations] = await Promise.all([repo.read('stations'), repo.read(`${CITY}/stations`), repo.read(`${CITY}/agency`), repo.read(`${CITY}/command_stations`)]);
      // Command Center stations have no agency: command administrators see all of them, and an agency administrator
      // sees only the one they deploy from, attached to their agency.
      const scope = operator.role === 'AGENCY_ADMIN' ? operator.agencyId : null;
      const own = scope && operator.stationSource === 'COMMAND_CENTER' ? commandStations?.[operator.stationId] : null;
      const commandRecords = !scope ? activeStations(commandStations)
        : own && own.active !== false ? { [operator.stationId]: { ...own, agencyId: scope } } : {};
      return { data: stationMapRecords(legacy || {}, { ...(shared || {}), ...commandRecords }, agencies || {}, scope) };
    },
    // Public details of every agency for directories and incident cards: no members, emails or invitations.
    async agencyDirectory(uid) {
      await actor(uid);
      const agencies = await repo.read(`${CITY}/agency`) || {};
      return { data: Object.fromEntries(Object.entries(agencies).filter(([, agency]) => agency?.profile).map(([agencyId, { profile }]) => [agencyId, {
        id: agencyId, name: profile.name || agencyId, type: profile.type || '', types: profile.types || (profile.type ? [profile.type] : []), emergencyTypes: profile.emergencyTypes || [], active: profile.active === true, hotline: profile.hotline || '',
      }])) };
    },
    // The agency's own administrator or a System Administrator. An empty hotline removes it.
    async updateAgencyHotline(uid, agencyId, input) {
      agencyId = code(agencyId);
      const value = hotline(input?.hotline);
      await mutate(uid, agencyId, false, 'AGENCY_HOTLINE_UPDATED', null, state => {
        const profile = state.agency?.[agencyId]?.profile;
        if (!profile) fail('Agency not found.', 404);
        if (value) profile.hotline = value; else delete profile.hotline;
      });
      return { message: value ? 'Hotline saved.' : 'Hotline removed.' };
    },
    async consolidateAccountRole(uid) {
      const original = await context.profile(uid);
      if (!original || !retiredRoleTargets[original.role]) return { migrated: false };
      // The route uses the verified token UID, never a caller-supplied account ID.
      const account = await auth.getUser(uid);
      if (account.disabled || !account.email || (original.email && account.email.toLowerCase() !== original.email.toLowerCase())) fail('Unable to verify the existing account.', 403);
      const auditId = id();
      await repo.transact('/', state => {
        const city = state?.server?.['City of Tabuk'];
        const current = city?.users?.[uid] ?? state?.users?.[uid];
        const target = retiredRoleTargets[current?.role];
        if (!target) return state;
        const revoked = [state.admin_invitations, state.agency_invitations, city?.agency_invitations].some(collection => Object.values(collection || {}).some(item => item.uid === uid && item.status === 'REVOKED'));
        if (current.email && current.email.toLowerCase() !== account.email.toLowerCase()) fail('Account changed. Sign in again.', 409);
        if (target === 'AGENCY_ADMIN' && !city?.agency?.[current.agencyId]?.profile) fail('Agency setup is required before this account can be migrated.', 409);
        const migrate = value => {
          if (!value || !retiredRoleTargets[value.role]) return;
          value.role = retiredRoleTargets[value.role];
          if (value.role === 'AGENCY_ADMIN') value.authProvisioned = true;
          if (revoked) value.active = false;
        };
        migrate(state.users?.[uid]); migrate(city?.users?.[uid]);
        for (const agency of Object.values(city?.agency || {})) migrate(agency.members?.[uid]);
        for (const collection of [state.admin_invitations, state.agency_invitations, city?.agency_invitations]) {
          for (const item of Object.values(collection || {})) if (item.uid === uid) {
            if (retiredRoleTargets[item.role]) item.role = retiredRoleTargets[item.role];
            if (retiredRoleTargets[item.intendedRole]) item.intendedRole = retiredRoleTargets[item.intendedRole];
          }
        }
        state.audit_logs ||= {};
        state.audit_logs[auditId] = { action: 'ACCOUNT_ROLE_CONSOLIDATED', actorId: uid, resourceId: uid, role: target, timestamp: now() };
        return state;
      });
      return { migrated: true };
    },
    async ownerSession(uid) {
      const user = await actor(uid); permit(user, null, true);
      return { profile: { displayName: user.displayName || 'Owner', email: user.email || '', role: user.role, active: user.active }, serverName: 'City of Tabuk' };
    },
    async ownerList(uid) {
      permit(await actor(uid), null, true);
      return this.list(uid);
    },
    async createAgencyAdmin(uid, agencyId, input) {
      agencyId = code(agencyId);
      permit(await actor(uid), agencyId, true);
      const details = responderInput({ ...input, role: 'RESPONDER' });
      const validate = state => {
        const agency = state.agency?.[agencyId];
        if (!agency?.profile?.active) fail('An active agency is required.');
        if (details.stationId && !activeStation(agency, details.stationId)) fail('Station does not belong to this agency.');
        if (Object.values(state.users || {}).some(user => user.email?.toLowerCase() === details.email)
          || Object.values(state.agency_invitations || {}).some(item => item.email === details.email && (pending(item) || item.status === 'ACTIVE'))) fail('An account or invitation already exists for this email.', 409);
        return agency;
      };
      validate({ agency: { [agencyId]: await repo.read(`${CITY}/agency/${agencyId}`) }, users: await repo.read(`${CITY}/users`), agency_invitations: await repo.read(`${CITY}/agency_invitations`) });
      let account;
      try { account = await auth.createUser({ email: details.email, displayName: details.displayName, password: input.password, emailVerified: false }); }
      catch (error) {
        if (error.code === 'auth/email-already-exists') fail('This email already has a Firebase account. Use the invitation flow to link an existing account.', 409);
        if (['auth/invalid-password', 'auth/password-does-not-meet-requirements'].includes(error.code) || /PASSWORD_DOES_NOT_MEET_REQUIREMENTS/.test(error.message || '')) fail('Password does not meet the Firebase password requirements.');
        if (error.code === 'auth/invalid-email') fail('Invalid email.');
        throw error;
      }
      const targetUid = key(account.uid, 'Firebase Auth UID');
      const user = { ...details, role: 'AGENCY_ADMIN', agencyId, authProvisioned: true, createdBy: uid, createdAt: now(), approvedBy: uid, approvedAt: now() };
      try {
        await mutate(uid, agencyId, true, 'AGENCY_ADMIN_CREATED', targetUid, state => {
          const agency = validate(state); state.users ||= {}; agency.members ||= {};
          if (state.users[targetUid] || agency.members[targetUid]) fail('Existing account cannot be overwritten.', 409);
          state.users[targetUid] = user; agency.members[targetUid] = user;
        });
      } catch (error) {
        let saved;
        try { saved = await repo.read(`${CITY}/users/${targetUid}`); }
        catch { fail('Unable to confirm account creation. Check the Firebase account before retrying.', 503); }
        if (saved?.createdBy !== uid || saved?.role !== 'AGENCY_ADMIN' || saved?.agencyId !== agencyId || saved?.email !== details.email) {
          try { await auth.deleteUser(targetUid); }
          catch { fail('Account data could not be saved or the new login removed. Resolve the Firebase account before retrying.', 503); }
          throw error;
        }
      }
      return { uid: targetUid, agencyId, message: 'Agency administrator account created. Share the initial credentials securely. No email was sent.' };
    },
    // System Administrators set which emergencies an existing agency responds to.
    async setAgencyEmergencies(uid, agencyId, input) {
      agencyId = code(agencyId);
      const emergencies = emergencyTypes(input);
      await mutate(uid, agencyId, true, 'AGENCY_EMERGENCIES_SAVED', null, state => {
        const agency = state.agency?.[agencyId];
        if (!agency?.profile) fail('Agency not found.', 404);
        agency.profile.emergencyTypes = emergencies;
        agency.profile.updatedAt = now();
      });
      return { message: 'Emergencies saved.' };
    },
    // Every administrator creates their own Command Center stations and places them on the map.
    async createCommandStation(uid, input) {
      const operator = await actor(uid);
      const agencyId = commandAccess(operator);
      const value = stationInput(input || {});
      const stationId = id();
      const timestamp = now();
      await mutate(uid, agencyId, false, 'COMMAND_STATION_CREATED', null, state => {
        state.command_stations ||= {};
        state.command_stations[stationId] = { ...value, active: true, createdBy: uid, createdAt: timestamp };
      }, true);
      return { id: stationId, message: 'Station created. You can now choose it as your station.' };
    },
    async commandStations(uid) {
      const operator = await actor(uid);
      commandAccess(operator);
      const stations = await repo.read(`${CITY}/command_stations`) || {};
      return { data: Object.fromEntries(Object.entries(stations).filter(([, station]) => station?.active !== false).map(([stationId, station]) => [stationId, { ...station, id: stationId }])) };
    },
    // An agency administrator chooses an active station of their agency or one they created in the Command Center, or none.
    async setAdminStation(uid, input) {
      const operator = await actor(uid);
      const role = operator?.role;
      if (!['AGENCY_ADMIN', 'COMMAND_ADMIN', 'SYSTEM_ADMIN'].includes(role)) fail('Only administrators can choose their station.', 403);
      const agencyId = role === 'AGENCY_ADMIN' ? operator.agencyId : null;
      const stationId = input?.stationId ? key(input.stationId, 'station ID') : null;
      await mutate(uid, agencyId, false, 'ADMIN_STATION_SAVED', uid, state => {
        const user = state.users?.[uid];
        if (!user || user.role !== role || (role === 'AGENCY_ADMIN' && user.agencyId !== agencyId)) fail('Administrator account required.', 403);
        const commandStation = stationId && state.command_stations?.[stationId];
        if (commandStation) {
          if (commandStation.active === false) fail('Choose an active station you created.');
          user.stationId = stationId;
          user.stationSource = 'COMMAND_CENTER';
          if (role === 'AGENCY_ADMIN' && state.agency?.[agencyId]?.members?.[uid]) state.agency[agencyId].members[uid].stationId = null;
          return;
        }
        if (role === 'AGENCY_ADMIN') {
          const agency = state.agency?.[agencyId];
          if (!agency?.profile?.active) fail('An active agency is required.');
          if (stationId && !activeStation(agency, stationId)) fail('Station does not belong to this agency.');
          user.stationId = stationId;
          user.stationSource = null;
          if (agency.members?.[uid]) agency.members[uid].stationId = stationId;
          return;
        }
        // The Command Center and System Administrators deploy only from stations they created.
        if (stationId) fail('Choose an active station you created.');
        user.stationId = null;
        user.stationSource = null;
      }, role === 'COMMAND_ADMIN');
      return { message: stationId ? 'Station saved.' : 'Station removed.' };
    },
    // Only System Administrators create Command Center admins. The record is written to the city users
    // path, which the Command Center reads first when it checks a sign-in.
    async createCommandAdmin(uid, input) {
      permit(await actor(uid), null, true);
      const details = { displayName: str(input?.displayName, 'full name'), email: email(input?.email) };
      const password = typeof input?.password === 'string' ? input.password : '';
      if (password.length < 6 || password.length > 128) fail('Password must be 6 to 128 characters.');
      const validate = state => {
        if (Object.values(state.users || {}).some(user => user?.email?.toLowerCase() === details.email)) fail('An account already exists for this email.', 409);
      };
      validate({ users: await repo.read(`${CITY}/users`) });
      let account;
      try { account = await auth.createUser({ email: details.email, displayName: details.displayName, password, emailVerified: false }); }
      catch (error) {
        if (error.code === 'auth/email-already-exists') fail('This email already has a Firebase account. Use the invitation flow to link it.', 409);
        if (['auth/invalid-password', 'auth/password-does-not-meet-requirements'].includes(error.code) || /PASSWORD_DOES_NOT_MEET_REQUIREMENTS/.test(error.message || '')) fail('Password does not meet the Firebase password requirements.');
        if (error.code === 'auth/invalid-email') fail('Invalid email.');
        throw error;
      }
      const targetUid = key(account.uid, 'Firebase Auth UID');
      const user = { ...details, role: 'COMMAND_ADMIN', active: true, authProvisioned: true, createdBy: uid, createdAt: now(), approvedBy: uid, approvedAt: now() };
      try {
        await mutate(uid, null, true, 'COMMAND_ADMIN_CREATED', targetUid, state => {
          validate(state);
          state.users ||= {};
          if (state.users[targetUid]) fail('Existing account cannot be overwritten.', 409);
          state.users[targetUid] = user;
        });
      } catch (error) {
        let saved;
        try { saved = await repo.read(`${CITY}/users/${targetUid}`); }
        catch { fail('Unable to confirm account creation. Check the Firebase account before retrying.', 503); }
        if (saved?.createdBy !== uid || saved?.role !== 'COMMAND_ADMIN' || saved?.email !== details.email) {
          try { await auth.deleteUser(targetUid); }
          catch { fail('Account data could not be saved or the new login removed. Resolve the Firebase account before retrying.', 503); }
          throw error;
        }
      }
      return { uid: targetUid, message: 'Command Center admin account created. Share the initial credentials securely. No email was sent.' };
    },
    async agencyDispatchData(uid, collection) {
      const state = await repo.read('/');
      const user = requireAgencyDispatch(state || {}, uid);
      const own = item => item.agencyId === user.agencyId;
      const filter = (items, predicate) => Object.fromEntries(Object.entries(items || {}).filter(([id, item]) => item && predicate(item, id)));
      const incidents = filter(state.incidents, () => true);
      const agency = state.server['City of Tabuk'].agency[user.agencyId];
      const teams = { ...filter(state.teams, own) };
      for (const [id, team] of Object.entries(agency.teams || {})) if (team && typeof team === 'object') teams[id] = { ...teams[id], ...team, agencyId: user.agencyId, vehicleType: teamVehicleType(agency, team) };
      const staff = filter({ ...state.users, ...state.server['City of Tabuk'].users }, own);
      for (const [id, member] of Object.entries(agency.members || {})) if (member && typeof member === 'object' && (!member.agencyId || own(member))) staff[id] = { ...staff[id], ...member, agencyId: user.agencyId };
      // Shared pages need names and assignments, not private profile metadata.
      const users = Object.fromEntries(Object.entries(staff).map(([id, member]) => [id, Object.fromEntries(['displayName', 'email', 'role', 'agencyId', 'stationId', 'teamId', 'active'].filter(field => member[field] !== undefined).map(field => [field, member[field]]))]));
      const assignments = filter(state.dispatch_assignments, own);
      // An agency administrator who deploys from a Command Center station gets that one station, attached to their agency.
      const ownCommandStation = user.stationSource === 'COMMAND_CENTER' ? state.server['City of Tabuk'].command_stations?.[user.stationId] : null;
      const commandShared = ownCommandStation && ownCommandStation.active !== false ? { [user.stationId]: { ...ownCommandStation, agencyId: user.agencyId } } : {};
      const stations = stationMapRecords(state.stations || {}, { ...(state.server['City of Tabuk'].stations || {}), ...commandShared }, state.server['City of Tabuk'].agency, user.agencyId);
      const collections = {
        incidents, teams, agencies: { [user.agencyId]: { ...state.agencies?.[user.agencyId], ...agency.profile } },
        stations, 'server/City of Tabuk/stations': stations,
        responder_locations: filter(state.responder_locations, (_, id) => Boolean(teams[id])),
        // Live GPS written by the responder app, one point per responder: only this agency's responders.
        'server/City of Tabuk/responder_locations': filter(state.server['City of Tabuk'].responder_locations, point => own(point)),
        dispatch_assignments: assignments,
        users,
        notification_jobs: filter(state.notification_jobs, job => job.targetType === 'TEAM' && Boolean(teams[job.targetId]) && (!job.assignmentId || Boolean(assignments[job.assignmentId]))),
        'server/City of Tabuk/shared_locations': filter(state.server['City of Tabuk'].shared_locations, (_, id) => Boolean(users[id])),
        incident_events: filter(state.incident_events, (_, id) => Boolean(incidents[id])),
        system_config: { dispatch: state.system_config?.dispatch || {}, environment: state.system_config?.environment || 'LIVE' },
        [`server/City of Tabuk/agency/${user.agencyId}/profile`]: agency.profile,
      };
      if (!Object.prototype.hasOwnProperty.call(collections, collection)) fail('Unsupported dispatch collection.', 403);
      return { data: collections[collection] };
    },
    // action "dispatchResponder": dispatch a patrolling responder of the agency who is not on a team. A one-person unit
    // ("Patrol · <name>") is created for them and dispatched like any team, in the same transaction, so the phone alert,
    // Acknowledge / En route / Arrived / Resolve and reports work unchanged. The unit is removed when the incident ends.
    async agencyDispatchCommand(uid, input) {
      const ids = { assignmentId: id(), eventId: id(), jobId: id(), auditId: id(), teamId: id() };
      const timestamp = now();
      const patrol = input?.action === 'dispatchResponder';
      let agencyOnly = false;
      await repo.transact('/', state => {
        state ||= {};
        if (!patrol) {
          const user = state.server?.['City of Tabuk']?.users?.[uid] ?? state.users?.[uid];
          agencyOnly = input?.action === 'close' && input.status === 'RESOLVED' && Boolean(user?.agencyId)
            && othersStillResponding(state, input.incidentId, user);
          return applyAgencyCommand(state, uid, input, ids, timestamp);
        }
        const teamId = createPatrolUnit(state, uid, input, ids.teamId, timestamp);
        return applyAgencyCommand(state, uid, { ...input, action: 'dispatch', teamId }, ids, timestamp);
      });
      if (patrol) return { teamId: ids.teamId, message: 'Responder dispatched.' };
      // agencyOnly: the agency resolved its own part while another agency is still responding (see othersStillResponding).
      if (agencyOnly) return { agencyOnly: true, message: "Your agency's response is resolved. Other teams are still responding; the incident is resolved when they finish." };
      return { message: 'Agency dispatch command saved.' };
    },
    async createResponder(uid, agencyId, input) {
      agencyId = code(agencyId);
      permit(await actor(uid), agencyId);
      const details = { ...responderInput(input), ...responderProfileInput(input) };
      const teamId = input.teamId ? key(input.teamId, 'team') : null;
      const validateAgency = state => {
        const agency = state.agency?.[agencyId];
        if (!agency?.profile?.active) fail('An active agency is required.');
        if (details.stationId && !activeStation(agency, details.stationId)) fail('Station does not belong to this agency.');
        if (teamId) {
          const team = liveTeam(agency, teamId);
          if (!team) fail('Team does not belong to this agency.');
          if (details.stationId && team.stationId && details.stationId !== team.stationId) fail('Responder team belongs to another station. Choose the team\'s station.');
          if (details.position === 'DRIVER' && teamHasOtherDriver(agency, state.users, teamId)) fail('This team already has a driver.');
          details.stationId ||= team.stationId || null;
        }
        if (Object.values(state.users || {}).some(user => user.email?.toLowerCase() === details.email)) {
          fail('This email already has an account.', 409);
        }
        if (Object.values(state.agency_invitations || {}).some(item => item.email === details.email && (pending(item) || item.status === 'ACTIVE'))) {
          fail('An invitation already exists for this email.', 409);
        }
        return agency;
      };
      // Check before creating Auth, then recheck in the atomic database mutation.
      const [agency, users, invitations] = await Promise.all([
        repo.read(`${CITY}/agency/${agencyId}`),
        repo.read(`${CITY}/users`),
        repo.read(`${CITY}/agency_invitations`),
      ]);
      validateAgency({ agency: { [agencyId]: agency }, users, agency_invitations: invitations });
      let account;
      try {
        account = await auth.createUser({
          email: details.email,
          password: input.password,
          displayName: details.displayName,
          emailVerified: false,
        });
      } catch (error) {
        if (error.code === 'auth/email-already-exists') fail('This email already has a Firebase account.', 409);
        // Some Firebase Admin responses wrap password-policy failures as internal errors.
        if (error.code === 'auth/internal-error' && /PASSWORD_DOES_NOT_MEET_REQUIREMENTS/.test(error.message || '')) {
          const requirements = /Missing password requirements: \[([^\]]{1,500})\]/.exec(error.message)?.[1];
          fail('Password does not meet Firebase requirements.' + (requirements ? ' ' + requirements : ' Follow the project password policy.'));
        }
        if (['auth/invalid-password', 'auth/password-does-not-meet-requirements'].includes(error.code)) {
          fail('Password does not meet the Firebase password requirements.');
        }
        if (error.code === 'auth/invalid-email') fail('Invalid email.');
        throw error;
      }
      const targetUid = key(account.uid, 'Firebase Auth UID');
      const user = {
        ...details, ...(teamId ? { teamId } : {}), role: 'RESPONDER', agencyId, authProvisioned: true,
        createdBy: uid, createdAt: now(), approvedBy: uid, approvedAt: now(),
      };
      try {
        await mutate(uid, agencyId, false, 'RESPONDER_CREATED', targetUid, state => {
          const agency = validateAgency(state);
          state.users ||= {};
          if (state.users[targetUid] || agency.members?.[targetUid] || agency.responders?.[targetUid]) {
            fail('Existing account cannot be overwritten.', 409);
          }
          state.users[targetUid] = user;
          agency.members ||= {};
          agency.members[targetUid] = user;
          agency.responders ||= {};
          agency.responders[targetUid] = { memberUid: targetUid, active: user.active };
        });
      } catch (error) {
        // Auth and Realtime Database cannot share a transaction. Confirm whether
        // a failed response actually committed before removing the new Auth user.
        let saved;
        try {
          saved = await repo.read(`${CITY}/users/${targetUid}`);
        } catch {
          fail('Unable to confirm responder registration. Ask your System Administrator to check the account before retrying.', 503);
        }
        if (saved?.createdBy !== uid || saved?.agencyId !== agencyId || saved?.role !== 'RESPONDER' || saved?.email !== details.email) {
          try {
            await auth.deleteUser(targetUid);
          } catch {
            fail('Responder data could not be saved and the new Firebase account could not be removed. Ask your System Administrator to resolve the account before retrying.', 503);
          }
          throw error;
        }
      }
      return { uid: targetUid, agencyId, message: 'Responder account created. Share the initial credentials securely. No email has been sent.' };
    },
    // Cheap change marker for agency pages: they refetch their data only when this number moves.
    async revision(uid) {
      await actor(uid);
      return { revision: Number(await repo.read('data_revision')) || 0 };
    },
    async list(uid) {
      const operator = await actor(uid);
      const agencyIds = ['SYSTEM_ADMIN', 'COMMAND_ADMIN'].includes(operator.role)
        ? Object.keys(await repo.read(`${CITY}/agency`) || {}) : [operator.agencyId];
      // Membership records hold role and status only; names and emails live on the user profiles.
      const profiles = await repo.read(`${CITY}/users`) || {};
      const withProfiles = members => Object.fromEntries(Object.entries(members || {}).map(([memberUid, member]) => [memberUid, {
        ...member, displayName: member?.displayName || profiles[memberUid]?.displayName || '', email: member?.email || profiles[memberUid]?.email || '',
      }]));
      const agencies = await Promise.all(agencyIds.map(async agencyId => {
        const agency = await repo.read(`${CITY}/agency/${agencyId}`);
        // Vehicles: the active ones (removed vehicles keep active: false), for the Agencies & stations page counts.
        const vehicles = Object.fromEntries(Object.entries(agency?.vehicles || {}).filter(([, vehicle]) => vehicle && vehicle.active !== false));
        return { ...agency?.profile, id: agencyId, stations: activeStations(agency?.stations), teams: Object.fromEntries(Object.entries(agency?.teams || {}).filter(([, team]) => !team?.removedAt)), vehicles, members: withProfiles(agency?.members) };
      }));
      // Invitations are private and served only after checking agency membership.
      const invitations = Object.entries(await repo.read(`${CITY}/agency_invitations`) || {})
        .filter(([, item]) => operator.role === 'SYSTEM_ADMIN' || (operator.role !== 'COMMAND_ADMIN' && item.agencyId === operator.agencyId))
        .map(([id, item]) => ({ ...item, role: retiredRoleTargets[item.role] || item.role, id, status: item.status.startsWith('PENDING_') && !pending(item) ? 'EXPIRED' : item.status }));
      return { agencies, invitations };
    },
    async createAgency(uid, input) {
      const agencyId = code(input.code);
      if (input.active !== undefined && typeof input.active !== 'boolean') fail('Agency status must be a boolean.');
      if (agencyId === 'CDRRMO' && ((await repo.read('agencies/CDRRMC')) || (await repo.read('agency/CDRRMC')))) fail('Legacy CDRRMC exists. Migrate it before creating CDRRMO.', 409);
      const agencyHotline = hotline(input.hotline);
      const types = agencyTypes(input);
      const emergencies = emergencyTypes(input);
      const agency = { name: str(input.name, 'agency name'), code: agencyId, type: types[0], types, emergencyTypes: emergencies,
        description: str(input.description || '', 'description', false), contactEmail: email(input.contactEmail),
        contactNumber: str(input.contactNumber, 'contact number'), address: str(input.address, 'office address'),
        ...(agencyHotline ? { hotline: agencyHotline } : {}),
        active: input.active !== false, createdAt: now(), createdBy: uid };
      let station;
      if (input.station?.name) station = stationInput(input.station);
      await mutate(uid, agencyId, true, 'AGENCY_CREATED', null, state => {
        state.agency ||= {};
        if (state.agency[agencyId]) fail('Agency ID already exists.', 409);
        if (agencyId === 'CDRRMO' && state.agency.CDRRMC) fail('Legacy CDRRMC exists. Migrate it before creating CDRRMO.', 409);
        state.agency[agencyId] = { profile: agency, ...(station ? { stations: { [`${agencyId}_INITIAL`]: station } } : {}) };
      });
      return { id: agencyId, message: 'Agency created. You may now add an administrator.' };
    },
    async updateResponderProfile(uid, agencyId, targetUid, input) {
      agencyId = code(agencyId); targetUid = key(targetUid, 'responder');
      const personal = responderProfileInput(input);
      await mutate(uid, agencyId, false, 'RESPONDER_PROFILE_UPDATED', targetUid, state => {
        const agency = state.agency?.[agencyId];
        const user = state.users?.[targetUid];
        if (!agency || !user || user.agencyId !== agencyId || user.role !== 'RESPONDER') fail('Responder does not belong to this agency.', 403);
        const teamId = agency.members?.[targetUid]?.teamId || user.teamId;
        if (personal.position === 'DRIVER' && teamId && teamHasOtherDriver(agency, state.users, teamId, targetUid)) fail('This responder\'s team already has a driver.');
        Object.assign(user, personal, { updatedAt: now() });
        agency.members ||= {};
        agency.members[targetUid] = { ...agency.members[targetUid], ...personal };
      });
      return { message: 'Responder details updated.' };
    },
    async assignResponderTeam(uid, agencyId, targetUid, input) {
      agencyId = code(agencyId); targetUid = key(targetUid, 'responder');
      const teamId = input.teamId ? key(input.teamId, 'team') : null;
      await mutate(uid, agencyId, false, teamId ? 'RESPONDER_TEAM_ASSIGNED' : 'RESPONDER_TEAM_REMOVED', targetUid, state => {
        const agency = state.agency?.[agencyId];
        const user = state.users?.[targetUid];
        const member = agency?.members?.[targetUid];
        if (!agency || !user || !member || user.agencyId !== agencyId || user.role !== 'RESPONDER') fail('Responder does not belong to this agency.', 403);
        const team = teamId ? liveTeam(agency, teamId) : null;
        if (teamId && !team) fail('Team does not belong to this agency.', 403);
        if (user.teamId && user.teamId !== teamId && hasActiveAssignment(state, user.teamId)) {
          fail('This responder\'s current team is on an active assignment. Finish it before moving them.');
        }
        if (teamId && teamId !== user.teamId && (member.position || user.position) === 'DRIVER' && teamHasOtherDriver(agency, state.users, teamId, targetUid)) {
          fail(`${team.name || 'This team'} already has a driver.`);
        }
        // A leader who leaves the team stops being its leader.
        const previousTeam = user.teamId && user.teamId !== teamId ? agency.teams?.[user.teamId] : null;
        if (previousTeam?.leaderUid === targetUid) previousTeam.leaderUid = null;
        const fields = teamId
          ? { teamId, ...(team.stationId ? { stationId: team.stationId } : {}) }
          : { teamId: null };
        Object.assign(user, fields, { updatedAt: now() });
        Object.assign(member, fields);
      });
      return { message: teamId ? 'Responder added to the team.' : 'Responder removed from the team.' };
    },
    // Agency admins delete their own responders; System Administrators may delete any account.
    // The database change and the account record are kept (without the email) so past incidents
    // and audit entries still show the name. The Firebase login is removed after the commit.
    async deleteResponder(uid, agencyId, targetUid, input) {
      agencyId = code(agencyId); targetUid = key(targetUid, 'responder');
      if (uid === targetUid) fail('You cannot delete your own account.');
      await mutate(uid, agencyId, false, 'RESPONDER_DELETED', targetUid, (state, operator) => {
        const agency = state.agency?.[agencyId];
        const user = state.users?.[targetUid];
        const member = agency?.members?.[targetUid];
        if (!agency || !user || !member || user.agencyId !== agencyId) fail('Member does not belong to this agency.', 403);
        if (operator.role !== 'SYSTEM_ADMIN' && user.role !== 'RESPONDER') fail('System administrator required for privileged accounts.', 403);
        const expected = `${String(user.email || '').toLowerCase()}delete`;
        if (!user.email || String(input?.confirmation ?? '').trim().toLowerCase() !== expected) fail('Type the account email followed by "delete" to confirm.');
        if (user.teamId && hasActiveAssignment(state, user.teamId)) fail('This responder\'s team is on an active assignment. Finish it before deleting the account.');
        if (user.teamId && agency.teams?.[user.teamId]?.leaderUid === targetUid) agency.teams[user.teamId].leaderUid = null;
        delete agency.members[targetUid];
        if (agency.responders) delete agency.responders[targetUid];
        state.users[targetUid] = { displayName: user.displayName || '', role: user.role, agencyId, active: false, deletedAt: now(), deletedBy: uid };
      });
      try { await auth.deleteUser(targetUid); }
      catch { fail('The account was disabled, but its login could not be removed. Ask a System Administrator to delete it in Firebase Authentication.', 503); }
      return { message: 'Account deleted.' };
    },
    async status(uid, agencyId, input) {
      agencyId = code(agencyId); const targetUid = input.uid ? key(input.uid) : null;
      if (typeof input.active !== 'boolean') fail('Active must be a boolean.');
      await mutate(uid, agencyId, !targetUid, targetUid ? 'MEMBER_STATUS_CHANGED' : 'AGENCY_STATUS_CHANGED', targetUid, (state, operator) => {
        const agency = state.agency?.[agencyId];
        if (!agency) fail('Agency not found.', 404);
        if (!targetUid) { agency.profile.active = input.active; return; }
        const user = state.users?.[targetUid];
        if (!user || user.agencyId !== agencyId || !agency.members?.[targetUid]) fail('Member does not belong to this agency.', 403);
        if (operator.role !== 'SYSTEM_ADMIN' && user.role !== 'RESPONDER') fail('System administrator required for privileged accounts.', 403);
        if (uid === targetUid) fail('You cannot change your own status.');
        if (input.active && !agency.profile.active) fail('Activate the agency first.');
        if (input.active && Object.values(state.agency_invitations || {}).some(item => item.uid === targetUid && item.status === 'REVOKED')) fail('Revoked accounts require a new authorization process.');
        user.active = input.active; agency.members[targetUid].active = input.active;
        if (agency.responders?.[targetUid]) agency.responders[targetUid].active = input.active;
      });
      return { message: 'Status updated.' };
    },
    async saveResource(uid, agencyId, collection, input) {
      agencyId = code(agencyId);
      if (!['stations', 'teams'].includes(collection)) fail('Unsupported collection.');
      // Readiness toggles send only { id, active } or { id, status }. A request carrying a
      // team name is a details edit (name/station), even if the client includes other team fields.
      if (collection === 'teams' && input.name === undefined && (input.active !== undefined || input.status !== undefined)) {
        const teamId = key(input.id, 'team ID');
        if (input.active !== undefined && typeof input.active !== 'boolean') fail('Active must be a boolean.');
        if (input.status !== undefined && !['AVAILABLE', 'UNAVAILABLE'].includes(input.status)) fail('Invalid team readiness.');
        const auditId = id(); const timestamp = now();
        await repo.transact('/', state => {
          const city = state?.server?.['City of Tabuk'];
          permit(city?.users?.[uid] ?? state?.users?.[uid], agencyId);
          const agency = city?.agency?.[agencyId];
          if (agency?.profile?.active !== true) fail('An active agency is required.');
          const legacy = state.teams?.[teamId];
          const canonical = agency.teams?.[teamId];
          if ((!canonical && !legacy) || (legacy && legacy.agencyId !== agencyId) || canonical?.removedAt) fail('Team does not belong to this agency.', 403);
          const team = { ...legacy, ...canonical, agencyId };
          if (hasActiveAssignment(state, teamId)) fail('Finish the active assignment before changing team readiness.');
          if (input.active !== undefined) team.active = input.active;
          if (input.status === 'AVAILABLE' && team.active !== true) fail('Activate the team before making it available.');
          team.status = team.active !== true ? 'UNAVAILABLE' : input.status || (['AVAILABLE', 'UNAVAILABLE'].includes(team.status) ? team.status : 'UNAVAILABLE');
          team.updatedAt = timestamp;
          state.teams ||= {}; agency.teams ||= {};
          state.teams[teamId] = team; agency.teams[teamId] = { ...team };
          city.command_center ||= {}; city.command_center.audit_logs ||= {};
          city.command_center.audit_logs[auditId] = { actorUid: uid, agencyId, resourceId: teamId, action: 'TEAM_READINESS_UPDATED', timestamp };
          return state;
        });
        return { message: 'Team readiness updated.' };
      }
      const resourceId = input.id ? key(input.id) : id();
      const value = collection === 'stations' ? stationInput(input) : { name: str(input.name, 'team name'), stationId: input.stationId ? key(input.stationId) : null };
      if (collection === 'teams') {
        const auditId = id(); const timestamp = now();
        // Root scope: the active-assignment check and the responder cascade must commit together.
        await repo.transact('/', state => {
          const city = state?.server?.['City of Tabuk'];
          permit(city?.users?.[uid] ?? state?.users?.[uid], agencyId);
          const agency = city?.agency?.[agencyId];
          if (agency?.profile?.active !== true) fail('An active agency is required.');
          if (value.stationId && !activeStation(agency, value.stationId)) fail('Invalid agency station.');
          agency.teams ||= {};
          const existing = agency.teams[resourceId];
          if (existing?.removedAt) fail('Team does not belong to this agency.', 403);
          const fromStationId = existing?.stationId || null;
          const moved = Boolean(existing) && fromStationId !== value.stationId;
          const responderUids = [];
          if (moved) {
            if (hasActiveAssignment(state, resourceId)) fail('Team is on an active assignment. Finish it before changing the team station.');
            const users = city.users || {};
            const uids = new Set([
              ...Object.keys(users).filter(memberUid => users[memberUid]?.teamId === resourceId && users[memberUid].agencyId === agencyId),
              ...Object.keys(agency.members || {}).filter(memberUid => agency.members[memberUid]?.teamId === resourceId),
            ]);
            for (const memberUid of uids) {
              if (users[memberUid]?.agencyId === agencyId) users[memberUid].stationId = value.stationId;
              if (agency.members?.[memberUid]) agency.members[memberUid].stationId = value.stationId;
              if (agency.responders?.[memberUid]) agency.responders[memberUid].stationId = value.stationId;
              responderUids.push(memberUid);
            }
            if (state.teams?.[resourceId]?.agencyId === agencyId) state.teams[resourceId].stationId = value.stationId;
          }
          if (state.teams?.[resourceId]?.agencyId && state.teams[resourceId].agencyId !== agencyId) fail('Team does not belong to this agency.', 403);
          // Preserve operational fields on existing teams.
          agency.teams[resourceId] = { ...existing, ...value, updatedAt: timestamp };
          // The team's vehicle moves with it; a team left without a station gives its vehicle back.
          const vehicle = moved && existing.vehicleId ? agency.vehicles?.[existing.vehicleId] : null;
          if (vehicle && value.stationId) Object.assign(vehicle, { stationId: value.stationId, updatedAt: timestamp });
          else if (vehicle) { Object.assign(vehicle, { teamId: null, updatedAt: timestamp }); agency.teams[resourceId].vehicleId = null; }
          mirrorTeam(state, agencyId, resourceId);
          city.command_center ||= {}; city.command_center.audit_logs ||= {};
          city.command_center.audit_logs[auditId] = moved
            ? { actorUid: uid, agencyId, resourceId, action: 'TEAM_STATION_TRANSFERRED', fromStationId, toStationId: value.stationId, responderUids, timestamp }
            : { actorUid: uid, targetUid: null, agencyId, action: 'TEAMS_SAVED', timestamp };
          return state;
        });
        return { message: 'Team saved.' };
      }
      await mutate(uid, agencyId, false, 'STATIONS_SAVED', null, state => {
        const agency = state.agency?.[agencyId];
        if (!agency?.profile?.active) fail('An active agency is required.');
        agency.stations ||= {};
        // Preserve operational fields on existing stations.
        agency.stations[resourceId] = { ...agency.stations[resourceId], ...value, updatedAt: now() };
      }, true);
      return { message: 'Station saved.' };
    },
    async assignStation(uid, agencyId, input) {
      agencyId = code(agencyId);
      const targetUid = key(input.uid, 'responder UID');
      const stationId = input.stationId ? key(input.stationId, 'station ID') : null;
      await mutate(uid, agencyId, false, 'RESPONDER_STATION_ASSIGNED', targetUid, state => {
        const agency = state.agency?.[agencyId];
        if (!agency?.profile?.active) fail('An active agency is required.');
        const user = state.users?.[targetUid];
        const member = agency.members?.[targetUid];
        if (user?.role !== 'RESPONDER' || user.agencyId !== agencyId || member?.role !== 'RESPONDER' || member.agencyId !== agencyId) fail('Responder does not belong to this agency.', 403);
        if (stationId && !activeStation(agency, stationId)) fail('Station does not belong to this agency.');
        if (user.teamId && agency.teams?.[user.teamId]?.stationId && agency.teams[user.teamId].stationId !== stationId) fail('Responder team belongs to another station. Update the team assignment first.');
        user.stationId = stationId;
        member.stationId = stationId;
        if (agency.responders?.[targetUid]) agency.responders[targetUid].stationId = stationId;
      }, true);
      return { message: 'Responder station assignment saved.' };
    },
    // Only the agency's own administrator can remove a station. The station record is kept, but hidden.
    // Its teams, responders, members and profile locations are unassigned in the same commit.
    async deactivateStation(uid, agencyId, stationId, input) {
      agencyId = code(agencyId); stationId = key(stationId, 'station ID');
      const auditId = id(); const timestamp = now();
      // Root scope: the active-assignment check and the cascade must commit together.
      await repo.transact('/', state => {
        const city = state?.server?.['City of Tabuk'];
        const operator = city?.users?.[uid] ?? state?.users?.[uid];
        permit(operator, agencyId);
        if (operator.role !== 'AGENCY_ADMIN') fail('Only the agency administrator can remove a station.', 403);
        const agency = city?.agency?.[agencyId];
        if (agency?.profile?.active !== true) fail('An active agency is required.');
        if (!activeStation(agency, stationId)) fail('Station does not belong to this agency.', 403);
        const station = agency.stations[stationId];
        const typed = String(input?.confirmation ?? '').trim().toLowerCase();
        if (!station.name || typed !== String(station.name).trim().toLowerCase()) fail('Type the station name to confirm.');
        if (Object.keys(activeStations(agency.stations)).length < 2) fail('An agency must keep at least one station.');
        const teamIds = Object.keys(agency.teams || {}).filter(teamId => agency.teams[teamId]?.stationId === stationId);
        if (teamIds.some(teamId => hasActiveAssignment(state, teamId))) fail('A team at this station is on an active assignment. Finish it before removing the station.');
        if (Object.values(agency.vehicles || {}).some(vehicle => vehicle?.active !== false && vehicle.stationId === stationId)) fail('Move or remove this station\'s vehicles before removing the station.');
        station.active = false; station.deactivatedAt = timestamp; station.deactivatedBy = uid;
        for (const teamId of teamIds) {
          agency.teams[teamId] = { ...agency.teams[teamId], stationId: null, updatedAt: timestamp };
          if (state.teams?.[teamId]?.agencyId === agencyId) state.teams[teamId].stationId = null;
        }
        const placed = [
          ...Object.values(city.users || {}).filter(user => user?.agencyId === agencyId),
          ...Object.values(agency.members || {}),
          ...Object.values(agency.responders || {}),
        ];
        for (const record of placed) if (record?.stationId === stationId) record.stationId = null;
        syncPublicHotlines(city);
        city.command_center ||= {}; city.command_center.audit_logs ||= {};
        city.command_center.audit_logs[auditId] = { actorUid: uid, agencyId, resourceId: stationId, action: 'STATION_DEACTIVATED', timestamp };
        return state;
      });
      return { message: 'Station removed.' };
    },
    // A station's vehicles. A vehicle used by a team stays at the team's station.
    // teamId (optional): a team at the same station to use it; its previous vehicle is freed. '' or null takes it off its team.
    async saveVehicle(uid, agencyId, input) {
      agencyId = code(agencyId);
      const value = vehicleInput(input);
      const vehicleId = input.id ? key(input.id, 'vehicle') : id();
      const requestedTeam = input.teamId === undefined ? undefined : input.teamId ? key(input.teamId, 'team') : null;
      await agencyTransact(uid, agencyId, 'VEHICLE_SAVED', vehicleId, ({ state, agency, timestamp }) => {
        if (!activeStation(agency, value.stationId)) fail('Station does not belong to this agency.');
        const existing = agency.vehicles?.[vehicleId];
        if (input.id && (!existing || existing.active === false)) fail('Vehicle does not belong to this agency.', 403);
        const sameCode = Object.entries(agency.vehicles || {}).some(([otherId, other]) => otherId !== vehicleId && other?.active !== false
          && String(other.unitCode || '').toLowerCase() === value.unitCode.toLowerCase());
        if (sameCode) fail(`Another vehicle already uses call sign ${value.unitCode}.`);
        const currentTeam = existing?.teamId || null;
        const targetTeam = requestedTeam === undefined ? currentTeam : requestedTeam;
        if (targetTeam && targetTeam === currentTeam && existing.stationId !== value.stationId) {
          fail(`This vehicle is used by ${agency.teams?.[currentTeam]?.name || 'a team'}. Remove it from the team before moving it to another station.`);
        }
        if (currentTeam && currentTeam !== targetTeam && agency.teams?.[currentTeam]) setTeamVehicle({ state, agency, agencyId, teamId: currentTeam, vehicleId: null, timestamp });
        agency.vehicles ||= {};
        agency.vehicles[vehicleId] = { ...existing, ...value, teamId: agency.vehicles[vehicleId]?.teamId ?? null, active: true, createdAt: existing?.createdAt ?? timestamp, updatedAt: timestamp };
        // A changed vehicle type reaches the Command Center's copy of the team that uses it.
        if (agency.vehicles[vehicleId].teamId && agency.teams?.[agency.vehicles[vehicleId].teamId]) mirrorTeam(state, agencyId, agency.vehicles[vehicleId].teamId);
        if (targetTeam && targetTeam !== currentTeam) {
          if (!liveTeam(agency, targetTeam)) fail('Team does not belong to this agency.', 403);
          setTeamVehicle({ state, agency, agencyId, teamId: targetTeam, vehicleId, timestamp });
        }
        return { teamId: targetTeam };
      });
      return { id: vehicleId, message: input.id ? 'Resource saved.' : 'Resource added.' };
    },
    // Removed vehicles stay in the data for past reports but are hidden and can't be assigned again.
    async removeVehicle(uid, agencyId, vehicleId) {
      agencyId = code(agencyId); vehicleId = key(vehicleId, 'vehicle');
      await agencyTransact(uid, agencyId, 'VEHICLE_REMOVED', vehicleId, ({ state, agency, timestamp }) => {
        const vehicle = agency.vehicles?.[vehicleId];
        if (!vehicle || vehicle.active === false) fail('Vehicle does not belong to this agency.', 403);
        const team = vehicle.teamId ? agency.teams?.[vehicle.teamId] : null;
        if (team && hasActiveAssignment(state, vehicle.teamId)) fail('This vehicle\'s team is on an active assignment. Finish it before removing the vehicle.');
        if (team?.vehicleId === vehicleId) {
          Object.assign(team, { vehicleId: null, updatedAt: timestamp });
          mirrorTeam(state, agencyId, vehicle.teamId);
        }
        Object.assign(vehicle, { active: false, teamId: null, removedAt: timestamp, removedBy: uid, updatedAt: timestamp });
      });
      return { message: 'Resource removed.' };
    },
    // Each team uses one vehicle from its own station.
    async assignTeamVehicle(uid, agencyId, teamId, input) {
      agencyId = code(agencyId); teamId = key(teamId, 'team');
      const vehicleId = input?.vehicleId ? key(input.vehicleId, 'vehicle') : null;
      await agencyTransact(uid, agencyId, 'TEAM_VEHICLE_ASSIGNED', teamId, ({ state, agency, timestamp }) => {
        if (!liveTeam(agency, teamId)) fail('Team does not belong to this agency.', 403);
        setTeamVehicle({ state, agency, agencyId, teamId, vehicleId, timestamp, refuseTaken: true });
        return { vehicleId };
      });
      return { message: vehicleId ? 'Vehicle assigned.' : 'Vehicle removed from the team.' };
    },
    // One responder on the team leads it. Leaving the team clears it (see assignResponderTeam).
    async setTeamLeader(uid, agencyId, teamId, input) {
      agencyId = code(agencyId); teamId = key(teamId, 'team');
      const leaderUid = input?.leaderUid ? key(input.leaderUid, 'responder') : null;
      await agencyTransact(uid, agencyId, 'TEAM_LEADER_SAVED', teamId, ({ city, agency, timestamp }) => {
        const team = liveTeam(agency, teamId);
        if (!team) fail('Team does not belong to this agency.', 403);
        const member = leaderUid ? agency.members?.[leaderUid] : null;
        const user = leaderUid ? city.users?.[leaderUid] : null;
        if (leaderUid && (!member || user?.agencyId !== agencyId || user.role !== 'RESPONDER' || (member.teamId || user.teamId) !== teamId)) fail('Choose a responder on this team.');
        Object.assign(team, { leaderUid, updatedAt: timestamp });
        return { leaderUid };
      });
      return { message: leaderUid ? 'Team leader saved.' : 'Team leader removed.' };
    },
    // The team editor: name, type, vehicle and members with their roles, saved together. Creates the team when no id
    // is sent (stationId required). Members and vehicle can't change while the team is on an active assignment.
    async saveTeamSetup(uid, agencyId, input) {
      agencyId = code(agencyId);
      const value = teamSetupInput(input);
      const teamId = input.id ? key(input.id, 'team') : id();
      const stationId = !input.id && input.stationId ? key(input.stationId, 'station') : null;
      await agencyTransact(uid, agencyId, input.id ? 'TEAM_SAVED' : 'TEAM_CREATED', teamId, ({ state, city, agency, timestamp }) => {
        agency.teams ||= {};
        if (input.id && !liveTeam(agency, teamId)) fail('Team does not belong to this agency.', 403);
        if (state.teams?.[teamId]?.agencyId && state.teams[teamId].agencyId !== agencyId) fail('Team does not belong to this agency.', 403);
        if (!input.id) {
          if (!stationId || !activeStation(agency, stationId)) fail('Choose a station for the new team.');
          agency.teams[teamId] = { stationId, active: false, status: 'UNAVAILABLE', createdAt: timestamp };
        }
        const team = agency.teams[teamId];
        const users = city.users || {};
        const teamOf = memberUid => agency.members?.[memberUid]?.teamId || users[memberUid]?.teamId || null;
        const positionOf = memberUid => agency.members?.[memberUid]?.position || users[memberUid]?.position || 'MEMBER';
        const current = Object.keys(agency.members || {}).filter(memberUid => teamOf(memberUid) === teamId);
        const wanted = value.members.map(item => item.uid);
        const added = wanted.filter(memberUid => !current.includes(memberUid));
        const removed = current.filter(memberUid => !wanted.includes(memberUid));
        if ((added.length || removed.length) && hasActiveAssignment(state, teamId)) fail('Team is on an active assignment. Finish it before changing its members.');
        for (const memberUid of added) {
          const member = agency.members?.[memberUid]; const user = users[memberUid];
          if (!member || user?.agencyId !== agencyId || user.role !== 'RESPONDER') fail('Choose responders from your agency.', 403);
          if (user.active === false || member.active === false) fail(`${user.displayName || 'This responder'} is inactive.`);
          const from = teamOf(memberUid);
          if (from && hasActiveAssignment(state, from)) fail(`${user.displayName || 'A responder'}'s team is on an active assignment. Finish it before moving them.`);
          if (from && agency.teams?.[from]?.leaderUid === memberUid) agency.teams[from].leaderUid = null;
          const fields = { teamId, ...(team.stationId ? { stationId: team.stationId } : {}) };
          Object.assign(user, fields, { updatedAt: timestamp }); Object.assign(member, fields);
        }
        for (const memberUid of removed) {
          if (users[memberUid]) Object.assign(users[memberUid], { teamId: null, updatedAt: timestamp });
          agency.members[memberUid].teamId = null;
        }
        const leaders = value.members.filter(item => item.role === 'LEADER');
        if (leaders.length > 1) fail('A team can have one team leader.');
        for (const { uid: memberUid, role } of value.members) {
          if (role === 'LEADER' || positionOf(memberUid) === role) continue;
          if (users[memberUid]) Object.assign(users[memberUid], { position: role, updatedAt: timestamp });
          agency.members[memberUid].position = role;
        }
        if (wanted.filter(memberUid => positionOf(memberUid) === 'DRIVER').length > 1) fail('A team can have one driver.');
        Object.assign(team, { name: value.name, teamType: value.teamType || null, leaderUid: leaders[0]?.uid || null, updatedAt: timestamp });
        setTeamVehicle({ state, agency, agencyId, teamId, vehicleId: value.vehicleId, timestamp, refuseTaken: true });
        mirrorTeam(state, agencyId, teamId);
        return { added, removed };
      });
      return { id: teamId, message: input.id ? 'Team saved.' : 'Team added.' };
    },
    // A removed team is hidden and can't be dispatched; past reports keep its name. Its members are left without a
    // team and its vehicle is freed. Not allowed while the team is on an active assignment.
    async removeTeam(uid, agencyId, teamId) {
      agencyId = code(agencyId); teamId = key(teamId, 'team');
      await agencyTransact(uid, agencyId, 'TEAM_REMOVED', teamId, ({ state, city, agency, timestamp }) => {
        const team = liveTeam(agency, teamId);
        if (!team) fail('Team does not belong to this agency.', 403);
        if (hasActiveAssignment(state, teamId)) fail('Team is on an active assignment. Finish it before removing the team.');
        const users = city.users || {};
        const memberUids = Object.keys(agency.members || {}).filter(memberUid => (agency.members[memberUid]?.teamId || users[memberUid]?.teamId) === teamId);
        for (const memberUid of memberUids) {
          if (users[memberUid]) Object.assign(users[memberUid], { teamId: null, updatedAt: timestamp });
          agency.members[memberUid].teamId = null;
        }
        setTeamVehicle({ state, agency, agencyId, teamId, vehicleId: null, timestamp });
        Object.assign(team, { active: false, status: 'UNAVAILABLE', leaderUid: null, removedAt: timestamp, removedBy: uid, updatedAt: timestamp });
        mirrorTeam(state, agencyId, teamId);
        Object.assign(state.teams[teamId], { active: false, status: 'UNAVAILABLE', removedAt: timestamp });
        return { responderUids: memberUids };
      });
      return { message: 'Team removed.' };
    },
  };
}

export { createAgencyManagement };
