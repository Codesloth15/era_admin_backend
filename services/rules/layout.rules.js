// Database layout version 2: everything under server/City of Tabuk. Functions here take the city branch.
//
// People are stored by role:
//   citizens/{uid}/profile                       citizens (written by the citizen app)
//   command_center/admins/{uid}                  SYSTEM_ADMIN and COMMAND_ADMIN
//   agency/{agencyId}/admins/{uid}               AGENCY_ADMIN
//   agency/{agencyId}/responders/{uid}           RESPONDER
// access_control/{uid} (role, agency, station, team, active) is rebuilt from those profiles on every backend write,
// so database rules and sign-in checks can find a person without searching every branch.
//
// Derived lists, also rebuilt on every backend write (refreshIndexes):
//   active_incidents/{incidentId}                small summary of each incident not yet cancelled or closed
//   citizen_incidents/{reporterUid}/{incidentId} true, so the citizen app can list "my reports"
//   agency/{agencyId}/active_dispatches/{id}     summary of the agency's assignments still in progress
import { CITY } from '../../config/data-paths.js';

const SCHEMA_VERSION = 2;
const COMMAND_ROLES = ['SYSTEM_ADMIN', 'COMMAND_ADMIN'];
// Only used to transition previously registered accounts and invitations.
const retiredRoleTargets = Object.assign(Object.create(null), { COMMAND_DISPATCHER: 'COMMAND_ADMIN', AGENCY_DISPATCHER: 'AGENCY_ADMIN' });
const CLOSED_ASSIGNMENT_STATUSES = ['COMPLETED', 'CANCELLED', 'REJECTED', 'DECLINED', 'EXPIRED'];
const FINISHED_INCIDENT_STATUSES = ['CANCELLED', 'CLOSED'];

const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// Firebase refuses undefined values: drop them.
const compact = value => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));

// The branch (path parts under the city) that holds a staff profile, or null for citizens and unknown roles.
function staffBranch(profile) {
  const role = retiredRoleTargets[profile?.role] || profile?.role;
  if (COMMAND_ROLES.includes(role)) return ['command_center', 'admins'];
  if (role === 'AGENCY_ADMIN' && profile.agencyId) return ['agency', profile.agencyId, 'admins'];
  if (role === 'RESPONDER' && profile.agencyId) return ['agency', profile.agencyId, 'responders'];
  return null;
}
// Path under the city of a person's profile, from their access_control entry (or profile).
function profilePath(uid, entry) {
  const branch = staffBranch(entry);
  if (branch) return [...branch, uid].join('/');
  return entry?.role === 'CITIZEN' ? `citizens/${uid}/profile` : null;
}

// Every staff profile: { uid: profile }. Removed accounts (deletedAt) are included.
function staffProfiles(city) {
  const result = { ...(isRecord(city?.command_center?.admins) ? city.command_center.admins : {}) };
  for (const agency of Object.values(city?.agency || {})) {
    if (!isRecord(agency)) continue;
    Object.assign(result, isRecord(agency.admins) ? agency.admins : {}, isRecord(agency.responders) ? agency.responders : {});
  }
  return Object.fromEntries(Object.entries(result).filter(([, profile]) => isRecord(profile)));
}
// Staff and citizen profiles: { uid: profile }.
function allProfiles(city) {
  const citizens = Object.entries(city?.citizens || {}).filter(([, item]) => isRecord(item?.profile)).map(([uid, item]) => [uid, item.profile]);
  return { ...Object.fromEntries(citizens), ...staffProfiles(city) };
}
// The stored profile object (edits to it are saved), or undefined.
function profileOf(city, uid) {
  if (typeof uid !== 'string' || !uid) return undefined;
  const path = profilePath(uid, city?.access_control?.[uid]);
  const indexed = path ? path.split('/').reduce((node, part) => node?.[part], city) : undefined;
  return isRecord(indexed) ? indexed : staffProfiles(city)[uid] ?? (isRecord(city?.citizens?.[uid]?.profile) ? city.citizens[uid].profile : undefined);
}
// An agency's current people (administrators and responders): { uid: profile }. Removed accounts are left out.
function agencyPeople(agency) {
  const people = { ...(isRecord(agency?.admins) ? agency.admins : {}), ...(isRecord(agency?.responders) ? agency.responders : {}) };
  return Object.fromEntries(Object.entries(people).filter(([, profile]) => isRecord(profile) && !profile.deletedAt));
}
// Saves a profile in the branch for its role, removing it from any other branch (a role or agency change moves it).
function putProfile(city, uid, profile) {
  if (city.command_center?.admins) delete city.command_center.admins[uid];
  for (const agency of Object.values(city.agency || {})) {
    if (agency?.admins) delete agency.admins[uid];
    if (agency?.responders) delete agency.responders[uid];
  }
  const branch = staffBranch(profile);
  if (!branch) {
    city.citizens ||= {}; city.citizens[uid] ||= {}; city.citizens[uid].profile = profile;
    return profile;
  }
  if (city.citizens?.[uid]) delete city.citizens[uid].profile;
  const parent = branch.reduce((node, part) => (node[part] ||= {}), city);
  parent[uid] = profile;
  return profile;
}

