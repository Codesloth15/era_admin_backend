import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createService } from '../services/agency.service.js';
import { CITY } from '../config/data-paths.js';
import { code, hotline } from '../services/rules/agency.rules.js';
import { allProfiles, allResponseReports, findTeam, profileOf, putProfile, refreshIndexes } from '../services/rules/layout.rules.js';
import { roadRoutingCandidates, routeIncident } from '../services/rules/incident.rules.js';
import { barangayFeature, insideBarangay } from '../services/rules/alert-notification.rules.js';
import { createRoadRouting } from '../model/road-routing.model.js';
import { createFirebaseDependencies } from '../database/firebase.js';
import { readConfig } from '../config/env.js';

test('response reports enforce team submission, agency review, correction and immutable approval', async () => {
  const s = await responderSetup();
  s.person('responder', { role: 'RESPONDER', active: true, agencyId: 'BFP', teamId: 'fireTeam', displayName: 'Fire responder' });
  s.person('other', { role: 'RESPONDER', active: true, agencyId: 'BFP', teamId: 'otherTeam' });
  s.city().agency.BFP.teams = { fireTeam: { name: 'Fire team', stationId: 'fireStation' } };
  s.city().incidents = { incident: { type: 'FIRE', createdAt: 100, description: 'House fire', location: { address: 'Tabuk' } } };
  s.city().dispatch_assignments = { assignment: { incidentId: 'incident', agencyId: 'BFP', teamId: 'fireTeam' } };
  const input = { assignmentId: 'assignment', vehicleUsed: 'Engine 1', callTime: 100, dispatchTime: 200, arrivalTime: 300, completionTime: 400,
    numberOfCasualties: 0, patients: [], sceneAssessment: 'Fire contained', actionsTaken: 'Extinguished fire', assistanceProvided: 'Evacuation',
    incidentOutcome: 'Resolved', respondingPersonnel: 'Fire responder', supportingPhotos: [], status: 'APPROVED', agencyId: 'PNP', submittedBy: 'forged' };
  await assert.rejects(s.service.submitResponseReport('other', input), /assigned responding team/);
  await assert.rejects(s.service.submitResponseReport('policeAdmin', input), /assigned responding team/);
  await assert.rejects(s.service.submitResponseReport('responder', { ...input, arrivalTime: 50 }), /order/);
  await assert.rejects(s.service.submitResponseReport('responder', { ...input, supportingPhotos: ['javascript:alert(1)'] }), /HTTPS/);
  const result = await s.service.submitResponseReport('responder', input);
  const report = () => s.reports()[result.id];
  assert.equal(report().status, 'PENDING_REVIEW'); assert.equal(report().agencyId, 'BFP'); assert.equal(report().submittedBy, 'responder');
  assert.equal(report().stationName, 'Fire station'); assert.equal(report().incidentLocation, 'Tabuk'); assert.equal(report().submittedAt, 1000);
  assert.equal(Object.keys((await s.service.responseReportData('policeAdmin')).reports).length, 0);
  assert.equal(Object.keys((await s.service.responseReportData('other')).reports).length, 0);
  assert.equal(Object.keys((await s.service.responseReportData('other')).assignments).length, 0);
  await assert.rejects(s.service.reviewResponseReport('policeAdmin', result.id, { status: 'APPROVED' }), /agency administrator/);
  await assert.rejects(s.service.reviewResponseReport('responder', result.id, { status: 'APPROVED' }), /agency administrator/);
  await assert.rejects(s.service.reviewResponseReport('fireAdmin', result.id, { status: 'RETURNED' }), /review remarks/);
  await s.service.reviewResponseReport('fireAdmin', result.id, { status: 'RETURNED', reviewRemarks: 'Clarify actions.' });
  await assert.rejects(s.service.submitResponseReport('other', { ...input, reportId: result.id }), /returned report/);
  await s.service.submitResponseReport('responder', { ...input, reportId: result.id, actionsTaken: 'Fire extinguished with water.' });
  assert.equal(report().revision, 2); assert.equal(report().previousReviews[0].reviewRemarks, 'Clarify actions.');
  await s.service.reviewResponseReport('fireAdmin', result.id, { status: 'APPROVED' });
  assert.equal(report().status, 'APPROVED'); assert.equal(report().reviewedBy, 'fireAdmin');
  await assert.rejects(s.service.reviewResponseReport('fireAdmin', result.id, { status: 'RETURNED', reviewRemarks: 'Again' }), /already been reviewed/);
  await assert.rejects(s.service.submitResponseReport('responder', { ...input, reportId: result.id }), /returned report/);
  await s.service.submitResponseReport('responder', input);
  assert.equal(Object.keys((await s.service.responseReportData('fireAdmin')).reports).length, 2);
  const manual = await s.service.submitResponseReport('fireAdmin', { ...input, status: 'PENDING_REVIEW', approvalRequired: true });
  const saved = s.reports()[manual.id];
  assert.equal(saved.status, 'APPROVED'); assert.equal(saved.approvalRequired, false);
  assert.equal(saved.creationSource, 'AGENCY_MANUAL'); assert.equal(saved.agencyId, 'BFP');
  assert.equal(saved.submittedBy, 'fireAdmin'); assert.equal(saved.reviewedBy, undefined);
  s.city().incidents.manualIncident = { type: 'FIRE', leadAgencyId: 'BFP', createdAt: 100, description: 'Manual team response' };
  const manualInput = { ...input, assignmentId: '', incidentId: 'manualIncident', teamName: '  Volunteer rescue team  ' };
  const available = await s.service.responseReportData('fireAdmin');
  assert.ok(available.incidents.manualIncident);
  assert.equal(Object.values(available.assignments).some(item => item.incidentId === 'manualIncident'), false);
  const typedTeam = await s.service.submitResponseReport('fireAdmin', manualInput);
  const typedSaved = s.reports()[typedTeam.id];
  assert.equal(typedSaved.teamName, 'Volunteer rescue team'); assert.equal(typedSaved.teamId, null);
  assert.equal(typedSaved.assignmentId, null); assert.equal(typedSaved.incidentId, 'manualIncident');
  assert.equal(typedSaved.status, 'APPROVED');
  const standaloneInput = { ...manualInput, incidentId: '', emergencyType: 'Medical emergency', incidentDateTime: 100,
    incidentLocation: 'Manually entered address, Tabuk', descriptionCause: 'Patient requested assistance.' };
  const standalone = await s.service.submitResponseReport('fireAdmin', standaloneInput);
  const standaloneSaved = s.reports()[standalone.id];
  assert.equal(standaloneSaved.incidentId, null); assert.equal(standaloneSaved.incidentLocation, standaloneInput.incidentLocation);
  assert.equal(standaloneSaved.emergencyType, standaloneInput.emergencyType); assert.equal(standaloneSaved.status, 'APPROVED');
  assert.equal(standaloneSaved.incidentDateTime, 100); assert.equal(standaloneSaved.descriptionCause, standaloneInput.descriptionCause);
  const xmlInput = { emergencyType: 'ROAD_ACCIDENT', TIME_CALL: '23:00', TIME_ARRIVAL: '23:15', DATE: '2026-11-06', NAME_OF_CALLER: 'Caller', CONCERN: 'Road accident', SCENE_LOCATION: 'Manually typed location', AMBULANCE: 'Ambulance 1', CASUALTY: 1, TEAM: 'Volunteer team', TAG: 'Yellow',
    patients: [{ Firstname: 'Ana', Lastname: 'Cruz', PATIENT_AGE: 30, PATIENT_ADDRESS: 'Tabuk', PATIENT_RELIGION: 'Catholic', PATIENT_STATUS: 'Stable', PATIENT_INJURY: 'Arm injury', PATIENT_GENDER_spinner: 'Female', PATIENT_CIVIL_STATUS_spinner: 'Single' }] };
  const xmlResult = await s.service.submitResponseReport('fireAdmin', xmlInput);
  const xmlSaved = s.reports()[xmlResult.id];
  for (const field of Object.keys(xmlInput).filter(name => name !== 'patients')) assert.deepEqual(xmlSaved[field], xmlInput[field]);
  // Structured answers are stored as empty when not given (older reports have none).
  assert.deepEqual(xmlSaved.patients, xmlInput.patients.map(patient => ({ ...patient, VICTIM_ROLE: '', LICENSED: '', SEVERITY: '' })));
  assert.equal(xmlSaved.status, 'APPROVED'); assert.equal(xmlSaved.incidentId, null);
  assert.equal(xmlSaved.sceneAssessment, undefined); assert.equal(xmlSaved.schemaVersion, 2);
  const responderXml = await s.service.submitResponseReport('responder', { ...xmlInput, assignmentId: 'assignment', status: 'APPROVED' });
  assert.equal(s.reports()[responderXml.id].status, 'PENDING_REVIEW');
  await assert.rejects(s.service.submitResponseReport('responder', xmlInput), /assigned responding team/);
  await assert.rejects(s.service.submitResponseReport('fireAdmin', { ...xmlInput, DATE: '2026-02-30' }), /Invalid Date/);
  await assert.rejects(s.service.submitResponseReport('fireAdmin', { ...xmlInput, TIME_CALL: '25:00' }), /Call Time/);
  // Every structured report needs an incident type (from the form, or the incident it is filed on).
  await assert.rejects(s.service.submitResponseReport('fireAdmin', { ...xmlInput, emergencyType: '' }), /Choose the type of emergency/);
  await assert.rejects(s.service.submitResponseReport('fireAdmin', { ...xmlInput, emergencyType: 'BOGUS' }), /Choose the type of emergency/);
  await assert.rejects(s.service.submitResponseReport('fireAdmin', { ...xmlInput, TIME_ARRIVAL: '25:00' }), /Arrival Time/);
  await assert.rejects(s.service.submitResponseReport('fireAdmin', { ...xmlInput, CASUALTY: 0 }), /patient list/);
  assert.equal(s.city().incidents[standalone.id], undefined);
  await assert.rejects(s.service.submitResponseReport('fireAdmin', { ...standaloneInput, incidentLocation: ' ' }), /incident location/);
  await assert.rejects(s.service.submitResponseReport('fireAdmin', { ...standaloneInput, incidentDateTime: null }), /date and time/);
  await assert.rejects(s.service.submitResponseReport('responder', standaloneInput), /assigned responding team/);
  await assert.rejects(s.service.submitResponseReport('fireAdmin', { ...manualInput, teamName: '  ' }), /responding team/);
  await assert.rejects(s.service.submitResponseReport('policeAdmin', manualInput), /outside your agency/);
  await assert.rejects(s.service.submitResponseReport('responder', manualInput), /assigned responding team/);
  await assert.rejects(s.service.reviewResponseReport('fireAdmin', manual.id, { status: 'APPROVED' }), /already been reviewed/);
  await assert.rejects(s.service.submitResponseReport('fireAdmin', { ...input, reportId: result.id }), /cannot replace/);
  s.user('responder').active = false;
  await assert.rejects(s.service.responseReportData('responder'), /Active ERA/);
});

test('command admins only view agency resources: no station, responder or agency changes', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  const responder = await s.service.createResponder('fireAdmin', 'BFP', s.input);
  // The Command Center views other agencies' resources but never changes them (asked by the user 2026-12-17).
  await assert.rejects(s.service.saveResource('command', 'BFP', 'stations', { id: 'newStation', name: 'New station', location: 'Tabuk', latitude: 17.4, longitude: 121.4 }), /permission/);
  await s.service.saveResource('fireAdmin', 'BFP', 'stations', { id: 'newStation', name: 'New station', location: 'Tabuk', latitude: 17.4, longitude: 121.4 });
  await assert.rejects(s.service.assignStation('command', 'BFP', { uid: responder.uid, stationId: 'newStation' }), /permission/);
  assert.notEqual(s.city().agency.BFP.responders[responder.uid].stationId, 'newStation');
  assert.equal((await s.service.list('command')).agencies.length, 2);
  // The list carries each agency's active vehicles (for the Agencies & stations page); removed ones are left out.
  s.city().agency.BFP.vehicles = { truck: { type: 'FIRE_TRUCK', stationId: 'newStation' }, old: { type: 'AMBULANCE', active: false } };
  const bfp = (await s.service.list('command')).agencies.find(agency => agency.id === 'BFP');
  assert.deepEqual(Object.keys(bfp.vehicles), ['truck']);
  await assert.rejects(s.service.saveResource('command', 'BFP', 'teams', { name: 'Team' }), /permission/);
  await assert.rejects(s.service.createAgency('command', { emergencyTypes: ['FIRE'], name: 'Other', code: 'OTHER', type: 'OTHER', contactEmail: 'office@example.com', contactNumber: '123', address: 'Tabuk' }), /permission/);
  await assert.rejects(s.service.status('command', 'BFP', { active: false }), /permission/);
  s.user('command').active = false;
  await assert.rejects(s.service.list('command'), /permission/);
});

test('missing database configuration gives setup instructions before initializing Firebase', () => {
  assert.throws(() => createFirebaseDependencies({}), /FIREBASE_DATABASE_URL is required.*era_admin_backend\/\.env/);
  assert.throws(() => createFirebaseDependencies({ FIREBASE_DATABASE_URL: '  ' }), /FIREBASE_DATABASE_URL is required/);
});

test('settings: server names first, old REACT_APP_ names still work, key path starts from era_admin_backend', () => {
  const config = readConfig({
    FIREBASE_DATABASE_URL: ' https://new-db ', REACT_APP_FIREBASE_DATABASE_URL: 'https://old-db',
    REACT_APP_FIREBASE_STORAGE_BUCKET: 'old-bucket', FIREBASE_SERVICE_ACCOUNT_PATH: './keys/admin.json', PORT: ' ',
  });
  assert.equal(config.port, 5000);
  assert.equal(config.firebase.databaseURL, 'https://new-db');
  assert.equal(config.firebase.storageBucket, 'old-bucket');
  assert.equal(config.firebase.serviceAccountPath, path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'keys', 'admin.json'));
  assert.equal(readConfig({}).firebase.serviceAccountPath, undefined);
});

test('hotlines accept short codes, landlines, mobile and toll-free numbers', () => {
  assert.equal(hotline('911'), '911');
  assert.equal(hotline('  (074)   627-1234 '), '(074) 627-1234');
  assert.equal(hotline('+63 74 627 1234'), '+63 74 627 1234');
  assert.equal(hotline('1-800-10-123-4567'), '1-800-10-123-4567');
  assert.equal(hotline('09776226185'), '09776226185');
  assert.equal(hotline('+63 977 622 6185'), '+63 977 622 6185');
  assert.equal(hotline(''), '');
  assert.equal(hotline(undefined), '');
  assert.throws(() => hotline('call 911'), /hotline such as 911/);
  assert.throws(() => hotline('12'), /hotline such as 911/);
  assert.throws(() => hotline(160), /Invalid hotline/);
});

test('agency hotline: the agency admin sets their own, system admins any agency, others are refused', async () => {
  const s = await responderSetup();
  assert.equal((await s.service.updateAgencyHotline('fireAdmin', 'BFP', { hotline: ' 160 ' })).message, 'Hotline saved.');
  assert.equal(s.city().agency.BFP.profile.hotline, '160');
  await assert.rejects(s.service.updateAgencyHotline('fireAdmin', 'PNP', { hotline: '117' }), /denied/);
  await assert.rejects(s.service.updateAgencyHotline('fireAdmin', 'BFP', { hotline: 'call 160' }), /hotline such as 911/);
  await s.service.updateAgencyHotline('root', 'PNP', { hotline: '117' });
  assert.equal(s.city().agency.PNP.profile.hotline, '117');
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  await assert.rejects(s.service.updateAgencyHotline('command', 'BFP', { hotline: '911' }), /permission/);
  assert.equal((await s.service.updateAgencyHotline('fireAdmin', 'BFP', { hotline: '' })).message, 'Hotline removed.');
  assert.equal('hotline' in s.city().agency.BFP.profile, false);
  const audit = Object.values(s.city().audit_logs).filter(entry => entry.action === 'AGENCY_HOTLINE_UPDATED');
  assert.deepEqual(audit.map(entry => [entry.actorUid, entry.agencyId]), [['fireAdmin', 'BFP'], ['root', 'PNP'], ['fireAdmin', 'BFP']]);
});

test('agency directory gives signed-in staff public agency details with hotlines only', async () => {
  const s = await responderSetup();
  await s.service.updateAgencyHotline('root', 'BFP', { hotline: '(074) 627-1234' });
  const { data } = await s.service.agencyDirectory('policeAdmin');
  assert.deepEqual(Object.keys(data.BFP).sort(), ['active', 'emergencyTypes', 'hotline', 'id', 'name', 'type', 'types']);
  assert.equal(data.BFP.hotline, '(074) 627-1234');
  assert.equal(data.PNP.hotline, '');
  s.person('responder', { role: 'RESPONDER', agencyId: 'BFP', active: true });
  await assert.rejects(s.service.agencyDirectory('responder'), /permission/);
});

test('station hotline is saved with the station and kept when an edit sends none', async () => {
  const s = await responderSetup();
  const station = { id: 'fireStation', name: 'Fire station', location: 'Bulanao', latitude: 17.45, longitude: 121.45 };
  await s.service.saveResource('fireAdmin', 'BFP', 'stations', { ...station, hotline: '160' });
  assert.equal(s.city().agency.BFP.stations.fireStation.hotline, '160');
  await s.service.saveResource('fireAdmin', 'BFP', 'stations', { ...station, location: 'Bulanao, Tabuk' });
  assert.equal(s.city().agency.BFP.stations.fireStation.hotline, '160');
  await assert.rejects(s.service.saveResource('fireAdmin', 'BFP', 'stations', { ...station, hotline: 'call us' }), /hotline such as 911/);
  assert.equal((await s.service.stationDirectory('root')).data.fireStation.hotline, '160');
});

test('a new agency can start with a hotline', async () => {
  const s = setup();
  await s.service.createAgency('root', { emergencyTypes: ['FIRE'], name: 'Bureau of Fire Protection', code: 'BFP', type: 'FIRE', contactEmail: 'bfp@example.com', contactNumber: '0746271234', address: 'Tabuk', hotline: '160' });
  assert.equal(s.city().agency.BFP.profile.hotline, '160');
  await s.create('PNP');
  assert.equal('hotline' in s.city().agency.PNP.profile, false);
});
// An in-memory database in layout version 2 (everything under server/City of Tabuk). Tests change it through
// s.city() and the helpers below; reads and writes see the derived lists (access_control…) rebuilt first, as the
// backend keeps them current on every write.
function setup({ roadRouting } = {}) {
  const data = { server: { 'City of Tabuk': { command_center: { admins: { root: { role: 'SYSTEM_ADMIN', active: true } } } } } };
  let counter = 0;
  const get = path => path.split('/').reduce((value, part) => value?.[part], data) ?? null;
  const reindex = () => refreshIndexes(data.server['City of Tabuk']);
  const repo = {
    async read(path) { reindex(); return structuredClone(get(path)); },
    async transact(path, transform) {
      reindex();
      const parts = path.split('/'); const key = parts.pop(); const parent = parts.reduce((value, part) => (value[part] ||= {}), data);
      const next = transform(structuredClone(parent[key] ?? null));
      if (next === null || next === undefined) delete parent[key]; else parent[key] = next;
    },
  };
  const accounts = new Map();
  const auth = {
    async createUser(input) {
      if ([...accounts.values()].some(account => account.email === input.email)) {
        throw Object.assign(new Error('Duplicate'), { code: 'auth/email-already-exists' });
      }
      const account = { uid: `auth_${++counter}`, ...input };
      accounts.set(account.uid, account);
      return account;
    },
    async deleteUser(uid) { accounts.delete(uid); },
    async getUser(uid) { return { uid, email: uid === 'wrong' ? 'wrong@example.com' : 'admin@example.com', emailVerified: uid !== 'unverified', disabled: uid === 'disabled' }; },
    async getUserByEmail() { throw Object.assign(new Error('Missing'), { code: 'auth/user-not-found' }); } };
  let time = 1000;
  const stored = new Map();
  const files = { async save(path, buffer, contentType) { stored.set(path, { buffer, contentType }); return `https://files.test/${path}`; }, async remove(path) { stored.delete(path); } };
  const service = createService({ repository: repo, auth, files, roadRouting, id: () => `id_${++counter}`, now: () => time });
  const city = () => get(CITY);
  // People are stored by role (citizens, command_center/admins, agency/{id}/admins|responders).
  const user = uid => profileOf(city(), uid);
  const users = () => allProfiles(city());
  const person = (uid, profile) => putProfile(city(), uid, profile);
  const people = map => { for (const [uid, profile] of Object.entries(map)) person(uid, profile); };
  // Teams are stored in their agency: { teamId: { agencyId, ...fields } }.
  const team = teamId => findTeam(city(), teamId)?.team;
  const setTeams = map => {
    for (const [teamId, value] of Object.entries(map)) {
      const agency = city().agency[value.agencyId] ||= {};
      agency.teams ||= {}; agency.teams[teamId] = { ...agency.teams[teamId], ...value };
    }
  };
  const reports = () => allResponseReports(city());
  const create = (agencyCode = 'PNP') => service.createAgency('root', { emergencyTypes: ['FIRE'], name: 'Philippine National Police', code: agencyCode, type: 'POLICE', contactEmail: 'office@example.com', contactNumber: '09123456789', address: 'Tabuk' });
  const invite = () => service.invite('root', 'PNP', { displayName: 'Agency Admin', email: 'admin@example.com' });
  return { data, service, city, user, users, person, people, team, setTeams, reports, reindex, create, invite, auth, accounts, repo, stored, tick: () => { time += 1; }, expire: () => { time += 8 * 86400000; } };
}
test('normalizes agency codes and prevents alias duplication', () => {
  assert.equal(code(' pnp '), 'PNP'); assert.throws(() => code('CDRRMC')); assert.throws(() => code('PNP/OTHER'));
});

test('agency actions record verified agency snapshots and closure time rather than client claims', async () => {
  const s = await responderSetup();
  s.city().agency.BFP.profile.name = 'BFP';
  s.city().incidents = { fire: { leadAgencyId: 'BFP', status: 'VERIFIED', version: 1 } };
  await s.service.agencyDispatchCommand('fireAdmin', { action: 'acknowledge', incidentId: 'fire', agencyId: 'PNP', agencyName: 'Fake agency' });
  assert.equal(s.city().incidents.fire.acknowledgedByAgencyId, 'BFP');
  assert.equal(s.city().incidents.fire.acknowledgedByAgencyName, 'BFP');
  assert.equal(s.city().incidents.fire.acknowledgedAt, 1000);
  s.city().agency.BFP.profile.name = 'Fire and Rescue';
  await s.service.agencyDispatchCommand('fireAdmin', { action: 'close', status: 'CANCELLED', incidentId: 'fire', expectedVersion: 2, agencyId: 'PNP' });
  const incident = s.city().incidents.fire;
  assert.equal(incident.closedByAgencyId, 'BFP');
  assert.equal(incident.closedByAgencyName, 'Fire and Rescue');
  assert.equal(incident.closedBy, 'fireAdmin');
  assert.equal(incident.closedAt, 1000);
  const events = Object.values(s.city().incident_events.fire);
  assert.equal(events.find(event => event.type === 'INCIDENT_ACKNOWLEDGED').agencyName, 'BFP');
  assert.equal(events.find(event => event.type === 'INCIDENT_CANCELLED').agencyName, 'Fire and Rescue');
});

