import { CITY } from '../config/data-paths.js';
import { fail, key } from './rules/agency.rules.js';
import { inIssuerScope as inScope, issuersOf } from './rules/advisory.rules.js';
import { hazardZoneInput, publicHazardZone } from './rules/hazard-zone.rules.js';
import { transactCity } from './rules/layout.rules.js';

// Drafts live in hazard_zones (backend only). Published zones are copied to public_hazard_zones,
// which signed-in citizens can read. Zones have no expiry: they stay live until archived.
function createHazardZones(context) {
  const { repo, actor, id, now } = context;
  const change = async (uid, action, zoneId, update) => {
    const operator = await actor(uid);
    const timestamp = now(); const auditId = id();
    await transactCity(repo, state => {
      update(state, operator, timestamp);
      state.audit_logs ||= {};
      state.audit_logs[auditId] = { actorUid: uid, targetUid: null, resourceId: zoneId, agencyId: operator.agencyId || null, action, timestamp };
      return state;
    });
  };
  const existing = (state, operator, zoneId) => {
    const zone = state.hazard_zones?.[zoneId];
    if (!zone || !inScope(operator, zone)) fail('Hazard zone not found.', 404);
    return zone;
  };
  const issuerFor = (state, operator, agencyId) => {
    const issuer = issuersOf(operator, state.agency).find(item => item.id === agencyId);
    if (!issuer) fail('You can only add hazard zones for your own agency.', 403);
    return issuer;
  };
  const putPublic = (state, zoneId, zone) => {
    state.public_hazard_zones ||= {};
    state.public_hazard_zones[zoneId] = publicHazardZone(zone);
  };

  return {
    async listHazardZones(uid) {
      const operator = await actor(uid);
      const [zones, agencies] = await Promise.all([repo.read(`${CITY}/hazard_zones`), repo.read(`${CITY}/agency`)]);
      const visible = Object.fromEntries(Object.entries(zones || {}).filter(([, item]) => inScope(operator, item)));
      return { hazardZones: visible, issuers: issuersOf(operator, agencies || {}) };
    },
    // Drafts and live zones can be edited. Editing a live zone applies the publishing checks and
    // updates the citizen copy straight away. Archived zones must be unarchived (back to a draft) first.
    async saveHazardZone(uid, input) {
      const draftDetails = hazardZoneInput(input);
      const zoneId = input?.id ? key(input.id, 'hazard zone') : id();
      let live = false;
      await change(uid, input?.id ? 'HAZARD_ZONE_UPDATED' : 'HAZARD_ZONE_DRAFT_CREATED', zoneId, (state, operator, timestamp) => {
        const previous = input?.id ? existing(state, operator, zoneId) : null;
        if (previous?.status === 'ARCHIVED') fail('Unarchive this hazard zone before editing it.', 409);
        live = previous?.status === 'PUBLISHED';
        const details = live ? hazardZoneInput(input, { publishing: true }) : draftDetails;
        const issuer = issuerFor(state, operator, details.agencyId);
        state.hazard_zones ||= {};
        const zone = live
          ? { ...previous, ...details, agencyName: issuer.name, updatedBy: uid, updatedAt: timestamp }
          : {
            ...details, agencyName: issuer.name, status: 'DRAFT',
            createdBy: previous?.createdBy || uid, createdAt: previous?.createdAt || timestamp, updatedBy: uid, updatedAt: timestamp,
          };
        state.hazard_zones[zoneId] = zone;
        if (live) putPublic(state, zoneId, zone);
      });
      return { id: zoneId, message: live ? 'Hazard zone updated. Citizens see the change now.' : 'Draft saved.' };
    },
    async publishHazardZone(uid, zoneId) {
      zoneId = key(zoneId, 'hazard zone');
      await change(uid, 'HAZARD_ZONE_PUBLISHED', zoneId, (state, operator, timestamp) => {
        const zone = existing(state, operator, zoneId);
        if (zone.status !== 'DRAFT') fail('Only drafts can be published.', 409);
        const details = hazardZoneInput(zone, { publishing: true });
        const issuer = issuerFor(state, operator, details.agencyId);
        Object.assign(zone, details, { agencyName: issuer.name, status: 'PUBLISHED', publishedBy: uid, publishedAt: timestamp, updatedBy: uid, updatedAt: timestamp });
        putPublic(state, zoneId, zone);
      });
      return { message: 'Hazard zone published. Citizens can now see it in the app.' };
    },
    async archiveHazardZone(uid, zoneId) {
      zoneId = key(zoneId, 'hazard zone');
      await change(uid, 'HAZARD_ZONE_ARCHIVED', zoneId, (state, operator, timestamp) => {
        const zone = existing(state, operator, zoneId);
        if (zone.status !== 'PUBLISHED') fail('Only live hazard zones can be archived.', 409);
        Object.assign(zone, { status: 'ARCHIVED', archivedBy: uid, archivedAt: timestamp, updatedBy: uid, updatedAt: timestamp });
        if (state.public_hazard_zones) delete state.public_hazard_zones[zoneId];
      });
      return { message: 'Hazard zone archived and removed from the citizen app.' };
    },
    async unarchiveHazardZone(uid, zoneId) {
      zoneId = key(zoneId, 'hazard zone');
      await change(uid, 'HAZARD_ZONE_UNARCHIVED', zoneId, (state, operator, timestamp) => {
        const zone = existing(state, operator, zoneId);
        if (zone.status !== 'ARCHIVED') fail('Only archived hazard zones can be unarchived.', 409);
        Object.assign(zone, { status: 'DRAFT', unarchivedBy: uid, unarchivedAt: timestamp, updatedBy: uid, updatedAt: timestamp });
      });
      return { message: 'Hazard zone moved back to drafts. Review it and publish it again.' };
    },
    async deleteHazardZone(uid, zoneId) {
      zoneId = key(zoneId, 'hazard zone');
      await change(uid, 'HAZARD_ZONE_DRAFT_DELETED', zoneId, (state, operator) => {
        const zone = existing(state, operator, zoneId);
        if (zone.status !== 'DRAFT') fail('Only drafts can be deleted.', 409);
        delete state.hazard_zones[zoneId];
      });
      return { message: 'Draft deleted.' };
    },
  };
}

export { createHazardZones };