// A team by ID: { agencyId, team } (the stored team object), or null.
function findTeam(city, teamId) {
  if (typeof teamId !== 'string' || !teamId) return null;
  for (const [agencyId, agency] of Object.entries(city?.agency || {})) {
    const team = agency?.teams?.[teamId];
    if (isRecord(team)) return { agencyId, team };
  }
  return null;
}
// The type of a team's vehicle (FIRE_TRUCK, AMBULANCE…), or null. The maps draw it when a responder's point has no marker.
function teamVehicleType(agency, team) {
  const vehicle = team?.vehicleId ? agency?.vehicles?.[team.vehicleId] : null;
  return vehicle && vehicle.active !== false ? vehicle.type || null : null;
}

// Every response report of every agency: { reportId: report } (report IDs are unique across agencies).
function allResponseReports(city) {
  return Object.assign({}, ...Object.values(city?.agency || {}).map(agency => (isRecord(agency?.response_reports) ? agency.response_reports : {})));
}

const accessEntry = profile => compact({
  role: profile.role || 'CITIZEN',
  agencyId: profile.agencyId || null,
  stationId: profile.stationId || null,
  teamId: profile.teamId || null,
  active: profile.active === true && !profile.deletedAt,
  authProvisioned: profile.authProvisioned === true,
});
// Agencies taking part in an incident: the lead, recommended agencies and those with a team dispatched to it.
function incidentAgencies(city, incidentId, incident) {
  const agencies = { ...(isRecord(incident.recommendedAgencies) ? incident.recommendedAgencies : {}) };
  if (incident.leadAgencyId) agencies[incident.leadAgencyId] = true;
  for (const assignment of Object.values(city.dispatch_assignments || {})) {
    if (assignment?.incidentId === incidentId && assignment.agencyId) agencies[assignment.agencyId] = true;
  }
  return Object.fromEntries(Object.keys(agencies).filter(agencyId => agencies[agencyId] === true).map(agencyId => [agencyId, true]));
}
// What the live map needs. No reporter name, phone or account.
function incidentSummary(city, incidentId, incident) {
  const location = isRecord(incident.location) ? incident.location : {};
  return compact({
    type: incident.type ?? null,
    priority: incident.priority ?? null,
    status: incident.status ?? null,
    isSimulation: incident.isSimulation === true,
    needsOperatorVerification: incident.needsOperatorVerification === true,
    location: compact({ latitude: location.latitude, longitude: location.longitude, address: location.address, barangay: location.barangay, barangayCode: location.barangayCode }),
    leadAgencyId: incident.leadAgencyId ?? null,
    agencyIds: incidentAgencies(city, incidentId, incident),
    createdAt: incident.createdAt ?? null,
    updatedAt: incident.updatedAt ?? null,
    version: incident.version ?? null,
  });
}
const dispatchSummary = assignment => compact({
  incidentId: assignment.incidentId ?? null, teamId: assignment.teamId ?? null, status: assignment.status ?? null,
  assignedAt: assignment.assignedAt ?? null, isSimulation: assignment.isSimulation === true,
});

// Rebuilds the derived lists and team fields. Called at the end of every backend write to the city branch.
function refreshIndexes(city) {
  if (!isRecord(city)) return city;
  city.schemaVersion = SCHEMA_VERSION;
  city.access_control = Object.fromEntries(Object.entries(allProfiles(city)).map(([uid, profile]) => [uid, accessEntry(profile)]));
  const incidents = Object.entries(city.incidents || {}).filter(([, incident]) => isRecord(incident));
  city.active_incidents = Object.fromEntries(incidents.filter(([, incident]) => !FINISHED_INCIDENT_STATUSES.includes(incident.status))
    .map(([incidentId, incident]) => [incidentId, incidentSummary(city, incidentId, incident)]));
  city.citizen_incidents = {};
  for (const [incidentId, incident] of incidents) {
    if (typeof incident.reporterId !== 'string' || !incident.reporterId || /[.#$[\]/]/.test(incident.reporterId)) continue;
    (city.citizen_incidents[incident.reporterId] ||= {})[incidentId] = true;
  }
  for (const [agencyId, agency] of Object.entries(city.agency || {})) {
    if (!isRecord(agency)) continue;
    agency.active_dispatches = {};
    // Each team knows its agency and vehicle type, for the maps and dispatch lists.
    for (const team of Object.values(agency.teams || {})) {
      if (!isRecord(team)) continue;
      team.agencyId = agencyId;
      team.vehicleType = teamVehicleType(agency, team);
    }
  }
  for (const [assignmentId, assignment] of Object.entries(city.dispatch_assignments || {})) {
    if (!isRecord(assignment) || !assignment.status || CLOSED_ASSIGNMENT_STATUSES.includes(assignment.status)) continue;
    const agency = city.agency?.[assignment.agencyId];
    if (isRecord(agency)) agency.active_dispatches[assignmentId] = dispatchSummary(assignment);
  }
  return city;
}

// A backend write to the whole city branch. change(city) edits and returns it; the derived lists are rebuilt after.
async function transactCity(repo, change) {
  await repo.transact(CITY, state => refreshIndexes(change(state || {})));
}

export {
  SCHEMA_VERSION, COMMAND_ROLES, CLOSED_ASSIGNMENT_STATUSES, FINISHED_INCIDENT_STATUSES, retiredRoleTargets,
  isRecord, compact, staffBranch, profilePath, staffProfiles, allProfiles, profileOf, agencyPeople, putProfile,
  findTeam, teamVehicleType, allResponseReports, incidentSummary, refreshIndexes, transactCity,
};
