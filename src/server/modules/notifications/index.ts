export {
  getOutboxDeadLetterTotal,
  getOutboxPrometheusMetrics,
  renderSmsTemplate,
  processOutboxBatchOnce,
  listTenantOutboxEvents,
  listNotificationTemplates,
  upsertNotificationTemplate,
  deleteNotificationTemplate,
} from './service.ts';
export { notificationsRoutes } from './routes.ts';