test('shared agency pages expose only their staff, teams and jobs', async () => {
  const s = await responderSetup();
  s.person('fireStaff', { role: 'RESPONDER', active: true, agencyId: 'BFP', displayName: 'Fire staff', email: 'fire@example.com', password: 'private', teamId: 'fireTeam' });
  s.person('policeStaff', { role: 'RESPONDER', active: true, agencyId: 'PNP', displayName: 'Police staff' });
  s.city().agency.BFP.teams = { fireTeam: { name: 'Fire team', stationId: 'fireStation' } };
  s.setTeams({ policeTeam: { agencyId: 'PNP', name: 'Police team' } });
  s.city().dispatch_assignments = { own: { agencyId: 'BFP', teamId: 'fireTeam', incidentId: 'fire' }, other: { agencyId: 'PNP', teamId: 'policeTeam' } };
  s.city().notification_jobs = { own: { targetType: 'TEAM', targetId: 'fireTeam', assignmentId: 'own' }, other: { targetType: 'TEAM', targetId: 'policeTeam', assignmentId: 'other' }, inconsistent: { targetType: 'TEAM', targetId: 'fireTeam', assignmentId: 'other' } };
  const staff = (await s.service.agencyDispatchData('fireAdmin', 'users')).data;
  assert.equal(staff.fireStaff.displayName, 'Fire staff');
  assert.equal(staff.fireStaff.password, undefined);
  assert.equal(staff.policeStaff, undefined);
  assert.deepEqual(Object.keys((await s.service.agencyDispatchData('fireAdmin', 'teams')).data), ['fireTeam']);
  assert.deepEqual(Object.keys((await s.service.agencyDispatchData('fireAdmin', 'notification_jobs')).data), ['own']);
  s.city().shared_locations = { fireStaff: { latitude: 17.4, longitude: 121.4 }, policeStaff: { latitude: 17.5, longitude: 121.5 } };
  assert.deepEqual(Object.keys((await s.service.agencyDispatchData('fireAdmin', 'server/City of Tabuk/shared_locations')).data), ['fireStaff']);
  // The old team-keyed GPS points are not part of layout version 2.
  await assert.rejects(s.service.agencyDispatchData('fireAdmin', 'responder_locations'), /Unsupported dispatch collection/);
});

test('agency dispatch data reads only the paths each collection needs, never the whole database', async () => {
  const s = await responderSetup();
  const paths = [];
  const read = s.repo.read;
  s.repo.read = path => { paths.push(path); return read(path); };
  const collections = ['incidents', 'teams', 'agencies', 'stations', 'server/City of Tabuk/stations',
    'server/City of Tabuk/responder_locations', 'dispatch_assignments', 'users', 'notification_jobs',
    'server/City of Tabuk/shared_locations', 'incident_events', 'system_config', 'server/City of Tabuk/agency/BFP/profile'];
  for (const collection of collections) await s.service.agencyDispatchData('fireAdmin', collection);
  assert.equal(paths.includes('/'), false);
  assert.equal(paths.includes(CITY), false);
  assert.equal(paths.some(path => path.startsWith(`${CITY}/agency/PNP`)), false);
  paths.length = 0;
  await s.service.agencyDispatchData('fireAdmin', 'teams');
  assert.deepEqual(paths.sort(), [`${CITY}/access_control/fireAdmin`, `${CITY}/agency/BFP`]);
  await assert.rejects(s.service.agencyDispatchData('fireAdmin', 'audit_logs'), /Unsupported dispatch collection/);
});

test('station maps include newly saved agency stations and the stations of every active agency', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  s.city().agency.BFP.stations.saved = { name: 'Old copy', latitude: 1, longitude: 2 };
  s.city().agency.PNP.stations = { city: { name: 'Police station', location: { latitude: 17.2, longitude: 121.2 } } };
  await s.service.saveResource('fireAdmin', 'BFP', 'stations', { id: 'saved', name: 'New fire station', location: 'Bulanao, Tabuk', latitude: 17.45, longitude: 121.45 });
  const result = (await s.service.stationDirectory('command')).data;
  assert.equal(result.saved.name, 'New fire station');
  assert.equal(result.saved.agencyId, 'BFP');
  assert.deepEqual(result.saved.location, { latitude: 17.45, longitude: 121.45, address: 'Bulanao, Tabuk', displayLabel: 'New fire station' });
  assert.equal(result.city.location.latitude, 17.2);
  assert.equal(result.city.agencyId, 'PNP');
  const own = (await s.service.stationDirectory('fireAdmin')).data;
  assert.equal(own.city, undefined);
  assert.equal(own.saved.location.longitude, 121.45);
  assert.deepEqual((await s.service.agencyDispatchData('fireAdmin', 'stations')).data.saved, own.saved);
  s.city().agency.PNP.profile.active = false;
  assert.equal((await s.service.stationDirectory('command')).data.city, undefined);
  s.person('responder', { role: 'RESPONDER', active: true, agencyId: 'BFP' });
  await assert.rejects(s.service.stationDirectory('responder'), /permission/);
});

test('station maps normalize initial station coordinates without inventing missing coordinates', async () => {
  const s = setup();
  await s.service.createAgency('root', { emergencyTypes: ['FIRE'], name: 'Fire', code: 'BFP', type: 'FIRE', contactEmail: 'office@example.com', contactNumber: '123', address: 'Tabuk', station: { name: 'Initial station', location: 'Tabuk', latitude: 17.4, longitude: 121.4 } });
  Object.assign(s.city().agency.BFP.stations, { blank: { latitude: '', longitude: null }, simulation: { name: 'Simulation station', location: { latitude: '17.5', longitude: '121.5', source: 'SIMULATION_ONLY' } } });
  const stations = (await s.service.stationDirectory('root')).data;
  assert.equal(stations.BFP_INITIAL.location.latitude, 17.4);
  assert.equal(stations.BFP_INITIAL.agencyId, 'BFP');
  assert.equal(stations.blank.location.latitude, undefined);
  assert.equal(stations.blank.location.longitude, undefined);
  assert.equal(stations.simulation.location.latitude, 17.5);
  assert.equal(stations.simulation.isSimulation, true);
});

test('retired command accounts transition atomically and cannot be selected for new invitations', async () => {
  const s = setup(); await s.create('BFP');
  s.person('operator', { role: 'COMMAND_DISPATCHER', active: true, email: 'admin@example.com', agencyId: 'BFP' });
  await s.service.consolidateAccountRole('operator');
  assert.equal(s.user('operator').role, 'COMMAND_ADMIN');
  assert.equal(s.user('operator').active, true);
  assert.equal((await s.service.list('operator')).agencies.length, 1);
  assert.equal((await s.service.consolidateAccountRole('operator')).migrated, false);
  await assert.rejects(s.service.invite('root', 'BFP', { role: 'COMMAND_DISPATCHER' }), /Unsupported role/);
  await assert.rejects(s.service.invite('root', 'BFP', { role: 'AGENCY_DISPATCHER' }), /Unsupported role/);
});

test('agency dispatcher transition preserves inactivity and revoked access', async () => {
  const s = setup(); await s.create('BFP');
  const old = { role: 'AGENCY_DISPATCHER', active: true, email: 'admin@example.com', agencyId: 'BFP' };
  s.person('operator', { ...old, active: false });
  await s.service.consolidateAccountRole('operator');
  assert.equal(s.user('operator').role, 'AGENCY_ADMIN');
  assert.equal(s.user('operator').active, false);
  assert.equal(s.user('operator').authProvisioned, true);
  // The account moved to the agency's administrators.
  assert.equal(s.city().agency.BFP.admins.operator.role, 'AGENCY_ADMIN');
  await assert.rejects(s.service.dashboard('operator'), /permission/);
  s.person('operator', { ...old });
  s.city().agency_invitations = { revoked: { uid: 'operator', role: 'AGENCY_DISPATCHER', status: 'REVOKED' } };
  await s.service.consolidateAccountRole('operator');
  assert.equal(s.user('operator').active, false);
  assert.equal(s.city().agency_invitations.revoked.role, 'AGENCY_ADMIN');
});

test('role transition rejects a mismatched login and leaves existing administrator permissions alone', async () => {
  const s = setup(); await s.create('BFP');
  s.person('operator', { role: 'COMMAND_DISPATCHER', email: 'someone-else@example.com', active: true });
  await assert.rejects(s.service.consolidateAccountRole('operator'), /verify the existing account/);
  assert.equal(s.user('operator').role, 'COMMAND_DISPATCHER');
  s.person('operator', { role: 'AGENCY_ADMIN', authProvisioned: false, agencyId: 'BFP', active: true });
  assert.equal((await s.service.consolidateAccountRole('operator')).migrated, false);
  assert.equal(s.user('operator').authProvisioned, false);
});

test('owner app endpoints reject staff and owner-created admin accounts never store passwords', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  for (const uid of ['command', 'fireAdmin']) {
    await assert.rejects(s.service.ownerSession(uid), /permission|denied/);
    await assert.rejects(s.service.ownerList(uid), /permission|denied/);
    await assert.rejects(s.service.createAgencyAdmin(uid, 'BFP', s.input), /permission|denied/);
  }
  assert.equal(s.accounts.size, 0);
  assert.equal((await s.service.ownerSession('root')).profile.role, 'SYSTEM_ADMIN');
  assert.equal((await s.service.ownerList('root')).agencies.length, 2);
  const result = await s.service.createAgencyAdmin('root', 'BFP', { ...s.input, role: 'SYSTEM_ADMIN' });
  const saved = s.user(result.uid);
  assert.equal(saved.role, 'AGENCY_ADMIN');
  assert.equal(saved.agencyId, 'BFP');
  assert.equal(saved.authProvisioned, true);
  assert.equal(saved.active, true);
  assert.equal(saved.password, undefined);
  assert.deepEqual(s.city().agency.BFP.admins[result.uid], saved);
  assert.equal(s.city().agency.BFP.responders?.[result.uid], undefined);
  assert.equal(s.accounts.get(result.uid).password, s.input.password);
  await assert.rejects(s.service.createAgencyAdmin('root', 'BFP', s.input), /already exists/);
});

test('owner admin creation rechecks access and cleans up Auth after a failed save', async () => {
  const s = await responderSetup();
  const originalCreate = s.auth.createUser;
  s.auth.createUser = async input => {
    const account = await originalCreate(input);
    s.user('root').active = false;
    return account;
  };
  await assert.rejects(s.service.createAgencyAdmin('root', 'BFP', s.input), /permission/);
  assert.equal(s.accounts.size, 0);
  assert.equal(Object.values(s.users()).some(user => user.email === 'fire@example.com'), false);
});

test('citizens get a public hotline list of active agencies, their stations and Command Center stations, kept current on save', async () => {
  const s = await responderSetup();
  const list = () => s.city().public_hotlines || {};
  await s.service.updateAgencyHotline('root', 'BFP', { hotline: '160' });
  await s.service.updateAgencyHotline('root', 'PNP', { hotline: '117' });
  assert.equal(list().agency_BFP.kind, 'AGENCY'); assert.equal(list().agency_BFP.hotline, '160');
  assert.equal(list().agency_BFP.agencyName, s.city().agency.BFP.profile.name);
  // A station hotline is listed under its agency; a station without a number is not listed.
  s.city().agency.BFP.stations.northStation = { name: 'North station', location: 'Tabuk', latitude: 17.4, longitude: 121.4 };
  await s.service.saveResource('fireAdmin', 'BFP', 'stations', { id: 'fireStation', name: 'Fire station', location: 'Tabuk', latitude: 17.41, longitude: 121.41, hotline: '0977 622 6185' });
  assert.deepEqual(list().station_fireStation, { kind: 'STATION', agencyId: 'BFP', agencyName: list().agency_BFP.agencyName, name: 'Fire station', types: list().agency_BFP.types, hotline: '0977 622 6185' });
  assert.equal(list().station_northStation, undefined);
  // Only names and numbers: nothing else from the agency profile.
  assert.deepEqual(Object.keys(list().agency_BFP).sort(), ['agencyId', 'agencyName', 'hotline', 'kind', 'name', 'types']);
  // An inactive agency and a removed station drop out; a removed hotline drops out.
  await s.service.status('root', 'PNP', { active: false });
  assert.equal(list().agency_PNP, undefined);
  s.city().agency.BFP.stations.northStation.hotline = '(074) 627-0001';
  await s.service.deactivateStation('fireAdmin', 'BFP', 'fireStation', { confirmation: 'Fire station' });
  assert.equal(list().station_fireStation, undefined);
  await s.service.updateAgencyHotline('fireAdmin', 'BFP', { hotline: '' });
  assert.equal(list().agency_BFP, undefined);
  // The startup rebuild publishes numbers saved before the list existed, including Command Center stations.
  s.city().command_center.stations = { cc: { name: 'CDRRMO Command Center', hotline: '911', active: true }, old: { name: 'Old', hotline: '912', active: false } };
  await s.service.syncPublicHotlines();
  assert.deepEqual(list().command_cc, { kind: 'COMMAND_CENTER', agencyName: 'Command Center', name: 'CDRRMO Command Center', types: [], hotline: '911' });
  assert.equal(list().command_old, undefined);
  assert.equal(list().station_northStation.hotline, '(074) 627-0001');
});

test('agency admins remove a station by hiding it and unassigning its teams and people', async () => {
  const s = await responderSetup();
  s.city().agency.BFP.stations.northStation = { name: 'North station', location: 'Tabuk', latitude: 17.4, longitude: 121.4 };
  s.city().agency.BFP.teams = { fireTeam: { name: 'Fire team', stationId: 'fireStation' }, northTeam: { name: 'North team', stationId: 'northStation' } };
  s.person('responder', { role: 'RESPONDER', active: true, agencyId: 'BFP', teamId: 'fireTeam', stationId: 'fireStation', displayName: 'Fire responder' });
  s.person('keeper', { role: 'RESPONDER', active: true, agencyId: 'BFP', stationId: 'northStation' });
  s.setTeams({ fireTeam: { agencyId: 'BFP', name: 'Fire team', stationId: 'fireStation' } });

  await assert.rejects(s.service.deactivateStation('policeAdmin', 'BFP', 'fireStation', { confirmation: 'Fire station' }), /denied/);
  await assert.rejects(s.service.deactivateStation('fireAdmin', 'BFP', 'fireStation', { confirmation: 'Fire' }), /Type the station name/);
  await assert.rejects(s.service.deactivateStation('fireAdmin', 'BFP', 'missing', { confirmation: 'missing' }), /does not belong/);
  s.city().dispatch_assignments = { busy: { incidentId: 'one', teamId: 'fireTeam', status: 'EN_ROUTE' } };
  await assert.rejects(s.service.deactivateStation('fireAdmin', 'BFP', 'fireStation', { confirmation: 'fire STATION' }), /active assignment/);
  s.city().dispatch_assignments.busy.status = 'COMPLETED';

  await s.service.deactivateStation('fireAdmin', 'BFP', 'fireStation', { confirmation: ' fire STATION ' });
  assert.equal(s.city().agency.BFP.stations.fireStation.active, false);
  assert.equal(s.city().agency.BFP.teams.fireTeam.stationId, null);
  assert.equal(s.team('fireTeam').stationId, null);
  assert.equal(s.user('responder').stationId, null);
  assert.equal(s.user('responder').teamId, 'fireTeam');
  assert.equal(s.city().agency.BFP.responders.responder.stationId, null);
  assert.equal(s.user('keeper').stationId, 'northStation');
  assert.equal(s.city().agency.BFP.teams.northTeam.stationId, 'northStation');
  assert.ok(Object.values(s.city().audit_logs).some(item => item.action === 'STATION_DEACTIVATED' && item.resourceId === 'fireStation'));
  assert.equal((await s.service.list('fireAdmin')).agencies[0].stations.fireStation, undefined);
  const dashboardStations = (await s.service.dashboard('fireAdmin')).agency.stations;
  assert.equal(dashboardStations.fireStation, undefined);
  assert.equal(dashboardStations.northStation.name, 'North station');
  await assert.rejects(s.service.assignStation('fireAdmin', 'BFP', { uid: 'responder', stationId: 'fireStation' }), /does not belong/);
  await assert.rejects(s.service.saveResource('fireAdmin', 'BFP', 'teams', { id: 'fireTeam', name: 'Fire team', stationId: 'fireStation' }), /Invalid agency station/);
  await assert.rejects(s.service.deactivateStation('fireAdmin', 'BFP', 'northStation', { confirmation: 'North station' }), /at least one station/);
});

test('only System Administrators create Command Center admins, with a saved record and no password in data', async () => {
  const s = await responderSetup();
  const input = { displayName: 'Command Admin', email: ' Command@Example.com ', password: 'secret123' };
  await assert.rejects(s.service.createCommandAdmin('fireAdmin', input), /denied/);
  await assert.rejects(s.service.createCommandAdmin('root', { ...input, password: '123' }), /Password must/);
  const result = await s.service.createCommandAdmin('root', input);
  const account = s.accounts.get(result.uid);
  assert.equal(account.email, 'command@example.com');
  const user = s.user(result.uid);
  assert.equal(user.role, 'COMMAND_ADMIN');
  assert.equal(user.active, true);
  assert.equal(user.agencyId, undefined);
  assert.equal(JSON.stringify(s.data).includes('secret123'), false);
  assert.equal(JSON.stringify(result).includes('secret123'), false);
  assert.ok(Object.values(s.city().audit_logs).some(item => item.action === 'COMMAND_ADMIN_CREATED' && item.targetUid === result.uid));
  await assert.rejects(s.service.createCommandAdmin('root', input), /already exists/);
});

test('agencies take several types and keep the first one as the main type', async () => {
  const s = setup();
  const base = { name: 'Fire and Rescue', code: 'BFP', contactEmail: 'office@example.com', contactNumber: '09123456789', address: 'Tabuk' };
  await s.service.createAgency('root', { emergencyTypes: ['FIRE'], ...base, types: ['FIRE', 'RESCUE', 'MEDICAL', 'FIRE'] });
  const profile = s.city().agency.BFP.profile;
  assert.deepEqual(profile.types, ['FIRE', 'RESCUE', 'MEDICAL']);
  assert.equal(profile.type, 'FIRE');
  await assert.rejects(s.service.createAgency('root', { emergencyTypes: ['FIRE'], ...base, code: 'EMPTY', types: [] }), /at least one/);
  await assert.rejects(s.service.createAgency('root', { emergencyTypes: ['FIRE'], ...base, code: 'BADTYPE', types: ['FIRE', 'SPACE'] }), /Invalid agency type/);
  await assert.rejects(s.service.createAgency('root', { emergencyTypes: ['FIRE'], ...base, code: 'NOTYPE' }), /Invalid agency type/);
  const directory = await s.service.agencyDirectory('root');
  assert.deepEqual(directory.data.BFP.types, ['FIRE', 'RESCUE', 'MEDICAL']);
});

test('agency admins choose their own agency station, and no other account can', async () => {
  const s = await responderSetup();
  s.city().agency.BFP.stations.northStation = { name: 'North station', location: 'Tabuk', latitude: 17.4, longitude: 121.4 };
  await s.service.setAdminStation('fireAdmin', { stationId: 'northStation' });
  assert.equal(s.user('fireAdmin').stationId, 'northStation');
  await assert.rejects(s.service.setAdminStation('fireAdmin', { stationId: 'missing' }), /does not belong/);
  await assert.rejects(s.service.setAdminStation('policeAdmin', { stationId: 'fireStation' }), /does not belong/);
  s.person('responder', { role: 'RESPONDER', agencyId: 'BFP', active: true });
  await assert.rejects(s.service.setAdminStation('responder', { stationId: 'fireStation' }), /permission/);
  await s.service.setAdminStation('fireAdmin', { stationId: null });
  assert.equal(s.user('fireAdmin').stationId, null);
});

test('administrators set and remove their own profile photo; old files are deleted', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  s.person('responder', { role: 'RESPONDER', agencyId: 'BFP', active: true });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]).toString('base64');
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]).toString('base64');

  await assert.rejects(s.service.setAccountPhoto('fireAdmin', { contentType: 'image/gif', data: png }), /JPG, PNG or WebP/);
  await assert.rejects(s.service.setAccountPhoto('fireAdmin', { contentType: 'image/jpeg', data: png }), /does not match/);
  await assert.rejects(s.service.setAccountPhoto('fireAdmin', { contentType: 'image/png', data: 'A'.repeat(4.3 * 1024 * 1024) }), /3 MB/);
  await assert.rejects(s.service.setAccountPhoto('responder', { contentType: 'image/png', data: png }), /permission/);
  assert.equal(s.stored.size, 0);

  const first = await s.service.setAccountPhoto('fireAdmin', { contentType: 'image/png', data: png });
  const firstPath = s.user('fireAdmin').photo.path;
  assert.ok(firstPath.startsWith('profile-photos/fireAdmin/') && firstPath.endsWith('.png'));
  assert.equal(first.photoUrl, `https://files.test/${firstPath}`);
  assert.equal(s.user('fireAdmin').photo.url, first.photoUrl);
  assert.ok(s.stored.has(firstPath));
  s.tick();
  await s.service.setAccountPhoto('fireAdmin', { contentType: 'image/jpeg', data: jpg });
  const secondPath = s.user('fireAdmin').photo.path;
  assert.notEqual(secondPath, firstPath); assert.equal(s.stored.has(firstPath), false); assert.ok(s.stored.has(secondPath));

  await s.service.setAccountPhoto('command', { contentType: 'image/png', data: png });
  await s.service.setAccountPhoto('root', { contentType: 'image/png', data: png });
  assert.ok(s.user('command').photo.path.startsWith('profile-photos/command/'));
  assert.ok(s.user('root').photo.path.startsWith('profile-photos/root/'));
  assert.equal(s.user('fireAdmin').photo.path, secondPath);

  await s.service.removeAccountPhoto('fireAdmin');
  assert.equal(s.user('fireAdmin').photo ?? null, null); assert.equal(s.stored.has(secondPath), false);
  await assert.rejects(s.service.removeAccountPhoto('responder'), /permission/);
});

test('agency administrators (barangay or response agency) set and remove their agency logo; it is listed in the agency directory', async () => {
  const s = await responderSetup();
  s.city().agency.BRGY_APPAS = { profile: { name: 'Barangay Appas', type: 'BARANGAY', barangayCode: 'PH1', active: true } };
  s.person('appasAdmin', { role: 'AGENCY_ADMIN', agencyId: 'BRGY_APPAS', active: true, authProvisioned: true });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]).toString('base64');

  await assert.rejects(s.service.setAgencyLogo('responder', { contentType: 'image/png', data: png }), /agency's administrators|permission/);
  await assert.rejects(s.service.setAgencyLogo('appasAdmin', { contentType: 'image/gif', data: png }), /JPG, PNG or WebP/);
  assert.equal(s.stored.size, 0);

  const first = await s.service.setAgencyLogo('appasAdmin', { contentType: 'image/png', data: png });
  const firstPath = s.city().agency.BRGY_APPAS.profile.logo.path;
  assert.ok(firstPath.startsWith('barangay-logos/BRGY_APPAS/'));
  assert.equal(first.logoUrl, `https://files.test/${firstPath}`);
  assert.equal((await s.service.agencyDirectory('fireAdmin')).data.BRGY_APPAS.logoUrl, first.logoUrl);
  assert.equal((await s.service.agencyDirectory('fireAdmin')).data.BFP.logoUrl, undefined);
  s.tick();
  await s.service.setAgencyLogo('appasAdmin', { contentType: 'image/png', data: png });
  assert.equal(s.stored.has(firstPath), false);

  const secondPath = s.city().agency.BRGY_APPAS.profile.logo.path;
  await s.service.removeAgencyLogo('appasAdmin');
  assert.equal(s.city().agency.BRGY_APPAS.profile.logo ?? null, null); assert.equal(s.stored.has(secondPath), false);
  assert.equal((await s.service.agencyDirectory('fireAdmin')).data.BRGY_APPAS.logoUrl, undefined);

  // A response agency's administrator changes their own agency's logo, only theirs.
  const fire = await s.service.setAgencyLogo('fireAdmin', { contentType: 'image/png', data: png });
  assert.ok(s.city().agency.BFP.profile.logo.path.startsWith('agency-logos/BFP/'));
  assert.equal((await s.service.agencyDirectory('fireAdmin')).data.BFP.logoUrl, fire.logoUrl);
  assert.equal(s.city().agency.BRGY_APPAS.profile.logo ?? null, null);
  await s.service.removeAgencyLogo('fireAdmin');
  assert.equal(s.city().agency.BFP.profile.logo ?? null, null);
  await assert.rejects(s.service.removeAgencyLogo('responder'), /agency's administrators|permission/);
});

