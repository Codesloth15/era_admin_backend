// Everything lives under one city branch (database layout version 2; see database/migrate-v2.js).
const CITY = 'server/City of Tabuk';
// Citizen alerts and staff-created emergencies.
const INCIDENTS = `${CITY}/incidents`;
// One push token per signed-in responder phone, written by the responder app: {uid}/fcmToken.
const PUSH_TOKENS = `${CITY}/fcm_tokens`;
// Backend-only record of each alert's push notification: {incidentId}.
const ALERT_NOTIFICATIONS = `${CITY}/notification_logs`;
// Moves on every committed backend write. Agency pages check it and refetch only when it changes.
const DATA_REVISION = `${CITY}/data_revision`;

export { CITY, INCIDENTS, PUSH_TOKENS, ALERT_NOTIFICATIONS, DATA_REVISION };
