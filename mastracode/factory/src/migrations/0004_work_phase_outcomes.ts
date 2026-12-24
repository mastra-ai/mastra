import { WORK_PHASE_OUTCOMES_MIGRATION } from '../boards/work-migrations.js';
import { boardMigration } from './board-migration.js';

/** Gives Factory's stored Work board its phase outcomes. Same transform and key as the project load runs. */
export default boardMigration('0004_work_phase_outcomes', WORK_PHASE_OUTCOMES_MIGRATION, '0003_auto_run_switch');