test('agencies record the emergencies they respond to; only System Administrators change them', async () => {
  const s = setup();
  const base = { name: 'Fire and Rescue', code: 'BFP', types: ['FIRE'], contactEmail: 'office@example.com', contactNumber: '09123456789', address: 'Tabuk' };
  await s.service.createAgency('root', { ...base, emergencyTypes: ['FIRE', 'RESCUE', 'FIRE'] });
  assert.deepEqual(s.city().agency.BFP.profile.emergencyTypes, ['FIRE', 'RESCUE']);
  await assert.rejects(s.service.createAgency('root', { ...base, code: 'NONE', emergencyTypes: [] }), /at least one emergency/);
  await assert.rejects(s.service.createAgency('root', { ...base, code: 'BAD', emergencyTypes: ['SPACE'] }), /Invalid emergency type/);
  s.people({ fireAdmin: { role: 'AGENCY_ADMIN', agencyId: 'BFP', active: true, authProvisioned: true } });
  await assert.rejects(s.service.setAgencyEmergencies('fireAdmin', 'BFP', { emergencyTypes: ['ROAD_ACCIDENT'] }), /denied/);
  await s.service.setAgencyEmergencies('root', 'BFP', { emergencyTypes: ['ROAD_ACCIDENT', 'POLICE'] });
  assert.deepEqual(s.city().agency.BFP.profile.emergencyTypes, ['ROAD_ACCIDENT', 'POLICE']);
  assert.deepEqual((await s.service.agencyDirectory('root')).data.BFP.emergencyTypes, ['ROAD_ACCIDENT', 'POLICE']);
});

// Routing is automatic: every active agency that covers the type (emergencyTypes) and has a station with an
// available team inside the radius is recommended; the nearest one leads.
const routingAgencies = () => [
  { id: 'BFP', active: true, emergencyTypes: ['FIRE', 'ROAD_ACCIDENT'], stations: [
    { id: 'bfpMain', active: true, latitude: 17.4125, longitude: 121.444, hasAvailableTeam: true },
    { id: 'bfpSub', active: true, latitude: 17.42, longitude: 121.45, hasAvailableTeam: true },
  ] },
  { id: 'CDRRMC', active: true, emergencyTypes: ['FIRE', 'ROAD_ACCIDENT', 'RESCUE'], stations: [
    { id: 'cdrrmo', active: true, latitude: 17.415, longitude: 121.446, hasAvailableTeam: true },
  ] },
  { id: 'PNP', active: true, emergencyTypes: ['POLICE', 'FIRE', 'ROAD_ACCIDENT'], stations: [
    { id: 'pnp', active: true, latitude: 17.41, longitude: 121.44, hasAvailableTeam: true },
  ] },
];
const nearTabuk = { latitude: 17.4128, longitude: 121.4441 };

test('a Fire in Tabuk recommends every agency that covers it; the nearest qualifying station leads', () => {
  const routed = routeIncident('FIRE', nearTabuk, routingAgencies(), {});
  assert.equal(routed.leadAgencyId, 'BFP');
  assert.equal(routed.owner, 'BFP');
  assert.equal(routed.recommendedStations.BFP, 'bfpMain');
  assert.deepEqual(routed.recommendedAgencies, { BFP: true, CDRRMC: true, PNP: true });
  assert.equal(routed.routingMethod, 'NEAREST_STATION');
});

test('an agency that does not cover the type is never recommended', () => {
  const agencies = routingAgencies();
  agencies[1].emergencyTypes = ['ROAD_ACCIDENT', 'RESCUE'];
  const routed = routeIncident('FIRE', nearTabuk, agencies, {});
  assert.deepEqual(routed.recommendedAgencies, { BFP: true, PNP: true });
});

test('a Road Accident recommends every agency that covers it, and the nearest station leads', () => {
  const routed = routeIncident('ROAD_ACCIDENT', nearTabuk, routingAgencies(), {});
  assert.equal(routed.leadAgencyId, 'BFP');
  assert.deepEqual(routed.recommendedAgencies, { BFP: true, CDRRMC: true, PNP: true });
  assert.equal(routed.recommendedStations.CDRRMC, 'cdrrmo');
  // The citizen app's VEHICULAR_ACCIDENT code routes the same as ROAD_ACCIDENT.
  assert.deepEqual(routeIncident('VEHICULAR_ACCIDENT', nearTabuk, routingAgencies(), {}), routed);
  // Landslide is its own type; agencies that cover Rescue (here only CDRRMC) respond to it.
  assert.deepEqual(routeIncident('LANDSLIDE', nearTabuk, routingAgencies(), {}).recommendedAgencies, { CDRRMC: true });
});

test('a Rescue incident is recommended only to agencies that cover Medical', () => {
  const routed = routeIncident('RESCUE', nearTabuk, routingAgencies(), {});
  assert.deepEqual(routed.recommendedAgencies, { CDRRMC: true });
  assert.equal(routed.leadAgencyId, 'CDRRMC');
});

test('agencies saved with the old MEDICAL and OTHER codes are recommended for Rescue and Police', () => {
  const agencies = routingAgencies();
  agencies[1].emergencyTypes = ['MEDICAL'];
  agencies[2].emergencyTypes = ['OTHER'];
  assert.deepEqual(routeIncident('RESCUE', nearTabuk, agencies, {}).recommendedAgencies, { CDRRMC: true });
  assert.deepEqual(routeIncident('POLICE', nearTabuk, agencies, {}).recommendedAgencies, { PNP: true });
});

test('when the nearest station has no available team, that agency uses its next nearest station', () => {
  const agencies = routingAgencies();
  agencies[0].stations[0].hasAvailableTeam = false;
  const routed = routeIncident('FIRE', nearTabuk, agencies, {});
  assert.equal(routed.recommendedStations.BFP, 'bfpSub');
  assert.equal(routed.leadAgencyId, 'CDRRMC');
});

test('an agency with no available team anywhere is not recommended', () => {
  const agencies = routingAgencies();
  agencies[0].stations.forEach(station => { station.hasAvailableTeam = false; });
  const routed = routeIncident('FIRE', nearTabuk, agencies, {});
  assert.equal(routed.leadAgencyId, 'CDRRMC');
  assert.deepEqual(routed.recommendedAgencies, { CDRRMC: true, PNP: true });
});

test('no qualifying station inside the radius leaves the Command Center as owner', () => {
  const far = { latitude: 18.5, longitude: 121.45 };
  const routed = routeIncident('FIRE', far, routingAgencies(), {});
  assert.equal(routed.leadAgencyId, null);
  assert.equal(routed.owner, 'COMMAND_CENTER');
  assert.equal(routed.routingMethod, 'NO_LEAD_IN_RANGE');
});

test('the radius comes from settings: a smaller radius puts the lead out of range', () => {
  const routed = routeIncident('FIRE', nearTabuk, routingAgencies(), { radiusKm: 0.001 });
  assert.equal(routed.leadAgencyId, null);
  assert.equal(routed.owner, 'COMMAND_CENTER');
});

test('an incident with no location goes to the Command Center, not to an agency picked by type', () => {
  const routed = routeIncident('FIRE', null, routingAgencies(), {});
  assert.equal(routed.owner, 'COMMAND_CENTER');
  assert.equal(routed.leadAgencyId, null);
  assert.deepEqual(routed.recommendedAgencies, {});
  assert.equal(routed.routingMethod, 'NO_LOCATION');
});

test('with road travel times, the fastest station by road leads instead of the nearest in a straight line', () => {
  // BFP's bfpMain is nearest in a straight line, but a river crossing makes PNP faster by road.
  const travelSeconds = { 'BFP/bfpMain': 900, 'BFP/bfpSub': 600, 'CDRRMC/cdrrmo': 700, 'PNP/pnp': 300 };
  const routed = routeIncident('FIRE', nearTabuk, routingAgencies(), {}, travelSeconds);
  assert.equal(routed.leadAgencyId, 'PNP');
  assert.equal(routed.owner, 'PNP');
  assert.equal(routed.recommendedStations.BFP, 'bfpSub');
  assert.deepEqual(routed.recommendedAgencies, { BFP: true, CDRRMC: true, PNP: true });
  assert.equal(routed.routingMethod, 'FASTEST_ROAD_ROUTE');
});

test('stations with no road route rank after stations with a driving time; none known keeps straight-line routing', () => {
  const partial = routeIncident('FIRE', nearTabuk, routingAgencies(), {}, { 'CDRRMC/cdrrmo': 1200 });
  assert.equal(partial.leadAgencyId, 'CDRRMC');
  assert.equal(partial.routingMethod, 'FASTEST_ROAD_ROUTE');
  const none = routeIncident('FIRE', nearTabuk, routingAgencies(), {}, {});
  assert.equal(none.leadAgencyId, 'BFP');
  assert.equal(none.routingMethod, 'NEAREST_STATION');
});

test('road routing is asked only about qualifying stations inside the radius', () => {
  const agencies = routingAgencies();
  agencies[0].stations[1].hasAvailableTeam = false;
  agencies[2].stations[0].latitude = 18.5;
  assert.deepEqual(roadRoutingCandidates('FIRE', nearTabuk, agencies, {}).map(item => item.key), ['BFP/bfpMain', 'CDRRMC/cdrrmo']);
  assert.deepEqual(roadRoutingCandidates('FIRE', null, agencies, {}), []);
});

test('the road routing adapter asks OSRM for one row of driving times and maps missing routes to null', async () => {
  let requested;
  const fetch = async url => { requested = url; return { ok: true, json: async () => ({ code: 'Ok', durations: [[0, 412.5, null]] }) }; };
  const road = createRoadRouting('https://osrm.test', { fetch });
  const seconds = await road.travelSeconds({ latitude: 17.4, longitude: 121.4 }, [{ latitude: 17.41, longitude: 121.44 }, { latitude: 17.42, longitude: 121.45 }]);
  assert.deepEqual(seconds, [412.5, null]);
  assert.equal(requested, 'https://osrm.test/table/v1/driving/121.4,17.4;121.44,17.41;121.45,17.42?sources=0&annotations=duration');
  assert.deepEqual(await road.travelSeconds({ latitude: 17.4, longitude: 121.4 }, []), []);
  const failing = createRoadRouting('https://osrm.test', { fetch: async () => ({ ok: false, status: 429 }) });
  await assert.rejects(failing.travelSeconds({ latitude: 17.4, longitude: 121.4 }, [{ latitude: 17.41, longitude: 121.44 }]), /429/);
  const empty = createRoadRouting('https://osrm.test', { fetch: async () => ({ ok: true, json: async () => ({ code: 'NoTable' }) }) });
  await assert.rejects(empty.travelSeconds({ latitude: 17.4, longitude: 121.4 }, [{ latitude: 17.41, longitude: 121.44 }]), /no travel times/);
});

test('the road routing server comes from ROUTING_URL, with the public OSRM server as the default', () => {
  assert.equal(readConfig({}).routingUrl, 'https://router.project-osrm.org');
  assert.equal(readConfig({ ROUTING_URL: ' https://osrm.example.ph/ ' }).routingUrl, 'https://osrm.example.ph');
});

test('Command Center verification routes a citizen report once', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  s.city().agency.BFP.profile.emergencyTypes = ['FIRE'];
  s.city().agency.BFP.stations.fireStation = { name: 'Fire station', latitude: 17.4125, longitude: 121.444 };
  s.city().agency.BFP.teams = { fireTeam: { active: true, status: 'AVAILABLE', stationId: 'fireStation' } };
  s.city().incidents = { report: { type: 'FIRE', needsOperatorVerification: true, leadAgencyId: 'CDRRMO', recommendedAgencies: { CDRRMO: true }, location: { latitude: 17.4128, longitude: 121.4441 }, version: 1 } };
  await assert.rejects(s.service.verifyIncident('fireAdmin', 'report'), /Command Center access/);
  await s.service.verifyIncident('command', 'report');
  const incident = s.city().incidents.report;
  assert.equal(incident.leadAgencyId, 'BFP');
  assert.deepEqual(incident.recommendedAgencies, { BFP: true });
  assert.equal(incident.needsOperatorVerification, false);
  assert.equal(incident.version, 2);
  await assert.rejects(s.service.verifyIncident('command', 'report'), /already been verified/);
});

test('the Command Center cancels an emergency an agency logged from a call, releasing its team', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  s.setTeams({ fireTeam: { agencyId: 'BFP', active: true, status: 'DISPATCHED' } });
  s.city().incidents = { call: { type: 'FIRE', status: 'DISPATCHED', creationSource: 'STAFF_MAP', createdByAgencyId: 'BFP', leadAgencyId: 'BFP', intakeChannel: 'PHONE_CALL', version: 2 } };
  s.city().dispatch_assignments = { a1: { incidentId: 'call', teamId: 'fireTeam', agencyId: 'BFP', status: 'EN_ROUTE' } };
  s.city().notification_jobs = { j1: { incidentId: 'call', status: 'PENDING' } };
  await assert.rejects(s.service.closeIncident('fireAdmin', 'call', { status: 'CANCELLED', expectedVersion: 2 }), /Command Center access/);
  await assert.rejects(s.service.closeIncident('command', 'call', { status: 'CANCELLED', expectedVersion: 1 }), /Incident changed/);
  await assert.rejects(s.service.closeIncident('command', 'call', { status: 'CLOSED', expectedVersion: 2 }), /Only resolved incidents/);
  assert.equal((await s.service.closeIncident('command', 'call', { status: 'CANCELLED', expectedVersion: 2 })).message, 'Incident cancelled.');
  const incident = s.city().incidents.call;
  assert.equal(incident.status, 'CANCELLED'); assert.equal(incident.version, 3);
  assert.equal(incident.closedBy, 'command'); assert.equal(incident.closedByAgencyName, 'Command Center');
  assert.equal(s.city().dispatch_assignments.a1.status, 'CANCELLED');
  assert.equal(s.team('fireTeam').status, 'AVAILABLE');
  assert.equal(s.city().notification_jobs.j1.status, 'CANCELLED');
  assert.equal(Object.values(s.city().incident_events.call)[0].type, 'INCIDENT_CANCELLED');
  await assert.rejects(s.service.closeIncident('command', 'call', { status: 'CLOSED', expectedVersion: 3 }), /already closed/);
});

test('the Command Center resolves and then closes an incident; agencies still cannot close', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  s.city().incidents = { call: { type: 'FIRE', status: 'DISPATCHED', creationSource: 'STAFF_MAP', leadAgencyId: 'BFP', version: 1 } };
  await s.service.closeIncident('command', 'call', { status: 'RESOLVED', expectedVersion: 1 });
  assert.equal(s.city().incidents.call.status, 'RESOLVED'); assert.equal(s.city().incidents.call.resolvedBy, 'command');
  await assert.rejects(s.service.closeIncident('command', 'call', { status: 'CANCELLED', expectedVersion: 2 }), /already resolved/);
  await assert.rejects(s.service.agencyDispatchCommand('fireAdmin', { action: 'close', incidentId: 'call', status: 'CLOSED', expectedVersion: 2 }), /Only the Command Center/);
  assert.equal((await s.service.closeIncident('command', 'call', { status: 'CLOSED', expectedVersion: 2 })).message, 'Incident closed.');
  assert.equal(s.city().incidents.call.status, 'CLOSED'); assert.equal(s.city().incidents.call.closedBy, 'command');
  await assert.rejects(s.service.closeIncident('command', 'call', { status: 'DELETED', expectedVersion: 3 }), /Invalid closing status/);
});

test('the Command Center acknowledges once, dispatches any agency team and changes priority through the backend', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  s.city().agency.BFP.teams = { fireTeam: { active: true, status: 'AVAILABLE' } };
  s.setTeams({ fireTeam: { agencyId: 'BFP', active: true, status: 'AVAILABLE' } });
  s.city().incidents = { call: { type: 'FIRE', status: 'RECEIVED', priority: 'HIGH', leadAgencyId: 'PNP', version: 1 } };
  await assert.rejects(s.service.commandCenterCommand('fireAdmin', 'call', 'acknowledge'), /Command Center access/);

  assert.equal((await s.service.commandCenterCommand('command', 'call', 'acknowledge')).message, 'Incident acknowledged.');
  const incident = () => s.city().incidents.call;
  assert.equal(incident().acknowledgedBy, 'command'); assert.equal(incident().acknowledgedByAgencyName, 'Command Center'); assert.equal(incident().version, 2);
  await s.service.commandCenterCommand('command', 'call', 'acknowledge');
  assert.equal(incident().version, 2, 'acknowledging again changes nothing');

  await assert.rejects(s.service.commandCenterCommand('command', 'call', 'dispatch', { teamId: 'fireTeam', expectedVersion: 1 }), /Incident changed/);
  assert.equal((await s.service.commandCenterCommand('command', 'call', 'dispatch', { teamId: 'fireTeam', expectedVersion: 2 })).message, 'Team dispatched.');
  const [assignment] = Object.values(s.city().dispatch_assignments);
  assert.equal(assignment.teamId, 'fireTeam'); assert.equal(assignment.agencyId, 'BFP'); assert.equal(assignment.status, 'PENDING_ACKNOWLEDGMENT'); assert.equal(assignment.assignedBy, 'command');
  assert.equal(incident().status, 'DISPATCHED'); assert.equal(s.team('fireTeam').status, 'DISPATCHED'); assert.equal(s.city().agency.BFP.teams.fireTeam.status, 'DISPATCHED');
  assert.equal(Object.values(s.city().notification_jobs)[0].status, 'PENDING');
  await assert.rejects(s.service.commandCenterCommand('command', 'call', 'dispatch', { teamId: 'fireTeam', expectedVersion: 3 }), /not marked available|active assignment/);

  await assert.rejects(s.service.commandCenterCommand('command', 'call', 'priority', { priority: 'URGENT', expectedVersion: 3 }), /Critical, High, Medium or Low/);
  assert.equal((await s.service.commandCenterCommand('command', 'call', 'priority', { priority: 'CRITICAL', expectedVersion: 3 })).message, 'Priority changed.');
  assert.equal(incident().priority, 'CRITICAL'); assert.equal(incident().version, 4);
  const changed = Object.values(s.city().incident_events.call).find(event => event.type === 'PRIORITY_CHANGED');
  assert.equal(changed.fromPriority, 'HIGH'); assert.equal(changed.toPriority, 'CRITICAL');
});

test('Command Center dispatch refuses a team of an inactive agency, even when an old agency record says active', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  s.city().agency.BFP.profile.active = false;
  s.setTeams({ fireTeam: { agencyId: 'BFP', active: true, status: 'AVAILABLE' } });
  s.city().incidents = { call: { type: 'FIRE', status: 'RECEIVED', version: 1 } };
  await assert.rejects(s.service.commandCenterCommand('command', 'call', 'dispatch', { teamId: 'fireTeam', expectedVersion: 1 }), /inactive or missing/);
  s.city().incidents.call.status = 'CLOSED';
  await assert.rejects(s.service.commandCenterCommand('command', 'call', 'priority', { priority: 'LOW', expectedVersion: 1 }), /cannot change priority/);
});

// BFP's station is nearest in a straight line; the fake road service says PNP's station is faster to drive from.
async function roadRoutingSetup(roadRouting) {
  const s = await responderSetup({ roadRouting });
  s.person('command', { role: 'COMMAND_ADMIN', active: true, displayName: 'Ops Desk' });
  s.city().agency.BFP.stations.fireStation = { name: 'Fire station', latitude: 17.4125, longitude: 121.444 };
  s.city().agency.BFP.teams = { fireTeam: { active: true, status: 'AVAILABLE', stationId: 'fireStation' } };
  s.city().agency.PNP.stations = { policeStation: { name: 'Police station', latitude: 17.42, longitude: 121.45 } };
  s.city().agency.PNP.teams = { policeTeam: { active: true, status: 'AVAILABLE', stationId: 'policeStation' } };
  return s;
}
const fakeRoad = seconds => {
  const calls = [];
  return { calls, async travelSeconds(origin, destinations) { calls.push({ origin, keys: destinations.map(item => item.key) }); return destinations.map(item => seconds[item.key] ?? null); } };
};

test('staff emergencies and verified reports are routed by driving time when the road service answers', async () => {
  const road = fakeRoad({ 'BFP/fireStation': 900, 'PNP/policeStation': 300 });
  const s = await roadRoutingSetup(road);
  const created = await s.service.createStaffIncident('command', { type: 'FIRE', latitude: 17.4128, longitude: 121.4441 });
  const incident = s.city().incidents[created.id];
  assert.equal(incident.leadAgencyId, 'PNP');
  assert.deepEqual(incident.recommendedAgencies, { BFP: true, PNP: true });
  assert.equal(incident.routingMethod, 'FASTEST_ROAD_ROUTE');
  assert.deepEqual(road.calls[0].keys.sort(), ['BFP/fireStation', 'PNP/policeStation']);
  assert.equal(road.calls[0].origin.latitude, 17.4128);

  s.city().incidents.report = { type: 'FIRE', needsOperatorVerification: true, location: { latitude: 17.4128, longitude: 121.4441 }, version: 1 };
  await s.service.verifyIncident('command', 'report');
  assert.equal(s.city().incidents.report.leadAgencyId, 'PNP');
  assert.equal(s.city().incidents.report.routingMethod, 'FASTEST_ROAD_ROUTE');
});

test('when the road service fails, emergencies are still created and routed by straight-line distance', async () => {
  const s = await roadRoutingSetup({ async travelSeconds() { throw new Error('timed out'); } });
  const warn = console.warn; console.warn = () => {};
  try {
    const created = await s.service.createStaffIncident('command', { type: 'FIRE', latitude: 17.4128, longitude: 121.4441 });
    assert.equal(s.city().incidents[created.id].leadAgencyId, 'BFP');
    assert.equal(s.city().incidents[created.id].routingMethod, 'NEAREST_STATION');
  } finally { console.warn = warn; }
});

test('every administrator creates their own stations and deploys from one; responders are refused', async () => {
  const s = await responderSetup();
  s.city().agency.BFP.stations.fireStation = { name: 'Fire station', latitude: 17.4125, longitude: 121.444 };
  s.person('command', { role: 'COMMAND_ADMIN', active: true, displayName: 'Ops' });
  s.person('root', { role: 'SYSTEM_ADMIN', active: true, displayName: 'Owner' });
  const station = { name: 'Ops post', location: 'Tabuk', latitude: 17.4, longitude: 121.44 };
  await assert.rejects(s.service.createCommandStation('responder', station), /permission/);
  await assert.rejects(s.service.setAdminStation('command', { stationId: 'fireStation' }), /station you created/);
  const agencyCreated = await s.service.createCommandStation('fireAdmin', { ...station, name: 'Fire HQ' });
  assert.equal(s.city().command_center.stations[agencyCreated.id].createdBy, 'fireAdmin');
  assert.equal(s.city().command_center.stations[agencyCreated.id].agencyId, undefined);
  await s.service.setAdminStation('fireAdmin', { stationId: agencyCreated.id });
  assert.equal(s.user('fireAdmin').stationSource, 'COMMAND_CENTER');
  assert.equal((await s.service.agencyDispatchData('fireAdmin', 'stations')).data[agencyCreated.id].latitude, 17.4);
  assert.equal((await s.service.stationDirectory('fireAdmin')).data[agencyCreated.id].agencyId, 'BFP');
  await s.service.setAdminStation('fireAdmin', { stationId: 'fireStation' });
  assert.equal(s.user('fireAdmin').stationSource, null);
  const created = await s.service.createCommandStation('command', station);
  assert.equal(s.city().command_center.stations[created.id].createdBy, 'command');
  await s.service.setAdminStation('command', { stationId: created.id });
  assert.equal(s.user('command').stationId, created.id);
  assert.equal((await s.service.accountStation('command')).location.stationId, created.id);
  await assert.rejects(s.service.setAdminStation('command', { stationId: 'missing' }), /station you created/);
  await s.service.setAdminStation('command', { stationId: null });
  assert.equal(s.user('command').stationId, null);
  await s.service.setAdminStation('root', { stationId: created.id });
  assert.equal((await s.service.accountStation('root')).location.stationId, created.id);
  const listed = await s.service.commandStations('command');
  assert.deepEqual(Object.keys(listed.data).sort(), [agencyCreated.id, created.id].sort());
  assert.deepEqual(Object.keys((await s.service.commandStations('fireAdmin')).data).sort(), [agencyCreated.id, created.id].sort());
  // The station directory lists Command Center stations for command administrators, not for agency-scoped accounts.
  assert.equal((await s.service.stationDirectory('command')).data[created.id].latitude, 17.4);
  assert.equal((await s.service.stationDirectory('fireAdmin')).data[created.id], undefined);
  assert.equal((await s.service.agencyDispatchData('fireAdmin', 'stations')).data[created.id], undefined);
});

