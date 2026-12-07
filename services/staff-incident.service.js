import { CITY, INCIDENTS } from '../config/data-paths.js';
import { applyCommandCenterClosure, applyCommandCenterCommand, fail, isBarangayUnit, key } from './rules/agency.rules.js';
import { roadRoutingCandidates, routeIncident, staffIncidentInput } from './rules/incident.rules.js';
import { FINISHED_INCIDENT_STATUSES, incidentSummary, profileOf, transactCity } from './rules/layout.rules.js';
import { createPatrolUnit } from './agency-management.service.js';

const COMMAND_ROLES = ['SYSTEM_ADMIN', 'COMMAND_ADMIN'];
// The active agencies that incidents can be routed to, with their emergency types and station points.
// A station has an available team when one of the agency's active teams there is AVAILABLE. Barangay units are
// never routed to.
const routingAgencies = city => Object.entries(city.agency || {})
  .filter(([, agency]) => !isBarangayUnit(agency))
  .map(([agencyId, agency]) => {
    const teams = Object.values(agency?.teams || {}).filter(team => team?.active === true && team.status === 'AVAILABLE');
    return {
      id: agencyId,
      active: agency?.profile?.active === true,
      emergencyTypes: agency?.profile?.emergencyTypes || [],
      stations: Object.entries(agency?.stations || {})
        .filter(([, station]) => station && typeof station === 'object')
        .map(([stationId, station]) => ({
          id: stationId,
          active: station.active !== false,
          latitude: station.latitude ?? station.location?.latitude,
          longitude: station.longitude ?? station.location?.longitude,
          hasAvailableTeam: teams.some(team => team.stationId === stationId),
        })),
    };
  });
const routingTable = city => city.system_config?.dispatch?.routing;

