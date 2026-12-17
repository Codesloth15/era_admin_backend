import { CITY, DATA_REVISION } from '../config/data-paths.js';
import { fail, str, key, code, email, hotline, stationInput, responderInput, responderProfileInput, agencyTypes, isBarangayUnit } from './rules/agency.rules.js';
import { requireAgencyDispatch, applyAgencyCommand, othersStillResponding, syncPublicHotlines, retiredRoleTargets, stationMapRecords, vehicleInput, teamSetupInput, CLOSED_ASSIGNMENT_STATUSES } from './rules/agency.rules.js';
import { INCIDENT_TYPES, normalizeIncidentType } from './rules/incident.rules.js';
import { barangayFeature, insideBarangay } from './rules/alert-notification.rules.js';
import { imageInput } from './rules/advisory.rules.js';
import { allProfiles, agencyPeople, findTeam, profileOf, profilePath, putProfile, teamVehicleType, transactCity } from './rules/layout.rules.js';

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
const teamHasOtherDriver = (agency, teamId, exceptUid) => Object.entries(agencyPeople(agency)).some(([memberUid, member]) =>
  memberUid !== exceptUid && member.teamId === teamId && member.position === 'DRIVER');
// An agency's current responder (not removed), or undefined.
const responderOf = (agency, uid) => {
  const responder = agency?.responders?.[uid];
  return responder && !responder.deletedAt && responder.role === 'RESPONDER' ? responder : undefined;
};
// Every administrator can create and choose Command Center stations. An agency administrator's writes stay in their agency.
const commandAccess = operator => {
  if (!['AGENCY_ADMIN', 'COMMAND_ADMIN', 'SYSTEM_ADMIN'].includes(operator?.role)) fail('Administrator permission required.', 403);
  return operator.role === 'AGENCY_ADMIN' ? operator.agencyId : null;
};

// Removed teams stay in the data for past reports but can't be changed, joined or dispatched.
const liveTeam = (agency, teamId) => (agency?.teams?.[teamId] && !agency.teams[teamId].removedAt ? agency.teams[teamId] : null);
// A team ID used by another agency can't be taken over.
const refuseOtherAgencyTeam = (state, agencyId, teamId) => {
  const found = findTeam(state, teamId);
  if (found && found.agencyId !== agencyId) fail('Team does not belong to this agency.', 403);
};
// Gives a team a vehicle from its station (or none). The team's previous vehicle is freed. A vehicle used by another
// team is taken from it, unless refuseTaken. Changing a busy team's vehicle is refused.
function setTeamVehicle({ state, agency, teamId, vehicleId, timestamp, refuseTaken = false }) {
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
  }
  const previous = team.vehicleId ? agency.vehicles?.[team.vehicleId] : null;
  if (previous) Object.assign(previous, { teamId: null, updatedAt: timestamp });
  if (vehicle) Object.assign(vehicle, { teamId, updatedAt: timestamp });
  Object.assign(team, { vehicleId, updatedAt: timestamp });
}

// A one-person unit for a patrolling responder (not on a team) about to be dispatched. Called inside the dispatch
// transaction; the dispatch checks that follow (acknowledged incident, agency boundary) still apply.
// An agency administrator dispatches their own agency's responders; the Command Center any agency's (2026-12-07).
function createPatrolUnit(state, uid, input, teamId, timestamp) {
  const operator = profileOf(state, uid);
  const command = operator?.active === true && ['SYSTEM_ADMIN', 'COMMAND_ADMIN'].includes(operator.role);
  if (!command && (operator?.role !== 'AGENCY_ADMIN' || operator.active !== true)) fail('Only agency administrators and the Command Center can dispatch a patrolling responder.', 403);
  const responderUid = key(input.responderUid, 'responder');
  const agencyId = command ? profileOf(state, responderUid)?.agencyId : operator.agencyId;
  const agency = state.agency?.[agencyId];
  if (agency?.profile?.active !== true) fail('An active agency is required.');
  const user = responderOf(agency, responderUid);
  if (!user || user.agencyId !== agencyId) fail('Responder does not belong to this agency.', 403);
  if (user.active === false) fail('This responder is inactive.');
  if (user.teamId) fail('This responder is on a team. Dispatch their team instead.');
  const name = user.displayName || 'Responder';
  agency.teams ||= {};
  agency.teams[teamId] = { name: `Patrol · ${name}`, agencyId, stationId: user.stationId || null, teamType: 'GENERAL', active: true, status: 'AVAILABLE',
    patrol: true, patrolUid: responderUid, leaderUid: responderUid, createdAt: timestamp, createdBy: uid, updatedAt: timestamp };
  Object.assign(user, { teamId, updatedAt: timestamp });
  return teamId;
}

