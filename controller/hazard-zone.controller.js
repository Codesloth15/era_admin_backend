import { respond } from '../utils/respond.js';

export function createHazardZoneController(service) {
  return {
    listHazardZones: respond(req => service.listHazardZones(req.uid)),
    saveHazardZone: respond(req => service.saveHazardZone(req.uid, req.body)),
    publishHazardZone: respond(req => service.publishHazardZone(req.uid, req.params.id)),
    archiveHazardZone: respond(req => service.archiveHazardZone(req.uid, req.params.id)),
    unarchiveHazardZone: respond(req => service.unarchiveHazardZone(req.uid, req.params.id)),
    deleteHazardZone: respond(req => service.deleteHazardZone(req.uid, req.params.id)),
  };
}