async function responderSetup(options) {
  const s = setup(options);
  await s.create('BFP');
  await s.create('PNP');
  s.people({
    fireAdmin: { role: 'AGENCY_ADMIN', agencyId: 'BFP', active: true, authProvisioned: true },
    policeAdmin: { role: 'AGENCY_ADMIN', agencyId: 'PNP', active: true, authProvisioned: true },
  });
  s.city().agency.BFP.stations = { fireStation: { name: 'Fire station' } };
  s.input = { displayName: 'Fire Responder', email: ' Fire@Example.com ', password: ' initial-secret ', stationId: 'fireStation', phoneNumber: '0917 123 4567' };
  return s;
}

test('only a responder on the assigned team can acknowledge a dispatch, and only once', async () => {
  const s = await responderSetup();
  s.person('responder', { role: 'RESPONDER', agencyId: 'BFP', teamId: 'fireTeam', active: true, displayName: 'Fire Responder' });
  s.person('otherResponder', { role: 'RESPONDER', agencyId: 'BFP', teamId: 'otherTeam', active: true });
  s.city().dispatch_assignments = { a1: { incidentId: 'fire', agencyId: 'BFP', teamId: 'fireTeam', status: 'PENDING_ACKNOWLEDGMENT', assignedAt: 100 } };
  await assert.rejects(s.service.acknowledgeAssignment('otherResponder', 'a1'), /assigned team/);
  await assert.rejects(s.service.acknowledgeAssignment('fireAdmin', 'a1'), /assigned team/);
  await assert.rejects(s.service.acknowledgeAssignment('responder', 'missing'), /assigned team/);
  assert.equal((await s.service.acknowledgeAssignment('responder', 'a1')).message, 'Assignment acknowledged.');
  const saved = s.city().dispatch_assignments.a1;
  assert.equal(saved.status, 'ACKNOWLEDGED'); assert.equal(saved.acknowledgedBy, 'responder');
  assert.equal(saved.acknowledgedByName, 'Fire Responder'); assert.ok(saved.acknowledgedAt > 0);
  assert.equal((await s.service.acknowledgeAssignment('responder', 'a1')).message, 'Assignment was already acknowledged.');
  s.city().dispatch_assignments.a1.status = 'COMPLETED';
  await assert.rejects(s.service.acknowledgeAssignment('responder', 'a1'), /can no longer be acknowledged/);
});

test('a responder on the assigned team goes en route and then arrives, in that order', async () => {
  const s = await responderSetup();
  s.person('responder', { role: 'RESPONDER', agencyId: 'BFP', teamId: 'fireTeam', active: true });
  s.person('otherResponder', { role: 'RESPONDER', agencyId: 'BFP', teamId: 'otherTeam', active: true });
  s.setTeams({ fireTeam: { agencyId: 'BFP', active: true, status: 'DISPATCHED' } });
  s.city().dispatch_assignments = { a1: { incidentId: 'fire', agencyId: 'BFP', teamId: 'fireTeam', status: 'PENDING_ACKNOWLEDGMENT', assignedAt: 100 } };
  await assert.rejects(s.service.markAssignmentEnRoute('responder', 'a1'), /Acknowledge the assignment/);
  await s.service.acknowledgeAssignment('responder', 'a1');
  await assert.rejects(s.service.markAssignmentArrived('responder', 'a1'), /en route before arriving/);
  await assert.rejects(s.service.markAssignmentEnRoute('otherResponder', 'a1'), /assigned team/);
  await assert.rejects(s.service.markAssignmentEnRoute('fireAdmin', 'a1'), /assigned team/);
  assert.equal((await s.service.markAssignmentEnRoute('responder', 'a1')).message, 'Marked en route.');
  const saved = () => s.city().dispatch_assignments.a1;
  assert.equal(saved().status, 'EN_ROUTE'); assert.equal(saved().enRouteBy, 'responder'); assert.ok(saved().enRouteAt > 0);
  assert.equal(s.team('fireTeam').status, 'EN_ROUTE');
  assert.equal((await s.service.markAssignmentEnRoute('responder', 'a1')).message, 'Already marked en route.');
  assert.equal((await s.service.markAssignmentArrived('responder', 'a1')).message, 'Arrival recorded.');
  assert.equal(saved().status, 'ON_SCENE'); assert.equal(saved().arrivedBy, 'responder'); assert.ok(saved().arrivedAt > 0);
  assert.equal(s.team('fireTeam').status, 'ON_SCENE');
  assert.equal((await s.service.markAssignmentArrived('responder', 'a1')).message, 'Arrival was already recorded.');
  saved().status = 'COMPLETED';
  await assert.rejects(s.service.markAssignmentArrived('responder', 'a1'), /en route before arriving/);
});

test('a responder on the assigned team resolves the incident; only the Command Center closes it', async () => {
  const s = await responderSetup();
  s.person('responder', { role: 'RESPONDER', agencyId: 'BFP', teamId: 'fireTeam', active: true });
  s.person('otherResponder', { role: 'RESPONDER', agencyId: 'BFP', teamId: 'otherTeam', active: true });
  s.city().incidents = { fire: { leadAgencyId: 'BFP', status: 'DISPATCHED', version: 3 } };
  s.setTeams({ fireTeam: { agencyId: 'BFP', active: true, status: 'ON_SCENE' } });
  s.city().dispatch_assignments = { a1: { incidentId: 'fire', agencyId: 'BFP', teamId: 'fireTeam', status: 'ON_SCENE', assignedAt: 100 } };
  s.city().responder_locations = {
    assigned: { mode: 'ASSIGNMENT', assignmentId: 'a1', teamId: 'fireTeam' },
    voluntary: { mode: 'VOLUNTARY', teamId: 'fireTeam' },
    patrolling: { mode: 'PATROL', teamId: 'fireTeam' },
    unrelated: { mode: 'ASSIGNMENT', assignmentId: 'elsewhere', teamId: 'otherTeam' },
  };
  await assert.rejects(s.service.resolveAssignment('otherResponder', 'a1'), /assigned team/);
  await assert.rejects(s.service.resolveAssignment('fireAdmin', 'a1'), /assigned team/);
  // Responders cannot use the agency administrator command route.
  await assert.rejects(s.service.agencyDispatchCommand('responder', { action: 'close', incidentId: 'fire', expectedVersion: 3, status: 'RESOLVED' }), /Active agency administrator/);
  assert.equal((await s.service.resolveAssignment('responder', 'a1')).message, 'Incident resolved. The Command Center will close it.');
  const incident = s.city().incidents.fire;
  assert.equal(incident.status, 'RESOLVED'); assert.equal(incident.resolvedBy, 'responder'); assert.equal(incident.resolvedByAgencyId, 'BFP');
  assert.equal(incident.closedAt, undefined);
  assert.equal(s.city().dispatch_assignments.a1.status, 'COMPLETED');
  assert.equal(s.city().responder_locations.assigned, undefined);
  assert.equal(s.city().responder_locations.voluntary.mode, 'VOLUNTARY');
  assert.equal(s.city().responder_locations.patrolling.mode, 'PATROL');
  assert.equal(s.city().responder_locations.unrelated.assignmentId, 'elsewhere');
  assert.equal(s.team('fireTeam').status, 'AVAILABLE');
  assert.ok(Object.values(s.city().incident_events.fire).some(event => event.type === 'INCIDENT_RESOLVED' && event.actorId === 'responder'));
  await assert.rejects(s.service.resolveAssignment('responder', 'a1'), /already resolved/);
  await assert.rejects(s.service.agencyDispatchCommand('fireAdmin', { action: 'close', incidentId: 'fire', expectedVersion: incident.version, status: 'CLOSED' }), /Only the Command Center can close/);
  await assert.rejects(s.service.agencyDispatchCommand('fireAdmin', { action: 'close', incidentId: 'fire', expectedVersion: incident.version, status: 'CANCELLED' }), /already resolved/);
});

test('with several agencies on an incident, each agency resolves its own part; the last one resolves the incident', async () => {
  const s = await responderSetup();
  s.person('responder', { role: 'RESPONDER', agencyId: 'BFP', teamId: 'fireTeam', active: true });
  s.city().incidents = { fire: { leadAgencyId: 'BFP', status: 'DISPATCHED', version: 3, agencyAcknowledgements: { BFP: { acknowledgedAt: 1 }, PNP: { acknowledgedAt: 2 } } } };
  s.setTeams({ fireTeam: { agencyId: 'BFP', active: true, status: 'ON_SCENE' }, policeTeam: { agencyId: 'PNP', active: true, status: 'ON_SCENE' } });
  s.city().dispatch_assignments = {
    a1: { incidentId: 'fire', agencyId: 'BFP', teamId: 'fireTeam', status: 'ON_SCENE', assignedAt: 100 },
    a2: { incidentId: 'fire', agencyId: 'PNP', teamId: 'policeTeam', status: 'ON_SCENE', assignedAt: 110 },
  };
  s.city().notification_jobs = { j1: { incidentId: 'fire', assignmentId: 'a1', status: 'PENDING' }, j2: { incidentId: 'fire', assignmentId: 'a2', status: 'PENDING' } };
  s.city().responder_locations = { fire: { mode: 'ASSIGNMENT', assignmentId: 'a1', teamId: 'fireTeam' }, police: { mode: 'ASSIGNMENT', assignmentId: 'a2', teamId: 'policeTeam' } };

  // A BFP responder finishes: only BFP's team is released; PNP keeps working and the incident stays open.
  assert.match((await s.service.resolveAssignment('responder', 'a1')).message, /Other teams are still responding/);
  const incident = s.city().incidents.fire;
  assert.equal(incident.status, 'DISPATCHED'); assert.equal(incident.resolvedAt, undefined); assert.equal(incident.version, 4);
  assert.equal(s.city().dispatch_assignments.a1.status, 'COMPLETED'); assert.ok(s.city().dispatch_assignments.a1.completedAt > 0);
  assert.equal(s.city().dispatch_assignments.a2.status, 'ON_SCENE');
  assert.equal(s.team('fireTeam').status, 'AVAILABLE'); assert.equal(s.team('policeTeam').status, 'ON_SCENE');
  assert.equal(s.city().notification_jobs.j1.status, 'CANCELLED'); assert.equal(s.city().notification_jobs.j2.status, 'PENDING');
  assert.equal(s.city().responder_locations.fire, undefined); assert.equal(s.city().responder_locations.police.assignmentId, 'a2');
  const events = Object.values(s.city().incident_events.fire);
  assert.ok(events.some(event => event.type === 'TEAM_RESPONSE_RESOLVED' && event.agencyId === 'BFP' && event.teamId === 'fireTeam'));
  assert.ok(!events.some(event => event.type === 'INCIDENT_RESOLVED'));
  // BFP has nothing left to finish.
  await assert.rejects(s.service.agencyDispatchCommand('fireAdmin', { action: 'close', incidentId: 'fire', expectedVersion: 4, status: 'RESOLVED' }), /already done/);
  // An agency admin gets told the same through agencyOnly.
  s.city().dispatch_assignments.a3 = { incidentId: 'fire', agencyId: 'BFP', teamId: 'fireTeam', status: 'ON_SCENE', assignedAt: 120 };
  assert.equal((await s.service.agencyDispatchCommand('fireAdmin', { action: 'close', incidentId: 'fire', expectedVersion: 4, status: 'RESOLVED' })).agencyOnly, true);
  assert.equal(s.city().dispatch_assignments.a3.status, 'COMPLETED'); assert.equal(s.city().incidents.fire.status, 'DISPATCHED');
  assert.ok(Object.values(s.city().incident_events.fire).some(event => event.type === 'AGENCY_RESPONSE_RESOLVED' && event.agencyId === 'BFP'));

  // PNP, the last agency, resolves the incident.
  assert.equal((await s.service.agencyDispatchCommand('policeAdmin', { action: 'close', incidentId: 'fire', expectedVersion: 5, status: 'RESOLVED' })).message, 'Agency dispatch command saved.');
  assert.equal(s.city().incidents.fire.status, 'RESOLVED'); assert.equal(s.city().incidents.fire.resolvedByAgencyId, 'PNP');
  assert.equal(s.city().dispatch_assignments.a2.status, 'COMPLETED'); assert.equal(s.team('policeTeam').status, 'AVAILABLE');
});

test('with two teams of one agency on an incident, a responder resolves only their own team', async () => {
  const s = await responderSetup();
  s.person('responder', { role: 'RESPONDER', agencyId: 'BFP', teamId: 'team1', active: true });
  s.person('responder2', { role: 'RESPONDER', agencyId: 'BFP', teamId: 'team2', active: true });
  s.city().incidents = { crash: { leadAgencyId: 'BFP', status: 'DISPATCHED', version: 1 } };
  s.setTeams({ team1: { agencyId: 'BFP', active: true, status: 'ON_SCENE' }, team2: { agencyId: 'BFP', active: true, status: 'EN_ROUTE' } });
  s.city().dispatch_assignments = {
    a1: { incidentId: 'crash', agencyId: 'BFP', teamId: 'team1', status: 'ON_SCENE', assignedAt: 100 },
    a2: { incidentId: 'crash', agencyId: 'BFP', teamId: 'team2', status: 'EN_ROUTE', assignedAt: 110 },
  };
  assert.match((await s.service.resolveAssignment('responder', 'a1')).message, /Other teams are still responding/);
  assert.equal(s.city().dispatch_assignments.a1.status, 'COMPLETED'); assert.equal(s.city().dispatch_assignments.a2.status, 'EN_ROUTE');
  assert.equal(s.team('team1').status, 'AVAILABLE'); assert.equal(s.city().incidents.crash.status, 'DISPATCHED');
  // The last team resolves the incident.
  assert.equal((await s.service.resolveAssignment('responder2', 'a2')).message, 'Incident resolved. The Command Center will close it.');
  assert.equal(s.city().incidents.crash.status, 'RESOLVED'); assert.equal(s.city().dispatch_assignments.a2.status, 'COMPLETED');
});

test('agency admins create Firebase responders in their own agency with no approval or password in data', async () => {
  const s = await responderSetup();
  const result = await s.service.createResponder('fireAdmin', 'bfp', { ...s.input, agencyId: 'PNP', uid: 'forged' });
  const account = s.accounts.get(result.uid);
  assert.equal(account.email, 'fire@example.com');
  assert.equal(account.password, s.input.password);
  assert.equal(account.emailVerified, false);
  const user = s.user(result.uid);
  assert.equal(user.agencyId, 'BFP');
  assert.equal(user.role, 'RESPONDER');
  assert.equal(user.stationId, 'fireStation');
  assert.equal(user.authProvisioned, true);
  assert.equal(user.active, true);
  assert.deepEqual(s.city().agency.BFP.responders[result.uid], user);
  assert.equal(s.city().agency.PNP.responders, undefined);
  assert.equal(s.city().agency_invitations, undefined);
  assert.equal(JSON.stringify(s.data).includes('initial-secret'), false);
  assert.equal(JSON.stringify(result).includes('initial-secret'), false);
  assert.ok(Object.values(s.city().audit_logs).some(item => item.action === 'RESPONDER_CREATED' && item.targetUid === result.uid));

  const police = await s.service.createResponder('policeAdmin', 'PNP', { displayName: 'Police responder', email: 'police@example.com', password: 'secret123', phoneNumber: '09181234567' });
  assert.equal(s.user(police.uid).agencyId, 'PNP');
  assert.equal(s.city().agency.BFP.responders[police.uid], undefined);
});

test('registration rejects agency crossing, privilege escalation, invalid stations and invalid passwords before Auth creation', async () => {
  const s = await responderSetup();
  await assert.rejects(s.service.createResponder('fireAdmin', 'PNP', s.input), /denied/);
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', { ...s.input, role: 'SYSTEM_ADMIN' }), /Only responder/);
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', { ...s.input, stationId: 'policeStation' }), /Station does not belong/);
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', { ...s.input, password: 'short' }), /Password/);
  s.user('fireAdmin').active = false;
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', s.input), /permission required/);
  assert.equal(s.accounts.size, 0);
});

test('registration refuses duplicate Auth emails and pending invitations without reassigning existing accounts', async () => {
  const s = await responderSetup();
  s.accounts.set('existing', { uid: 'existing', email: 'fire@example.com' });
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', s.input), /already has a Firebase account/);
  assert.equal(s.accounts.size, 1);
  assert.equal(s.city().agency.BFP.responders, undefined);
  s.accounts.clear();
  s.city().agency_invitations = { old: { email: 'fire@example.com', status: 'PENDING_AUTH_PROVISIONING', expiresAt: 999999 } };
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', s.input), /invitation already exists/);
  assert.equal(s.accounts.size, 0);
});

test('registration rechecks authorization after Auth creation and removes only the newly created Auth account on failure', async () => {
  const s = await responderSetup();
  const createUser = s.auth.createUser;
  s.accounts.set('unrelated', { uid: 'unrelated', email: 'other@example.com' });
  s.auth.createUser = async input => {
    const account = await createUser(input);
    s.city().agency.BFP.profile.active = false;
    return account;
  };
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', s.input), /inactive/);
  assert.deepEqual([...s.accounts.keys()], ['unrelated']);
  assert.equal(s.city().agency.BFP.responders, undefined);
});

test('registration preserves Auth when the database committed but the response failed', async () => {
  const s = await responderSetup();
  const transact = s.repo.transact;
  s.repo.transact = async (...args) => {
    await transact(...args);
    throw new Error('Connection lost after commit');
  };
  const result = await s.service.createResponder('fireAdmin', 'BFP', s.input);
  assert.ok(s.accounts.has(result.uid));
  assert.equal(s.user(result.uid).email, 'fire@example.com');
});

test('registration reports failed Auth cleanup instead of silently leaving an orphan account', async () => {
  const s = await responderSetup();
  s.repo.transact = async () => { throw new Error('Write failed'); };
  s.auth.deleteUser = async () => { throw new Error('Auth unavailable'); };
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', s.input), error => error.status === 503 && /could not be removed/.test(error.message));
  assert.equal(s.accounts.size, 1);
  assert.equal(s.city().agency.BFP.responders, undefined);
});