function createAgencyManagement(context) {
  const { repo, auth, files, id, now, boundaries, permit, actor, mutate, pending } = context;
  const removeFile = async path => { if (path && files) { try { await files.remove(path); } catch { /* an orphaned file is harmless */ } } };
  // Profile photos: any active administrator account, for itself only.
  const photoAccount = async uid => {
    const operator = await actor(uid);
    if (!['AGENCY_ADMIN', 'COMMAND_ADMIN', 'SYSTEM_ADMIN'].includes(operator?.role)) fail('Administrator account required.', 403);
    return operator;
  };
  // Saves (or clears, with null) the account's photo and returns the previous file path.
  const saveAccountPhoto = async (uid, action, photo) => {
    const operator = await photoAccount(uid);
    const role = operator.role;
    let previousPath = null;
    await mutate(uid, role === 'AGENCY_ADMIN' ? operator.agencyId : null, false, action, uid, state => {
      const user = profileOf(state, uid);
      if (!user || user.role !== role) fail('Administrator account required.', 403);
      previousPath = user.photo?.path || null;
      user.photo = photo;
    }, role === 'COMMAND_ADMIN');
    return previousPath;
  };
  // Agency logos (a barangay unit's or a response agency's): the agency's own administrators only. An agency
  // administrator's profile picture is the agency logo. Returns { agencyId, barangay }.
  const LOGO_REFUSED = "Only the agency's administrators can change its logo.";
  const agencyLogoUnit = async uid => {
    const operator = await actor(uid);
    if (operator?.role !== 'AGENCY_ADMIN') fail(LOGO_REFUSED, 403);
    const unit = { profile: await repo.read(`${CITY}/agency/${key(operator.agencyId, 'agency')}/profile`) };
    if (!unit.profile) fail(LOGO_REFUSED, 403);
    return { agencyId: operator.agencyId, barangay: isBarangayUnit(unit) };
  };
  // Saves (or clears, with null) the agency's logo and returns the previous file path.
  const saveAgencyLogo = async (uid, action, logo) => {
    const { agencyId } = await agencyLogoUnit(uid);
    let previousPath = null;
    await mutate(uid, agencyId, false, action, null, state => {
      const profile = state.agency?.[agencyId]?.profile;
      if (!profile) fail(LOGO_REFUSED, 403);
      previousPath = profile.logo?.path || null;
      profile.logo = logo;
    });
    return previousPath;
  };
  // The parts of the city needed to check that an email is not used yet: every profile and the invitations.
  const readPeople = async () => {
    const [agency, admins, citizens, invitations] = await Promise.all([repo.read(`${CITY}/agency`), repo.read(`${CITY}/command_center/admins`),
      repo.read(`${CITY}/citizens`), repo.read(`${CITY}/agency_invitations`)]);
    return { agency: agency || {}, command_center: { admins: admins || {} }, citizens: citizens || {}, agency_invitations: invitations || {} };
  };
  const emailTaken = (state, value) => Object.values(allProfiles(state)).some(user => user.email?.toLowerCase() === value);
  // A barangay unit (agency type BARANGAY) for one Tabuk barangay, chosen by its PSGC code. One unit per barangay. It
  // responds to no emergencies, so routing never recommends it. No station is created: its admins click the map to
  // place the "Barangay hall" themselves. Contact details may be added later by its admins.
  async function createBarangayUnit(uid, input) {
    const barangayCode = str(input.barangayCode, 'barangay');
    const feature = barangayFeature(barangayCode, boundaries);
    if (!feature) fail('Choose a barangay of the City of Tabuk.');
    const barangayName = feature.properties.name;
    const agencyId = code(input.code || `BRGY_${barangayName.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`.slice(0, 32));
    const agencyHotline = hotline(input.hotline);
    const contactNumber = str(input.contactNumber ?? '', 'contact number', false);
    const address = str(input.address || `Barangay ${barangayName}, City of Tabuk`, 'office address');
    const timestamp = now();
    const profile = { name: input.name ? str(input.name, 'barangay unit name') : `Barangay ${barangayName}`, code: agencyId, type: 'BARANGAY', types: ['BARANGAY'],
      emergencyTypes: [], barangayCode, barangayName, description: str(input.description || '', 'description', false),
      contactEmail: input.contactEmail ? email(input.contactEmail) : '', contactNumber, address,
      ...(agencyHotline ? { hotline: agencyHotline } : {}), active: input.active !== false, createdAt: timestamp, createdBy: uid };
    await mutate(uid, agencyId, true, 'BARANGAY_UNIT_CREATED', null, state => {
      state.agency ||= {};
      if (state.agency[agencyId]) fail('Agency ID already exists.', 409);
      if (Object.values(state.agency).some(agency => isBarangayUnit(agency) && agency.profile.barangayCode === barangayCode)) fail(`Barangay ${barangayName} already has a unit.`, 409);
      state.agency[agencyId] = { profile };
    });
    return { id: agencyId, message: 'Barangay unit created. You may now invite its administrator.' };
  }
  // Team and vehicle changes check active assignments, so they run on the whole city branch.
  async function agencyTransact(uid, agencyId, action, resourceId, change) {
    const auditId = id(); const timestamp = now();
    await transactCity(repo, state => {
      permit(profileOf(state, uid), agencyId);
      const agency = state.agency?.[agencyId];
      if (agency?.profile?.active !== true) fail('An active agency is required.');
      const details = change({ state, agency, timestamp }) || {};
      state.audit_logs ||= {};
      state.audit_logs[auditId] = { actorUid: uid, agencyId, action, resourceId, ...details, timestamp };
      return state;
    });
  }
  return {
    // Rebuilds the citizens' hotline list and the derived lists (access_control, active_incidents…) from the current
    // data. Run once at startup, so data imported by the migration is indexed too.
    async syncPublicHotlines() {
      await transactCity(repo, state => {
        syncPublicHotlines(state);
        return state;
      });
    },
    async stationDirectory(uid) {
      const operator = await actor(uid);
      const [agencies, commandStations] = await Promise.all([repo.read(`${CITY}/agency`), repo.read(`${CITY}/command_center/stations`)]);
      // Command Center stations have no agency: command administrators see all of them, and an agency administrator
      // sees only the one they deploy from, attached to their agency.
      const scope = operator.role === 'AGENCY_ADMIN' ? operator.agencyId : null;
      const own = scope && operator.stationSource === 'COMMAND_CENTER' ? commandStations?.[operator.stationId] : null;
      const commandRecords = !scope ? activeStations(commandStations)
        : own && own.active !== false ? { [operator.stationId]: { ...own, agencyId: scope } } : {};
      return { data: stationMapRecords({}, commandRecords, agencies || {}, scope) };
    },
    // Public details of every agency for directories and incident cards: no members, emails or invitations.
    async agencyDirectory(uid) {
      await actor(uid);
      const agencies = await repo.read(`${CITY}/agency`) || {};
      return { data: Object.fromEntries(Object.entries(agencies).filter(([, agency]) => agency?.profile).map(([agencyId, { profile }]) => [agencyId, {
        id: agencyId, name: profile.name || agencyId, type: profile.type || '', types: profile.types || (profile.type ? [profile.type] : []), emergencyTypes: profile.emergencyTypes || [], active: profile.active === true, hotline: profile.hotline || '',
        ...(profile.barangayCode ? { barangayCode: profile.barangayCode } : {}),
        ...(profile.logo?.url ? { logoUrl: profile.logo.url } : {}),
      }])) };
    },
    // The City of Tabuk barangays (name and PSGC code, by name) for the "Create barangay unit" form, each with the
    // agency ID of its unit when it already has one. System Administrators only.
    async barangayList(uid) {
      permit(await actor(uid), null, true);
      const agencies = await repo.read(`${CITY}/agency`) || {};
      const units = Object.fromEntries(Object.entries(agencies).filter(([, agency]) => isBarangayUnit(agency)).map(([agencyId, agency]) => [agency.profile.barangayCode, agencyId]));
      return { data: (boundaries?.features || []).map(({ properties }) => ({ pcode: properties.pcode, name: properties.name, unitId: units[properties.pcode] || null }))
        .sort((a, b) => a.name.localeCompare(b.name)) };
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
    // The agency's own administrator or a System Administrator: contact number, contact email and office address.
    // Name, code and type stay as the System Administrator created them.
    async updateAgencyContact(uid, agencyId, input) {
      agencyId = code(agencyId);
      const contactNumber = str(input?.contactNumber ?? '', 'contact number', false);
      if (contactNumber.length > 40) fail('Contact number must be 40 characters or fewer.');
      const contactEmail = input?.contactEmail ? email(input.contactEmail) : '';
      const address = str(input?.address, 'office address');
      await mutate(uid, agencyId, false, 'AGENCY_CONTACT_UPDATED', null, state => {
        const profile = state.agency?.[agencyId]?.profile;
        if (!profile) fail('Agency not found.', 404);
        Object.assign(profile, { contactNumber, contactEmail, address, updatedAt: now() });
      });
      return { message: 'Contact details saved.' };
    },
    async consolidateAccountRole(uid) {
      const original = await context.profile(uid);
      if (!original || !retiredRoleTargets[original.role]) return { migrated: false };
      // The route uses the verified token UID, never a caller-supplied account ID.
      const account = await auth.getUser(uid);
      if (account.disabled || !account.email || (original.email && account.email.toLowerCase() !== original.email.toLowerCase())) fail('Unable to verify the existing account.', 403);
      const auditId = id();
      await transactCity(repo, state => {
        const current = profileOf(state, uid);
        const target = retiredRoleTargets[current?.role];
        if (!target) return state;
        const revoked = Object.values(state.agency_invitations || {}).some(item => item.uid === uid && item.status === 'REVOKED');
        if (current.email && current.email.toLowerCase() !== account.email.toLowerCase()) fail('Account changed. Sign in again.', 409);
        if (target === 'AGENCY_ADMIN' && !state.agency?.[current.agencyId]?.profile) fail('Agency setup is required before this account can be migrated.', 409);
        current.role = target;
        if (target === 'AGENCY_ADMIN') current.authProvisioned = true;
        if (revoked) current.active = false;
        // The new role may belong in another branch (a retired agency role moves to the agency's administrators).
        putProfile(state, uid, current);
        for (const item of Object.values(state.agency_invitations || {})) if (item.uid === uid) {
          if (retiredRoleTargets[item.role]) item.role = retiredRoleTargets[item.role];
          if (retiredRoleTargets[item.intendedRole]) item.intendedRole = retiredRoleTargets[item.intendedRole];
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
        if (emailTaken(state, details.email)
          || Object.values(state.agency_invitations || {}).some(item => item.email === details.email && (pending(item) || item.status === 'ACTIVE'))) fail('An account or invitation already exists for this email.', 409);
        return agency;
      };
      validate(await readPeople());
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
          validate(state);
          if (profileOf(state, targetUid)) fail('Existing account cannot be overwritten.', 409);
          putProfile(state, targetUid, user);
        });
      } catch (error) {
        let saved;
        try { saved = await repo.read(`${CITY}/${profilePath(targetUid, user)}`); }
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
        if (isBarangayUnit(agency)) fail('Barangay units do not respond to emergencies.');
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
        state.command_center ||= {}; state.command_center.stations ||= {};
        state.command_center.stations[stationId] = { ...value, active: true, createdBy: uid, createdAt: timestamp };
      }, true);
      return { id: stationId, message: 'Station created. You can now choose it as your station.' };
    },
    async commandStations(uid) {
      const operator = await actor(uid);
      commandAccess(operator);
      const stations = await repo.read(`${CITY}/command_center/stations`) || {};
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
        const user = profileOf(state, uid);
        if (!user || user.role !== role || (role === 'AGENCY_ADMIN' && user.agencyId !== agencyId)) fail('Administrator account required.', 403);
        const commandStation = stationId && state.command_center?.stations?.[stationId];
        if (commandStation) {
          if (commandStation.active === false) fail('Choose an active station you created.');
          user.stationId = stationId;
          user.stationSource = 'COMMAND_CENTER';
          return;
        }
        if (role === 'AGENCY_ADMIN') {
          const agency = state.agency?.[agencyId];
          if (!agency?.profile?.active) fail('An active agency is required.');
          if (stationId && !activeStation(agency, stationId)) fail('Station does not belong to this agency.');
          user.stationId = stationId;
          user.stationSource = null;
          return;
        }
        // The Command Center and System Administrators deploy only from stations they created.
        if (stationId) fail('Choose an active station you created.');
        user.stationId = null;
        user.stationSource = null;
      }, role === 'COMMAND_ADMIN');
      return { message: stationId ? 'Station saved.' : 'Station removed.' };
    },
    // Every web admin account sets or removes its own profile photo. The new file is saved before the profile;
    // if the profile save fails the new file is deleted, and after it succeeds the previous file is deleted.
    async setAccountPhoto(uid, input) {
      const image = imageInput(input);
      await photoAccount(uid); // checked before anything is uploaded
      if (!files) fail('Image storage is not configured.', 503);
      const timestamp = now();
      const path = `profile-photos/${key(uid, 'account')}/photo-${timestamp}.${image.ext}`;
      const url = await files.save(path, image.buffer, image.contentType);
      let previousPath;
      try { previousPath = await saveAccountPhoto(uid, 'ACCOUNT_PHOTO_UPDATED', { url, path, contentType: image.contentType, updatedAt: timestamp }); }
      catch (error) { await removeFile(path); throw error; }
      if (previousPath !== path) await removeFile(previousPath);
      return { photoUrl: url, message: 'Photo updated.' };
    },
    async removeAccountPhoto(uid) {
      await removeFile(await saveAccountPhoto(uid, 'ACCOUNT_PHOTO_REMOVED', null));
      return { message: 'Photo removed.' };
    },
    // An agency's administrators set or remove its logo (their profile picture; shown on its hall or station card).
    // Same file handling as photos.
    async setAgencyLogo(uid, input) {
      const image = imageInput(input);
      const { agencyId, barangay } = await agencyLogoUnit(uid); // checked before anything is uploaded
      if (!files) fail('Image storage is not configured.', 503);
      const timestamp = now();
      const path = `${barangay ? 'barangay-logos' : 'agency-logos'}/${agencyId}/logo-${timestamp}.${image.ext}`;
      const url = await files.save(path, image.buffer, image.contentType);
      let previousPath;
      try { previousPath = await saveAgencyLogo(uid, 'AGENCY_LOGO_UPDATED', { url, path, contentType: image.contentType, updatedAt: timestamp }); }
      catch (error) { await removeFile(path); throw error; }
      if (previousPath !== path) await removeFile(previousPath);
      return { logoUrl: url, message: 'Logo updated.' };
    },
    async removeAgencyLogo(uid) {
      await removeFile(await saveAgencyLogo(uid, 'AGENCY_LOGO_REMOVED', null));
      return { message: 'Logo removed.' };
    },
    // Only System Administrators create Command Center admins. The profile is saved in command_center/admins.
    async createCommandAdmin(uid, input) {
      permit(await actor(uid), null, true);
      const details = { displayName: str(input?.displayName, 'full name'), email: email(input?.email) };
      const password = typeof input?.password === 'string' ? input.password : '';
      if (password.length < 6 || password.length > 128) fail('Password must be 6 to 128 characters.');
      const validate = state => {
        if (emailTaken(state, details.email)) fail('An account already exists for this email.', 409);
      };
      validate(await readPeople());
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
          if (profileOf(state, targetUid)) fail('Existing account cannot be overwritten.', 409);
          putProfile(state, targetUid, user);
        });
      } catch (error) {
        let saved;
        try { saved = await repo.read(`${CITY}/command_center/admins/${targetUid}`); }
        catch { fail('Unable to confirm account creation. Check the Firebase account before retrying.', 503); }
        if (saved?.createdBy !== uid || saved?.role !== 'COMMAND_ADMIN' || saved?.email !== details.email) {
          try { await auth.deleteUser(targetUid); }
          catch { fail('Account data could not be saved or the new login removed. Resolve the Firebase account before retrying.', 503); }
          throw error;
        }
      }
      return { uid: targetUid, message: 'Command Center admin account created. Share the initial credentials securely. No email was sent.' };
    },
    // Reads only the paths the requested collection needs, never the whole database (BUGS.md B37, B38).
    async agencyDispatchData(uid, collection) {
      // A record key that is safe to put in a database path.
      const pathKey = value => typeof value === 'string' && value !== '' && !/[.#$[\]/\u0000-\u001f\u007f]/.test(value);
      if (!pathKey(uid)) fail('Active agency administrator required.', 403);
      const cached = new Map();
      const read = path => { if (!cached.has(path)) cached.set(path, repo.read(path)); return cached.get(path); };
      const access = await read(`${CITY}/access_control/${uid}`);
      const agencyId = access?.agencyId;
      const validAgencyId = pathKey(agencyId);
      const agency = validAgencyId ? await read(`${CITY}/agency/${agencyId}`) : null;
      // An agency administrator's profile is inside their agency's branch.
      const user = requireAgencyDispatch({ access_control: { [uid]: access }, agency: validAgencyId ? { [agencyId]: agency } : {} }, uid);
      const own = item => item.agencyId === user.agencyId;
      // A barangay unit sees every incident, view only, like any agency. The response (assignments, units, their GPS)
      // it sees only for the incidents whose GPS point is inside its barangay.
      const area = isBarangayUnit(agency) ? barangayFeature(agency.profile.barangayCode, boundaries) : null;
      const filter = (items, predicate) => Object.fromEntries(Object.entries(items || {}).filter(([id, item]) => item && predicate(item, id)));
      const incidents = async () => filter(await read(`${CITY}/incidents`), () => true);
      // The agency's own teams; a barangay unit also gets the other agencies' units responding inside its barangay.
      const ownTeams = () => Object.fromEntries(Object.entries(agency.teams || {}).filter(([, team]) => team && typeof team === 'object')
        .map(([id, team]) => [id, { ...team, agencyId: user.agencyId, vehicleType: teamVehicleType(agency, team) }]));
      const teams = async () => (barangay ? { ...(await responding()).units, ...ownTeams() } : ownTeams());
      const users = async () => Object.fromEntries(Object.entries(agencyPeople(agency)).map(([id, member]) => [id,
        // Shared pages need names and assignments, not private profile metadata.
        Object.fromEntries(['displayName', 'email', 'role', 'agencyId', 'stationId', 'teamId', 'active'].filter(field => member[field] !== undefined).map(field => [field, member[field]]))]));
      // A barangay unit follows the response to the emergencies inside its barangay: the active assignments of every
      // agency there, the dispatched units (named by their agency) and the live GPS of those units' responders.
      const responding = async () => {
        const [all, every, city] = await Promise.all([read(`${CITY}/dispatch_assignments`), incidents(), read(`${CITY}/agency`)]);
        const visible = filter(every, item => insideBarangay(item.location, area));
        const active = filter(all, item => Boolean(visible[item.incidentId]) && Boolean(item.status) && !CLOSED_ASSIGNMENT_STATUSES.includes(item.status));
        const units = {};
        for (const item of Object.values(active)) {
          const found = findTeam({ agency: city }, item.teamId);
          if (!found) continue;
          const owner = city?.[found.agencyId];
          units[item.teamId] = { name: owner?.profile?.name || item.agencyName || 'Responding unit', agencyId: found.agencyId, vehicleType: teamVehicleType(owner, found.team),
            active: true, status: found.team.status || 'DISPATCHED', ...(found.team.patrol ? { patrol: true, patrolUid: found.team.patrolUid } : {}), ...(found.team.isSimulation ? { isSimulation: true } : {}) };
        }
        return { active, units };
      };
      const barangay = isBarangayUnit(agency);
      const assignments = async () => (barangay ? (await responding()).active : filter(await read(`${CITY}/dispatch_assignments`), own));
      const stations = async () => {
        // An agency administrator who deploys from a Command Center station gets that one station, attached to their agency.
        const commandStationId = user.stationSource === 'COMMAND_CENTER' && pathKey(user.stationId) ? user.stationId : null;
        const [agencies, ownCommandStation] = await Promise.all([read(`${CITY}/agency`), commandStationId ? read(`${CITY}/command_center/stations/${commandStationId}`) : null]);
        const commandShared = ownCommandStation && ownCommandStation.active !== false ? { [commandStationId]: { ...ownCommandStation, agencyId: user.agencyId } } : {};
        return stationMapRecords({}, commandShared, agencies, user.agencyId);
      };
      const builders = {
        incidents,
        teams,
        agencies: async () => ({ [user.agencyId]: { ...agency.profile } }),
        stations,
        'server/City of Tabuk/stations': stations,
        // Live GPS written by the responder app, one point per responder: only this agency's responders.
        'server/City of Tabuk/responder_locations': async () => filter(await read(`${CITY}/responder_locations`), point => own(point)),
        // Live locations shared by staff from the web admin: only this agency's people.
        'server/City of Tabuk/shared_locations': async () => { const [points, staff] = await Promise.all([read(`${CITY}/shared_locations`), users()]); return filter(points, (_, id) => Boolean(staff[id])); },
        dispatch_assignments: assignments,
        // Barangay units only: the units' live points, without names (one per responder, like responder_locations).
        responding_locations: async () => {
          if (!barangay) fail('Unsupported dispatch collection.', 403);
          const [{ units }, points] = await Promise.all([responding(), read(`${CITY}/responder_locations`)]);
          const patrols = new Map(Object.entries(units).filter(([, unit]) => unit.patrol).map(([teamId, unit]) => [unit.patrolUid, teamId]));
          return Object.fromEntries(Object.entries(points || {}).flatMap(([responderUid, point]) => {
            const teamId = units[point?.teamId] ? point.teamId : patrols.get(responderUid);
            if (!teamId) return [];
            return [[responderUid, Object.fromEntries(Object.entries({ ...point, teamId }).filter(([field]) =>
              ['latitude', 'longitude', 'accuracyMeters', 'heading', 'speed', 'updatedAt', 'marker', 'teamId', 'agencyId', 'isSimulation'].includes(field)))]];
          }));
        },
        users,
        notification_jobs: async () => {
          if (barangay) return {};
          const [jobs, ownTeams, ownAssignments] = await Promise.all([read(`${CITY}/notification_jobs`), teams(), assignments()]);
          return filter(jobs, job => job.targetType === 'TEAM' && Boolean(ownTeams[job.targetId]) && (!job.assignmentId || Boolean(ownAssignments[job.assignmentId])));
        },
        incident_events: async () => { const [events, all] = await Promise.all([read(`${CITY}/incident_events`), incidents()]); return filter(events, (_, id) => Boolean(all[id])); },
        system_config: async () => { const [dispatch, environment] = await Promise.all([read(`${CITY}/system_config/dispatch`), read(`${CITY}/system_config/environment`)]); return { dispatch: dispatch || {}, environment: environment || 'LIVE' }; },
        [`server/City of Tabuk/agency/${user.agencyId}/profile`]: async () => agency.profile,
      };
      if (!Object.prototype.hasOwnProperty.call(builders, collection)) fail('Unsupported dispatch collection.', 403);
      return { data: await builders[collection]() };
    },
    // action "dispatchResponder": dispatch a patrolling responder of the agency who is not on a team. A one-person unit
    // ("Patrol · <name>") is created for them and dispatched like any team, in the same transaction, so the phone alert,
    // Acknowledge / En route / Arrived / Resolve and reports work unchanged. The unit is removed when the incident ends.
    async agencyDispatchCommand(uid, input) {
      const ids = { assignmentId: id(), eventId: id(), jobId: id(), auditId: id(), teamId: id() };
      const timestamp = now();
      const patrol = input?.action === 'dispatchResponder';
      let agencyOnly = false;
      await transactCity(repo, state => {
        if (!patrol) {
          const user = profileOf(state, uid);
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
          if (details.position === 'DRIVER' && teamHasOtherDriver(agency, teamId)) fail('This team already has a driver.');
          details.stationId ||= team.stationId || null;
        }
        if (emailTaken(state, details.email)) {
          fail('This email already has an account.', 409);
        }
        if (Object.values(state.agency_invitations || {}).some(item => item.email === details.email && (pending(item) || item.status === 'ACTIVE'))) {
          fail('An invitation already exists for this email.', 409);
        }
        return agency;
      };
      // Check before creating Auth, then recheck in the atomic database mutation.
      validateAgency(await readPeople());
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
          validateAgency(state);
          if (profileOf(state, targetUid)) fail('Existing account cannot be overwritten.', 409);
          putProfile(state, targetUid, user);
        });
      } catch (error) {
        // Auth and Realtime Database cannot share a transaction. Confirm whether
        // a failed response actually committed before removing the new Auth user.
        let saved;
        try {
          saved = await repo.read(`${CITY}/agency/${agencyId}/responders/${targetUid}`);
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
      return { revision: Number(await repo.read(DATA_REVISION)) || 0 };
    },
    async list(uid) {
      const operator = await actor(uid);
      const agencyIds = ['SYSTEM_ADMIN', 'COMMAND_ADMIN'].includes(operator.role)
        ? Object.keys(await repo.read(`${CITY}/agency`) || {}) : [operator.agencyId];
      const agencies = await Promise.all(agencyIds.map(async agencyId => {
        const agency = await repo.read(`${CITY}/agency/${agencyId}`);
        // Vehicles: the active ones (removed vehicles keep active: false), for the Agencies & stations page counts.
        const vehicles = Object.fromEntries(Object.entries(agency?.vehicles || {}).filter(([, vehicle]) => vehicle && vehicle.active !== false));
        const members = Object.fromEntries(Object.entries(agencyPeople(agency)).map(([memberUid, member]) => [memberUid, { ...member, displayName: member.displayName || '', email: member.email || '' }]));
        return { ...agency?.profile, id: agencyId, stations: activeStations(agency?.stations), teams: Object.fromEntries(Object.entries(agency?.teams || {}).filter(([, team]) => !team?.removedAt)), vehicles, members };
      }));
      // Invitations are private and served only after checking agency membership.
      const invitations = Object.entries(await repo.read(`${CITY}/agency_invitations`) || {})
        .filter(([, item]) => operator.role === 'SYSTEM_ADMIN' || (operator.role !== 'COMMAND_ADMIN' && item.agencyId === operator.agencyId))
        .map(([id, item]) => ({ ...item, role: retiredRoleTargets[item.role] || item.role, id, status: item.status.startsWith('PENDING_') && !pending(item) ? 'EXPIRED' : item.status }));
      return { agencies, invitations };
    },
    async createAgency(uid, input) {
      if (input.active !== undefined && typeof input.active !== 'boolean') fail('Agency status must be a boolean.');
      const types = agencyTypes(input);
      if (types[0] === 'BARANGAY') return createBarangayUnit(uid, input);
      const agencyId = code(input.code);
      const agencyHotline = hotline(input.hotline);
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
        const user = responderOf(agency, targetUid);
        if (!agency || !user || user.agencyId !== agencyId) fail('Responder does not belong to this agency.', 403);
        if (personal.position === 'DRIVER' && user.teamId && teamHasOtherDriver(agency, user.teamId, targetUid)) fail('This responder\'s team already has a driver.');
        Object.assign(user, personal, { updatedAt: now() });
      });
      return { message: 'Responder details updated.' };
    },
    async assignResponderTeam(uid, agencyId, targetUid, input) {
      agencyId = code(agencyId); targetUid = key(targetUid, 'responder');
      const teamId = input.teamId ? key(input.teamId, 'team') : null;
      await mutate(uid, agencyId, false, teamId ? 'RESPONDER_TEAM_ASSIGNED' : 'RESPONDER_TEAM_REMOVED', targetUid, state => {
        const agency = state.agency?.[agencyId];
        const user = responderOf(agency, targetUid);
        if (!agency || !user || user.agencyId !== agencyId) fail('Responder does not belong to this agency.', 403);
        const team = teamId ? liveTeam(agency, teamId) : null;
        if (teamId && !team) fail('Team does not belong to this agency.', 403);
        if (user.teamId && user.teamId !== teamId && hasActiveAssignment(state, user.teamId)) {
          fail('This responder\'s current team is on an active assignment. Finish it before moving them.');
        }
        if (teamId && teamId !== user.teamId && user.position === 'DRIVER' && teamHasOtherDriver(agency, teamId, targetUid)) {
          fail(`${team.name || 'This team'} already has a driver.`);
        }
        // A leader who leaves the team stops being its leader.
        const previousTeam = user.teamId && user.teamId !== teamId ? agency.teams?.[user.teamId] : null;
        if (previousTeam?.leaderUid === targetUid) previousTeam.leaderUid = null;
        const fields = teamId
          ? { teamId, ...(team.stationId ? { stationId: team.stationId } : {}) }
          : { teamId: null };
        Object.assign(user, fields, { updatedAt: now() });
      });
      return { message: teamId ? 'Responder added to the team.' : 'Responder removed from the team.' };
    },
    // Agency admins delete their own responders; System Administrators may delete any account.
    // The profile is kept without the email (marked deletedAt) so past incidents and audit entries still show the
    // name; it is hidden from every list. The Firebase login is removed after the commit.
    async deleteResponder(uid, agencyId, targetUid, input) {
      agencyId = code(agencyId); targetUid = key(targetUid, 'responder');
      if (uid === targetUid) fail('You cannot delete your own account.');
      await mutate(uid, agencyId, false, 'RESPONDER_DELETED', targetUid, (state, operator) => {
        const agency = state.agency?.[agencyId];
        const user = agencyPeople(agency)[targetUid];
        if (!agency || !user || user.agencyId !== agencyId) fail('Member does not belong to this agency.', 403);
        if (operator.role !== 'SYSTEM_ADMIN' && user.role !== 'RESPONDER') fail('System administrator required for privileged accounts.', 403);
        const expected = `${String(user.email || '').toLowerCase()}delete`;
        if (!user.email || String(input?.confirmation ?? '').trim().toLowerCase() !== expected) fail('Type the account email followed by "delete" to confirm.');
        if (user.teamId && hasActiveAssignment(state, user.teamId)) fail('This responder\'s team is on an active assignment. Finish it before deleting the account.');
        if (user.teamId && agency.teams?.[user.teamId]?.leaderUid === targetUid) agency.teams[user.teamId].leaderUid = null;
        putProfile(state, targetUid, { displayName: user.displayName || '', role: user.role, agencyId, active: false, deletedAt: now(), deletedBy: uid });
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
        const user = agencyPeople(agency)[targetUid];
        if (!user || user.agencyId !== agencyId) fail('Member does not belong to this agency.', 403);
        if (operator.role !== 'SYSTEM_ADMIN' && user.role !== 'RESPONDER') fail('System administrator required for privileged accounts.', 403);
        if (uid === targetUid) fail('You cannot change your own status.');
        if (input.active && !agency.profile.active) fail('Activate the agency first.');
        if (input.active && Object.values(state.agency_invitations || {}).some(item => item.uid === targetUid && item.status === 'REVOKED')) fail('Revoked accounts require a new authorization process.');
        user.active = input.active;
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
        await transactCity(repo, state => {
          permit(profileOf(state, uid), agencyId);
          const agency = state.agency?.[agencyId];
          if (agency?.profile?.active !== true) fail('An active agency is required.');
          const team = agency.teams?.[teamId];
          if (!team || team.removedAt) fail('Team does not belong to this agency.', 403);
          if (hasActiveAssignment(state, teamId)) fail('Finish the active assignment before changing team readiness.');
          if (input.active !== undefined) team.active = input.active;
          if (input.status === 'AVAILABLE' && team.active !== true) fail('Activate the team before making it available.');
          team.status = team.active !== true ? 'UNAVAILABLE' : input.status || (['AVAILABLE', 'UNAVAILABLE'].includes(team.status) ? team.status : 'UNAVAILABLE');
          team.updatedAt = timestamp;
          state.audit_logs ||= {};
          state.audit_logs[auditId] = { actorUid: uid, agencyId, resourceId: teamId, action: 'TEAM_READINESS_UPDATED', timestamp };
          return state;
        });
        return { message: 'Team readiness updated.' };
      }
      const resourceId = input.id ? key(input.id) : id();
      const value = collection === 'stations' ? stationInput(input) : { name: str(input.name, 'team name'), stationId: input.stationId ? key(input.stationId) : null };
      if (collection === 'teams') {
        const auditId = id(); const timestamp = now();
        // The whole city branch: the active-assignment check and the responder cascade must commit together.
        await transactCity(repo, state => {
          permit(profileOf(state, uid), agencyId);
          const agency = state.agency?.[agencyId];
          if (agency?.profile?.active !== true) fail('An active agency is required.');
          if (value.stationId && !activeStation(agency, value.stationId)) fail('Invalid agency station.');
          refuseOtherAgencyTeam(state, agencyId, resourceId);
          agency.teams ||= {};
          const existing = agency.teams[resourceId];
          if (existing?.removedAt) fail('Team does not belong to this agency.', 403);
          const fromStationId = existing?.stationId || null;
          const moved = Boolean(existing) && fromStationId !== value.stationId;
          const responderUids = [];
          if (moved) {
            if (hasActiveAssignment(state, resourceId)) fail('Team is on an active assignment. Finish it before changing the team station.');
            for (const [memberUid, member] of Object.entries(agencyPeople(agency))) {
              if (member.teamId !== resourceId) continue;
              member.stationId = value.stationId;
              responderUids.push(memberUid);
            }
          }
          // Preserve operational fields on existing teams.
          agency.teams[resourceId] = { ...existing, ...value, agencyId, updatedAt: timestamp };
          // The team's vehicle moves with it; a team left without a station gives its vehicle back.
          const vehicle = moved && existing.vehicleId ? agency.vehicles?.[existing.vehicleId] : null;
          if (vehicle && value.stationId) Object.assign(vehicle, { stationId: value.stationId, updatedAt: timestamp });
          else if (vehicle) { Object.assign(vehicle, { teamId: null, updatedAt: timestamp }); agency.teams[resourceId].vehicleId = null; }
          state.audit_logs ||= {};
          state.audit_logs[auditId] = moved
            ? { actorUid: uid, agencyId, resourceId, action: 'TEAM_STATION_TRANSFERRED', fromStationId, toStationId: value.stationId, responderUids, timestamp }
            : { actorUid: uid, targetUid: null, agencyId, action: 'TEAMS_SAVED', timestamp };
          return state;
        });
        return { message: 'Team saved.' };
      }
      await mutate(uid, agencyId, false, 'STATIONS_SAVED', null, state => {
        const agency = state.agency?.[agencyId];
        if (!agency?.profile?.active) fail('An active agency is required.');
        // A barangay unit's stations (its hall) are placed by hand and must stay inside its own barangay.
        if (isBarangayUnit(agency) && !insideBarangay(value, barangayFeature(agency.profile.barangayCode, boundaries))) {
          fail(`Place the station inside Barangay ${agency.profile.barangayName || 'boundaries'}.`);
        }
        agency.stations ||= {};
        // Preserve operational fields on existing stations.
        agency.stations[resourceId] = { ...agency.stations[resourceId], ...value, updatedAt: now() };
      });
      return { message: 'Station saved.' };
    },
    async assignStation(uid, agencyId, input) {
      agencyId = code(agencyId);
      const targetUid = key(input.uid, 'responder UID');
      const stationId = input.stationId ? key(input.stationId, 'station ID') : null;
      await mutate(uid, agencyId, false, 'RESPONDER_STATION_ASSIGNED', targetUid, state => {
        const agency = state.agency?.[agencyId];
        if (!agency?.profile?.active) fail('An active agency is required.');
        const user = responderOf(agency, targetUid);
        if (!user || user.agencyId !== agencyId) fail('Responder does not belong to this agency.', 403);
        if (stationId && !activeStation(agency, stationId)) fail('Station does not belong to this agency.');
        if (user.teamId && agency.teams?.[user.teamId]?.stationId && agency.teams[user.teamId].stationId !== stationId) fail('Responder team belongs to another station. Update the team assignment first.');
        user.stationId = stationId;
      });
      return { message: 'Responder station assignment saved.' };
    },
    // Only the agency's own administrator can remove a station. The station record is kept, but hidden.
    // Its teams and people are unassigned from it in the same commit.
    async deactivateStation(uid, agencyId, stationId, input) {
      agencyId = code(agencyId); stationId = key(stationId, 'station ID');
      const auditId = id(); const timestamp = now();
      // The whole city branch: the active-assignment check and the cascade must commit together.
      await transactCity(repo, state => {
        const operator = profileOf(state, uid);
        permit(operator, agencyId);
        if (operator.role !== 'AGENCY_ADMIN') fail('Only the agency administrator can remove a station.', 403);
        const agency = state.agency?.[agencyId];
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
        for (const teamId of teamIds) agency.teams[teamId] = { ...agency.teams[teamId], stationId: null, updatedAt: timestamp };
        for (const person of Object.values(agencyPeople(agency))) if (person.stationId === stationId) person.stationId = null;
        syncPublicHotlines(state);
        state.audit_logs ||= {};
        state.audit_logs[auditId] = { actorUid: uid, agencyId, resourceId: stationId, action: 'STATION_DEACTIVATED', timestamp };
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
        // The station page locks the status while the vehicle's team is on an incident; other clients get the same rule.
        if (currentTeam && value.status !== (existing.status || 'READY') && hasActiveAssignment(state, currentTeam)) {
          fail(`${agency.teams?.[currentTeam]?.name || 'This vehicle\'s team'} is on an active assignment. Finish it before changing the vehicle's status.`);
        }
        const targetTeam = requestedTeam === undefined ? currentTeam : requestedTeam;
        if (targetTeam && targetTeam === currentTeam && existing.stationId !== value.stationId) {
          fail(`This vehicle is used by ${agency.teams?.[currentTeam]?.name || 'a team'}. Remove it from the team before moving it to another station.`);
        }
        if (currentTeam && currentTeam !== targetTeam && agency.teams?.[currentTeam]) setTeamVehicle({ state, agency, teamId: currentTeam, vehicleId: null, timestamp });
        agency.vehicles ||= {};
        agency.vehicles[vehicleId] = { ...existing, ...value, teamId: agency.vehicles[vehicleId]?.teamId ?? null, active: true, createdAt: existing?.createdAt ?? timestamp, updatedAt: timestamp };
        if (targetTeam && targetTeam !== currentTeam) {
          if (!liveTeam(agency, targetTeam)) fail('Team does not belong to this agency.', 403);
          setTeamVehicle({ state, agency, teamId: targetTeam, vehicleId, timestamp });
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
        if (team?.vehicleId === vehicleId) Object.assign(team, { vehicleId: null, updatedAt: timestamp });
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
        setTeamVehicle({ state, agency, teamId, vehicleId, timestamp, refuseTaken: true });
        return { vehicleId };
      });
      return { message: vehicleId ? 'Vehicle assigned.' : 'Vehicle removed from the team.' };
    },
    // One responder on the team leads it. Leaving the team clears it (see assignResponderTeam).
    async setTeamLeader(uid, agencyId, teamId, input) {
      agencyId = code(agencyId); teamId = key(teamId, 'team');
      const leaderUid = input?.leaderUid ? key(input.leaderUid, 'responder') : null;
      await agencyTransact(uid, agencyId, 'TEAM_LEADER_SAVED', teamId, ({ agency, timestamp }) => {
        const team = liveTeam(agency, teamId);
        if (!team) fail('Team does not belong to this agency.', 403);
        const member = leaderUid ? responderOf(agency, leaderUid) : null;
        if (leaderUid && (!member || member.agencyId !== agencyId || member.teamId !== teamId)) fail('Choose a responder on this team.');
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
      await agencyTransact(uid, agencyId, input.id ? 'TEAM_SAVED' : 'TEAM_CREATED', teamId, ({ state, agency, timestamp }) => {
        agency.teams ||= {};
        if (input.id && !liveTeam(agency, teamId)) fail('Team does not belong to this agency.', 403);
        refuseOtherAgencyTeam(state, agencyId, teamId);
        if (!input.id) {
          if (!stationId || !activeStation(agency, stationId)) fail('Choose a station for the new team.');
          agency.teams[teamId] = { agencyId, stationId, active: false, status: 'UNAVAILABLE', createdAt: timestamp };
        }
        const team = agency.teams[teamId];
        const people = agencyPeople(agency);
        const teamOf = memberUid => people[memberUid]?.teamId || null;
        const positionOf = memberUid => people[memberUid]?.position || 'MEMBER';
        const current = Object.keys(people).filter(memberUid => teamOf(memberUid) === teamId);
        const wanted = value.members.map(item => item.uid);
        const added = wanted.filter(memberUid => !current.includes(memberUid));
        const removed = current.filter(memberUid => !wanted.includes(memberUid));
        if ((added.length || removed.length) && hasActiveAssignment(state, teamId)) fail('Team is on an active assignment. Finish it before changing its members.');
        for (const memberUid of added) {
          const member = responderOf(agency, memberUid);
          if (!member || member.agencyId !== agencyId) fail('Choose responders from your agency.', 403);
          if (member.active === false) fail(`${member.displayName || 'This responder'} is inactive.`);
          const from = teamOf(memberUid);
          if (from && hasActiveAssignment(state, from)) fail(`${member.displayName || 'A responder'}'s team is on an active assignment. Finish it before moving them.`);
          if (from && agency.teams?.[from]?.leaderUid === memberUid) agency.teams[from].leaderUid = null;
          Object.assign(member, { teamId, ...(team.stationId ? { stationId: team.stationId } : {}), updatedAt: timestamp });
        }
        for (const memberUid of removed) Object.assign(people[memberUid], { teamId: null, updatedAt: timestamp });
        const leaders = value.members.filter(item => item.role === 'LEADER');
        if (leaders.length > 1) fail('A team can have one team leader.');
        for (const { uid: memberUid, role } of value.members) {
          if (role === 'LEADER' || positionOf(memberUid) === role) continue;
          Object.assign(people[memberUid], { position: role, updatedAt: timestamp });
        }
        if (wanted.filter(memberUid => positionOf(memberUid) === 'DRIVER').length > 1) fail('A team can have one driver.');
        Object.assign(team, { name: value.name, teamType: value.teamType || null, leaderUid: leaders[0]?.uid || null, updatedAt: timestamp });
        setTeamVehicle({ state, agency, teamId, vehicleId: value.vehicleId, timestamp, refuseTaken: true });
        return { added, removed };
      });
      return { id: teamId, message: input.id ? 'Team saved.' : 'Team added.' };
    },
    // A removed team is hidden and can't be dispatched; past reports keep its name. Its members are left without a
    // team and its vehicle is freed. Not allowed while the team is on an active assignment.
    async removeTeam(uid, agencyId, teamId) {
      agencyId = code(agencyId); teamId = key(teamId, 'team');
      await agencyTransact(uid, agencyId, 'TEAM_REMOVED', teamId, ({ state, agency, timestamp }) => {
        const team = liveTeam(agency, teamId);
        if (!team) fail('Team does not belong to this agency.', 403);
        if (hasActiveAssignment(state, teamId)) fail('Team is on an active assignment. Finish it before removing the team.');
        const people = agencyPeople(agency);
        const memberUids = Object.keys(people).filter(memberUid => people[memberUid].teamId === teamId);
        for (const memberUid of memberUids) Object.assign(people[memberUid], { teamId: null, updatedAt: timestamp });
        setTeamVehicle({ state, agency, teamId, vehicleId: null, timestamp });
        Object.assign(team, { active: false, status: 'UNAVAILABLE', leaderUid: null, removedAt: timestamp, removedBy: uid, updatedAt: timestamp });
        return { responderUids: memberUids };
      });
      return { message: 'Team removed.' };
    },
  };
}

export { createAgencyManagement, createPatrolUnit };
