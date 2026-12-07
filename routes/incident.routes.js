import { Router } from 'express';
import { createIncidentController } from '../controller/incident.controller.js';

// Mounted at /api/agencies/incidents
export function createIncidentRouter(service) {
  const router = Router();
  const controller = createIncidentController(service);
  router.post('/', controller.createStaffIncident);
  router.post('/:id/verify', controller.verifyIncident);
  router.post('/:id/close', controller.closeIncident);
  router.post('/:id/acknowledge', controller.acknowledgeIncident);
  router.post('/:id/dispatch', controller.dispatchTeam);
  router.post('/:id/dispatch-responder', controller.dispatchResponder);
  router.post('/:id/priority', controller.changePriority);
  return router;
}
