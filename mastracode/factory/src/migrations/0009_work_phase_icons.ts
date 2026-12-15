import { WORK_PHASE_ICONS_MIGRATION } from '../boards/work-migrations.js';
import { boardMigration } from './board-migration.js';

/** Gives Work's phases the icons they were drawn with before icons were data. Same transform and key as the project load runs. */
export default boardMigration('0009_work_phase_icons', WORK_PHASE_ICONS_MIGRATION, '0008_intake_routes');
