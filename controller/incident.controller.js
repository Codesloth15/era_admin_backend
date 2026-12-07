import { respond } from '../utils/respond.js';

export function createIncidentController(service) {
  return {
    createStaffIncident: respond(req => service.createStaffIncident(req.uid, req.body)),
    verifyIncident: respond(req => service.verifyIncident(req.uid, req.params.id)),
    closeIncident: respond(req => service.closeIncident(req.uid, req.params.id, req.body)),
    acknowledgeIncident: respond(req => service.commandCenterCommand(req.uid, req.params.id, 'acknowledge')),
    dispatchTeam: respond(req => service.commandCenterCommand(req.uid, req.params.id, 'dispatch', { teamId: req.body?.teamId, expectedVersion: req.body?.expectedVersion })),
    dispatchResponder: respond(req => service.commandCenterDispatchResponder(req.uid, req.params.id, { responderUid: req.body?.responderUid, expectedVersion: req.body?.expectedVersion })),
    changePriority: respond(req => service.commandCenterCommand(req.uid, req.params.id, 'priority', { priority: req.body?.priority, expectedVersion: req.body?.expectedVersion })),
  };
}
