// Moves a Realtime Database export from the old layout to layout version 2, where everything lives under
// server/City of Tabuk (see services/rules/layout.rules.js). It never connects to Firebase.
//
//   node database/migrate-v2.js <export.json> <output.json>
//
// Then, in the Firebase console: export a backup, and import <output.json> at the database root.
//
// Old → new (under server/City of Tabuk unless shown otherwise):
//   incidents, incident_events, incident_assignments,
//   dispatch_assignments, team_assignments, notification_jobs,
//   user_locations, admin_invitations                           (root)  → same names
//   audit_logs (root) + command_center/audit_logs                        → audit_logs
//   agency_incidents/{agencyId}/{incidentId}                    (root)  → agency/{agencyId}/incident_refs/{incidentId}
//   teams/{teamId}                                              (root)  → merged into agency/{agencyId}/teams/{teamId}
//   users (root) + users + agency/{id}/members, agency/{id}/responders  → citizens/{uid}/profile,
//                                                                         command_center/admins/{uid},
//                                                                         agency/{id}/admins/{uid}, agency/{id}/responders/{uid}
//   command_stations                                                     → command_center/stations
//   command_center/response_reports/{id}                                 → agency/{agencyId}/response_reports/{id}
//   command_center/responder/active_user                                 → fcm_tokens
//   command_center/alert_notifications                                   → notification_logs
//   data_revision                                               (root)  → data_revision
// Then access_control, active_incidents, citizen_incidents and each agency's active_dispatches are built.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION, isRecord, putProfile, refreshIndexes, staffBranch } from '../services/rules/layout.rules.js';

const CITY_NAME = 'City of Tabuk';
const SAME_NAME = ['incidents', 'incident_events', 'incident_assignments', 'dispatch_assignments', 'team_assignments', 'notification_jobs',
  'user_locations', 'admin_invitations'];
const ROOT_MOVED = [...SAME_NAME, 'agency_incidents', 'audit_logs', 'data_revision', 'teams', 'users'];
const CITY_KEPT = ['system_config', 'advisories', 'public_advisories', 'public_hotlines', 'responder_locations', 'shared_locations', 'agency_invitations'];
const CITY_HANDLED = [...CITY_KEPT, 'agency', 'command_center', 'command_stations', 'users'];
const COMMAND_CENTER_HANDLED = ['audit_logs', 'alert_notifications', 'response_reports', 'responder'];
const AGENCY_PEOPLE = ['members', 'responders', 'admins'];

const record = value => (isRecord(value) ? value : {});
const clone = value => (value === undefined ? undefined : structuredClone(value));
// Membership records were copies of the profile; a field set there (not empty) was the one the screens used.
const mergeMember = (profile, member) => {
  const merged = { ...profile };
  for (const [field, value] of Object.entries(record(member))) if (value !== null && value !== undefined && value !== '') merged[field] = value;
  return merged;
};