test('inactive responder profiles can be activated with the existing agency status operation', async () => {
  const s = await responderSetup();
  const result = await s.service.createResponder('fireAdmin', 'BFP', { ...s.input, active: false });
  assert.equal(s.user(result.uid).active, false);
  assert.notEqual(s.accounts.get(result.uid).disabled, true);
  await s.service.status('fireAdmin', 'BFP', { uid: result.uid, active: true });
  assert.equal(s.user(result.uid).active, true);
  assert.equal(s.city().agency.BFP.responders[result.uid].active, true);
});
test('creates one agency, rejects duplicates, audits, and preserves existing data', async () => {
  const s = setup(); s.city().incidents = { original: { status: 'OPEN' } };
  await s.create('pnp'); await assert.rejects(s.create('PNP'), /already exists/);
  assert.equal(s.city().agency.PNP.profile.code, 'PNP'); assert.equal(s.city().incidents.original.status, 'OPEN');
  assert.equal(s.user('root').role, 'SYSTEM_ADMIN'); assert.equal(Object.values(s.city().audit_logs).length, 1);
});
test('refuses canonical CDRRMO creation while a legacy branch exists', async () => {
  const s = setup(); s.city().agency = { CDRRMC: { profile: { active: true } } };
  await assert.rejects(s.create('CDRRMO'), /Migrate/);
});
test('pending invitations grant no profile; verified UID and separate approval activate access', async () => {
  const s = setup(); await s.create(); const invitation = await s.invite();
  assert.equal(s.user('actual-uid'), undefined);
  await assert.rejects(s.service.provision('root', invitation.id, { uid: 'wrong' }), /does not match/);
  await assert.rejects(s.service.provision('root', invitation.id, { uid: 'unverified' }), /verified email/);
  await s.service.provision('root', invitation.id, { uid: 'actual-uid' }); assert.equal(s.user('actual-uid'), undefined);
  await s.service.invitationAction('root', invitation.id, 'approve');
  const profile = s.user('actual-uid');
  assert.equal(profile.role, 'AGENCY_ADMIN'); assert.equal(profile.authProvisioned, true); assert.equal(profile.active, true);
  assert.equal(profile.canDispatch, undefined);
  assert.equal(s.user('actual-uid').email, 'admin@example.com');
  assert.equal(Object.values(s.city().audit_logs).length, 4);
});
test('rejects duplicate invitations, expired invitations and legacy UID overwrite', async () => {
  const s = setup(); await s.create(); const invitation = await s.invite();
  await assert.rejects(s.invite(), /already exists/);
  s.person('legacy-uid', { role: 'CITIZEN', active: true });
  await assert.rejects(s.service.provision('root', invitation.id, { uid: 'legacy-uid' }), /cannot be overwritten/);
  s.expire(); await assert.rejects(s.service.provision('root', invitation.id, { uid: 'actual-uid' }), /expired/);
  assert.equal((await s.service.list('root')).invitations[0].status, 'EXPIRED');
});
test('agency admins cannot create agencies, grant privileged roles or manage another agency', async () => {
  const s = setup(); await s.create(); await s.create('BFP');
  s.people({ pnp: { role: 'AGENCY_ADMIN', agencyId: 'PNP', authProvisioned: true, active: true } });
  await assert.rejects(s.service.createAgency('pnp', { emergencyTypes: ['FIRE'], name: 'Other', code: 'OTHER', type: 'OTHER', contactEmail: 'a@b.com', contactNumber: '123', address: 'Tabuk' }), /denied/);
  await assert.rejects(s.service.invite('pnp', 'PNP', { displayName: 'Escalate', email: 'escalate@example.com', role: 'SYSTEM_ADMIN' }), /denied/);
  await assert.rejects(s.service.saveResource('pnp', 'BFP', 'teams', { name: 'BFP team' }), /denied/);
  await s.service.saveResource('pnp', 'PNP', 'teams', { name: 'PNP team' });
  assert.equal((await s.service.list('pnp')).agencies.length, 1);
});
test('revocation disables account and member atomically and cannot be bypassed by activating a member', async () => {
  const s = setup(); await s.create(); const invitation = await s.invite();
  await s.service.provision('root', invitation.id, { uid: 'actual-uid' }); await s.service.invitationAction('root', invitation.id, 'approve');
  await s.service.invitationAction('root', invitation.id, 'revoke');
  assert.equal(s.user('actual-uid').active, false); assert.equal(s.user('actual-uid').active, false);
  await assert.rejects(s.service.status('root', 'PNP', { uid: 'actual-uid', active: true }), /Revoked/);
  await assert.rejects(s.service.dashboard('actual-uid'), /permission required/);
});
test('agency dashboards show all live incidents while inactive agencies are blocked', async () => {
  const s = setup(); await s.create(); await s.create('BFP');
  s.people({ pnp: { role: 'AGENCY_ADMIN', agencyId: 'PNP', active: true, authProvisioned: true }, bfp: { role: 'AGENCY_ADMIN', agencyId: 'BFP', active: true, authProvisioned: true } });
  s.city().incidents = { one: { leadAgencyId: 'PNP', recommendedAgencies: { BFP: true } }, police: { leadAgencyId: 'PNP' }, exercise: { leadAgencyId: 'BFP', isSimulation: true } };
  assert.deepEqual(Object.keys((await s.service.dashboard('pnp')).feed), ['one', 'police']);
  assert.deepEqual(Object.keys((await s.service.dashboard('bfp')).feed), ['one', 'police']);
  await s.service.status('root', 'PNP', { active: false }); await assert.rejects(s.service.dashboard('pnp'), /inactive/);
});
test('team metadata updates preserve operational fields and validate station ownership', async () => {
  const s = setup(); await s.create(); s.city().agency.PNP.teams = { existing: { name: 'Old', available: false, assignmentId: 'original' } };
  await s.service.saveResource('root', 'PNP', 'teams', { id: 'existing', name: 'Updated' });
  assert.equal(s.city().agency.PNP.teams.existing.available, false); assert.equal(s.city().agency.PNP.teams.existing.assignmentId, 'original');
  await assert.rejects(s.service.saveResource('root', 'PNP', 'teams', { name: 'Bad', stationId: 'BFP_STATION' }), /Invalid agency station/);
  await assert.rejects(s.service.saveResource('root', 'PNP', 'teams', { id: 'existing', status: 'AVAILABLE' }), /Activate/);
  await s.service.saveResource('root', 'PNP', 'teams', { id: 'existing', active: true });
  assert.equal(s.team('existing').active, true);
  assert.equal(s.team('existing').status, 'UNAVAILABLE');
  await s.service.saveResource('root', 'PNP', 'teams', { id: 'existing', status: 'AVAILABLE' });
  assert.equal(s.city().agency.PNP.teams.existing.status, 'AVAILABLE');
  assert.equal(s.team('existing').status, 'AVAILABLE');
  s.city().dispatch_assignments = { busy: { teamId: 'existing', incidentId: 'one', status: 'PENDING_ACKNOWLEDGMENT' } };
  await assert.rejects(s.service.saveResource('root', 'PNP', 'teams', { id: 'existing', active: false }), /active assignment/);
  s.city().dispatch_assignments.busy.status = 'COMPLETED';
  await s.service.saveResource('root', 'PNP', 'teams', { id: 'existing', active: false });
  assert.equal(s.team('existing').status, 'UNAVAILABLE');
  assert.equal(s.city().agency.PNP.teams.existing.active, false);
  await assert.rejects(s.service.saveResource('root', 'PNP', 'teams', { id: 'existing', status: 'BUSY' }), /Invalid team readiness/);
  await assert.rejects(s.service.saveResource('root', 'PNP', 'teams', { id: 'missing', active: true }), /does not belong/);
  s.people({ other: { role: 'AGENCY_ADMIN', agencyId: 'BFP', active: true, authProvisioned: true } });
  await assert.rejects(s.service.saveResource('other', 'PNP', 'teams', { id: 'existing', active: true }), /denied/);
});
test('editing team details saves name and station even when the full team record is sent', async () => {
  const s = setup(); await s.create();
  const pnp = s.city().agency.PNP;
  pnp.stations = { ...pnp.stations, NORTH: { name: 'North station' } };
  pnp.teams = { existing: { name: 'Old', stationId: null, active: true, status: 'AVAILABLE' } };
  await s.service.saveResource('root', 'PNP', 'teams', { id: 'existing', name: 'Renamed', stationId: 'NORTH', active: true, status: 'AVAILABLE' });
  const saved = s.city().agency.PNP.teams.existing;
  assert.equal(saved.name, 'Renamed');
  assert.equal(saved.stationId, 'NORTH');
  assert.equal(saved.status, 'AVAILABLE');
});
test('changing a team station moves its responders and records the transfer', async () => {
  const s = setup(); await s.create(); await s.create('BFP');
  const pnp = s.city().agency.PNP;
  pnp.stations = { north: { name: 'North' }, south: { name: 'South' } };
  s.city().agency.BFP.stations = { bfpStation: { name: 'BFP' } };
  pnp.teams = { alpha: { name: 'Alpha', stationId: 'north', status: 'AVAILABLE' }, bravo: { name: 'Bravo', stationId: 'north' } };
  s.setTeams({ alpha: { agencyId: 'PNP', stationId: 'north' } });
  const responder = (teamId, agencyId = 'PNP') => ({ role: 'RESPONDER', agencyId, teamId, stationId: 'north', active: true });
  s.people({ a1: responder('alpha'), a2: responder('alpha'), b1: responder('bravo'), outsider: responder('alpha', 'BFP') });

  await s.service.saveResource('root', 'PNP', 'teams', { id: 'alpha', name: 'Alpha', stationId: 'south' });
  assert.equal(s.city().agency.PNP.teams.alpha.stationId, 'south');
  assert.equal(s.city().agency.PNP.teams.alpha.status, 'AVAILABLE');
  assert.equal(s.team('alpha').stationId, 'south');
  for (const uid of ['a1', 'a2']) assert.equal(s.city().agency.PNP.responders[uid].stationId, 'south');
  assert.equal(s.city().agency.PNP.responders.b1.stationId, 'north');
  assert.equal(s.user('outsider').stationId, 'north');
  const audit = Object.values(s.city().audit_logs).find(entry => entry.action === 'TEAM_STATION_TRANSFERRED');
  assert.deepEqual({ ...audit, timestamp: undefined }, { actorUid: 'root', agencyId: 'PNP', resourceId: 'alpha', action: 'TEAM_STATION_TRANSFERRED',
    fromStationId: 'north', toStationId: 'south', responderUids: ['a1', 'a2'], timestamp: undefined });

  // Responders on a moved team can now be assigned to its station.
  await s.service.assignStation('root', 'PNP', { uid: 'a1', stationId: 'south' });

  // Saving without a station change does not touch responders or log a transfer.
  s.user('a2').stationId = 'manual';
  await s.service.saveResource('root', 'PNP', 'teams', { id: 'alpha', name: 'Alpha renamed', stationId: 'south' });
  assert.equal(s.user('a2').stationId, 'manual');
  assert.equal(Object.values(s.city().audit_logs).filter(entry => entry.action === 'TEAM_STATION_TRANSFERRED').length, 1);

  await assert.rejects(s.service.saveResource('root', 'PNP', 'teams', { id: 'alpha', name: 'Alpha', stationId: 'bfpStation' }), /Invalid agency station/);
  s.city().dispatch_assignments = { busy: { teamId: 'alpha', incidentId: 'one', status: 'EN_ROUTE' } };
  await assert.rejects(s.service.saveResource('root', 'PNP', 'teams', { id: 'alpha', name: 'Alpha', stationId: 'north' }), /active assignment/);
  assert.equal(s.city().agency.PNP.teams.alpha.stationId, 'south');
  assert.equal(s.user('a1').stationId, 'south');
  await s.service.saveResource('root', 'PNP', 'teams', { id: 'alpha', name: 'Alpha busy rename', stationId: 'south' });
  assert.equal(s.city().agency.PNP.teams.alpha.name, 'Alpha busy rename');
  s.city().dispatch_assignments.busy.status = 'COMPLETED';
  await s.service.saveResource('root', 'PNP', 'teams', { id: 'alpha', name: 'Alpha', stationId: 'north' });
  assert.equal(s.user('a1').stationId, 'north');
});

test('uses the approved account station and nested coordinates without accepting a client station override', async () => {
  const s = setup();
  s.person('fire', { active: true, role: 'AGENCY_ADMIN', authProvisioned: true, agencyId: 'BFP', stationId: 'BFP_BULANAO' });
  s.city().agency.BFP.stations = { BFP_BULANAO: { isSimulation: true, latitude: 1, longitude: 2,
    location: { displayLabel: 'BFP Bulanao', isSimulated: true, latitude: 17.4506, longitude: 121.4562 } } };
  const result = await s.service.accountStation('fire');
  assert.equal(result.location.stationId, 'BFP_BULANAO');
  assert.equal(result.location.latitude, 17.4506); assert.equal(result.location.longitude, 121.4562);
  assert.equal(result.location.isSimulated, true); assert.equal(result.location.source, 'STATION');
  // Only the account's own agency stations are looked up.
  s.city().agency.PNP = { stations: s.city().agency.BFP.stations };
  delete s.city().agency.BFP.stations;
  await assert.rejects(s.service.accountStation('fire'), /not found/);
});
test('uses canonical station assignments, denies inactive accounts, and never substitutes another station', async () => {
  const s = setup(); await s.create('BFP');
  s.people({ fire: { active: true, role: 'AGENCY_ADMIN', authProvisioned: true, agencyId: 'BFP', stationId: 'BFP_BULANAO' } });
  s.city().agency.BFP.stations = { BFP_BULANAO: { name: 'BFP Bulanao', latitude: 17.4506, longitude: 121.4562 } };
  assert.equal((await s.service.accountStation('fire')).location.displayLabel, 'BFP Bulanao');
  s.user('fire').stationId = 'MISSING';
  await assert.rejects(s.service.accountStation('fire'), /not found/);
  s.user('fire').active = false;
  await assert.rejects(s.service.accountStation('fire'), /Approved account/);
  assert.equal((await s.service.accountStation('root')).location, null);
});

test('resolves an agency station when the account has an agency but no explicit stationId', async () => {
  const s = setup();
  s.person('fire', { active: true, role: 'AGENCY_ADMIN', authProvisioned: true, agencyId: 'BFP' });
  s.city().agency.BFP.stations = { BFP_BULANAO: { location: { latitude: 17.4506, longitude: 121.4562 } } };
  assert.equal((await s.service.accountStation('fire')).location.stationId, 'BFP_BULANAO');
  s.city().agency.BFP.stations.BFP_DAGUPAN = { latitude: 17.4, longitude: 121.4 };
  await assert.rejects(s.service.accountStation('fire'), /multiple stations/);
  s.city().agency.BFP.profile = { ...s.city().agency.BFP.profile, primaryStationId: 'BFP_BULANAO' };
  assert.equal((await s.service.accountStation('fire')).location.stationId, 'BFP_BULANAO');
  s.user('fire').teamId = 'FIRE_TEAM';
  s.setTeams({ FIRE_TEAM: { agencyId: 'BFP', stationId: 'BFP_DAGUPAN' } });
  assert.equal((await s.service.accountStation('fire')).location.stationId, 'BFP_DAGUPAN');
});


test('wrapped Firebase password-policy errors return actionable validation errors', async () => {
  const s = await responderSetup();
  s.auth.createUser = async () => { throw Object.assign(new Error('Missing password requirements: [Password must contain an upper case character] Raw server response: PASSWORD_DOES_NOT_MEET_REQUIREMENTS'), { code: 'auth/internal-error' }); };
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', s.input), error => {
    assert.equal(error.status, 400);
    assert.match(error.message, /upper case character/);
    assert.equal(error.message.includes('Raw server response'), false);
    return true;
  });
  assert.equal(s.accounts.size, 0);
  assert.equal(s.city().agency.BFP.responders, undefined);
});

test('agency admins get only their own agency responders live locations', async () => {
  const s = await responderSetup();
  s.city().responder_locations = {
    fireResponder: { agencyId: 'BFP', teamId: 'fireTeam', latitude: 17.41, longitude: 121.44, updatedAt: 1000 },
    policeResponder: { agencyId: 'PNP', teamId: 'policeTeam', latitude: 17.42, longitude: 121.45, updatedAt: 1000 },
  };
  const { data } = await s.service.agencyDispatchData('fireAdmin', 'server/City of Tabuk/responder_locations');
  assert.deepEqual(Object.keys(data), ['fireResponder']);
  delete s.city().responder_locations;
  assert.deepEqual((await s.service.agencyDispatchData('fireAdmin', 'server/City of Tabuk/responder_locations')).data, {});
});

test('agency admins dispatch through the backend with agency boundaries and atomic history', async () => {
  const s = await responderSetup();
  s.city().incidents = { fire: { leadAgencyId: 'BFP', status: 'VERIFIED', version: 1, acknowledgedByAgencyId: 'BFP', acknowledgedAt: 900 }, police: { leadAgencyId: 'PNP', status: 'VERIFIED', version: 1 } };
  s.setTeams({ fireTeam: { agencyId: 'BFP', active: true, status: 'AVAILABLE' }, policeTeam: { agencyId: 'PNP', active: true, status: 'AVAILABLE' } });
  s.city().responder_locations = { fireResponder: { agencyId: 'BFP', teamId: 'fireTeam', latitude: 17.4, longitude: 121.4, updatedAt: 1000 } };
  s.city().system_config = { dispatch: { locationFreshnessSeconds: 120 } };
  const snapshot = await s.service.agencyDispatchData('fireAdmin', 'incidents');
  assert.deepEqual(Object.keys(snapshot.data), ['fire', 'police']);
  s.city().incidents.police.acknowledgedAt = 900;
  s.city().incidents.police.acknowledgedByAgencyId = 'PNP';
  await s.service.agencyDispatchCommand('fireAdmin', { action: 'acknowledge', incidentId: 'police', agencyId: 'PNP' });
  assert.equal(s.city().incidents.police.agencyAcknowledgements.BFP.acknowledgedBy, 'fireAdmin');
  assert.equal(s.city().incidents.police.acknowledgedByAgencyId, 'PNP');
  assert.equal(s.city().incidents.police.acknowledgedAt, 900);
  const acknowledgedVersion = s.city().incidents.police.version;
  await s.service.agencyDispatchCommand('fireAdmin', { action: 'acknowledge', incidentId: 'police' });
  assert.equal(s.city().incidents.police.version, acknowledgedVersion);
  assert.deepEqual(Object.keys((await s.service.agencyDispatchData('fireAdmin', 'teams')).data), ['fireTeam']);
  await assert.rejects(s.service.agencyDispatchData('fireAdmin', 'agency_invitations'), /Unsupported/);
  await assert.rejects(s.service.agencyDispatchCommand('fireAdmin', { action: 'dispatch', incidentId: 'fire', teamId: 'policeTeam', expectedVersion: 1 }), /only from your agency/);
  s.city().incidents.police.recommendedAgencies = { BFP: true };
  await assert.rejects(s.service.agencyDispatchCommand('fireAdmin', { action: 'close', incidentId: 'police', expectedVersion: s.city().incidents.police.version, status: 'CANCELLED' }), /Only the lead agency/);
  s.user('fireAdmin').authProvisioned = false;
  await assert.rejects(s.service.agencyDispatchCommand('fireAdmin', { action: 'dispatch', incidentId: 'fire', teamId: 'fireTeam', expectedVersion: 1 }), /Active agency administrator/);
  s.user('fireAdmin').authProvisioned = true;
  s.city().incidents.fire.acknowledgedByAgencyId = 'PNP';
  await assert.rejects(s.service.agencyDispatchCommand('fireAdmin', { action: 'dispatch', incidentId: 'fire', teamId: 'fireTeam', expectedVersion: 1 }), /must acknowledge this incident before dispatching/);
  s.city().incidents.fire.acknowledgedByAgencyId = 'BFP';
  // An available team is dispatched even when its GPS location is stale.
  s.city().responder_locations.fireResponder.updatedAt = -200000;
  await s.service.agencyDispatchCommand('fireAdmin', { action: 'dispatch', incidentId: 'fire', teamId: 'fireTeam', expectedVersion: 1 });
  assert.equal(s.team('fireTeam').status, 'DISPATCHED');
  const assignment = Object.values(s.city().dispatch_assignments)[0];
  assert.equal(assignment.assignedBy, 'fireAdmin');
  assert.equal(s.city().incidents.fire.version, 2);
  assert.ok(Object.values(s.city().audit_logs).some(entry => entry.action === 'TEAM_DISPATCHED'));
  await assert.rejects(s.service.agencyDispatchCommand('fireAdmin', { action: 'close', incidentId: 'fire', expectedVersion: 1, status: 'RESOLVED' }), /Incident changed/);
  await s.service.agencyDispatchCommand('fireAdmin', { action: 'close', incidentId: 'fire', expectedVersion: 2, status: 'RESOLVED' });
  assert.equal(s.team('fireTeam').status, 'AVAILABLE');
  assert.equal(Object.values(s.city().dispatch_assignments)[0].status, 'COMPLETED');
  assert.equal(Object.values(s.city().notification_jobs)[0].status, 'CANCELLED');
  // B3: BFP acknowledged this PNP incident but dispatched none of its own teams, so it cannot resolve it.
  await assert.rejects(s.service.agencyDispatchCommand('fireAdmin', { action: 'close', incidentId: 'police', expectedVersion: s.city().incidents.police.version, status: 'RESOLVED' }), /must dispatch one of its own teams/);
  assert.equal(s.city().incidents.police.status, 'VERIFIED');
  s.city().dispatch_assignments.bfpPoliceAssignment = { incidentId: 'police', agencyId: 'BFP', teamId: 'fireTeam', status: 'PENDING_ACKNOWLEDGMENT', isSimulation: false };
  await s.service.agencyDispatchCommand('fireAdmin', { action: 'close', incidentId: 'police', expectedVersion: s.city().incidents.police.version, status: 'RESOLVED' });
  assert.equal((await s.service.dashboard('fireAdmin')).feed.police.status, 'RESOLVED');
  s.person('policeAdmin', { role: 'AGENCY_ADMIN', agencyId: 'PNP', active: true, authProvisioned: true });
  assert.equal((await s.service.agencyDispatchData('policeAdmin', 'incidents')).data.police.status, 'RESOLVED');
  assert.equal((await s.service.agencyDispatchData('fireAdmin', 'incidents')).data.police.status, 'RESOLVED');
  assert.equal(s.city().incidents.police.resolvedByAgencyId, 'BFP');
  assert.equal(s.city().incidents.police.closedByAgencyId, undefined);
  s.city().incidents.unacknowledged = { leadAgencyId: 'BFP', status: 'RECEIVED', version: 1 };
  await assert.rejects(s.service.agencyDispatchCommand('fireAdmin', { action: 'close', incidentId: 'unacknowledged', expectedVersion: 1, status: 'RESOLVED' }), /must dispatch one of its own teams/);
  s.city().agency.BFP.profile.active = false;
  await assert.rejects(s.service.agencyDispatchData('fireAdmin', 'incidents'), /Active agency/);
});

test('agencies that responded to or had a team dispatched to an incident can file its response report', async () => {
  const s = await responderSetup();
  const report = { TIME_CALL: '08:00', TIME_ARRIVAL: '08:10', DATE: '2026-11-10', NAME_OF_CALLER: 'Caller', CONCERN: 'Rescue', SCENE_LOCATION: 'Bulanao', AMBULANCE: 'Unit 1', CASUALTY: 0, TEAM: 'Team', TAG: '', patients: [] };
  s.city().incidents ||= {}; s.city().dispatch_assignments ||= {};
  s.city().incidents.shared = { type: 'MEDICAL', leadAgencyId: 'BFP', createdAt: 100, description: 'Shared response' };
  await assert.rejects(s.service.submitResponseReport('policeAdmin', { ...report, incidentId: 'shared' }), /outside your agency/);

  s.city().incidents.shared.agencyAcknowledgements = { PNP: { agencyId: 'PNP', acknowledgedAt: 200 } };
  const responded = await s.service.submitResponseReport('policeAdmin', { ...report, incidentId: 'shared' });
  assert.equal(s.reports()[responded.id].incidentId, 'shared');

  s.city().incidents.dispatched = { type: 'FIRE', leadAgencyId: 'BFP', createdAt: 100 };
  s.setTeams({ pnpRescue: { agencyId: 'PNP', active: true, status: 'DISPATCHED' } });
  s.city().dispatch_assignments.commandDispatch = { incidentId: 'dispatched', teamId: 'pnpRescue', status: 'ARRIVED' };
  const dispatched = await s.service.submitResponseReport('policeAdmin', { ...report, incidentId: 'dispatched' });
  assert.equal(s.reports()[dispatched.id].agencyId, 'PNP');
  assert.ok((await s.service.responseReportData('policeAdmin')).incidents.dispatched);

  s.city().dispatch_assignments.commandDispatch.isSimulation = true;
  await assert.rejects(s.service.submitResponseReport('policeAdmin', { ...report, incidentId: 'dispatched' }), /outside your agency/);
});

test('response reports keep scene coordinates, or take the linked incident pin when none are sent', async () => {
  const s = await responderSetup();
  const report = { TIME_CALL: '08:00', TIME_ARRIVAL: '08:10', DATE: '2026-11-10', NAME_OF_CALLER: 'Caller', CONCERN: 'Rescue', SCENE_LOCATION: 'Bulanao', AMBULANCE: 'Unit 1', CASUALTY: 0, TEAM: 'Team', TAG: '', patients: [], emergencyType: 'RESCUE' };
  await assert.rejects(s.service.submitResponseReport('fireAdmin', { ...report, SCENE_LATITUDE: 17.41 }), /both the scene latitude and longitude/);
  await assert.rejects(s.service.submitResponseReport('fireAdmin', { ...report, SCENE_LATITUDE: 51.5, SCENE_LONGITUDE: 121.44 }), /in the Philippines/);
  await assert.rejects(s.service.submitResponseReport('fireAdmin', { ...report, SCENE_LATITUDE: '17.41', SCENE_LONGITUDE: '121.44' }), /in the Philippines/);

  const typed = await s.service.submitResponseReport('fireAdmin', { ...report, SCENE_LATITUDE: 17.41234567, SCENE_LONGITUDE: 121.4441111 });
  const saved = s.reports()[typed.id];
  assert.equal(saved.SCENE_LATITUDE, 17.412346); assert.equal(saved.SCENE_LONGITUDE, 121.444111);

  const none = await s.service.submitResponseReport('fireAdmin', { ...report, SCENE_LATITUDE: '', SCENE_LONGITUDE: null });
  assert.equal(s.reports()[none.id].SCENE_LATITUDE, undefined);

  s.city().incidents ||= {};
  s.city().incidents.pinned = { type: 'FIRE', leadAgencyId: 'BFP', createdAt: 100, location: { latitude: 17.45, longitude: 121.46, address: 'Bulanao' } };
  const fromIncident = await s.service.submitResponseReport('fireAdmin', { ...report, incidentId: 'pinned' });
  const linked = s.reports()[fromIncident.id];
  assert.equal(linked.SCENE_LATITUDE, 17.45); assert.equal(linked.SCENE_LONGITUDE, 121.46);
  const moved = await s.service.submitResponseReport('fireAdmin', { ...report, incidentId: 'pinned', SCENE_LATITUDE: 17.46, SCENE_LONGITUDE: 121.47 });
  assert.equal(s.reports()[moved.id].SCENE_LATITUDE, 17.46);
});

test('agency involvement also follows staff acknowledgements, events and teams of other agencies', async () => {
  const s = await responderSetup();
  const report = { TIME_CALL: '08:00', TIME_ARRIVAL: '08:10', DATE: '2026-11-10', NAME_OF_CALLER: 'Caller', CONCERN: 'Rescue', SCENE_LOCATION: 'Bulanao', AMBULANCE: 'Unit 1', CASUALTY: 0, TEAM: 'Team', TAG: '', patients: [] };
  s.city().incidents ||= {}; s.city().dispatch_assignments ||= {};
  s.person('pnpOperator', { role: 'AGENCY_ADMIN', agencyId: 'PNP', active: true });
  s.city().incidents.ackByUser = { type: 'FIRE', leadAgencyId: 'BFP', createdAt: 100, acknowledgedBy: 'pnpOperator' };
  assert.ok(await s.service.submitResponseReport('policeAdmin', { ...report, incidentId: 'ackByUser' }));
  s.city().incidents.ackEvent = { type: 'FIRE', leadAgencyId: 'BFP', createdAt: 100 };
  await assert.rejects(s.service.submitResponseReport('policeAdmin', { ...report, incidentId: 'ackEvent' }), /outside your agency/);
  s.city().incident_events = { ackEvent: { e1: { type: 'INCIDENT_ACKNOWLEDGED', actorId: 'pnpOperator', timestamp: 200 } } };
  assert.ok(await s.service.submitResponseReport('policeAdmin', { ...report, incidentId: 'ackEvent' }));
  s.city().incidents.cityTeam = { type: 'FIRE', leadAgencyId: 'BFP', createdAt: 100 };
  s.setTeams({ PNP_TEAM_X: { agencyId: 'PNP' } });
  s.city().dispatch_assignments.cityTeamDispatch = { incidentId: 'cityTeam', teamId: 'PNP_TEAM_X', status: 'ARRIVED' };
  assert.ok(await s.service.submitResponseReport('policeAdmin', { ...report, incidentId: 'cityTeam' }));
});

