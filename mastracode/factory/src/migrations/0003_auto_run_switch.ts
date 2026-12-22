import { AUTO_RUN_MIGRATION } from '../boards/work-migrations.js';
import { boardMigration } from './board-migration.js';

/** Carries the project's retired auto-run switch into its boards. Same transform and key as the project load runs. */
export default boardMigration('0003_auto_run_switch', AUTO_RUN_MIGRATION, '0002_self_review_switch');