function migrateToV2(input) {
  const root = clone(record(input));
  const old = record(root.server?.[CITY_NAME]);
  if (old.schemaVersion === SCHEMA_VERSION) throw new Error('This export is already in layout version 2.');
  const warnings = [];
  const warn = message => warnings.push(message);
  const city = {};

  for (const name of CITY_KEPT) if (old[name] !== undefined) city[name] = old[name];
  for (const name of Object.keys(old)) if (!CITY_HANDLED.includes(name)) { city[name] = old[name]; warn(`Kept unknown city branch "${name}" as it is.`); }
  for (const name of SAME_NAME) if (root[name] !== undefined) city[name] = root[name];
  if (root.data_revision !== undefined) city.data_revision = root.data_revision;

  const commandCenter = record(old.command_center);
  for (const name of Object.keys(commandCenter)) if (!COMMAND_CENTER_HANDLED.includes(name)) warn(`Dropped command_center/${name}: it has no place in layout version 2.`);
  city.audit_logs = { ...record(root.audit_logs), ...record(commandCenter.audit_logs) };
  if (commandCenter.alert_notifications !== undefined) city.notification_logs = commandCenter.alert_notifications;
  if (commandCenter.responder?.active_user !== undefined) city.fcm_tokens = commandCenter.responder.active_user;
  city.command_center = {};
  if (old.command_stations !== undefined) city.command_center.stations = old.command_stations;

  // Agencies, without their people (placed below).
  city.agency = {};
  for (const [agencyId, agency] of Object.entries(record(old.agency))) {
    if (!isRecord(agency)) continue;
    city.agency[agencyId] = Object.fromEntries(Object.entries(agency).filter(([name]) => !AGENCY_PEOPLE.includes(name)));
  }
  const agencyBranch = (agencyId, what) => {
    if (!city.agency[agencyId]) { city.agency[agencyId] = {}; warn(`Agency ${agencyId} has no profile; created an empty branch for its ${what}.`); }
    return city.agency[agencyId];
  };

  // One team record, in its agency. The agency's copy wins over the old root copy.
  for (const [teamId, rootTeam] of Object.entries(record(root.teams))) {
    if (!isRecord(rootTeam)) continue;
    const owner = rootTeam.agencyId || Object.keys(city.agency).find(agencyId => city.agency[agencyId].teams?.[teamId]);
    if (!owner) { warn(`Dropped root team ${teamId}: it has no agency.`); continue; }
    const agency = agencyBranch(owner, 'teams');
    agency.teams ||= {};
    agency.teams[teamId] = { ...rootTeam, ...record(agency.teams[teamId]), agencyId: owner };
  }
  for (const [agencyId, refs] of Object.entries(record(root.agency_incidents))) agencyBranch(agencyId, 'incident list').incident_refs = refs;
  for (const [reportId, report] of Object.entries(record(commandCenter.response_reports))) {
    if (!report?.agencyId) { warn(`Dropped response report ${reportId}: it has no agency.`); continue; }
    const agency = agencyBranch(report.agencyId, 'response reports');
    (agency.response_reports ||= {})[reportId] = report;
  }

  // People: the city profile wins over the old root copy; the agency membership record fills in.
  const profiles = {};
  for (const [uid, user] of Object.entries(record(root.users))) if (isRecord(user)) profiles[uid] = { ...user };
  for (const [uid, user] of Object.entries(record(old.users))) if (isRecord(user)) profiles[uid] = { ...profiles[uid], ...user };
  for (const [agencyId, agency] of Object.entries(record(old.agency))) {
    for (const [uid, member] of Object.entries(record(agency?.members))) {
      if (!isRecord(member)) continue;
      const profile = profiles[uid];
      if (profile && profile.agencyId && profile.agencyId !== agencyId) { warn(`Ignored ${uid}'s membership of ${agencyId}: their profile belongs to ${profile.agencyId}.`); continue; }
      profiles[uid] = mergeMember({ agencyId, ...profile }, member);
    }
  }
  for (const [uid, profile] of Object.entries(profiles)) {
    if (!profile.role) { profile.role = 'CITIZEN'; warn(`Account ${uid} had no role; saved as a citizen.`); }
    const branch = staffBranch(profile);
    if (branch?.[0] === 'agency') agencyBranch(branch[1], 'people');
    putProfile(city, uid, profile);
  }

  refreshIndexes(city);
  const result = { ...Object.fromEntries(Object.entries(root).filter(([name]) => !ROOT_MOVED.includes(name) && name !== 'server')) };
  for (const name of Object.keys(result)) warn(`Kept unknown root branch "${name}" as it is.`);
  result.server = { ...record(root.server), [CITY_NAME]: city };
  return { data: result, warnings };
}

// What moved where, for the console.
function summary(data) {
  const city = data.server[CITY_NAME];
  const count = value => Object.keys(record(value)).length;
  const agencies = Object.entries(city.agency).map(([agencyId, agency]) =>
    `${agencyId}: ${count(agency.admins)} admins, ${count(agency.responders)} responders, ${count(agency.teams)} teams, ${count(agency.response_reports)} reports`);
  return [
    `incidents: ${count(city.incidents)} (${count(city.active_incidents)} active)`,
    `dispatch assignments: ${count(city.dispatch_assignments)}`,
    `audit log entries: ${count(city.audit_logs)}`,
    `citizens: ${count(city.citizens)}, Command Center admins: ${count(city.command_center.admins)}`,
    ...agencies,
  ];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [source, target] = process.argv.slice(2);
  if (!source || !target) {
    console.error('Usage: node database/migrate-v2.js <export.json> <output.json>');
    process.exitCode = 1;
  } else if (fs.existsSync(target)) {
    console.error(`${target} already exists. Choose a new output file.`);
    process.exitCode = 1;
  } else {
    const { data, warnings } = migrateToV2(JSON.parse(fs.readFileSync(source, 'utf8')));
    fs.writeFileSync(target, JSON.stringify(data, null, 2));
    console.log(`Wrote ${target}.`);
    for (const line of summary(data)) console.log(`  ${line}`);
    for (const line of warnings) console.warn(`  Note: ${line}`);
  }
}

export { migrateToV2 };