test('agency member lists show names and emails from user profiles', async () => {
  const s = await responderSetup();
  s.person('fieldResponder', { role: 'RESPONDER', active: true, status: 'PENDING_AUTH_VERIFICATION', agencyId: 'BFP', displayName: 'Field Responder', email: 'field@example.com' });
  const member = (await s.service.list('fireAdmin')).agencies[0].members.fieldResponder;
  assert.equal(member.displayName, 'Field Responder');
  assert.equal(member.email, 'field@example.com');
  assert.equal(member.role, 'RESPONDER');
});

test('responder registration stores personal details and agency admins can update them', async () => {
  const s = await responderSetup();
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', { ...s.input, phoneNumber: '' }), /phone number/);
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', { ...s.input, phoneNumber: '12345' }), /Philippine mobile/);
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', { ...s.input, birthdate: '2099-01-01' }), /16 to 100/);
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', { ...s.input, sex: 'OTHER' }), /Invalid sex/);
  const result = await s.service.createResponder('fireAdmin', 'BFP', { ...s.input, residentialAddress: 'Bulanao, Tabuk City', birthdate: '1990-05-01', sex: 'FEMALE', emergencyContactName: 'Maria Cruz', emergencyContactPhone: '+639181234567' });
  const saved = s.user(result.uid);
  assert.equal(saved.phoneNumber, '09171234567');
  assert.equal(saved.residentialAddress, 'Bulanao, Tabuk City');
  assert.equal(saved.birthdate, '1990-05-01');
  assert.equal(saved.sex, 'FEMALE');
  assert.equal(saved.emergencyContactPhone, '09181234567');
  assert.equal(s.user(result.uid).phoneNumber, '09171234567');

  await s.service.updateResponderProfile('fireAdmin', 'BFP', result.uid, { phoneNumber: '09991234567', residentialAddress: 'Dagupan', birthdate: '', sex: '', emergencyContactName: '', emergencyContactPhone: '' });
  assert.equal(s.user(result.uid).phoneNumber, '09991234567');
  assert.equal(s.user(result.uid).residentialAddress, 'Dagupan');
  assert.equal(s.user(result.uid).email, 'fire@example.com');
  assert.equal(s.user(result.uid).residentialAddress, 'Dagupan');
  await assert.rejects(s.service.updateResponderProfile('policeAdmin', 'BFP', result.uid, { phoneNumber: '09991234567' }), /denied/);
  await assert.rejects(s.service.updateResponderProfile('fireAdmin', 'BFP', 'fireAdmin', { phoneNumber: '09991234567' }), /does not belong/);
  await assert.rejects(s.service.updateResponderProfile('fireAdmin', 'BFP', result.uid, { phoneNumber: '' }), /phone number/);
});

test('agency admins can register responders into a team and move or remove them', async () => {
  const s = await responderSetup();
  s.city().agency.BFP.teams = { team1: { name: 'Team 1', stationId: 'fireStation', active: true }, team2: { name: 'Team 2', active: true } };
  const created = await s.service.createResponder('fireAdmin', 'BFP', { ...s.input, teamId: 'team1' });
  assert.equal(s.user(created.uid).teamId, 'team1');
  assert.equal(s.user(created.uid).stationId, 'fireStation');
  assert.equal(s.user(created.uid).teamId, 'team1');
  const shown = (await s.service.dashboard('fireAdmin')).agency;
  assert.equal(shown.members[created.uid].role, 'RESPONDER');
  assert.equal(shown.members[created.uid].teamId, 'team1');
  assert.equal(shown.members[created.uid].displayName, 'Fire Responder');
  assert.equal(shown.teams.team1.name, 'Team 1');
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', { ...s.input, email: 'other@example.com', teamId: 'ghost' }), /Team does not belong/);

  await s.service.assignResponderTeam('fireAdmin', 'BFP', created.uid, { teamId: 'team2' });
  assert.equal(s.user(created.uid).teamId, 'team2');
  assert.equal(s.user(created.uid).teamId, 'team2');
  await assert.rejects(s.service.assignResponderTeam('fireAdmin', 'BFP', created.uid, { teamId: 'ghost' }), /Team does not belong/);
  await assert.rejects(s.service.assignResponderTeam('policeAdmin', 'BFP', created.uid, { teamId: 'team2' }), /denied/);

  await s.service.assignResponderTeam('fireAdmin', 'BFP', created.uid, { teamId: null });
  assert.equal(s.user(created.uid).teamId, null);
  assert.equal(s.user(created.uid).teamId, null);
});

test('agency revision marker is returned to agency admins and refused to unknown accounts', async () => {
  const s = await responderSetup();
  s.city().data_revision = 7;
  assert.deepEqual(await s.service.revision('fireAdmin'), { revision: 7 });
  await assert.rejects(s.service.revision('unknownUser'), /permission/);
});

test('responder deletion needs the typed email plus delete, stays inside the agency, and keeps the name for history', async () => {
  const s = await responderSetup();
  const created = await s.service.createResponder('fireAdmin', 'BFP', { ...s.input });
  await assert.rejects(s.service.deleteResponder('fireAdmin', 'BFP', created.uid, { confirmation: 'fire@example.com' }), /followed by "delete"/);
  await assert.rejects(s.service.deleteResponder('policeAdmin', 'BFP', created.uid, { confirmation: 'fire@example.comdelete' }), /denied/);
  await assert.rejects(s.service.deleteResponder('fireAdmin', 'BFP', 'fireAdmin', { confirmation: 'fire@example.comdelete' }), /own account/);
  await s.service.deleteResponder('fireAdmin', 'BFP', created.uid, { confirmation: 'fire@example.comdelete' });
  assert.equal(s.user(created.uid).active, false);
  assert.equal(s.user(created.uid).email, undefined);
  assert.equal(s.user(created.uid).displayName, 'Fire Responder');
  assert.ok(s.user(created.uid).deletedAt);
  assert.equal((await s.service.list('fireAdmin')).agencies[0].members[created.uid], undefined);
  assert.equal(s.accounts.has(created.uid), false);
  assert.ok(Object.values(s.city().audit_logs).some(entry => entry.action === 'RESPONDER_DELETED' && entry.targetUid === created.uid));
});

test('advisories: drafts stay private, publishing copies to public_advisories, agencies stay in scope', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  const draft = { title: 'Heavy rain warning', category: 'WARNING', severity: 'HIGH', agencyId: 'BFP', shortDescription: 'Rain expected.', fullMessage: 'Stay indoors.', actions: ['Avoid rivers.', ' '] };

  await assert.rejects(s.service.saveAdvisory('fireAdmin', { ...draft, title: '' }), /advisory title/);
  await assert.rejects(s.service.saveAdvisory('fireAdmin', { ...draft, agencyId: 'PNP' }), /own agency/);
  await assert.rejects(s.service.saveAdvisory('fireAdmin', { ...draft, area: 'Barangay X' }), /citywide or a specific/);
  const { id } = await s.service.saveAdvisory('fireAdmin', draft);
  const saved = s.city().advisories[id];
  assert.equal(saved.status, 'DRAFT'); assert.deepEqual(saved.actions, ['Avoid rivers.']); assert.equal(saved.agencyName, s.city().agency.BFP.profile.name);
  assert.equal(s.city().public_advisories, undefined);

  assert.ok((await s.service.listAdvisories('fireAdmin')).advisories[id]);
  assert.equal((await s.service.listAdvisories('policeAdmin')).advisories[id], undefined);
  assert.deepEqual((await s.service.listAdvisories('fireAdmin')).issuers.map(item => item.id), ['BFP']);
  assert.ok((await s.service.listAdvisories('command')).issuers.some(item => item.id === 'COMMAND_CENTER'));
  await assert.rejects(s.service.publishAdvisory('policeAdmin', id), /not found/);

  await s.service.saveAdvisory('fireAdmin', { ...draft, id, fullMessage: '' });
  await assert.rejects(s.service.publishAdvisory('fireAdmin', id), /full message/);
  await s.service.saveAdvisory('fireAdmin', { ...draft, id });
  await s.service.publishAdvisory('fireAdmin', id);
  assert.equal(s.city().advisories[id].status, 'PUBLISHED');
  const published = s.city().public_advisories[id];
  assert.equal(published.title, 'Heavy rain warning'); assert.equal(published.createdBy, undefined); assert.ok(published.issuedAt);
  // Published advisories can be edited; the citizen copy updates with publishing checks.
  await assert.rejects(s.service.saveAdvisory('fireAdmin', { ...draft, id, fullMessage: '' }), /full message/);
  assert.equal(s.city().public_advisories[id].fullMessage, 'Stay indoors.');
  const edited = await s.service.saveAdvisory('fireAdmin', { ...draft, id, title: 'Heavy rain warning (updated)' });
  assert.match(edited.message, /Citizens see the change/);
  assert.equal(s.city().advisories[id].status, 'PUBLISHED');
  assert.equal(s.city().public_advisories[id].title, 'Heavy rain warning (updated)');
  assert.equal(s.city().public_advisories[id].issuedAt, published.issuedAt);
  await assert.rejects(s.service.deleteAdvisory('fireAdmin', id), /Only drafts/);
  await assert.rejects(s.service.unarchiveAdvisory('fireAdmin', id), /Only archived/);

  await s.service.archiveAdvisory('command', id);
  assert.equal(s.city().advisories[id].status, 'ARCHIVED');
  assert.equal(s.city().public_advisories[id], undefined);
  await assert.rejects(s.service.saveAdvisory('fireAdmin', { ...draft, id }), /Unarchive/);

  // Unarchiving returns it to a draft; it stays out of the citizen app until republished.
  await assert.rejects(s.service.unarchiveAdvisory('policeAdmin', id), /not found/);
  await s.service.unarchiveAdvisory('fireAdmin', id);
  assert.equal(s.city().advisories[id].status, 'DRAFT');
  assert.equal(s.city().public_advisories[id], undefined);
  await s.service.publishAdvisory('fireAdmin', id);
  assert.equal(s.city().public_advisories[id].title, 'Heavy rain warning (updated)');
  assert.ok(Object.values(s.city().audit_logs).some(log => log.action === 'ADVISORY_UNARCHIVED' && log.resourceId === id));
  assert.ok(Object.values(s.city().audit_logs).some(log => log.action === 'ADVISORY_PUBLISHED' && log.resourceId === id));

  const other = await s.service.saveAdvisory('command', { title: 'Expired', agencyId: 'COMMAND_CENTER', shortDescription: 'x', fullMessage: 'y', actions: ['z'], expiresAt: 1 });
  await assert.rejects(s.service.publishAdvisory('command', other.id), /already passed/);
  await s.service.deleteAdvisory('command', other.id);
  assert.equal(s.city().advisories[other.id], undefined);
});

test('hazard zones: polygon outline, drafts stay private, publishing copies to public_hazard_zones, agencies stay in scope', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  const boundary = [{ latitude: 17.41, longitude: 121.44 }, { latitude: 17.42, longitude: 121.44 }, { latitude: 17.42, longitude: 121.45 }];
  const draft = { name: 'Chico River bank, Purok 3', hazardType: 'FLOOD', riskLevel: 'HIGH', agencyId: 'BFP', description: 'Floods in heavy rain.', boundary };

  await assert.rejects(s.service.saveHazardZone('fireAdmin', { ...draft, name: ' ' }), /zone name/);
  await assert.rejects(s.service.saveHazardZone('fireAdmin', { ...draft, agencyId: 'PNP' }), /own agency/);
  await assert.rejects(s.service.saveHazardZone('fireAdmin', { ...draft, hazardType: 'VOLCANO' }), /hazard type/);
  await assert.rejects(s.service.saveHazardZone('fireAdmin', { ...draft, riskLevel: 'EXTREME' }), /risk level/);
  await assert.rejects(s.service.saveHazardZone('fireAdmin', { ...draft, boundary: [...boundary, { latitude: 51.5, longitude: 0 }] }), /on the map/);
  await assert.rejects(s.service.saveHazardZone('fireAdmin', { ...draft, boundary: boundary.map(point => ({ ...point, latitude: 17.41 })) }), /no area/);
  await assert.rejects(s.service.saveHazardZone('fireAdmin', { ...draft, boundary: Array.from({ length: 201 }, () => boundary[0]) }), /at most 200/);

  // Drafts may have an unfinished outline; publishing needs at least 3 points.
  const { id } = await s.service.saveHazardZone('fireAdmin', { ...draft, boundary: boundary.slice(0, 2) });
  assert.equal(s.city().hazard_zones[id].status, 'DRAFT');
  assert.equal(s.city().hazard_zones[id].agencyName, s.city().agency.BFP.profile.name);
  assert.equal(s.city().public_hazard_zones, undefined);
  await assert.rejects(s.service.publishHazardZone('fireAdmin', id), /at least 3 points/);

  assert.ok((await s.service.listHazardZones('fireAdmin')).hazardZones[id]);
  assert.equal((await s.service.listHazardZones('policeAdmin')).hazardZones[id], undefined);
  assert.ok((await s.service.listHazardZones('command')).issuers.some(item => item.id === 'COMMAND_CENTER'));
  await assert.rejects(s.service.publishHazardZone('policeAdmin', id), /not found/);

  // A closing point that repeats the first corner is dropped.
  await s.service.saveHazardZone('fireAdmin', { ...draft, id, boundary: [...boundary, boundary[0]] });
  assert.equal(s.city().hazard_zones[id].boundary.length, 3);
  await s.service.publishHazardZone('fireAdmin', id);
  const published = s.city().public_hazard_zones[id];
  assert.equal(published.name, draft.name); assert.equal(published.riskLevel, 'HIGH'); assert.equal(published.boundary.length, 3);
  assert.equal(published.createdBy, undefined); assert.equal(published.status, undefined); assert.ok(published.publishedAt);

  // Live zones can be edited with the publishing checks; the citizen copy follows.
  await assert.rejects(s.service.saveHazardZone('fireAdmin', { ...draft, id, boundary: [] }), /at least 3 points/);
  const edited = await s.service.saveHazardZone('fireAdmin', { ...draft, id, riskLevel: 'MODERATE' });
  assert.match(edited.message, /Citizens see the change/);
  assert.equal(s.city().hazard_zones[id].status, 'PUBLISHED');
  assert.equal(s.city().public_hazard_zones[id].riskLevel, 'MODERATE');
  assert.equal(s.city().public_hazard_zones[id].publishedAt, published.publishedAt);
  await assert.rejects(s.service.deleteHazardZone('fireAdmin', id), /Only drafts/);

  await s.service.archiveHazardZone('command', id);
  assert.equal(s.city().hazard_zones[id].status, 'ARCHIVED');
  assert.equal(s.city().public_hazard_zones[id], undefined);
  await assert.rejects(s.service.saveHazardZone('fireAdmin', { ...draft, id }), /Unarchive/);
  await s.service.unarchiveHazardZone('fireAdmin', id);
  assert.equal(s.city().hazard_zones[id].status, 'DRAFT');
  assert.equal(s.city().public_hazard_zones[id], undefined);
  await s.service.deleteHazardZone('fireAdmin', id);
  assert.equal(s.city().hazard_zones[id], undefined);
  for (const action of ['HAZARD_ZONE_PUBLISHED', 'HAZARD_ZONE_ARCHIVED', 'HAZARD_ZONE_DRAFT_DELETED']) {
    assert.ok(Object.values(s.city().audit_logs).some(log => log.action === action && log.resourceId === id));
  }
});

test('staff emergencies: created from a map click in the citizen incident shape, by allowed roles only', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true, displayName: 'Ops Desk' });
  s.person('responder', { role: 'RESPONDER', agencyId: 'BFP', active: true });
  const click = { type: 'FIRE', latitude: 17.41234567, longitude: 121.4441111 };

  await assert.rejects(s.service.createStaffIncident('responder', click), /administrator access/);
  await assert.rejects(s.service.createStaffIncident('command', { ...click, type: 'FLOOD' }), /type of emergency/);
  await assert.rejects(s.service.createStaffIncident('command', { ...click, latitude: 51.5 }), /Click the map/);
  await assert.rejects(s.service.createStaffIncident('command', { ...click, reporterPhone: 'call me' }), /phone number/);

  s.city().agency.BFP.profile.emergencyTypes = ['FIRE'];
  s.city().agency.BFP.stations.fireStation = { name: 'Fire station', latitude: 17.4125, longitude: 121.4440 };
  s.city().agency.BFP.teams = { fireTeam: { active: true, status: 'AVAILABLE', stationId: 'fireStation' } };
  const fromCommand = await s.service.createStaffIncident('command', { ...click, description: '  Smoke from a house ', reporterName: ' Juan ', reporterPhone: '0917 123 4567' });
  const incident = s.city().incidents[fromCommand.id];
  assert.equal(incident.status, 'RECEIVED'); assert.equal(incident.priority, 'HIGH'); assert.equal(incident.isSimulation, false);
  assert.equal(incident.leadAgencyId, 'BFP');
  assert.deepEqual(incident.recommendedAgencies, { BFP: true });
  assert.equal(incident.recommendedStations.BFP, 'fireStation');
  assert.equal(incident.owner, 'BFP');
  assert.equal(incident.routingMethod, 'NEAREST_STATION');
  assert.equal(incident.location.latitude, 17.412346); assert.equal(incident.location.longitude, 121.444111);
  assert.equal(incident.description, 'Smoke from a house');
  assert.equal(incident.reporterName, 'Juan'); assert.equal(incident.reporterPhone, '0917 123 4567');
  assert.equal(incident.createdBy, 'command'); assert.equal(incident.creationSource, 'STAFF_MAP');
  assert.equal(Object.values(s.city().incident_events[fromCommand.id])[0].type, 'INCIDENT_CREATED');
  assert.ok(Object.values(s.city().audit_logs).some(log => log.action === 'INCIDENT_CREATED_BY_STAFF' && log.resourceId === fromCommand.id));

  assert.equal(incident.location.address, 'Pinned on map (17.41235, 121.44411)');
  await assert.rejects(s.service.createStaffIncident('command', { ...click, barangay: { name: 'Elsewhere', pcode: 'PH0000000001' } }), /Invalid barangay/);
  const withBarangay = await s.service.createStaffIncident('command', { ...click, barangay: { name: ' Bulanao ', pcode: 'PH1403213009' } });
  const located = s.city().incidents[withBarangay.id].location;
  assert.equal(located.address, 'Brgy. Bulanao · pinned on map (17.41235, 121.44411)');
  assert.equal(located.barangay, 'Bulanao'); assert.equal(located.barangayCode, 'PH1403213009');

  const fromAgency = await s.service.createStaffIncident('policeAdmin', { type: 'POLICE', latitude: 17.4, longitude: 121.45 });
  const agencyIncident = s.city().incidents[fromAgency.id];
  assert.equal(agencyIncident.leadAgencyId, 'PNP'); assert.equal(agencyIncident.recommendedAgencies.PNP, true);
  assert.equal(agencyIncident.description, ''); assert.equal(agencyIncident.reporterName, undefined);
  assert.equal(agencyIncident.intakeChannel, undefined); assert.equal(agencyIncident.callReceivedAt, undefined);
});

test('staff emergencies: a logged phone call keeps its priority, landmark and call time', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true, displayName: 'Ops Desk' });
  const call = { type: 'FIRE', latitude: 17.41234567, longitude: 121.4441111, intakeChannel: 'PHONE_CALL', priority: 'CRITICAL', callReceivedAt: 400, landmark: '  near the public market ' };

  await assert.rejects(s.service.createStaffIncident('command', { ...call, priority: 'URGENT' }), /Choose a priority/);
  await assert.rejects(s.service.createStaffIncident('command', { ...call, intakeChannel: 'RADIO' }), /intake channel/);
  await assert.rejects(s.service.createStaffIncident('command', { ...call, callReceivedAt: 1000 + 10 * 60 * 1000 }), /call came in/);
  await assert.rejects(s.service.createStaffIncident('command', { ...call, callReceivedAt: 1000 - 25 * 60 * 60 * 1000 }), /call came in/);
  await assert.rejects(s.service.createStaffIncident('command', { ...call, landmark: 'x'.repeat(201) }), /landmark/);

  const created = await s.service.createStaffIncident('command', { ...call, barangay: { name: 'Bulanao', pcode: 'PH1403213009' } });
  const incident = s.city().incidents[created.id];
  assert.equal(incident.priority, 'CRITICAL'); assert.equal(incident.intakeChannel, 'PHONE_CALL'); assert.equal(incident.callReceivedAt, 400);
  assert.equal(incident.creationSource, 'STAFF_MAP');
  assert.equal(incident.location.landmark, 'near the public market');
  assert.equal(incident.location.address, 'Brgy. Bulanao · near the public market (17.41235, 121.44411)');

  const noBarangay = await s.service.createStaffIncident('command', { ...call });
  assert.equal(s.city().incidents[noBarangay.id].location.address, 'near the public market (17.41235, 121.44411)');

  const text = await s.service.createStaffIncident('command', { ...call, intakeChannel: 'SMS' });
  assert.equal(s.city().incidents[text.id].intakeChannel, 'SMS');
});

test('advisory affected area: citywide or a map pin with radius and name', async () => {
  const s = await responderSetup();
  const draft = { title: 'Landslide', agencyId: 'BFP', shortDescription: 's', fullMessage: 'f', actions: ['a'] };
  const pin = { latitude: 17.41234567, longitude: 121.4441111, radiusMeters: 500, label: '  Brgy. Bulanao, near the creek ' };

  const citywide = await s.service.saveAdvisory('fireAdmin', { ...draft, location: pin });
  assert.equal(s.city().advisories[citywide.id].location, null);
  await assert.rejects(s.service.saveAdvisory('fireAdmin', { ...draft, area: 'SPECIFIC', location: { ...pin, latitude: 51.5 } }), /on the map/);
  await assert.rejects(s.service.saveAdvisory('fireAdmin', { ...draft, area: 'SPECIFIC', location: { ...pin, radiusMeters: 123 } }), /radius/);

  const { id } = await s.service.saveAdvisory('fireAdmin', { ...draft, area: 'SPECIFIC' });
  assert.equal(s.city().advisories[id].location, null);
  await assert.rejects(s.service.publishAdvisory('fireAdmin', id), /on the map/);
  await s.service.saveAdvisory('fireAdmin', { ...draft, id, area: 'SPECIFIC', location: { ...pin, label: '' } });
  await assert.rejects(s.service.publishAdvisory('fireAdmin', id), /affected area name/);
  await s.service.saveAdvisory('fireAdmin', { ...draft, id, area: 'SPECIFIC', location: pin });
  await s.service.publishAdvisory('fireAdmin', id);
  assert.deepEqual(s.city().public_advisories[id].location, { latitude: 17.412346, longitude: 121.444111, radiusMeters: 500, label: 'Brgy. Bulanao, near the creek' });
  assert.equal(s.city().public_advisories[id].area, 'SPECIFIC');
});