// Staff create emergencies from the Emergency Monitor map. The incident is written to the city's
// incidents/ in the same shape as citizen reports, so every screen picks it up.
function createStaffIncidents({ repo, roadRouting, id, now }) {
  // Driving times from the incident to each candidate station, keyed `${agencyId}/${stationId}`. Read before the
  // write so the network call stays outside the transaction. On any failure stations are ranked by
  // straight-line distance, so routing never stops an emergency from being created or verified.
  async function roadTravelSeconds(type, location) {
    if (!roadRouting) return {};
    try {
      const city = {
        agency: await repo.read(`${CITY}/agency`),
        system_config: { dispatch: { routing: await repo.read(`${CITY}/system_config/dispatch/routing`) } },
      };
      const candidates = roadRoutingCandidates(type, location, routingAgencies(city), routingTable(city));
      if (!candidates.length) return {};
      const seconds = await roadRouting.travelSeconds(location, candidates);
      return Object.fromEntries(candidates.map((candidate, index) => [candidate.key, seconds[index]]).filter(([, value]) => Number.isFinite(value)));
    } catch (error) {
      console.warn(`Road travel times unavailable; routing by straight-line distance. (${error.message})`);
      return {};
    }
  }
  return {
    async createStaffIncident(uid, input) {
      const timestamp = now();
      const details = staffIncidentInput(input, timestamp);
      const travelSeconds = await roadTravelSeconds(details.type, details);
      const incidentId = id(); const eventId = id(); const auditId = id();
      await transactCity(repo, state => {
        const city = state;
        const user = profileOf(state, uid);
        const command = user?.active === true && COMMAND_ROLES.includes(user.role);
        const agencyAdmin = user?.active === true && user.role === 'AGENCY_ADMIN' && user.authProvisioned === true
          && Boolean(user.agencyId) && city.agency?.[user.agencyId]?.profile?.active === true;
        if (!command && !agencyAdmin) fail('Command Center or agency administrator access is required.', 403);
        if (state.incidents?.[incidentId]) fail('Please try again.', 409);

        const routed = routeIncident(details.type, { latitude: details.latitude, longitude: details.longitude }, routingAgencies(city), routingTable(city), travelSeconds);
        const leadAgencyId = agencyAdmin ? user.agencyId : routed.leadAgencyId;
        const agencyName = agencyAdmin ? city.agency[user.agencyId].profile.name || user.agencyId : 'Command Center';
        const incident = {
          type: details.type,
          description: details.description,
          priority: details.priority,
          status: 'RECEIVED',
          isSimulation: false,
          needsOperatorVerification: false,
          location: {
            latitude: details.latitude, longitude: details.longitude,
            // "Brgy. Bulanao · near the public market (17.41235, 121.44411)"; "pinned on map" when no landmark is given.
            address: `${[details.barangay && `Brgy. ${details.barangay.name}`, details.landmark || (details.barangay ? 'pinned on map' : 'Pinned on map')].filter(Boolean).join(' · ')} (${details.latitude.toFixed(5)}, ${details.longitude.toFixed(5)})`,
            source: 'OPERATOR_MAP', capturedAt: timestamp, updatedAt: timestamp,
            ...(details.barangay ? { barangay: details.barangay.name, barangayCode: details.barangay.pcode } : {}),
            ...(details.landmark ? { landmark: details.landmark } : {}),
          },
          leadAgencyId,
          recommendedAgencies: { ...routed.recommendedAgencies, ...(leadAgencyId ? { [leadAgencyId]: true } : {}) },
          recommendedStations: routed.recommendedStations,
          owner: leadAgencyId || 'COMMAND_CENTER',
          routingMethod: routed.routingMethod,
          creationSource: 'STAFF_MAP',
          createdBy: uid,
          createdByName: user.displayName || uid,
          createdByAgencyId: agencyAdmin ? user.agencyId : null,
          createdAt: timestamp, updatedAt: timestamp, clientReportedAt: timestamp,
          version: 1,
        };
        if (details.intakeChannel) incident.intakeChannel = details.intakeChannel;
        if (details.callReceivedAt !== null) incident.callReceivedAt = details.callReceivedAt;
        if (details.reporterName) incident.reporterName = details.reporterName;
        if (details.reporterPhone) incident.reporterPhone = details.reporterPhone;

        state.incidents ||= {};
        state.incidents[incidentId] = incident;
        state.incident_events ||= {};
        state.incident_events[incidentId] = { [eventId]: {
          type: 'INCIDENT_CREATED', agencyId: agencyAdmin ? user.agencyId : null, agencyName, actorId: uid, timestamp, isSimulation: false,
        } };
        state.audit_logs ||= {};
        state.audit_logs[auditId] = { actorUid: uid, targetUid: null, resourceId: incidentId, agencyId: agencyAdmin ? user.agencyId : null, action: 'INCIDENT_CREATED_BY_STAFF', timestamp };
        return state;
      });
      return { id: incidentId, message: 'Emergency created. It now appears on the map and in the alert list.' };
    },
    // Command Center verification: the citizen report is routed to the nearest agency (and the
    // agencies that handle its type), then marked verified. It can only be done once.
    async verifyIncident(uid, incidentId) {
      incidentId = key(incidentId, 'incident ID');
      const pending = await repo.read(`${INCIDENTS}/${incidentId}`);
      const travelSeconds = pending?.needsOperatorVerification === true ? await roadTravelSeconds(pending.type, pending.location) : {};
      const auditId = id(); const timestamp = now();
      await transactCity(repo, state => {
        const city = state;
        const user = profileOf(state, uid);
        if (!(user?.active === true && COMMAND_ROLES.includes(user.role))) fail('Command Center access is required.', 403);
        const incident = state.incidents?.[incidentId];
        if (!incident) fail('Incident no longer exists.', 404);
        if (incident.needsOperatorVerification !== true) fail('This report has already been verified.', 409);
        const routed = routeIncident(incident.type, incident.location, routingAgencies(city), routingTable(city), travelSeconds);
        Object.assign(incident, {
          leadAgencyId: routed.leadAgencyId, owner: routed.owner,
          recommendedAgencies: routed.recommendedAgencies, recommendedStations: routed.recommendedStations, routingMethod: routed.routingMethod,
          needsOperatorVerification: false, verifiedBy: uid, verifiedAt: timestamp, updatedAt: timestamp, version: (incident.version || 1) + 1,
        });
        state.audit_logs ||= {};
        state.audit_logs[auditId] = { actorUid: uid, targetUid: null, resourceId: incidentId, agencyId: null, action: 'INCIDENT_VERIFIED', timestamp };
        return state;
      });
      return { message: 'Report verified and routed.' };
    },
    // A report the citizen app saved straight to incidents/: list it in active_incidents and in the reporter's
    // citizen_incidents right away (every backend write rebuilds both lists as well).
    async indexNewIncident(incidentId, incident) {
      incidentId = key(incidentId, 'incident ID');
      if (!incident || typeof incident !== 'object' || FINISHED_INCIDENT_STATUSES.includes(incident.status)) return;
      await repo.transact(`${CITY}/active_incidents/${incidentId}`, current => current ?? incidentSummary({}, incidentId, incident));
      if (typeof incident.reporterId === 'string' && incident.reporterId && !/[.#$[\]/]/.test(incident.reporterId)) {
        await repo.transact(`${CITY}/citizen_incidents/${incident.reporterId}/${incidentId}`, () => true);
      }
    },
    // Command Center: acknowledge, dispatch a team (input: { teamId, expectedVersion }) or change the priority
    // (input: { priority, expectedVersion }).
    async commandCenterCommand(uid, incidentId, action, input = {}) {
      const ids = { assignmentId: id(), eventId: id(), jobId: id(), auditId: id() }; const timestamp = now();
      await transactCity(repo, state => applyCommandCenterCommand(state, uid, { ...input, action, incidentId }, ids, timestamp));
      return { message: action === 'dispatch' ? 'Team dispatched.' : action === 'priority' ? 'Priority changed.' : 'Incident acknowledged.' };
    },
    // Command Center: dispatch a patrolling responder (not on a team) of any agency (input: { responderUid,
    // expectedVersion }). A one-person unit "Patrol · <name>" is created and dispatched in the same transaction, with the
    // same checks as a team dispatch; it is removed when the incident ends.
    async commandCenterDispatchResponder(uid, incidentId, input = {}) {
      const ids = { assignmentId: id(), eventId: id(), jobId: id(), auditId: id(), teamId: id() }; const timestamp = now();
      // applyCommandCenterCommand refuses anyone but the Command Center; the whole transaction (unit included) is then dropped.
      await transactCity(repo, state => {
        const teamId = createPatrolUnit(state, uid, input, ids.teamId, timestamp);
        return applyCommandCenterCommand(state, uid, { expectedVersion: input.expectedVersion, action: 'dispatch', incidentId, teamId }, ids, timestamp);
      });
      return { teamId: ids.teamId, message: 'Responder dispatched.' };
    },
    // Command Center: resolve, cancel or close an incident (input: { status, expectedVersion }).
    async closeIncident(uid, incidentId, input) {
      const ids = { eventId: id(), auditId: id() }; const timestamp = now();
      await transactCity(repo, state => applyCommandCenterClosure(state, uid, { ...input, incidentId }, ids, timestamp));
      const status = input?.status;
      return { message: status === 'CLOSED' ? 'Incident closed.' : status === 'CANCELLED' ? 'Incident cancelled.' : 'Incident resolved.' };
    },
  };
}

export { createStaffIncidents };
