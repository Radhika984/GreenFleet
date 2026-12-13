/** Registers every model with Mongoose (side-effect imports), so syncIndexes covers them all. */
import './audit.js';
import './counter.js';
import './jobRun.js';
import './migration.js';
import './org.js';
import './user.js';
import '../modules/auth/model.js';
import '../modules/chargers/model.js';
import '../modules/incidents/model.js';
import '../modules/map/model.js';
import '../modules/messages/model.js';
import '../modules/notifications/model.js';
import '../modules/ops/model.js';
import '../modules/rules/model.js';
import '../modules/telemetry/model.js';
import '../modules/vans/model.js';
import '../modules/workorders/model.js';