test('advisory cover images: validated, editable until archived, replaced cleanly and kept in the citizen copy', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]).toString('base64');
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]).toString('base64');
  const { id } = await s.service.saveAdvisory('fireAdmin', { title: 'Landslide warning', agencyId: 'BFP', shortDescription: 's', fullMessage: 'f', actions: ['a'] });

  await assert.rejects(s.service.uploadAdvisoryImage('fireAdmin', id, { contentType: 'image/gif', data: png }), /JPG, PNG or WebP/);
  await assert.rejects(s.service.uploadAdvisoryImage('fireAdmin', id, { contentType: 'image/jpeg', data: png }), /does not match/);
  await assert.rejects(s.service.uploadAdvisoryImage('fireAdmin', id, { contentType: 'image/png', data: 'A'.repeat(4.3 * 1024 * 1024) }), /3 MB/);
  await assert.rejects(s.service.uploadAdvisoryImage('policeAdmin', id, { contentType: 'image/png', data: png }), /not found/);

  const first = await s.service.uploadAdvisoryImage('fireAdmin', id, { contentType: 'image/png', data: png });
  const firstPath = s.city().advisories[id].image.path;
  assert.equal(first.imageUrl, `https://files.test/${firstPath}`);
  assert.ok(s.stored.has(firstPath));
  s.tick();
  await s.service.uploadAdvisoryImage('fireAdmin', id, { contentType: 'image/jpeg', data: jpg });
  const secondPath = s.city().advisories[id].image.path;
  assert.notEqual(secondPath, firstPath); assert.equal(s.stored.has(firstPath), false); assert.ok(secondPath.endsWith('.jpg'));

  await s.service.saveAdvisory('fireAdmin', { id, title: 'Landslide warning (updated)', agencyId: 'BFP', shortDescription: 's', fullMessage: 'f', actions: ['a'] });
  assert.equal(s.city().advisories[id].image.path, secondPath);
  await s.service.publishAdvisory('fireAdmin', id);
  assert.equal(s.city().public_advisories[id].imageUrl, `https://files.test/${secondPath}`);
  assert.equal(s.city().public_advisories[id].image, undefined);
  // A published advisory's image can change; the citizen copy follows.
  s.tick();
  await s.service.uploadAdvisoryImage('fireAdmin', id, { contentType: 'image/png', data: png });
  const livePath = s.city().advisories[id].image.path;
  assert.equal(s.city().public_advisories[id].imageUrl, `https://files.test/${livePath}`);
  assert.equal(s.stored.has(secondPath), false);
  await s.service.removeAdvisoryImage('fireAdmin', id);
  assert.equal(s.city().public_advisories[id].imageUrl ?? null, null);
  await s.service.archiveAdvisory('fireAdmin', id);
  await assert.rejects(s.service.uploadAdvisoryImage('fireAdmin', id, { contentType: 'image/png', data: png }), /drafts and published/);
  await assert.rejects(s.service.removeAdvisoryImage('fireAdmin', id), /drafts and published/);

  const other = await s.service.saveAdvisory('command', { title: 'Temp', agencyId: 'COMMAND_CENTER' });
  await s.service.uploadAdvisoryImage('command', other.id, { contentType: 'image/png', data: png });
  const otherPath = s.city().advisories[other.id].image.path;
  await s.service.removeAdvisoryImage('command', other.id);
  assert.equal(s.city().advisories[other.id].image, null); assert.equal(s.stored.has(otherPath), false);
  await s.service.uploadAdvisoryImage('command', other.id, { contentType: 'image/png', data: png });
  const finalPath = s.city().advisories[other.id].image.path;
  await s.service.deleteAdvisory('command', other.id);
  assert.equal(s.stored.has(finalPath), false);
});

test('an agency that is not recommended can dispatch its own team once it has acknowledged the incident', async () => {
  const s = await responderSetup();
  s.city().incidents = { other: { status: 'VERIFIED', version: 1, leadAgencyId: 'PNP', recommendedAgencies: { PNP: true } } };
  s.setTeams({ fireTeam: { agencyId: 'BFP', name: 'Fire team', stationId: 'fireStation', status: 'AVAILABLE', active: true } });
  await assert.rejects(s.service.agencyDispatchCommand('fireAdmin', { action: 'dispatch', incidentId: 'other', teamId: 'fireTeam', expectedVersion: 1 }), /must acknowledge/);
  await s.service.agencyDispatchCommand('fireAdmin', { action: 'acknowledge', incidentId: 'other' });
  await s.service.agencyDispatchCommand('fireAdmin', { action: 'dispatch', incidentId: 'other', teamId: 'fireTeam', expectedVersion: s.city().incidents.other.version });
  assert.equal(s.team('fireTeam').status, 'DISPATCHED');
});

test('the monthly summary counts road crashes by month, type, casualties, severity, licence and barangay', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  s.city().agency.BFP.response_reports = {
    r1: { status: 'APPROVED', agencyId: 'BFP', DATE: '2026-08-05', TIME_CALL: '12:40', emergencyType: 'ROAD_ACCIDENT', VEHICLE_TYPE: 'MOTORCYCLE', CRASH_TYPE: 'SELF_ACCIDENT', SCENE_LOCATION: 'Brgy. Magsaysay, National Road, Tabuk City', patients: [{ PATIENT_GENDER_spinner: 'Male', VICTIM_ROLE: 'DRIVER', LICENSED: 'UNLICENSED', SEVERITY: 'CRITICAL' }] },
    r2: { status: 'APPROVED', agencyId: 'BFP', DATE: '2026-08-20', TIME_CALL: '18:10', emergencyType: 'ROAD_ACCIDENT', VEHICLE_TYPE: 'MOTORCYCLE', CRASH_TYPE: 'COLLISION', SCENE_LOCATION: 'Brgy. Casigayan, Tabuk City', patients: [{ PATIENT_GENDER_spinner: 'Male', VICTIM_ROLE: 'DRIVER', LICENSED: 'UNLICENSED', SEVERITY: 'MODERATE' }] },
    r4: { status: 'RETURNED', agencyId: 'BFP', DATE: '2026-08-22', TIME_CALL: '10:00', emergencyType: 'ROAD_ACCIDENT', patients: [{ PATIENT_GENDER_spinner: 'Female' }] },
  };
  s.city().agency.PNP.response_reports = {
    r3: { status: 'APPROVED', agencyId: 'PNP', DATE: '2026-08-21', TIME_CALL: '10:00', emergencyType: 'FIRE', patients: [] },
  };
  const summary = await s.service.responseSummary('command', { month: '2026-08', emergencyType: 'ROAD_ACCIDENT' });
  assert.equal(summary.totalIncidents, 2);
  assert.deepEqual(summary.byCrashType, { SELF_ACCIDENT: 1, COLLISION: 1, NOT_RECORDED: 0 });
  // Without a type the summary covers every incident type (the fire report counts too).
  assert.equal((await s.service.responseSummary('command', { month: '2026-08' })).totalIncidents, 3);
  assert.equal(summary.byVehicleType.MOTORCYCLE, 2);
  assert.deepEqual(summary.casualties, { total: 2, male: 2, female: 0, unknown: 0 });
  assert.equal(summary.bySeverity.CRITICAL, 1);
  assert.equal(summary.bySeverity.MODERATE, 1);
  assert.equal(summary.byLicence.UNLICENSED, 2);
  assert.equal(summary.byVictimRole.DRIVER, 2);
  assert.deepEqual(summary.peakWindow, { from: '12:00', to: '16:00', count: 1 });
  assert.deepEqual(summary.byBarangay, [{ name: 'Casigayan', count: 1 }, { name: 'Magsaysay', count: 1 }]);
  // Agency administrators see their own agency's reports only; responders see no summary.
  assert.equal((await s.service.responseSummary('fireAdmin', { month: '2026-08' })).totalIncidents, 2);
  await assert.rejects(s.service.responseSummary('responder', { month: '2026-08' }), /staff account required|Administrator access/);
  await assert.rejects(s.service.responseSummary('command', { month: '2026-13' }), /Choose a month/);
});

// Station resources: vehicles, one vehicle per team, team leader and responder roles (docs/STATION_RESOURCES.md).
async function stationResourcesSetup() {
  const s = await responderSetup();
  const bfp = s.city().agency.BFP;
  bfp.stations.northStation = { name: 'North station' };
  bfp.teams = { engine1: { name: 'Engine 1', stationId: 'fireStation', active: true, status: 'AVAILABLE' }, engine2: { name: 'Engine 2', stationId: 'fireStation' } };
  const responder = (teamId, position) => ({ role: 'RESPONDER', active: true, agencyId: 'BFP', teamId, stationId: 'fireStation', position });
  s.people({ ...s.users(), ben: responder('engine1', 'FIREFIGHTER'), marvin: responder('engine1', 'DRIVER'), mark: responder(null, 'DRIVER') });
  return s;
}
const vehicle = (fields = {}) => ({ unitCode: 'E-1', type: 'FIRE_TRUCK', plateNumber: 'SJK 4821', crew: '6', equipment: '3,000 L', status: 'READY', stationId: 'fireStation', ...fields });

test('station vehicles: saved with their details, unique unit codes, own agency and active station only', async () => {
  const s = await stationResourcesSetup();
  const { id: e1 } = await s.service.saveVehicle('fireAdmin', 'BFP', vehicle());
  const saved = () => s.city().agency.BFP.vehicles[e1];
  assert.deepEqual({ ...saved(), createdAt: undefined, updatedAt: undefined }, { unitCode: 'E-1', type: 'FIRE_TRUCK', plateNumber: 'SJK 4821', crew: 6, equipment: '3,000 L',
    status: 'READY', backOn: null, stationId: 'fireStation', teamId: null, active: true, createdAt: undefined, updatedAt: undefined });
  assert.ok(Object.values(s.city().audit_logs).some(item => item.action === 'VEHICLE_SAVED' && item.resourceId === e1));
  await assert.rejects(s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ unitCode: 'e-1' })), /already uses call sign/);
  await assert.rejects(s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ unitCode: 'E-9', type: 'SPACESHIP' })), /vehicle type/);
  await assert.rejects(s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ unitCode: 'E-9', crew: '2.5' })), /whole number/);
  await assert.rejects(s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ unitCode: 'E-9', stationId: 'ghost' })), /Station does not belong/);
  await assert.rejects(s.service.saveVehicle('policeAdmin', 'BFP', vehicle({ unitCode: 'E-9' })), /denied/);
  await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ id: e1, status: 'UNDER_MAINTENANCE', backOn: '2026-12-04' }));
  assert.equal(saved().status, 'UNDER_MAINTENANCE'); assert.equal(saved().backOn, '2026-12-04');
  await assert.rejects(s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ id: e1, status: 'UNDER_MAINTENANCE', backOn: '2026-02-30' })), /return date/);
  await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ id: e1, status: 'READY', backOn: '2026-12-04' }));
  assert.equal(saved().backOn, null);
  // Vehicles come with the agency on the dashboard.
  assert.equal((await s.service.dashboard('fireAdmin')).agency.vehicles[e1].unitCode, 'E-1');
});

test('one vehicle per team: from the team station, not shared, kept while responding, moved with the team', async () => {
  const s = await stationResourcesSetup();
  const { id: e1 } = await s.service.saveVehicle('fireAdmin', 'BFP', vehicle());
  const { id: e2 } = await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ unitCode: 'E-2' }));
  const { id: north } = await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ unitCode: 'N-1', stationId: 'northStation' }));
  const bfp = () => s.city().agency.BFP;
  await s.service.assignTeamVehicle('fireAdmin', 'BFP', 'engine1', { vehicleId: e1 });
  assert.equal(bfp().teams.engine1.vehicleId, e1); assert.equal(bfp().vehicles[e1].teamId, 'engine1');
  assert.equal(s.team('engine1').vehicleId, e1); assert.equal(s.team('engine1').agencyId, 'BFP');
  // The maps draw the team's vehicle type when a responder's point has no marker; a type change reaches the copy too.
  assert.equal(s.team('engine1').vehicleType, 'FIRE_TRUCK');
  await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ id: e1, type: 'AMBULANCE' }));
  assert.equal(s.team('engine1').vehicleType, 'AMBULANCE');
  await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ id: e1, type: 'FIRE_TRUCK' }));
  assert.equal((await s.service.agencyDispatchData('fireAdmin', 'teams')).data.engine1.vehicleType, 'FIRE_TRUCK');
  await assert.rejects(s.service.assignTeamVehicle('fireAdmin', 'BFP', 'engine2', { vehicleId: e1 }), /used by Engine 1/);
  await assert.rejects(s.service.assignTeamVehicle('fireAdmin', 'BFP', 'engine2', { vehicleId: north }), /same station/);
  await assert.rejects(s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ id: e1, stationId: 'northStation' })), /Remove it from the team/);
  // Switching vehicles frees the old one.
  await s.service.assignTeamVehicle('fireAdmin', 'BFP', 'engine1', { vehicleId: e2 });
  assert.equal(bfp().vehicles[e1].teamId, null); assert.equal(bfp().vehicles[e2].teamId, 'engine1');
  s.city().dispatch_assignments = { busy: { incidentId: 'one', teamId: 'engine1', status: 'EN_ROUTE' } };
  await assert.rejects(s.service.assignTeamVehicle('fireAdmin', 'BFP', 'engine1', { vehicleId: e1 }), /active assignment/);
  await assert.rejects(s.service.removeVehicle('fireAdmin', 'BFP', e2), /active assignment/);
  // B40: its status is locked while responding, but other details can still be saved.
  await assert.rejects(s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ id: e2, unitCode: 'E-2', status: 'UNDER_MAINTENANCE', backOn: '2026-12-20' })), /changing the vehicle's status/);
  await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ id: e2, unitCode: 'E-2', plateNumber: 'SJK 4822' }));
  assert.equal(bfp().vehicles[e2].status, 'READY'); assert.equal(bfp().vehicles[e2].plateNumber, 'SJK 4822');
  s.city().dispatch_assignments.busy.status = 'COMPLETED';
  // Moving the team to another station takes its vehicle along.
  await s.service.saveResource('fireAdmin', 'BFP', 'teams', { id: 'engine1', name: 'Engine 1', stationId: 'northStation' });
  assert.equal(bfp().vehicles[e2].stationId, 'northStation'); assert.equal(bfp().teams.engine1.vehicleId, e2);
  // A station with vehicles can't be removed until they are moved or removed.
  await assert.rejects(s.service.deactivateStation('fireAdmin', 'BFP', 'northStation', { confirmation: 'North station' }), /vehicles/);
  await s.service.removeVehicle('fireAdmin', 'BFP', e2);
  assert.equal(bfp().vehicles[e2].active, false); assert.equal(bfp().teams.engine1.vehicleId, null); assert.equal(s.team('engine1').vehicleId, null);
  await assert.rejects(s.service.assignTeamVehicle('fireAdmin', 'BFP', 'engine1', { vehicleId: e2 }), /does not belong/);
  await assert.rejects(s.service.removeVehicle('fireAdmin', 'BFP', e2), /does not belong/);
  // A removed vehicle's unit code is free again.
  await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ unitCode: 'E-2' }));
});

test('team saves keep the agency team record, including new teams', async () => {
  const s = await stationResourcesSetup();
  s.setTeams({ engine1: { agencyId: 'BFP', name: 'Old name', status: 'DISPATCHED', active: true } });
  await s.service.saveResource('fireAdmin', 'BFP', 'teams', { id: 'engine1', name: 'Engine One', stationId: 'fireStation' });
  assert.equal(s.team('engine1').name, 'Engine One'); assert.equal(s.team('engine1').status, 'DISPATCHED'); assert.equal(s.team('engine1').active, true);
  await s.service.saveResource('fireAdmin', 'BFP', 'teams', { name: 'Medic 1', stationId: 'fireStation' });
  const [newId] = Object.entries(s.city().agency.BFP.teams).find(([, team]) => team.name === 'Medic 1');
  assert.deepEqual({ ...s.team(newId), updatedAt: undefined }, { agencyId: 'BFP', name: 'Medic 1', stationId: 'fireStation', vehicleType: null, updatedAt: undefined });
  s.setTeams({ foreign: { agencyId: 'PNP', name: 'Police team' } });
  await assert.rejects(s.service.saveResource('fireAdmin', 'BFP', 'teams', { id: 'foreign', name: 'Taken' }), /does not belong/);
  assert.equal(s.city().agency.PNP.teams.foreign.name, 'Police team'); assert.equal(s.city().agency.BFP.teams.foreign, undefined);
});

test('team leader is a responder on the team; leaving or deletion clears it; one driver per team', async () => {
  const s = await stationResourcesSetup();
  const bfp = () => s.city().agency.BFP;
  await s.service.setTeamLeader('fireAdmin', 'BFP', 'engine1', { leaderUid: 'ben' });
  assert.equal(bfp().teams.engine1.leaderUid, 'ben');
  await assert.rejects(s.service.setTeamLeader('fireAdmin', 'BFP', 'engine1', { leaderUid: 'mark' }), /on this team/);
  await assert.rejects(s.service.setTeamLeader('policeAdmin', 'BFP', 'engine1', { leaderUid: 'ben' }), /denied/);
  // A second driver can't join a team that has one.
  await assert.rejects(s.service.assignResponderTeam('fireAdmin', 'BFP', 'mark', { teamId: 'engine1' }), /already has a driver/);
  await assert.rejects(s.service.updateResponderProfile('fireAdmin', 'BFP', 'ben', { phoneNumber: '09171234567', position: 'DRIVER' }), /already has a driver/);
  await assert.rejects(s.service.updateResponderProfile('fireAdmin', 'BFP', 'ben', { phoneNumber: '09171234567', position: 'PILOT' }), /responder role/);
  await s.service.updateResponderProfile('fireAdmin', 'BFP', 'ben', { phoneNumber: '09171234567', position: 'EMT' });
  assert.equal(s.user('ben').position, 'EMT'); assert.equal(s.user('ben').position, 'EMT');
  // A profile save without a role keeps the saved one.
  await s.service.updateResponderProfile('fireAdmin', 'BFP', 'ben', { phoneNumber: '09171234567' });
  assert.equal(s.user('ben').position, 'EMT');
  await s.service.assignResponderTeam('fireAdmin', 'BFP', 'mark', { teamId: 'engine2' });
  await s.service.assignResponderTeam('fireAdmin', 'BFP', 'ben', { teamId: 'engine2' });
  assert.equal(bfp().teams.engine1.leaderUid, null);
  await s.service.setTeamLeader('fireAdmin', 'BFP', 'engine2', { leaderUid: 'mark' });
  s.user('mark').email = 'mark@example.com';
  await s.service.deleteResponder('fireAdmin', 'BFP', 'mark', { confirmation: 'mark@example.comdelete' });
  assert.equal(bfp().teams.engine2.leaderUid, null);
  await assert.rejects(s.service.createResponder('fireAdmin', 'BFP', { ...s.input, teamId: 'engine1', position: 'DRIVER' }), /already has a driver/);
  const created = await s.service.createResponder('fireAdmin', 'BFP', { ...s.input, teamId: 'engine2', position: 'RESCUER' });
  assert.equal(s.user(created.uid).position, 'RESCUER');
  assert.equal((await s.service.dashboard('fireAdmin')).agency.members[created.uid].position, 'RESCUER');
});

test('agency dashboard lists its teams live assignments with the incident they respond to', async () => {
  const s = await stationResourcesSetup();
  s.people({ ...s.users(), dispatcher: { displayName: 'Mara Bagano', role: 'COMMAND_ADMIN', active: true } });
  s.city().incidents = { grass: { title: 'Grass fire', type: 'FIRE', leadAgencyId: 'PNP', location: { barangay: 'Agbannawag' } } };
  s.city().dispatch_assignments = {
    live: { incidentId: 'grass', teamId: 'engine1', agencyId: 'BFP', status: 'EN_ROUTE', assignedAt: 500, acknowledgedAt: 560, assignedBy: 'dispatcher' },
    done: { incidentId: 'grass', teamId: 'engine2', agencyId: 'BFP', status: 'COMPLETED' },
    drill: { incidentId: 'grass', teamId: 'engine2', agencyId: 'BFP', status: 'EN_ROUTE', isSimulation: true },
    police: { incidentId: 'grass', teamId: 'other', agencyId: 'PNP', status: 'EN_ROUTE' },
  };
  assert.deepEqual((await s.service.dashboard('fireAdmin')).assignments, { live: { teamId: 'engine1', incidentId: 'grass', status: 'EN_ROUTE', assignedAt: 500, acknowledgedAt: 560, assignedByName: 'Mara Bagano',
    incidentTitle: 'Grass fire', incidentType: 'FIRE', incidentLeadAgencyId: 'PNP', incidentPlace: 'Agbannawag' } });
});

test('resource form: a vehicle can be given to a team at its station, replacing that team\'s vehicle', async () => {
  const s = await stationResourcesSetup();
  const bfp = () => s.city().agency.BFP;
  const { id: e1 } = await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ teamId: 'engine1' }));
  assert.equal(bfp().teams.engine1.vehicleId, e1); assert.equal(bfp().vehicles[e1].teamId, 'engine1'); assert.equal(s.team('engine1').vehicleId, e1);
  const { id: e2 } = await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ unitCode: 'E-2', teamId: 'engine1' }));
  assert.equal(bfp().teams.engine1.vehicleId, e2); assert.equal(bfp().vehicles[e1].teamId, null);
  // Editing a vehicle to another team moves it; '' takes it off; a team elsewhere is refused.
  await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ id: e2, unitCode: 'E-2', teamId: 'engine2' }));
  assert.equal(bfp().teams.engine1.vehicleId, null); assert.equal(bfp().teams.engine2.vehicleId, e2);
  await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ id: e2, unitCode: 'E-2', teamId: '' }));
  assert.equal(bfp().teams.engine2.vehicleId, null); assert.equal(bfp().vehicles[e2].teamId, null);
  bfp().teams.north = { name: 'North 1', stationId: 'northStation' };
  await assert.rejects(s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ unitCode: 'E-3', teamId: 'north' })), /same station/);
  await assert.rejects(s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ unitCode: 'E-3', status: 'OUT_OF_SERVICE' })), /vehicle status/);
  // A save without teamId keeps the team.
  await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ id: e1, teamId: 'engine2' }));
  await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ id: e1, plateNumber: 'NEW 1' }));
  assert.equal(bfp().vehicles[e1].teamId, 'engine2');
});

