import { Router } from 'express';
import { createHazardZoneController } from '../controller/hazard-zone.controller.js';

// Mounted at /api/agencies/hazard-zones
export function createHazardZoneRouter(service) {
  const router = Router();
  const controller = createHazardZoneController(service);
  router.get('/', controller.listHazardZones);
  router.post('/', controller.saveHazardZone);
  router.post('/:id/publish', controller.publishHazardZone);
  router.post('/:id/archive', controller.archiveHazardZone);
  router.post('/:id/unarchive', controller.unarchiveHazardZone);
  router.post('/:id/delete', controller.deleteHazardZone);
  return router;
}