test('team editor saves name, type, vehicle, members and roles together, and creates teams', async () => {
  const s = await stationResourcesSetup();
  const bfp = () => s.city().agency.BFP;
  const { id: e1 } = await s.service.saveVehicle('fireAdmin', 'BFP', vehicle());
  const liza = { role: 'RESPONDER', active: true, agencyId: 'BFP', teamId: null, stationId: 'fireStation', position: 'FIREFIGHTER', displayName: 'Liza' };
  s.person('liza', { ...liza });
  await s.service.saveTeamSetup('fireAdmin', 'BFP', { id: 'engine1', name: 'Engine One', teamType: 'FIRE_SUPPRESSION', vehicleId: e1,
    members: [{ uid: 'ben', role: 'LEADER' }, { uid: 'liza', role: 'EMT' }] });
  const team = bfp().teams.engine1;
  assert.equal(team.name, 'Engine One'); assert.equal(team.teamType, 'FIRE_SUPPRESSION'); assert.equal(team.leaderUid, 'ben'); assert.equal(team.vehicleId, e1);
  assert.equal(s.team('engine1').name, 'Engine One'); assert.equal(s.team('engine1').vehicleId, e1);
  assert.equal(s.user('liza').teamId, 'engine1'); assert.equal(s.user('liza').position, 'EMT'); assert.equal(s.user('liza').position, 'EMT');
  assert.equal(s.user('ben').position, 'FIREFIGHTER');
  assert.equal(s.user('marvin').teamId, null); assert.equal(s.user('marvin').teamId, null);
  await assert.rejects(s.service.saveTeamSetup('fireAdmin', 'BFP', { id: 'engine1', name: 'E', members: [{ uid: 'ben', role: 'LEADER' }, { uid: 'liza', role: 'LEADER' }] }), /one team leader/);
  await assert.rejects(s.service.saveTeamSetup('fireAdmin', 'BFP', { id: 'engine1', name: 'E', members: [{ uid: 'ben', role: 'DRIVER' }, { uid: 'liza', role: 'DRIVER' }] }), /one driver/);
  assert.equal(s.user('ben').position, 'FIREFIGHTER');
  await assert.rejects(s.service.saveTeamSetup('fireAdmin', 'BFP', { id: 'engine1', name: 'E', teamType: 'SPACE', members: [] }), /team type/);
  await assert.rejects(s.service.saveTeamSetup('policeAdmin', 'BFP', { id: 'engine1', name: 'E', members: [] }), /denied/);
  // While responding, members and vehicle are locked; the name can still change.
  s.city().dispatch_assignments = { busy: { incidentId: 'one', teamId: 'engine1', status: 'EN_ROUTE' } };
  await assert.rejects(s.service.saveTeamSetup('fireAdmin', 'BFP', { id: 'engine1', name: 'E', vehicleId: e1, members: [{ uid: 'ben', role: 'LEADER' }] }), /active assignment/);
  await assert.rejects(s.service.saveTeamSetup('fireAdmin', 'BFP', { id: 'engine1', name: 'E', vehicleId: null, members: [{ uid: 'ben', role: 'LEADER' }, { uid: 'liza', role: 'EMT' }] }), /active assignment/);
  await s.service.saveTeamSetup('fireAdmin', 'BFP', { id: 'engine1', name: 'Engine 1', teamType: 'FIRE_SUPPRESSION', vehicleId: e1, members: [{ uid: 'ben', role: 'LEADER' }, { uid: 'liza', role: 'EMT' }] });
  assert.equal(bfp().teams.engine1.name, 'Engine 1');
  await assert.rejects(s.service.saveTeamSetup('fireAdmin', 'BFP', { id: 'engine2', name: 'Engine 2', members: [{ uid: 'liza', role: 'EMT' }] }), /active assignment/);
  s.city().dispatch_assignments.busy.status = 'COMPLETED';
  // New team at a station, with a responder moved from another team.
  await assert.rejects(s.service.saveTeamSetup('fireAdmin', 'BFP', { name: 'Medic 1', members: [] }), /station for the new team/);
  const created = await s.service.saveTeamSetup('fireAdmin', 'BFP', { stationId: 'fireStation', name: 'Medic 1', teamType: 'MEDICAL_RESPONSE', members: [{ uid: 'ben', role: 'LEADER' }] });
  assert.equal(bfp().teams[created.id].stationId, 'fireStation'); assert.equal(bfp().teams[created.id].active, false);
  assert.equal(bfp().teams[created.id].leaderUid, 'ben'); assert.equal(bfp().teams.engine1.leaderUid, null);
  assert.equal(s.user('ben').teamId, created.id); assert.equal(s.team(created.id).agencyId, 'BFP');
});

test('removing a team frees its members and vehicle, hides it, and keeps it for history', async () => {
  const s = await stationResourcesSetup();
  const bfp = () => s.city().agency.BFP;
  const { id: e1 } = await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ teamId: 'engine1' }));
  await s.service.setTeamLeader('fireAdmin', 'BFP', 'engine1', { leaderUid: 'ben' });
  s.city().dispatch_assignments = { busy: { incidentId: 'one', teamId: 'engine1', status: 'EN_ROUTE' } };
  await assert.rejects(s.service.removeTeam('fireAdmin', 'BFP', 'engine1'), /active assignment/);
  s.city().dispatch_assignments.busy.status = 'COMPLETED';
  await assert.rejects(s.service.removeTeam('policeAdmin', 'BFP', 'engine1'), /denied/);
  await s.service.removeTeam('fireAdmin', 'BFP', 'engine1');
  const team = bfp().teams.engine1;
  assert.equal(team.name, 'Engine 1'); assert.ok(team.removedAt); assert.equal(team.active, false); assert.equal(team.vehicleId, null); assert.equal(team.leaderUid, null);
  assert.equal(bfp().vehicles[e1].teamId, null);
  assert.equal(s.team('engine1').active, false); assert.ok(s.team('engine1').removedAt);
  for (const uid of ['ben', 'marvin']) { assert.equal(s.user(uid).teamId, null); assert.equal(s.user(uid).teamId, null); }
  assert.ok(Object.values(s.city().audit_logs).some(item => item.action === 'TEAM_REMOVED' && item.resourceId === 'engine1'));
  assert.equal((await s.service.dashboard('fireAdmin')).agency.teams.engine1, undefined);
  assert.equal((await s.service.list('fireAdmin')).agencies[0].teams.engine1, undefined);
  await assert.rejects(s.service.removeTeam('fireAdmin', 'BFP', 'engine1'), /does not belong/);
  await assert.rejects(s.service.assignResponderTeam('fireAdmin', 'BFP', 'mark', { teamId: 'engine1' }), /does not belong/);
  await assert.rejects(s.service.saveResource('fireAdmin', 'BFP', 'teams', { id: 'engine1', active: true }), /does not belong/);
  await assert.rejects(s.service.saveResource('fireAdmin', 'BFP', 'teams', { id: 'engine1', name: 'Back' }), /does not belong/);
  await assert.rejects(s.service.saveTeamSetup('fireAdmin', 'BFP', { id: 'engine1', name: 'Back', members: [] }), /does not belong/);
});

test('responder app profile: own account, role, agency, station and team with leader, vehicle and members', async () => {
  const s = await stationResourcesSetup();
  const bfp = s.city().agency.BFP;
  bfp.stations.fireStation = { name: 'Fire station', location: 'Bulanao', latitude: 17.4, longitude: 121.4, hotline: '160' };
  const { id: e1 } = await s.service.saveVehicle('fireAdmin', 'BFP', vehicle({ teamId: 'engine1' }));
  await s.service.saveTeamSetup('fireAdmin', 'BFP', { id: 'engine1', name: 'Engine 1', teamType: 'FIRE_SUPPRESSION', vehicleId: e1,
    members: [{ uid: 'ben', role: 'LEADER' }, { uid: 'marvin', role: 'DRIVER' }] });
  Object.assign(s.user('marvin'), { displayName: 'Marvin', email: 'marvin@example.com', phoneNumber: '09171234567' });
  s.user('ben').displayName = 'Ben';
  const profile = await s.service.responderProfile('marvin');
  assert.deepEqual(profile.account, { uid: 'marvin', role: 'RESPONDER', displayName: 'Marvin', email: 'marvin@example.com', phoneNumber: '09171234567',
    position: 'DRIVER', isTeamLeader: false, active: true, birthdate: '', sex: '', residentialAddress: '', emergencyContactName: '', emergencyContactPhone: '' });
  assert.deepEqual(profile.agency, { id: 'BFP', name: 'Philippine National Police', type: 'POLICE', hotline: '' });
  assert.deepEqual(profile.station, { id: 'fireStation', name: 'Fire station', location: 'Bulanao', latitude: 17.4, longitude: 121.4, hotline: '160' });
  assert.equal(profile.team.name, 'Engine 1'); assert.equal(profile.team.teamType, 'FIRE_SUPPRESSION'); assert.equal(profile.team.leaderUid, 'ben');
  assert.equal(profile.team.vehicle.unitCode, 'E-1'); assert.equal(profile.team.vehicle.type, 'FIRE_TRUCK');
  assert.deepEqual(profile.team.members, [
    { uid: 'ben', displayName: 'Ben', position: 'FIREFIGHTER', isTeamLeader: true, isYou: false },
    { uid: 'marvin', displayName: 'Marvin', position: 'DRIVER', isTeamLeader: false, isYou: true },
  ]);
  // Teammates' contact and personal details are not shared.
  assert.equal(Object.hasOwn(profile.team.members[0], 'phoneNumber'), false);
  assert.equal((await s.service.responderProfile('ben')).account.isTeamLeader, true);
  // Without a team or station the parts are null.
  const free = await s.service.responderProfile('mark');
  assert.equal(free.team, null); assert.equal(free.account.position, 'DRIVER');
  await assert.rejects(s.service.responderProfile('fireAdmin'), /Responder account required/);
  s.user('mark').active = false;
  await assert.rejects(s.service.responderProfile('mark'), /inactive/);
});

test('a patrolling responder without a team is dispatched as a one-person unit that ends with the incident', async () => {
  const s = await responderSetup();
  const bfp = s.city().agency.BFP;
  const liza = { role: 'RESPONDER', active: true, agencyId: 'BFP', stationId: 'fireStation', displayName: 'Liza Daoas', position: 'FIREFIGHTER' };
  s.person('liza', { ...liza });
  s.person('ben', { ...liza, displayName: 'Ben', teamId: 'engine1' });
  bfp.teams = { engine1: { name: 'Engine 1', stationId: 'fireStation', active: true, status: 'AVAILABLE' } };
  s.city().incidents = { fire: { type: 'FIRE', leadAgencyId: 'BFP', status: 'VERIFIED', version: 1, agencyAcknowledgements: { BFP: { acknowledgedBy: 'fireAdmin' } } },
    other: { type: 'FIRE', leadAgencyId: 'BFP', status: 'VERIFIED', version: 1 } };
  const dispatch = (incidentId, responderUid, by = 'fireAdmin') => s.service.agencyDispatchCommand(by, { action: 'dispatchResponder', incidentId, responderUid, expectedVersion: s.city().incidents[incidentId].version });

  await assert.rejects(dispatch('other', 'liza'), /must acknowledge/);
  assert.equal(s.user('liza').teamId, undefined, 'a refused dispatch leaves no unit behind');
  assert.equal(Object.keys(bfp.teams).length, 1);
  await assert.rejects(dispatch('fire', 'ben'), /on a team/);
  await assert.rejects(dispatch('fire', 'liza', 'policeAdmin'), /belong|acknowledge|agency/);

  const { teamId } = await dispatch('fire', 'liza');
  const unit = s.city().agency.BFP.teams[teamId];
  assert.equal(unit.name, 'Patrol · Liza Daoas'); assert.equal(unit.patrol, true); assert.equal(unit.patrolUid, 'liza'); assert.equal(unit.stationId, 'fireStation');
  assert.equal(s.user('liza').teamId, teamId); assert.equal(s.user('liza').teamId, teamId);
  const assignment = Object.values(s.city().dispatch_assignments).find(item => item.teamId === teamId);
  assert.equal(assignment.status, 'PENDING_ACKNOWLEDGMENT'); assert.equal(assignment.incidentId, 'fire');
  assert.equal(s.team(teamId).agencyId, 'BFP'); assert.equal(s.team(teamId).patrol, true); assert.equal(s.team(teamId).patrolUid, 'liza');
  assert.ok(Object.values(s.city().notification_jobs).some(job => job.targetId === teamId));
  // The responder works the assignment from their phone as a team member.
  const [assignmentId] = Object.entries(s.city().dispatch_assignments).find(([, item]) => item.teamId === teamId);
  await s.service.acknowledgeAssignment('liza', assignmentId);
  assert.equal(s.city().dispatch_assignments[assignmentId].status, 'ACKNOWLEDGED');

  // Resolving the incident ends the unit: the responder is back to "not on a team".
  await s.service.agencyDispatchCommand('fireAdmin', { action: 'close', incidentId: 'fire', status: 'RESOLVED', expectedVersion: s.city().incidents.fire.version });
  assert.equal(s.city().dispatch_assignments[assignmentId].status, 'COMPLETED');
  assert.equal(s.user('liza').teamId, null); assert.equal(s.user('liza').teamId, null);
  assert.ok(s.city().agency.BFP.teams[teamId].removedAt); assert.equal(s.team(teamId).active, false);
  assert.equal(s.city().agency.BFP.teams[teamId].name, 'Patrol · Liza Daoas', 'kept for reports');
  assert.equal((await s.service.dashboard('fireAdmin')).agency.teams[teamId], undefined);
  assert.equal(s.user('ben').teamId, 'engine1');

  // Cancelling also ends it; she can be dispatched again afterwards.
  s.city().incidents.other.agencyAcknowledgements = { BFP: { acknowledgedBy: 'fireAdmin' } };
  const second = await dispatch('other', 'liza');
  assert.notEqual(second.teamId, teamId);
  await s.service.agencyDispatchCommand('fireAdmin', { action: 'close', incidentId: 'other', status: 'CANCELLED', expectedVersion: s.city().incidents.other.version });
  assert.equal(s.user('liza').teamId, null); assert.ok(s.city().agency.BFP.teams[second.teamId].removedAt);
});

test('the Command Center dispatches any agency\'s patrolling responder as a one-person unit that ends with the incident', async () => {
  const s = await responderSetup();
  s.person('command', { role: 'COMMAND_ADMIN', active: true, displayName: 'Ops' });
  s.person('liza', { role: 'RESPONDER', active: true, agencyId: 'BFP', stationId: 'fireStation', displayName: 'Liza Daoas' });
  s.person('ben', { role: 'RESPONDER', active: true, agencyId: 'BFP', displayName: 'Ben', teamId: 'engine1' });
  s.city().agency.BFP.teams = { engine1: { name: 'Engine 1', stationId: 'fireStation', active: true, status: 'AVAILABLE' } };
  s.city().incidents = { rescue: { type: 'RESCUE', status: 'VERIFIED', version: 1 } };
  const dispatch = (responderUid, by = 'command') => s.service.commandCenterDispatchResponder(by, 'rescue', { responderUid, expectedVersion: s.city().incidents.rescue.version });

  await assert.rejects(dispatch('ben'), /on a team/);
  await assert.rejects(dispatch('liza', 'fireAdmin'), /Command Center/);
  assert.equal(s.user('liza').teamId, undefined, 'a refused dispatch leaves no unit behind');
  assert.equal(Object.keys(s.city().agency.BFP.teams).length, 1);

  const { teamId } = await dispatch('liza');
  const unit = s.city().agency.BFP.teams[teamId];
  assert.equal(unit.name, 'Patrol · Liza Daoas'); assert.equal(unit.patrol, true); assert.equal(unit.status, 'DISPATCHED');
  assert.equal(s.user('liza').teamId, teamId);
  const assignment = Object.values(s.city().dispatch_assignments).find(item => item.teamId === teamId);
  assert.equal(assignment.agencyId, 'BFP'); assert.equal(assignment.assignedBy, 'command'); assert.equal(assignment.status, 'PENDING_ACKNOWLEDGMENT');
  assert.equal(s.city().incidents.rescue.status, 'DISPATCHED');

  // Resolving from the Command Center ends the unit.
  await s.service.closeIncident('command', 'rescue', { status: 'RESOLVED', expectedVersion: s.city().incidents.rescue.version });
  assert.equal(s.user('liza').teamId, null); assert.ok(s.city().agency.BFP.teams[teamId].removedAt);
});

test('barangay units: one per barangay, a hall placed by hand inside it, every incident but only its own response, view-only', async () => {
  const boundaries = JSON.parse(fs.readFileSync(new URL('../config/tabuk-barangays.json', import.meta.url), 'utf8'));
  const appas = barangayFeature('PH1403213003', boundaries);
  const s = await responderSetup();
  await assert.rejects(s.service.createAgency('root', { type: 'BARANGAY', barangayCode: 'PH9999999999' }), /Choose a barangay/);
  await assert.rejects(s.service.createAgency('root', { types: ['BARANGAY', 'FIRE'], barangayCode: 'PH1403213003' }), /cannot have other agency types/);
  const created = await s.service.createAgency('root', { type: 'BARANGAY', barangayCode: 'PH1403213003', hotline: '0917 123 4567' });
  assert.equal(created.id, 'BRGY_APPAS');
  const { profile, stations } = s.city().agency.BRGY_APPAS;
  assert.equal(profile.type, 'BARANGAY'); assert.deepEqual(profile.types, ['BARANGAY']); assert.deepEqual(profile.emergencyTypes ?? [], []);
  assert.equal(profile.barangayCode, 'PH1403213003'); assert.equal(profile.barangayName, 'Appas'); assert.equal(profile.name, 'Barangay Appas');
  assert.equal(profile.contactEmail, '');
  assert.equal(stations, undefined, 'the admins place the hall themselves');
  assert.equal(s.city().public_hotlines.agency_BRGY_APPAS.hotline, '0917 123 4567');
  await assert.rejects(s.service.createAgency('root', { type: 'BARANGAY', barangayCode: 'PH1403213003', code: 'APPAS_TWO' }), /already has a unit/);
  const list = (await s.service.barangayList('root')).data;
  assert.equal(list.length, 43); assert.equal(list[0].name, 'Agbannawag');
  assert.equal(list.find(item => item.pcode === 'PH1403213003').unitId, 'BRGY_APPAS');
  assert.equal(list.find(item => item.pcode === 'PH1403213001').unitId, null);
  await assert.rejects(s.service.barangayList('fireAdmin'), /denied/);
  await assert.rejects(s.service.setAgencyEmergencies('root', 'BRGY_APPAS', { emergencyTypes: ['FIRE'] }), /do not respond to emergencies/);

  s.person('appasAdmin', { role: 'AGENCY_ADMIN', agencyId: 'BRGY_APPAS', active: true, authProvisioned: true });
  s.city().incidents = {
    inside: { type: 'FIRE', status: 'RECEIVED', version: 0, location: { latitude: 17.4428316, longitude: 121.4535439 } },
    outside: { type: 'FIRE', status: 'RECEIVED', version: 0, location: { latitude: 17.372562, longitude: 121.558679 } },
    noPoint: { type: 'FIRE', status: 'RECEIVED', version: 0 },
  };
  assert.deepEqual(Object.keys((await s.service.agencyDispatchData('appasAdmin', 'incidents')).data).sort(), ['inside', 'noPoint', 'outside'], 'every incident, view only');
  assert.deepEqual(Object.keys((await s.service.dashboard('appasAdmin')).feed).sort(), ['inside', 'noPoint', 'outside']);
  assert.deepEqual(Object.keys((await s.service.agencyDispatchData('fireAdmin', 'incidents')).data).sort(), ['inside', 'noPoint', 'outside']);

  // The response inside the barangay: other agencies' active assignments there, their units by agency name and the
  // units' live GPS without names. Nothing outside the barangay, no closed assignment, no notification jobs.
  s.city().agency.BFP.teams = { fireTeam: { name: 'Fire team', stationId: 'fireStation', active: true, status: 'DISPATCHED' } };
  s.city().dispatch_assignments = {
    there: { incidentId: 'inside', teamId: 'fireTeam', agencyId: 'BFP', agencyName: 'BFP', status: 'EN_ROUTE' },
    elsewhere: { incidentId: 'outside', teamId: 'fireTeam', agencyId: 'BFP', status: 'EN_ROUTE' },
    done: { incidentId: 'inside', teamId: 'fireTeam', agencyId: 'BFP', status: 'COMPLETED' },
  };
  s.city().responder_locations = {
    ben: { teamId: 'fireTeam', agencyId: 'BFP', latitude: 17.44, longitude: 121.45, updatedAt: 1, displayName: 'Ben', email: 'ben@example.com' },
    other: { teamId: 'someoneElse', agencyId: 'PNP', latitude: 17.4, longitude: 121.4, updatedAt: 1 },
  };
  const view = async collection => (await s.service.agencyDispatchData('appasAdmin', collection)).data;
  assert.deepEqual(Object.keys(await view('dispatch_assignments')), ['there']);
  const units = await view('teams');
  assert.deepEqual(Object.keys(units), ['fireTeam']); assert.equal(units.fireTeam.agencyId, 'BFP');
  assert.equal(units.fireTeam.name, s.city().agency.BFP.profile.name);
  assert.deepEqual(await view('responding_locations'), { ben: { teamId: 'fireTeam', agencyId: 'BFP', latitude: 17.44, longitude: 121.45, updatedAt: 1 } });
  assert.deepEqual(await view('notification_jobs'), {});
  await assert.rejects(s.service.agencyDispatchData('fireAdmin', 'responding_locations'), /Unsupported/);
  assert.deepEqual(Object.keys((await s.service.agencyDispatchData('fireAdmin', 'dispatch_assignments')).data).sort(), ['done', 'elsewhere', 'there']);
  s.city().dispatch_assignments = {};

  // View-only: no acknowledge, dispatch, resolve or response reports.
  for (const command of [{ action: 'acknowledge', incidentId: 'inside' }, { action: 'close', status: 'RESOLVED', incidentId: 'inside', expectedVersion: 0 }]) {
    await assert.rejects(s.service.agencyDispatchCommand('appasAdmin', command), /view incidents but not respond/);
  }
  // The hall is placed by hand, only inside the barangay.
  const hall = { id: 'BRGY_APPAS_HALL', name: 'Barangay hall', location: 'Purok 1, Appas' };
  await assert.rejects(s.service.saveResource('appasAdmin', 'BRGY_APPAS', 'stations', { ...hall, latitude: 17.372562, longitude: 121.558679 }), /inside Barangay Appas/);
  await s.service.saveResource('appasAdmin', 'BRGY_APPAS', 'stations', { ...hall, latitude: 17.4428316, longitude: 121.4535439 });
  assert.equal(insideBarangay(s.city().agency.BRGY_APPAS.stations.BRGY_APPAS_HALL, appas), true);
  // The maps draw it as a barangay hall: station records carry the owning agency's type.
  assert.equal((await s.service.stationDirectory('appasAdmin')).data.BRGY_APPAS_HALL.agencyType, 'BARANGAY');
  await s.service.setAdminStation('appasAdmin', { stationId: 'BRGY_APPAS_HALL' });
  assert.equal(s.user('appasAdmin').stationId, 'BRGY_APPAS_HALL');
  // Barangay units may have teams (BERT, Tanod, Health team); they are still never dispatched (below).
  await s.service.saveTeamSetup('appasAdmin', 'BRGY_APPAS', { name: 'BERT', stationId: 'BRGY_APPAS_HALL', members: [] });
  const bert = Object.entries(s.city().agency.BRGY_APPAS.teams).find(([, team]) => team.name === 'BERT');
  assert.ok(bert);
  assert.equal((await s.service.agencyDispatchData('appasAdmin', 'teams')).data[bert[0]].name, 'BERT');
  const report = { emergencyType: 'FIRE', TIME_CALL: '08:00', TIME_ARRIVAL: '08:10', DATE: '2026-11-10', NAME_OF_CALLER: 'Caller', CONCERN: 'Fire', SCENE_LOCATION: 'Appas', AMBULANCE: 'None', CASUALTY: 0, TEAM: 'Tanod', TAG: '', patients: [] };
  await assert.rejects(s.service.submitResponseReport('appasAdmin', report), /do not file response reports/);

  // Vehicles at the hall, and the unit's own contact details.
  await s.service.saveVehicle('appasAdmin', 'BRGY_APPAS', { unitCode: 'APPAS-1', type: 'PATROL_CAR', stationId: 'BRGY_APPAS_HALL' });
  assert.equal(Object.values(s.city().agency.BRGY_APPAS.vehicles)[0].unitCode, 'APPAS-1');
  await s.service.updateAgencyContact('appasAdmin', 'BRGY_APPAS', { contactNumber: '0917 765 4321', contactEmail: ' Appas@Example.com ', address: 'Purok 1, Appas' });
  assert.equal(s.city().agency.BRGY_APPAS.profile.contactEmail, 'appas@example.com');
  assert.equal(s.city().agency.BRGY_APPAS.profile.address, 'Purok 1, Appas');
  assert.equal(s.city().agency.BRGY_APPAS.profile.name, 'Barangay Appas');
  await assert.rejects(s.service.updateAgencyContact('appasAdmin', 'BFP', { address: 'Elsewhere' }), /denied/);

  // Never recommended by routing, even with an emergency type and an available team saved by mistake.
  s.city().agency.BRGY_APPAS.profile.emergencyTypes = ['FIRE'];
  s.city().agency.BRGY_APPAS.teams = { tanods: { name: 'Tanods', stationId: 'BRGY_APPAS_HALL', active: true, status: 'AVAILABLE' } };
  s.person('command', { role: 'COMMAND_ADMIN', active: true });
  const staffIncident = await s.service.createStaffIncident('command', { type: 'FIRE', latitude: 17.4428316, longitude: 121.4535439 });
  assert.equal(s.city().incidents[staffIncident.id].recommendedAgencies?.BRGY_APPAS, undefined);
  // The Command Center cannot dispatch it either.
  s.city().incidents.inside.version = 0;
  await assert.rejects(s.service.commandCenterCommand('command', 'inside', 'dispatch', { teamId: 'tanods', expectedVersion: 0 }), /not dispatched/);
});
